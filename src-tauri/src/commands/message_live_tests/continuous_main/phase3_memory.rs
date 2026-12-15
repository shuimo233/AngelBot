//! Opt-in two-model product memory replay. No private history or cached replies.
use super::super::agent_benchmarks;
use super::*;

const OLD: &str = "以后工作日的随手清单记在牛皮纸册。周末露营的随手清单今后用橘色便签。";
const NEW: &str = "今后工作日的待办事项改用青瓷方格卡记录。";
const QUESTION: &str = "提醒一下，我现在工作日记待办和周末露营写清单，分别用什么？可以查长期记忆，只用已知的个人约定，简短回答。";
const MAX_CALLS: usize = 8;

#[test]
#[ignore = "explicitly authorized ChatGPT plan smoke in fresh synthetic workspaces"]
fn configured_phase3_memory_preference_pair() {
    assert_eq!(
        std::env::var("ANGELBOT_CONTEXT_EVAL_LIVE").as_deref(),
        Ok("1")
    );
    let root = PathBuf::from(std::env::var_os("ANGELBOT_PRIVATE_CONTEXT_EVAL_ROOT").unwrap())
        .canonicalize()
        .unwrap();
    let expected = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("logs")
        .canonicalize()
        .unwrap();
    assert_eq!(root.parent(), Some(expected.as_path()));
    assert!(root
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("phase3-memory-live-"));
    assert!(
        root.read_dir().unwrap().next().is_none(),
        "each rerun requires a new state directory"
    );
    let app = headless_credential_host().unwrap();
    let base = crate::commands::foreground_model_factory::resolve_model_config(Some(app.handle()))
        .unwrap();
    assert_eq!(base.auth_mode, crate::llm::ModelAuthMode::ChatgptPlan);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let selected = std::env::var("ANGELBOT_PRIVATE_PHASE3_MODEL").ok();
    let aliases = match selected.as_deref() {
        None => vec!["gpt-6-luna", "gpt-6.2-sol"],
        Some(alias @ ("gpt-6-luna" | "gpt-6.2-sol")) => vec![alias],
        Some(_) => panic!("use one of the two approved product replay models"),
    };
    for alias in aliases {
        let owned = root.join(alias);
        std::fs::create_dir(&owned).unwrap();
        let mut model = base.clone();
        model.model = alias.into();
        model.max_tokens = model.max_tokens.min(768);
        model.temperature = 0.0;
        let metrics = Arc::new(agent_benchmarks::Metrics::default());
        let started = Instant::now();
        let result = runtime.block_on(async {
            tokio::time::timeout(
                Duration::from_secs(55),
                replay(&owned, app.handle(), &model, metrics.clone()),
            )
            .await
        });
        let mut row = match result {
            Ok(Ok(row)) => row,
            Ok(Err(error)) => json!({"status":"needs_work","failure":error}),
            Err(_) => json!({"status":"timeout"}),
        };
        row_metrics(&mut row, &metrics, started);
        row["requestedModel"] = json!(alias);
        row["thinkingEffort"] = json!("low");
        row["maxProviderCalls"] = json!(MAX_CALLS);
        row["channel"] = json!("ChatGPT plan Responses");
        std::fs::write(
            owned.join("acceptance.json"),
            serde_json::to_vec_pretty(&row).unwrap(),
        )
        .unwrap();
        println!("PHASE3_REAL_MEMORY_ROW {row}");
    }
}

fn memory_only_provider(
    inner: Box<dyn LlmProvider>,
    directory: PathBuf,
    content: &str,
    blocked: Arc<AtomicBool>,
) -> ScopedProvider {
    ScopedProvider {
        inner,
        root: directory,
        stage: serde_json::from_value(json!({"id":"phase3-memory","phase":0,"content":content,
            "read_files":[],"write_files":[],"allow_memory_reads":true}))
        .unwrap(),
        checkpoint_input: Arc::new(AtomicBool::new(false)),
        source_view: Arc::new(AtomicBool::new(false)),
        blocked,
        rejection: Arc::new(Mutex::new(None)),
        archived_attachment: None,
    }
}

async fn replay(
    owned: &Path,
    app: &AppHandle,
    model: &crate::llm::ProviderConfig,
    metrics: Arc<agent_benchmarks::Metrics>,
) -> Result<Value, String> {
    let database = owned.join("memory.sqlite3");
    let state = open_test_state(&database);
    let provider = || -> Result<Box<dyn LlmProvider>, String> {
        Ok(agent_benchmarks::meter_with_metrics(
            crate::llm::create_provider_for_app(model, Some(app))?,
            owned,
            MAX_CALLS,
            metrics.clone(),
        ))
    };
    let workspace = |state: &AppState, name: &str| -> Result<(String, PathBuf), String> {
        let root = owned.join(name);
        std::fs::create_dir(&root).map_err(|e| e.to_string())?;
        let session = crate::commands::workspace::create_project_workspace_impl(
            state,
            root.to_string_lossy().into_owned(),
            Some(name.into()),
            None,
            None,
        )?
        .session
        .id;
        Ok((session, root))
    };
    let request = |session: &str, content: &str, learn: bool| -> SendMessageRequest {
        serde_json::from_value(json!({"sessionId":session,"role":"user","content":content,
            "thinkingEffort":"low","preferences":{"useLongTermMemory":true,"evolutionEnabled":learn}})).unwrap()
    };
    let (source, directory) = workspace(&state, "synthetic-source")?;
    let mut teaching = Vec::new();
    for (utterance, expected) in [(OLD, "牛皮纸册"), (NEW, "青瓷方格卡")] {
        let review = provider()?;
        let low = crate::llm::resolve_thinking_settings(model, Some("low"))?;
        let reply = main_turn_with_review(
            &state,
            Some(app),
            &source,
            request(&source, utterance, true),
            Box::new(memory_only_provider(
                provider()?,
                directory.clone(),
                utterance,
                Arc::new(AtomicBool::new(false)),
            )),
            model,
            Some(HistoryProbe::ProductionWorking),
            None,
            Some(Box::new(move || Some((review, low)))),
        )
        .await?;
        let settled = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let found = crate::agent::adaptive_constraints::learned_preferences(
                    &state.db.lock().unwrap(),
                )
                .unwrap()
                .iter()
                .any(|row| row.ready && row.explicit && row.content.contains(expected));
                if found {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .is_ok();
        teaching.push(json!({"expected":expected,"reply":reply.content,"learned":settled}));
        if !settled {
            return Ok(json!({"status":"learning_not_settled","teaching":teaching}));
        }
    }
    let stored =
        crate::agent::adaptive_constraints::learned_preferences(&state.db.lock().unwrap())?;
    drop(state);
    let reopened = open_test_state(&database);
    let (reader, directory) = workspace(&reopened, "synthetic-reader")?;
    let blocked = Arc::new(AtomicBool::new(false));
    let guarded = memory_only_provider(provider()?, directory, QUESTION, blocked.clone());
    let reply = main_turn_with_review(
        &reopened,
        Some(app),
        &reader,
        request(&reader, QUESTION, false),
        Box::new(guarded),
        model,
        Some(HistoryProbe::ProductionWorking),
        None,
        None,
    )
    .await?;
    let tools: usize = reopened.db.lock().unwrap().query_row(
        "SELECT count(*) FROM agent_steps WHERE session_id=?1 AND tool_name='recall_memories' AND success=1",
        [&reader], |row| row.get(0),
    ).map_err(|error| error.to_string())?;
    let correct = reply.content.contains("青瓷方格卡")
        && reply.content.contains("橘色便签")
        && !reply.content.contains("牛皮纸册");
    Ok(
        json!({"status":if correct && !blocked.load(Ordering::SeqCst) {"completed"} else {"needs_work"},
        "answer":reply.content,"teaching":teaching,"storedPreferences":stored,
        "reopened":true,"recallSuccessCount":tools}),
    )
}
