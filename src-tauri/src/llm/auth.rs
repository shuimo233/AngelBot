//! Credential acquisition is independent of the model wire protocol.
//! Secrets stay behind this seam; callers retain only a non-secret reference.

use super::{LlmFailure, LlmProtocolStage};
use std::sync::Arc;

#[async_trait::async_trait]
pub trait ModelCredentialSource: Send + Sync {
    async fn bearer_token(&self) -> Result<String, LlmFailure>;
    fn credential_ref(&self) -> &str;
    /// Re-check revocation before accepting completed inference or tool calls.
    fn validate_session(&self) -> Result<(), String> {
        Ok(())
    }
}

pub struct StaticCredentialSource {
    token: String,
    reference: String,
}

impl StaticCredentialSource {
    pub fn new(token: String, reference: String) -> Arc<dyn ModelCredentialSource> {
        Arc::new(Self { token, reference })
    }
}

#[async_trait::async_trait]
impl ModelCredentialSource for StaticCredentialSource {
    async fn bearer_token(&self) -> Result<String, LlmFailure> {
        Ok(self.token.clone())
    }

    fn credential_ref(&self) -> &str {
        &self.reference
    }
}

/// Only the closed recovery category crosses out of credential acquisition.
/// Credential sources can include private details in their diagnostic text.
pub(crate) fn credential_notice(failure: LlmFailure, mode: super::ModelAuthMode) -> LlmFailure {
    let kind = failure
        .at_protocol_stage(LlmProtocolStage::LoadCredentials, None)
        .kind;
    let diagnostic = match kind {
        super::LlmFailureKind::Authentication if mode == super::ModelAuthMode::ChatgptPlan =>
            "ChatGPT 套餐授权不可用。请在「设置 → 模型与 API」重新登录，之后可继续任务。本次模型请求未发送。".to_string(),
        super::LlmFailureKind::Protocol {
            stage: LlmProtocolStage::LoadCredentials,
            ..
        } => "模型凭据读取或刷新失败；本次模型请求未发送。".to_string(),
        _ => format!(
            "{} 本次模型请求未发送。",
            kind.visible_notice().unwrap_or("模型凭据不可用。")
        ),
    };
    LlmFailure { kind, diagnostic }
}
