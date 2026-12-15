"""Follow real project command receipts through the isolated Windows application."""

from __future__ import annotations

import json
import os
from pathlib import Path
from uuid import uuid4

from desktop_e2e import run_native_spec
from native_uia_smoke import desktop_runtime_directory, isolated_environment


REPORT = "reports/weekly.md"
REQUESTS = {
    "success": "用 report.py success 汇总输入并生成周报，读回报告，给我文件。",
    "failure": "检查 report.py failure 的输入，有问题告诉我。",
    "unknown": "用 report.py unknown 处理这一批，5 秒超时后别重复执行。",
}
SCRIPT = """from pathlib import Path
import json, sys, time
mode = sys.argv[1]
with Path("executions.txt").open("a", encoding="utf-8") as log:
    log.write(mode + "\\n")
if mode == "failure":
    sys.stderr.reconfigure(encoding="utf-8")
    print("缺少必填金额", file=sys.stderr)
    sys.exit(7)
if mode == "unknown":
    time.sleep(20)
    Path("after-timeout.txt").touch()
    sys.exit(0)
total = sum(json.loads(Path("input.json").read_text(encoding="utf-8")))
Path("reports/weekly.md").write_text("# 本周报告\\n\\n合计 " + str(total) + "。\\n", encoding="utf-8")
"""


def model_replies(phase: str) -> list[dict]:
    if phase == "reopen":
        return [{"type": "text", "text": "unexpected fresh model request after reopening"}]
    replies = []
    for mode, request in REQUESTS.items():
        call = f"delivery-{mode}"
        replies.append({"type": "tool_calls", "expectUserContentIncludes": [request], "calls": [
            {"id": call, "name": "run_project_command", "arguments": {
                "command": "python", "args": ["report.py", mode], "timeout_seconds": 5 if mode == "unknown" else 15}}]})
        if mode == "unknown":
            break  # The runtime pauses the turn at the unknown receipt.
        expected = [{"callId": call, "toolName": "run_project_command",
                     "contains": "COMMAND_EXITED" if mode == "success" else "缺少必填金额"}]
        if mode == "success":
            replies.append({"type": "tool_calls", "calls": [
                {"id": "delivery-read", "name": "read_file", "arguments": {"path": REPORT}}]})
            expected.append({"callId": "delivery-read", "toolName": "read_file", "contains": "合计 62。"})
        answer = {"type": "text", "expectToolOutputs": expected,
                  "text": "周报合计 62。[打开周报](angelbot-file:reports%2Fweekly.md)" if mode == "success"
                  else "这批数据没能通过校验。"}
        replies.append(answer)
        if mode == "failure":
            # The completion gate asks once for a handoff after a failed tool.
            replies.append(answer)
    return replies


def run_project_delivery(root, prepare_binary, configure_port, skip_build, keep_data):
    evidence = root / "logs/runs/project-delivery" / str(uuid4())
    evidence.mkdir(parents=True)
    print(f"Project delivery evidence: {evidence}", flush=True)
    with desktop_runtime_directory("angelbot-delivery-", keep_data) as runtime:
        project = runtime / "report-project"
        other = runtime / "other-project"
        for path in (project, other):
            (path / "reports").mkdir(parents=True)
        (other / REPORT).write_text("其他项目专用内容", encoding="utf-8")
        (project / "input.json").write_text("[7, 11, 13, 31]", encoding="utf-8")
        (project / "report.py").write_text(SCRIPT, encoding="utf-8")
        npx = "npx.cmd" if os.name == "nt" else "npx"
        first = None
        for phase in ("run", "reopen"):
            env = {key: value for key, value in isolated_environment().items()
                   if not key.startswith(("ANGELBOT_", "VITE_ANGELBOT_"))}
            env.update({"ANGELBOT_DESKTOP_E2E": "1", "VITE_ANGELBOT_DESKTOP_E2E": "1",
                        "ANGELBOT_DESKTOP_E2E_DATA_DIR": str(runtime / "angelbot-data"),
                        "ANGELBOT_DESKTOP_E2E_PROJECT_DELIVERY": phase,
                        "ANGELBOT_DESKTOP_E2E_DELIVERY_FIXTURE": json.dumps(
                            {"project": str(project), "other": str(other), "report": REPORT,
                             "requests": REQUESTS, "evidence": str(evidence)}, ensure_ascii=False),
                        "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT": json.dumps(model_replies(phase), ensure_ascii=False),
                        "WEBVIEW2_USER_DATA_FOLDER": str(runtime / "webview"), "APPDATA": str(runtime),
                        "LOCALAPPDATA": str(runtime)})
            prepare_binary(npx, env, skip_build or phase != "run")
            configure_port(env)
            run_native_spec(root, npx, env)
            proof = json.loads((evidence / f"{phase}.json").read_text(encoding="utf-8"))
            assert (project / "executions.txt").read_text().splitlines() == list(REQUESTS)
            total = sum(json.loads((project / "input.json").read_text()))
            assert (project / REPORT).read_text(encoding="utf-8") == f"# 本周报告\n\n合计 {total}。\n"
            assert not (project / "after-timeout.txt").exists()
            assert (other / REPORT).read_text(encoding="utf-8") == "其他项目专用内容"
            if phase == "run":
                first = proof
            else:
                assert first["sessionId"] == proof["sessionId"] and first["receipts"] == proof["receipts"]
        (evidence / "acceptance.md").write_text(
            "# 项目命令交付 · Windows 隔离桌面验收\n\n"
            "从项目主对话连续发起三次真实 Python 执行。模型回答由脚本固定，使用临时项目及独立数据库。\n\n"
            f"- 成功。汇总输入得到 {total}，从回复打开工作台核对报告。另一个项目有一份同名文件，切换返回和重开后仍打开原件。\n"
            "- 快速切换中用键盘选中所需项目。工作台筛选 weekly.md 后，方向键把焦点移到该文件，激活该按钮打开了对应周报。\n"
            "- 布局。桌面同时显示会话、报告内容和右侧文件索引。缩到窄窗口后保留当前报告与返回文件列表的入口，拉宽后恢复三列。\n"
            "- 已知失败。退出码 7，原回复可查到「缺少必填金额」。\n"
            "- 结果未知。脚本先写入执行记录，再超过 5 秒限时；宿主留存未知回执。从正式继续入口尝试续跑被拒绝。\n"
            "- 两次启动的会话、任务、回执 ID 一致；每种操作的执行记录各只有一次。\n\n"
            "[回复交付](conversation.png) · [报告与右侧文件索引](report.png) · [深色工作台](report-dark.png) · [窄窗口预览](report-narrow.png) · [失败原因](failure.png) · [重开后的待核对](reopen.png) · [首次运行](run.json) · [重开后](reopen.json)\n",
            encoding="utf-8")
    return 0
