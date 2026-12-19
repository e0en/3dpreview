import csv
import importlib
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from build import MACOS_TAG, TAG, VERSION, WINDOWS_TAG, pack, pack_wheel
from install import install, uninstall
from run import BINARY, MODULE, PACKAGE, STATE, write_plugin


class Installation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.profile = self.root / "Orca profile"
        self.binary = self.root / "renderer"
        self.binary.write_bytes(b"first")
        self.output = self.root / "Saved images"
        self.folder = self.profile / "orca_plugins" / PACKAGE

    def test_install_update_remove(self):
        install(self.profile, self.binary, self.output)
        (self.folder / "tab.svg").write_text("previous icon")
        self.binary.write_bytes(b"updated")
        install(self.profile, self.binary, self.output)
        installed = self.folder / BINARY.name
        self.assertEqual(installed.read_bytes(), b"updated")
        command = [
            str(installed),
            f"/tmp/orcaslicer_{os.getuid()}/orcaslicer_model",
            str(self.output),
            "--page",
        ]
        state = json.loads((self.folder / STATE).read_text())
        self.assertEqual(state["permissions"], {"process": [repr(command)]})
        self.assertTrue(state["enabled"])
        self.assertEqual(state["capabilities"], [{"3DPreview": True}])
        code = (self.folder / MODULE).read_text()
        self.assertIn(f"COMMAND = {command!r}", code)
        icon = self.folder / "tab.png"
        self.assertEqual(
            icon.read_bytes(),
            (Path(__file__).resolve().parents[2] / "build/tab.png").read_bytes(),
        )
        self.assertIn(f"return {str(icon)!r}", code)
        self.assertIn('data-exported="no"', code)
        self.assertIn('data-endpoint="__ENDPOINT__"', code)
        self.assertNotIn("__HTML__", code)
        uninstall(self.profile)
        uninstall(self.profile)
        self.assertFalse(self.folder.exists())

    def test_unknown_contents_survive_update_and_removal(self):
        install(self.profile, self.binary, self.output)
        other = self.folder / "notes"
        other.write_text("keep")
        with self.assertRaises(ValueError):
            install(self.profile, self.binary, self.output)
        with self.assertRaises(ValueError):
            uninstall(self.profile)
        self.assertEqual(other.read_text(), "keep")

    def test_session_plugin_does_not_request_process_access(self):
        write_plugin(self.root, endpoint="ws://127.0.0.1:1234/test")
        state = json.loads((self.root / STATE).read_text())
        self.assertEqual(state["permissions"]["process"], [])
        code = (self.root / MODULE).read_text()
        self.assertIn("COMMAND = None", code)
        self.assertIn(f"return {str(self.root / 'tab.png')!r}", code)
        self.assertIn("ws://127.0.0.1:1234/test", code)

    def test_page_reads_current_slicer_language_on_each_open(self):
        write_plugin(self.root, endpoint="ws://127.0.0.1:1234/test")
        orca = SimpleNamespace(
            pages=SimpleNamespace(PagesPluginCapabilityBase=object),
            base=object,
            plugin=lambda cls: cls,
        )
        with patch.dict(sys.modules, orca=orca):
            page = runpy.run_path(str(self.root / MODULE))["Preview"]()
        self.assertIn('data-locale="en"', page.get_ui())
        info = {"language": "ko_KR"}
        orca.host = SimpleNamespace(app_info=lambda: info)
        self.assertIn('data-locale="ko_KR"', page.get_ui())
        info.clear()
        self.assertIn('data-locale="en"', page.get_ui())

    def test_archive_requires_no_compiler_and_rejects_missing_pages_before_update(self):
        binary = self.root / "fdm-orca"
        binary.write_text("#!/bin/sh\necho 'fdm-orca ready'\n")
        package = self.root / "installer.pyz"
        pack(binary, package)
        executable = self.root / "files/bin/orca-slicer"
        executable.parent.mkdir(parents=True)
        executable.write_bytes(b"PagesPluginCapabilityBase")
        flatpak = self.root / "flatpak"
        flatpak.write_text(
            '#!/bin/sh\ncase "$1" in\n'
            'info) if [ "$2" = "--show-location" ]; then echo "$PWD"; else echo "Version: $VERSION"; fi;;\n'
            'run) exec "${2#--command=}" "$4";;\n'
            "*) exit 2;;\nesac\n"
        )
        flatpak.chmod(0o700)
        command = [sys.executable, "-I", package, "--datadir", self.profile]
        env = {"PATH": str(self.root), "HOME": str(self.root), "VERSION": "2.5.0"}
        old = subprocess.run(
            command,
            check=False,
            cwd=self.root,
            env={**env, "VERSION": "2.4.99"},
            capture_output=True,
        )
        self.assertNotEqual(old.returncode, 0)
        self.assertIn(b"2.5 or later", old.stderr)
        self.assertFalse(self.folder.exists())
        subprocess.run(command, cwd=self.root, env=env, capture_output=True, check=True)
        installed = self.folder / BINARY.name
        self.assertEqual(installed.read_bytes(), binary.read_bytes())
        executable.write_bytes(b"old OrcaSlicer")
        before = installed.stat().st_ino
        failed = subprocess.run(
            command, check=False, cwd=self.root, env=env, capture_output=True
        )
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn(b"--preview FILE", failed.stderr)
        self.assertEqual(installed.stat().st_ino, before)
        flatpak.unlink()
        subprocess.run(
            [*command, "--uninstall"],
            cwd=self.root,
            env=env,
            capture_output=True,
            check=True,
        )
        self.assertFalse(self.folder.exists())

    def test_macos_wheel_resolves_per_user_temp_alias(self):
        binary = self.binary.rename(self.root / "fdm-orca")
        wheel = self.root / f"fdm_preview-{VERSION}-{MACOS_TAG}.whl"
        pack_wheel(binary, wheel, MACOS_TAG)
        with zipfile.ZipFile(wheel) as z:
            self.assertIn(
                b"Tag: cp312-cp312-macosx_12_0_universal2\n",
                z.read(f"fdm_preview-{VERSION}.dist-info/WHEEL"),
            )
            self.assertEqual(z.read("fdm_preview/fdm-orca"), binary.read_bytes())
            z.extractall(self.root)

        actual = self.root / "private" / "var"
        actual.mkdir(parents=True)
        alias = self.root / "var"
        alias.symlink_to(actual, target_is_directory=True)
        orca = SimpleNamespace(
            slicing=SimpleNamespace(SlicingPipelineCapabilityBase=object),
            LifecycleEvent=SimpleNamespace(ProjectClosed=1, GCodeExportFinished=2),
            LifecycleEvtCode=SimpleNamespace(Ok=0),
        )
        with (
            patch.dict(sys.modules, orca=orca),
            patch.dict(os.environ, TMPDIR=str(alias), TMP=str(self.root)),
            patch.object(sys, "platform", "darwin"),
        ):
            api = runpy.run_path(str(self.root / "fdm_preview" / "events.py"))
            root = Path(f"orcaslicer_{os.getuid()}") / "orcaslicer_model"
            self.assertEqual(api["ROOT"], actual.resolve() / root)
            plate = root / "한글 plate" / "Metadata" / ".1.0.gcode"
            api["lifecycle"](2, SimpleNamespace(code=0, msg=str(alias / plate)))
            reader, writer = os.pipe()
            self.addCleanup(os.close, reader)
            self.addCleanup(os.close, writer)
            api["attach"](writer)
            self.assertEqual(
                os.read(reader, 4096), str(actual.resolve() / plate).encode() + b"\n"
            )
            api["attach"](None)

    def test_windows_wheel_bundles_only_the_windows_renderer(self):
        binary = self.binary.rename(self.root / "fdm-orca.exe")
        wheel = self.root / f"fdm_preview-{VERSION}-{WINDOWS_TAG}.whl"
        pack_wheel(binary, wheel, WINDOWS_TAG)
        with zipfile.ZipFile(wheel) as z:
            self.assertEqual(z.read("fdm_preview/fdm-orca.exe"), binary.read_bytes())
            self.assertNotIn("fdm_preview/fdm-orca", z.namelist())
            self.assertIn(
                b"Tag: cp312-cp312-win_amd64\n",
                z.read(f"fdm_preview-{VERSION}.dist-info/WHEEL"),
            )
            self.assertIn("fdm_preview/events.py", z.namelist())

    def test_wheel_replays_events_and_keeps_only_the_latest_snapshot(self):
        wheel = self.root / f"fdm_preview-{VERSION}-{TAG}.whl"
        binary = self.binary.rename(self.root / "fdm-orca")
        pack_wheel(binary, wheel, TAG)
        dist = f"fdm_preview-{VERSION}.dist-info"
        with zipfile.ZipFile(wheel) as z:
            self.assertIn(f"Tag: {TAG}", z.read(f"{dist}/WHEEL").decode())
            record = csv.reader(z.read(f"{dist}/RECORD").decode().splitlines())
            self.assertEqual({row[0] for row in record}, set(z.namelist()))
            self.assertNotIn(b"__EXPORTED__", z.read("fdm_preview/preview.html"))
            z.extractall(self.root)
        registered = []
        orca = SimpleNamespace(
            pages=SimpleNamespace(PagesPluginCapabilityBase=object),
            slicing=SimpleNamespace(
                SlicingPipelineCapabilityBase=object,
                Step=SimpleNamespace(psGCodePostProcess=1),
            ),
            LifecycleEvent=SimpleNamespace(ProjectClosed=1, GCodeExportFinished=2),
            LifecycleEvtCode=SimpleNamespace(Ok=0),
            ExecutionResult=SimpleNamespace(success=lambda *args: True),
            base=object,
            plugin=lambda cls: cls,
            register_capability=registered.append,
        )
        with (
            patch.dict(sys.modules, orca=orca),
            patch.object(sys, "path", [str(self.root), *sys.path]),
        ):
            plugin = importlib.import_module("fdm_preview")
            package = plugin.Package()
            package.register_capabilities()
            page, pipeline = [cls() for cls in registered]
            events = plugin.events
            path = events.ROOT / "한글 plate.gcode"
            page.on_lifecycle_event(2, SimpleNamespace(code=0, msg=str(path)))
            page.on_lifecycle_event(2, SimpleNamespace(code=1, msg="error"))
            reader, writer = os.pipe()
            self.addCleanup(os.close, reader)
            self.addCleanup(os.close, writer)
            os.set_blocking(reader, False)
            events.attach(writer)
            self.assertEqual(os.read(reader, 4096), os.fsencode(path) + b"\n")
            working = self.root / "plate.gcode.pp"
            working.write_bytes(b"G1 X10")
            ctx = SimpleNamespace(step=1, gcode_path=working)
            self.assertTrue(pipeline.execute(ctx))
            first = events.snapshot
            self.assertEqual(first.read_bytes(), working.read_bytes())
            self.assertTrue(pipeline.execute(ctx))
            self.assertFalse(first.exists())
            second = events.snapshot
            working.unlink()
            self.assertEqual(second.read_bytes(), b"G1 X10")
            page.on_lifecycle_event(1, None)
            self.assertFalse(second.exists())
            self.assertEqual(events.latest, b"\n")
            page.on_lifecycle_event(
                2,
                SimpleNamespace(code=0, msg=str(events.ROOT / ".." / "private.gcode")),
            )
            self.assertEqual(events.latest, b"\n")
            events.attach(None)
