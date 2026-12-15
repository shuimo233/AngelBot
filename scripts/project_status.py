#!/usr/bin/env python3
"""Read-only local overview of the checkout and the current Windows desktop build."""

from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess

from release import DAILY_LINK, LOCAL_EXE, ROOT, SEMVER, file_hash


REBUILD = "运行 npm run desktop:build 更新桌面版"


def git(root: Path, *args: str) -> str:
    # Don't refresh the index on disk or fetch missing objects in a partial clone.
    result = subprocess.run(
        ["git", "--no-optional-locks", *args], cwd=root, check=True,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"}, capture_output=True, encoding="utf-8",
        errors="replace",
    )
    return result.stdout.rstrip("\n")


def distance(root: Path, ref: str) -> tuple[int, int] | None:
    try:
        counts = git(root, "rev-list", "--count", "--left-right", f"HEAD...{ref}")
    except subprocess.CalledProcessError:
        return None  # A local checkout may lack origin/main or the recorded build commit.
    ahead, behind = counts.split()
    return int(ahead), int(behind)


def dirty(root: Path) -> bool:
    return bool(git(root, "status", "--porcelain", "-z", "--untracked-files=normal"))


def other_worktrees(root: Path) -> str:
    changed = unknown = 0
    records = git(root, "worktree", "list", "--porcelain", "-z")
    for record in records.split("\0\0"):
        if not record or "\0bare\0" in record:
            continue
        path = Path(record.split("\0", 1)[0].removeprefix("worktree "))
        if path == root:
            continue
        try:
            changed += dirty(path)
        except (OSError, subprocess.CalledProcessError):
            unknown += 1
    return f"其他工作树有改动 {changed} 个" + (f"，无法检查 {unknown} 个" if unknown else "")


def correct_launcher(current: Path) -> bool:
    if os.name != "nt":
        return True
    link = current.parent / DAILY_LINK
    if not link.is_file():
        return False
    try:
        result = subprocess.run([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference = 'Stop'; "
            "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:DAILY_LINK); "
            "if ($s.TargetPath -ne $env:DAILY_APP -or $s.Arguments) {exit 1}",
        ], env={**os.environ, "DAILY_LINK": str(link), "DAILY_APP": str(current / LOCAL_EXE)},
           capture_output=True, timeout=10)
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def desktop_status(root: Path, head: str, tree: str) -> int:
    current = root / "dist/windows/current"
    if not current.exists():
        print("桌面版  本机尚未构建")
        return 0
    try:
        build = json.loads((current / "build.json").read_text(encoding="utf-8-sig"))
        version = build["version"]
        commit, built_tree = build["commit"], build["tree"]
        date = datetime.fromisoformat(build["built_at"]).astimezone()
        if not (SEMVER.fullmatch(version) and re.fullmatch("[0-9a-f]{40}", commit)
                and re.fullmatch("[0-9a-f]{40}", built_tree)
                and re.fullmatch("[0-9a-fA-F]{64}", build["sha256"])):
            raise ValueError
        if commit == head and built_tree != tree:
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        print(f"桌面版  current/build.json 缺失或无效，请{REBUILD}")
        return 1

    label = f"桌面版  v{version}  {commit[:12]}  {date:%Y-%m-%d %H:%M}"
    try:
        digest = file_hash(current / LOCAL_EXE)
    except OSError:
        print(f"{label}  程序缺失或无法读取，请{REBUILD}")
        return 1
    if digest != build["sha256"].lower():
        print(f"{label}  程序 SHA256 不匹配，请{REBUILD}")
        return 1
    if not correct_launcher(current):
        print(f"{label}  无法确认日用快捷方式指向当前程序，请{REBUILD}")
        return 1
    print(f"{label}  SHA256 一致")
    if built_tree == tree:
        print("源码    与 HEAD 的文件树一致")
    else:
        delta = distance(root, commit)
        if delta and not delta[1]:
            print(f"源码    桌面版落后 HEAD {delta[0]} 个提交，可{REBUILD}")
        else:
            print(f"源码    桌面版与 HEAD 的文件树不同，请核对分支后再{REBUILD}")
    return 0


def directory_count(path: Path) -> int:
    return sum(entry.is_dir() for entry in path.iterdir()) if path.is_dir() else 0


def main(root: Path = ROOT) -> int:
    try:
        head, tree = git(root, "rev-parse", "HEAD", "HEAD^{tree}").splitlines()
        branch = git(root, "branch", "--show-current") or "分离 HEAD"
        delta = distance(root, "refs/remotes/origin/main")
        comparison = f"领先 {delta[0]}，落后 {delta[1]}" if delta else "无法比较"
        print(f"代码    {branch}  {head[:12]}  相对本地 origin/main {comparison}")
        state = "有未提交改动" if dirty(root) else "干净"
        print(f"工作区  {state}，{other_worktrees(root)}")
    except (OSError, subprocess.CalledProcessError):
        print("无法读取 Git 状态，请检查 Git 和当前仓库")
        return 1

    result = desktop_status(root, head, tree)
    trials = directory_count(root / "dist/windows-trial")
    previous = directory_count(root / "dist/windows/previous")
    print(f"历史    windows-trial {trials} 个目录，previous {previous} 个目录")
    nsis = root / "src-tauri/target/release/bundle/nsis"
    if any(path.is_file() for path in nsis.glob("*.exe")):
        print("安装包  NSIS 属于独立构建批次，未与当前桌面版核对")
    return result


if __name__ == "__main__":
    raise SystemExit(main())
