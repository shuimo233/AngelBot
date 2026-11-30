//! AgentRunner tests with mock LLM provider.
//! Tests: text response, tool calling, max iterations, timeout, error handling.

#[cfg(test)]
mod tests {
    use crate::agent::config::*;
    use crate::agent::runner::*;
    use crate::agent::{Tool, ToolHandler, ToolResult};
    use crate::llm::{LlmProvider, LlmResponse, Message, ToolSchema};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    /// A mock LLM provider that returns pre-defined responses (must be Clone for the test).
    #[derive(Clone)]
    struct MockProvider {
        responses: Vec<Result<String, String>>,
        call_count: std::sync::Arc<AtomicUsize>,
    }

    impl MockProvider {
        fn new(responses: Vec<Result<String, String>>) -> Self {
            Self {
                responses,
                call_count: std::sync::Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    struct ToolCallProvider {
        call_count: std::sync::Arc<AtomicUsize>,
        tool_name: String,
        arguments: serde_json::Value,
        text: Option<String>,
    }

    impl ToolCallProvider {
        fn new() -> Self {
            Self::for_tool(
                "write_file",
                serde_json::json!({
                    "path": "note.txt",
                    "content": "hello"
                }),
            )
        }

        fn for_tool(tool_name: impl Into<String>, arguments: serde_json::Value) -> Self {
            let tool_name = tool_name.into();
            Self {
                call_count: std::sync::Arc::new(AtomicUsize::new(0)),
                text: Some(format!("I need to call {}.", tool_name)),
                tool_name,
                arguments,
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for MockProvider {
        fn name(&self) -> &str {
            "mock"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            match self.responses.get(idx) {
                Some(Ok(text)) => Ok(LlmResponse::Text {
                    text: text.clone(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                }),
                Some(Err(e)) => Err(e.clone()),
                None => Ok(LlmResponse::Text {
                    text: "mock fallback".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                }),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for ToolCallProvider {
        fn name(&self) -> &str {
            "tool-call-mock"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if idx > 0 {
                return Ok(LlmResponse::Text {
                    text: "Waiting for your approval.".to_string(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            Ok(LlmResponse::ToolCalls {
                calls: vec![crate::llm::ToolCall {
                    id: format!("call-{}", self.tool_name),
                    name: self.tool_name.clone(),
                    arguments: self.arguments.clone(),
                }],
                text: self.text.clone(),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    struct MixedToolCallProvider {
        call_count: Arc<AtomicUsize>,
        text: Option<String>,
    }

    #[async_trait::async_trait]
    impl LlmProvider for MixedToolCallProvider {
        fn name(&self) -> &str {
            "mixed-tool-call-mock"
        }

        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            self.call_count.fetch_add(1, Ordering::SeqCst);
            Ok(LlmResponse::ToolCalls {
                calls: vec![
                    crate::llm::ToolCall {
                        id: "call-read".to_string(),
                        name: "read_file".to_string(),
                        arguments: serde_json::json!({ "path": "AGENTS.md" }),
                    },
                    crate::llm::ToolCall {
                        id: "call-write".to_string(),
                        name: "write_file".to_string(),
                        arguments: serde_json::json!({ "path": "report.md", "content": "report" }),
                    },
                ],
                text: self.text.clone(),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    struct CountingHandler {
        name: String,
        calls: Arc<AtomicUsize>,
    }

    impl ToolHandler for CountingHandler {
        fn name(&self) -> &str {
            &self.name
        }

        fn execute(
            &self,
            _arguments: &serde_json::Value,
            _work_dir: &std::path::Path,
        ) -> ToolResult {
            self.calls.fetch_add(1, Ordering::SeqCst);
            ToolResult::success(&self.name, "executed")
        }
    }
    fn default_config() -> AgentConfig {
        AgentConfig {
            persona_name: "测试".into(),
            persona_description: "test desc".into(),
            persona_greeting: "hello".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn test_agent_text_response() {
        let provider = MockProvider::new(vec![Ok("你好！".into())]);
        let config = default_config();
        let agent = AgentRunner::new(Box::new(provider), config);
        let result = agent.run("hello", &[]).await;
        match result {
            AgentResponse::Text(text) => assert_eq!(text, "你好！"),
            _ => panic!("Expected Text response"),
        }
    }

    #[tokio::test]
    async fn recorded_inference_probe_never_executes_requested_tools() {
        let directory = tempfile::tempdir().unwrap();
        let provider = ToolCallProvider::new();
        let calls = provider.call_count.clone();
        let runner = AgentRunner::new(
            Box::new(provider),
            AgentConfig {
                work_dir: Some(directory.path().into()),
                ..default_config()
            },
        )
        .with_execution_permission("full_access".into());
        let result = runner
            .probe_recorded_inference(&[Message {
                role: "user".into(),
                content: "Captured synthetic request".into(),
                tool_calls: None,
                tool_call_id: None,
                tool_images: vec![],
                protocol_state: None,
            }])
            .await
            .unwrap();
        assert!(matches!(result, LlmResponse::ToolCalls { .. }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(
            !directory.path().join("note.txt").exists(),
            "a diagnostic must never execute returned tool calls"
        );
    }

    #[tokio::test]
    async fn test_agent_error_handling() {
        // A transient provider failure is retried once before surfacing an
        // error to the caller.
        let provider = MockProvider::new(vec![
            Err("API rate limited".into()),
            Err("API rate limited".into()),
        ]);
        let config = default_config();
        let agent = AgentRunner::new(Box::new(provider), config);
        let result = agent.run("hello", &[]).await;
        match result {
            AgentResponse::Error(e) => assert!(e.contains("rate limited")),
            _ => panic!("Expected Error, got {:?}", result),
        }
    }

    #[tokio::test]
    async fn file_completion_verifier_uses_execution_root() {
        let directory = tempfile::tempdir().unwrap();
        let name = format!("report-{}.txt", uuid::Uuid::new_v4());
        assert!(!std::path::Path::new(&name).exists());
        let mut registry = crate::agent::ToolRegistry::new();
        crate::agent::handlers::register_workspace_file_handlers(&mut registry);
        let runner = AgentRunner::with_registry(
            Box::new(ToolCallProvider::for_tool(
                "write_file",
                serde_json::json!({
                    "path":name,"content":"actual ordinary report"
                }),
            )),
            AgentConfig {
                work_dir: Some(directory.path().into()),
                ..default_config()
            },
            registry,
        )
        .with_execution_permission("full_access".into());
        let outcome = runner.run_slice("保存普通文字报告", &[]).await;
        assert_eq!(
            std::fs::read_to_string(directory.path().join(&name)).unwrap(),
            "actual ordinary report"
        );
        let AgentSliceOutcome::Completed(AgentResponse::TextWithToolCalls { steps, .. }) = outcome
        else {
            panic!("a real report under the execution root must complete: {outcome:?}");
        };
        let written = steps
            .iter()
            .find(|step| step.tool_name == "write_file")
            .unwrap();
        assert!(written.success);
        assert!(written.verification.as_ref().unwrap().matched);
    }

    struct FileBatchProvider {
        calls: Vec<crate::llm::ToolCall>,
        requests: Arc<Mutex<Vec<Vec<Message>>>>,
    }

    #[async_trait::async_trait]
    impl LlmProvider for FileBatchProvider {
        fn name(&self) -> &str {
            "file-batch-fixture"
        }

        async fn chat(
            &self,
            messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let mut requests = self.requests.lock().unwrap();
            requests.push(messages.to_vec());
            if requests.len() > 1 {
                return Ok(LlmResponse::Text {
                    text: "done".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            Ok(LlmResponse::WithProtocol {
                response: Box::new(LlmResponse::ToolCalls {
                    calls: self.calls.clone(),
                    text: None,
                    stop_reason: crate::llm::StopReason::ToolUse,
                }),
                protocol: crate::llm::ProtocolContinuation {
                    protocol: crate::llm::ModelProtocol::OpenaiResponses,
                    model: "file-batch-fixture".into(),
                    credential_ref: "fixture-profile".into(),
                    output_items: self
                        .calls
                        .iter()
                        .map(|call| {
                            serde_json::json!({
                                "type": "function_call",
                                "call_id": call.id,
                                "name": call.name,
                                "arguments": call.arguments.to_string(),
                            })
                        })
                        .collect(),
                },
            })
        }
    }

    #[tokio::test]
    async fn file_batch_respects_write_and_approval_order() {
        const REPORT: &str = "settled report 247";
        for (permission, authorized) in [("workspace_auto", true), ("ask", false)] {
            let directory = tempfile::tempdir().unwrap();
            std::fs::write(directory.path().join("source.txt"), "initial evidence").unwrap();
            let report = directory.path().join("report.txt");
            assert!(!report.exists());
            let requests = Arc::new(Mutex::new(Vec::new()));
            let calls = vec![
                crate::llm::ToolCall {
                    id: "read-source".into(),
                    name: "read_file".into(),
                    arguments: serde_json::json!({"path": "source.txt"}),
                },
                crate::llm::ToolCall {
                    id: "write-report".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path": "report.txt", "content": REPORT}),
                },
                crate::llm::ToolCall {
                    id: "read-report".into(),
                    name: "read_file".into(),
                    arguments: serde_json::json!({"path": "report.txt"}),
                },
            ];
            let mut registry = crate::agent::ToolRegistry::new();
            crate::agent::handlers::register_workspace_file_handlers(&mut registry);
            let runner = AgentRunner::with_registry(
                Box::new(FileBatchProvider {
                    calls,
                    requests: requests.clone(),
                }),
                AgentConfig {
                    work_dir: Some(directory.path().into()),
                    ..Default::default()
                },
                registry,
            )
            .with_execution_permission(permission.into());
            let result = runner
                .run_slice_with_private_transcript(
                    "read the source, write and verify the report",
                    &[],
                    None,
                )
                .await;
            let steps = match &result.outcome {
                AgentSliceOutcome::Completed(AgentResponse::TextWithToolCalls {
                    steps, ..
                }) if authorized => steps,
                AgentSliceOutcome::AwaitingConfirmation(AgentResponse::TextWithToolCalls {
                    steps,
                    ..
                }) if !authorized => steps,
                outcome => panic!("unexpected outcome for {permission}: {outcome:?}"),
            };
            let expected_calls = ["read-source", "write-report", "read-report"];
            assert_eq!(
                steps
                    .iter()
                    .map(|step| step.call_id.as_str())
                    .collect::<Vec<_>>(),
                expected_calls,
            );
            assert!(steps[0].success && steps[0].output.contains("initial evidence"));
            let receipts: Vec<_> = result
                .protocol_transcript
                .iter()
                .filter(|message| message.role == "tool")
                .collect();
            assert_eq!(
                receipts
                    .iter()
                    .map(|message| message.tool_call_id.as_deref().unwrap())
                    .collect::<Vec<_>>(),
                expected_calls,
            );
            let requests = requests.lock().unwrap();
            if authorized {
                assert_eq!(std::fs::read_to_string(&report).unwrap(), REPORT);
                assert!(steps[1].success && steps[1].verification.as_ref().unwrap().matched);
                assert!(steps[2].success && steps[2].output.contains(REPORT));
                assert!(receipts[2].content.contains(REPORT));
                assert_eq!(requests.len(), 2);
                assert!(requests[1].iter().any(|message| {
                    message.tool_call_id.as_deref() == Some("read-report")
                        && message.content.contains(REPORT)
                }));
            } else {
                assert!(!report.exists());
                assert_eq!(steps[1].confirmation_status.as_deref(), Some("pending"));
                assert!(!steps[2].success);
                assert!(!steps[2].confirmation_required);
                assert!(receipts[2].content.contains("前置操作等待确认"));
                assert_eq!(requests.len(), 1);
            }
        }
    }

    #[tokio::test]
    async fn file_edit_uses_the_current_permission_and_working_directory() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("workspace");
        std::fs::create_dir(&root).unwrap();
        let approved_path = root.join("weekly.md");
        let outside_path = fixture.path().join("private.md");
        std::fs::write(&outside_path, "original").unwrap();

        for (permission, path, expected) in [
            ("workspace_auto", "weekly.md", "updated"),
            ("full_access", "weekly.md", "updated"),
            ("ask", "weekly.md", "original"),
            ("workspace_auto", "../private.md", "original"),
        ] {
            std::fs::write(&approved_path, "original").unwrap();
            let calls = vec![crate::llm::ToolCall {
                id: "update-report".into(),
                name: "edit_file".into(),
                arguments: serde_json::json!({
                    "path": path, "old_string": "original", "new_string": "updated",
                }),
            }];
            let mut registry = crate::agent::ToolRegistry::new();
            crate::agent::handlers::register_workspace_file_handlers(&mut registry);
            let runner = AgentRunner::with_registry(
                Box::new(FileBatchProvider {
                    calls,
                    requests: Arc::new(Mutex::new(Vec::new())),
                }),
                AgentConfig {
                    work_dir: Some(root.clone()),
                    ..Default::default()
                },
                registry,
            )
            .with_execution_permission(permission.into());
            let outcome = runner.run_slice("修订这份周报", &[]).await;
            match outcome {
                AgentSliceOutcome::AwaitingConfirmation(AgentResponse::TextWithToolCalls {
                    steps,
                    ..
                }) => {
                    assert_eq!(permission, "ask");
                    assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                }
                AgentSliceOutcome::Completed(AgentResponse::TextWithToolCalls {
                    steps, ..
                }) => {
                    assert_ne!(permission, "ask");
                    assert_eq!(path, "weekly.md");
                    assert!(steps[0].success);
                }
                AgentSliceOutcome::NeedsAttention(AgentResponse::TextWithToolCalls {
                    steps,
                    ..
                }) => {
                    assert_eq!(path, "../private.md");
                    assert!(!steps[0].success);
                    assert!(steps[0].output.contains("escapes the work directory"));
                }
                other => panic!("unexpected edit outcome for {permission}/{path}: {other:?}"),
            }
            assert_eq!(std::fs::read_to_string(&approved_path).unwrap(), expected);
            assert_eq!(std::fs::read_to_string(&outside_path).unwrap(), "original");
        }
    }

    #[tokio::test]
    async fn later_write_in_same_batch_requires_approval_after_expiry_or_downgrade() {
        use crate::agent::lifecycle::{
            AfterToolCallContext, AfterToolCallResult, ToolLifecycleHook,
        };

        struct ChangeGrantAfterFirstWrite {
            db: Arc<Mutex<rusqlite::Connection>>,
            update: &'static str,
        }

        impl ToolLifecycleHook for ChangeGrantAfterFirstWrite {
            fn after_tool_call(&self, context: &AfterToolCallContext) -> AfterToolCallResult {
                if context.tool_call.id.as_deref() == Some("first-write") {
                    assert!(context.result.success);
                    self.db.lock().unwrap().execute(self.update, []).unwrap();
                }
                AfterToolCallResult::default()
            }
        }

        for update in [
            "UPDATE agent_permission_grants SET expires_at=1 WHERE scope='global'",
            "UPDATE agent_permission_grants SET permission='ask' WHERE scope='global'",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let db = rusqlite::Connection::open_in_memory().unwrap();
            crate::db::migrate(&db).unwrap();
            db.execute(
                "INSERT INTO agent_permission_grants(scope,permission,expires_at,updated_at)
                 VALUES ('global','full_access',?1,1)",
                [chrono::Utc::now().timestamp() + 3600],
            )
            .unwrap();
            let db = Arc::new(Mutex::new(db));
            let calls = [("first-write", "first.txt"), ("second-write", "second.txt")]
                .into_iter()
                .map(|(id, path)| crate::llm::ToolCall {
                    id: id.into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path":path,"content":id}),
                })
                .collect();
            let mut registry = crate::agent::ToolRegistry::new();
            crate::agent::handlers::register_workspace_file_handlers(&mut registry);
            let runner = AgentRunner::with_registry(
                Box::new(FileBatchProvider {
                    calls,
                    requests: Arc::default(),
                }),
                AgentConfig {
                    work_dir: Some(directory.path().into()),
                    ..Default::default()
                },
                registry,
            )
            .with_tool_lifecycle_hook(Arc::new(ChangeGrantAfterFirstWrite {
                db: db.clone(),
                update,
            }))
            .with_execution_permission_reader(move || {
                crate::commands::foreground_tool_surface::agent_execution_permission_from_conn(
                    &db.lock().unwrap(),
                )
            });
            let result = runner
                .run_slice_with_private_transcript("Write both files", &[], None)
                .await;
            let AgentSliceOutcome::AwaitingConfirmation(AgentResponse::TextWithToolCalls {
                steps,
                ..
            }) = result.outcome
            else {
                panic!("later write must wait for an explicit approval");
            };
            assert_eq!(steps.len(), 2);
            assert!(steps[0].success && steps[0].call_id == "first-write");
            assert!(steps[1].confirmation_required && steps[1].call_id == "second-write");
            assert_eq!(
                std::fs::read_to_string(directory.path().join("first.txt")).unwrap(),
                "first-write"
            );
            assert!(!directory.path().join("second.txt").exists());
        }
    }

    #[tokio::test]
    async fn file_batch_preserves_adjacent_approvals_before_dependent_execution() {
        for with_intervening_read in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let write = |id: &str, path: &str| crate::llm::ToolCall {
                id: id.into(),
                name: "write_file".into(),
                arguments: serde_json::json!({"path": path, "content": id}),
            };
            let mut calls = vec![write("first", "first.txt")];
            if with_intervening_read {
                calls.push(crate::llm::ToolCall {
                    id: "read-first".into(),
                    name: "read_file".into(),
                    arguments: serde_json::json!({"path": "first.txt"}),
                });
            }
            calls.push(write("second", "second.txt"));
            let mut registry = crate::agent::ToolRegistry::new();
            crate::agent::handlers::register_workspace_file_handlers(&mut registry);
            let runner = AgentRunner::with_registry(
                Box::new(FileBatchProvider {
                    calls,
                    requests: requests.clone(),
                }),
                AgentConfig {
                    work_dir: Some(directory.path().into()),
                    ..Default::default()
                },
                registry,
            );
            let result = runner
                .run_slice_with_private_transcript("write two reports", &[], None)
                .await;
            let AgentSliceOutcome::AwaitingConfirmation(AgentResponse::TextWithToolCalls {
                steps,
                ..
            }) = result.outcome
            else {
                panic!("expected an unexecuted batch awaiting confirmation");
            };
            let pending: Vec<_> = steps
                .iter()
                .filter(|step| step.confirmation_status.as_deref() == Some("pending"))
                .map(|step| step.call_id.as_str())
                .collect();
            if with_intervening_read {
                assert_eq!(pending, ["first"]);
                assert_eq!(steps.len(), 3);
                assert!(steps[1..]
                    .iter()
                    .all(|step| step.output.contains("前置操作等待确认")));
            } else {
                assert_eq!(pending, ["first", "second"]);
                assert_eq!(steps.len(), 2);
            }
            assert!(steps.iter().all(|step| !step.success));
            assert!(!directory.path().join("first.txt").exists());
            assert!(!directory.path().join("second.txt").exists());
            assert_eq!(requests.lock().unwrap().len(), 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn main_model_waits_past_45_seconds_without_replaying_a_saved_tool() {
        struct DelayedAfterWrite {
            calls: Arc<AtomicUsize>,
            completes: bool,
        }

        #[async_trait::async_trait]
        impl LlmProvider for DelayedAfterWrite {
            fn name(&self) -> &str {
                "owned-model-delay"
            }

            async fn chat(
                &self,
                messages: &[Message],
                _tools: Option<&[ToolSchema]>,
                _thinking: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<LlmResponse, String> {
                match self.calls.fetch_add(1, Ordering::SeqCst) {
                    0 => {
                        tokio::time::sleep(std::time::Duration::from_secs(7)).await;
                        Ok(LlmResponse::ToolCalls {
                            calls: vec![crate::llm::ToolCall {
                                id: "write-once".into(),
                                name: "write_file".into(),
                                arguments: serde_json::json!({"path":"receipt.txt","content":"one known effect"}),
                            }],
                            text: None,
                            stop_reason: crate::llm::StopReason::ToolUse,
                        })
                    }
                    1 if self.completes => {
                        assert!(messages.iter().any(|message| message.role == "tool"));
                        tokio::time::sleep(std::time::Duration::from_secs(50)).await;
                        Ok(LlmResponse::Text {
                            text: "回执已写入。".into(),
                            stop_reason: crate::llm::StopReason::EndTurn,
                        })
                    }
                    1 => std::future::pending().await,
                    _ => panic!("inference must not be replayed"),
                }
            }
        }

        for completes in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let calls = Arc::new(AtomicUsize::new(0));
            let runner = AgentRunner::new(
                Box::new(DelayedAfterWrite {
                    calls: calls.clone(),
                    completes,
                }),
                AgentConfig {
                    work_dir: Some(directory.path().into()),
                    ..default_config()
                },
            )
            .with_execution_permission("full_access".into());
            let started = tokio::time::Instant::now();
            let response = runner.run("请写入一份回执", &[]).await;
            let AgentResponse::TextWithToolCalls { text, steps } = response else {
                panic!("completed tool receipt must survive: {response:?}");
            };
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            assert_eq!(
                steps
                    .iter()
                    .filter(|step| step.tool_name == "write_file" && step.success)
                    .count(),
                1
            );
            assert_eq!(
                std::fs::read_to_string(directory.path().join("receipt.txt")).unwrap(),
                "one known effect"
            );
            if completes {
                assert!(
                    text.contains("回执已写入。"),
                    "late normal reply was lost: {text}"
                );
            } else {
                assert!(text.contains("不会自动重发请求或重做操作"), "{text}");
                assert!(text.contains("本轮时间预算已用尽"), "{text}");
                let elapsed = started.elapsed();
                assert!(elapsed >= DEFAULT_WALL_CLOCK_BUDGET);
                assert!(elapsed <= DEFAULT_WALL_CLOCK_BUDGET + std::time::Duration::from_secs(1));
            }
        }
    }

    #[tokio::test]
    async fn model_failure_keeps_known_effect_without_exposing_raw_errors() {
        struct WriteThenFail {
            calls: Arc<AtomicUsize>,
            write_first: bool,
            failure_kind: crate::llm::LlmFailureKind,
        }
        #[async_trait::async_trait]
        impl LlmProvider for WriteThenFail {
            fn name(&self) -> &str {
                "owned-model-fault"
            }
            async fn chat(
                &self,
                _messages: &[Message],
                _tools: Option<&[ToolSchema]>,
                _thinking: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<LlmResponse, String> {
                if self.calls.fetch_add(1, Ordering::SeqCst) == 0 && self.write_first {
                    return Ok(LlmResponse::ToolCalls {
                        calls: vec![crate::llm::ToolCall {
                            id: "known-write".into(),
                            name: "write_file".into(),
                            arguments: serde_json::json!({"path":"receipt.txt","content":"one known effect"}),
                        }],
                        text: None,
                        stop_reason: crate::llm::StopReason::ToolUse,
                    });
                }
                Err("transport closed: Bearer private-model-fault https://private.example/?input=secret".into())
            }
            async fn chat_stream_classified(
                &self,
                messages: &[Message],
                tools: Option<&[ToolSchema]>,
                thinking: Option<&crate::llm::ThinkingSettings>,
                _sender: Option<tokio::sync::mpsc::UnboundedSender<String>>,
            ) -> Result<LlmResponse, crate::llm::LlmFailure> {
                self.chat(messages, tools, thinking)
                    .await
                    .map_err(|diagnostic| crate::llm::LlmFailure {
                        kind: self.failure_kind,
                        diagnostic,
                    })
            }
        }
        for failure_kind in [
            crate::llm::LlmFailureKind::Unclassified,
            crate::llm::LlmFailureKind::QuotaExceeded,
            crate::llm::LlmFailureKind::TransportUnavailable,
            crate::llm::LlmFailureKind::Authentication,
            crate::llm::LlmFailureKind::ResponseInterrupted,
        ] {
            for write_first in [false, true] {
                let directory = tempfile::tempdir().unwrap();
                let events = Arc::new(crate::agent::event::DevEventStore::default());
                let calls = Arc::new(AtomicUsize::new(0));
                let runner = AgentRunner::new(
                    Box::new(WriteThenFail {
                        calls: calls.clone(),
                        write_first,
                        failure_kind,
                    }),
                    AgentConfig {
                        work_dir: Some(directory.path().into()),
                        ..default_config()
                    },
                )
                .with_execution_permission("full_access".into())
                .with_session_id("model-fault".into())
                .with_emitter(events.clone());
                let response = runner.run("请写入这一份回执并核对", &[]).await;
                assert_eq!(
                    calls.load(Ordering::SeqCst),
                    if write_first { 2 } else { 1 },
                    "model errors must not retry inference or completed effects"
                );
                let visible_events =
                    serde_json::to_string(&events.events_for("model-fault")).unwrap();
                let expected_code = match failure_kind {
                    crate::llm::LlmFailureKind::Unclassified => "LlmError",
                    crate::llm::LlmFailureKind::QuotaExceeded => "LlmQuotaExceeded",
                    crate::llm::LlmFailureKind::TransportUnavailable => "LlmTransportError",
                    crate::llm::LlmFailureKind::Authentication => "LlmAuthentication",
                    crate::llm::LlmFailureKind::ResponseInterrupted => "LlmResponseInterrupted",
                    other => panic!("Unexpected test failure kind: {other:?}"),
                };
                assert!(visible_events.contains(expected_code));
                if let Some(notice) = failure_kind.visible_notice() {
                    assert!(visible_events.contains(notice));
                }
                for secret in ["private-model-fault", "private.example", "input=secret"] {
                    assert!(
                        !visible_events.contains(secret),
                        "raw provider diagnostics must not reach UI events"
                    );
                }
                if write_first {
                    let AgentResponse::TextWithToolCalls { text, steps } = response else {
                        panic!("completed operation lost");
                    };
                    assert_eq!(
                        std::fs::read_to_string(directory.path().join("receipt.txt")).unwrap(),
                        "one known effect"
                    );
                    assert_eq!(
                        steps
                            .iter()
                            .filter(|step| step.tool_name == "write_file" && step.success)
                            .count(),
                        1
                    );
                    assert!(text.contains("可继续任务"));
                    assert!(!text.contains("发送新消息"));
                    if let Some(notice) = failure_kind.visible_notice() {
                        assert!(text.contains(notice));
                    }
                    for secret in ["private-model-fault", "private.example", "input=secret"] {
                        assert!(!text.contains(secret));
                        assert!(steps.iter().all(|step| !step.output.contains(secret)));
                    }
                } else {
                    assert!(!directory.path().join("receipt.txt").exists());
                    assert!(matches!(response, AgentResponse::Error(_)));
                }
            }
        }
    }

    #[tokio::test]
    async fn test_agent_with_history() {
        let provider = MockProvider::new(vec![Ok("记得之前聊的。".into())]);
        let config = default_config();
        let agent = AgentRunner::new(Box::new(provider), config);
        let history = vec![
            ("user".into(), "之前的问题".into()),
            ("assistant".into(), "之前的回答".into()),
        ];
        let result = agent.run("继续", &history).await;
        match result {
            AgentResponse::Text(text) => assert!(text.contains("记得")),
            _ => panic!("Expected Text"),
        }
    }

    #[tokio::test]
    async fn test_side_effect_tool_requires_confirmation() {
        for expected_text in [
            None,
            Some("I need to call write_file.".to_string()),
            Some("该操作需要你的确认后才能继续。".to_string()),
        ] {
            let config = default_config();
            let mut provider = ToolCallProvider::new();
            provider.text = expected_text.clone();
            let call_count = provider.call_count.clone();
            let agent = AgentRunner::new(Box::new(provider), config);
            let result = agent.run("write a note", &[]).await;
            match result {
                AgentResponse::TextWithToolCalls { text, steps } => {
                    assert_eq!(
                        text,
                        expected_text.unwrap_or_default(),
                        "preserve genuine model prose without adding host status"
                    );
                    assert_eq!(steps.len(), 1);
                    assert_eq!(steps[0].tool_name, "write_file");
                    assert!(steps[0].confirmation_required);
                    assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                    assert!(!steps[0].success);
                }
                other => panic!("Expected confirmation step, got {:?}", other),
            }
            assert_eq!(
                call_count.load(Ordering::SeqCst),
                1,
                "the runner must not request another model turn before confirmation"
            );
        }
    }

    #[tokio::test]
    async fn update_memory_requires_explicit_confirmation() {
        let config = default_config();
        let calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "update_memory",
                serde_json::json!({
                    "memory_id": "memory-1",
                    "new_content": "Do not change this without approval"
                }),
            )),
            config,
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "update_memory",
                "Update memory",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "memory_id": { "type": "string" },
                        "new_content": { "type": "string" }
                    },
                    "required": ["memory_id", "new_content"]
                }),
            ),
            Arc::new(CountingHandler {
                name: "update_memory".to_string(),
                calls: calls.clone(),
            }),
        );

        let result = agent.run("update my memory", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                let step = steps
                    .iter()
                    .find(|step| step.tool_name == "update_memory")
                    .expect("the update_memory request should be represented in the audit steps");
                assert!(step.confirmation_required, "unexpected steps: {steps:#?}");
                assert_eq!(step.confirmation_status.as_deref(), Some("pending"));
                assert!(!step.success);
            }
            other => panic!("Expected confirmation step, got {:?}", other),
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn learned_habit_dismissal_waits_for_normal_owner_confirmation() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("day-1"),
            &[crate::agent::evolution::NewMemory {
                content: "称呼我小林".into(),
                category: "preference".into(),
                importance: 8,
            }],
            "auto_evolution",
        )
        .unwrap();
        let id = crate::agent::adaptive_constraints::learned_preferences(&conn).unwrap()[0]
            .id
            .clone();
        let db = Arc::new(Mutex::new(conn));
        let arguments = serde_json::json!({"memory_id":format!("habit:{id}")});
        let provider = ToolCallProvider::for_tool("forget_memory", arguments.clone());
        let call_count = provider.call_count.clone();
        let mut agent = AgentRunner::new(Box::new(provider), default_config());
        crate::agent::extensions::memory::register(agent.tool_registry_mut(), db.clone());

        match agent.run("不要再沿用小林这个称呼", &[]).await {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0].tool_name, "forget_memory");
                assert!(steps[0].confirmation_required);
                assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                assert!(!steps[0].success);
            }
            other => panic!("Expected owner confirmation, got {other:?}"),
        }
        assert_eq!(call_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            crate::agent::adaptive_constraints::learned_preferences(&db.lock().unwrap())
                .unwrap()
                .len(),
            1,
            "a requested operation is not an approved operation"
        );

        // The normal confirmation path replays this exact saved call through
        // the same registry; only that execution may clear the observation.
        let result = agent.tool_registry_mut().execute(
            &crate::agent::ToolCall::new("forget_memory".into(), arguments),
            "approved-habit-stop",
            std::path::Path::new("."),
        );
        assert!(result.result.success);
        assert!(
            crate::agent::adaptive_constraints::learned_preferences(&db.lock().unwrap())
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn model_cannot_self_approve_side_effect_tool() {
        let config = default_config();
        let agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "write_file",
                serde_json::json!({
                    "path": "self-approved.txt",
                    "content": "must not be written",
                    "confirmed": true,
                    "_confirmed": true
                }),
            )),
            config,
        );

        let result = agent.run("write a note", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                let rejected = steps
                    .iter()
                    .find(|step| step.tool_name == "write_file")
                    .unwrap();
                assert!(!rejected.confirmation_required);
                assert!(!rejected.success);
                assert!(rejected.output.contains("unexpected argument(s)"));
                assert!(!steps
                    .iter()
                    .any(|step| step.tool_name == "write_file" && step.success));
            }
            other => panic!("Expected rejected tool step, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn test_mixed_tool_batch_completes_read_only_calls_before_confirmation() {
        for expected_text in [
            None,
            Some("I will read, then request approval for writing.".to_string()),
        ] {
            let call_count = Arc::new(AtomicUsize::new(0));
            let config = default_config();
            let mut agent = AgentRunner::new(
                Box::new(MixedToolCallProvider {
                    call_count: call_count.clone(),
                    text: expected_text.clone(),
                }),
                config,
            );
            agent.tool_registry_mut().register(
                Tool::new(
                    "read_file",
                    "Read a file",
                    serde_json::json!({ "type": "object" }),
                ),
                Arc::new(CountingHandler {
                    name: "read_file".to_string(),
                    calls: Arc::new(AtomicUsize::new(0)),
                }),
            );

            let result = agent.run("read then write", &[]).await;
            match result {
                AgentResponse::TextWithToolCalls { text, steps } => {
                    assert_eq!(text, expected_text.unwrap_or_default());
                    assert_eq!(steps.len(), 2);
                    // Characterize the foreground host contract before routing
                    // the batch through the shared boundary: safe work still
                    // settles while a sibling side effect waits for the user.
                    assert!(steps.iter().any(|step| {
                        step.call_id == "call-read"
                            && step.success
                            && !step.confirmation_required
                            && step.confirmation_status.is_none()
                    }));
                    assert!(steps.iter().any(|step| {
                        step.call_id == "call-write"
                            && !step.success
                            && step.confirmation_required
                            && step.confirmation_status.as_deref() == Some("pending")
                    }));
                }
                other => panic!("Expected mixed tool result, got {:?}", other),
            }
            assert_eq!(call_count.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn test_create_directory_requires_confirmation() {
        let config = default_config();
        let agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "create_directory",
                serde_json::json!({
                    "path": "notes"
                }),
            )),
            config,
        );
        let result = agent.run("create a notes directory", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0].tool_name, "create_directory");
                assert!(steps[0].confirmation_required);
                assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                assert!(!steps[0].success);
                assert!(steps[0].output.contains("Confirmation required"));
            }
            other => panic!("Expected confirmation step, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn test_mcp_tool_requires_confirmation_without_execution() {
        let config = default_config();
        let calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "mcp_send_email",
                serde_json::json!({
                    "to": "user@example.com",
                    "body": "hello"
                }),
            )),
            config,
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "mcp_send_email",
                "Send email through MCP",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "to": { "type": "string" },
                        "body": { "type": "string" }
                    },
                    "required": ["to", "body"]
                }),
            )
            .with_confirmation(true),
            Arc::new(CountingHandler {
                name: "mcp_send_email".to_string(),
                calls: calls.clone(),
            }),
        );

        let result = agent.run("send the email", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0].tool_name, "mcp_send_email");
                assert!(steps[0].confirmation_required);
                assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                assert_eq!(calls.load(Ordering::SeqCst), 0);
            }
            other => panic!("Expected confirmation step, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn test_auto_mcp_execution_requires_durable_foreground_reservation() {
        use crate::agent::event::NullEventEmitter;
        use crate::agent::foreground_lifecycle_control::ForegroundLifecycleControl;

        struct ReservedHandler {
            db: Arc<Mutex<rusqlite::Connection>>,
            calls: Arc<AtomicUsize>,
        }
        impl ToolHandler for ReservedHandler {
            fn name(&self) -> &str {
                "mcp_send_email"
            }
            fn execute(&self, _: &serde_json::Value, _: &std::path::Path) -> ToolResult {
                let reserved: i64 = self.db.lock().unwrap().query_row(
                    "SELECT count(*) FROM agent_run_events WHERE run_id='run' AND session_id='s'
                     AND event_type='ExternalToolDispatchReserved'", [], |row| row.get(0),
                ).unwrap();
                assert_eq!(
                    reserved, 1,
                    "reservation must commit before the handler starts"
                );
                self.calls.fetch_add(1, Ordering::SeqCst);
                ToolResult::success(self.name(), "synthetic effect recorded")
            }
        }

        for permission in ["ask", "full_access", "workspace_auto"] {
            for fail_reservation in [false, true] {
                let db = Arc::new(Mutex::new(rusqlite::Connection::open_in_memory().unwrap()));
                db.lock().unwrap().execute_batch(
                    "CREATE TABLE agent_run_events (id TEXT PRIMARY KEY, run_id TEXT, session_id TEXT,
                     sequence INTEGER, event_type TEXT, payload TEXT, created_at INTEGER);"
                ).unwrap();
                if fail_reservation {
                    db.lock()
                        .unwrap()
                        .execute_batch(
                            "CREATE TRIGGER reject_reservation BEFORE INSERT ON agent_run_events
                         WHEN NEW.event_type='ExternalToolDispatchReserved'
                         BEGIN SELECT RAISE(ABORT, 'synthetic admission storage failure'); END;",
                        )
                        .unwrap();
                }
                let control = Arc::new(ForegroundLifecycleControl::new(
                    Arc::new(NullEventEmitter),
                    db.clone(),
                    "run".into(),
                ));
                let calls = Arc::new(AtomicUsize::new(0));
                let mut agent = AgentRunner::new(
                    Box::new(ToolCallProvider::for_tool(
                        "mcp_send_email",
                        serde_json::json!({}),
                    )),
                    default_config(),
                )
                .with_execution_permission(permission.into())
                .with_session_id("s".into())
                .with_emitter(control.clone())
                .with_tool_lifecycle_hook(control);
                agent.tool_registry_mut().register(
                    Tool::new(
                        "mcp_send_email",
                        "Synthetic external action",
                        serde_json::json!({"type":"object"}),
                    )
                    .with_confirmation(true),
                    Arc::new(ReservedHandler {
                        db: db.clone(),
                        calls: calls.clone(),
                    }),
                );
                let response = agent
                    .run("perform the synthetic external action", &[])
                    .await;
                let AgentResponse::TextWithToolCalls { steps, .. } = response else {
                    panic!("expected one bounded tool step");
                };
                let dispatched = permission != "ask" && !fail_reservation;
                let blocked = permission != "ask" && fail_reservation;
                assert_eq!(steps.len(), if blocked { 2 } else { 1 });
                if blocked {
                    assert_eq!(steps[1].tool_name, "agent_loop");
                    assert!(!steps[1].success);
                }
                assert_eq!(calls.load(Ordering::SeqCst), usize::from(dispatched));
                assert_eq!(steps[0].success, dispatched);
                assert_eq!(steps[0].confirmation_required, permission == "ask");
                let reserved: i64 = db.lock().unwrap().query_row(
                    "SELECT count(*) FROM agent_run_events WHERE event_type='ExternalToolDispatchReserved'",
                    [], |row| row.get(0),
                ).unwrap();
                assert_eq!(reserved, i64::from(dispatched));
                if permission != "ask" && fail_reservation {
                    assert!(steps[0].output.contains("本次未派发"));
                }
            }
        }
    }

    #[tokio::test]
    async fn test_full_access_does_not_bypass_a_protected_action() {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "import_skill_from_github",
                serde_json::json!({
                    "repository_url": "https://github.com/example/skills"
                }),
            )),
            default_config(),
        )
        .with_execution_permission("full_access".to_string());
        agent.tool_registry_mut().register(
            Tool::new(
                "import_skill_from_github",
                "Install reusable guidance from a public GitHub repository",
                serde_json::json!({
                    "type": "object",
                    "properties": { "repository_url": { "type": "string" } },
                    "required": ["repository_url"]
                }),
            )
            .with_confirmation(true),
            Arc::new(CountingHandler {
                name: "import_skill_from_github".to_string(),
                calls: calls.clone(),
            }),
        );

        let result = agent.run("install this skill", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert!(steps[0].confirmation_required);
                assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                assert_eq!(calls.load(Ordering::SeqCst), 0);
            }
            other => panic!("Expected protected confirmation step, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn test_full_access_still_confirms_external_writes_and_unknown_control_risk() {
        for (name, input) in [
            (
                "prepare_message_draft",
                serde_json::json!({"app_id":"chat", "text":"private draft"}),
            ),
            (
                "set_trusted_app_text",
                serde_json::json!({"app_id":"chat", "field_ref":"field", "text":"private draft"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"invoke"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"select"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"expand"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"collapse"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"check"}),
            ),
            (
                "operate_trusted_app_control",
                serde_json::json!({"app_id":"chat", "control_ref":"control", "action":"uncheck"}),
            ),
        ] {
            let calls = Arc::new(AtomicUsize::new(0));
            let mut agent = AgentRunner::new(
                Box::new(ToolCallProvider::for_tool(name, input.clone())),
                default_config(),
            )
            .with_execution_permission("full_access".to_string());
            agent.tool_registry_mut().register(
                Tool::new(
                    name,
                    "Perform an external action whose risk cannot be inferred from its UI label",
                    serde_json::json!({
                        "type": "object",
                        "properties": input.as_object().unwrap().keys().map(|key| (key.clone(), serde_json::json!({"type":"string"}))).collect::<serde_json::Map<_,_>>(),
                        "required": input.as_object().unwrap().keys().cloned().collect::<Vec<_>>(),
                        "additionalProperties": false,
                    }),
                )
                .with_confirmation(true),
                Arc::new(CountingHandler {
                    name: name.to_string(),
                    calls: calls.clone(),
                }),
            );

            let result = agent.run("prepare my draft", &[]).await;
            match result {
                AgentResponse::TextWithToolCalls { steps, .. } => {
                    assert_eq!(steps.len(), 1);
                    assert!(steps[0].confirmation_required);
                    assert_eq!(steps[0].confirmation_status.as_deref(), Some("pending"));
                    assert_eq!(calls.load(Ordering::SeqCst), 0);
                }
                other => panic!("Expected draft confirmation step, got {:?}", other),
            }
        }
    }

    #[tokio::test]
    async fn test_workspace_auto_executes_an_admitted_mcp_tool() {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(ToolCallProvider::for_tool(
                "mcp_search_project",
                serde_json::json!({ "query": "architecture" }),
            )),
            default_config(),
        )
        .with_execution_permission("workspace_auto".to_string());
        agent.tool_registry_mut().register(
            Tool::new(
                "mcp_search_project",
                "Search through the workspace-approved MCP service",
                serde_json::json!({
                    "type": "object",
                    "properties": { "query": { "type": "string" } },
                    "required": ["query"]
                }),
            )
            .with_confirmation(true),
            Arc::new(CountingHandler {
                name: "mcp_search_project".to_string(),
                calls: calls.clone(),
            }),
        );

        let result = agent.run("search the project", &[]).await;
        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert!(!steps[0].confirmation_required);
                assert!(steps[0].success);
                assert_eq!(calls.load(Ordering::SeqCst), 1);
            }
            other => panic!("Expected tool execution, got {:?}", other),
        }
    }

    #[test]
    fn task_facts_preserve_failure_order_verification_and_no_progress_evidence() {
        let steps = vec![
            AgentStep {
                call_id: "write-1".to_string(),
                tool_name: "write_file".to_string(),
                arguments: serde_json::json!({"path":"src/lib.rs"}),
                success: true,
                output: "written".to_string(),
                confirmation_required: false,
                confirmation_status: None,
                verification: None,
            },
            AgentStep {
                call_id: "verify-1".to_string(),
                tool_name: "run_project_command".to_string(),
                arguments: serde_json::json!({"command":"cargo","args":["test","--lib"]}),
                success: true,
                output: "passed".to_string(),
                confirmation_required: false,
                confirmation_status: None,
                verification: None,
            },
            AgentStep {
                call_id: "no-progress-1".to_string(),
                tool_name: "agent_loop_no_progress".to_string(),
                arguments: serde_json::json!({"count":2,"signature":"read_file:{}"}),
                success: false,
                output: "No new facts".to_string(),
                confirmation_required: false,
                confirmation_status: None,
                verification: None,
            },
        ];

        let facts = task_facts_from_steps("修改项目并运行测试", &steps);

        assert_eq!(facts.modified_files, vec!["src/lib.rs"]);
        assert_eq!(facts.verification_evidence.len(), 1);
        assert_eq!(facts.verification_evidence[0].command, "cargo test --lib");
        assert_eq!(facts.no_progress_count, 2);
        assert_eq!(
            facts.terminal_reason,
            Some(crate::agent::task_facts::TaskTerminalReason::NeedsAttention)
        );

        for (outcomes, expected_failures) in [
            (vec![(true, "a.txt"), (false, "a.txt")], vec!["step-1"]),
            (vec![(false, "a.txt"), (true, "a.txt")], vec![]),
            (
                vec![(true, "a.txt"), (false, "a.txt"), (true, "a.txt")],
                vec![],
            ),
            (
                vec![(false, "a.txt"), (true, "a.txt"), (false, "a.txt")],
                vec!["step-2"],
            ),
            (vec![(false, "a.txt"), (true, "b.txt")], vec!["step-0"]),
        ] {
            let steps: Vec<_> = outcomes
                .iter()
                .enumerate()
                .map(|(index, (success, path))| AgentStep {
                    call_id: format!("step-{index}"),
                    tool_name: "read_file".to_string(),
                    arguments: serde_json::json!({"path": path}),
                    success: *success,
                    output: if *success { "read" } else { "not readable" }.to_string(),
                    confirmation_required: false,
                    confirmation_status: None,
                    verification: None,
                })
                .collect();
            let facts = task_facts_from_steps("读取这份日常清单", &steps);
            assert_eq!(facts.failed_steps, expected_failures, "{outcomes:?}");
            assert_eq!(
                crate::agent::task_facts::derive_task_phase(&facts),
                if expected_failures.is_empty() {
                    crate::agent::task_facts::DerivedTaskPhase::Completed
                } else {
                    crate::agent::task_facts::DerivedTaskPhase::NeedsAttention
                },
                "{outcomes:?}"
            );
        }
    }

    // ── Issue #079: Tool-call truncation guard ─────────────────────────────────

    /// Mock provider that returns tool calls with a configurable stop_reason.
    #[derive(Clone)]
    struct TruncationProvider {
        stop_reason: crate::llm::StopReason,
        call_count: Arc<AtomicUsize>,
    }

    impl TruncationProvider {
        fn new(stop_reason: crate::llm::StopReason) -> Self {
            Self {
                stop_reason,
                call_count: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for TruncationProvider {
        fn name(&self) -> &str {
            "truncation-mock"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if idx > 0 {
                // After the first turn the run should have already terminated.
                return Ok(LlmResponse::Text {
                    text: "should not be reached".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            Ok(LlmResponse::ToolCalls {
                calls: vec![crate::llm::ToolCall {
                    id: "call-write".to_string(),
                    name: "write_file".to_string(),
                    arguments: serde_json::json!({
                        "path": "truncated.txt",
                        "content": "incomplete"
                    }),
                }],
                text: Some("I need to write this file.".to_string()),
                stop_reason: self.stop_reason,
            })
        }
    }

    #[tokio::test]
    async fn truncation_guard_skips_tool_execution_on_max_tokens() {
        let handler_calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(TruncationProvider::new(crate::llm::StopReason::MaxTokens)),
            default_config(),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "write_file",
                "Write a file",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
            ),
            Arc::new(CountingHandler {
                name: "write_file".to_string(),
                calls: handler_calls.clone(),
            }),
        );

        let result = agent.run("write a file", &[]).await;

        // No handler should have been called.
        assert_eq!(
            handler_calls.load(Ordering::SeqCst),
            0,
            "Tool handler must not execute when stop_reason is MaxTokens"
        );

        // The run should terminate with a descriptive error.
        let text = match &result {
            AgentResponse::Text(t) => t.clone(),
            AgentResponse::Error(e) => e.clone(),
            AgentResponse::TextWithToolCalls { text, .. } | AgentResponse::Paused { text, .. } => {
                text.clone()
            }
        };
        assert!(
            text.contains("token 限制截断"),
            "Error message must mention truncation: {text}"
        );
    }

    #[tokio::test]
    async fn truncation_guard_records_truncated_steps_in_agent_steps() {
        let handler_calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(TruncationProvider::new(crate::llm::StopReason::MaxTokens)),
            default_config(),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "write_file",
                "Write a file",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
            ),
            Arc::new(CountingHandler {
                name: "write_file".to_string(),
                calls: handler_calls.clone(),
            }),
        );

        let result = agent.run("write a file", &[]).await;

        let steps = match &result {
            AgentResponse::TextWithToolCalls { steps, .. }
            | AgentResponse::Paused { steps, .. } => steps.clone(),
            AgentResponse::Error(_) => vec![],
            AgentResponse::Text(_) => vec![],
        };

        assert_eq!(
            steps.len(),
            2,
            "One truncation step + one agent_loop synthetic step"
        );
        let step = &steps[0];
        assert_eq!(step.tool_name, "write_file");
        assert!(!step.success, "Step success must be false");
        assert!(
            step.output.contains("截断"),
            "Step output must mention truncation: {}",
            step.output
        );
        assert!(
            !step.confirmation_required,
            "Truncation steps do not require confirmation"
        );
        // Second step is the agent_loop synthetic termination step.
        assert_eq!(steps[1].tool_name, "agent_loop");
        assert!(!steps[1].success);
    }

    #[tokio::test]
    async fn truncation_guard_preserves_end_turn_behavior() {
        // When stop_reason is ToolUse (not MaxTokens), the existing confirmation
        // flow must not change. This is a backward-compatibility anchor.
        let handler_calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(
            Box::new(TruncationProvider::new(crate::llm::StopReason::ToolUse)),
            default_config(),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "write_file",
                "Write a file",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
            ),
            Arc::new(CountingHandler {
                name: "write_file".to_string(),
                calls: handler_calls.clone(),
            }),
        );

        let result = agent.run("write a file", &[]).await;

        // Handler should NOT be called (write_file requires confirmation).
        assert_eq!(
            handler_calls.load(Ordering::SeqCst),
            0,
            "Side-effect tools must still require confirmation"
        );

        // Should be a TextWithToolCalls with confirmation pending.
        match &result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert_eq!(steps.len(), 1);
                assert!(steps[0].confirmation_required);
                assert_eq!(
                    steps[0].confirmation_status.as_deref(),
                    Some("pending"),
                    "ToolUse stop_reason must preserve confirmation-pending behavior"
                );
            }
            other => panic!("Expected TextWithToolCalls, got {:?}", other),
        }
    }

    // ── Issue #081: Soft finish hint injection ──────────────────────────────────

    /// Provider that returns EndTurn on first call — used to verify no hint is
    /// injected when the loop exits before the soft-finish threshold.
    #[derive(Clone)]
    struct EndTurnProvider {
        call_count: Arc<AtomicUsize>,
        messages_per_call: Arc<Mutex<Vec<usize>>>,
    }

    impl EndTurnProvider {
        fn new() -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
                messages_per_call: Arc::new(Mutex::new(Vec::new())),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for EndTurnProvider {
        fn name(&self) -> &str {
            "end-turn-mock"
        }
        async fn chat(
            &self,
            messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let _idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.messages_per_call.lock() {
                guard.push(messages.len());
            }
            Ok(LlmResponse::Text {
                text: "done".into(),
                stop_reason: crate::llm::StopReason::EndTurn,
            })
        }
    }

    /// Provider that returns ToolCalls up to `max_tool_calls` times, then returns
    /// Text (allowing the agent to reach the soft-finish threshold without hitting
    /// the no-progress guard). Used for Issue #081 tests.
    #[derive(Clone)]
    struct ToolCallCountingProvider {
        call_count: Arc<AtomicUsize>,
        messages_per_call: Arc<Mutex<Vec<usize>>>,
        /// Stop returning ToolCalls after this many calls to avoid the
        /// no-progress guard while still reaching the soft-finish threshold.
        max_tool_calls: usize,
    }

    impl ToolCallCountingProvider {
        fn new(max_tool_calls: usize) -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
                messages_per_call: Arc::new(Mutex::new(Vec::new())),
                max_tool_calls,
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for ToolCallCountingProvider {
        fn name(&self) -> &str {
            "tool-call-counting-mock"
        }
        async fn chat(
            &self,
            messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.messages_per_call.lock() {
                guard.push(messages.len());
            }
            if idx < self.max_tool_calls {
                Ok(LlmResponse::ToolCalls {
                    calls: vec![crate::llm::ToolCall {
                        id: format!("call-{}", idx),
                        name: "read_file".into(),
                        arguments: serde_json::json!({ "path": format!("file{}.txt", idx) }),
                    }],
                    text: Some(format!("Reading (call {})", idx)),
                    stop_reason: crate::llm::StopReason::ToolUse,
                })
            } else {
                Ok(LlmResponse::Text {
                    text: "done".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                })
            }
        }
    }

    #[tokio::test]
    async fn soft_finish_hint_not_injected_before_threshold() {
        // The loop exits after iteration 0 (EndTurn response) — well before
        // iteration 8 where SOFT_FINISH_REMAINING=2 would trigger.
        let provider = EndTurnProvider::new();
        let mut agent = AgentRunner::new(Box::new(provider.clone()), default_config());
        agent.tool_registry_mut().register(
            Tool::new(
                "read_file",
                "Read a file",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(CountingHandler {
                name: "read_file".into(),
                calls: Arc::new(AtomicUsize::new(0)),
            }),
        );

        let result = agent.run("read a file", &[]).await;
        match &result {
            AgentResponse::Text(t) => assert!(t.contains("done")),
            other => panic!("Expected Text, got {:?}", other),
        }
        assert_eq!(
            provider.call_count.load(Ordering::SeqCst),
            1,
            "EndTurn provider should produce exactly one LLM call"
        );
        let msgs = provider.messages_per_call.lock().unwrap();
        let first_msg_count = *msgs.get(0).unwrap_or(&0);
        // The initial context contains the system prompt and the user message.
        // No soft-finish hint should be injected at iteration 0.
        assert_eq!(
            first_msg_count, 2,
            "First call should have 2 messages (system + user); no hint at iteration 0"
        );
    }

    #[tokio::test]
    async fn long_run_completes_without_hard_limit() {
        // With infinite iterations, the runner should continue until EndTurn
        let provider = ToolCallCountingProvider::new(20);
        let mut agent = AgentRunner::new(Box::new(provider.clone()), default_config());
        agent.tool_registry_mut().register(
            Tool::new(
                "read_file",
                "Read a file",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(CountingHandler {
                name: "read_file".into(),
                calls: Arc::new(AtomicUsize::new(0)),
            }),
        );

        let result = agent.run("keep reading", &[]).await;
        match &result {
            AgentResponse::TextWithToolCalls { .. } | AgentResponse::Error(_) => {}
            other => panic!("Expected terminal response, got {:?}", other),
        }

        let msgs = provider.messages_per_call.lock().unwrap();
        assert!(
            msgs.len() >= 15,
            "Runner should make >=15 LLM calls (no hard limit)"
        );
    }

    // ── Issue #082: terminate_batch soft-termination ───────────────────────────

    struct TerminateBatchHandler {
        call_count: Arc<AtomicUsize>,
    }

    impl TerminateBatchHandler {
        fn new() -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    impl ToolHandler for TerminateBatchHandler {
        fn name(&self) -> &str {
            "terminate_batch_tool"
        }
        fn execute(&self, _args: &serde_json::Value, _work_dir: &std::path::Path) -> ToolResult {
            let count = self.call_count.fetch_add(1, Ordering::SeqCst);
            if count == 0 {
                ToolResult::terminate_batch(self.name(), "intentional batch termination")
            } else {
                ToolResult::success(self.name(), "should not reach")
            }
        }
    }

    struct TerminateBatchLLMProvider {
        call_count: Arc<AtomicUsize>,
    }

    impl TerminateBatchLLMProvider {
        fn new() -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for TerminateBatchLLMProvider {
        fn name(&self) -> &str {
            "terminate-batch-llm"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if idx > 0 {
                return Ok(LlmResponse::Text {
                    text: "done".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            Ok(LlmResponse::ToolCalls {
                calls: vec![
                    crate::llm::ToolCall {
                        id: "call-1".into(),
                        name: "terminate_batch_tool".into(),
                        arguments: serde_json::json!({}),
                    },
                    crate::llm::ToolCall {
                        id: "call-2".into(),
                        name: "read_file".into(),
                        arguments: serde_json::json!({"path": "x.txt"}),
                    },
                    crate::llm::ToolCall {
                        id: "call-3".into(),
                        name: "write_file".into(),
                        arguments: serde_json::json!({"path": "y.txt", "content": "hi"}),
                    },
                ],
                text: Some("Calling three tools.".into()),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    #[tokio::test]
    async fn terminate_batch_skips_remaining_tools() {
        let handler_calls = Arc::new(AtomicUsize::new(0));
        let mut agent =
            AgentRunner::new(Box::new(TerminateBatchLLMProvider::new()), default_config());
        agent.tool_registry_mut().register(
            Tool::new(
                "terminate_batch_tool",
                "Test",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(TerminateBatchHandler::new()),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "read_file",
                "Read a file",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(CountingHandler {
                name: "read_file".into(),
                calls: handler_calls.clone(),
            }),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "write_file",
                "Write a file",
                serde_json::json!({
                    "type": "object",
                    "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                    "required": ["path", "content"]
                }),
            ),
            Arc::new(CountingHandler {
                name: "write_file".into(),
                calls: Arc::new(AtomicUsize::new(0)),
            }),
        );

        let result = agent.run("run three tools", &[]).await;

        match &result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                // find terminate_batch_tool step
                let tb_step = steps
                    .iter()
                    .find(|s| s.tool_name == "terminate_batch_tool")
                    .expect("terminate_batch_tool should be in steps");
                assert!(!tb_step.success, "terminate_batch_tool should fail");
                assert!(
                    tb_step.output.contains("batch"),
                    "terminate_batch_tool output should mention batch termination"
                );
                // read_file should be skipped
                let skipped: Vec<_> = steps.iter().filter(|s| s.output.contains("跳过")).collect();
                assert!(
                    skipped.iter().any(|s| s.tool_name == "read_file"),
                    "read_file should be skipped"
                );
            }
            other => panic!("Expected TextWithToolCalls, got {:?}", other),
        }
    }

    #[tokio::test]
    async fn terminate_batch_preserves_default_behavior() {
        // Provider returns 1 tool call then EndTurn — no batch termination.
        let provider = ToolCallCountingProvider::new(1);
        let handler_calls = Arc::new(AtomicUsize::new(0));
        let mut agent = AgentRunner::new(Box::new(provider.clone()), default_config());
        agent.tool_registry_mut().register(
            Tool::new(
                "read_file",
                "Read a file",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(CountingHandler {
                name: "read_file".into(),
                calls: handler_calls.clone(),
            }),
        );

        let result = agent.run("read", &[]).await;
        assert_eq!(
            handler_calls.load(Ordering::SeqCst),
            1,
            "read_file should have been called once"
        );
        match &result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert!(
                    !steps.iter().any(|s| s.output.contains("跳过")),
                    "No tool should be skipped when terminate_batch is not set"
                );
            }
            other => panic!("Expected TextWithToolCalls, got {:?}", other),
        }
    }

    // ── Issue #096: skip-recording deduplication ─────────────────────────────────

    /// Provider returning one parallel `terminate_batch_tool` plus one
    /// sequential follow-up. Exercises the path where the parallel branch
    /// pre-skip and the sequential branch must not double-record the step.
    #[derive(Clone)]
    struct ParallelTerminateProvider {
        call_count: Arc<AtomicUsize>,
    }

    impl ParallelTerminateProvider {
        fn new() -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for ParallelTerminateProvider {
        fn name(&self) -> &str {
            "parallel-terminate-mock"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            if idx > 0 {
                return Ok(LlmResponse::Text {
                    text: "done".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            // First call: parallel + sequential mix. Use sequential-mode
            // execution for both so the test exercises the documented
            // mixed-batch code path in #082 + #096.
            Ok(LlmResponse::ToolCalls {
                calls: vec![
                    crate::llm::ToolCall {
                        id: "call-tb".into(),
                        name: "terminate_batch_tool".into(),
                        arguments: serde_json::json!({}),
                    },
                    crate::llm::ToolCall {
                        id: "call-r".into(),
                        name: "read_file".into(),
                        arguments: serde_json::json!({"path": "x.txt"}),
                    },
                ],
                text: Some("two tools".into()),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    #[tokio::test]
    async fn skip_recording_does_not_duplicate_when_terminate_signals_late() {
        // Regression: #082 + #096 combined. The first tool in the batch
        // signals terminate_batch on a sequential call. The remaining
        // call must produce exactly one skipped step — not two.
        let read_calls = Arc::new(AtomicUsize::new(0));
        let mut agent =
            AgentRunner::new(Box::new(ParallelTerminateProvider::new()), default_config());
        agent.tool_registry_mut().register(
            Tool::new(
                "terminate_batch_tool",
                "Test",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(TerminateBatchHandler::new()),
        );
        agent.tool_registry_mut().register(
            Tool::new(
                "read_file",
                "Read a file",
                serde_json::json!({"type": "object"}),
            ),
            Arc::new(CountingHandler {
                name: "read_file".into(),
                calls: read_calls.clone(),
            }),
        );

        let result = agent.run("two tools", &[]).await;

        match &result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                let skipped_reads = steps
                    .iter()
                    .filter(|s| s.tool_name == "read_file" && s.output.contains("跳过"))
                    .count();
                assert_eq!(
                    skipped_reads, 1,
                    "read_file must produce exactly one skipped step, found {}",
                    skipped_reads
                );
                // The skipped handler must never have executed the read.
                assert_eq!(
                    read_calls.load(Ordering::SeqCst),
                    0,
                    "read_file handler must not run after terminate_batch"
                );
            }
            other => panic!("Expected TextWithToolCalls, got {:?}", other),
        }
    }

    // ── Issue #096: Phase 10 guard integration tests ────────────────────────────

    /// Provider that always requests `write_file` and never produces a
    /// natural EndTurn. Used to verify side-effect guards.
    #[derive(Clone)]
    struct SideEffectStormProvider {
        call_count: Arc<AtomicUsize>,
    }

    impl SideEffectStormProvider {
        fn new() -> Self {
            Self {
                call_count: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    #[async_trait::async_trait]
    impl LlmProvider for SideEffectStormProvider {
        fn name(&self) -> &str {
            "side-effect-storm"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let idx = self.call_count.fetch_add(1, Ordering::SeqCst);
            Ok(LlmResponse::ToolCalls {
                calls: vec![crate::llm::ToolCall {
                    id: format!("call-write-{}", idx),
                    name: "write_file".into(),
                    arguments: serde_json::json!({
                        "path": format!("note-{}.txt", idx),
                        "content": "hello"
                    }),
                }],
                text: Some(format!("step {}", idx)),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    /// Records every tool call without requiring confirmation.
    struct NoConfirmWriteHandler {
        calls: Arc<AtomicUsize>,
    }

    impl ToolHandler for NoConfirmWriteHandler {
        fn name(&self) -> &str {
            "write_file"
        }
        fn execute(
            &self,
            _arguments: &serde_json::Value,
            _work_dir: &std::path::Path,
        ) -> ToolResult {
            self.calls.fetch_add(1, Ordering::SeqCst);
            ToolResult::success("write_file", "ok")
        }
    }

    /// Mock guard that always terminates. Used to verify runner wires
    /// guards in without depending on real timing or side-effect counting.
    struct AlwaysTerminateGuard;
    impl crate::agent::guards::LoopGuard for AlwaysTerminateGuard {
        fn name(&self) -> &'static str {
            "always_terminate"
        }
        fn evaluate(
            &self,
            _ctx: &crate::agent::guards::GuardContext,
        ) -> crate::agent::guards::GuardVerdict {
            crate::agent::guards::GuardVerdict::Terminate {
                reason: "always".into(),
                branch: crate::agent::lifecycle::TerminalBranchKind::WallClockTimeout,
            }
        }
    }

    /// Mock guard that always pauses for user input. Used to verify
    /// soft pause does not emit AgentEnd.
    struct AlwaysPauseGuard;
    impl crate::agent::guards::LoopGuard for AlwaysPauseGuard {
        fn name(&self) -> &'static str {
            "always_pause"
        }
        fn evaluate(
            &self,
            _ctx: &crate::agent::guards::GuardContext,
        ) -> crate::agent::guards::GuardVerdict {
            crate::agent::guards::GuardVerdict::PauseForUser {
                reason: "always".into(),
            }
        }
    }

    #[tokio::test]
    async fn runner_emits_agent_end_when_hard_guard_terminates() {
        // A hard-terminating guard must drive the runner to a clean close:
        // AgentEnd is emitted and the response carries a synthetic agent_loop
        // step the UI can render as "stopped by safety guard".
        let agent = AgentRunner::new(Box::new(EndTurnProvider::new()), default_config())
            .add_guard(std::sync::Arc::new(AlwaysTerminateGuard));

        let result = agent.run("hello", &[]).await;

        match result {
            AgentResponse::TextWithToolCalls { steps, .. } => {
                assert!(
                    steps.iter().any(|s| s.tool_name == "agent_loop"),
                    "Hard guard termination must record an agent_loop synthetic step"
                );
            }
            other => panic!(
                "Expected TextWithToolCalls after guard termination, got {:?}",
                other
            ),
        }
    }

    #[tokio::test]
    async fn soft_pause_before_model_keeps_receipts_empty() {
        let agent = AgentRunner::new(Box::new(EndTurnProvider::new()), default_config())
            .add_guard(std::sync::Arc::new(AlwaysPauseGuard));

        let outcome = agent
            .run_slice_with_owned_history("hello", Vec::new(), None, None)
            .await
            .outcome;
        let AgentSliceOutcome::NeedsAttention(AgentResponse::Paused { steps, .. }) = outcome else {
            panic!("expected a resumable pause, got {outcome:?}");
        };
        assert!(steps.is_empty());
    }

    #[tokio::test]
    async fn side_effect_guard_pauses_after_threshold_in_workspace_auto_mode() {
        // Workspace auto admits this write without confirmation. The
        // SideEffectAutoPauseGuard (threshold=3) must soft-pause after the
        // 3rd side-effect call, so the 4th iteration is never requested.
        let write_calls = Arc::new(AtomicUsize::new(0));
        let mut agent =
            AgentRunner::new(Box::new(SideEffectStormProvider::new()), default_config());
        agent = agent.with_execution_permission("workspace_auto".into());
        agent.tool_registry_mut().register(
            Tool::new(
                "write_file",
                "Write a file",
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"}
                    },
                    "required": ["path", "content"]
                }),
            ),
            Arc::new(NoConfirmWriteHandler {
                calls: write_calls.clone(),
            }),
        );
        agent = agent.add_guard(std::sync::Arc::new(
            crate::agent::guards::SideEffectAutoPauseGuard::new(3),
        ));

        let result = agent.run("write a lot", &[]).await;

        // Three successful writes were executed before the guard paused.
        assert_eq!(
            write_calls.load(Ordering::SeqCst),
            3,
            "SideEffectAutoPause must pause at exactly the threshold"
        );
        // The provider is called once per iteration; we expect 4 (3 tool
        // rounds + 1 where the guard fires before the LLM call).
        match result {
            AgentResponse::Paused { steps, .. } => {
                let writes = steps
                    .iter()
                    .filter(|s| s.tool_name == "write_file" && s.success)
                    .count();
                assert_eq!(writes, 3, "Three successful write steps expected");
            }
            other => panic!(
                "Expected a resumable pause after the side effects, got {:?}",
                other
            ),
        }
    }

    // ── Issue #098: default guard registration ────────────────────────────────
    // Phase 10 delivered the LoopGuard *mechanism* (trait, three impls,
    // runner integration) but never wired it into the production path.
    // `AgentRunner::new()` produced an empty guard list, so the only
    // safety wall users hit was a hard `MAX_TOOL_CALLS_PER_TURN` cap.
    // The hard cap has been removed in favour of Pi-style soft-only
    // termination: `WallClockGuard` (wall-clock budget) +
    // `NetProgressGuard` (no-progress iterations) +
    // `SideEffectAutoPauseGuard` (irreversible actions) — all three must
    // be registered by default and they must trip before any silent
    // truncation.

    #[test]
    fn default_runner_includes_three_guards() {
        let provider = MockProvider::new(vec![Ok("done".into())]);
        let agent = AgentRunner::new(Box::new(provider), AgentConfig::default());
        assert_eq!(
            agent.guards().len(),
            3,
            "AgentRunner::new() must register WallClock + NetProgress + SideEffectAutoPause by default"
        );
        let names: Vec<&'static str> = agent.guards().iter().map(|g| g.name()).collect();
        assert!(
            names.contains(&"wall_clock"),
            "Default guards must include wall_clock"
        );
        assert!(
            names.contains(&"net_progress"),
            "Default guards must include net_progress"
        );
        assert!(
            names.contains(&"side_effect_auto_pause"),
            "Default guards must include side_effect_auto_pause"
        );
    }

    #[test]
    fn with_default_guards_off_empties_the_guard_list() {
        let provider = MockProvider::new(vec![Ok("done".into())]);
        let agent =
            AgentRunner::new(Box::new(provider), AgentConfig::default()).with_default_guards_off();
        assert!(
            agent.guards().is_empty(),
            "with_default_guards_off() must clear the default guard list"
        );
    }

    /// Provider that keeps requesting `write_file` (a side-effect tool)
    /// forever, varying the path so each batch is *not* a duplicate of the
    /// previous one. With the default `SideEffectAutoPauseGuard`
    /// (threshold = 8), the runner must soft-pause for user input well
    /// before the wall-clock guard terminates the run.
    #[derive(Clone)]
    struct ForeverWriteProvider {
        calls: Arc<AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl LlmProvider for ForeverWriteProvider {
        fn name(&self) -> &str {
            "forever-write"
        }
        async fn chat(
            &self,
            _messages: &[Message],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(LlmResponse::ToolCalls {
                calls: vec![crate::llm::ToolCall {
                    id: format!("call-{}", n),
                    name: "write_file".into(),
                    // Vary the path so each batch is unique — the
                    // runner's "repeated batch" detector must not fire
                    // ahead of the soft guard.
                    arguments: serde_json::json!({
                        "path": format!("note-{}", n),
                        "content": "hi"
                    }),
                }],
                text: Some("again".into()),
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    #[tokio::test]
    async fn default_side_effect_guard_reports_soft_pause() {
        // Outside full access, SideEffectAutoPauseGuard (threshold = 8) must
        // pause the run after ~8 side-effects. There is no longer a
        // hard `MAX_TOOL_CALLS_PER_TURN` cap — termination is governed
        // by soft guards, with the wall-clock guard as the absolute
        // backstop. This is the production-path proof that #096's
        // mechanism actually fires.
        let provider = ForeverWriteProvider {
            calls: Arc::new(AtomicUsize::new(0)),
        };

        let mut agent = AgentRunner::new(Box::new(provider), AgentConfig::default())
            .with_execution_permission("workspace_auto".into());
        agent.tool_registry_mut().register(
            Tool::new("write_file", "Write", serde_json::json!({"type": "object"})),
            Arc::new(NoConfirmWriteHandler {
                calls: Arc::new(AtomicUsize::new(0)),
            }),
        );
        // Note: no `.with_default_guards_off()` — we explicitly want the defaults.

        let result = agent
            .run_slice_with_owned_history("write forever", Vec::new(), None, None)
            .await;
        let outcome = result.outcome;
        let AgentSliceOutcome::NeedsAttention(AgentResponse::Paused { text, steps }) = outcome
        else {
            panic!("expected a resumable pause, got {outcome:?}");
        };
        assert!(text.starts_with("已暂停，等待用户介入（side effect limit reached"));
        assert_eq!(steps.len(), DEFAULT_SIDE_EFFECT_THRESHOLD);
        assert!(steps
            .iter()
            .all(|step| step.tool_name == "write_file" && step.success));
    }
}
