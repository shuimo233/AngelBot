//! Headless Windows acceptance of the existing desktop delegation graph.

use crate::AppState;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    os::windows::process::CommandExt,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const CREATE_NO_WINDOW: u32 = 0x08000000;

const WISH: &str = "清单填错一行就全都没了，想让导入顺手一点。帮我交给 Codex 改一下。";
const QUESTION: &str = "你希望先导入正确的行并标出哪行有错，还是保留整张清单等你改完再导入？";
const ANSWER: &str = "先导入正确的行，同时告诉我哪行填错了。";
const GOAL: &str = "Update import.cjs to keep valid rows and report 1-based invalid row numbers. Check that [3, 'bad', 5] imports [3, 5] and reports row 2.";
const BEFORE: &str = "module.exports = rows => { if (!rows.every(Number.isInteger)) throw new Error('Invalid count'); return {accepted: rows, invalid: []}; };\n";
const AFTER: &str = "module.exports = rows => ({accepted: rows.filter(Number.isInteger), invalid: rows.flatMap((value, i) => Number.isInteger(value) ? [] : [i + 1])});\n";
const CHECK: &str = "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst parse = require('./import.cjs');\ntest('retains valid rows and reports the invalid row', () => { assert.deepEqual(parse([3, 'bad', 5]), {accepted: [3, 5], invalid: [2]}); assert.deepEqual(parse([8]), {accepted: [8], invalid: []}); });\n";

fn checked(command: &mut Command) -> String {
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{command:?}: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn build_codex_double(root: &Path) -> std::path::PathBuf {
    // Use the Windows .NET compiler already used by the owned native fixture.
    let dotnet =
        std::path::PathBuf::from(std::env::var_os("WINDIR").unwrap()).join("Microsoft.NET");
    let compiler = ["Framework64", "Framework"]
        .into_iter()
        .map(|dir| dotnet.join(dir).join("v4.0.30319/csc.exe"))
        .find(|file| file.is_file())
        .expect("Windows .NET Framework C# compiler");
    let fixture_dir = root.join("cli");
    std::fs::create_dir(&fixture_dir).unwrap();
    let source = fixture_dir.join("SyntheticCodex.cs");
    let path = root.join("runtime").join("delegated").join("worktrees");
    let candidate_root = serde_json::to_string(&format!("{}\\", path.display())).unwrap();
    std::fs::write(&source, format!(r#"
using System;
using System.IO;
class SyntheticCodex {{
  static int Main() {{
    string prompt = Console.In.ReadToEnd();
    string actual = Directory.GetCurrentDirectory() + "\\";
    if (!actual.StartsWith({candidate_root}, StringComparison.OrdinalIgnoreCase)
        || !File.Exists(".git") || !prompt.Contains({goal})
        || File.ReadAllText("import.cjs") != {before}) return 4;
    File.WriteAllText("import.cjs", {after});
    Console.WriteLine("{{\"type\":\"item.completed\",\"item\":{{\"type\":\"file_change\",\"status\":\"completed\"}}}}");
    Console.WriteLine("{{\"type\":\"turn.completed\"}}");
    return 0;
  }}
}}
"#, goal = json!(GOAL), before = json!(BEFORE), after = json!(AFTER))).unwrap();
    let executable = fixture_dir.join("codex.exe");
    checked(
        Command::new(compiler)
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/nologo", "/noconfig", "/target:exe"])
            .arg(format!("/out:{}", executable.display()))
            .arg(&source),
    );
    fixture_dir
}

fn ipc(state: &AppState, name: &str, input: Value) -> Value {
    let result = crate::handle_dev_command(name, &input, state);
    assert_eq!(result["ok"], true, "{name}: {result}");
    result["data"].clone()
}

fn tool(id: &str, name: &str, arguments: Value) -> Value {
    json!({"type":"tool_calls", "calls":[{"id":id, "name":name, "arguments":arguments}]})
}

fn install_pump(state: &mut AppState) {
    let startup = crate::build_delegation_pump(
        &state.db,
        &state.cached_settings,
        state.delegated_model_factory.clone(),
    );
    assert!(
        startup.enabled,
        "isolated reviewer/producer graph must start"
    );
    state.delegation_available = true;
    state.delegation_pump = startup.pump;
}

fn remove_pump(state: &mut AppState) {
    state.delegation_pump.take().unwrap().shutdown().unwrap();
    state.delegation_available = false;
}

#[test]
#[ignore = "own Windows Codex process double; explicit headless acceptance without live credentials"]
fn rough_coding_wish_codex_review_apply_and_reopen() {
    const CHILD: &str = "ANGELBOT_DESKTOP_E2E_CODING_CODEX_TEST_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let directory = tempfile::Builder::new().prefix("cw").tempdir().unwrap();
        let root = directory.path().canonicalize().unwrap();
        let root = Path::new(&crate::commands::file::display_work_dir(&root)).to_path_buf();
        let cli = build_codex_double(&root);
        let path = std::env::join_paths(
            std::iter::once(cli).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let module = module_path!().split_once("::").unwrap().1;
        let name = format!("{module}::rough_coding_wish_codex_review_apply_and_reopen");
        let profile = root.join("profile");
        std::fs::create_dir(&profile).unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap());
        crate::child_process_env::apply_minimal_child_environment(&mut child);
        let output = child
            .creation_flags(CREATE_NO_WINDOW)
            .current_dir(&root)
            .args(["--exact", &name, "--ignored", "--nocapture"])
            .env(CHILD, "1")
            .env("PATH", path)
            .env("APPDATA", &profile)
            .env("LOCALAPPDATA", &profile)
            .env("USERPROFILE", &profile)
            .env("TEMP", &profile)
            .env("TMP", &profile)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "NUL")
            .env("ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR", &root)
            .env("ANGELBOT_DESKTOP_E2E", "1")
            .env(
                "ANGELBOT_DESKTOP_E2E_EXPLORER_SCRIPT",
                json!({"exchanges":[{
                    "host":"docs.example.test", "method":"GET", "path_and_query":"/fixture",
                    "status":200, "content_type":"text/plain", "body":"unused offline fixture"
                }]})
                .to_string(),
            )
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    let root = crate::app_data_dir();
    let fixture_cli = root.parent().unwrap().join("cli");
    let first_path = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .next()
        .unwrap();
    assert_eq!(first_path, fixture_cli);
    assert!(fixture_cli.join("codex.exe").is_file());
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let source = project.join("import.cjs");
    std::fs::write(&source, BEFORE).unwrap();
    std::fs::write(project.join("import.test.cjs"), CHECK).unwrap();
    for args in [
        &["init"][..],
        &["config", "user.name", "AngelBot Fixture"],
        &["config", "user.email", "fixture@example.invalid"],
        &["config", "core.autocrlf", "false"],
        &["add", "--", "import.cjs", "import.test.cjs"],
        &["commit", "-m", "Fixture baseline"],
    ] {
        checked(Command::new("git").current_dir(&project).args(args));
    }
    let database = root.join("wish.db");
    let reopen = || {
        let mut state = crate::tests::test_app_state();
        state.db = Arc::new(Mutex::new(Connection::open(&database).unwrap()));
        state
    };
    let mut state = reopen();
    crate::db::migrate(&state.db.lock().unwrap()).unwrap();
    let workspace = crate::commands::workspace::create_project_workspace_impl(
        &state,
        project.to_string_lossy().into_owned(),
        None,
        None,
        None,
    )
    .unwrap();
    let session = workspace.session.id;
    crate::commands::message::set_agent_execution_permission_impl(&state, "full_access").unwrap();
    install_pump(&mut state);

    let send = |state: &AppState, content: &str| {
        ipc(
            state,
            "send_message",
            json!({"req":{"sessionId":session,"role":"user","content":content}}),
        )
    };
    let approve = |state: &AppState, message_id: &Value, call_id: &str| {
        let result = ipc(
            state,
            "resolve_agent_confirmation",
            json!({"req":{"sessionId":session,"messageId":message_id,"callId":call_id,"decision":"approved"}}),
        );
        assert_eq!(result["success"], true, "{result}");
        result
    };
    let mut script = vec![
        tool("read-import", "read_file", json!({"path":"import.cjs"})),
        json!({"type":"text", "text":QUESTION, "expectUserContentIncludes":[WISH]}),
        tool(
            "delegate-import",
            "delegate_codex_change",
            json!({"goal":GOAL}),
        ),
        json!({"type":"text", "text":"已提交候选修改任务，等待独立审校。", "expectUserContentIncludes":[WISH, ANSWER]}),
    ];
    const SCRIPT: &str = "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT";
    std::env::set_var(SCRIPT, json!(script).to_string());
    let question = send(&state, WISH);
    assert_eq!(question["content"], QUESTION);
    assert_eq!(question["toolResults"][0]["success"], true);
    let request = send(&state, ANSWER);
    assert_eq!(
        request["toolResults"][0]["confirmationStatus"], "pending",
        "{request}"
    );
    let count = |state: &AppState, table: &str| {
        state
            .db
            .lock()
            .unwrap()
            .query_row::<u32, _, _>(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    };
    assert_eq!(count(&state, "delegations"), 0);
    let issued = approve(&state, &request["id"], "delegate-import");
    assert!(
        issued["output"].as_str().unwrap().contains("codex_cli"),
        "{issued}"
    );

    let cutoff = Instant::now() + Duration::from_secs(20);
    let delivery_id = loop {
        let result = state.db.lock().unwrap().query_row(
            "SELECT j.delivery_id, j.status, j.reviewer_attempt_id IS NOT NULL AND j.reviewer_attempt_id != j.implementation_attempt_id, h.status
             FROM delegation_review_jobs j LEFT JOIN delegation_change_handoffs h ON h.delivery_id=j.delivery_id",
            [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, bool>(2)?, row.get::<_, Option<String>>(3)?)),
        ).optional().unwrap();
        if let Some((delivery_id, status, independent, handoff)) = result {
            if status == "passed" && handoff.as_deref() == Some("ready") {
                assert!(independent);
                break delivery_id;
            }
            assert!(
                !matches!(status.as_str(), "failed" | "needs_decision")
                    && handoff.as_deref() != Some("needs_decision"),
                "review={status}, handoff={handoff:?}"
            );
        }
        assert!(
            Instant::now() < cutoff,
            "Codex double did not deliver an independently reviewed candidate"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(std::fs::read_to_string(&source).unwrap(), BEFORE);
    assert_eq!(count(&state, "delegation_materialization_receipts"), 0);

    script.extend([
        tool("apply-import", "materialize_delegated_change", json!({"delivery_id":delivery_id})),
        tool("verify-import", "run_project_command", json!({"command":"node","args":["--test","import.test.cjs"]})),
        json!({"type":"text", "text":"已应用候选改动并通过导入测试。", "expectUserContentIncludes":[WISH, ANSWER]}),
    ]);
    std::env::set_var(SCRIPT, json!(script).to_string());
    let apply = send(&state, "请应用已经审校通过的修改，并运行项目里的导入测试。");
    assert_eq!(apply["toolResults"][0]["callId"], "apply-import", "{apply}");
    assert_eq!(
        apply["toolResults"][0]["confirmationStatus"], "pending",
        "{apply}"
    );
    remove_pump(&mut state);
    drop(state);

    let mut state = reopen();
    install_pump(&mut state);
    let history = ipc(&state, "get_messages", json!({"sessionId":session}));
    let pending = history
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["id"] == apply["id"])
        .unwrap();
    assert_eq!(
        pending["toolResults"][0]["confirmationStatus"], "pending",
        "{pending}"
    );
    assert_eq!(std::fs::read_to_string(&source).unwrap(), BEFORE);
    approve(&state, &apply["id"], "apply-import");
    assert_eq!(std::fs::read_to_string(&source).unwrap(), AFTER);
    remove_pump(&mut state);
    drop(state);

    let state = reopen();
    let history = ipc(&state, "get_messages", json!({"sessionId":session}));
    let delivered = history.as_array().unwrap().last().unwrap();
    assert_eq!(
        delivered["content"], "已应用候选改动并通过导入测试。",
        "{history}"
    );
    assert_eq!(delivered["taskRun"]["status"], "completed", "{delivered}");
    assert!(
        delivered["toolResults"]
            .as_array()
            .unwrap()
            .iter()
            .any(|receipt| {
                receipt["callId"] == "verify-import"
                    && receipt["success"] == true
                    && receipt["output"]
                        .as_str()
                        .unwrap()
                        .contains("retains valid rows and reports the invalid row")
            }),
        "{delivered}"
    );
    assert_eq!(count(&state, "delegations"), 1);
    assert_eq!(count(&state, "delegation_materialization_receipts"), 1);
    let receipt: String = state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT status FROM delegation_materialization_receipts",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(receipt, "applied");
    assert_eq!(std::fs::read_to_string(source).unwrap(), AFTER);
    assert_eq!(
        std::fs::read_to_string(project.join("import.test.cjs")).unwrap(),
        CHECK
    );
}
