<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" height="96" alt="">
</p>

<h1 align="center">AngelBot</h1>

<p align="center">
  <strong>一款本地优先的 Windows 个人 AI 助手</strong><br>
  在同一段对话里整理思路、处理文件，接着做上次没做完的事。
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/usage.md">使用指南</a> ·
  <a href="CONTRIBUTING.md">参与开发</a> ·
  <a href="https://github.com/shuimo233/AngelBot/issues">反馈问题</a>
</p>

<p align="center">
  <a href="https://github.com/shuimo233/AngelBot/actions/workflows/verify.yml"><img alt="main 分支验证" src="https://github.com/shuimo233/AngelBot/actions/workflows/verify.yml/badge.svg?branch=main"></a>
  <a href="LICENSE">MIT License</a>
</p>

**0.2.0 开发预览** · 目前请在 Windows 上从源码运行。[查看发布状态](https://github.com/shuimo233/AngelBot/releases)

![AngelBot 在日常对话中整理周末安排](docs/images/preview-0.2.0-conversation.jpg)

*早期 0.2.0 界面预览，使用示例数据。当前版本的导航和控件已有调整。*

## 从一份周报开始

> 帮我把这周的项目笔记整理成周报，把还没定下来的事放在最后。

在项目对话里提出需求，打开回复里的文件，在右侧工作台核对结果。你也可以用自己的编辑器改几句，保存后回到原对话。

> 我刚改过开头，保留那段。把周四的进展补进去，再把已经解决的问题划掉。

AngelBot 可以接着处理同一份文件。碰到多个可能的目标时，先确认要改哪一份。项目之外的闲聊留在「日常」，回来时仍能找到原来的对话和文件。

| 入口 | 适合做什么 |
| --- | --- |
| 日常 | 随手记下想法，整理待办，读一份文档，或聊聊今天发生的事 |
| 项目 | 围绕一个文件夹持续协作，查看文件、变更与任务结果 |
| 资料库 | 核对助手记住的事实和约定，管理参考资料、技能与应用连接 |
| 自动化 | 设置提醒、定时运行脚本，或把脚本输出交给模型整理，按任务查看运行记录 |

## 快速开始

在 Windows 上准备 Git、Node.js 22 的最新补丁版（含 npm）、Rust stable 的 MSVC 工具链、Visual Studio 的 **使用 C++ 的桌面开发** 工作负载和 Windows SDK，以及 WebView2 Runtime。

```powershell
git clone https://github.com/shuimo233/AngelBot.git
Set-Location AngelBot
npm ci
npm run tauri dev
```

首次编译需要下载依赖。已有日用版的用户请先从托盘退出，普通开发版和日用版默认共用本机资料。需要分开试用时，见 [Windows 隔离试用](docs/desktop-trial-windows.md)。

1. 打开 **设置 → 模型与 API**，选择服务商。可以填写 API 密钥，也可以连接已启动的本机 Ollama 服务。
2. 选择你有权使用的模型，点击 **保存并使用**。可选的「测试连接」会发送请求，可能消耗额度。
3. 回到 **日常**，试试「把散步、读书、准备明天的会议排进今晚两小时，留半小时休息。只回复安排。」

第一次处理文件时，建议先用一个临时文件夹，选择 **项目 → 添加项目**，放入几份笔记并请助手只读整理。确认资料范围后，再让它写入文件。

## 数据与权限

- **本机保存**　会话和资料默认保存在本机。使用外部模型、联网搜索或 MCP 服务时，相关内容会发送给你选择的服务。使用 AngelBot 无需另注册账户。
- **操作范围**　可以为单个会话选择执行权限。在授权目录内自动写入可能覆盖文件。脚本以当前 Windows 用户权限运行，试跑也会实际执行。
- **中断与恢复**　部分模型连接中断可以自动续接。看到「结果待核对」时，先检查文件或外部应用的真实状态，再决定是否重试。定时任务需要 AngelBot 保持运行。

[配置模型](docs/usage.md#连接模型) · [附件格式与限制](docs/usage.md#附件) · [记忆和性格](docs/usage.md#记忆和性格) · [备份与恢复](docs/usage.md#备份与恢复)

## 参与项目

桌面端基于 **Tauri 2、Rust、React 和 TypeScript**。从 [贡献指南](CONTRIBUTING.md) 了解本地验证和提交方式，或直接从 [功能地图](e2e/feature-map.md) 找到对应的验收场景。

[前端](src/) · [桌面后端](src-tauri/src/) · [组件库](src/ui/README.md) · [工程文档](docs/README.md) · [路线图](docs/current-roadmap.md)

想在其他 MCP 客户端里使用记忆工具？[Memory Bridge](https://github.com/shuimo233/angelbot-memory-bridge) 可独立安装。AngelBot 的桌面对话内置记忆功能。

## 许可

项目代码采用 [MIT 许可证](LICENSE)。第三方组件及素材的许可信息见 [第三方声明](THIRD_PARTY_NOTICES.txt) 和 [美术素材说明](artwork/mascot/ASSETS.md)。
