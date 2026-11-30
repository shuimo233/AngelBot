"""Replay a disconnection between two project file writes in the isolated desktop."""

from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import sqlite3

from desktop_model_recovery import _complete_png, _replace_report, run_native_spec
from native_uia_smoke import desktop_runtime_directory, isolated_environment


PROJECT = "Two-file recovery"
FILES = {"recovery-first.txt": "first durable checkpoint", "recovery-second.txt": "second verified deliverable"}
FIRST, SECOND = FILES
REQUEST = (f"请在当前项目依次创建 {FIRST} 和 {SECOND}，内容分别为 "
           f"{FILES[FIRST]} 和 {FILES[SECOND]}。每份写入后读回核对，完成后提供两份文件的可点击链接。")
CONTINUATION = "继续"
FINAL = "两份文件均已读回核对。"
OPERATIONS = [
    ("recovery-write-first", "write_file", FIRST),
    ("recovery-read-first", "read_file", FIRST),
    ("recovery-write-second", "write_file", SECOND),
    ("recovery-read-second", "read_file", SECOND),
]


def recovery_script(phase: str) -> list[dict]:
    history = [REQUEST] if phase == "first" else [REQUEST, CONTINUATION]
    script = []
    for call_id, name, path in OPERATIONS[:1] if phase == "first" else OPERATIONS[1:]:
        arguments = {"path": path}
        if name == "write_file":
            arguments["content"] = FILES[path] + "\n"
        script.append({"type": "tool_calls", "expectUserContentIncludes": history,
                       "calls": [{"id": call_id, "name": name, "arguments": arguments}]})
    if phase == "first":
        script.append({"type": "disconnect"})
    else:
        links = "、".join(f"[{name}](angelbot-file:{name})" for name in FILES)
        script.append({"type": "text", "text": f"{FINAL}\n\n{links}", "expectUserContentIncludes": history})
    return script


def verify_project(runtime: Path, project: Path, session_id: str, phase: str) -> list[dict]:
    expected = OPERATIONS[:1] if phase == "first" else OPERATIONS
    paths = [FIRST] if phase == "first" else list(FILES)
    assert sorted(path.name for path in project.iterdir()) == sorted(paths), "Unexpected project files"
    for name in paths:
        assert (project / name).read_bytes() == (FILES[name] + "\n").encode(), f"Unexpected bytes in {name}"
    database = runtime / "angelbot-data/data.db"
    with contextlib.closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)) as db:
        operations = db.execute(
            "SELECT session_id, call_id, tool_name, tool_input, tool_output, success FROM agent_steps "
            "WHERE tool_name IN ('read_file','write_file') ORDER BY rowid"
        ).fetchall()
        users = db.execute("SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY rowid",
                           (session_id,)).fetchall()
        assert users == ([(REQUEST,)] if phase == "first" else [(REQUEST,), (CONTINUATION,)]), users
        assert len(operations) == len(expected), [(op[1], op[2]) for op in operations]
        for row, (call_id, name, path) in zip(operations, expected, strict=True):
            owner, actual_call, tool, arguments, output, success = row
            assert (owner, actual_call, tool, success) == (session_id, call_id, name, 1), row
            assert json.loads(arguments)["path"] == path, row
            if name == "read_file":
                assert FILES[path] in output, row
        assert not db.execute("SELECT count(*) FROM task_runs WHERE status IN ('running','awaiting_confirmation')").fetchone()[0]
    return [{"callId": call_id, "toolName": name, "path": path} for call_id, name, path in expected]


def run_two_file_recovery(root: Path, prepare_binary, configure_port, skip_build: bool, keep_data: bool) -> int:
    base = root / "src-tauri/target/e2e/two-file-recovery"
    base.mkdir(parents=True, exist_ok=True)
    report = {"status": "running", "provider": "desktop-e2e-scripted", "phases": {}}
    with (contextlib.closing(sqlite3.connect(base / ".run-lock.sqlite3", timeout=0)) as lock,
          desktop_runtime_directory("angelbot-two-file-", keep_data) as runtime):
        lock.execute("BEGIN IMMEDIATE")
        for artifact in ("first.json", "reopen.json", "first.png", "reopen.png", "acceptance.json"):
            (base / artifact).unlink(missing_ok=True)
        _replace_report(base / "acceptance.json", json.dumps(report, ensure_ascii=False, indent=2))
        project = runtime / "project"
        project.mkdir()
        if keep_data:
            print(f"Two-file recovery data retained: {runtime}", flush=True)
        npx = "npx.cmd" if os.name == "nt" else "npx"
        stage = "prepare"
        try:
            first_workspace = None
            for phase in ("first", "reopen"):
                env = {key: value for key, value in isolated_environment().items()
                       if not key.startswith(("ANGELBOT_", "VITE_ANGELBOT_"))}
                env.update({
                    "ANGELBOT_DESKTOP_E2E": "1", "VITE_ANGELBOT_DESKTOP_E2E": "1",
                    "ANGELBOT_DESKTOP_E2E_DATA_DIR": str(runtime / "angelbot-data"),
                    "ANGELBOT_DESKTOP_E2E_TWO_FILE_RECOVERY": phase,
                    "ANGELBOT_DESKTOP_E2E_TWO_FILE_FIXTURE": json.dumps({
                        "evidence": str(base), "project": str(project), "projectName": PROJECT,
                        "request": REQUEST, "continuation": CONTINUATION, "final": FINAL, "files": FILES,
                    }, ensure_ascii=False),
                    "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT": json.dumps(recovery_script(phase), ensure_ascii=False),
                    "WEBVIEW2_USER_DATA_FOLDER": str(runtime / "webview"),
                    "APPDATA": str(runtime), "LOCALAPPDATA": str(runtime),
                })
                prepare_binary(npx, env, skip_build or phase != "first")
                stage = phase
                configure_port(env)
                run_native_spec(root, npx, env)
                proof = json.loads((base / f"{phase}.json").read_text(encoding="utf-8"))
                workspace = (proof["workspaceId"], proof["sessionId"])
                assert proof["phase"] == phase and all(workspace) and _complete_png(base / f"{phase}.png")
                if phase == "first":
                    assert proof["interruptedAfterFirstWrite"] is True and proof["openedFileAtFailure"] == FIRST
                    first_workspace = workspace
                else:
                    assert workspace == first_workspace and proof["openedFiles"] == list(FILES), proof
                proof["receipts"] = verify_project(runtime, project, proof["sessionId"], phase)
                report["phases"][phase] = proof
            report["status"] = "passed"
        except BaseException as error:
            report.update(status="failed", failure={"stage": stage, "type": type(error).__name__})
            raise
        finally:
            _replace_report(base / "acceptance.json", json.dumps(report, ensure_ascii=False, indent=2))
            print(f"Two-file recovery evidence: {base / 'acceptance.json'}", flush=True)
    return 0
