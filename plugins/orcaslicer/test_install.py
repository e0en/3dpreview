import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from install import install, uninstall
from run import BINARY, MODULE, PACKAGE, STATE, write_plugin

from build import pack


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
