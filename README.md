<p align="center">
  <img src="src-tauri/icons/128x128.png" width="92" height="92" alt="">
</p>

<h1 align="center">AngelBot</h1>

<p align="center">
  <strong>本地优先的 Windows 个人 AI 助手</strong><br>
  聊聊今天的想法，整理手边的文件，记住你习惯的做法。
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

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/conversation-dark.png">
  <img src="docs/images/conversation.png" alt="在日常对话里，和 AngelBot 商量带上相机去哪里走走" width="100%">
</picture>

## 接着改一份周报

和朋友筹备一场露天放映，报名表、试映笔记和周报都在「河岸放映会」文件夹里。把这个文件夹添加为项目，就能在对话里问 AngelBot 还有哪些事没定。

周四试映结束，你用自己的编辑器改了周报开头。保存后，回到原来的对话。

> 周报开头我自己改过了，保留那段。把周四的试映结果补进去。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/project-workbench-dark.png">
  <img src="docs/images/project-workbench.png" alt="河岸放映会项目，左边接着讨论进展，右边在工作台里阅读周报" width="100%">
</picture>

在右侧工作台打开 `周报.md`，边聊边核对正文。每个项目都有自己的对话。中途切去「日常」聊点别的，再回来也能接着做。

*截图来自 AngelBot 0.2.0 的 Windows 桌面界面，使用示例对话和文件。*

## 有些事，只想交代一次

- 「以后周报先写进展，待确认的事放最后。」在 **资料库** 里可以查看、修改或停用这条约定。[管理记忆和性格](docs/usage.md#记忆和性格)
- 每周五都要汇总报名人数？在 **自动化** 里定时运行统计脚本，让模型把结果整理成简报。[设置自动化](docs/usage.md#自动化)

## 快速开始

**0.2.0 开发预览** · Windows 源码启动 · [发布记录](https://github.com/shuimo233/AngelBot/releases)

| 环境 | 需要安装 |
| --- | --- |
| 开发工具 | Git、Node.js 22 最新补丁版（含 npm）、Rust stable（MSVC） |
| Windows 组件 | Visual Studio 的「使用 C++ 的桌面开发」工作负载、Windows SDK、WebView2 Runtime |

```powershell
git clone https://github.com/shuimo233/AngelBot.git
Set-Location AngelBot
npm ci
npm run tauri dev
```

打开 **设置 → 模型与 API**，选好服务商和模型，点击 **保存并使用**。可以接入本机 Ollama，也可以用已有的[模型服务](docs/usage.md#连接模型)。

回到 **日常** 开始聊天。想一起处理文件，点 **项目 → 添加项目**，选择你的笔记文件夹。

会话和资料默认保存在本机。使用外部模型或联网工具时，相关内容会发送到你选择的服务。每段对话都能单独设置[执行权限](docs/usage.md#文件与权限)。

已有日用版？开发版默认和它共用本机资料，请先从托盘退出，或按[隔离试用指南](docs/desktop-trial-windows.md)单独运行。

## 参与开发

AngelBot 用 React 和 TypeScript 构建界面，桌面端基于 Tauri 2、Rust 和 SQLite。第一次贡献可以从[开发指南](CONTRIBUTING.md)开始，或在[功能地图](e2e/feature-map.md)里找到感兴趣的场景。

[前端](src/) · [桌面后端](src-tauri/src/) · [组件库](src/ui/README.md) · [工程文档](docs/README.md) · [路线图](docs/current-roadmap.md)

桌面端内置记忆功能。想在其他 MCP 客户端里使用记忆工具，可以看看独立项目 [Memory Bridge](https://github.com/shuimo233/angelbot-memory-bridge)。

## 许可

代码采用 [MIT 许可证](LICENSE)。另见[第三方声明](THIRD_PARTY_NOTICES.txt)和[美术素材说明](artwork/mascot/ASSETS.md)。
