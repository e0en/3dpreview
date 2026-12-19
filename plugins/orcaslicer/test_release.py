import tempfile
import unittest
from pathlib import Path

from verify_wheel import release_version, verify

from build import TAG, VERSION, WINDOWS_TAG, pack_wheel


class Release(unittest.TestCase):
    def test_tag_must_match_the_package_version(self):
        self.assertEqual(release_version(""), VERSION)
        self.assertEqual(release_version(f"orcaslicer-v{VERSION}"), VERSION)
        for wrong in (
            "orcaslicer-v999.999.999",
            f"v{VERSION}",
            f"orcaslicer-v{VERSION}-rc",
        ):
            with self.subTest(tag=wrong), self.assertRaises(ValueError):
                release_version(wrong)

    def test_rejects_wrong_platform_and_changed_wheel(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "fdm-orca"
            binary.write_bytes(b"renderer")
            wheel = Path(folder) / f"fdm_preview-{VERSION}-{TAG}.whl"
            pack_wheel(binary, wheel, TAG)
            verify(wheel, TAG)
            with self.assertRaisesRegex(ValueError, "Platform tag"):
                pack_wheel(binary, wheel, WINDOWS_TAG)
                verify(wheel, TAG)
            with wheel.open("ab") as stream:
                stream.write(b"changed")
            with self.assertRaisesRegex(ValueError, "checksum"):
                verify(wheel, TAG)
