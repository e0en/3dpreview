"""Launch the Linux Flatpak with a session-local 3DPreview page."""

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from zipimport import zipimporter

APP = "com.orcaslicer.OrcaSlicer"
HERE = Path(__file__).resolve().parent
PROFILE = Path.home() / ".var/app" / APP / "config/OrcaSlicer"
ROOT = HERE.parent.parent
RELEASE = ROOT / "build/fdm-preview-linux-x86_64.pyz"
BINARY = ROOT / "native/target/release/fdm-orca"
PAGE = "3DPreview"
ICON = "icon.svg"
PACKAGE = "fdm-preview"
MODULE = "orca_fdm_preview_plugin_any.py"
STATE = ".install_state.json"


def asset(name):
    if isinstance(__loader__, zipimporter):
        return __loader__.get_data(name)
    if name == ICON:
        return (ROOT / "public" / ICON).read_bytes()
    if name == "preview.html":
        return (ROOT / "build" / name).read_bytes()
    return (HERE / name).read_bytes()


def page_html(*, exported=False):
    return (
        asset("preview.html")
        .decode()
        .replace("__EXPORTED__", "yes" if exported else "no")
    )


def write_plugin(folder, *, endpoint=None, command=None):
    html = page_html()
    (folder / ICON).write_bytes(asset(ICON))
    # Permanent installs are built in a staging directory before the rename.
    icon = Path(command[0]).with_name(ICON) if command else folder / ICON
    code = asset("page.py").decode().replace('"__ICON__"', repr(str(icon)))
    code = code.replace('"__SESSION__"', repr(endpoint)).replace(
        '"__COMMAND__"', repr(command)
    )
    code = code.replace('"__HTML__"', repr(html))
    compile(code, MODULE, "exec")
    (folder / MODULE).write_text(code)
    state = {
        "enabled": True,
        "installed_version": "0.4.0",
        "capabilities": [{PAGE: True}],
        "permissions": {"process": [repr(command)] if command else []},
    }
    (folder / STATE).write_text(json.dumps(state))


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
    if (packages / PACKAGE / MODULE).exists():
        parser.error("3DPreview is installed. Start OrcaSlicer normally.")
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
            write_plugin(Path(package), endpoint=endpoint)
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
