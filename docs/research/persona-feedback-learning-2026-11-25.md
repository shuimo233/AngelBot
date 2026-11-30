# 让用户定义人格，让助手从对话学习相处偏好

2026-11-25 查阅三个开源项目。Hermes 有可直接体验的产品设计，Letta 和 LangMem 的资料展示了可复用的实现机制。下列结论来自官方文档和源码，本次未对三个项目做同题效果测评。

## 三种实现

- **Hermes Agent 最贴近这个设想。** 用户可以编辑 `SOUL.md` 设定助手的身份、语气和沟通基调。模型可以通过记忆工具把偏好写入 `USER.md`，回合后的后台复盘也可从反复出现的纠正中提炼记录。新会话启动时加载用户档案快照。记忆工具支持添加、修改和删除；后台对既有条目的修改或删除进入待审。官方文档还记录了模型口头声称记住、实际未调用工具的失败情形。[人格配置](https://hermes-agent.nousresearch.com/docs/user-guide/features/personality) · [持久记忆与复盘](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [记忆工具源码](https://github.com/NousResearch/hermes-agent/blob/main/tools/memory_tool.py)
- **Letta 的 V1 记忆块可以表达所有权。** 官方示例把助手自己的特征放进 `persona`，用户的信息放进 `human`。开发者可将基础人格块显式设为只读，同时允许模型用工具更新用户偏好块。默认块可写，具体如何判断一句话是临时请求还是长期偏好，需要应用决定。这里引用的是 V1 文档。[Memory blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks/) · [项目源码](https://github.com/letta-ai/letta)
- **LangMem 演示了从自然对话更新一份档案。** 官方示例从对话里抽取回应风格。应用可以将已有档案与新消息一起交给记忆管理器，将修订写回同一份档案。调用时机、档案何时进入下一轮上下文、用户怎样撤销，均属于宿主的产品设计。[沟通风格示例](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/) · [更新已有用户档案](https://langchain-ai.github.io/langmem/guides/manage_user_profile/) · [记忆管理器接口](https://langchain-ai.github.io/langmem/reference/memory/)

## 对 AngelBot 的建议

人物卡保留用户设定的基础人格。普通聊天中，「今天让我吐槽一下」当轮调整；「以后我抱怨时先听，等我问了再给建议」可以形成一条带原话和情境的明确偏好。多次相似反馈可以作为较弱的观察，直接求建议时仍以当下请求为先。沿用现有显式偏好和观察记录的区分，给用户一个查看来源、更正和忘记的入口。[现有偏好实现](../../src-tauri/src/agent/support/adaptive_constraints.rs)

验收要分别看下一句回复和跨会话表现。用未参与调提示的情境，覆盖临时例外、明确长期偏好、相反场景、后来纠正及撤回。检查真实模型最后怎么说，同时记录它实际看到了哪些证据。AngelBot 已有一次找回新旧原话却答旧值的失败，以及一次首帧已有更正、最终答对的独立案例；两者的主题和推理强度也不同，只适合定位后续测试重点。[路线图 P2 动态偏好](../current-roadmap.md)
