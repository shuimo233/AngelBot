//! Retry only inference in the current foreground run. A bounded offline
//! allowance is separate from the normal model and tool execution budget.
//! No user message, tool, confirmation or durable turn is resubmitted here.
use super::*;
use crate::llm::LlmFailureKind;

const INITIAL_RETRIES: u32 = 16;
const OFFLINE_INTERVAL: Duration = Duration::from_secs(120);
const OFFLINE_LIMIT: Duration = Duration::from_secs(6 * 60 * 60);

pub(super) struct ModelRound<'a> {
    pub session: &'a str,
    pub turn: &'a str,
    pub message: &'a str,
    pub iteration: u32,
    pub started: tokio::time::Instant,
    pub request: &'a [LlmMessage],
    pub tools: Option<&'a [ToolSchema]>,
}

#[derive(Default)]
pub(super) struct Recovery {
    attempts: u32,
    interrupted: u32,
    offline: Duration,
    // Only completed operations from before a failed model call belong here.
    checkpoint: usize,
}

impl Recovery {
    pub(super) fn active_elapsed(&self, started: tokio::time::Instant) -> Duration {
        started.elapsed().saturating_sub(self.offline)
    }

    fn delay(&mut self, kind: LlmFailureKind) -> Option<Duration> {
        // A failed connect generally did not start inference. An interrupted
        // stream or timeout may already have used tokens, so bound it tighter.
        match kind {
            LlmFailureKind::TransportUnavailable => (),
            LlmFailureKind::ResponseInterrupted | LlmFailureKind::TimedOut
                if self.attempts < INITIAL_RETRIES && self.interrupted < 2 =>
            {
                self.interrupted += 1
            }
            _ => return None,
        }
        let wait = if self.attempts < INITIAL_RETRIES {
            Duration::from_secs((1u64 << self.attempts.min(5)).min(30))
        } else {
            OFFLINE_INTERVAL
        };
        self.attempts += 1;
        Some(wait)
    }

    pub(super) fn completed_before_disconnect(
        &self,
        runner: &AgentRunner,
        steps: &[AgentStep],
        name: &str,
        args: &serde_json::Value,
    ) -> bool {
        if !crate::agent::is_side_effect_tool(name) && !requires_immediate_confirmation(name) {
            return false;
        }
        let matches = |previous: &str, saved: &serde_json::Value| {
            if previous != name {
                return false;
            }
            if saved == args {
                return true;
            }
            if name == "run_project_command" {
                // Timeout controls waiting, not what command ran.
                let no_args = serde_json::json!([]);
                return saved["command"] == args["command"]
                    && saved.get("args").unwrap_or(&no_args)
                        == args.get("args").unwrap_or(&no_args);
            }
            if !matches!(name, "write_file" | "edit_file" | "create_directory") {
                return false;
            }
            let (Some(a), Some(b)) = (saved["path"].as_str(), args["path"].as_str()) else {
                return false;
            };
            if !crate::agent::handlers::same_delivery_path(&runner.work_dir, a, b) {
                return false;
            }
            if name == "edit_file" {
                // Same line-ending equivalence as replace_unique_excerpt.
                return ["old_string", "new_string"].iter().all(|key| {
                    matches!((saved[*key].as_str(), args[*key].as_str()), (Some(x), Some(y))
                        if x.replace("\r\n", "\n") == y.replace("\r\n", "\n"))
                });
            }
            let mut normalized = args.clone();
            normalized["path"] = saved["path"].clone();
            saved == &normalized
        };
        // Parent receipts already predate this continuation, even if its
        // own first inference succeeds without another disconnect.
        steps[..self.checkpoint]
            .iter()
            .any(|step| step.success && matches(&step.tool_name, &step.arguments))
            || runner
                .recovery_effects
                .iter()
                .flatten()
                .any(|(n, a)| matches(n, a))
    }
}

impl AgentRunner {
    /// Only interactive turns can opt in. The caller supplies receipts from
    /// the same explicit continuation chain, never arbitrary older history.
    pub(crate) fn with_connection_recovery(
        mut self,
        effects: Vec<(String, serde_json::Value)>,
    ) -> Self {
        self.recovery_effects = Some(effects);
        self
    }

    pub(super) async fn request_model_round(
        &self,
        round: ModelRound<'_>,
        steps: &[AgentStep],
        recovery: &mut Recovery,
    ) -> Result<LlmResponse, KernelModelTurnError> {
        let ModelRound {
            session: session_id,
            turn: turn_id,
            message: message_id,
            iteration,
            started,
            request,
            tools,
        } = round;
        loop {
            let remaining =
                DEFAULT_WALL_CLOCK_BUDGET.saturating_sub(recovery.active_elapsed(started));
            if remaining.is_zero() {
                return Err(KernelModelTurnError::TimedOut { timeout: remaining });
            }
            self.emit(AgentEvent::MessageStart {
                turn_id: turn_id.to_owned(),
                message_id: message_id.to_owned(),
            });

            // Text and tool blocks share one runner-wide sequence. The delta
            // receiver is asynchronous, so per-turn counters let narration
            // jump behind a tool in the rendered timeline.
            // Use an explicit `String` sender type so the channel type can be inferred.
            let (delta_sender, mut delta_receiver): (
                tokio::sync::mpsc::UnboundedSender<String>,
                _,
            ) = tokio::sync::mpsc::unbounded_channel();
            let live_emitter = self.emitter.clone();
            let live_session_id = session_id.to_owned();
            let live_turn_id = turn_id.to_owned();
            let live_message_id = message_id.to_owned();
            let live_block_index = self.content_block_index.clone();
            let live_iteration_id: u32 = iteration;
            let delta_task = tokio::spawn(async move {
                while let Some(delta) = delta_receiver.recv().await {
                    if let Some(emitter) = &live_emitter {
                        // Emit the legacy MessageDelta for backward compatibility
                        emitter.emit(
                            &live_session_id,
                            AgentEvent::MessageDelta {
                                turn_id: live_turn_id.to_owned(),
                                message_id: live_message_id.to_owned(),
                                delta: delta.clone(),
                            },
                        );
                        // Emit the new unified ContentBlock::Text with a sequential index
                        let index = live_block_index.fetch_add(1, Ordering::SeqCst) + 1;
                        emitter.emit(
                            &live_session_id,
                            AgentEvent::ContentBlock {
                                turn_id: live_turn_id.to_owned(),
                                message_id: live_message_id.to_owned(),
                                index,
                                iteration_id: live_iteration_id,
                                block: ContentBlockData::Text { content: delta },
                            },
                        );
                    }
                }
            });

            let connecting = tokio::time::Instant::now();
            let result = ExecutionKernel::new(self.cancellation.clone(), remaining)
                .run_model_turn(
                    self.provider.as_ref(),
                    request,
                    tools,
                    self.thinking_settings.as_ref(),
                    Some(delta_sender),
                )
                .await;
            let request_time = connecting.elapsed();
            // A provider may drop a streaming response near cancellation.
            // The last partial delta must precede the reset, never follow it.
            let _ = delta_task.await;
            if self.cancellation.is_cancelled() {
                return Err(KernelModelTurnError::Cancelled);
            }
            let Err(KernelModelTurnError::Provider(failure)) = &result else {
                return result;
            };
            if self.recovery_effects.is_none()
                || steps.iter().any(|s| {
                    ToolResult::is_result_unknown(s.success, &s.output)
                        || s.confirmation_status.as_deref() == Some("pending")
                })
            {
                return result;
            }
            let Some(delay) = recovery.delay(failure.kind) else {
                return result;
            };
            // Charge only classified connection failures and their actual waits
            // to the offline allowance. Never refund inference or tool time.
            let offline = matches!(failure.kind, LlmFailureKind::TransportUnavailable);
            if offline {
                recovery.offline += request_time;
                if delay >= OFFLINE_LIMIT.saturating_sub(recovery.offline) {
                    return result;
                }
            } else if delay
                >= DEFAULT_WALL_CLOCK_BUDGET.saturating_sub(recovery.active_elapsed(started))
            {
                return result;
            }
            recovery.checkpoint = steps.len();
            self.emit(AgentEvent::ModelRetry {
                turn_id: turn_id.to_owned(),
                message_id: message_id.to_owned(),
                iteration_id: iteration,
                attempt: recovery.attempts,
                retry_after_ms: delay.as_millis() as u32,
            });
            let waiting = tokio::time::Instant::now();
            tokio::select! {
                biased;
                _ = self.cancellation.cancelled() => return Err(KernelModelTurnError::Cancelled),
                _ = tokio::time::sleep(delay) => {}
            }
            if offline {
                recovery.offline += waiting.elapsed();
                // The machine may have slept far beyond the scheduled delay.
                if recovery.offline >= OFFLINE_LIMIT {
                    return result;
                }
            }
            if self.wait_for_control(session_id).await.is_err() {
                return Err(KernelModelTurnError::Cancelled);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::event::DevEventStore;
    use crate::llm::{LlmFailure, StopReason};
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;

    struct Fault {
        calls: Arc<AtomicUsize>,
        kind: LlmFailureKind,
        file: Option<std::path::PathBuf>,
        extra_connect_failures: usize,
    }

    #[async_trait::async_trait]
    impl LlmProvider for Fault {
        fn name(&self) -> &str {
            "connection-recovery-test"
        }
        async fn chat(
            &self,
            _: &[LlmMessage],
            _: Option<&[ToolSchema]>,
            _: Option<&ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            panic!("must use the classified streaming boundary")
        }
        async fn chat_stream_classified(
            &self,
            messages: &[LlmMessage],
            _: Option<&[ToolSchema]>,
            _: Option<&ThinkingSettings>,
            sender: Option<tokio::sync::mpsc::UnboundedSender<String>>,
        ) -> Result<LlmResponse, LlmFailure> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            let failure = || {
                Err(LlmFailure {
                    kind: self.kind,
                    diagnostic: "private-test-diagnostic".into(),
                })
            };
            let Some(file) = &self.file else {
                return failure();
            };
            let call = |id: &str, name: &str, arguments| LlmToolCall {
                id: id.into(),
                name: name.into(),
                arguments,
            };
            let batch = |calls| {
                Ok(LlmResponse::ToolCalls {
                    calls,
                    text: None,
                    stop_reason: StopReason::ToolUse,
                })
            };
            assert!(!messages.iter().any(|m| m.content.contains("半截废稿")));
            let n = if n < 3 {
                n
            } else if n < 3 + self.extra_connect_failures {
                // A failing transport can spend time establishing a connection.
                tokio::time::sleep(Duration::from_secs(24)).await;
                return failure();
            } else {
                n - self.extra_connect_failures
            };
            match n {
                0 => batch(vec![call(
                    "first",
                    "write_file",
                    json!({"path":"note.txt","content":"x"}),
                )]),
                1 => batch(vec![call("read", "read_file", json!({"path":"note.txt"}))]),
                2 => {
                    assert_eq!(std::fs::read_to_string(file).unwrap(), "x");
                    std::fs::write(file, "external edit").unwrap();
                    if self.kind == LlmFailureKind::ResponseInterrupted {
                        sender.unwrap().send("半截废稿".into()).unwrap();
                    }
                    failure()
                }
                3 => {
                    assert!(messages
                        .iter()
                        .any(|m| m.tool_call_id.as_deref() == Some("read")));
                    batch(vec![
                        call(
                            "duplicate",
                            "write_file",
                            json!({"path":"./note.txt","content":"x"}),
                        ),
                        call("new-read", "read_file", json!({"path":"note.txt"})),
                    ])
                }
                4 => {
                    assert!(messages
                        .iter()
                        .any(|m| m.tool_call_id.as_deref() == Some("duplicate")
                            && m.content.contains("未重复执行")));
                    assert!(messages
                        .iter()
                        .any(|m| m.tool_call_id.as_deref() == Some("new-read")
                            && m.content.contains("external edit")));
                    Ok(LlmResponse::Text {
                        text: "原件已核对。".into(),
                        stop_reason: StopReason::EndTurn,
                    })
                }
                _ => panic!("unexpected extra inference"),
            }
        }
    }

    fn runner(
        kind: LlmFailureKind,
        file: Option<std::path::PathBuf>,
    ) -> (AgentRunner, Arc<AtomicUsize>, Arc<DevEventStore>) {
        runner_with_outage(kind, file, 0)
    }

    fn runner_with_outage(
        kind: LlmFailureKind,
        file: Option<std::path::PathBuf>,
        extra_connect_failures: usize,
    ) -> (AgentRunner, Arc<AtomicUsize>, Arc<DevEventStore>) {
        let calls = Arc::new(AtomicUsize::new(0));
        let events = Arc::new(DevEventStore::default());
        let config = AgentConfig {
            work_dir: file.as_ref().map(|p| p.parent().unwrap().to_owned()),
            ..Default::default()
        };
        let runner = AgentRunner::new(
            Box::new(Fault {
                calls: calls.clone(),
                kind,
                file,
                extra_connect_failures,
            }),
            config,
        )
        .with_session_id("s".into())
        .with_emitter(events.clone())
        .with_execution_permission("full_access".into())
        .with_connection_recovery(vec![]);
        (runner, calls, events)
    }

    #[test]
    fn continuation_recognizes_parent_effects_before_its_first_retry() {
        let (runner, _, _) = runner(LlmFailureKind::ResponseInterrupted, None);
        let runner = runner.with_connection_recovery(vec![
            (
                "edit_file".into(),
                json!({"path":"a.md","old_string":"A","new_string":"A\nB"}),
            ),
            ("run_project_command".into(), json!({"command":"cargo"})),
        ]);
        let recovery = Recovery::default();
        let seen = |name, args| recovery.completed_before_disconnect(&runner, &[], name, &args);
        assert!(seen(
            "edit_file",
            json!({"path":"./a.md","old_string":"A","new_string":"A\r\nB"})
        ));
        assert!(!seen(
            "edit_file",
            json!({"path":"a.md","old_string":"A","new_string":"A\nC"})
        ));
        assert!(seen(
            "run_project_command",
            json!({"command":"cargo","args":[],"timeout_seconds":90})
        ));
        assert!(!seen(
            "run_project_command",
            json!({"command":"cargo","args":["test"]})
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn interrupted_stream_reuses_receipts_even_across_mixed_batches() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        let (runner, calls, events) =
            runner(LlmFailureKind::ResponseInterrupted, Some(file.clone()));
        let result = runner.run("保存笔记并核对", &[]).await;
        let AgentResponse::TextWithToolCalls { text, steps } = result else {
            panic!("{result:?}")
        };
        assert_eq!(text, "原件已核对。");
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        assert_eq!(std::fs::read_to_string(file).unwrap(), "external edit");
        assert_eq!(
            steps.iter().filter(|s| s.tool_name == "write_file").count(),
            1
        );
        let log = events.events_for("s");
        assert_eq!(
            log.iter()
                .filter(|e| matches!(
                    e,
                    AgentEvent::ModelRetry {
                        iteration_id: 2,
                        ..
                    }
                ))
                .count(),
            1
        );
        assert_eq!(
            log.iter()
                .filter(|e| matches!(e, AgentEvent::AgentEnd { .. }))
                .count(),
            1
        );
        assert!(!log.iter().any(|e| matches!(e, AgentEvent::Error { .. })));
    }

    #[tokio::test(start_paused = true)]
    async fn only_classified_transient_failures_back_off_within_turn_budget() {
        use LlmFailureKind::*;
        for (kind, count) in [
            (Authentication, 1),
            (RateLimited, 1),
            (QuotaExceeded, 1),
            (PermissionDenied, 1),
            (Unclassified, 1),
            (ServiceUnavailable, 1),
            (ResponseInterrupted, 3),
            (TimedOut, 3),
        ] {
            let (runner, calls, events) = runner(kind, None);
            let start = tokio::time::Instant::now();
            runner.run("hello", &[]).await;
            assert_eq!(calls.load(Ordering::SeqCst), count, "{kind:?}");
            assert!(start.elapsed() < DEFAULT_WALL_CLOCK_BUDGET);
            let log = events.events_for("s");
            assert_eq!(
                log.iter()
                    .filter(|e| matches!(e, AgentEvent::ModelRetry { .. }))
                    .count(),
                count - 1
            );
            assert_eq!(
                log.iter()
                    .filter(|e| matches!(e, AgentEvent::Error { .. }))
                    .count(),
                1
            );
            assert!(!serde_json::to_string(&log)
                .unwrap()
                .contains("private-test-diagnostic"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn long_outage_preserves_tool_budget_and_does_not_replay_a_write() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("note.txt");
        let (runner, calls, events) =
            runner_with_outage(LlmFailureKind::TransportUnavailable, Some(file.clone()), 26);
        let start = tokio::time::Instant::now();
        let result = runner.run("保存笔记并核对", &[]).await;
        assert!(start.elapsed() >= Duration::from_secs(30 * 60));
        let AgentResponse::TextWithToolCalls { text, steps } = result else {
            panic!("{result:?}")
        };
        assert_eq!(text, "原件已核对。");
        assert_eq!(calls.load(Ordering::SeqCst), 31);
        assert_eq!(std::fs::read_to_string(file).unwrap(), "external edit");
        assert_eq!(
            steps.iter().filter(|s| s.tool_name == "write_file").count(),
            1
        );
        assert!(!events
            .events_for("s")
            .iter()
            .any(|e| matches!(e, AgentEvent::Error { .. })));
    }

    #[tokio::test(start_paused = true)]
    async fn transport_keeps_initial_delays_then_retries_sparsely_for_at_most_six_hours() {
        let (runner, calls, events) = runner(LlmFailureKind::TransportUnavailable, None);
        let start = tokio::time::Instant::now();
        runner.run("hello", &[]).await;
        let log = events.events_for("s");
        let retries: Vec<_> = log
            .iter()
            .filter_map(|e| match e {
                AgentEvent::ModelRetry {
                    attempt,
                    retry_after_ms,
                    ..
                } => Some((*attempt, *retry_after_ms)),
                _ => None,
            })
            .collect();
        // 361 s for the original sixteen backoffs, then 176 two-minute waits.
        assert_eq!(calls.load(Ordering::SeqCst), 193);
        assert_eq!(retries.len(), 192);
        for (i, (attempt, ms)) in retries.into_iter().enumerate() {
            assert_eq!(attempt as usize, i + 1);
            let seconds = match i {
                0..=4 => 1 << i,
                5..=15 => 30,
                _ => 120,
            };
            assert_eq!(ms, seconds * 1000);
        }
        assert!(start.elapsed() >= Duration::from_secs(361 + 176 * 120));
        assert!(start.elapsed() <= Duration::from_secs(6 * 3600));
        assert_eq!(
            log.iter()
                .filter(|e| matches!(e, AgentEvent::Error { .. }))
                .count(),
            1
        );
        assert!(!serde_json::to_string(&log)
            .unwrap()
            .contains("private-test-diagnostic"));
    }

    #[tokio::test(start_paused = true)]
    async fn long_backoff_stops_immediately_and_never_retries_after_oversleep() {
        for stop in [true, false] {
            let (runner, calls, _) = runner(LlmFailureKind::TransportUnavailable, None);
            let token = runner.cancellation_token();
            let run = tokio::spawn(async move { runner.run("hello", &[]).await });
            tokio::time::sleep(Duration::from_secs(400)).await;
            assert_eq!(calls.load(Ordering::SeqCst), 17);
            let now = tokio::time::Instant::now();
            if stop {
                token.cancel();
            } else {
                tokio::time::advance(OFFLINE_LIMIT).await;
            }
            let result = run.await.unwrap();
            if stop {
                assert!(
                    matches!(result, AgentResponse::TextWithToolCalls{text,..} if text==STOPPED_RUN_NOTICE)
                );
                assert_eq!(now.elapsed(), Duration::ZERO);
            }
            assert_eq!(calls.load(Ordering::SeqCst), 17);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn unattended_runs_never_get_the_interactive_transport_allowance() {
        let (mut runner, calls, _) = runner(LlmFailureKind::TransportUnavailable, None);
        runner.recovery_effects = None;
        runner.run("hello", &[]).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn pause_and_stop_during_backoff_never_submit_again() {
        let (runner, calls, events) = runner(LlmFailureKind::TransportUnavailable, None);
        let control = Arc::new(Mutex::new(HashMap::new()));
        let runner = runner.with_control_states(control.clone());
        let token = runner.cancellation_token();
        let run = tokio::spawn(async move { runner.run("hello", &[]).await });
        for _ in 0..50 {
            if events
                .events_for("s")
                .iter()
                .any(|e| matches!(e, AgentEvent::ModelRetry { .. }))
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        control
            .lock()
            .unwrap()
            .insert("s".to_owned(), AgentControlState::Paused);
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        token.cancel();
        let result = run.await.unwrap();
        assert!(
            matches!(result,AgentResponse::TextWithToolCalls{text,..} if text==STOPPED_RUN_NOTICE)
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
