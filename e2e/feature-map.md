# 用户反馈与验收入口

从用户实际遇到的现象选最窄的用例。命令在仓库根目录运行。前端快验用合成会话，桌面验收用隔离的 Windows 构建、临时数据和脚本模型。改过代码后省略 `--skip-build`，该参数会直接复用已有测试二进制。[运行环境与准备](./README.md)

| 用户反馈 | 运行入口 | 看什么证据 |
| --- | --- | --- |
| 「同名的自动化，一个是提醒，一个是交给助手做，能区分吗？」 | `python scripts/verify.py frontend` | 核对任务图标跟随保存的执行方式，查看未知类型的任务详情，并验证开关只操作选中的任务。[任务列表回归](../src/components/Automation/AutomationPage.test.tsx) |
| 「关掉应用再回来，排到下一轮的消息还在吗？」 | `python scripts/desktop_model_recovery.py --composer-queue` | 把两条指令加入队列，送出第一条后重开隔离应用，核对历史只有一次发送，剩余一条可编辑、移除。截图在 `src-tauri/target/e2e/composer-queue/`。[队列重开用例](./specs/composer-queue.e2e.mjs) |
| 「已经记了很久的习惯，在哪里找到并停用？」 | `python scripts/verify.py full` | 在「性格 → 自主学习」搜索关键词，核对只停用选中的习惯。SQLite 回归用两条旧习惯和 52 条较新记录，刷新查询后相似习惯仍在。[搜索与停用交互](../src/components/Settings/components/LearnedHabits.test.tsx) · [Dev HTTP 回归](../src-tauri/src/lib.rs) |
| 「交给 Codex 后，怎么知道它进行到哪儿了？」 | `python scripts/verify.py full` | 用合成 CLI 的协议事件驱动心跳；核对对话与工作台显示已观察到的阶段，重试不会继承上次运行的阶段。[执行器](../src-tauri/src/agent/workers/codex_cli.rs) · [任务状态组件](../src/components/WorkspaceActivityCapsule.test.tsx) |
| 「在对话里点开那次改动，能看清写入什么吗？」 | `python scripts/verify.py full` | 前端按任务进入右侧详情，直接查看第一处改动，切换到下一处或完整文件，并通过原会话审批写回。组件回归包含 400、500 行文件末尾的单行修改。Windows 合成委派旅程验证 Git 前后版本、跨会话隔离及写入后的回执。[详情交互](../src/components/RightPanel/DelegationDetailPanel.test.tsx) · [Windows 旅程](../src-tauri/src/commands/foreground_model_factory/coding_wish_codex.rs) |
| 「点到第七个文件能查看吗？写完周报能直接读吗？」 | `python scripts/verify.py full` | 选中路径后只取该文件的审校快照，多文件写入按钮显示整批数量。Windows 委派旅程覆盖第七个文件与单次写回；界面测试覆盖切换竞态，以及交付后 Markdown、HTML 默认阅读和源码切换。[多文件交互](../src/components/RightPanel/DelegationDetailPanel.test.tsx) · [文档阅读](../src/components/RightPanel/DelegationDocument.test.tsx) |
| 「点的是上次失败，怎么打开了这次成功的记录？」 | `python scripts/verify.py full` | 看同一任务的旧回执能否按工作区、任务和运行编号准确打开，包括常规列表之外的回执。[工作台入口](../src/components/WorkspaceReminders.test.tsx) · [单次回执查询](../src-tauri/src/commands/automation_overview_tests.rs) |
| 「MAA 结束了，但有一项还没拿到回执？」 | `python scripts/verify.py frontend` | 日常聊天可点进这次运行，读到回执或主动收起后提示消失。普通成功和缺少业务回执的脚本保持安静。[聊天提醒](../src/components/WorkspaceReminders.test.tsx) · [读取失败与重试](../src/components/Automation/AutomationPage.test.tsx) |
| 「我只说要改什么，怎么交给 Codex？」 | `python scripts/verify.py full` | 用合成模型和本机 CLI 替身走从含糊需求、提议、批准到候选改动审校与写回的流程。前端用例 `waits for the user to choose` 核对同意和拒绝。[Windows 委派旅程](../src-tauri/src/commands/foreground_model_factory/coding_wish_codex.rs) · [对话中选择](../src/components/ContentBlockRenderer.test.tsx) |
| 「已经给了权限，改周报还要再点一次吗？」 | `python scripts/verify.py full` | 后端用例 `file_edit_uses_the_current_permission_and_working_directory` 在临时目录验证直接修改、等待批准和越界拒绝；前端用例 `delivers a successful` 核对写入或修改成功后，回复直接给出文件入口。[权限与文件](../src-tauri/src/agent/conversation/runner_tests.rs) · [回复交付](../src/components/ChatArea.test.tsx) |
| 「预览周报会把对话挤开吗？」 | `python scripts/verify.py frontend` | 搜索用例 `reads the weekly report`。从审批卡打开独立阅读窗口、切换原文并按 Esc 返回，核对原回复内容和焦点。批准后从回复打开工作台，核对同一份 Markdown 或 HTML 周报。文件写入使用隔离测试替身。[周报交付用例](../src/App.test.tsx) |
| 「翻旧消息的时候，怎么找到等我接手的任务？」 | `python scripts/verify.py chat-handoff` | 通过实际对话组件定位待确认操作，核对批准前后的界面与执行次数。该用例也随 `quick` 运行，筛选未命中会报错。PR 的 `full` 用完整前端测试集覆盖同一用例。[对话交接回归](../src/components/ChatArea.test.tsx) |
| 「预览导入的人物卡会丢掉草稿吗？」 | `python scripts/desktop_model_recovery.py` | 用例编辑角色底色，用合成酒馆 JSON 核对预览中的角色名，取消后检查草稿仍在，再保存并重开。卡面和导入预览截图保存在 `src-tauri/target/e2e/conversation-presentation/`。[性格页用例](./specs/conversation-presentation.e2e.mjs) |
| 「日常发了第一句话，刷新后回复消失或重复」 | `python scripts/desktop_e2e.py --suite smoke` | 断言恰好一问一答，回复完成且没有工具调用；刷新 WebView 后消息 ID、归属和正文一致。关掉应用再开请看下一行。[日常冒烟用例](./specs/desktop-smoke.e2e.mjs) |
| 「模型报错后还发得出去吗？重开后还能接着聊吗？」 | `python scripts/desktop_e2e.py --model-recovery` | 打开 `src-tauri/target/e2e/model-recovery/acceptance.md` 看结论和截图。同目录 `acceptance.json` 记录可控故障后的消息、跨进程历史及只读调用回执数。真实账号连接另验。[模型恢复用例](./specs/model-recovery.e2e.mjs) |
| 「写到一半断线，重开后只说继续能完成两份文件吗？」 | `python scripts/desktop_e2e.py --two-file-recovery` | 看 `src-tauri/target/e2e/two-file-recovery/acceptance.json` 和同目录两张截图。断线时通过恢复卡打开第一份；重开同一项目后沿用原请求、读回第一份、只写第二份一次，核对两份文件的内容及最终链接。[双文件恢复用例](./specs/two-file-recovery.e2e.mjs) |
| 「取消停止仍在跑吗？点了停止就等于已停吗？」 | `python scripts/desktop_e2e.py --suite journey` | 拒绝停止后测试进程仍在；批准只收到停止请求回执，确认进程退出后才写入已停止，下次计划不变。看 `src-tauri/target/e2e/automation-owned-stop.png` 和日志所列目录里的确认及结果截图；断言仅覆盖本次测试脚本，无回滚承诺。[完整桌面旅程用例](./specs/first-run.e2e.mjs) |
| 「保存回复时点了取消，还会写文件吗？」 | `python scripts/desktop_e2e.py --reply-export` | 需要人工或受支持的 Windows Computer Use 操作系统保存窗口。取消后无文件，Markdown 和纯文本与持久回复逐字节一致，刷新后聊天记录不变。看 `src-tauri/target/e2e/reply-export-desktop.json`，须为 `passed` 且四项检查齐全。[原生保存验收](./README.md#native-reply-save-acceptance-opt-in) |

`--suite journey` 跑 `first-run.e2e.mjs`，覆盖日常附件与提醒、项目工作台、模型与工具设置、权限确认和测试脚本停止。`smoke`、`--model-recovery`、`--two-file-recovery`、`--project-restore`、`--reply-export` 分开选跑。`python scripts/verify.py full` 验证离线回归及桌面运行器逻辑。使用已配置真实模型的检查需要明确授权，可能消耗额度。[桌面用例选择](./wdio.conf.mjs) · [真实模型验收](./README.md#configured-model-continuous-use-acceptance-opt-in)

遇到新反馈，先找出从哪里进入、哪一步出了问题、结束后应该看到什么。扩展最接近的用例，例如在能继续发消息后核对旧工具回执依然只有一条。仓库内的索引和操作方式参考了 [Cursor pstack 的项目验证方法](https://github.com/cursor/plugins/blob/main/pstack/skills/create-verification-skill/SKILL.md)。
