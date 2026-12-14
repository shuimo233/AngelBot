"""Replay a disconnection between two project file writes in the isolated desktop."""

from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import sqlite3

from desktop_e2e import run_native_spec
from desktop_model_recovery import _complete_png, _replace_report
from native_uia_smoke import desktop_runtime_directory, isolated_environment


PROJECT = "Two-file recovery"
FILES = {"recovery-first.txt": "first durable checkpoint", "recovery-second.txt": "second verified deliverable"}
FIRST, SECOND = FILES
REQUEST = (f"请在当前项目依次创建 {FIRST} 和 {SECOND}，内容分别为 "
           f"{FILES[FIRST]} 和 {FILES[SECOND]}。每份写入后读回核对，完成后提供两份文件的可点击链接。")
CONTINUATION = "继续"
FINAL = "两份文件均已读回核对。"
PARTIAL = "仍在传输的半句-native-incomplete"
HAND_EDIT = "手动备注：周五先请北馆同学试用。"
STOP_REQUEST = "请检查刚才的交付，等我停止，不使用工具。"
RESTART_PHASES = ("offline", "resumed", "stopped")
OPERATIONS = [
    ("recovery-write-first", "write_file", FIRST),
    ("recovery-read-first", "read_file", FIRST),
    ("recovery-write-second", "write_file", SECOND),
    ("recovery-read-second", "read_file", SECOND),
]


def recovery_script(phase: str) -> list[dict]:
    if phase == "stopped":
        return [{"type": "text", "text": "unexpected-replay-after-stop"}]
    if phase not in ("first", "reopen", "offline", "resumed"):
        raise ValueError(f"Unknown file recovery phase: {phase}")
    history = [REQUEST, CONTINUATION] if phase == "reopen" else [REQUEST]
    script = []
    if phase == "resumed":
        # A fresh call ID must not authorize the same write over the user's edit.
        script.append({"type": "tool_calls", "expectUserContentIncludes": history, "calls": [{
            "id": "duplicate-write", "name": "write_file",
            "arguments": {"path": FIRST, "content": FILES[FIRST] + "\n"},
        }]})
    for call_id, name, path in OPERATIONS[:1] if phase in ("first", "offline") else OPERATIONS[1:]:
        arguments = {"path": path}
        if name == "write_file":
            arguments["content"] = FILES[path] + "\n"
        script.append({"type": "tool_calls", "expectUserContentIncludes": history,
                       "calls": [{"id": call_id, "name": name, "arguments": arguments}]})
        if name == "write_file":
            written = {"callId": call_id, "toolName": name, "contains": "文件写入成功"}
            fault = {"type": "disconnect_once", "expectUserContentIncludes": history,
                     "expectToolOutputs": [written]}
            if phase == "offline":
                # Stay offline across driver teardown, well beyond the first retry.
                script.extend([{**fault, "partial": PARTIAL}] + [fault] * 8)
            elif phase == "reopen":
                script.extend([{**fault, "partial": PARTIAL}, fault])
    if phase == "first":
        script.append({"type": "disconnect"})
    elif phase in ("reopen", "resumed"):
        links = "、".join(f"[{name}](angelbot-file:{name})" for name in FILES)
        receipts = [written, {"callId": "recovery-read-second", "toolName": "read_file", "contains": FILES[SECOND]}]
        if phase == "resumed":
            receipts.append({"callId": "recovery-read-first", "toolName": "read_file", "contains": HAND_EDIT})
            receipts.append({"callId": "duplicate-write", "toolName": "write_file", "contains": "本次未重复执行"})
        script.append({"type": "text", "text": f"{FINAL}\n\n{links}", "expectUserContentIncludes": history,
                       "expectToolOutputs": receipts})
        if phase == "resumed":
            script.extend([{"type": "disconnect_once", "expectUserContentIncludes": [STOP_REQUEST],
                            "expectToolOutputs": []}] * 8)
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


def verify_retries(runtime: Path, session_id: str, reply_id: str) -> list[int]:
    database = runtime / "angelbot-data/data.db"
    with contextlib.closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)) as db:
        events = db.execute(
            "SELECT sequence, event_type, payload FROM agent_run_events WHERE run_id=? AND session_id=? "
            "AND event_type IN ('ModelRetry','MessageDelta') ORDER BY sequence", (reply_id, session_id),
        ).fetchall()
    markers = [seq for seq, kind, body in events
               if kind == "MessageDelta" and json.loads(body)["data"]["delta"] == PARTIAL]
    retries = [seq for seq, kind, _ in events if kind == "ModelRetry"]
    assert len(markers) == 1 and len(retries) == 2 and markers[0] < retries[0], (markers, retries)
    return retries


def verify_restart(runtime: Path, project: Path, proof: dict, phases: dict) -> None:
    """The first process exits before assistant settlement. Inspect its append-only journal."""
    session_id, phase = proof["sessionId"], proof["phase"]
    database = runtime / "angelbot-data/data.db"
    with contextlib.closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True)) as db:
        events = db.execute(
            "SELECT run_id, sequence, event_type, payload FROM agent_run_events "
            "WHERE session_id=? AND event_type IN ('ToolExecutionEnd','ModelRetry') ORDER BY rowid",
            (session_id,),
        ).fetchall()
        users = db.execute("SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY rowid",
                           (session_id,)).fetchall()
        runs = db.execute("SELECT id, status FROM task_runs WHERE session_id=? ORDER BY rowid", (session_id,)).fetchall()
    proof["runs"] = runs
    tools = [(run, seq, json.loads(body)["data"]) for run, seq, kind, body in events if kind == "ToolExecutionEnd"]
    expected = OPERATIONS[:1] if phase == "offline" else OPERATIONS
    assert [(tool["call_id"], tool["tool_name"], tool["success"]) for _, _, tool in tools] == [
        (call_id, name, True) for call_id, name, _ in expected
    ], [(run, tool["call_id"]) for run, _, tool in tools]
    proof["receipts"] = [{"runId": run, "sequence": seq, "callId": tool["call_id"]} for run, seq, tool in tools]
    first_run, written, _ = tools[0]
    retries = [(run, seq) for run, seq, kind, _ in events if kind == "ModelRetry"]
    assert any(run == first_run and seq > written for run, seq in retries), retries
    first = project / FIRST
    original = (FILES[FIRST] + "\n").encode()
    if phase == "offline":
        assert users == [(REQUEST,)] and runs == [(first_run, "running")], (users, runs)
        assert first.read_bytes() == original and not (project / SECOND).exists()
        with first.open("ab") as file:
            file.write((HAND_EDIT + "\n").encode())
    else:
        assert users == [(REQUEST,), (STOP_REQUEST,)], users
        if phase == "stopped":
            assert runs == phases["resumed"]["runs"], "A new task started after Stop"
        assert sorted(path.name for path in project.iterdir()) == sorted(FILES)
        assert (project / SECOND).read_bytes() == (FILES[SECOND] + "\n").encode()
        assert [run for run, _, _ in tools[1:]] == [proof["replyId"]] * (len(OPERATIONS) - 1)
        assert HAND_EDIT in tools[1][2]["output"]
        assert first.stat().st_mtime_ns == phases["offline"]["firstModifiedNs"], "First file was rewritten"
        assert (proof["replyId"], "completed") in runs and runs[-1] == (proof["stopId"], "stopped"), runs
        assert any(run == proof["stopId"] for run, _ in retries), retries
        assert not any(status in ("running", "awaiting_confirmation") for _, status in runs), runs
    assert first.read_bytes() == original + (HAND_EDIT + "\n").encode()
    proof["firstModifiedNs"] = first.stat().st_mtime_ns
    proof["retrySequences"] = [{"runId": run, "sequence": seq} for run, seq in retries]


def run_two_file_recovery(root: Path, prepare_binary, configure_port, skip_build: bool, keep_data: bool,
                          *, restart: bool = False) -> int:
    base = root / "src-tauri/target/e2e" / ("restart-recovery" if restart else "two-file-recovery")
    base.mkdir(parents=True, exist_ok=True)
    report = {"status": "running", "provider": "desktop-e2e-scripted", "phases": {}}
    with (contextlib.closing(sqlite3.connect(base / ".run-lock.sqlite3", timeout=0)) as lock,
          desktop_runtime_directory("angelbot-two-file-", keep_data) as runtime):
        lock.execute("BEGIN IMMEDIATE")
        phases = RESTART_PHASES if restart else ("first", "reopen")
        artifacts = [f"{phase}.{ext}" for phase in phases for ext in ("json", "png")]
        for artifact in [*artifacts, "retry.png", "acceptance.json"]:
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
            for phase in phases:
                env = {key: value for key, value in isolated_environment().items()
                       if not key.startswith(("ANGELBOT_", "VITE_ANGELBOT_"))}
                env.update({
                    "ANGELBOT_DESKTOP_E2E": "1", "VITE_ANGELBOT_DESKTOP_E2E": "1",
                    "ANGELBOT_DESKTOP_E2E_DATA_DIR": str(runtime / "angelbot-data"),
                    "ANGELBOT_DESKTOP_E2E_TWO_FILE_RECOVERY": phase,
                    "ANGELBOT_DESKTOP_E2E_TWO_FILE_FIXTURE": json.dumps({
                        "evidence": str(base), "project": str(project), "projectName": PROJECT,
                        "request": REQUEST, "continuation": CONTINUATION, "final": FINAL, "files": FILES,
                        "partial": PARTIAL, "handEdit": HAND_EDIT, "stopRequest": STOP_REQUEST,
                    }, ensure_ascii=False),
                    "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT": json.dumps(recovery_script(phase), ensure_ascii=False),
                    "WEBVIEW2_USER_DATA_FOLDER": str(runtime / "webview"),
                    "APPDATA": str(runtime), "LOCALAPPDATA": str(runtime),
                })
                prepare_binary(npx, env, skip_build or phase != phases[0])
                stage = phase
                configure_port(env)
                run_native_spec(root, npx, env)
                proof = json.loads((base / f"{phase}.json").read_text(encoding="utf-8"))
                workspace = (proof["workspaceId"], proof["sessionId"])
                assert proof["phase"] == phase and all(workspace) and _complete_png(base / f"{phase}.png")
                if phase == phases[0]:
                    first_workspace = workspace
                else:
                    assert workspace == first_workspace, proof
                if restart:
                    verify_restart(runtime, project, proof, report["phases"])
                elif phase == "first":
                    assert proof["interruptedAfterFirstWrite"] is True and proof["openedFileAtFailure"] == FIRST
                else:
                    assert proof["openedFiles"] == list(FILES), proof
                    assert _complete_png(base / "retry.png")
                    proof["retrySequences"] = verify_retries(runtime, proof["sessionId"], proof["replyId"])
                if not restart:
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
