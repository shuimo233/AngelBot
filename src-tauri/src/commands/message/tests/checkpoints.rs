use super::*;

fn fetch_latest_summary(conn: &Connection, session: &str) -> Result<Option<String>, String> {
    crate::commands::foreground_history::ConversationWindow::load(conn, session, i64::MAX)
        .map(|window| window.summary)
}

struct CheckpointProvider {
    text: String,
    stop_reason: crate::llm::StopReason,
    calls: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl crate::llm::LlmProvider for CheckpointProvider {
    fn name(&self) -> &str {
        "owned-checkpoint"
    }
    async fn chat(
        &self,
        _: &[LlmMessage],
        _: Option<&[crate::llm::ToolSchema]>,
        _: Option<&crate::llm::ThinkingSettings>,
    ) -> Result<crate::llm::LlmResponse, String> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(crate::llm::LlmResponse::Text {
            text: self.text.clone(),
            stop_reason: self.stop_reason.clone(),
        })
    }
}

#[test]
fn checkpoint_facts_only_belong_to_the_summarized_message_prefix() {
    let conn = private_protocol_edit_fixture();
    for (run, message, updated) in [("old", "a1", 10), ("future", "a2", 20)] {
        conn.execute("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES(?1,'s',?2,'owned','completed','[]',1,?3)",params![run,message,updated]).unwrap();
        let facts = if run == "old" {
            serde_json::to_string(&TaskFacts::new("covered task")).unwrap()
        } else {
            "malformed future task facts".into()
        };
        conn.execute("INSERT INTO task_run_facts(task_run_id,session_id,message_id,facts_json,created_at,updated_at) VALUES(?1,'s',?2,?3,1,?4)",params![run,message,facts,updated]).unwrap();
    }
    let state = app_state_from_connection(conn);
    let context = task_facts_compression_context(&state, "s", &["u1".into(), "a1".into()])
        .unwrap()
        .unwrap();
    let facts: serde_json::Value = serde_json::from_str(&context).unwrap();
    assert_eq!(facts["scope"], "one_covered_task_run_only");
    assert_eq!(facts["task_run_id"], "old");
    assert_eq!(facts["message_id"], "a1");
    assert_eq!(facts["goal"], "covered task");
    assert_eq!(facts["verification_evidence"], serde_json::json!([]));
    assert!(facts["pending_confirmation_tool"].is_null());
    assert!(task_facts_compression_context(&state, "s", &["u1".into()])
        .unwrap()
        .is_none());
    assert!(task_facts_compression_context(&state, "s", &["a2".into()]).is_err());
}

#[test]
fn persisted_checkpoint_keeps_previous_summary_inside_untrusted_transcript() {
    let conn = private_protocol_edit_fixture();
    conn.execute(
            "INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id) VALUES('previous','s',?1,1,12,2,'auto_token_threshold','a1')",
            ["earlier-checkpoint: user requires drafts only; report still pending"],
        ).unwrap();
    let previous = fetch_latest_summary(&conn, "s").unwrap().unwrap();
    let transcript = "user: report has now been verified; next check is read-only";
    let facts = Some("completed_steps: report readback");
    let prompt = foreground_checkpoint_prompt(
        CheckpointPolicy::Generic,
        Some(&previous),
        transcript,
        facts,
    );
    let conversation = prompt.split_once("<conversation>\n").unwrap().1;
    assert!(
        conversation.contains(&previous),
        "a second checkpoint must carry the persisted earlier context"
    );
    assert!(conversation.contains(transcript));
    assert!(!conversation.contains("<verified-task-facts>"));
    assert!(prompt.contains("<verified-task-facts>\ncompleted_steps: report readback"));
    assert_eq!(
        foreground_checkpoint_prompt(CheckpointPolicy::Generic, None, transcript, facts),
        crate::agent::compaction::checkpoint_prompt(transcript, facts),
        "the first checkpoint keeps the existing prompt contract"
    );
}

#[test]
fn foreground_checkpoint_policy_requires_active_workspace_ownership() {
    let legacy = Connection::open_in_memory().unwrap();
    legacy
        .execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY)")
        .unwrap();
    assert_eq!(
        foreground_checkpoint_policy(&legacy, "personal-main").unwrap(),
        CheckpointPolicy::Generic
    );

    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions(id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE projects(id TEXT PRIMARY KEY, kind TEXT NOT NULL, active_session_id TEXT);
             INSERT INTO sessions VALUES
                ('personal-main', 'personal'), ('old-daily', 'personal'),
                ('project-main', 'owned-project'), ('not-owner', 'missing-owner'),
                ('unknown-kind', 'other'), ('unverified-daily', 'not-personal'),
                ('not-canonical', 'claimed-project');
             INSERT INTO projects VALUES
                ('personal','personal','personal-main'),
                ('owned-project','project','project-main'),
                ('other','unrecognized','unknown-kind'),
                ('not-personal','personal','unverified-daily'),
                ('wrong-owner','project','not-owner'),
                ('claimed-project','project','different-session');",
    )
    .unwrap();
    for (session, expected) in [
        ("personal-main", CheckpointPolicy::Daily),
        ("project-main", CheckpointPolicy::Project),
        ("old-daily", CheckpointPolicy::Generic),
        ("not-owner", CheckpointPolicy::Generic),
        ("unknown-kind", CheckpointPolicy::Generic),
        ("unverified-daily", CheckpointPolicy::Generic),
        ("not-canonical", CheckpointPolicy::Generic),
    ] {
        assert_eq!(
            foreground_checkpoint_policy(&conn, session).unwrap(),
            expected,
            "{session}"
        );
    }
}

#[tokio::test]
async fn rolling_checkpoint_without_commitments_keeps_previous_anchor_and_history() {
    let conn = private_protocol_edit_fixture();
    conn.execute_batch(
            "UPDATE messages SET metadata=NULL;
             INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id)
             VALUES('prior','s','Pending user confirmation; do not send.',1,2,0,'auto_token_threshold','a1');",
        ).unwrap();
    conn.execute(
        "UPDATE messages SET content=?1 WHERE id='u2'",
        ["new task ".repeat(3000)],
    )
    .unwrap();
    let state = app_state_from_connection(conn);
    let budget = ForegroundContextBudget {
        estimated_tool_count: 0,
        context_window_tokens: 4096,
        max_output_tokens: 1024,
    };
    let summarize = |text: &str| CheckpointProvider {
        text: text.into(),
        stop_reason: crate::llm::StopReason::EndTurn,
        calls: Default::default(),
    };
    // The persisted summary consumes the last available space, even though
    // the base config was loaded before the branch snapshot.
    let config = AgentConfig::default();
    let probe = summarize("must not be called");
    let exact = ForegroundContextBudget {
        context_window_tokens: budget.max_output_tokens
            + estimate_system_prompt_tokens(&config, budget.estimated_tool_count, Some("prior")),
        ..budget
    };
    let no_room =
        auto_compress_if_needed(&state, None, "s", i64::MAX, &config, exact, &probe, false)
            .await
            .unwrap_err();
    assert!(no_room.contains("leave no room"));
    assert_eq!(probe.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    let rejected = auto_compress_if_needed(
        &state,
        None,
        "s",
        i64::MAX,
        &AgentConfig::default(),
        budget,
        &summarize("## Goal\nLatest task only"),
        false,
    )
    .await;
    assert!(rejected.unwrap_err().contains("continuing commitments"));
    {
        let conn = state.db.lock().unwrap();
        assert_eq!(
            fetch_latest_summary(&conn, "s").unwrap().as_deref(),
            Some("Pending user confirmation; do not send.")
        );
        assert_eq!(hydrate_llm_history(&conn, "s", i64::MAX).unwrap().len(), 2);
    }
    let accepted = auto_compress_if_needed(&state, None, "s", i64::MAX, &AgentConfig::default(), budget,
            &summarize("## Continuing Commitments\n- Pending user confirmation; do not send.\n\n## Goal\nLatest task only"), false).await.unwrap();
    assert!(accepted.is_some());
    assert_eq!(
        fetch_latest_summary(&state.db.lock().unwrap(), "s").unwrap(),
        accepted
    );
}

#[tokio::test]
async fn private_protocol_auto_compression_keeps_opaque_ledger_without_summary_merge() {
    let conn = private_protocol_edit_fixture();
    let before: String = conn
        .query_row("SELECT metadata FROM messages WHERE id='a1'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let state = app_state_from_connection(conn);
    let provider = CheckpointProvider {
        text: "must not be used".into(),
        stop_reason: crate::llm::StopReason::EndTurn,
        calls: Default::default(),
    };
    assert!(auto_compress_if_needed(
        &state,
        None,
        "s",
        i64::MAX,
        &AgentConfig::default(),
        ForegroundContextBudget {
            estimated_tool_count: 0,
            context_window_tokens: 8192,
            max_output_tokens: 1024
        },
        &provider,
        false,
    )
    .await
    .unwrap()
    .is_none());
    assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    let conn = state.db.lock().unwrap();
    let after: String = conn
        .query_row("SELECT metadata FROM messages WHERE id='a1'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(before, after);
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM context_summaries", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0,
        "protocol-aware compaction is deferred; a text summary must not replace opaque state"
    );
}

#[tokio::test]
async fn completed_working_checkpoint_survives_reopen_without_rewriting_native_archive() {
    struct ViewProvider;
    #[async_trait::async_trait]
    impl crate::llm::LlmProvider for ViewProvider {
        fn name(&self) -> &str {
            "working-checkpoint-fixture"
        }
        async fn chat(
            &self,
            messages: &[LlmMessage],
            tools: Option<&[crate::llm::ToolSchema]>,
            _: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<crate::llm::LlmResponse, String> {
            assert!(tools.is_none());
            assert!(messages[0].content.contains("以中文回答"));
            assert!(!messages[0].content.contains("retained-marker"));
            assert!(!messages[0].content.contains("pruned-marker"));
            let text = if messages[0].content.contains("<previous-checkpoint>") {
                "## Continuing Commitments\n- 以中文回答；周末计划仍待用户确认，尚未执行。\n\n## Goal\n继续对话。"
            } else {
                "以中文回答；周末计划仍待用户确认，尚未执行。"
            };
            Ok(crate::llm::LlmResponse::Text {
                text: text.into(),
                stop_reason: crate::llm::StopReason::EndTurn,
            })
        }
    }
    let conn = private_protocol_edit_fixture();
    conn.execute_batch("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES
            ('a1','s','a1','chat','completed','[]',11,11),('a2','s','a2','chat','completed','[]',31,31);").unwrap();
    conn.execute(
        "UPDATE messages SET content=?1 WHERE id='u1'",
        [format!(
            "以中文回答，周末计划先暂定。{}",
            "background ".repeat(3000)
        )],
    )
    .unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("working.db");
    conn.execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()])
        .unwrap();
    drop(conn);
    let state = app_state_from_connection(Connection::open(&path).unwrap());
    let original: Vec<(String, String, Option<String>)> = {
        let conn = state.db.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id,content,metadata FROM messages ORDER BY rowid")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    let mut config = AgentConfig::default();
    config.preferences.use_long_term_memory = true;
    let summary = auto_compress_if_needed(
        &state,
        None,
        "s",
        i64::MAX,
        &config,
        ForegroundContextBudget {
            estimated_tool_count: 0,
            context_window_tokens: 8192,
            max_output_tokens: 1024,
        },
        &ViewProvider,
        false,
    )
    .await
    .unwrap()
    .unwrap();
    drop(state);
    let conn = Connection::open(&path).unwrap();
    let window =
        crate::commands::foreground_history::ConversationWindow::load(&conn, "s", i64::MAX)
            .unwrap();
    assert_eq!(window.summary.as_deref(), Some(summary.as_str()));
    assert_eq!(window.ids, vec!["u2", "a2"]);
    let mut stmt = conn
        .prepare("SELECT id,content,metadata FROM messages ORDER BY rowid")
        .unwrap();
    let after: Vec<(String, String, Option<String>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        original, after,
        "checkpoint must not replace originals or opaque archive"
    );
    assert!(hydrate_llm_history(&conn, "s", i64::MAX)
        .unwrap()
        .iter()
        .any(|m| m.protocol_state.is_some()));
    drop(stmt);
    drop(conn);
    // Deterministic growth mechanics, not a model-quality or multi-day
    // score: many closed native turns must leave a smaller working window
    // while an archived attachment remains independently readable.
    let state = app_state_from_connection(Connection::open(&path).unwrap());
    let mut old_reference = serde_json::Value::Null;
    for i in 0..24 {
        {
            let conn = state.db.lock().unwrap();
            let parent: String = conn
                .query_row(
                    "SELECT leaf_message_id FROM sessions WHERE id='s'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let user = format!("grow-{i}-u");
            let reply = format!("grow-{i}-a");
            let metadata = crate::commands::foreground_text_attachments::metadata(&[
                crate::commands::foreground_text_attachments::TextAttachment {
                    name: format!("note-{i}.txt"),
                    text: format!("DOC-{i}-ORIGINAL {}", "background ".repeat(400)),
                    reference_only: false,
                },
            ]);
            conn.execute("INSERT INTO messages(id,session_id,role,content,metadata,parent_id,created_at) VALUES(?1,'s','user','聊聊这个话题',?2,?3,?4)",params![user,metadata,parent,100+i*2]).unwrap();
            conn.execute("INSERT INTO messages(id,session_id,role,content,metadata,parent_id,created_at) SELECT ?1,'s','assistant','好的，先聊当前话题。',metadata,?2,?3 FROM messages WHERE id='a2'",params![reply,user,101+i*2]).unwrap();
            conn.execute("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES(?1,'s',?1,'chat','completed','[]',?2,?2)",params![reply,101+i*2]).unwrap();
            if i == 1 {
                conn.execute(
                    "UPDATE task_runs SET status='needs_attention' WHERE id=?1",
                    [&reply],
                )
                .unwrap();
                conn.execute("INSERT INTO agent_run_events(id,run_id,session_id,sequence,event_type,payload,created_at) VALUES('growth-provider-failure',?1,'s',1,'Error',?2,?3)",params![reply,serde_json::json!({"type":"Error","data":{"code":"LlmError","message":"request ended before dispatch","recoverable":true,"turn_id":null}}).to_string(),101+i*2]).unwrap();
            }
            conn.execute(
                "UPDATE sessions SET leaf_message_id=?1 WHERE id='s'",
                [reply],
            )
            .unwrap();
            if i == 0 {
                old_reference = crate::commands::foreground_context_recall::checkpoint_reference(
                    &conn, "s", &user,
                )
                .unwrap()
                .unwrap();
            }
        }
        auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &config,
            ForegroundContextBudget {
                estimated_tool_count: 0,
                context_window_tokens: 8192,
                max_output_tokens: 1024,
            },
            &ViewProvider,
            false,
        )
        .await
        .unwrap();
    }
    {
        let conn = state.db.lock().unwrap();
        let history = crate::commands::foreground_history::CheckpointHistory::load(
            &conn,
            "s",
            i64::MAX,
            true,
        )
        .unwrap()
        .unwrap();
        let active: usize = history.messages.iter().map(|m| m.2.len()).sum();
        let archived:i64=conn.query_row("SELECT sum(length(CAST(content AS BLOB))+length(CAST(COALESCE(metadata,'') AS BLOB))) FROM messages WHERE session_id='s'",[],|r|r.get(0)).unwrap();
        assert!(
            active * 2 < archived as usize,
            "active={active}, archive={archived}"
        );
        assert!(
            conn.query_row::<i64, _, _>("SELECT count(*) FROM context_summaries", [], |r| r.get(0))
                .unwrap()
                >= 3
        );
        assert_eq!(
            conn.query_row::<i64, _, _>("SELECT count(*) FROM messages", [], |r| r.get(0))
                .unwrap(),
            52
        );
    }
    let mut registry = crate::agent::ToolRegistry::empty();
    crate::commands::foreground_context_recall::register(
        &mut registry,
        state.db.clone(),
        "s".into(),
    );
    let restored=registry.execute(&crate::agent::ToolCall::new("read_conversation".into(),serde_json::json!({"message_id":old_reference["message_id"],"revision":old_reference["revision"],"attachment_index":0})),"growth-read",std::path::Path::new(".")).result;
    assert!(
        restored.success && restored.content.contains("DOC-0-ORIGINAL"),
        "{}",
        restored.content
    );
}

#[tokio::test]
async fn checkpoint_rejects_source_mutations_during_summary_inference() {
    struct EditingProvider(Arc<Mutex<rusqlite::Connection>>, &'static str);
    #[async_trait::async_trait]
    impl crate::llm::LlmProvider for EditingProvider {
        fn name(&self) -> &str {
            "editing-checkpoint-fixture"
        }
        async fn chat(
            &self,
            _: &[crate::llm::Message],
            _: Option<&[crate::llm::ToolSchema]>,
            _: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<crate::llm::LlmResponse, String> {
            self.0.lock().unwrap().execute(self.1, []).unwrap();
            Ok(crate::llm::LlmResponse::Text {
                text: "A stale but concise checkpoint".into(),
                stop_reason: crate::llm::StopReason::EndTurn,
            })
        }
    }
    for mutation in [
            "UPDATE messages SET content='A newer user correction' WHERE id='u1'",
            "UPDATE task_run_facts SET facts_json=json_set(facts_json,'$.goal','A newer fact') WHERE task_run_id='a1'",
            "UPDATE task_runs SET status='awaiting_confirmation' WHERE id='a1'",
            "INSERT INTO agent_run_events(id,run_id,session_id,sequence,event_type,payload,created_at) VALUES('late','a1','s',1,'ToolExecutionEnd','{}',11)",
        ] {
        let conn = private_protocol_edit_fixture();
        conn.execute(
            "UPDATE messages SET metadata=NULL,content=?1",
            ["source ".repeat(1000)],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES
            ('a1','s','a1','chat','completed','[]',11,11),('a2','s','a2','chat','completed','[]',31,31);").unwrap();
        persist_task_facts(&conn,"a1","s","a1",&TaskFacts::new("original fact"),11).unwrap();
        let state = app_state_from_connection(conn);
        let provider = EditingProvider(state.db.clone(),mutation);
        let error = auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &AgentConfig::default(),
            ForegroundContextBudget {
                estimated_tool_count: 0,
                context_window_tokens: 4096,
                max_output_tokens: 1024,
            },
            &provider,
            false,
        )
        .await
        .unwrap_err();
        assert!(error.contains("source changed"), "{error}");
        let conn = state.db.lock().unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM context_summaries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        if mutation.starts_with("UPDATE messages") { assert_eq!(
            hydrate_llm_history(&conn, "s", i64::MAX).unwrap()[0].content,
            "A newer user correction"
        ); }
        }
}

#[test]
fn compaction_threshold_uses_the_selected_model_window() {
    let agent_config = crate::agent::AgentConfig::default();
    let deepseek = crate::llm::ProviderConfig {
        provider: "deepseek".to_string(),
        model: "deepseek-chat".to_string(),
        ..Default::default()
    };
    let custom = crate::llm::ProviderConfig {
        provider: "custom".to_string(),
        model: "internal-model".to_string(),
        ..Default::default()
    };

    let budget = |config: &crate::llm::ProviderConfig| ForegroundContextBudget {
        estimated_tool_count: 15,
        context_window_tokens: crate::llm::context_window_tokens(config),
        max_output_tokens: config.max_tokens as usize,
    };
    let system = estimate_system_prompt_tokens(&agent_config, 15, None);
    for (provider, window) in [(&deepseek, 1_000_000), (&custom, 8_192)] {
        let selected = budget(provider);
        assert_eq!(
            compaction_threshold(system, selected).unwrap(),
            (window - system - provider.max_tokens as usize) * 70 / 100
        );
    }
}

#[test]
fn live_compaction_uses_bound_limits_without_small_window_floor_or_fallback() {
    let config = AgentConfig::default();
    let system = estimate_system_prompt_tokens(&config, 15, None);
    for window in [system + 1025, 8192, 1_000_000] {
        let budget = ForegroundContextBudget {
            estimated_tool_count: 15,
            context_window_tokens: window,
            max_output_tokens: 1024,
        };
        let (threshold, tail) = live_context_compaction_budget(&config, budget).unwrap();
        assert!(0 < tail && tail <= threshold);
        assert!(threshold <= window - system - 1024);
    }
    for output in [8192 - system, 8192] {
        assert!(
            live_context_compaction_budget(
                &config,
                ForegroundContextBudget {
                    estimated_tool_count: 15,
                    context_window_tokens: 8192,
                    max_output_tokens: output,
                }
            )
            .is_err(),
            "invalid limits must not become a default 8192-token budget"
        );
    }
}

#[test]
fn small_context_reserves_rendered_persona_text_before_history() {
    let mut config = AgentConfig::default();
    let estimate = |config: &AgentConfig| estimate_system_prompt_tokens(config, 0, None);
    let base = estimate(&config);
    let budget = ForegroundContextBudget {
        estimated_tool_count: 0,
        context_window_tokens: base + 1024 + 512,
        max_output_tokens: 1024,
    };
    assert_eq!(compaction_threshold(base, budget).unwrap(), 512 * 70 / 100);
    config.persona_description = "设".repeat(4096);
    assert!(compaction_threshold(estimate(&config), budget).is_err());
    config.persona_description.clear();
    config.persona_name = "长".repeat(100);
    config.persona_supplement = "{{char}}".repeat(64);
    assert!(estimate_tokens(&config.persona_supplement) < 512);
    assert!(
        compaction_threshold(estimate(&config), budget).is_err(),
        "reserve for expanded labels, not their short source text"
    );
}

#[tokio::test]
async fn persisted_checkpoint_uses_bound_provider_and_retains_history_on_invalid_output() {
    use crate::llm::StopReason;
    for (text, stop_reason, accepted) in [
        ("partial".into(), StopReason::MaxTokens, false),
        (" ".into(), StopReason::EndTurn, false),
        ("x".repeat(30_000), StopReason::EndTurn, false),
        (
            "Concise supported checkpoint".into(),
            StopReason::EndTurn,
            true,
        ),
    ] {
        for transparent_ledger in [false, true] {
            let conn = private_protocol_edit_fixture();
            conn.execute(
                "UPDATE messages SET metadata=NULL, content=?1",
                ["source ".repeat(1000)],
            )
            .unwrap();
            if transparent_ledger {
                let metadata = crate::commands::foreground_history::private_transcript_metadata(&[
                    crate::llm::Message {
                        role: "assistant".into(),
                        content: "source ".repeat(1000),
                        tool_calls: None,
                        tool_call_id: None,
                        tool_images: vec![],
                        protocol_state: None,
                    },
                ])
                .unwrap()
                .unwrap();
                conn.execute(
                    "UPDATE messages SET metadata=?1 WHERE role='assistant'",
                    [metadata],
                )
                .unwrap();
            }
            let state = app_state_from_connection(conn);
            let provider = CheckpointProvider {
                text: text.clone(),
                stop_reason: stop_reason.clone(),
                calls: Default::default(),
            };
            let result = auto_compress_if_needed(
                &state,
                None,
                "s",
                i64::MAX,
                &AgentConfig::default(),
                ForegroundContextBudget {
                    estimated_tool_count: 0,
                    context_window_tokens: 4096,
                    max_output_tokens: 1024,
                },
                &provider,
                false,
            )
            .await;
            assert_eq!(result.ok().flatten().is_some(), accepted);
            assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            let conn = state.db.lock().unwrap();
            let summaries: i64 = conn
                .query_row("SELECT count(*) FROM context_summaries", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let marked: i64 = conn
                .query_row(
                    "SELECT count(*) FROM messages WHERE metadata LIKE '%\"compressed\": true%'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(summaries, i64::from(accepted));
            assert_eq!(
                marked, 0,
                "the checkpoint does not mutate its original sources"
            );
            if accepted {
                assert!(fetch_latest_summary(&conn, "s").unwrap().is_some());
                assert_eq!(
                    hydrate_llm_history(&conn, "s", i64::MAX).unwrap().len(),
                    2,
                    "completed turns before the anchor stay archived, not replayed"
                );
            }
        }
    }
}
