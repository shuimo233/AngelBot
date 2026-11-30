# AngelBot 提示、首用与恢复路径

2026-11-25 查阅 IBM Carbon、Microsoft Fluent 2 和 Adobe Spectrum 的官方规范及开源 React 实现。本文聚焦提示出现的位置、用户接下来能做什么和键盘如何到达。间距、字阶和色彩见[前端设计原则](design-principles-ui.md)。

## 官方规范与开源实现

- **IBM Carbon** 把任务反馈放在相关内容附近。需要处理的提示留到用户解决或关掉，正文过长时保留短摘要和详情入口。空态区分首次无数据、筛选无结果和配置或权限问题，并给出当前页面最有用的下一步。React `InlineNotification` 默认使用 `status`，需要主动交互的通知另有组件。 [通知规范](https://www.carbondesignsystem.com/building-blocks/core/components/notification/guidelines) · [空态规范](https://www.carbondesignsystem.com/building-blocks/core/patterns/empty-states) · [通知实现](https://github.com/carbon-design-system/carbon/blob/main/packages/react/src/components/Notification/Notification.tsx) · [Apache-2.0](https://github.com/carbon-design-system/carbon/blob/main/LICENSE)
- **Microsoft Fluent 2** 建议同一区域按严重程度排列，空间不足时用最高优先级消息作为折叠摘要，注明其余消息数。错误应提供恢复路径，整表错误和字段错误可以同时标明范围。规范建议减少打断式播报，源码的 `MessageBar` 基础实现却默认把非 `info` 意图设为 `assertive`，并允许显式指定 `politeness`。AngelBot 应按事件的紧迫程度选择播报语义。 [Message bar 规范](https://fluent2.microsoft.design/components/web/react/core/messagebar/usage) · [MessageBar 实现](https://github.com/microsoft/fluentui/blob/master/packages/react-components/react-message-bar/library/src/components/MessageBar/useMessageBar.ts) · [MIT](https://github.com/microsoft/fluentui/blob/master/LICENSE)
- **Adobe Spectrum** 建议空态说明如何添加第一项，表单保持可见标签，并把格式说明和字段错误与输入关联。提交出错后，React Spectrum 默认聚焦首个无效字段，也提供聚焦整体错误摘要的做法。`InlineAlert` 源码通过显式 `autoFocus` 决定是否移动焦点。 [首用文案](https://spectrum.adobe.com/page/writing-for-onboarding/) · [表单指南](https://react-spectrum.adobe.com/forms) · [表单焦点](https://react-spectrum.adobe.com/Form) · [InlineAlert 实现](https://github.com/adobe/react-spectrum/blob/main/packages/%40react-spectrum/s2/src/InlineAlert.tsx) · [Apache-2.0](https://github.com/adobe/react-spectrum/blob/main/LICENSE)

## AngelBot 落地与验收

Windows Tauri WebView 使用隔离数据和脚本模型，验证了选择项目、返回草稿后恢复焦点，以及消息和附件只进入所选项目一次。隔离 Edge 使用模拟 IPC，验证了宽窄窗口布局和键盘操作。

1. **把当前阻碍放在用户继续的位置。** 隔离原生截图 `logs/workspace-routing-native-2026-11-24/routing-choice.png` 同时显示子代理降级、模型未连接、资料建议和未发送草稿的项目选择。用既有运行状态折叠收纳普通能力降级，显露当前影响持久化或定时任务的高优先级问题。项目选择与返回编辑保留在草稿旁。历史任务的前次成功回执、继续任务和连接恢复仍由任务卡呈现。用 `logs/two-file-recovery-card-2026-11-24/first.png` 的路径复查，展开详情、连接模型、继续任务和打开已写入文件均能从对应位置到达。 [对话](../../src/components/ChatArea.tsx) · [运行状态](../../src/components/RuntimeHealthNotice.tsx) · [输入区](../../src/components/Composer/ComposerInput.tsx)
2. **首用区只突出眼下可推进的一步。** 未连接且无会话时，在输入区附近提供清楚的「连接模型」路径，并说明可以先写草稿。连接后，再按当前空态提供示例或添加第一条资料的建议。已经输入内容或等待选择发送位置时，将空间交给当前草稿。复查首次进入、关闭设置返回、连接后发送，确认草稿与附件可见，焦点回到仍可用的触发控件。 [空态与建议](../../src/components/ChatEmptyState.tsx) · [模型连接提示](../../src/components/ModelConfigurationNotice.tsx) · [首用原生旅程](../../e2e/specs/first-run.e2e.mjs)
3. **表单与详情用键盘也能就地处理。** API 地址、密钥、模型标识等格式说明放在对应字段，已知字段错误用 `aria-invalid` 和关联的错误文字定位。测试连接或保存的整体失败放在对应动作附近，保留一条可执行的恢复路径。320 和 390 CSS 像素宽度下验证文本换行、操作可见、Tab 焦点顺序及 Enter/Space 切换详情。打开设置或操作对话框时核对进入与返回焦点，背景状态更新期间继续输入。 [模型设置](../../src/components/Settings/pages/ApiSettings.tsx) · [W3C 折叠交互](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)
