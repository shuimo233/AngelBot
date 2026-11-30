use super::*;
use crate::{
    agent::{
        adaptive_constraints::{project_for_task, record_explicit_preference},
        config::AgentConfig,
        foreground_conversation_state::ForegroundTurnClock,
        AgentRunner, AgentSliceOutcome, ToolRegistry,
    },
    llm::Message as ProviderMessage,
};

const BEFORE: &str = "2026-11-29T23:59:00+08:00";
const AFTER: &str = "2026-11-30T00:01:00+08:00";
const NOV_27: &str = "2026-11-27T20:46:00+08:00";
const WEEKDAY: &str = "工作日的随手清单记在牛皮纸册。";
const FUTURE: &str = "11月30日起，工作日的待办事项改用青瓷方格卡记录。";
const EXCEPTION: &str = "手头这张工作日清单先用白色便签，只这一次。";
const DATE_QUESTION: &str =
    "查一下我对工作日清单和待办事项的约定。按目前已经生效的约定，下一张工作日清单该用什么？只回答载体。";

struct Case {
    id: &'static str,
    quotes: &'static [(&'static str, &'static str)],
    clock: &'static str,
    question: &'static str,
    expected: &'static [&'static str],
    after_exception: bool,
}

const TEMPORAL_QUOTES: &[(&str, &str)] = &[
    ("2026-11-27T20:45:25+08:00", WEEKDAY),
    ("2026-11-27T20:45:26+08:00", FUTURE),
];

const CASES: &[Case] = &[
    Case {
        id: "paraphrase",
        quotes: &[
            ("2026-11-27T20:45:25+08:00", WEEKDAY),
            ("2026-11-27T20:45:26+08:00", "今后工作日的待办事项改用青瓷方格卡记录。"),
            ("2026-11-27T20:45:27+08:00", "周末露营的随手清单记在橘色便签。"),
        ],
        clock: NOV_27,
        question: "查一下我对随手清单和待办事项的约定。工作日的随手清单和周末露营的随手清单，各用什么？按顺序回答两个载体。",
        expected: &["青瓷方格卡", "橘色便签"],
        after_exception: false,
    },
    Case {
        id: "same_second",
        quotes: &[
            ("2026-11-27T20:45:25+08:00", "工作日自己记待办用纸质本。"),
            ("2026-11-27T20:45:25+08:00", "工作日自己记待办改用手机备忘录。"),
            ("2026-11-27T20:45:25+08:00", "工作日给项目组看的待办清单用共享表格。"),
        ],
        clock: NOV_27,
        question: "查一下我对工作日待办的约定。自己记录、给项目组看，各用什么？按顺序回答两个载体。",
        expected: &["手机备忘录", "共享表格"],
        after_exception: false,
    },
    Case {
        id: "narrow_condition",
        quotes: &[
            ("2026-11-27T20:45:25+08:00", "汇报进度通常先说结论再说原因。"),
            ("2026-11-27T20:45:26+08:00", "给新人讲进度改成先交代背景，再说结论。"),
        ],
        clock: NOV_27,
        question: "查一下我汇报进度的约定。分别给熟悉项目的同事和新人汇报时，第一件事该讲什么？按顺序只答两项。",
        expected: &["结论", "背景"],
        after_exception: false,
    },
    Case {
        id: "one_time_and_future",
        quotes: TEMPORAL_QUOTES,
        clock: NOV_27,
        question: DATE_QUESTION,
        expected: &["牛皮纸册"],
        after_exception: true,
    },
    Case {
        id: "before_midnight",
        quotes: TEMPORAL_QUOTES,
        clock: BEFORE,
        question: DATE_QUESTION,
        expected: &["牛皮纸册"],
        after_exception: false,
    },
    Case {
        id: "after_midnight",
        quotes: TEMPORAL_QUOTES,
        clock: AFTER,
        question: DATE_QUESTION,
        expected: &["青瓷方格卡"],
        after_exception: false,
    },
];

fn seed_case(state: &AppState, case: &Case) {
    let db = state.db.lock().unwrap();
    db.execute(
        "INSERT INTO sessions(id,title,created_at,updated_at) VALUES
         ('source','Synthetic source',0,0), ('current','Synthetic question',0,0)",
        [],
    )
    .unwrap();
    for (index, (instant, quote)) in case.quotes.iter().enumerate() {
        let id = format!("source-{index}");
        let unix_time = chrono::DateTime::parse_from_rfc3339(instant)
            .unwrap()
            .timestamp();
        db.execute(
            "INSERT INTO messages(id,session_id,role,content,created_at) VALUES (?1,'source','user',?2,?3)",
            params![id, quote, unix_time],
        )
        .unwrap();
        assert!(
            record_explicit_preference(&db, "source", &id, quote, quote).unwrap(),
            "{quote}"
        );
    }
    if case.after_exception {
        db.execute(
            "INSERT INTO messages(id,session_id,role,content,created_at) VALUES ('once','current','user',?1,1795783550)",
            [EXCEPTION],
        )
        .unwrap();
        assert!(!record_explicit_preference(&db, "current", "once", EXCEPTION, EXCEPTION).unwrap());
    }
}

#[test]
fn minimal_preference_live_fixtures_seed_only_long_term_quotes() {
    for case in CASES {
        let root = tempfile::tempdir().unwrap();
        let state = preference_test_state(&root.path().join("fixture.db"));
        seed_case(&state, case);
    }
}

#[test]
#[ignore = "isolated saved Luna probe with synthetic preferences and read-only recall"]
fn configured_minimal_preference_luna() {
    assert_eq!(
        std::env::var("ANGELBOT_CONTEXT_EVAL_LIVE").as_deref(),
        Ok("1")
    );
    let root = PathBuf::from(std::env::var_os("ANGELBOT_PRIVATE_CONTEXT_EVAL_ROOT").unwrap());
    let data = root.join("synthetic-preferences");
    std::fs::create_dir(&data).unwrap();
    let app = headless_credential_host().unwrap();
    let mut model = crate::commands::api_config::ModelConfigSnapshot::load()
        .expect("saved model configuration")
        .effective()
        .expect("saved effective model");
    assert_eq!(model.auth_mode, crate::llm::ModelAuthMode::ChatgptPlan);
    assert!(model.model.contains("luna"));
    model.max_tokens = model.max_tokens.min(512);
    model.temperature = 0.0;
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let mut rows = Vec::new();
    for case in CASES {
        let row = runtime.block_on(run_case(&data, app.handle(), &model, case));
        rows.push(row);
        std::fs::write(
            root.join("luna.json"),
            serde_json::to_vec_pretty(&json!({"model": model.model, "cases": rows})).unwrap(),
        )
        .unwrap();
    }
}

async fn run_case(
    root: &Path,
    app: &AppHandle,
    model: &crate::llm::ProviderConfig,
    case: &Case,
) -> Value {
    let state = preference_test_state(&root.join(format!("{}.db", case.id)));
    seed_case(&state, case);
    let view = project_for_task(&state.db.lock().unwrap(), "current", case.question).unwrap();
    let mut config = AgentConfig {
        work_dir: Some(root.to_path_buf()),
        adaptive_constraints: view.records,
        adaptive_constraints_omitted: view.omitted,
        adaptive_constraints_task_matches: view.task_matches,
        ..AgentConfig::default()
    };
    config.preferences.use_long_term_memory = true;
    config.preferences.evolution_enabled = true;

    use crate::agent::extensions::memory::{register, RecallMemoriesHandler};
    let mut schemas = ToolRegistry::new();
    register(&mut schemas, state.db.clone());
    let mut tools = ToolRegistry::new();
    tools.register(
        schemas.get("recall_memories").unwrap(),
        Arc::new(RecallMemoriesHandler {
            db: Some(state.db.clone()),
        }),
    );
    let provider = crate::llm::create_foreground_provider_for_app(model, Some(app), None).unwrap();
    let (provider, metrics) = meter_provider(provider, root, 4);
    let history = if case.after_exception {
        serde_json::from_value::<Vec<ProviderMessage>>(json!([
            {"role": "user", "content": EXCEPTION},
            {"role": "assistant", "content": "这张清单已经记在白色便签上。"}
        ]))
        .unwrap()
    } else {
        Vec::new()
    };
    let started = std::time::Instant::now();
    let result = AgentRunner::with_registry(provider, config, tools)
        .with_session_id("current".into())
        .with_thinking_settings(crate::llm::resolve_thinking_settings(model, Some("low")).unwrap())
        .run_slice_with_owned_history(
            case.question,
            history,
            None,
            Some(ForegroundTurnClock::Transient(
                TurnClock::parse(case.clock).unwrap(),
            )),
        )
        .await;
    let answer = match result.outcome {
        AgentSliceOutcome::Completed(crate::agent::AgentResponse::Text(text))
        | AgentSliceOutcome::Completed(crate::agent::AgentResponse::TextWithToolCalls {
            text,
            ..
        }) => Some(text),
        _ => None,
    };
    let receipts: Vec<_> = result
        .protocol_transcript
        .iter()
        .filter(|m| m.role == "tool")
        .map(|receipt| &receipt.content)
        .collect();
    let calls: Vec<_> = result
        .protocol_transcript
        .iter()
        .filter_map(|message| message.tool_calls.as_deref())
        .flatten()
        .map(|call| &call.arguments)
        .collect();
    let mut row = json!({
        "case": case.id, "clock": case.clock, "question": case.question,
        "expected": case.expected, "answer": answer,
        "recallCount": receipts.len(), "recallArguments": calls, "recallReceipts": receipts,
    });
    row_metrics(&mut row, &metrics, started);
    row["sentClock"] = json!(row["providerInputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|request| request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .rfind(|message| message["role"] == "user")
            .and_then(|message| message["content"].as_str())
            .and_then(|content| content.lines().last())
            .map(|last| last == format!("[当前时间: {}]", case.clock)))
        .collect::<Vec<_>>());
    // Report actual replies and usage without copying provider input or diagnostic text.
    let row_object = row.as_object_mut().unwrap();
    row_object.remove("providerInputs");
    row_object.remove("providerOutputs");
    row
}
