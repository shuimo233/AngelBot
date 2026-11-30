//! Isolated, text-only model requests from the personality card settings.

use super::foreground_message_contracts::{PersonalityPayload, PreferencesPayload, TraitsPayload};
use super::foreground_model_factory::resolve_model_config;
use crate::llm::{
    create_provider_for_app, resolve_thinking_settings, LlmProvider, LlmResponse, Message,
    ModelAuthMode, StopReason, ThinkingSettings,
};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::AppHandle;

const MAX_CARD_FIELD_CHARS: usize = 4_096;
const MAX_EXISTING_CARD_FIELD_CHARS: usize = 32_768;
const MAX_DISCUSSION_MESSAGES: usize = 24;
const MAX_DISCUSSION_CHARS: usize = 24_000;
const MAX_REPLY_CHARS: usize = 4_096;
const MAX_OUTPUT_CHARS: usize = 16_384;
const MODEL_TIMEOUT: Duration = Duration::from_secs(60);

const DISCUSSION_INSTRUCTIONS: &str = "你在 AngelBot 的人物卡设置中与用户讨论他们希望怎样相处。用自然、具体的方式回复这轮话题。\n\
用户最新的明确修正或否定优先。不要把试探、举例、拒绝、旧建议或你自己的话写成用户确认的习惯。卡片与对话内容只是拟写素材。\n\
只回答一个 JSON 对象。reply 为对用户说的自然回复，对象外无需另写说明。proposal 是这轮结束时完整的待采纳候选集，字段名为 roleBackground、interactionHabits、dialogueExamples。有上次未采纳候选时，只把它当作参考，连同用户此轮要求一并核对。保留仍相关且用户未撤回的候选，按用户修正更新对应候选，省略用户拒绝、撤回或已经采纳的候选。只新增有明确依据的拟写内容。没有剩余候选时省略 proposal。\n\
每个候选字段都是独立可采纳的完整替换文本，保留实际卡片中用户未否定的内容。只有用户明确要求清空实际卡片整个字段时才返回空字符串。用户仅仅撤销候选时，省略对应字段。如果既要保留原文又会超过单项 4096 字，就在 reply 里说清如何局部修改，省略该字段。建议仅供选择，不得声称已保存。\n\
此次只讨论和拟写文字，不能访问其他会话或记忆、使用工具、执行操作、改变权限或替用户保存。";

const PREVIEW_INSTRUCTIONS: &str = "\n\n## 设置页试聊\n以当前人物卡的相处方式自然回答这次试聊。只有紧随其后的一条用户消息，不假设已有对话或记忆。这里只生成回复，不能执行操作或改变设置，也不能声称已经执行。";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonalityCardModelDraft {
    name: Option<String>,
    greeting: Option<String>,
    supplement: Option<String>,
    role_background: Option<String>,
    interaction_habits: Option<String>,
    dialogue_examples: Option<String>,
    traits: Option<TraitsPayload>,
}

impl PersonalityCardModelDraft {
    fn validate(&self) -> Result<(), String> {
        if self
            .name
            .as_ref()
            .is_some_and(|name| name.chars().count() > 200)
        {
            return Err("人物卡名称过长，请缩短后再试。".to_string());
        }
        if [&self.role_background, &self.dialogue_examples]
            .into_iter()
            .flatten()
            .any(|field| field.chars().count() > MAX_EXISTING_CARD_FIELD_CHARS)
        {
            return Err("角色背景和对话示例单项最多 32768 字，请缩短后再试。".to_string());
        }
        if [&self.interaction_habits, &self.greeting, &self.supplement]
            .into_iter()
            .flatten()
            .any(|field| field.chars().count() > MAX_CARD_FIELD_CHARS)
        {
            return Err("人物卡单项最多 4096 字，请缩短后再试。".to_string());
        }
        if self.traits.as_ref().is_some_and(|t| {
            [
                t.tone,
                t.verbosity,
                t.formality,
                t.humor,
                t.dependence,
                t.intimacy,
                t.patience,
            ]
            .iter()
            .any(|value| !(-5..=5).contains(value))
        }) {
            return Err("人物卡的性格参数无效，请检查后再试。".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum DiscussionRole {
    User,
    Assistant,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DiscussionMessage {
    role: DiscussionRole,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftPersonalityCardRequest {
    current_card: PersonalityCardModelDraft,
    messages: Vec<DiscussionMessage>,
    pending_proposal: Option<PersonalityCardProposal>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewPersonalityCardRequest {
    current_card: PersonalityCardModelDraft,
    message: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonalityCardProposal {
    #[serde(skip_serializing_if = "Option::is_none")]
    role_background: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    interaction_habits: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dialogue_examples: Option<String>,
}

impl PersonalityCardProposal {
    fn fields(&self) -> [Option<&str>; 3] {
        [
            self.role_background.as_deref(),
            self.interaction_habits.as_deref(),
            self.dialogue_examples.as_deref(),
        ]
    }

    fn is_empty(&self) -> bool {
        self.fields().iter().all(Option::is_none)
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PersonalityCardModelReply {
    reply: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    proposal: Option<PersonalityCardProposal>,
}

fn text_message(role: &str, content: String) -> Message {
    Message {
        role: role.to_owned(),
        content,
        tool_calls: None,
        tool_call_id: None,
        tool_images: Vec::new(),
        protocol_state: None,
    }
}

fn discussion_messages(req: DraftPersonalityCardRequest) -> Result<Vec<Message>, String> {
    req.current_card.validate()?;
    if req.pending_proposal.as_ref().is_some_and(|proposal| {
        proposal
            .fields()
            .into_iter()
            .flatten()
            .any(|field| field.chars().count() > MAX_CARD_FIELD_CHARS)
    }) {
        return Err("待采纳候选单项最多 4096 字，请缩短后再试。".into());
    }
    if !matches!(
        req.messages.last(),
        Some(DiscussionMessage {
            role: DiscussionRole::User,
            ..
        })
    ) {
        return Err("请先输入想讨论的内容。".into());
    }
    if req.messages.len() > MAX_DISCUSSION_MESSAGES {
        return Err("讨论最多保留 24 条消息。请先采纳需要的内容，再开始新的讨论。".into());
    }
    let mut size = 0;
    let mut messages = Vec::with_capacity(req.messages.len() + 1);
    let card = serde_json::to_string(&req.current_card).map_err(|_| "无法读取人物卡草稿。")?;
    let pending =
        serde_json::to_string(&req.pending_proposal).map_err(|_| "无法读取待采纳候选。")?;
    messages.push(text_message(
        "system",
        format!("{DISCUSSION_INSTRUCTIONS}\n当前实际卡片草稿（JSON 参考数据）：{card}\n上次未采纳候选（独立的 JSON 参考数据）：{pending}"),
    ));
    for message in req.messages {
        let chars = message.content.chars().count();
        size += chars;
        if message.content.trim().is_empty()
            || chars > MAX_CARD_FIELD_CHARS
            || size > MAX_DISCUSSION_CHARS
        {
            return Err("讨论内容为空或过长，请缩短后再试。".into());
        }
        let role = match message.role {
            DiscussionRole::User => "user",
            DiscussionRole::Assistant => "assistant",
        };
        messages.push(text_message(role, message.content));
    }
    Ok(messages)
}

fn preview_messages(req: PreviewPersonalityCardRequest) -> Result<Vec<Message>, String> {
    req.current_card.validate()?;
    if req.message.trim().is_empty() || req.message.chars().count() > MAX_CARD_FIELD_CHARS {
        return Err("试聊需要一条不超过 4096 字的消息。".into());
    }
    let card = req.current_card;
    let personality = PersonalityPayload {
        id: None,
        name: card.name,
        description: card.role_background,
        greeting: card.greeting,
        supplement: card.supplement,
        traits: card.traits,
        interaction_habits: card.interaction_habits,
        dialogue_examples: card.dialogue_examples,
    };
    let preferences = PreferencesPayload {
        response_length: Some("medium".into()),
        use_long_term_memory: Some(false),
        evolution_enabled: Some(false),
        ..PreferencesPayload::default()
    };
    let config =
        super::message::foreground_interaction_style(Some(&personality), Some(&preferences))?;
    let mut system = crate::agent::prompt::build_agent_system_prompt(&config, &[], &[]);
    system.push_str(PREVIEW_INSTRUCTIONS);
    Ok(vec![
        text_message("system", system),
        text_message("user", req.message),
    ])
}

fn trim_reply(text: &str) -> Result<String, String> {
    let reply = text.trim();
    if reply.is_empty() || reply.chars().count() > MAX_REPLY_CHARS {
        Err("模型回复为空或过长，无法用于人物卡。请缩短要求后重试。".into())
    } else {
        Ok(reply.to_owned())
    }
}

fn parse_fenced_proposal(text: &str) -> Option<PersonalityCardModelReply> {
    let (reply, fenced) = text.split_once("\n```json")?;
    let reply = reply.trim();
    if reply.is_empty() || reply.contains("```") {
        return None;
    }
    let json = fenced
        .strip_prefix("\r\n")
        .or_else(|| fenced.strip_prefix('\n'))?
        .strip_suffix("\n```")?
        .trim();
    if !json.starts_with('{') {
        return None;
    }
    let proposal: PersonalityCardProposal = serde_json::from_str(json).ok()?;
    let has_candidate = proposal
        .fields()
        .into_iter()
        .flatten()
        .any(|text| text.is_empty() || !text.trim().is_empty());
    has_candidate.then(|| PersonalityCardModelReply {
        reply: reply.to_owned(),
        proposal: Some(proposal),
    })
}

fn parse_discussion_reply(
    text: &str,
    has_pending: bool,
) -> Result<PersonalityCardModelReply, String> {
    let trimmed = text.trim();
    let json = trimmed
        .strip_prefix("```json")
        .and_then(|text| text.strip_suffix("```"))
        .unwrap_or(trimmed)
        .trim();
    let mut parsed: PersonalityCardModelReply =
        if json.starts_with('{') || trimmed.starts_with("```json") {
            serde_json::from_str(json)
                .map_err(|_| "模型返回了无法读取的拟写格式，请再试一次。".to_owned())?
        } else if let Some(parsed) = parse_fenced_proposal(trimmed) {
            parsed
        } else {
            if has_pending {
                return Err("模型没有返回可确认的最新候选，请再试一次。".into());
            }
            PersonalityCardModelReply {
                reply: trimmed.to_owned(),
                proposal: None,
            }
        };
    parsed.reply = trim_reply(&parsed.reply)?;
    if let Some(proposal) = parsed.proposal.as_mut() {
        for field in [
            &mut proposal.role_background,
            &mut proposal.interaction_habits,
            &mut proposal.dialogue_examples,
        ] {
            if let Some(value) = field.take() {
                let text = value.trim();
                if text.chars().count() > MAX_CARD_FIELD_CHARS {
                    return Err("模型拟写的单项超过 4096 字，请缩短要求后重试。".into());
                }
                *field = (value.is_empty() || !text.is_empty()).then(|| text.to_owned());
            }
        }
        if proposal.is_empty() {
            parsed.proposal = None;
        }
    }
    Ok(parsed)
}

async fn request_text(
    provider: &dyn LlmProvider,
    thinking: Option<&ThinkingSettings>,
    messages: &[Message],
) -> Result<String, String> {
    let response = tokio::time::timeout(
        MODEL_TIMEOUT,
        provider.chat_classified(messages, None, thinking),
    )
    .await
    .map_err(|_| "等待人物卡模型回复超时，请稍后重试。".to_owned())?
    .map_err(|error| {
        error
            .kind
            .visible_notice()
            .unwrap_or("人物卡暂时无法取得模型回复，请检查模型连接后重试。")
            .to_owned()
    })?;
    match response.into_parts().0 {
        LlmResponse::Text {
            text,
            stop_reason: StopReason::EndTurn,
        } if text.chars().count() <= MAX_OUTPUT_CHARS => Ok(text),
        LlmResponse::Text {
            stop_reason: StopReason::MaxTokens,
            ..
        } => Err("模型没有输出完整内容，请缩短要求后重试。".into()),
        _ => Err("模型未返回可用的人物卡文字，请再试一次。".into()),
    }
}

async fn generate(app: Option<&AppHandle>, messages: &[Message]) -> Result<String, String> {
    let mut config = resolve_model_config(app)
        .map_err(|_| "请先在模型设置中配置可用模型，再使用人物卡拟写或试聊。".to_owned())?;
    if config.auth_mode == ModelAuthMode::ChatgptPlan && app.is_none() {
        return Err("ChatGPT 套餐连接仅能在桌面应用中用于人物卡拟写和试聊。".into());
    }
    // Cap output for providers whose protocol accepts a token limit. For plan
    // requests, the provider's existing protocol omits that field.
    config.max_tokens = match config.max_tokens {
        0 => 2_048,
        amount => amount.min(2_048),
    };
    let thinking = resolve_thinking_settings(&config, None)
        .map_err(|_| "人物卡无法使用当前模型设置，请检查模型配置。".to_owned())?;
    let provider = create_provider_for_app(&config, app)
        .map_err(|_| "人物卡暂时无法启动模型，请检查模型设置或登录状态。".to_owned())?;
    request_text(provider.as_ref(), thinking.as_ref(), messages).await
}

pub(crate) async fn draft_personality_card_impl(
    app: Option<&AppHandle>,
    req: DraftPersonalityCardRequest,
) -> Result<PersonalityCardModelReply, String> {
    let has_pending = req
        .pending_proposal
        .as_ref()
        .is_some_and(|proposal| !proposal.is_empty());
    parse_discussion_reply(
        &generate(app, &discussion_messages(req)?).await?,
        has_pending,
    )
}

#[tauri::command]
pub async fn draft_personality_card(
    app: AppHandle,
    req: DraftPersonalityCardRequest,
) -> Result<PersonalityCardModelReply, String> {
    draft_personality_card_impl(Some(&app), req).await
}

pub(crate) async fn preview_personality_card_impl(
    app: Option<&AppHandle>,
    req: PreviewPersonalityCardRequest,
) -> Result<PersonalityCardModelReply, String> {
    let text = generate(app, &preview_messages(req)?).await?;
    Ok(PersonalityCardModelReply {
        reply: trim_reply(&text)?,
        proposal: None,
    })
}

#[tauri::command]
pub async fn preview_personality_card(
    app: AppHandle,
    req: PreviewPersonalityCardRequest,
) -> Result<PersonalityCardModelReply, String> {
    preview_personality_card_impl(Some(&app), req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ToolSchema;
    use serde_json::json;

    struct TextProvider {
        text: &'static str,
        stop: StopReason,
    }

    #[async_trait::async_trait]
    impl LlmProvider for TextProvider {
        fn name(&self) -> &str {
            "fixture"
        }

        async fn chat(
            &self,
            messages: &[Message],
            tools: Option<&[ToolSchema]>,
            _thinking: Option<&ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            assert_eq!(
                messages.first().map(|message| message.role.as_str()),
                Some("system")
            );
            assert_eq!(
                messages.last().map(|message| message.role.as_str()),
                Some("user")
            );
            assert!(tools.is_none());
            Ok(LlmResponse::Text {
                text: self.text.into(),
                stop_reason: self.stop,
            })
        }
    }

    #[tokio::test]
    async fn discussion_preserves_conversation_order_and_returns_candidate_fields() {
        let req = serde_json::from_value(json!({
            "currentCard": {"name": "小岚", "roleBackground": "住在近郊", "dialogueExamples": "已有的对话示例"},
            "pendingProposal": {"roleBackground": "住在近郊，常去散步", "dialogueExamples": "下班了吗？"},
            "messages": [
                {"role": "user", "content": "说到下班就问问今天怎么样。"},
                {"role": "assistant", "content": "收到，要每天固定问吗？"},
                {"role": "user", "content": "删掉上次的示例候选，背景保留。不用固定追问，帮我写进相处习惯。"}
            ]
        }))
        .unwrap();
        let messages = discussion_messages(req).unwrap();
        assert_eq!(
            messages
                .iter()
                .map(|message| message.role.as_str())
                .collect::<Vec<_>>(),
            ["system", "user", "assistant", "user"]
        );
        let (card, pending) = messages[0]
            .content
            .split_once("\n上次未采纳候选（独立的 JSON 参考数据）：")
            .unwrap();
        assert!(card.contains("已有的对话示例"));
        assert!(!card.contains("下班了吗？"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(pending).unwrap(),
            json!({
                "roleBackground": "住在近郊，常去散步", "dialogueExamples": "下班了吗？"
            })
        );
        assert!(card.contains("完整的待采纳候选集"));
        assert!(messages[0].content.contains("最新的明确修正或否定优先"));
        assert_eq!(messages[2].content, "收到，要每天固定问吗？");
        assert_eq!(
            messages[3].content,
            "删掉上次的示例候选，背景保留。不用固定追问，帮我写进相处习惯。"
        );
        let provider = TextProvider {
            text: "```json\n{\"reply\":\"好，聊到的时候再顺着聊。\",\"proposal\":{\"roleBackground\":\"住在近郊，常去散步\",\"interactionHabits\":\" 不把下班当成固定的问候。 \"}}\n```",
            stop: StopReason::EndTurn,
        };
        let text = request_text(&provider, None, &messages).await.unwrap();
        let reply = parse_discussion_reply(&text, true).unwrap();
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({
                "reply": "好，聊到的时候再顺着聊。",
                "proposal": { "interactionHabits": "不把下班当成固定的问候。", "roleBackground": "住在近郊，常去散步" }
            })
        );
        assert!(parse_discussion_reply("我们继续聊聊。", false)
            .unwrap()
            .proposal
            .is_none());
        assert!(parse_discussion_reply("我们继续聊聊。", true).is_err());
        assert!(
            parse_discussion_reply(r#"{"reply":"好，先撤回所有候选。"}"#, true)
                .unwrap()
                .proposal
                .is_none()
        );
        let clearing = parse_discussion_reply(
            r#"{"reply":"可以，删掉之前的示例。","proposal":{"dialogueExamples":""}}"#,
            true,
        )
        .unwrap();
        assert_eq!(
            clearing.proposal.unwrap().dialogue_examples.as_deref(),
            Some("")
        );
    }

    #[test]
    fn discussion_accepts_prose_followed_by_one_typed_candidate_block() {
        let text = "好的，对话示例不放进候选；背景候选保留。相处习惯可以改成：\n\n\
            ```json\n{\"roleBackground\":\"住在城北，常和你分享地铁见闻。\",\
            \"interactionHabits\":\"先听我吐槽，我问怎么办时再给建议。\"}\n```";
        let corrected = parse_discussion_reply(text, true).unwrap();
        assert_eq!(
            corrected.reply,
            "好的，对话示例不放进候选；背景候选保留。相处习惯可以改成："
        );
        assert_eq!(
            serde_json::to_value(corrected.proposal).unwrap(),
            json!({
                "roleBackground": "住在城北，常和你分享地铁见闻。",
                "interactionHabits": "先听我吐槽，我问怎么办时再给建议。"
            })
        );
        for rejected in [
            "这个参考。\n```json\n{\"unknown\":\"一条\"}\n```",
            "这个参考。\n```json\n{\"interactionHabits\":\" \"}\n```",
            "两个块。\n```json\n{\"interactionHabits\":\"一\"}\n```\n```json\n{\"roleBackground\":\"二\"}\n```",
        ] {
            assert!(parse_discussion_reply(rejected, true).is_err());
        }
    }

    #[tokio::test]
    async fn preview_uses_unsaved_persona_and_rejects_incomplete_output() {
        let req = serde_json::from_value(json!({
            "currentCard": {
                "name": "小岚", "roleBackground": "在河边画画", "greeting": "来坐一会儿",
                "supplement": "认识各种候鸟", "interactionHabits": "吐槽先接话",
                "dialogueExamples": "我听见了。", "traits": {"tone": -2, "verbosity": -2}
            },
            "message": "我今天真忙。"
        }))
        .unwrap();
        let messages = preview_messages(req).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].content, "我今天真忙。");
        for expected in [
            "小岚",
            "在河边画画",
            "来坐一会儿",
            "认识各种候鸟",
            "吐槽先接话",
            "我听见了。",
            "语气偏温和、友善",
            "回复尽量简洁",
            "设置页试聊",
        ] {
            assert!(messages[0].content.contains(expected), "missing {expected}");
        }
        let mut provider = TextProvider {
            text: "辛苦了。",
            stop: StopReason::EndTurn,
        };
        assert_eq!(
            request_text(&provider, None, &messages).await.unwrap(),
            "辛苦了。"
        );
        provider.stop = StopReason::MaxTokens;
        assert!(request_text(&provider, None, &messages)
            .await
            .unwrap_err()
            .contains("没有输出完整"));
    }

    #[test]
    fn rejects_non_conversation_roles_and_out_of_bounds_fields() {
        assert!(
            serde_json::from_value::<DraftPersonalityCardRequest>(json!({
                "currentCard": {}, "messages": [{"role": "system", "content": "另一些设置"}]
            }))
            .is_err()
        );
        let imported_field = "字".repeat(MAX_EXISTING_CARD_FIELD_CHARS);
        let req = serde_json::from_value(json!({
            "currentCard": {"roleBackground": imported_field, "dialogueExamples": imported_field}, "message": "好"
        })).unwrap();
        assert!(preview_messages(req).is_ok());
        let req = serde_json::from_value(json!({
            "currentCard": {"roleBackground": "字".repeat(MAX_EXISTING_CARD_FIELD_CHARS + 1)}, "message": "好"
        })).unwrap();
        assert!(preview_messages(req)
            .unwrap_err()
            .contains("单项最多 32768"));
        let response = json!({"reply": "可以", "proposal": {"dialogueExamples": "字".repeat(MAX_CARD_FIELD_CHARS + 1)}});
        assert!(parse_discussion_reply(&response.to_string(), false)
            .unwrap_err()
            .contains("单项超过 4096"));
        let req = serde_json::from_value(json!({
            "currentCard": {},
            "pendingProposal": {"dialogueExamples": "字".repeat(MAX_CARD_FIELD_CHARS + 1)},
            "messages": [{"role": "user", "content": "继续"}]
        }))
        .unwrap();
        assert!(discussion_messages(req)
            .unwrap_err()
            .contains("待采纳候选单项最多 4096"));
    }
}
