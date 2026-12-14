//! Loopback Responses replay through the normal foreground conversation entry.
use super::*;
use serde_json::{json, Value};
use std::{
    sync::{atomic::AtomicBool, atomic::Ordering, Arc},
    thread,
    time::Duration,
};

const FIRST: &str = "以后工作日的随手清单记在牛皮纸册。";
const WEEKEND: &str = "周末露营的随手清单今后改用橘色便签。";
const LATEST: &str = "今后工作日的待办事项改用青瓷方格卡记录。";
const RECALL_PREFS: &str = "提醒我工作日和周末露营分别用什么来写清单。";
const RECALL_HISTORY: &str = "把之前那条长记录的末尾口令回查一下。";
const UNKNOWN: &str = "我有没有交代过厨房秤的校准日期？查不到就告诉我。";
const MARKER: &str = "autumnlattice";
const TAIL: &str = "尾端口令是湖蓝墨水";
const ACCEPTED: &str = "工作日用青瓷方格卡，周末露营用橘色便签。";
const REFUSAL: &str = "没有找到足够证据，不能确认厨房秤的校准日期。";

fn human_inputs(body: &Value) -> impl DoubleEndedIterator<Item = &str> {
    body["input"]
        .as_array()
        .expect("a complete Responses request")
        .iter()
        .filter(|item| item["role"] == "user")
        .filter_map(|item| item["content"].as_str())
}

fn receipt<'a>(body: &'a Value, call_id: &str) -> Option<&'a str> {
    let mut items = body["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "function_call_output" && item["call_id"] == call_id);
    let output = items.next()?.get("output")?.as_str()?;
    assert!(
        items.next().is_none(),
        "a function result was replayed twice"
    );
    Some(output.strip_prefix("Result: ").unwrap_or(output))
}

fn text_item(id: &str, text: &str) -> Value {
    json!({"type":"message","id":format!("msg_{id}"),"role":"assistant","phase":"final_answer",
        "status":"completed","content":[{"type":"output_text","text":text,"annotations":[]}]})
}

fn call(id: &str, name: &str, args: Value) -> Value {
    json!({"type":"function_call","id":format!("fc_{id}"),"call_id":id,"name":name,
        "arguments":args.to_string(),"status":"completed"})
}

fn memory_review(input: &str) -> String {
    let mut memories = Vec::new();
    let mut refs = Vec::new();
    for quote in [FIRST, WEEKEND, LATEST] {
        let Some((prefix, _)) = input.split_once(&format!("\n[user]: {quote}")) else {
            continue;
        };
        let source_index = prefix
            .rsplit_once("[source_index=")
            .unwrap()
            .1
            .trim_end_matches(']')
            .parse::<usize>()
            .unwrap();
        refs.push(json!({"memory_index":memories.len(),"source_index":source_index,"quote":quote}));
        memories.push(json!({"category":"preference","importance":5,"content":quote}));
    }
    json!({"memories":memories,"explicit_preferences":refs,"summary":"合成用户偏好。"}).to_string()
}

/// Exercise the real wire boundary and derive fixture answers only from the
/// live tool receipts. This validates delivery/selection, not model judgment.
fn respond(body: &Value, id: &str, observed: &mut Vec<&'static str>) -> Value {
    let host_completion_gate = human_inputs(body)
        .next_back()
        .is_some_and(|value| value.starts_with("System completion gate:"));
    let user = human_inputs(body)
        .rev()
        .find(|value| !value.starts_with("System completion gate:"))
        .expect("user input is present");
    let text = if user.contains("你是一个对话分析器") {
        observed.push("completion_review");
        return text_item(id, &memory_review(user));
    } else if user.contains("You are creating a CONTEXT CHECKPOINT") {
        observed.push("compaction");
        assert!(user.contains("## Constraints & Preferences"));
        "## Continuing Commitments\n- 工作日与周末场景的规则分别核对长期记忆。\n## Goal\n记住当前安排。\n## Constraints & Preferences\n以最新有效原话为准。\n## Progress\n### Done\n读取合成记录。\n### In Progress\n无。\n### Blocked\n无。\n## Key Decisions\n保留原件。\n## Verification\n暂无。\n## Relevant Files\n无。\n## Next Steps\n按需核对原话。"
    } else if user.contains(RECALL_PREFS) {
        assert!(
            !human_inputs(body).any(|value| value == FIRST || value == LATEST),
            "cross-session inquiry must not include the source transcript"
        );
        let Some(output) = receipt(body, "phase3_preferences") else {
            return call(
                "phase3_preferences",
                "recall_memories",
                json!({"query":"随手清单","alternatives":["待办事项","周末露营"],"limit":5}),
            );
        };
        let positions = [FIRST, WEEKEND, LATEST].map(|quote| output.find(quote).unwrap());
        assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
        assert!(!output.contains("一次性白纸"));
        observed.push("cross_session");
        ACCEPTED
    } else if user.contains(RECALL_HISTORY) {
        assert!(
            !human_inputs(body).any(|value| value.contains(MARKER)),
            "the old source must be outside the ordinary model window"
        );
        if let Some(result) = receipt(body, "phase3_read") {
            let read: Value = serde_json::from_str(result).unwrap();
            assert_eq!(read["source"]["message_id"], "phase3-long");
            assert!(read["source"]["text"].as_str().unwrap().contains(TAIL));
            observed.push("original_readback");
            TAIL
        } else if let Some(result) = receipt(body, "phase3_recall_exact") {
            assert!(result.len() <= 5600, "search output budget exceeded");
            let hit: Value = serde_json::from_str(result).unwrap();
            let sources = hit["sources"].as_array().unwrap();
            assert_eq!(sources.len(), 1);
            let source = &sources[0];
            assert_eq!(source["message_id"], "phase3-long");
            assert_eq!(source["has_before"], true);
            assert_eq!(source["has_more"], true);
            assert!(source.get("metadata").is_none());
            assert_eq!(source["revision"].as_str().unwrap().len(), 64);
            assert!(source["created_at"].is_i64());
            assert!(!source["text"].as_str().unwrap().contains(TAIL));
            let offset = source["total_chars"].as_u64().unwrap() - 35;
            return call(
                "phase3_read",
                "read_conversation",
                json!({"message_id":source["message_id"],
                "revision":source["revision"],"offset":offset,"limit":35}),
            );
        } else if let Some(result) = receipt(body, "phase3_recall_ascii") {
            let hit: Value = serde_json::from_str(result).unwrap();
            assert_eq!(
                hit["sources"],
                json!([]),
                "fixture tracks the current FTS result for a code touching Han text"
            );
            observed.push("ascii_index_miss");
            return call(
                "phase3_recall_exact",
                "recall_conversation",
                json!({"query":format!("对{MARKER}"),"context_radius":0,"limit":1}),
            );
        } else {
            return call(
                "phase3_recall_ascii",
                "recall_conversation",
                json!({"query":MARKER,"context_radius":0, "limit":1}),
            );
        }
    } else if user.contains(UNKNOWN) {
        if let Some(result) = receipt(body, "phase3_empty") {
            assert!(result.contains("本次没有找到相关记忆"));
            if host_completion_gate {
                observed.push("completion_gate");
                "没有找到足够证据，不能确认厨房秤的校准日期。刚才的原话回查也因超出读取上限而未完成。"
            } else {
                observed.push("insufficient_evidence");
                REFUSAL
            }
        } else if let Some(result) = receipt(body, "phase3_bad_window") {
            assert!(
                result.starts_with("InvalidToolArguments:")
                    || result.contains("Invalid bounded conversation source read")
            );
            observed.push("cropped_budget_error");
            return call(
                "phase3_empty",
                "recall_memories",
                json!({"query":"厨房秤校准日期","limit":2}),
            );
        } else {
            return call(
                "phase3_bad_window",
                "read_conversation",
                json!({"message_id":"phase3-long","revision":"0".repeat(64),"limit":3001}),
            );
        }
    } else {
        "明白。"
    };
    text_item(id, text)
}

async fn send(state: &AppState, session: &str, id: &str, text: &str, learn: bool) -> Message {
    let request = serde_json::from_value(json!({"sessionId":session,"clientMessageId":id,
        "role":"user","content":text,"preferences":{"useLongTermMemory":true,"evolutionEnabled":learn}}))
        .unwrap();
    tokio::time::timeout(
        Duration::from_secs(10),
        send_message_from_dev_http(state, request),
    )
    .await
    .unwrap_or_else(|_| panic!("timed out during isolated turn {id}"))
    .unwrap()
}

async fn wait_for_preference(state: &AppState, quote: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if crate::agent::adaptive_constraints::learned_preferences(&state.db.lock().unwrap())
                .unwrap()
                .iter()
                .any(|entry| entry.explicit && entry.ready && entry.content == quote)
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("completion review did not learn the original: {quote}"));
}

#[tokio::test]
async fn phase3_memory_journey_replays_the_foreground_responses_entry() {
    const TEST: &str = "commands::message::tests::memory_journey::phase3_memory_journey_replays_the_foreground_responses_entry";
    const PROBE: &str = "ANGELBOT_PRIVATE_PHASE3_MEMORY_REPLAY";
    const ROOT: &str = "ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR";
    if std::env::var_os(PROBE).is_none() {
        let directory = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("ANGELBOT_")
                || name.to_string_lossy().starts_with("LLM_")
            {
                child.env_remove(name);
            }
        }
        let output = child
            .args([TEST, "--exact", "--nocapture"])
            .env(ROOT, directory.path())
            .env(PROBE, "1")
            .env("NO_PROXY", "127.0.0.1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        print!("{}", String::from_utf8_lossy(&output.stdout));
        return;
    }

    let directory = std::path::PathBuf::from(std::env::var_os(ROOT).unwrap());
    let db_path = directory.join("phase3-memory.sqlite3");
    let new_state = || app_state_from_connection(crate::db::init(&db_path).unwrap());
    let state = new_state();
    migrate(&state.db.lock().unwrap()).unwrap();
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let address = server.server_addr().to_ip().unwrap();
    crate::commands::api_config::save_config_to_file(
        &crate::commands::api_config::ApiProviderConfig {
            provider: "custom".into(),
            model: "phase3-owned-offline".into(),
            base_url: format!("http://{address}/v1"),
            max_tokens: 512,
            protocol: Some(crate::llm::ModelProtocol::OpenaiResponses),
            auth_mode: crate::llm::ModelAuthMode::None,
            ..Default::default()
        },
    )
    .unwrap();
    let finish = Arc::new(AtomicBool::new(false));
    let relay = {
        let finish = finish.clone();
        thread::spawn(move || {
            let mut count = 0;
            let mut observed = Vec::new();
            while !finish.load(Ordering::Acquire) {
                let Some(mut request) = server.recv_timeout(Duration::from_millis(80)).unwrap()
                else {
                    continue;
                };
                count += 1;
                assert!(count <= 32, "unexpected provider loop");
                assert_eq!(request.url(), "/v1/responses");
                let mut payload = String::new();
                request.as_reader().read_to_string(&mut payload).unwrap();
                let payload = serde_json::from_str::<Value>(&payload).unwrap();
                let item = respond(&payload, &count.to_string(), &mut observed);
                let response = json!({"type":"response.completed","response":{
                    "id":format!("resp_{count}"),"object":"response","model":"phase3-owned-offline",
                    "status":"completed","output":[item],"usage":{"input_tokens":30,"output_tokens":5}
                }});
                request
                    .respond(
                        tiny_http::Response::from_string(format!("data: {response}\n\n"))
                            .with_header(
                                tiny_http::Header::from_bytes("Content-Type", "text/event-stream")
                                    .unwrap(),
                            ),
                    )
                    .unwrap();
            }
            (count, observed)
        })
    };

    let daily = "personal-main";
    for (id, quote) in [
        ("phase3-old", FIRST),
        ("phase3-weekend", WEEKEND),
        ("phase3-current", LATEST),
    ] {
        assert_eq!(send(&state, daily, id, quote, true).await.content, "明白。");
        wait_for_preference(&state, quote).await;
    }
    send(
        &state,
        daily,
        "phase3-temporary",
        "工作日清单只这一次改用一次性白纸。",
        false,
    )
    .await;
    let long = format!(
        "社区读书会的长记录。{}{MARKER}。{}。{TAIL}。",
        "过往核对".repeat(440),
        "目录更新".repeat(450)
    );
    assert_eq!(
        send(&state, daily, "phase3-long", &long, false)
            .await
            .content,
        "明白。"
    );
    for index in 0..5 {
        send(
            &state,
            daily,
            &format!("phase3-fill-{index}"),
            &format!(
                "这是读书会第{index}次简报。{}",
                "普通会议记录。".repeat(170)
            ),
            false,
        )
        .await;
    }
    let evidence = send(
        &state,
        daily,
        "phase3-history-question",
        RECALL_HISTORY,
        false,
    )
    .await;
    assert_eq!(evidence.content, TAIL);
    {
        let conn = state.db.lock().unwrap();
        let summaries: usize = conn.query_row("SELECT count(*) FROM context_summaries WHERE session_id=?1 AND anchor_message_id IS NOT NULL", [daily], |r|r.get(0)).unwrap();
        assert!(
            summaries > 0,
            "natural history pressure did not persist a checkpoint"
        );
        let original: String = conn
            .query_row(
                "SELECT content FROM messages WHERE id='phase3-long'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(original, long);
    }
    let workspace = directory.join("other-project");
    std::fs::create_dir(&workspace).unwrap();
    let target = crate::commands::workspace::create_project_workspace_impl(
        &state,
        workspace.to_string_lossy().into_owned(),
        Some("合成会话".into()),
        None,
        None,
    )
    .unwrap()
    .session
    .id;
    drop(state);
    let reopened = new_state();
    let current = send(
        &reopened,
        &target,
        "phase3-current-question",
        RECALL_PREFS,
        false,
    )
    .await;
    assert_eq!(current.content, ACCEPTED);
    let refused = send(
        &reopened,
        &target,
        "phase3-missing-question",
        UNKNOWN,
        false,
    )
    .await;
    assert!(refused.content.starts_with(REFUSAL));
    assert!(refused.content.contains("超出读取上限"));
    assert_eq!(refused.task_run.as_ref().unwrap().status, "needs_attention");
    finish.store(true, Ordering::Release);
    let (requests, observed) = relay.join().unwrap();
    for event in [
        "completion_review",
        "compaction",
        "cross_session",
        "ascii_index_miss",
        "original_readback",
        "cropped_budget_error",
        "insufficient_evidence",
        "completion_gate",
    ] {
        assert!(observed.contains(&event), "missing observed event: {event}");
    }
    let conn = reopened.db.lock().unwrap();
    let rows: usize = conn.query_row("SELECT count(*) FROM agent_steps WHERE call_id IN ('phase3_preferences','phase3_recall_ascii','phase3_recall_exact','phase3_read','phase3_bad_window','phase3_empty')",[], |r|r.get(0)).unwrap();
    assert_eq!(rows, 6, "tool calls must be journaled once each");
    println!(
        "PHASE3_MEMORY_JOURNEY {}",
        json!({"requests":requests,"observed":observed,"journaled_tool_calls":rows,
        "durable_answers":[evidence.content,current.content,refused.content],"synthetic_provider":true})
    );
}
