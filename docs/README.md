# AngelBot 工程文档入口

选下一项工作请读[当前路线图](current-roadmap.md)。排查已有功能请从[代码与验证入口](#代码与验证入口)或[用户反馈与验收入口](../e2e/feature-map.md)开始。

## 哪些文件需要维护

| 入口 | 何时更新 |
| --- | --- |
| [当前路线图](current-roadmap.md) | 能力、已验证的边界或下一项工作改变 |
| [产品设计原则](design-philosophy.md)／[界面设计规范](../DESIGN.md) | 产品定位、授权原则或界面规范改变 |
| [架构决策](architecture-decisions.md) | 确定长期采用的架构方案 |
| [委派规范](delegated-agent-framework-spec.md)／[网络规范](delegated-network-capability-spec.md) | 委派工作方式或联网权限改变 |
| [术语表](../CONTEXT.md) | 领域术语或命名改变 |
| [桌面验收清单](desktop-beta-checklist.md) | 桌面验收要求改变，或取得对应的实机证据 |
| [项目首页](../README.md) · [使用指南](usage.md) · [贡献指南](../CONTRIBUTING.md) | 安装、操作、贡献流程或用户可见限制改变 |
| [开发约定](../AGENTS.md)／[验证技能](../.codex/skills/angelbot-verify/SKILL.md)／[桌面验收环境](../e2e/README.md)／[发布规范](../.github/RELEASING.md) | 相应的命令或工作流程改变 |

## 历史证据与参考资料

- 查旧路线图的原始记录可按主题打开对应归档。后续工作的优先级以当前路线图为准。[产品验收证据](archive/roadmap-product-evidence.md) · [模块验收证据](archive/roadmap-module-evidence.md) · [历史工作队列](archive/roadmap-prior-queues.md) · [2026 年 10 月验收记录](archive/implementation-evidence-2026-10-17.md)
- `research/` 保留一手资料和评估。查界面层级、首用提示和错误恢复用 [前端设计原则](research/design-principles-ui.md#提示首用与恢复)，查基础人格与相处偏好的实现取舍用 [长期学习调研](research/hermes-long-term-learning-2026-10-15.md#4-基础人格与相处偏好)。平台与连接服务分别见 [平台依据](research/windows-daily-use-capabilities.md) 和 [连接依据](research/connected-services-windows.md)。
- 旧设计草稿、审计笔记和归档备份保存在本机，日常开发使用上表中的现行文档。

## 代码与验证入口

```text
src/components/              Main 工作面、工作台、自动化和设置的界面
src/components/ChatArea.tsx  聊天页面入口，专属组件在同级 ChatArea/ 下
src/lib/commands/            界面调用的类型化 IPC 命令
src/lib/invoke.ts            按运行环境选择 Tauri IPC 或 Dev HTTP
src-tauri/src/lib.rs          Tauri 命令注册与 Dev HTTP 分派
src-tauri/src/commands/       前台准入、上下文、持久运行与能力装配
src-tauri/src/agent/          会话循环、Supervisor、委派、审校、候选与隔离
src-tauri/src/llm/            模型协议／授权；Windows、MCP 等沿既有平台模块
src-tauri/src/migrations/     前进式本地状态迁移
scripts/verify.py、e2e/       canonical 离线验证与显式隔离旅程
```

例如，排查「结果待核对，恢复定时会不会再跑一次」时，从详情确认按钮的 `restoreAutomationSchedule` 找到命令名 `restore_automation_schedule` 和两个参数 `id`、`runId`。[自动化页面](../src/components/Automation/AutomationPage.tsx) · [自动化命令](../src/lib/commands/automation.ts)

在 Rust 入口搜索同一命令名，可同时找到桌面的 `tauri::generate_handler!` 注册和开发模式的 `handle_dev_command` 分派。两条路径最终都调用 `automation.rs` 的 `restore_automation_schedule_impl`，由它核对本次运行记录并更新计划。脚本准入、MAA、列表查询等私有实现及其回归集中在同名子目录。[Rust 入口](../src-tauri/src/lib.rs) · [恢复计划的实现](../src-tauri/src/commands/automation.rs) · [自动化子模块](../src-tauri/src/commands/automation/)

修改这一行为时，先跑前端确认操作和后端日程恢复两个用例。其他反馈从验收索引选择相应旅程。完成代码修改和评审后，用 `python scripts/verify.py full` 做离线里程碑验收。原生桌面操作和真实模型各有单独的验收入口。[恢复定时的两个回归](../e2e/feature-map.md#恢复定时) · [用户反馈与验收入口](../e2e/feature-map.md) · [验证说明](../.codex/skills/angelbot-verify/SKILL.md)

## 本机生成的文件

运行 `npm run project:check` 可查看本地分支、其他工作树和试用版数量，核对日用版是否对应当前提交。检查不联网，也不清理文件。

运行数据、凭据、手工验收截图、日志和构建产物留在本机。

| 位置 | 用途 |
| --- | --- |
| `dist/web/` | 前端生产构建。普通 Vite 构建只刷新这一层 |
| `dist/windows/` | `npm run desktop:build` 备份上一版到 `previous/`，校验后将日用快捷方式指向 `current/target/release/angelbot.exe`。构建指纹见 `current/build.json` |
| `dist/windows-trial/` | 各次试用版及其隔离数据保留在原目录 |
| `src-tauri/target/release/bundle/nsis/` | `npm run release:build` 默认生成的安装候选，不切换日用程序 |
| `logs/runs/<任务>/<运行>/` | 新的手工验收记录。一次运行的日志、截图和结论放在同一个目录。已有回放和原生验收证据按脚本读取路径保留原位 |
| `logs/archive/` | 本机迁入的历史输出。旧路径可查随归档保存的迁移清单 |
| `artwork/local/prototypes/<主题>/` | 可直接打开的本机界面原型，与产品美术和自动截图分开 |
