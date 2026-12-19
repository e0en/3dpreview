"""Check the exact wheel that will be uploaded on a native release runner."""

import base64
import csv
import hashlib
import importlib
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from email.parser import BytesParser
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from build import MACOS_TAG, RELEASE, TAG, VERSION, WINDOWS_TAG

TAGS = {"linux": TAG, "win32": WINDOWS_TAG, "darwin": MACOS_TAG}


def release_version(tag):
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", VERSION):
        raise ValueError(f"Invalid plugin version {VERSION}")
    if tag and tag != f"orcaslicer-v{VERSION}":
        raise ValueError(f"Expected orcaslicer-v{VERSION}, got {tag}")
    return VERSION


def verify(wheel, tag):
    if wheel.name != f"fdm_preview-{VERSION}-{tag}.whl":
        raise ValueError(f"Unexpected wheel name {wheel.name}")
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    if wheel.with_suffix(".whl.sha256").read_text().split() != [digest, wheel.name]:
        raise ValueError("Wheel checksum mismatch")

    dist = f"fdm_preview-{VERSION}.dist-info"
    with zipfile.ZipFile(wheel) as archive:
        metadata = BytesParser().parsebytes(archive.read(f"{dist}/METADATA"))
        if metadata["Name"] != "fdm-preview" or metadata["Version"] != VERSION:
            raise ValueError("Wheel metadata does not match the release")
        if BytesParser().parsebytes(archive.read(f"{dist}/WHEEL"))["Tag"] != tag:
            raise ValueError("Platform tag mismatch")
        record = f"{dist}/RECORD"
        pending = set(archive.namelist())
        if len(pending) != len(archive.namelist()):
            raise ValueError("Duplicate wheel entry")
        for name, checksum, size in csv.reader(
            archive.read(record).decode().splitlines()
        ):
            pending.remove(name)
            if name == record:
                continue
            data = archive.read(name)
            encoded = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(
                b"="
            )
            if checksum != "sha256=" + encoded.decode() or int(size) != len(data):
                raise ValueError(f"Invalid RECORD entry for {name}")
        if pending:
            raise ValueError(f"Missing RECORD entries for {pending}")


def smoke_test(wheel):
    capabilities = []
    orca = SimpleNamespace(
        pages=SimpleNamespace(PagesPluginCapabilityBase=object),
        slicing=SimpleNamespace(SlicingPipelineCapabilityBase=object),
        base=object,
        plugin=lambda cls: cls,
        register_capability=capabilities.append,
    )
    with tempfile.TemporaryDirectory(prefix="3DPreview 한글 ") as folder:
        with zipfile.ZipFile(wheel) as archive:
            archive.extractall(folder)
        with (
            patch.dict(sys.modules, orca=orca),
            patch.object(sys, "path", [folder, *sys.path]),
        ):
            plugin = importlib.import_module("fdm_preview")
            package = plugin.Package()
            package.register_capabilities()
            page, pipeline = (cls() for cls in capabilities)
            if (
                page.get_name() != "3DPreview"
                or not pipeline.get_name()
                or not Path(page.get_icon()).is_file()
            ):
                raise ValueError("Invalid plugin registration")
            try:
                html = page.get_ui()
                if (
                    not plugin.ENDPOINT.startswith("ws://127.0.0.1:")
                    or plugin.ENDPOINT not in html
                ):
                    raise ValueError("Packaged renderer did not start")
                child = plugin.server
            finally:
                package.on_unload()
            if child.returncode != 0:
                raise ValueError("Renderer did not exit cleanly")
            binary = plugin.events.BINARY
            if sys.platform == "darwin":
                subprocess.run(
                    ["lipo", binary, "-verify_arch", "arm64", "x86_64"], check=True
                )
                subprocess.run(
                    ["codesign", "--verify", "--strict", "--all-architectures", binary],
                    check=True,
                )
            subprocess.run([binary, "--check"], check=True, timeout=15)


if __name__ == "__main__":
    version = release_version(os.environ.get("ORCA_RELEASE_TAG"))
    platform_tag = TAGS[sys.platform]
    package_path = RELEASE.parent / f"fdm_preview-{version}-{platform_tag}.whl"
    verify(package_path, platform_tag)
    smoke_test(package_path)
    print(f"Verified {package_path.name}")
