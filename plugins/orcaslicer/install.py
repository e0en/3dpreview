"""Install 3DPreview in the OrcaSlicer Flatpak profile, or remove it."""

import argparse
import mmap
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import webbrowser
from pathlib import Path
from zipimport import zipimporter

from run import (
    APP,
    BINARY,
    ICON,
    MODULE,
    PACKAGE,
    PROFILE,
    RELEASE,
    STATE,
    asset,
    page_html,
    write_plugin,
)

MARKER = ".fdm-preview"
FILES = {MARKER, ICON, MODULE, STATE, BINARY.name, "tab.svg"}


def check_flatpak(binary):
    info = subprocess.check_output(
        ["flatpak", "info", APP], env={**os.environ, "LC_ALL": "C"}, text=True
    )
    version = re.search(r"^ *Version: +v?(\d+)\.(\d+)", info, re.MULTILINE)
    if version and tuple(map(int, version.groups())) < (2, 5):
        raise ValueError("3DPreview requires OrcaSlicer 2.5 or later.")
    # Some Flatpak builds omit the version. Check Pages independently.
    location = subprocess.check_output(
        ["flatpak", "info", "--show-location", APP], text=True
    ).strip()
    executable = Path(location) / "files/bin/orca-slicer"
    if executable.is_file():
        with (
            executable.open("rb") as f,
            mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data,
        ):
            if data.find(b"PagesPluginCapabilityBase") < 0:
                raise ValueError(
                    "3DPreview requires OrcaSlicer 2.5 or later with Python Pages."
                )
    # This also catches missing shared libraries and inaccessible install paths.
    result = subprocess.check_output(
        ["flatpak", "run", f"--command={binary}", APP, "--check"], text=True, timeout=20
    )
    if "fdm-orca ready" not in result.splitlines():
        raise ValueError("The renderer could not run inside this Flatpak.")


def preview(binary, source, output):
    if not source.is_file():
        raise ValueError(f"Expected an exported G-code file: {source}")
    with subprocess.Popen(
        [binary, source, output, "--file"], stdout=subprocess.PIPE, text=True
    ) as server:
        try:
            endpoint = server.stdout.readline().strip()
            if not endpoint.startswith("ws://127.0.0.1:"):
                raise ValueError("Renderer could not start.")
            page = binary.with_name("preview.html")
            html = page_html(exported=True).replace("__ENDPOINT__", endpoint)
            page.write_text(html)
            if not webbrowser.open(page.as_uri()):
                raise ValueError("Could not open the default browser.")
            print("Preview running. Press Ctrl+C to stop.", flush=True)
            server.wait()
        finally:
            if server.poll() is None:
                server.terminate()


def check_package(folder):
    if folder.is_symlink():
        raise ValueError(f"Refusing to replace symlink {folder}")
    if folder.exists():
        marker = folder / MARKER
        if (
            not marker.is_file()
            or marker.read_text() != PACKAGE
            or any(
                p.name not in FILES or p.is_symlink() or not p.is_file()
                for p in folder.iterdir()
            )
        ):
            raise ValueError(f"Unrecognized plugin contents in {folder}")


def install(profile, binary, output):
    folder = profile / "orca_plugins" / PACKAGE
    check_package(folder)
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=profile) as temp:
        stage = Path(temp) / "new"
        stage.mkdir(mode=0o700)
        shutil.copy(binary, stage / BINARY.name)
        command = [
            str(folder / BINARY.name),
            f"/tmp/orcaslicer_{os.getuid()}/orcaslicer_model",
            str(output),
            "--page",
        ]
        write_plugin(stage, command=command)
        (stage / MARKER).write_text(PACKAGE)
        old = Path(temp) / "old"
        if folder.exists():
            folder.rename(old)
        try:
            stage.rename(folder)
        except OSError:
            if old.exists():
                old.rename(folder)
            raise


def uninstall(profile):
    folder = profile / "orca_plugins" / PACKAGE
    check_package(folder)
    if folder.exists():
        for name in FILES:
            (folder / name).unlink(missing_ok=True)
        folder.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--datadir", type=Path, default=PROFILE)
    parser.add_argument(
        "--output", type=Path, default=Path.home() / "Pictures/FDM Preview"
    )
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--uninstall", action="store_true")
    action.add_argument(
        "--preview",
        type=Path,
        metavar="FILE",
        help="Preview an exported file in a browser without installing OrcaSlicer",
    )
    args = parser.parse_args()
    profile = args.datadir.resolve()
    try:
        if args.uninstall:
            uninstall(profile)
            print(f"Removed 3DPreview from {profile}")
            return
        if not isinstance(__loader__, zipimporter):
            if not RELEASE.is_file():
                parser.error(f"Download {RELEASE.name} and run it with python3.")
            os.execv(sys.executable, [sys.executable, str(RELEASE), *sys.argv[1:]])
        if platform.system() != "Linux" or platform.machine() != "x86_64":
            parser.error("This package requires Linux x86-64.")
        output = args.output.resolve()
        cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
        parent = cache if args.preview else profile
        parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=parent) as temp:
            binary = Path(temp) / BINARY.name
            binary.write_bytes(asset(BINARY.name))
            binary.chmod(0o700)
            if args.preview:
                preview(binary, args.preview.resolve(), output)
                return
            check_flatpak(binary)
            install(profile, binary, output)
            print(f"Installed 3DPreview in {profile}. Start OrcaSlicer normally.")
    except KeyboardInterrupt:
        return
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        if args.preview or args.uninstall:
            parser.error(str(error))
        parser.error(f"{error} To view an exported slice, use --preview FILE.")


if __name__ == "__main__":
    main()
