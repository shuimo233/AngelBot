"""Local promotion must leave a usable desktop, even when linking fails."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import release


class LocalDesktopTests(unittest.TestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        # Match release.ROOT even when Windows supplies an 8.3 alias for TEMP.
        root = Path(storage.name).resolve()
        self.build = root / "compiled"
        self.build.mkdir()
        self.dest = root / "windows"
        self.active = self.dest / "current"
        self.source = self.build / "angelbot.exe"
        self.current = self.active / release.LOCAL_EXE
        self.source.write_bytes(b"first")
        self.revision = ("a" * 40, "b" * 40)

    def promote(self):
        release.install_desktop(self.build, self.dest, self.revision)

    @patch("release.set_shortcut")
    def test_promote_repeat_and_rollback_copy(self, shortcut):
        self.promote()
        self.promote()
        shortcut.assert_called_with(self.dest / "AngelBot (default release).lnk", self.current)
        self.assertFalse((self.dest / "previous").exists())
        self.assertEqual(self.current.read_bytes(), b"first")
        before = (self.active / "build.json").read_bytes()
        self.assertEqual(json.loads(before)["tree"], self.revision[1])
        self.assertEqual(json.loads(before)["sha256"], hashlib.sha256(b"first").hexdigest())
        self.source.write_bytes(b"next")
        self.revision = ("c" * 40, "d" * 40)
        self.promote()
        previous, = (self.dest / "previous").iterdir()
        self.assertEqual((previous / release.LOCAL_EXE).read_bytes(), b"first")
        self.assertEqual((previous / "build.json").read_bytes(), before)
        self.assertEqual(self.current.read_bytes(), b"next")
        self.assertEqual(json.loads((self.active / "build.json").read_bytes())["commit"], self.revision[0])

    @patch("release.set_shortcut")
    def test_shortcut_failure_restores_both_files(self, shortcut):
        self.promote()
        before = (self.active / "build.json").read_bytes()
        self.source.write_bytes(b"different")
        shortcut.side_effect = OSError("cannot create shortcut")
        with self.assertRaisesRegex(OSError, "shortcut"):
            self.promote()
        self.assertEqual(self.current.read_bytes(), b"first")
        self.assertEqual((self.active / "build.json").read_bytes(), before)

    @patch("release.set_shortcut")
    def test_damaged_copy_does_not_displace_active_executable(self, shortcut):
        self.promote()
        self.source.write_bytes(b"next")
        with patch("release.shutil.copy2", side_effect=lambda src, dst: dst.write_bytes(b"partial")):
            with self.assertRaisesRegex(RuntimeError, "verification"):
                self.promote()
        self.assertEqual(self.current.read_bytes(), b"first")
        self.assertEqual(shortcut.call_count, 1)

    @patch("release.set_shortcut")
    def test_repair_incomplete_build_preserves_old_contents(self, shortcut):
        self.promote()
        (self.active / "build.json").write_bytes(b"{broken")
        self.promote()
        self.assertEqual(json.loads((self.active / "build.json").read_bytes())["commit"], self.revision[0])
        self.current.unlink()
        self.promote()
        self.assertEqual(self.current.read_bytes(), b"first")
        self.assertEqual(len(list((self.dest / "previous").iterdir())), 2)

    @unittest.skipUnless(os.name == "nt", "Windows shortcut")
    def test_installers_use_separate_link_and_explicit_cargo_target(self):
        installers = self.build / "release/bundle/nsis"
        installers.mkdir(parents=True)
        (installers / "candidate.exe").write_bytes(b"fake")
        with patch.dict(os.environ, CARGO_TARGET_DIR=str(self.build)), \
                patch("release.set_shortcut") as shortcut:
            self.assertEqual(release.link_windows_build(), 0)
            shortcut.assert_called_once_with(
                release.ROOT / "dist/windows/installers/Installers (default NSIS).lnk", installers.resolve()
            )

    @patch("release.set_shortcut")
    def test_repair_invalid_timestamp_for_identical_program(self, shortcut):
        self.promote()
        path = self.active / "build.json"
        path.write_text(json.dumps(json.loads(path.read_bytes()) | {"built_at": "bad"}), encoding="utf-8")
        self.promote()
        self.assertNotEqual(json.loads(path.read_bytes())["built_at"], "bad")

    @unittest.skipUnless(os.name == "nt", "Windows build")
    def test_cannot_relabel_cached_executable_if_build_outputs_elsewhere(self):
        cached = self.build / "src-tauri/target/local-desktop/release/angelbot.exe"
        cached.parent.mkdir(parents=True)
        cached.write_bytes(b"stale")
        with patch("release.ROOT", self.build), patch("release.check_release", return_value=[]), \
                patch("release.desktop_revision", return_value=self.revision), \
                patch("release.subprocess.run"), patch("release.install_desktop") as install:
            with self.assertRaisesRegex(FileNotFoundError, "fresh desktop"):
                release.build_desktop()
            install.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows build")
    def test_source_drift_cannot_promote(self):
        with patch("release.ROOT", self.build), patch("release.check_release", return_value=[]), \
                patch("release.subprocess.run"), patch("release.install_desktop") as install, \
                patch("release.desktop_revision", side_effect=[self.revision, ("c" * 40, "d" * 40)]):
            with self.assertRaisesRegex(RuntimeError, "Source changed"):
                release.build_desktop()
            install.assert_not_called()
