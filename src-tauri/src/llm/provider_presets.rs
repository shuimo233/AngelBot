//! Documented exceptions to the standard Chat Completions body. An arbitrary
//! relay named after a model does not establish the model's wire contract.

use super::{get_default_base_url, ThinkingEffort};

// Keep the default route, dedicated variable and model used for environment
// discovery together. The saved connection, when present, retains its model.
pub(crate) struct Preset {
    pub id: &'static str,
    pub url: &'static str,
    pub key: &'static str,
    pub model: &'static str,
}

const fn preset(
    id: &'static str,
    url: &'static str,
    key: &'static str,
    model: &'static str,
) -> Preset {
    Preset {
        id,
        url,
        key,
        model,
    }
}

pub(crate) const DEFAULT_CLAUDE: &str = "claude-sonnet-4-6";

#[rustfmt::skip]
pub(crate) const REMOTE: &[Preset] = &[
    preset("openai", "https://api.openai.com/v1", "OPENAI_API_KEY", "gpt-5"),
    preset("anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY", DEFAULT_CLAUDE),
    preset("google", "https://generativelanguage.googleapis.com/v1beta/openai", "GEMINI_API_KEY", "gemini-3.8-flash"),
    preset("deepseek", "https://api.deepseek.com", "DEEPSEEK_API_KEY", super::DEEPSEEK_DEFAULT_MODEL),
    preset("groq", "https://api.groq.com/openai/v1", "GROQ_API_KEY", "openai/gpt-oss-120b"),
    preset("azure", "", "AZURE_OPENAI_KEY", "gpt-4o"),
    preset("mistral", "https://api.mistral.ai/openai/v1", "MISTRAL_API_KEY", "mistral-small-latest"),
    preset("together", "https://api.together.ai/v1", "TOGETHER_API_KEY", "Qwen/Qwen3.5-9B"),
    preset("xai", "https://api.x.ai/v1", "XAI_API_KEY", "grok-4.7"),
    preset("openrouter", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "openai/gpt-4.1-mini"),
    preset("qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_API_KEY", "qwen-plus"),
    preset("moonshot", "https://api.moonshot.cn/v1", "MOONSHOT_API_KEY", "kimi-k3.1-pro"),
    preset("zhipu", "https://open.bigmodel.cn/api/paas/v4", "ZHIPUAI_API_KEY", "glm-5.4"),
    preset("minimax", "https://api.minimax.cn/v1", "MINIMAX_API_KEY", "MiniMax-M4"),
    preset("doubao", "https://ark.cn-beijing.volces.com/api/v3", "ARK_API_KEY", "doubao-seed-2-1-pro-260915"),
    preset("siliconflow", "https://api.siliconflow.cn/v1", "SILICONFLOW_API_KEY", "deepseek-ai/DeepSeek-V4-Flash"),
];

pub(crate) fn remote(id: &str) -> Option<&'static Preset> {
    REMOTE.iter().find(|entry| entry.id == id)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReasoningModel {
    KimiK3,
    MiniMax,
    MiniMaxM3,
}

pub(super) fn reasoning_model(provider: &str, base: &str, model: &str) -> Option<ReasoningModel> {
    if !matches!(provider, "moonshot" | "minimax") {
        return None;
    }
    let base = base.trim().trim_end_matches('/');
    if !base.is_empty() && base != get_default_base_url(provider) {
        return None;
    }
    match (provider, model.trim().to_ascii_lowercase().as_str()) {
        // https://platform.kimi.com/docs/api/models-overview.md
        ("moonshot", "kimi-k3" | "kimi-k3.1-pro" | "kimi-k3.1-pro-highspeed") => {
            Some(ReasoningModel::KimiK3)
        }
        // https://platform.minimax.cn/docs/api-reference/text-openai-api
        ("minimax", "minimax-m4" | "minimax-m3.1-flash") => Some(ReasoningModel::MiniMax),
        ("minimax", "minimax-m3") => Some(ReasoningModel::MiniMaxM3),
        _ => None,
    }
}

impl ReasoningModel {
    pub(super) fn efforts(self) -> Option<&'static [ThinkingEffort]> {
        use ThinkingEffort::{High, Low, Max, Medium, XHigh};
        match self {
            Self::KimiK3 => Some(&[Low, High, Max]),
            Self::MiniMax => Some(&[Low, Medium, High, XHigh, Max]),
            Self::MiniMaxM3 => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{
        api_config::ApiProviderConfig, model_connection::test_model_connection_impl,
    };
    use crate::llm::{self, ModelProtocol, ProviderConfig};
    use serde_json::{json, Value};
    use std::time::Duration;

    #[tokio::test]
    async fn provider_preset_probes_use_the_exact_chat_route_and_match_the_tool_receipt() {
        for (provider, path) in [
            ("qwen", "/compatible-mode/v1"),
            ("moonshot", "/v1"),
            ("zhipu", "/api/paas/v4"),
            ("minimax", "/v1"),
            ("doubao", "/api/v3"),
            ("siliconflow", "/v1"),
            ("xai", "/v1"),
            ("mistral", "/openai/v1"),
            ("openrouter", "/api/v1"),
            ("together", "/v1"),
            ("google", "/v1beta/openai"),
        ] {
            let preset = remote(provider).unwrap();
            let mut config = ProviderConfig {
                provider: provider.to_owned(),
                model: preset.model.into(),
                base_url: llm::get_default_base_url(provider),
                api_key: format!("synthetic-{provider}"),
                ..ProviderConfig::default()
            };
            assert_eq!(
                config.effective_protocol(),
                ModelProtocol::OpenaiChatCompletions
            );
            assert!(!llm::fast_mode_supported(&config));
            assert_eq!(reqwest::Url::parse(&config.base_url).unwrap().path(), path);
            assert_eq!(
                llm::create_provider_for_app(&config, None).unwrap().name(),
                provider
            );

            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            config.base_url = format!("http://{}{path}/", server.server_addr());
            let handle = std::thread::spawn(move || {
                for round in 0..3 {
                    let mut request = server
                        .recv_timeout(Duration::from_secs(5))
                        .unwrap()
                        .unwrap();
                    assert_eq!(request.method(), &tiny_http::Method::Post);
                    assert_eq!(request.url(), format!("{path}/chat/completions"));
                    assert!(request
                        .headers()
                        .iter()
                        .any(|h| h.field.equiv("Authorization")
                            && h.value.as_str() == format!("Bearer synthetic-{provider}")));
                    let body: Value = serde_json::from_reader(request.as_reader()).unwrap();
                    assert_eq!(body["stream"], true);
                    assert_eq!(body["model"], preset.model);
                    assert!(body.get("service_tier").is_none());
                    assert!(body.get("reasoning_effort").is_none());
                    let (delta, finish) = match round {
                        0 => (json!({"content":"OK"}), "stop"),
                        1 => {
                            assert_eq!(
                                body["tools"][0]["function"]["name"],
                                "angelbot_connection_probe"
                            );
                            (
                                json!({"tool_calls":[{"index":0,"id":"fixture","type":"function",
                                "function":{"name":"angelbot_connection_probe","arguments":"{\"echo\":\"ping\"}"}}]}),
                                "tool_calls",
                            )
                        }
                        _ => {
                            let tool = &body["messages"][2];
                            assert_eq!(tool["tool_call_id"], "fixture");
                            let result: Value =
                                serde_json::from_str(tool["content"].as_str().unwrap()).unwrap();
                            (json!({"content":result["receipt"]}), "stop")
                        }
                    };
                    let event = json!({"choices":[{"delta":delta,"finish_reason":finish}]});
                    request
                        .respond(
                            tiny_http::Response::from_string(format!(
                                "data: {event}\n\ndata: [DONE]\n\n"
                            ))
                            .with_header(
                                tiny_http::Header::from_bytes("Content-Type", "text/event-stream")
                                    .unwrap(),
                            ),
                        )
                        .unwrap();
                }
            });
            let report = test_model_connection_impl(
                None,
                ApiProviderConfig {
                    provider: config.provider,
                    model: config.model,
                    base_url: config.base_url,
                    api_key: config.api_key,
                    protocol: Some(ModelProtocol::OpenaiChatCompletions),
                    ..ApiProviderConfig::default()
                },
            )
            .await
            .unwrap();
            handle.join().unwrap();
            assert_eq!(
                serde_json::to_value(report).unwrap()["toolRoundTrip"],
                "verified",
                "{provider}"
            );
        }
    }
}
