"""Build 3DPreview for Linux, Windows x64 or macOS Universal 2."""

import argparse
import base64
import csv
import hashlib
import io
import os
import platform
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from run import BINARY, HERE, RELEASE, ROOT

VERSION = "0.9.5"
TAG = "cp312-cp312-manylinux_2_28_x86_64"
WHEEL = RELEASE.parent / f"fdm_preview-{VERSION}-{TAG}.whl"
WINDOWS_TAG = "cp312-cp312-win_amd64"
WINDOWS_TARGET = "x86_64-pc-windows-gnu"
WINDOWS_WHEEL = RELEASE.parent / f"fdm_preview-{VERSION}-{WINDOWS_TAG}.whl"
MACOS_TAG = "cp312-cp312-macosx_12_0_universal2"
MACOS_WHEEL = RELEASE.parent / f"fdm_preview-{VERSION}-{MACOS_TAG}.whl"


def build_macos(target):
    target.mkdir(parents=True, exist_ok=True)
    native = platform.system() == "Darwin"
    env = dict(os.environ, MACOSX_DEPLOYMENT_TARGET="12.0")
    if not native and not env.get("SDKROOT"):
        raise SystemExit("Set SDKROOT to a macOS SDK when cross-compiling.")
    lipo = "lipo" if native else "llvm-lipo"
    command = ["cargo", "build", "--release", "--locked", "--target-dir", target]
    inputs = []
    with tempfile.TemporaryDirectory(dir=target) as temp:
        for arch in ("aarch64", "x86_64"):
            triple = f"{arch}-apple-darwin"
            command.extend(["--target", triple])
            inputs.append(target / triple / "release" / BINARY.name)
            if not native:
                linker = Path(temp) / arch
                linker.write_text(
                    f'#!/bin/sh\nexec clang --target={arch}-apple-macos12 -fuse-ld=lld -Wl,-adhoc_codesign "$@"\n'
                )
                linker.chmod(0o700)
                env[f"CARGO_TARGET_{arch.upper()}_APPLE_DARWIN_LINKER"] = str(linker)
        subprocess.run(command, cwd=HERE, env=env, check=True)
        binary = Path(temp) / BINARY.name
        subprocess.run([lipo, "-create", *inputs, "-output", binary], check=True)
        subprocess.run([lipo, binary, "-verify_arch", "arm64", "x86_64"], check=True)
        if native:
            subprocess.run(["codesign", "--force", "--sign", "-", binary], check=True)
            subprocess.run(["codesign", "--verify", "--strict", binary], check=True)
            subprocess.run([binary, "--check"], check=True)
        pack_wheel(binary, MACOS_WHEEL, MACOS_TAG)
    print(MACOS_WHEEL)


def build_windows(target):
    lld = shutil.which("ld.lld")
    if not lld or not shutil.which("x86_64-w64-mingw32-gcc"):
        raise SystemExit(
            "Install MinGW-w64 GCC and LLVM LLD to cross-compile for Windows."
        )
    # Use LLD for the final PE link. The GNU linker in binutils 2.47 produced
    # an executable that crashed before main in Wine 11.23.
    with tempfile.TemporaryDirectory(dir=target) as temp:
        (Path(temp) / "ld").symlink_to(lld)
        (Path(temp) / "x86_64-w64-mingw32-ld").symlink_to(lld)
        subprocess.run(
            [
                "cargo",
                "rustc",
                "--release",
                "--locked",
                "--target",
                WINDOWS_TARGET,
                "--target-dir",
                target,
                "--bin",
                BINARY.name,
                "--",
                "-C",
                f"link-arg=-B{temp}/",
                "-C",
                "strip=symbols",
            ],
            cwd=HERE,
            check=True,
        )
    binary = target / WINDOWS_TARGET / "release" / "fdm-orca.exe"
    pack_wheel(binary, WINDOWS_WHEEL, WINDOWS_TAG)
    print(WINDOWS_WHEEL)


def build_assets():
    subprocess.run(
        ["node", "node_modules/typescript/bin/tsc", "--noEmit", "-p", HERE],
        cwd=ROOT,
        check=True,
    )
    subprocess.run(["node", HERE / "bundle.mjs"], cwd=ROOT, check=True)
    subprocess.run(["node", "licenses.mjs"], cwd=ROOT, check=True)


def build(windows=False, macos=False, reuse_assets=False):
    linux = platform.system() == "Linux" and platform.machine() == "x86_64"
    native_windows = (
        windows and platform.system() == "Windows" and platform.machine() == "AMD64"
    )
    if (
        not linux
        and not native_windows
        and not (macos and platform.system() == "Darwin")
    ):
        raise SystemExit("Use Linux x64 or select the wheel for this host.")
    if not reuse_assets:
        build_assets()
    target = BINARY.parents[1]
    if macos:
        build_macos(Path(os.environ.get("CARGO_TARGET_DIR", target)).resolve())
        return
    target.mkdir(parents=True, exist_ok=True)
    if native_windows:
        subprocess.run(
            ["cargo", "build", "--release", "--locked", "--target-dir", target],
            cwd=HERE,
            check=True,
        )
        pack_wheel(BINARY.with_suffix(".exe"), WINDOWS_WHEEL, WINDOWS_TAG)
        print(WINDOWS_WHEEL)
        return
    if windows:
        build_windows(target)
        return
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
    pack_wheel(BINARY, WHEEL, TAG)
    print(WHEEL)


def source_files():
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
    return sorted((set(files) | {"plugins/orcaslicer/events.py"}) - {""})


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
                ROOT / "build/tab.png",
                ROOT / "public/licenses.txt",
                ROOT / "LICENSE",
                HERE / "README.md",
            ]:
                z.write(p, p.name)
            for name in source_files():
                z.write(ROOT / name, f"source/{name}")
        archive.chmod(0o755)
        archive.replace(release)
    digest = hashlib.sha256(release.read_bytes()).hexdigest()
    release.with_suffix(".pyz.sha256").write_text(f"{digest}  {release.name}\n")


def pack_wheel(binary, wheel, tag):
    """Bundle one platform renderer with the shared offline page and sources."""
    dist = f"fdm_preview-{VERSION}.dist-info"
    records = io.StringIO()
    rows = csv.writer(records)
    wheel.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(wheel, "w", compression=zipfile.ZIP_DEFLATED) as z:

        def add(name, data):
            z.writestr(name, data)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(
                b"="
            )
            rows.writerow([name, "sha256=" + digest.decode(), len(data)])

        page = (
            (HERE / "page.py")
            .read_text(encoding="utf-8")
            .encode()
            .split(b"# ///\n", 1)[1]
            .replace(b'"__COMMAND__"', b'"wheel"')
        )
        add("fdm_preview/__init__.py", page)
        add("fdm_preview/events.py", (HERE / "events.py").read_bytes())
        for path in (
            binary,
            ROOT / "build/preview.html",
            ROOT / "build/tab.png",
            ROOT / "public/licenses.txt",
            ROOT / "LICENSE",
            HERE / "README.md",
        ):
            data = path.read_bytes()
            if path.name == "preview.html":
                data = data.replace(b"__EXPORTED__", b"no")
            add(f"fdm_preview/{path.name}", data)
        sources = io.BytesIO()
        with zipfile.ZipFile(sources, "w", zipfile.ZIP_DEFLATED) as source:
            for name in source_files():
                source.write(ROOT / name, name)
        add("fdm_preview/source.zip", sources.getvalue())
        add(
            f"{dist}/METADATA",
            (
                f"Metadata-Version: 2.1\nName: fdm-preview\nVersion: {VERSION}\n"
                "Summary: 3DPreview for OrcaSlicer\nAuthor: 3DPreview\nLicense: AGPL-3.0-or-later\n\n"
            ).encode(),
        )
        add(f"{dist}/top_level.txt", b"fdm_preview\n")
        add(
            f"{dist}/WHEEL",
            f"Wheel-Version: 1.0\nGenerator: 3DPreview\nRoot-Is-Purelib: false\nTag: {tag}\n".encode(),
        )
        rows.writerow([f"{dist}/RECORD", "", ""])
        z.writestr(f"{dist}/RECORD", records.getvalue())
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    wheel.with_suffix(".whl.sha256").write_bytes(
        f"{digest}  {wheel.name}\n".encode("ascii")
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--windows", action="store_true", help="Build only the Windows x64 wheel"
    )
    group.add_argument(
        "--macos", action="store_true", help="Build only the macOS Universal 2 wheel"
    )
    group.add_argument(
        "--assets-only",
        action="store_true",
        help="Prepare the offline UI and licenses for all platforms",
    )
    parser.add_argument(
        "--reuse-assets",
        action="store_true",
        help="Use the offline UI and licenses from --assets-only",
    )
    args = parser.parse_args()
    if args.assets_only:
        build_assets()
    else:
        build(windows=args.windows, macos=args.macos, reuse_assets=args.reuse_assets)
