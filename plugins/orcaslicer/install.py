"""Install FDM Preview in the OrcaSlicer Flatpak profile, or remove it."""

import argparse
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from run import APP, BINARY, HERE, MODULE, PACKAGE, PROFILE, STATE, write_plugin

MARKER = ".fdm-preview"
FILES = {MARKER, MODULE, STATE, BINARY.name}


def build():
    runtime = subprocess.check_output(
        ["flatpak", "info", "--show-runtime", APP], text=True
    ).strip()
    location = subprocess.check_output(
        ["flatpak", "info", "--show-location", runtime], text=True
    ).strip()
    # Link against the runtime's symbol versions even on hosts with newer glibc.
    (libm,) = (Path(location) / "files/lib").glob("*-linux-gnu/libm.so.6")
    target = BINARY.parents[1]
    target.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target) as link:
        (Path(link) / "libm.so").symlink_to(libm)
        subprocess.run(
            [
                "cargo",
                "rustc",
                "--locked",
                "--release",
                "--target-dir",
                target,
                "--bin",
                BINARY.name,
                "--",
                "-L",
                f"native={link}",
            ],
            cwd=HERE,
            check=True,
        )
    return BINARY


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
    parser.add_argument("--uninstall", action="store_true")
    args = parser.parse_args()
    profile = args.datadir.resolve()
    try:
        if args.uninstall:
            uninstall(profile)
            print(f"Removed FDM Preview from {profile}")
        else:
            install(profile, build(), args.output.resolve())
            print(f"Installed FDM Preview in {profile}. Start OrcaSlicer normally.")
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
