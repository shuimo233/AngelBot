# 参与 AngelBot

欢迎提交能复现的问题、文档修正和代码改动。先从 [README](README.md#快速开始) 启动桌面版。使用新建的测试文件夹和合成数据，避免动到自己的工作资料。

## 反馈问题

到 [Issues](https://github.com/shuimo233/AngelBot/issues) 搜索类似报告。新建时写清以下内容，能让维护者更快复现。

- 应用版本或 Git 提交、Windows 版本。涉及模型时注明服务商与模型名称。
- 最短操作步骤、预期结果、实际结果。连接中断时说明最后一次确定完成的操作。
- 必要的脱敏截图或错误片段。不要贴密钥、登录链接、完整数据库或私人会话。可能造成泄露的安全问题请勿公开附上可利用的细节。

## 找到改动位置

| 方向 | 从这里开始 |
| --- | --- |
| 会话、工作台和设置 | [React 前端](src/) · [共享 UI](src/ui/README.md) |
| 桌面能力与调用接口 | [Rust 后端](src-tauri/src/) · [工程文档](docs/README.md) |
| 用户操作与回归 | [功能地图](e2e/feature-map.md) · [桌面测试](e2e/README.md) |
| 记忆插件 | [仓库内验证快照](packages/memory-bridge/README.md) · [独立项目](https://github.com/shuimo233/angelbot-memory-bridge) |

`npm run tauri dev` 启动完整应用。`npm run dev` 只启动前端开发服务器，可打开其地址下的 `/ui.html` 检查组件。两种命令无需同时运行。

## 本地验证

在 [开发环境](README.md#快速开始) 的基础上安装 Python 3.11 或更高版本、uv 和 rustfmt。首次准备依赖需要网络。请在仓库根目录执行。

```powershell
npm ci
rustup component add rustfmt
cargo fetch --locked --manifest-path src-tauri/Cargo.toml
uv sync --locked --extra test --project packages/memory-bridge
```

| 命令 | 何时使用 |
| --- | --- |
| `python scripts/verify.py quick` | 快速检查工作区、关键交接场景、前端构建和 Rust 编译 |
| `python scripts/verify.py frontend` | 前端单元测试和生产构建 |
| `python scripts/verify.py backend` | Rust 格式、类型和后端回归 |
| `python scripts/verify.py full` | 完整离线验证，包含 Memory Bridge 与 Windows 专项检查 |
| `npm run project:check` | 只读检查本机分支、工作树与日用桌面版，远端对比基于本地已有的 Git 引用 |

完整验证不需要模型凭据或用户运行数据。真实窗口操作、安装测试和真实模型请求分别记录。希望自己长期使用本机构建时，先完成验证并提交改动，再在干净工作区运行 `npm run desktop:build`。安装候选使用 `npm run release:build`，两种构建的[输出位置](docs/README.md#本机生成的文件)不同。

## 提交 Pull Request

1. 从最新的 `main` 建立短期分支。外部贡献者可以先 Fork，本仓库维护分支使用 `codex/<change>`。
2. 一次解决一个具体问题。调整桌面命令时同步核对 Rust、开发接口、TypeScript 包装和调用方。修改数据库请新增前向迁移。
3. 先暂存预期文件，检查 `git diff --cached`，再运行完整验证。纯文档改动按 [开发约定](AGENTS.md) 检查格式、链接和适用的文档验证。
4. 向 `main` 提交 PR，标题示例为 `fix(chat): preserve draft after reconnect`。按 [PR 模板](.github/pull_request_template.md) 说明改动、验证和兼容性风险，标明尚未实测的部分。

请勿提交运行目录、凭据、私人附件、编译输出或未经确认可分发的素材。更多细节见 [验证流程](.codex/skills/angelbot-verify/SKILL.md) 和 [发布规范](.github/RELEASING.md)。
