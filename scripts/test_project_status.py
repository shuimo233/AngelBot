"""The daily status command must not depend on a real checkout or a desktop build."""

from contextlib import redirect_stdout
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import project_status


HEAD = "a" * 40
TREE = "b" * 40


class ProjectStatusTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.current = self.root / "dist/windows/current"
        self.exe = self.current / project_status.LOCAL_EXE
        self.metadata = self.current / "build.json"
        self.history_available = True
        link = patch.object(project_status, "correct_launcher", return_value=True)
        self.launcher = link.start()
        self.addCleanup(link.stop)

    def build(self, **overrides):
        self.exe.parent.mkdir(parents=True, exist_ok=True)
        self.exe.write_bytes(b"desktop")
        fields = dict(version="0.2.0", commit=HEAD, tree=TREE, built_at="2026-12-14T09:30:00Z",
                      sha256=hashlib.sha256(b"desktop").hexdigest().upper())
        self.metadata.write_text(json.dumps(fields | overrides), encoding="utf-8")

    def git(self, root, command, *args):
        if command == "rev-parse":
            return f"{HEAD}\n{TREE}"
        if command == "branch":
            return "codex/example"
        if command == "rev-list":
            if not self.history_available:
                raise subprocess.CalledProcessError(128, "git")
            return "3\t1" if args[-1] == "HEAD...refs/remotes/origin/main" else "2\t0"
        if command == "worktree":
            return f"worktree {self.root}\0HEAD {HEAD}\0\0worktree {self.root / '私人 工作树'}\0\0"
        if command == "status":
            return "?? 私人文件\0"
        self.fail(f"Unexpected Git command {command}")

    def report(self, expected=0):
        output = io.StringIO()
        with patch.object(project_status, "git", self.git), redirect_stdout(output):
            self.assertEqual(project_status.main(self.root), expected, output.getvalue())
        return output.getvalue()

    def test_without_desktop_only_counts_top_level_history_and_flags_separate_installer(self):
        (self.root / "dist/windows-trial/one/nested").mkdir(parents=True)
        (self.root / "dist/windows-trial/file").touch()
        for name in ("first", "second"):
            (self.root / "dist/windows/previous" / name).mkdir(parents=True)
        nsis = self.root / "src-tauri/target/release/bundle/nsis"
        nsis.mkdir(parents=True)
        (nsis / "setup.exe").touch()
        output = self.report()
        for part in ("codex/example", HEAD[:12], "领先 3，落后 1", "有未提交改动",
                     "其他工作树有改动 1 个", "尚未构建", "windows-trial 1 个目录",
                     "previous 2 个目录", "独立构建批次"):
            self.assertIn(part, output)
        self.assertNotIn("私人", output)
        self.assertFalse(self.current.exists())

    def test_bad_shortcut_is_reported_even_when_the_hash_matches(self):
        self.build()
        self.launcher.return_value = False
        self.assertIn("快捷方式", self.report(1))

    def test_source_matches_by_tree_even_if_commit_changed(self):
        self.build(commit="c" * 40)
        output = self.report()
        local_time = datetime(2026, 12, 14, 9, 30, tzinfo=timezone.utc).astimezone()
        for part in ("v0.2.0", "c" * 12, f"{local_time:%Y-%m-%d %H:%M}", "SHA256 一致",
                     "与 HEAD 的文件树一致"):
            self.assertIn(part, output)

    def test_older_source_and_unknown_history_are_distinguished(self):
        self.build(commit="c" * 40, tree="d" * 40)
        self.assertIn("桌面版落后 HEAD 2 个提交", self.report())
        self.history_available = False
        output = self.report()
        self.assertIn("origin/main 无法比较", output)
        self.assertIn("文件树不同", output)

    def test_invalid_or_missing_record_and_executable_require_action(self):
        self.build()
        self.exe.write_bytes(b"replaced")
        self.assertIn("SHA256 不匹配", self.report(1))
        self.assertEqual(self.exe.read_bytes(), b"replaced")
        self.exe.unlink()
        self.assertIn("程序缺失", self.report(1))
        self.metadata.unlink()
        self.assertIn("build.json", self.report(1))
        self.metadata.write_text("{", encoding="utf-8")
        self.assertIn("npm run desktop:build", self.report(1))
        for fields in ({"tree": "d" * 40}, {"commit": "short"}, {"built_at": None}):
            with self.subTest(fields=fields):
                self.build(**fields)
                self.assertIn("build.json", self.report(1))


if __name__ == "__main__":
    unittest.main()
