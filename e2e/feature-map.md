# 用户反馈与验收入口

从用户实际遇到的现象选最窄的用例。命令在仓库根目录运行。前端快验用合成会话，桌面验收用隔离的 Windows 构建、临时数据和脚本模型。改过代码后省略 `--skip-build`，该参数会直接复用已有测试二进制。[运行环境与准备](./README.md)

| 用户反馈 | 运行入口 | 看什么证据 |
| --- | --- | --- |
| 「资料库里的配装真的能更改吗？」 | `python scripts/desktop_e2e.py --suite library` | 核对总览、六类真实操作和来源。对照记忆和参考资料的日常、通用及同名项目范围，检查手动条目的操作列对齐与范围修改后的收起恢复。验证单字段编辑的关闭分支、Ctrl+S、搜索后修改原词、保存失败与恢复。截图覆盖深浅主题、宽窄窗口、加载、空列表与密集列表。见 `logs/runs/library/<run>/acceptance.md`。[原生旅程](./specs/library.e2e.mjs) |
| 「脚本跑完去哪找报告？重开会重复跑吗？」 | `python scripts/desktop_e2e.py --project-delivery` | 从回复或筛选结果打开报告，核对会话、正文和右侧文件索引的顺序及窄窗口预览。切换同名文件所在项目，再重开核对正文、失败原因及超时后的执行次数。见 `logs/runs/project-delivery/<run>/acceptance.md`。[原生旅程](./specs/project-delivery.e2e.mjs) |
| 「脚本已经跑过，怎么还显示运行中？」 | `python scripts/verify.py full` | 注入终态写入故障，核对手动与定时入口各只执行一次、待核对回执归属正确、切换任务不串错误提示。[回执](../src-tauri/src/commands/automation/script_admission/tests.rs) · [任务详情](../src/components/Automation/AutomationPage.test.tsx) |
| 「结果待核对，恢复定时会不会再跑一次？」 | [恢复定时](#恢复定时) | 核对确认操作带上本次运行 ID，恢复后保留原回执，只安排未来的执行时间。 |
| 「任务说明很长，在哪里看下次执行？错过的那次到底是什么时候？」 | `python scripts/verify.py frontend` | 打开任务详情，核对下次执行与常用操作排在完整配置之前。切到运行记录，区分错过的原定时刻和系统记录时间。[任务详情与历史用例](../src/components/Automation/AutomationPage.test.tsx) |
| 「已经记住的资料为什么突然读不到？」 | `python scripts/verify.py backend` | 用周报和闲聊核对偏好按话题进入开场，保留原话回查。破坏可选记忆时核对普通对话、故障提示和恢复，破坏保存的硬约束时核对暂停与续接。[会话回归](../src-tauri/src/commands/message.rs) |
| 「同名的自动化，一个是提醒，一个是交给助手做，能区分吗？」 | `python scripts/verify.py frontend` | 核对任务图标跟随保存的执行方式，查看未知类型的任务详情，并验证开关只操作选中的任务。[任务列表回归](../src/components/Automation/AutomationPage.test.tsx) |
| 「能先跑两步脚本，再整理成简报吗？」 | `python scripts/verify.py full` | 核对试跑后计划仍暂停、逐步记录、失败即停及标准输出交给模型的限制。[创建与试跑](../src/components/Automation/AutomationPage.test.tsx) · [执行与失败](../src-tauri/src/commands/automation/script_plan/tests.rs) |
| 「回复里写好的文件，回到工作台还能打开吗？」 | `python scripts/verify.py frontend` | 核对任务状态、文件所属会话、预览与返回焦点，普通读取不替换交付文件。[状态](../src/components/WorkspaceActivityCapsule.test.tsx) · [打开文件](../src/components/RightPanel/RightPanel.test.tsx) |
| 「运行中按 Enter 是引导还是排队？重开后还记得吗？」 | `python scripts/desktop_e2e.py --composer-queue` | 空草稿可直接停止。用 Enter 和点击各排一条，在窄窗核对输入、队列和焦点，重开后核对发送次数与剩余消息。在「设置 → 对话」更换 Enter 默认动作，重开确认所选项。[队列与偏好重开用例](./specs/composer-queue.e2e.mjs) |
| 「换厂商后，请求发到哪里？会不会沿用别家的密钥？」 | `python scripts/verify.py full` | [厂商目录](../src/lib/providers/index.test.ts)与[本地 HTTP 兼容性测试](../src-tauri/src/llm/provider_presets.rs)核对路由、认证和工具往返。切换厂商后仍需用自己的账号测试。 |
| 「选了模型还要填一遍 ID 吗？改完在哪保存？」 | `python scripts/verify.py frontend` | 按厂商别名、模型 ID 检索，在同一字段用键盘选候选或输入自定义 ID，检查测试与保存分别生效、放弃草稿后返回服务商。[连接明细](../src/components/Settings/pages/ApiSettings.test.tsx) · [保存与退出](../src/components/Settings/index.test.tsx) |
| 「已经记了很久的习惯，在哪里找到并停用？」 | `python scripts/verify.py full` | 在「设置 → 记忆与学习 → 学习记录」搜索关键词，核对只停用选中的习惯。SQLite 回归用两条旧习惯和 52 条较新记录，刷新查询后相似习惯仍在。[搜索与停用交互](../src/components/Settings/components/LearnedHabits.test.tsx) · [Dev HTTP 回归](../src-tauri/src/lib.rs) |
| 「交给 Codex 后，怎么知道它进行到哪儿了？」 | `python scripts/verify.py full` | 用合成 CLI 的协议事件驱动心跳；核对对话与工作台显示已观察到的阶段，重试不会继承上次运行的阶段。[执行器](../src-tauri/src/agent/workers/codex_cli.rs) · [任务状态组件](../src/components/WorkspaceActivityCapsule.test.tsx) |
| 「在对话里点开那次改动，能看清写入什么吗？」 | `python scripts/verify.py full` | 前端按任务进入右侧详情，直接查看第一处改动，切换到下一处或完整文件，并通过原会话审批写回。组件回归包含 400、500 行文件末尾的单行修改。Windows 合成委派旅程验证 Git 前后版本、跨会话隔离及写入后的回执。[详情交互](../src/components/RightPanel/DelegationDetailPanel.test.tsx) · [Windows 旅程](../src-tauri/src/commands/foreground_model_factory/coding_wish_codex.rs) |
| 「点到第七个文件能查看吗？写完周报能直接读吗？」 | `python scripts/verify.py full` | 选中路径后只取该文件的审校快照，多文件写入按钮显示整批数量。Windows 委派旅程覆盖第七个文件与单次写回；界面测试覆盖切换竞态，以及交付后 Markdown、HTML 默认阅读和源码切换。[多文件交互](../src/components/RightPanel/DelegationDetailPanel.test.tsx) · [文档阅读](../src/components/RightPanel/DelegationDocument.test.tsx) |
| 「点的是上次失败，怎么打开了这次成功的记录？」 | `python scripts/verify.py full` | 从提醒打开精确回执（含近期列表外的运行），切换日期核对状态与原始输出，检查恢复操作只针对相符的记录。[提醒入口](../src/components/WorkspaceReminders.test.tsx) · [运行详情](../src/components/Automation/AutomationPage.test.tsx) · [查询](../src-tauri/src/commands/automation/overview/tests.rs) |
| 「MAA 结束了，但有一项还没拿到回执？」 | `python scripts/verify.py frontend` | 日常聊天可点进这次运行，读到回执或主动收起后提示消失。普通成功和缺少业务回执的脚本保持安静。[聊天提醒](../src/components/WorkspaceReminders.test.tsx) · [读取失败与重试](../src/components/Automation/AutomationPage.test.tsx) |
| 「MAA 升级后，今天的日常还能接着跑吗？」 | `python scripts/verify.py full` | 默认遇到已登记的更新包会跳过本次队列。任务启用「允许 MAA 官方更新器自动更新」后，只在原定 15 分钟内接续队列。离线检查覆盖授权撤回、错过时段和重复轮询。Windows 实机另用隔离安装副本运行 `installed_maa_preflight_without_game_tasks`，设置 `ANGELBOT_MAA_PREFLIGHT_PATH` 指向副本、`ANGELBOT_MAA_UPDATE_PREFLIGHT=1`，验证官方更新交接、用户配置保留和新版控制连接，全程返回空任务。[启动检查](../src-tauri/src/maa_routine.rs) · [调度回归](../src-tauri/src/commands/automation/maa/tests.rs) · [自动化详情](../src/components/Automation/AutomationPage.test.tsx) |
| 「我只说要改什么，怎么交给 Codex？」 | `python scripts/verify.py full` | 用合成模型和本机 CLI 替身走从含糊需求、提议、批准到候选改动审校与写回的流程。前端用例 `waits for the user to choose` 核对同意和拒绝。[Windows 委派旅程](../src-tauri/src/commands/foreground_model_factory/coding_wish_codex.rs) · [对话中选择](../src/components/ContentBlockRenderer.test.tsx) |
| 「已经给了权限，改周报还要再点一次吗？」 | `python scripts/verify.py full` | 后端用例 `file_edit_uses_the_current_permission_and_working_directory` 在临时目录验证直接修改、等待批准和越界拒绝；前端用例 `delivers a successful` 核对写入或修改成功后，回复直接给出文件入口。[权限与文件](../src-tauri/src/agent/conversation/runner_tests.rs) · [回复交付](../src/components/ChatArea.test.tsx) |
| 「如何换模型、调思考强度或查看权限？」 | `python scripts/verify.py full` | 点输入框下的模型名称。账号模型用会话选择器，直连模型打开当前连接。思考强度按支持档位显示，可恢复默认。日常和项目按会话保存执行权限。更改设置默认值不覆盖已单设的会话，恢复默认后才重新继承。核对保存失败、重开和执行前复查。[权限存储](../src-tauri/src/commands/session_permission.rs) · [对话选项](../src/components/Composer/ComposerInput.test.tsx) · [窗口边界](./specs/conversation-presentation.e2e.mjs) |
| 「手改了刚生成的待办，还能直接说接着改吗？」 | `python scripts/verify.py full` | [片段校验](../src-tauri/src/agent/tools/handler_tests.rs)覆盖过期、重复匹配和换行符。[查看修改](../src/components/ToolActionApproval.test.tsx)与[预览刷新](../src/components/RightPanel/RightPanel.test.tsx)核对批准前后行为。真实模型另验，生成后手改并保存，重开同一会话，不附文件名或引用继续修改，核对磁盘、另一份文件与工作台。[周报续改](../src-tauri/src/commands/foreground_tool_surface.rs)覆盖大段替换丢失手改行和小范围追加。另验切走闲聊、离线失败、重开续接后备注仍在、无重复待办、[旧提醒已解除](../src-tauri/src/agent/support/attention.rs)。 |
| 「对话里的图片、附件和试听链接怎么查看？」 | `python scripts/verify.py full` | 连续图片分组，方向键切图，Esc 返回。文本附件只读预览。音视频直链点击后才加载，文档预览不请求外部媒体。工作台仅在明确打开时读取本会话可见的静态 PNG。[消息媒体](../src/components/MessageMarkdown.test.tsx) · [文本附件](../src/components/Composer/ComposerInput.test.tsx) · [工作台预览](../src/components/RightPanel/RightPanel.test.tsx) |
| 「预览周报会把对话挤开吗？」 | `python scripts/verify.py frontend` | 搜索用例 `reads the weekly report`。从审批卡打开独立阅读窗口、切换原文并按 Esc 返回，核对原回复内容和焦点。批准后从回复打开工作台，核对同一份 Markdown 或 HTML 周报。文件写入使用隔离测试替身。[周报交付用例](../src/App.test.tsx) |
| 「两份周报同名，怎样确认打开了哪份？看完能回原处吗？」 | `python scripts/verify.py frontend` | 对照回复和预览里的相对目录，检查点整行打开的路径。关闭预览回到文件树，退出工作台回到原交付入口。[回复与返回](../src/App.test.tsx) · [文件工作台](../src/components/RightPanel/RightPanel.test.tsx) |
| 「聊天和文件工具栏上的图标都是做什么的？」 | `python scripts/verify.py frontend` | 鼠标悬停或用 Tab 聚焦查看操作名，按 Esc 先收起提示。打开周报切换源码和阅读视图，再用键盘引用文件。[消息操作](../src/components/MessageActions.tsx) · [文件工具栏](../src/components/RightPanel/RightPanel.test.tsx) |
| 「翻旧消息的时候，怎么找到等我接手的任务？」 | `python scripts/verify.py chat-handoff` | 通过实际对话组件定位待确认操作，核对批准前后的界面与执行次数。该用例也随 `quick` 运行，筛选未命中会报错。PR 的 `full` 用完整前端测试集覆盖同一用例。[对话交接回归](../src/components/ChatArea.test.tsx) |
| 「预览导入的人物卡会丢掉草稿吗？」 | `python scripts/desktop_e2e.py --conversation-presentation` | 宽窄窗核对用户消息时间贴齐气泡右缘，编辑动作位于内侧。用例编辑角色底色，用合成酒馆 JSON 核对预览中的角色名，取消后检查草稿仍在，再保存并重开。卡面和导入预览截图保存在 `src-tauri/target/e2e/conversation-presentation/`。[性格页用例](./specs/conversation-presentation.e2e.mjs) |
| 「日常发了第一句话，刷新后回复消失或重复」 | `python scripts/desktop_e2e.py --suite smoke` | 断言恰好一问一答，回复完成且没有工具调用；刷新 WebView 后消息 ID、归属和正文一致。关掉应用再开请看下一行。[日常冒烟用例](./specs/desktop-smoke.e2e.mjs) |
| 「模型报错后还发得出去吗？重开后还能接着聊吗？」 | `python scripts/desktop_e2e.py --model-recovery` | 打开 `src-tauri/target/e2e/model-recovery/acceptance.md` 看结论和截图。同目录 `acceptance.json` 记录可控故障后的消息、跨进程历史及只读调用回执数。另查失败只提示一次、可查执行记录，手动停止不再重复展示系统说明。真实账号连接另验。[模型恢复用例](./specs/model-recovery.e2e.mjs) |
| 「写到一半断线，已写的文件会重复执行吗？」 | `python scripts/desktop_e2e.py --two-file-recovery` | [双文件恢复用例](./specs/two-file-recovery.e2e.mjs)在第一份文件等批准时切回日常。项目入口显示待确认，日常无新消息，文件尚未写入。点项目回到同一条批准请求，允许一次后标记清除。核对未分类错误与重开后手动继续。检查文件预览按工作台宽度返回列表或关闭预览。第二份文件批准写入后，离线模型替身依次模拟输出中断与连接失败。无需再点击，核对原件未重写、残句已清除及最终链接可打开。看 `src-tauri/target/e2e/two-file-recovery/acceptance.json` 和同目录的 `approval-away.png`、`approval-return.png`、`first.png`、`retry.png`、`reopen.png`。 |
| 「重连时退出，重开后能接着做并保留我的手改吗？」 | `python scripts/desktop_e2e.py --restart-recovery` | [双文件自动续接](./specs/two-file-recovery.e2e.mjs)用三个独立进程。首次写入后让离线模型替身断流，重连时退出。在项目文件里追加备注，重开后模型故意再写第一份，需收到去重回执、读回手改并完成第二份。核对原文件时间、用户消息和实际执行次数。另一次重连手动停止，再次重开确认没有新运行。看 `src-tauri/target/e2e/restart-recovery/acceptance.json` 和同目录的 `offline.png`、`resumed.png`、`stopped.png`。 |
| 「取消停止仍在跑吗？点了停止就等于已停吗？」 | `python scripts/desktop_e2e.py --suite journey` | 拒绝停止后测试进程仍在；批准只收到停止请求回执，确认进程退出后才写入已停止，下次计划不变。看 `src-tauri/target/e2e/automation-owned-stop.png` 和日志所列目录里的确认及结果截图；断言仅覆盖本次测试脚本，无回滚承诺。[完整桌面旅程用例](./specs/first-run.e2e.mjs) |
| 「保存回复时点了取消，还会写文件吗？」 | `python scripts/desktop_e2e.py --reply-export` | 需要人工或受支持的 Windows Computer Use 操作系统保存窗口。取消后无文件，Markdown 和纯文本与持久回复逐字节一致，刷新后聊天记录不变。看 `src-tauri/target/e2e/reply-export-desktop.json`，须为 `passed` 且四项检查齐全。[原生保存验收](./README.md#native-reply-save-acceptance-opt-in) |

`--suite journey` 跑 `first-run.e2e.mjs`，覆盖日常附件与提醒、项目工作台、模型与工具设置、权限确认和测试脚本停止。`smoke`、`--model-recovery`、`--two-file-recovery`、`--project-restore`、`--reply-export` 分开选跑。`python scripts/verify.py full` 验证离线回归及桌面运行器逻辑。使用已配置真实模型的检查需要明确授权，可能消耗额度。[桌面用例选择](./wdio.conf.mjs) · [真实模型验收](./README.md#configured-model-continuous-use-acceptance-opt-in)

遇到新反馈，先找出从哪里进入、哪一步出了问题、结束后应该看到什么。扩展最接近的用例，例如在能继续发消息后核对旧工具回执依然只有一条。仓库内的索引和操作方式参考了 [Cursor pstack 的项目验证方法](https://github.com/cursor/plugins/blob/main/pstack/skills/create-verification-skill/SKILL.md)。

## 恢复定时

在仓库根目录的 PowerShell 运行下面两个离线用例。界面用例从当前回执打开「核对状态」，验证取消后可以返回，确认后「计划」页重新显示「下次执行」。Rust 用例检查 MAA 日程恢复后仍保留原回执，只安排未来的执行时间。[界面用例](../src/components/Automation/AutomationPage.test.tsx) · [Rust 用例](../src-tauri/src/commands/automation/maa/tests.rs)

```powershell
@'
from scripts.verify import Check, run_check

ui = Check("Recovery confirmation", (
    "node", "node_modules/vitest/vitest.mjs", "run",
    "src/components/Automation/AutomationPage.test.tsx",
    "-t", "acknowledges the exact unknown receipt",
), minimum_vitest_tests=1)
schedule = Check("Next scheduled run", (
    "cargo", "test", "--manifest-path", "src-tauri/Cargo.toml", "--lib",
    "restore_automation_schedule_keeps_unknown_maa_evidence_and_waits_for_future_slot",
    "--", "--test-threads=1",
), minimum_rust_tests=1)
raise SystemExit(0 if all(run_check(case, fail_fast=True) for case in (ui, schedule)) else 1)
'@ | python -
```
