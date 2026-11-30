"""Native model-boundary recovery proof; no credentials, remote site or other app."""

from __future__ import annotations

import contextlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys

from native_uia_smoke import desktop_runtime_directory, isolated_environment


PHASE_SCREENSHOTS = {"first": ("failure.png", "first.png"), "reopen": ("reopen.png",)}
PHASE_MESSAGES = {"first": 8, "reopen": 10}
STAGE_LABELS = {
    "prepare": "准备隔离桌面程序",
    "first": "首次会话与停止",
    "reopen": "重开会话",
    "database": "核对持久回执",
    "cleanup": "结束隔离运行",
}


class RecoveryEvidenceError(RuntimeError):
    """A required artifact from the current journey was missing or incomplete."""


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _replace_report(path: Path, content: str) -> None:
    pending = path.with_name(f"{path.name}.tmp")
    pending.write_text(content, encoding="utf-8")
    pending.replace(path)


def _markdown_report(report: dict) -> str:
    status = report["status"]
    verdict = {"running": "进行中", "passed": "通过", "failed": "未通过"}[status]
    lines = ["# 模型中断与恢复验收", "", f"**本次验收{verdict}。**", "",
             "在隔离的 Windows 桌面程序里，用确定性脚本模型模拟一次请求失败。",
             "后续消息明确要求不再调用工具。验收核对先前的查询回执和重开后的会话记录。", ""]
    if status == "failed":
        failure = report["failure"]
        lines.extend([f"停在「{STAGE_LABELS[failure['stage']]}」。"])
        if "evidenceIssue" in failure:
            lines.append(failure["evidenceIssue"])
        lines.extend(["运行终端保留了失败诊断。", ""])

    phases = report["phases"]
    if "first" in phases:
        first = phases["first"]
        lines.extend([
            "- 出现失败提示后，从「检查模型连接」打开设置并返回。原消息和只读回执仍在。 [故障界面](failure.png)",
            f"- 下一条普通消息成功。原生停止后又完成一条独立消息，共 {first['messageCount']} 条。"
            f" 停止回执耗时 {first['stopMilliseconds']} ms。 [恢复与停止界面](first.png) · [阶段断言](first.json)",
        ])
    if "reopen" in phases:
        reopened = phases["reopen"]
        lines.append(f"- 重开保留之前的记录并完成下一条消息，共 {reopened['messageCount']} 条。"
                     " [重开界面](reopen.png) · [阶段断言](reopen.json)")
    if status == "passed":
        lines.append(f"- SQLite 中有 {report['readOnlyReceiptCount']} 条只读工具回执和 "
                     f"{report['stoppedRuns']} 条停止记录。活动任务 {report['activeTasks']}，"
                     f"自动化运行 {report['automationRuns']}。")
    if status == "failed" and not phases:
        lines.append("本次尚无完整的阶段证据。")
    lines.extend(["", "[机器可读报告](acceptance.json)", ""])
    return "\n".join(lines)


def _publish_report(evidence: Path, report: dict) -> None:
    reports = (("acceptance.md", _markdown_report(report)),
               ("acceptance.json", json.dumps(report, ensure_ascii=False, indent=2) + "\n"))
    # Invalidate the entry point first, and only show a new pass once the JSON is available.
    for name, content in (reversed(reports) if report["status"] == "passed" else reports):
        _replace_report(evidence / name, content)


def _complete_png(path: Path) -> bool:
    try:
        with path.open("rb") as image:
            if image.read(8) != b"\x89PNG\r\n\x1a\n" or image.seek(0, os.SEEK_END) < 45:
                return False
            image.seek(-12, os.SEEK_END)
            return image.read() == b"\x00\x00\x00\x00IEND\xaeB`\x82"
    except OSError:
        return False


def _read_phase_evidence(evidence: Path, phase: str) -> dict:
    phase_name = f"{phase}.json"
    try:
        result = json.loads((evidence / phase_name).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise RecoveryEvidenceError(f"无法读取本次阶段报告 `{phase_name}`。") from error
    required_flag = "nativeStopButton" if phase == "first" else "historyRetained"
    if (not isinstance(result, dict) or result.get("phase") != phase or result.get("status") != "passed"
            or result.get("ordinaryMessageCompleted") is not True or result.get(required_flag) is not True
            or type(result.get("messageCount")) is not int or result["messageCount"] != PHASE_MESSAGES[phase]
            or type(result.get("readOnlyReceiptCount")) is not int or result["readOnlyReceiptCount"] != 1):
        raise RecoveryEvidenceError(f"本次阶段报告 `{phase_name}` 的断言证据不完整。")
    if phase == "first" and (type(result.get("stopMilliseconds")) is not int or result["stopMilliseconds"] < 0):
        raise RecoveryEvidenceError(f"本次阶段报告 `{phase_name}` 缺少停止耗时。")
    incomplete = [name for name in PHASE_SCREENSHOTS[phase] if not _complete_png(evidence / name)]
    if incomplete:
        names = "、".join(f"`{name}`" for name in incomplete)
        raise RecoveryEvidenceError(f"本次截图缺失或不完整。请查看 {names}。")
    return result


def recovery_environment(runtime: Path, evidence: Path, phase: str) -> dict[str, str]:
    env = {key: value for key, value in isolated_environment().items()
           if not key.startswith(("ANGELBOT_", "VITE_ANGELBOT_"))}
    expected = ["native-recovery-initial", "native-recovery-next"]
    # The existing Text assertion deliberately fails after the read-only tool.
    # Failed replies do not advance the script. The next ordinary user message
    # supplies the missing marker, so the same model can recover without reload.
    script = [{"type": "text", "text": "后续消息已完成：native-recovery-ok",
               "expectUserContentIncludes": expected}]
    if phase == "first":
        script.insert(0, {"type": "tool_calls", "text": "先只读核对当前自动化。", "calls": [
            {"id": "native-recovery-list", "name": "list_automations", "arguments": {}}]})
        script.extend([
            {"type": "pending"},
            {"type": "text", "text": "停止后新任务已完成：native-stop-next-ok",
             "expectUserContentIncludes": [*expected, "native-stop-initial", "native-stop-next"]},
        ])
    elif phase == "reopen":
        script[0].update(text="重开后已接续：native-recovery-reopened",
                         expectUserContentIncludes=[*expected, "native-recovery-reopen"])
    else:
        raise ValueError(f"Unknown recovery phase: {phase}")
    env.update({
        "ANGELBOT_DESKTOP_E2E": "1",
        "VITE_ANGELBOT_DESKTOP_E2E": "1",
        "ANGELBOT_DESKTOP_E2E_DATA_DIR": str(runtime / "angelbot-data"),
        "ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY": phase,
        "ANGELBOT_DESKTOP_E2E_RECOVERY_EVIDENCE_DIR": str(evidence),
        "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT": json.dumps(script, ensure_ascii=False),
        "WEBVIEW2_USER_DATA_FOLDER": str(runtime / "webview"),
        "APPDATA": str(runtime), "LOCALAPPDATA": str(runtime),
    })
    return env


def run_native_spec(root: Path, npx: str, env: dict[str, str], spec: str | None = None):
    command = [npx, "wdio", "run", "e2e/wdio.conf.mjs"]
    if spec:
        command.extend(["--spec", f"e2e/specs/{spec}"])
    subprocess.run(command, cwd=root, env=env, check=True)


def run_conversation_presentation(root: Path, prepare_binary, configure_port,
                                  skip_build: bool, *, composer_queue: bool = False) -> int:
    journey = "composer-queue" if composer_queue else "conversation-presentation"
    evidence = root / "src-tauri/target/e2e" / journey
    evidence.mkdir(parents=True, exist_ok=True)
    npx = "npx.cmd" if os.name == "nt" else "npx"
    with desktop_runtime_directory("angelbot-recovery-") as runtime:
        env = recovery_environment(runtime, evidence, "first")
        prepare_binary(npx, env, skip_build)
        for phase in ("first", "reopen"):
            env = recovery_environment(runtime, evidence, phase)
            replies = [{"type": "pending"}, {"type": "pending"}] if composer_queue else [
                {"type": "text", "text": "native-ui-idle-ok",
                 "expectUserContentIncludes": ["native-ui-idle"]},
                {"type": "pending"},
            ]
            env["ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT"] = json.dumps(replies)
            prepare_binary(npx, env, True)
            configure_port(env)
            run_native_spec(root, npx, env, f"{journey}.e2e.mjs")
    print(f"Native {journey} evidence: {evidence}", flush=True)
    return 0


def run_model_recovery(root: Path, prepare_binary, configure_port, skip_build: bool,
                       keep_data: bool, inspect: bool) -> int:
    evidence = root / "src-tauri/target/e2e/model-recovery"
    evidence.mkdir(parents=True, exist_ok=True)
    # Keep the lock file in place so all processes contend for the same SQLite file.
    with contextlib.closing(sqlite3.connect(evidence / ".run-lock.sqlite3", timeout=0)) as lock:
        try:
            lock.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode & 0xff != sqlite3.SQLITE_BUSY:
                raise
            print(f"另一次模型恢复验收正在使用证据目录 {evidence}。请等它结束后再运行。",
                  file=sys.stderr, flush=True)
            return 1
        return _run_model_recovery(root, evidence, prepare_binary, configure_port, skip_build, keep_data, inspect)


def _run_model_recovery(root: Path, evidence: Path, prepare_binary, configure_port,
                        skip_build: bool, keep_data: bool, inspect: bool) -> int:
    report = {"status": "running", "provider": "desktop-e2e-scripted",
              "scope": "native-main-conversation-and-reopen", "phases": {},
              "startedAt": _timestamp(), "screenshots": []}
    _publish_report(evidence, report)
    stage = "prepare"
    try:
        # Only these files belong to this journey. Leave independent screenshots intact.
        for name in (*PHASE_SCREENSHOTS["first"], *PHASE_SCREENSHOTS["reopen"], "inspection.json", "inspection-done"):
            (evidence / name).unlink(missing_ok=True)
        for phase in PHASE_SCREENSHOTS:
            (evidence / f"{phase}.json").write_text(json.dumps({"status": "not_started", "phase": phase}), encoding="utf-8")
        with desktop_runtime_directory("angelbot-recovery-", keep_data) as runtime:
            if keep_data:
                print(f"Isolated recovery data retained: {runtime}", flush=True)
            npx = "npx.cmd" if os.name == "nt" else "npx"
            env = recovery_environment(runtime, evidence, "first")
            prepare_binary(npx, env, skip_build)
            for phase, screenshots in PHASE_SCREENSHOTS.items():
                stage = phase
                env = recovery_environment(runtime, evidence, phase)
                prepare_binary(npx, env, True)
                configure_port(env)
                if inspect and phase == "reopen":
                    env["ANGELBOT_DESKTOP_E2E_RECOVERY_INSPECT"] = "1"
                    (evidence / "inspection-done").unlink(missing_ok=True)
                phase_path = evidence / f"{phase}.json"
                phase_path.write_text(json.dumps({"status": "running"}), encoding="utf-8")
                run_native_spec(root, npx, env)
                report["phases"][phase] = _read_phase_evidence(evidence, phase)
                report["screenshots"].extend(screenshots)
            stage = "database"
            with contextlib.closing(sqlite3.connect(
                    f"{(runtime / 'angelbot-data/data.db').as_uri()}?mode=ro", uri=True)) as db:
                receipts = db.execute("SELECT tool_name, success FROM agent_steps ORDER BY rowid").fetchall()
                if receipts != [("list_automations", 1), ("agent_loop", 0)]:
                    raise AssertionError(f"Read-only tool was replayed or failed: {receipts}")
                if db.execute("SELECT count(*) FROM task_runs WHERE status IN ('running','awaiting_confirmation')").fetchone()[0]:
                    raise AssertionError("Recovery left an active task")
                if db.execute("SELECT count(*) FROM automation_runs").fetchone()[0]:
                    raise AssertionError("Recovery unexpectedly ran an automation")
                if db.execute("SELECT count(*) FROM task_runs WHERE status='stopped' AND resumable=0 AND step_count=0").fetchone()[0] != 1:
                    raise AssertionError("Pending model stop was not durably recorded without a fake tool")
            stage = "cleanup"
        report.update(status="passed", readOnlyReceiptCount=1, activeTasks=0, automationRuns=0,
                      stoppedRuns=1, nativeStopButton=True)
    except BaseException as error:
        report["status"] = "failed"
        report["failure"] = {"stage": stage, "type": type(error).__name__}
        if isinstance(error, RecoveryEvidenceError):
            report["failure"]["evidenceIssue"] = str(error)
        raise
    finally:
        report["finishedAt"] = _timestamp()
        _publish_report(evidence, report)
        print(f"模型恢复验收报告 {evidence / 'acceptance.md'}", flush=True)
    return 0


if __name__ == "__main__":
    import argparse
    from desktop_e2e import ROOT, configure_webdriver_port, prepare_desktop_binary

    parser = argparse.ArgumentParser(description="Run independent native conversation presentation checks")
    parser.add_argument("--skip-build", action="store_true")
    parser.add_argument("--composer-queue", action="store_true", help="Check queued messages across an app restart")
    args = parser.parse_args()
    raise SystemExit(run_conversation_presentation(
        ROOT, prepare_desktop_binary, configure_webdriver_port, args.skip_build, composer_queue=args.composer_queue))
