"""OrcaSlicer wheel entry points for Linux, macOS and Windows."""

import os
import shutil
import sys
import tempfile
from pathlib import Path
from threading import Lock

import orca

HERE = Path(__file__).resolve().parent


def model_root():
    # Match wxFileName::GetTempDir and Orca's per_user_temp_dir.
    for key in ("TMPDIR", "TMP", "TEMP"):
        value = os.environ.get(key)
        if value and Path(value).is_dir():
            base = Path(value)
            break
    else:
        base = Path(tempfile.gettempdir()) if os.name == "nt" else Path("/tmp")
    if os.name != "nt":
        base = base / f"orcaslicer_{os.getuid()}"
    return base / "orcaslicer_model"


ROOT = model_root()
if os.name == "nt" or sys.platform == "darwin":
    ROOT = ROOT.resolve()
BINARY = HERE / ("fdm-orca.exe" if os.name == "nt" else "fdm-orca")
OUTPUT = Path.home() / "Pictures/FDM Preview"
COMMAND = [str(BINARY), str(ROOT), str(OUTPUT), "--events"]
lock = Lock()
latest = b"\n"
writer = None
snapshot = None


def publish(path=None, *, post_processed=False):
    global latest, snapshot
    with lock:
        old = snapshot
        snapshot = path if post_processed else None
        latest = str(path).encode("utf-8") + b"\n" if path else b"\n"
        if writer is not None:
            try:
                os.write(writer, latest)
            except BrokenPipeError:
                # Reopening the page replays the last event to a fresh renderer.
                pass
    if old is not None:
        old.unlink(missing_ok=True)


def attach(pipe):
    global writer
    with lock:
        writer = pipe
        if writer is not None:
            os.write(writer, latest)


def lifecycle(event, ctx):
    if event == orca.LifecycleEvent.ProjectClosed:
        publish()
    elif (
        event == orca.LifecycleEvent.GCodeExportFinished
        and ctx.code == orca.LifecycleEvtCode.Ok
    ):
        path = Path(ctx.msg)
        if os.name == "nt" or sys.platform == "darwin":
            # /var and /tmp can be aliases under /private on macOS.
            path = path.resolve()
        if (
            path.suffix == ".gcode"
            and path.is_relative_to(ROOT)
            and ".." not in path.parts
            and "\n" not in ctx.msg
            and "\r" not in ctx.msg
        ):
            publish(path)
        else:
            publish()


class Pipeline(orca.slicing.SlicingPipelineCapabilityBase):
    def get_name(self):
        return "3DPreview Post-processing"

    def execute(self, ctx):
        if ctx.step == orca.slicing.Step.psGCodePostProcess:
            # The working copy can disappear as soon as this callback returns.
            try:
                with open(ctx.gcode_path, "rb") as src:
                    if os.fstat(src.fileno()).st_size > 256 << 20:
                        return orca.ExecutionResult.success(
                            "3DPreview skipped a file over 256 MiB"
                        )
                    with tempfile.NamedTemporaryFile(
                        dir=HERE, suffix=".gcode", delete=False
                    ) as dst:
                        try:
                            shutil.copyfileobj(src, dst)
                            dst.flush()
                        except OSError:
                            os.unlink(dst.name)
                            raise
                publish(Path(dst.name), post_processed=True)
            except OSError as error:
                return orca.ExecutionResult.success(
                    f"3DPreview skipped post-processing ({error})"
                )
        return orca.ExecutionResult.success()
