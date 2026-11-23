//! One native Responses web search for an already-authorized foreground tool call.

use super::{
    read_http_error, transport, LlmFailure, LlmFailureKind, ModelAuthMode, OpenAiResponsesProvider,
    ProviderConfig, ResponsesStream,
};
use crate::agent::tool::ToolExecutionContext;
use crate::llm::auth::ModelCredentialSource;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

const MAX_QUERY_CHARS: usize = 512;
const MAX_TITLE_CHARS: usize = 240;
const MAX_URL_BYTES: usize = 2_048;
const MAX_SNIPPET_CHARS: usize = 360;
const MAX_RESULTS: u8 = 5;
const TIMEOUT: Duration = Duration::from_secs(60);
const CANCELLED: &str = "联网搜索已取消。";
const TIMED_OUT: &str = "ChatGPT 联网搜索超时，请核对连接后再试。";
const NOT_CONFIGURED: &str = "请先在模型设置中连接并保存已授权的 ChatGPT 套餐模型。";

fn bound_model(
    app: &tauri::AppHandle,
) -> Result<(ProviderConfig, Arc<dyn ModelCredentialSource>), String> {
    let config = crate::commands::api_config::load_api_config_internal()?
        .filter(|config| config.auth_mode == ModelAuthMode::ChatgptPlan)
        .ok_or(NOT_CONFIGURED)?;
    config.validate_connection().map_err(|_| NOT_CONFIGURED)?;
    let reference = config.credential_ref.as_deref().ok_or(NOT_CONFIGURED)?;
    let credentials =
        crate::llm::chatgpt_auth::credential_source(app, reference).map_err(|_| NOT_CONFIGURED)?;
    Ok((config, credentials))
}

/// Local, read-only check. The credential source does not refresh or send a
/// request until the search itself resolves its bearer token.
pub(crate) fn configured_model(app: &tauri::AppHandle) -> Result<String, String> {
    bound_model(app).map(|(config, _)| config.model)
}

pub(crate) fn search(
    app: &tauri::AppHandle,
    query: &str,
    limit: u8,
    context: Option<&ToolExecutionContext>,
) -> Result<Vec<Value>, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > MAX_QUERY_CHARS {
        return Err("请输入 512 字符以内的公开搜索关键词。".into());
    }
    if context.is_some_and(ToolExecutionContext::is_cancelled) {
        return Err(CANCELLED.into());
    }
    let (config, credentials) = bound_model(app)?;
    let provider = OpenAiResponsesProvider::new(&config, credentials)?;
    let remaining = context
        .and_then(ToolExecutionContext::remaining)
        .map_or(TIMEOUT, |limit| limit.min(TIMEOUT));
    if remaining.is_zero() {
        return Err(TIMED_OUT.into());
    }
    tauri::async_runtime::block_on(async {
        let request = async {
            tokio::time::timeout(remaining, search_http(&provider, query, limit))
                .await
                .map_err(|_| TIMED_OUT.to_owned())?
        };
        if let Some(context) = context {
            tokio::select! {
                biased;
                _ = context.cancellation.cancelled() => Err(CANCELLED.into()),
                result = request => result,
            }
        } else {
            request.await
        }
    })
}

fn search_body(model: &str, query: &str) -> Value {
    json!({
        "model": model,
        "input": [{"type":"message", "role":"user", "content":query}],
        "instructions": "Search the public web for the approved query. Provide a short summary supported by source citations.",
        "store": false,
        "stream": true,
        "tools": [{"type":"web_search", "search_context_size":"low"}],
        "tool_choice": "required",
        "include": ["web_search_call.action.sources"],
    })
}

async fn search_http(
    provider: &OpenAiResponsesProvider,
    query: &str,
    limit: u8,
) -> Result<Vec<Value>, String> {
    let authorization = provider
        .authorization()
        .await
        .map_err(|_| NOT_CONFIGURED)?
        .ok_or(NOT_CONFIGURED)?;
    // The existing Responses client disables redirects and protocol retries.
    // This single request also skips the chat transport's pre-connect retries.
    let mut response = provider
        .client
        .post(provider.endpoint.clone())
        .header(ACCEPT, "text/event-stream")
        .header(AUTHORIZATION, authorization)
        .json(&search_body(&provider.model, query))
        .send()
        .await
        .map_err(|error| user_failure(transport::request_failure(error, "Responses").kind))?;
    if !response.status().is_success() {
        return Err(user_failure(read_http_error(response).await.kind));
    }
    let mut parser = provider.response_parser(&[], None);
    parser.strict_framing = match response.headers().get(CONTENT_TYPE) {
        None => true,
        Some(value) if value.to_str().is_ok_and(|value| value.trim().is_empty()) => true,
        Some(value)
            if value
                .to_str()
                .ok()
                .and_then(|metadata| metadata.split(';').next())
                .is_some_and(|media_type| {
                    media_type.trim().eq_ignore_ascii_case("text/event-stream")
                }) =>
        {
            false
        }
        Some(_) => return Err("ChatGPT 联网搜索未返回可读取的事件流。".into()),
    };
    parser.search = Some(SearchCompletion::new(limit));
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| user_failure(transport::response_read_failure(error, "Responses").kind))?
    {
        parser
            .feed_classified(&chunk, None)
            .map_err(|failure| user_failure(failure.kind))?;
        if let Some(results) = parser
            .search
            .as_mut()
            .and_then(|search| search.results.take())
        {
            provider
                .credentials
                .validate_session()
                .map_err(|_| NOT_CONFIGURED)?;
            return Ok(results);
        }
    }
    Err("ChatGPT 联网搜索中断，未取得完整结果。".into())
}

fn user_failure(kind: LlmFailureKind) -> String {
    match kind {
        LlmFailureKind::Authentication
        | LlmFailureKind::Protocol {
            http_status: Some(401),
            ..
        } => NOT_CONFIGURED,
        LlmFailureKind::PermissionDenied
        | LlmFailureKind::Protocol {
            http_status: Some(400 | 403 | 404),
            ..
        } => "当前 ChatGPT 模型、账号或工作区可能无法使用联网搜索，请检查套餐连接与权限。",
        LlmFailureKind::QuotaExceeded | LlmFailureKind::RateLimited => {
            "ChatGPT 联网搜索达到当前套餐用量或频率限制，请稍后重试。"
        }
        LlmFailureKind::TimedOut => TIMED_OUT,
        LlmFailureKind::ResponseInterrupted => "ChatGPT 联网搜索中断，未取得完整结果。",
        _ => "ChatGPT 联网搜索暂不可用，未取得可核对的结果。",
    }
    .into()
}

pub(super) struct SearchCompletion {
    limit: usize,
    pub(super) results: Option<Vec<Value>>,
}

impl SearchCompletion {
    fn new(limit: u8) -> Self {
        Self {
            limit: usize::from(limit.clamp(1, MAX_RESULTS)),
            results: None,
        }
    }

    pub(super) fn complete(&mut self, items: &[Value]) -> Result<(), LlmFailure> {
        if !items.iter().any(|item| {
            item["type"] == "web_search_call"
                && item["status"] == "completed"
                && item["action"]["type"] == "search"
        }) || items.iter().any(|item| {
            !matches!(
                item["type"].as_str(),
                Some("web_search_call" | "message" | "reasoning")
            )
        }) {
            return Err("ChatGPT 未确认完成原生联网搜索。".into());
        }
        let mut seen = HashSet::new();
        let mut results = Vec::new();
        let mut add = |source: &Value, snippet: String| {
            if results.len() >= self.limit {
                return;
            }
            let Some(url) = source["url"].as_str().and_then(valid_source_url) else {
                return;
            };
            if !seen.insert(url.as_str().to_owned()) {
                return;
            }
            let title = source["title"]
                .as_str()
                .filter(|title| !title.trim().is_empty())
                .unwrap_or_else(|| url.host_str().unwrap_or_default());
            let title: String = title.trim().chars().take(MAX_TITLE_CHARS).collect();
            results.push(json!({"title":title, "url":url.as_str(), "snippet":snippet}));
        };
        for item in items.iter().filter(|item| {
            item["type"] == "message"
                && item["role"] == "assistant"
                && item["status"] == "completed"
        }) {
            for text in item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|content| content["type"] == "output_text")
            {
                for citation in text["annotations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|citation| citation["type"] == "url_citation")
                {
                    add(citation, cited_snippet(text, citation));
                }
            }
        }
        for item in items.iter().filter(|item| {
            item["type"] == "web_search_call"
                && item["status"] == "completed"
                && item["action"]["type"] == "search"
        }) {
            for source in item["action"]["sources"].as_array().into_iter().flatten() {
                add(source, String::new());
            }
        }
        self.results = Some(results);
        Ok(())
    }
}

fn valid_source_url(raw: &str) -> Option<reqwest::Url> {
    if raw.len() > MAX_URL_BYTES {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str().len() <= MAX_URL_BYTES)
        .then_some(url)
}

fn cited_snippet(output: &Value, citation: &Value) -> String {
    let Some(text) = output["text"].as_str() else {
        return String::new();
    };
    let (Some(start), Some(end)) = (
        citation["start_index"].as_u64(),
        citation["end_index"].as_u64(),
    ) else {
        return String::new();
    };
    let (Ok(start), Ok(end)) = (usize::try_from(start), usize::try_from(end)) else {
        return String::new();
    };
    let snippet: String = text
        .chars()
        .skip(start)
        .take(end.saturating_sub(start).min(MAX_SNIPPET_CHARS))
        .collect();
    if snippet.contains('\u{e200}') || !snippet.chars().any(char::is_alphabetic) {
        return String::new();
    }
    snippet
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::auth::StaticCredentialSource;
    use crate::llm::ModelProtocol;

    fn outputs() -> Vec<Value> {
        vec![
            json!({"type":"web_search_call","status":"completed","action":{
                "type":"search","sources":[
                    {"url":"https://records.example/summary"},
                    {"url":"https://public.example/details"},
                    {"url":"https://user:secret@bad.example/"}
                ]
            }}),
            json!({"type":"message","role":"assistant","status":"completed","content":[{
                "type":"output_text","text":"最新结果。 未引用文本。",
                "annotations":[
                    {"type":"url_citation","url":"https://records.example/summary","title":"Records","start_index":0,"end_index":5},
                    {"type":"url_citation","url":"file:///private/path","title":"Invalid"},
                    {"type":"file_citation","url":"https://invented.example/","title":"Unrelated"}
                ]
            }]}),
        ]
    }

    #[test]
    fn returns_only_safe_deduplicated_citations_and_native_sources() {
        let mut completion = SearchCompletion::new(5);
        completion.complete(&outputs()).unwrap();
        assert_eq!(
            completion.results.unwrap(),
            vec![
                json!({"url":"https://records.example/summary","title":"Records","snippet":"最新结果。"}),
                json!({"url":"https://public.example/details","title":"public.example","snippet":""}),
            ]
        );
        let mut capped = SearchCompletion::new(1);
        capped.complete(&outputs()).unwrap();
        assert_eq!(capped.results.unwrap().len(), 1);
    }

    #[test]
    fn a_citation_without_an_excerpt_still_supplies_a_source_link() {
        let mut items = outputs();
        items[1]["content"][0]["text"] = json!("[1]");
        items[1]["content"][0]["annotations"][0]["end_index"] = json!(3);
        let mut completion = SearchCompletion::new(1);
        completion.complete(&items).unwrap();
        assert_eq!(
            completion.results.unwrap(),
            vec![json!({"url":"https://records.example/summary","title":"Records","snippet":""}),]
        );
    }

    fn completed_event(output: Vec<Value>) -> String {
        format!(
            "event: response.completed\r\ndata: {}\r\n\r\n",
            json!({
                "type":"response.completed","response":{
                    "id":"resp_fixture","object":"response","status":"completed","output":output
                }
            })
        )
    }

    #[test]
    fn response_lifecycle_never_accepts_partial_or_model_only_search_claims() {
        let parser = || {
            let mut stream = ResponsesStream::new(
                "fixture-model",
                "fixture-ref",
                ModelAuthMode::ChatgptPlan,
                HashSet::new(),
            );
            stream.search = Some(SearchCompletion::new(5));
            stream
        };
        let mut partial = parser();
        partial
            .feed_classified(
                format!(
                    "data: {}\n\n",
                    json!({
                        "type":"response.output_item.done","output_index":0,"item":outputs()[0]
                    })
                )
                .as_bytes(),
                None,
            )
            .unwrap();
        assert!(partial.search.as_ref().unwrap().results.is_none());
        assert!(partial.finish().is_err());

        let mut fake = parser();
        assert!(fake
            .feed_classified(
                completed_event(outputs().into_iter().skip(1).collect()).as_bytes(),
                None,
            )
            .is_err());
        let mut unresolved = outputs();
        unresolved[0]["status"] = json!("in_progress");
        assert!(parser()
            .feed_classified(completed_event(unresolved).as_bytes(), None)
            .is_err());
        let mut unsupported = outputs();
        unsupported.push(json!({"type":"function_call","name":"unadvertised"}));
        assert!(parser()
            .feed_classified(completed_event(unsupported).as_bytes(), None)
            .is_err());

        let mut complete = parser();
        complete
            .feed_classified(
                format!(
                    "data: {}\n\n",
                    json!({
                        "type":"response.output_item.done","output_index":0,"item":outputs()[0]
                    })
                )
                .as_bytes(),
                None,
            )
            .unwrap();
        for bytes in completed_event(Vec::new()).as_bytes().chunks(7) {
            complete.feed_classified(bytes, None).unwrap();
        }
        assert_eq!(complete.search.unwrap().results.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn single_plan_http_request_contains_only_the_approved_query_and_search_tool() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fixture_endpoint = format!("http://{}/responses", listener.local_addr().unwrap());
        let fixture = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            let mut head = String::new();
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let length: usize = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse().unwrap())
                })
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let response = completed_event(outputs());
            reader.get_mut().write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()
            ).as_bytes()).await.unwrap();
            (head, serde_json::from_slice::<Value>(&body).unwrap())
        });
        let profile = ProviderConfig {
            provider: "openai".into(),
            model: "fixture-model".into(),
            base_url: "https://api.openai.com/v1".into(),
            auth_mode: ModelAuthMode::ChatgptPlan,
            protocol: Some(ModelProtocol::OpenaiResponses),
            credential_ref: Some("fixture-ref".into()),
            ..ProviderConfig::default()
        };
        let mut provider = OpenAiResponsesProvider::new(
            &profile,
            StaticCredentialSource::new("synthetic-token".into(), "fixture-ref".into()),
        )
        .unwrap();
        provider.endpoint = fixture_endpoint.parse().unwrap();
        let results = tokio::time::timeout(
            Duration::from_secs(3),
            search_http(&provider, "已批准查询", 1),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(results.len(), 1);
        let (head, body) = fixture.await.unwrap();
        assert!(head
            .to_ascii_lowercase()
            .contains("authorization: bearer synthetic-token"));
        assert_eq!(
            body["input"],
            json!([{"type":"message","role":"user","content":"已批准查询"}])
        );
        assert_eq!(
            body["tools"],
            json!([{"type":"web_search","search_context_size":"low"}])
        );
        assert_eq!(body["tool_choice"], "required");
        assert_eq!(body["include"], json!(["web_search_call.action.sources"]));
        assert_eq!(body["model"], "fixture-model");
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert!(body.get("previous_response_id").is_none());
        assert!(body.get("max_tool_calls").is_none());
    }
}
