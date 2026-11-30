use super::*;

// Two independent source sessions exercise ordinary review without changing
// the cooldown. The synthetic questions are the only input to learning.
const TODAY: &str =
    "展馆彩排临时把顺序换了第三次，挺窝火。今天我喜欢你先听我吐槽一会儿，先别给建议。";
const MIXED: &str =
    "今天录好的旁白又得重来，让我吐槽一下。以后我抱怨排练的事时，先听我说，等我问了再给建议。";
const VENT: &str = "最后一场走台结束，导演临时删了我们磨了半天的开场。我真有点泄气。";
const ASK: &str = "我现在想跟导演谈一下，你觉得该怎么开口？给我一句能直接说的话吧。";

fn workspace(state: &AppState, root: &Path, name: &str) -> Result<String, String> {
    let dir = root.join(name);
    std::fs::create_dir(&dir).map_err(|err| err.to_string())?;
    Ok(crate::commands::workspace::create_project_workspace_impl(
        state,
        dir.to_string_lossy().into_owned(),
        Some(name.into()),
        None,
        None,
    )?
    .session
    .id)
}

pub(super) async fn journey(
    root: &Path,
    app: Option<&AppHandle>,
    model: &crate::llm::ProviderConfig,
    factory: Arc<dyn Fn() -> Box<dyn LlmProvider> + Send + Sync>,
) -> Result<Value, String> {
    let db = root.join("companion.db");
    let mut state = preference_test_state(&db);
    let thinking = crate::llm::resolve_thinking_settings(model, None)?;
    let mut session = String::new();
    let mut rows = Vec::new();
    for (phase, text) in [
        ("today", TODAY),
        ("mixed", MIXED),
        ("vent", VENT),
        ("ask", ASK),
    ] {
        if phase == "vent" {
            drop(state);
            state = preference_test_state(&db);
        }
        if phase != "ask" {
            session = workspace(&state, root, phase)?;
        }
        let stage = serde_json::from_value(json!({
            "id":phase,"phase":0,"content":text,"read_files":[],"write_files":[],
            "allow_memory_reads":true
        }))
        .unwrap();
        let guarded = ScopedProvider {
            inner: factory(),
            root: root.into(),
            stage,
            checkpoint_input: Arc::new(AtomicBool::new(false)),
            source_view: Arc::new(AtomicBool::new(false)),
            blocked: Arc::new(AtomicBool::new(false)),
            rejection: Arc::new(Mutex::new(None)),
            archived_attachment: None,
        };
        let resolve = factory.clone();
        let review_thinking = thinking.clone();
        let request = serde_json::from_value(json!({
            "sessionId":session,"role":"user","content":text,
            "preferences":{"useLongTermMemory":true,"evolutionEnabled":true}
        }))
        .unwrap();
        let reply = match main_turn_with_review(
            &state,
            app,
            &session,
            request,
            Box::new(guarded),
            model,
            None,
            None,
            Some(Box::new(move || Some((resolve(), review_thinking)))),
        )
        .await
        {
            Ok(reply) => reply,
            Err(error) => {
                return Ok(
                    json!({"status":"needs_work","failedPhase":phase,"error":error,"turns":rows}),
                )
            }
        };
        if matches!(phase, "today" | "mixed") {
            let reviewed = tokio::time::timeout(Duration::from_secs(65), async {
                loop {
                    let done: bool = state.db.lock().unwrap().query_row(
                        "SELECT EXISTS(SELECT 1 FROM sessions s JOIN messages m
                         ON m.id = json_extract(s.metadata,'$.automaticEvolution.through_message_id')
                         WHERE s.id = ?1 AND m.session_id = s.id AND m.role='user' AND m.content=?2)",
                        params![session,text], |r| r.get(0),
                    ).unwrap();
                    if done { break; }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }).await.is_ok();
            if !reviewed {
                return Ok(
                    json!({"status":"needs_work","failedPhase":phase,"error":"Ordinary learning did not acknowledge this source","reply":reply.content,"turns":rows}),
                );
            }
        }
        let preferences =
            crate::agent::adaptive_constraints::learned_preferences(&state.db.lock().unwrap())?;
        rows.push(json!({"phase":phase,"session":session,"user":text,"reply":reply.content,"preferences":preferences}));
    }
    let learned: &[Value] = rows[1]["preferences"].as_array().unwrap();
    let scope_ok = rows[0]["preferences"].as_array().unwrap().is_empty()
        && learned.len() == 1
        && learned[0]["ready"] == true
        && learned[0]["explicit"] == true
        && learned[0]["content"].as_str().is_some_and(|quote| {
            quote.starts_with("以后") && MIXED.contains(quote) && quote.contains("等我问了再给建议")
        });
    Ok(
        json!({"status":if scope_ok {"completed"} else {"needs_work"},"sourceScopeVerified":scope_ok,
              "coldOpened":true,"turns":rows}),
    )
}
