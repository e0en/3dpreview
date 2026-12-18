"""Launch the Linux Flatpak with a session-local FDM Preview page."""

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

APP = "com.orcaslicer.OrcaSlicer"
HERE = Path(__file__).resolve().parent
PROFILE = Path.home() / ".var/app" / APP / "config/OrcaSlicer"
BINARY = HERE.parent.parent / "native/target/release/fdm-orca"
PAGE = "FDM Preview"


def plugin(endpoint):
    html = (HERE / "preview.html").read_text()
    presets = (HERE / "../../src/presets.json").read_text()
    html = html.replace("__ENDPOINT__", json.dumps(endpoint)).replace(
        "__PRESETS__", presets
    )
    return f'''# /// script
# requires-python = ">=3.12"
# [tool.orcaslicer.plugin]
# name = "FDM Preview for OrcaSlicer"
# description = "Render the latest sliced plate locally"
# author = "FDM Preview"
# version = "0.1.0"
# ///
import orca


class Preview(orca.pages.PagesPluginCapabilityBase):
    def get_name(self):
        return "{PAGE}"

    def get_ui(self):
        return {html!r}


@orca.plugin
class Package(orca.base):
    def register_capabilities(self):
        orca.register_capability(Preview)
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--x11", action="store_true", help="Use X11, including virtual displays"
    )
    parser.add_argument("--datadir", type=Path, default=PROFILE)
    parser.add_argument(
        "--output",
        type=Path,
        default=Path.home() / "Pictures/FDM Preview",
        help="Directory for saved PNGs",
    )
    parser.add_argument("files", type=Path, nargs="*")
    args = parser.parse_args()
    if not BINARY.is_file():
        parser.error("Build fdm-orca first. See plugins/orcaslicer/README.md.")
    profile = args.datadir.resolve()
    packages = profile / "orca_plugins"
    packages.mkdir(parents=True, exist_ok=True)
    cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "fdm-orca"
    cache.mkdir(parents=True, exist_ok=True)
    temp = Path(tempfile.mkdtemp(dir=cache))
    root = temp / f"orcaslicer_{os.getuid()}/orcaslicer_model"
    with (
        tempfile.TemporaryDirectory(prefix="fdm-preview-", dir=packages) as package,
        subprocess.Popen(
            [BINARY, root, args.output.resolve()], stdout=subprocess.PIPE, text=True
        ) as server,
    ):
        try:
            endpoint = server.stdout.readline().strip()
            if not endpoint.startswith("ws://127.0.0.1:"):
                raise RuntimeError("Renderer failed to start")
            folder = Path(package)
            (folder / "orca_fdm_preview_plugin_any.py").write_text(plugin(endpoint))
            state = {
                "enabled": True,
                "installed_version": "0.1.0",
                "capabilities": [{PAGE: True}],
            }
            (folder / ".install_state.json").write_text(json.dumps(state))
            result = subprocess.run(
                [
                    "flatpak",
                    "run",
                    *(
                        ["--socket=x11", "--nosocket=wayland", "--env=GDK_BACKEND=x11"]
                        if args.x11
                        else []
                    ),
                    f"--env=TMPDIR={temp}",
                    APP,
                    "--datadir",
                    profile,
                    *(f.resolve() for f in args.files),
                ],
                check=False,
            )
        finally:
            server.terminate()
    # Preserve recovery files if Orca exited unexpectedly or left a project behind.
    if result.returncode == 0 and not any(root.glob("*/*/lock.txt")):
        shutil.rmtree(temp)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
