import json
import os
import tempfile
import unittest
from pathlib import Path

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
        code = (self.folder / MODULE).read_text()
        self.assertIn(f"COMMAND = {command!r}", code)
        self.assertNotIn("__PRESETS__", code)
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
        self.assertIn("ws://127.0.0.1:1234/test", code)
