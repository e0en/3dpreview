"""Build the self-contained x86-64 Linux installer on a maintainer machine."""

import hashlib
import platform
import subprocess
import tempfile
import zipfile
from pathlib import Path

from run import BINARY, HERE, RELEASE, ROOT


def build():
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("Build this package on x86-64 Linux.")
    subprocess.run(
        ["node_modules/.bin/tsc", "--noEmit", "-p", HERE], cwd=ROOT, check=True
    )
    subprocess.run(["node", HERE / "bundle.mjs"], cwd=ROOT, check=True)
    subprocess.run(["node", "licenses.mjs"], cwd=ROOT, check=True)
    target = BINARY.parents[1]
    target.mkdir(parents=True, exist_ok=True)
    # Link the final executable against a stable glibc baseline, independently
    # of the distribution and of any Flatpak runtime on the build machine.
    with tempfile.TemporaryDirectory(dir=target) as temp:
        linker = Path(temp) / "cc"
        linker.write_text('#!/bin/sh\nexec zig cc -target x86_64-linux-gnu.2.28 "$@"\n')
        linker.chmod(0o700)
        subprocess.run(
            [
                "cargo",
                "rustc",
                "--release",
                "--locked",
                "--target-dir",
                target,
                "--bin",
                BINARY.name,
                "--",
                "-C",
                "linker-flavor=gcc",
                "-C",
                f"linker={linker}",
            ],
            cwd=HERE,
            check=True,
        )
    subprocess.run([BINARY, "--check"], check=True)
    pack(BINARY, RELEASE)
    print(RELEASE)


def pack(binary, release):
    release.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=release.parent) as temp:
        archive = Path(temp) / release.name
        archive.write_bytes(b"#!/usr/bin/env python3\n")
        with zipfile.ZipFile(archive, "a", compression=zipfile.ZIP_DEFLATED) as z:
            z.write(HERE / "install.py", "__main__.py")
            for p in [
                binary,
                HERE / "run.py",
                HERE / "page.py",
                ROOT / "build/preview.html",
                ROOT / "public/icon.svg",
                ROOT / "public/licenses.txt",
                ROOT / "LICENSE",
                HERE / "README.md",
            ]:
                z.write(p, p.name)
            files = (
                subprocess.check_output(
                    [
                        "git",
                        "ls-files",
                        "-z",
                        "native",
                        "plugins/orcaslicer",
                        "src",
                        "studio.mjs",
                        "licenses.mjs",
                        "tsconfig.json",
                        "public/icon.svg",
                        "assets",
                        "package.json",
                        "package-lock.json",
                    ],
                    cwd=ROOT,
                )
                .decode()
                .split("\0")
            )
            for name in files:
                if name:
                    z.write(ROOT / name, f"source/{name}")
        archive.chmod(0o755)
        archive.replace(release)
    digest = hashlib.sha256(release.read_bytes()).hexdigest()
    release.with_suffix(".pyz.sha256").write_text(f"{digest}  {release.name}\n")


if __name__ == "__main__":
    build()
