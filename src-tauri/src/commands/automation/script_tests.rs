use super::{
    create_automation_impl, execute_owned_automation, execute_script_command,
    get_automation_dashboard_with_requests, get_automation_runs_impl, get_automations_impl,
    run_automation_now_with_events_impl, script_admission, script_command,
    stop_automation_run_impl, AutomationRunRequest, ScriptRunResult, MAX_CAPTURED_OUTPUT_BYTES,
};
use std::{
    fs,
    path::Path,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

fn open_script_state(database: &Path) -> crate::AppState {
    let connection = crate::db::init(database).unwrap();
    crate::db::migrate(&connection).unwrap();
    crate::tests::test_app_state_with_connection(connection)
}

fn run_node_script(source: &str, args: &[String], timeout_seconds: u64) -> ScriptRunResult {
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("fixture.cjs");
    fs::write(&script, source).unwrap();
    let command = script_command(&script, args, directory.path()).unwrap();
    execute_script_command(command, timeout_seconds, &|| false).unwrap()
}

#[test]
fn daily_script_manual_request_writes_one_result_across_database_reopen() {
    let directory = tempfile::tempdir().unwrap();
    let database = directory.path().join("data.db");
    let source = directory.path().join("daily-report.cjs");
    let input = directory.path().join("orders.json");
    let output = directory.path().join("daily-report.jsonl");
    fs::write(&input, "[12,9,4]").unwrap();
    fs::write(
        &source,
        "const fs = require('node:fs');\n\
         const [input, output] = process.argv.slice(2);\n\
         const orders = JSON.parse(fs.readFileSync(input, 'utf8'));\n\
         const report = { orders: orders.length, total: orders.reduce((sum, value) => sum + value, 0) };\n\
         fs.appendFileSync(output, JSON.stringify(report) + '\\n');\n\
         console.log('Daily report saved');",
    )
    .unwrap();
    let state = open_script_state(&database);
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('work_directory',?1,1)",
            [directory.path().to_string_lossy().as_ref()],
        )
        .unwrap();
    let automation = create_automation_impl(
        &state,
        "Daily order report".into(),
        String::new(),
        "schedule".into(),
        "每天 09:00".into(),
        String::new(),
        Some("script".into()),
        None,
        Some(source.to_string_lossy().into_owned()),
        Some(vec![
            input.to_string_lossy().into_owned(),
            output.to_string_lossy().into_owned(),
        ]),
        None,
        Some(30),
        Default::default(),
    )
    .unwrap();
    assert!(automation.enabled && automation.next_run_at.is_some());
    assert!(!output.exists());
    let request = AutomationRunRequest {
        automation_id: automation.id.clone(),
        run_id: "a509f7f8-846e-43c2-9cef-39bfd9a430e1".into(),
    };
    let requests = std::slice::from_ref(&request);
    assert!(get_automation_dashboard_with_requests(&state, requests)
        .unwrap()
        .accepted_requests
        .is_empty());

    let run = |state: &crate::AppState| {
        run_automation_now_with_events_impl(
            state,
            &automation.id,
            Some(&request.run_id),
            None,
            None,
            &|| {},
            &|_| {},
        )
        .unwrap();
    };
    let check_result = |state: &crate::AppState| {
        let result = fs::read_to_string(&output).unwrap();
        assert_eq!(result, "{\"orders\":3,\"total\":25}\n");
        let runs = get_automation_runs_impl(state, &automation.id).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].id, request.run_id);
        assert_eq!(runs[0].status, "completed");
        assert_eq!(runs[0].exit_code, Some(0));
        assert_eq!(runs[0].output.as_deref(), Some("Daily report saved"));
        let dashboard = get_automation_dashboard_with_requests(state, requests).unwrap();
        let [accepted] = dashboard.accepted_requests.as_slice() else {
            panic!("expected exactly one accepted request");
        };
        assert_eq!(accepted.automation_id, automation.id);
        assert_eq!(accepted.run_id, request.run_id);
        let [item] = dashboard.items.as_slice() else {
            panic!("expected exactly one automation");
        };
        assert_eq!(item.latest_run.as_ref().unwrap().id, request.run_id);
        assert_eq!(item.automation.next_run_at, automation.next_run_at);
        (result, runs, dashboard)
    };
    run(&state);
    check_result(&state);
    run(&state);
    check_result(&state);

    drop(state);
    let reopened = open_script_state(&database);
    check_result(&reopened);
    run(&reopened);
    let (result, runs, dashboard) = check_result(&reopened);
    println!(
        "daily_script_receipt={}",
        serde_json::json!({ "result": result, "runs": runs, "dashboard": dashboard })
    );
}

#[test]
fn daily_script_reopen_records_the_miss_and_runs_the_current_occurrence_once() {
    use super::{next_run_at, run_due_automations_impl, DAILY_OWNED_GRACE_SECONDS};

    let directory = tempfile::tempdir().unwrap();
    let database = directory.path().join("data.db");
    let source = directory.path().join("scheduled.cjs");
    let output = directory.path().join("runs.txt");
    fs::write(
        &source,
        "require('node:fs').appendFileSync(process.argv[2], 'ran\\n'); console.log('saved');",
    )
    .unwrap();
    let state = open_script_state(&database);
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('work_directory',?1,1)",
            [directory.path().to_string_lossy().as_ref()],
        )
        .unwrap();
    let time = "每天 09:00";
    let automation = create_automation_impl(
        &state,
        "Scheduled script".into(),
        String::new(),
        "schedule".into(),
        time.into(),
        String::new(),
        Some("script".into()),
        None,
        Some(source.to_string_lossy().into_owned()),
        Some(vec![output.to_string_lossy().into_owned()]),
        None,
        Some(30),
        Default::default(),
    )
    .unwrap();
    let missed = automation.next_run_at.unwrap();
    let due = next_run_at("schedule", time, missed).unwrap();
    assert_eq!(run_due_automations_impl(&state, missed - 1).unwrap(), 0);
    assert!(!output.exists());
    drop(state);

    // The host is unavailable through the first slot and starts observing
    // time again just before the next day's grace period ends. Two scans can
    // contend for the same SQLite schedule, but only one child may run.
    let now = due + DAILY_OWNED_GRACE_SECONDS - 60;
    let first = open_script_state(&database);
    let second = open_script_state(&database);
    let barrier = std::sync::Barrier::new(2);
    let count = thread::scope(|scope| {
        let a = scope.spawn(|| {
            barrier.wait();
            run_due_automations_impl(&first, now).unwrap()
        });
        let b = scope.spawn(|| {
            barrier.wait();
            run_due_automations_impl(&second, now).unwrap()
        });
        a.join().unwrap() + b.join().unwrap()
    });
    assert_eq!(count, 2);
    assert_eq!(fs::read_to_string(&output).unwrap(), "ran\n");
    drop(first);
    drop(second);

    let reopened = open_script_state(&database);
    assert_eq!(run_due_automations_impl(&reopened, now + 1).unwrap(), 0);
    assert_eq!(fs::read_to_string(&output).unwrap(), "ran\n");
    let mut runs = get_automation_runs_impl(&reopened, &automation.id).unwrap();
    runs.sort_by_key(|run| run.scheduled_at);
    let [previous, current] = runs.as_slice() else {
        panic!("expected two different occurrences")
    };
    assert_eq!(
        (previous.scheduled_at, previous.status.as_str()),
        (Some(missed), "missed")
    );
    assert_eq!(
        (current.scheduled_at, current.status.as_str()),
        (Some(due), "completed")
    );
    assert_eq!(current.exit_code, Some(0));
    assert_eq!(current.output.as_deref(), Some("saved"));
    assert_eq!(
        get_automations_impl(&reopened).unwrap()[0].next_run_at,
        next_run_at("schedule", time, now)
    );
}

#[test]
fn script_exit_and_stream_identity_are_preserved() {
    // Closing stderr before stdout used to make the anonymous mpsc messages
    // switch their labels depending on reader completion order.
    let result = run_node_script(
        "const fs = require('fs'); fs.writeSync(2, 'early error'); fs.closeSync(2); \
         setTimeout(() => fs.writeSync(1, 'late output'), 100);",
        &[],
        30,
    );
    assert_eq!(result.status, "completed");
    assert_eq!(result.exit_code, Some(0));
    assert_eq!(result.summary, "脚本执行完成");
    assert_eq!(result.output, "late output\n[stderr]\nearly error");

    let failed = run_node_script("process.exitCode = 7; console.error('failed');", &[], 30);
    assert_eq!(failed.status, "failed");
    assert_eq!(failed.exit_code, Some(7));
    assert_eq!(failed.output, "[stderr]\nfailed");
}

#[test]
fn output_flood_is_bounded_per_stream_and_fully_drained() {
    let result = run_node_script(
        "const fs = require('fs'); fs.writeSync(1, Buffer.alloc(2 * 1024 * 1024, 'O')); \
         fs.writeSync(2, Buffer.alloc(2 * 1024 * 1024, 'E'));",
        &[],
        30,
    );
    assert_eq!(result.status, "completed");
    assert_eq!(
        result.output.matches('O').count(),
        MAX_CAPTURED_OUTPUT_BYTES
    );
    assert_eq!(
        result.output.matches('E').count(),
        MAX_CAPTURED_OUTPUT_BYTES
    );
    assert!(result.output.contains("[stdout 输出已截断]\n[stderr]\n"));
    assert!(result.output.ends_with("[stderr 输出已截断]"));
    assert!(result.output.len() <= 2 * MAX_CAPTURED_OUTPUT_BYTES + 128);
}

#[test]
fn script_timeout_stops_before_joining_output_readers() {
    let started = Instant::now();
    let result = run_node_script(
        "process.stdout.write('running'); setInterval(() => {}, 1000);",
        &[],
        1,
    );
    assert_eq!(result.status, "timed_out");
    // Interpreter readiness is not a promise: a cold host can legitimately
    // time out before its first output. Only termination is the contract here.
    assert!(started.elapsed().as_secs() < 30);

    #[cfg(windows)]
    {
        // Cross the real owned-process seam: the child holds both output handles,
        // so returning from Stop requires reclaiming descendants before drain.
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("stop-fixture.cjs");
        let ready = directory.path().join("child-ready");
        fs::write(&script, "const {spawn}=require('child_process'); \
        spawn(process.execPath, ['-e', \
        \"const fs=require('fs'); fs.writeSync(1,'child-ready'); fs.writeFileSync(process.argv[1], 'ready'); setInterval(()=>{},1000);\", \
        process.argv[2]], {stdio:'inherit',windowsHide:true}); setInterval(()=>{},1000);").unwrap();
        let state = Arc::new(crate::tests::test_app_state());
        {
            let mut conn = state.db.lock().unwrap();
            *conn = rusqlite::Connection::open(directory.path().join("data.db")).unwrap();
            crate::db::migrate(&conn).unwrap();
            conn.execute(
            "INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('work_directory',?1,1)",
            [directory.path().to_string_lossy().as_ref()],
        )
        .unwrap();
        }
        let automation = create_automation_impl(
            &state,
            "Owned stop fixture".into(),
            String::new(),
            "schedule".into(),
            "每天 09:00".into(),
            String::new(),
            Some("script".into()),
            None,
            Some(script.to_string_lossy().into_owned()),
            Some(vec![ready.to_string_lossy().into_owned()]),
            None,
            Some(30),
            Default::default(),
        )
        .unwrap();
        let script_admission::Admission::Started(ticket) = script_admission::admit(
            &state,
            &automation.id,
            script_admission::Origin::Manual,
            15,
            &|| {},
        )
        .unwrap() else {
            panic!("expected live script ticket");
        };
        let run_id = ticket.run_id.clone();
        let worker_state = state.clone();
        let worker = thread::spawn(move || {
            script_admission::execute_ticket(
                &worker_state,
                ticket,
                &|| {},
                &|_| {},
                &execute_owned_automation,
            )
        });
        let started = Instant::now();
        while !ready.is_file()
            && !worker.is_finished()
            && started.elapsed() < Duration::from_secs(15)
        {
            thread::sleep(Duration::from_millis(20));
        }
        let child_started = ready.is_file();
        let stopped = stop_automation_run_impl(&state, &automation.id, &run_id);
        worker.join().unwrap().unwrap();
        assert!(
            stopped.is_ok(),
            "fixture stop failed: {stopped:?}; owned receipts: {:?}",
            get_automation_runs_impl(&state, &automation.id).unwrap()
        );
        assert!(
            child_started,
            "owned child must start before requesting Stop"
        );
        assert!(started.elapsed() < Duration::from_secs(25));
        let runs = get_automation_runs_impl(&state, &automation.id).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].id, run_id);
        assert_eq!(runs[0].status, "cancelled");
        assert!(runs[0].stop_control.is_none());
        assert!(runs[0].output.as_deref().unwrap().contains("child-ready"));
        let saved = get_automations_impl(&state).unwrap().remove(0);
        assert!(saved.enabled);
        assert_eq!(saved.next_run_at, automation.next_run_at);
    }
}

#[test]
fn direct_script_arguments_are_literal_and_child_environment_is_minimal() {
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("fixture.cjs");
    fs::write(
        &script,
        "console.log(JSON.stringify({args: process.argv.slice(2), \
         secret: process.env.ANGELBOT_MODEL_TEST_SECRET ?? null}));",
    )
    .unwrap();
    let args = vec![
        "one two".to_string(),
        "& literal".to_string(),
        "%PATH%".to_string(),
        "\"quoted\"".to_string(),
        "!literal!".to_string(),
        r"\\?\C:\keep literal".to_string(),
    ];
    let script = fs::canonicalize(script).unwrap();
    let working_dir = fs::canonicalize(directory.path()).unwrap();
    let mut command = script_command(&script, &args, &working_dir).unwrap();
    // A synthetic credential on this Command avoids mutating the global test
    // environment or reading any real user's model credentials.
    command.env("ANGELBOT_MODEL_TEST_SECRET", "must-not-leak");
    let result = execute_script_command(command, 30, &|| false).unwrap();
    assert_eq!(result.status, "completed");
    let output: serde_json::Value = serde_json::from_str(&result.output).unwrap();
    assert_eq!(output["args"], serde_json::json!(args));
    assert!(output["secret"].is_null());
}

#[test]
fn batch_support_rejects_shell_text_without_removing_literal_arguments() {
    for extension in ["cmd", "bat"] {
        let script = format!("literal.{extension}");
        let args = vec!["--mode".to_string(), "game name".to_string()];
        let command = script_command(Path::new(&script), &args, Path::new(".")).unwrap();
        assert_eq!(command.get_program(), "cmd");
        for argument in [
            "a&b", "a|b", "a>b", "a<b", "a^b", "a(b)", "%PATH%", "!PATH!", "\"a\"", "a\nb", "a\rb",
            "a\tb",
        ] {
            assert!(
                script_command(Path::new(&script), &[argument.to_string()], Path::new("."))
                    .is_err(),
                "accepted batch shell text: {argument:?}"
            );
        }
        assert!(script_command(
            Path::new(&format!("unsafe%path.{extension}")),
            &[],
            Path::new(".")
        )
        .is_err());
    }
    assert!(script_command(
        Path::new("literal.cjs"),
        &["a\0b".to_string()],
        Path::new(".")
    )
    .is_err());
}

#[test]
fn invalid_script_definition_is_rejected_before_persistence() {
    let directory = tempfile::tempdir().unwrap();
    let state = crate::tests::test_app_state();
    {
        let mut connection = state.db.lock().unwrap();
        *connection = rusqlite::Connection::open(directory.path().join("data.db")).unwrap();
        crate::db::migrate(&connection).unwrap();
        connection
            .execute(
                "INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('work_directory',?1,1)",
                [directory.path().to_string_lossy().as_ref()],
            )
            .unwrap();
    }
    for (filename, arguments) in [
        ("unsupported.exe", vec![]),
        ("unsafe.cmd", vec!["& unexpected".to_string()]),
    ] {
        let script = directory.path().join(filename);
        fs::write(&script, "must not execute").unwrap();
        let result = create_automation_impl(
            &state,
            "Invalid script".to_string(),
            String::new(),
            "schedule".to_string(),
            "每天 09:00".to_string(),
            String::new(),
            Some("script".to_string()),
            None,
            Some(script.to_string_lossy().into_owned()),
            Some(arguments),
            None,
            None,
            Default::default(),
        );
        assert!(result.is_err(), "persisted invalid script: {filename}");
    }
    let count: i64 = state
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM automations", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
    let oversized = directory.path().join("oversized.py");
    fs::File::create(&oversized)
        .unwrap()
        .set_len(16 * 1024 * 1024 + 1)
        .unwrap();
    assert!(create_automation_impl(
        &state,
        "Too large".into(),
        String::new(),
        "schedule".into(),
        "每天 09:00".into(),
        String::new(),
        Some("script".into()),
        None,
        Some(oversized.to_string_lossy().into_owned()),
        None,
        None,
        None,
        Default::default(),
    )
    .unwrap_err()
    .contains("16 MiB"));
    assert_eq!(
        fs::read_dir(directory.path().join("automation-scripts"))
            .unwrap()
            .count(),
        0,
        "invalid argv must not leave imported copies"
    );
}

#[test]
fn arbitrary_source_is_copied_transactionally_executed_and_cleaned_without_touching_source() {
    let profile = tempfile::tempdir().unwrap();
    let alias = profile.path().join("alias");
    fs::create_dir(&alias).unwrap();
    let profile_root = alias.join("..");
    let external = tempfile::tempdir().unwrap();
    let source = external.path().join("独立 routine.cjs");
    fs::write(&source, "console.log('imported-copy-canary')").unwrap();
    let state = crate::tests::test_app_state();
    {
        let mut conn = state.db.lock().unwrap();
        *conn = rusqlite::Connection::open(profile_root.join("data.db")).unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('work_directory',?1,1)",
            [profile_root.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.execute_batch("CREATE TRIGGER reject_import BEFORE INSERT ON automations BEGIN SELECT RAISE(FAIL,'fixture rejected insert'); END;").unwrap();
    }
    let create = || {
        create_automation_impl(
            &state,
            "Imported script".into(),
            String::new(),
            "schedule".into(),
            "每天 09:00".into(),
            "explicit copy".into(),
            Some("script".into()),
            None,
            Some(source.to_string_lossy().into_owned()),
            Some(vec![]),
            None,
            Some(30),
            Default::default(),
        )
    };
    assert!(create().is_err());
    // Stored script paths use canonical, display-form paths, not TEMP aliases.
    let owned_root = std::path::PathBuf::from(crate::commands::file::display_work_dir(
        &fs::canonicalize(profile_root.join("automation-scripts")).unwrap(),
    ));
    assert_eq!(
        fs::read_dir(&owned_root).unwrap().count(),
        0,
        "DB failure must roll back the copy"
    );
    state
        .db
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_import")
        .unwrap();
    let automation = create().unwrap();
    let copy = Path::new(automation.script_path.as_deref().unwrap());
    assert!(copy.starts_with(&owned_root));
    assert_ne!(copy, source);
    assert_eq!(fs::read(copy).unwrap(), fs::read(&source).unwrap());
    assert_eq!(
        get_automation_runs_impl(&state, &automation.id)
            .unwrap()
            .len(),
        0,
        "creating a copy must not run it"
    );
    assert!(
        super::validate_script_path(&state, &source.to_string_lossy(), None).is_err(),
        "runtime never gains arbitrary path execution"
    );
    fs::write(&source, "throw new Error('source-must-not-run')").unwrap();
    super::run_automation_now_impl(&state, &automation.id).unwrap();
    let runs = get_automation_runs_impl(&state, &automation.id).unwrap();
    assert_eq!(runs.len(), 1);
    let result = &runs[0];
    assert_eq!(result.status, "completed");
    assert_eq!(result.output.as_deref(), Some("imported-copy-canary"));
    // A managed path cannot fall back to legacy scope after directory replacement.
    let original_directory = copy.parent().unwrap();
    let retained = profile.path().join("retained-copy");
    let redirected = profile.path().join("legacy-directory");
    fs::create_dir(&redirected).unwrap();
    fs::write(redirected.join(copy.file_name().unwrap()), "must not run").unwrap();
    fs::rename(original_directory, &retained).unwrap();
    crate::tests::create_test_directory_link(original_directory, &redirected);
    let redirected_result = super::validate_script_path(&state, &copy.to_string_lossy(), None);
    #[cfg(windows)]
    fs::remove_dir(original_directory).unwrap();
    #[cfg(unix)]
    fs::remove_file(original_directory).unwrap();
    fs::rename(&retained, original_directory).unwrap();
    assert!(
        redirected_result.is_err(),
        "an imported copy must never resolve back into the legacy work directory"
    );
    super::delete_automation_impl(&state, &automation.id).unwrap();
    assert!(!copy.exists());
    assert_eq!(
        fs::read_to_string(&source).unwrap(),
        "throw new Error('source-must-not-run')"
    );
    assert_eq!(fs::read_dir(&owned_root).unwrap().count(), 0);
    let second = create().unwrap();
    let second_copy = Path::new(second.script_path.as_deref().unwrap());
    let second_directory = second_copy.parent().unwrap();
    let retained_second = profile.path().join("retained-second-copy");
    let other_directory = owned_root.join("script-other");
    fs::create_dir(&other_directory).unwrap();
    let other_file = other_directory.join(second_copy.file_name().unwrap());
    fs::write(&other_file, "another-task-canary").unwrap();
    fs::rename(second_directory, &retained_second).unwrap();
    crate::tests::create_test_directory_link(second_directory, &other_directory);
    let deletion = super::delete_automation_impl(&state, &second.id);
    #[cfg(windows)]
    fs::remove_dir(second_directory).unwrap();
    #[cfg(unix)]
    fs::remove_file(second_directory).unwrap();
    fs::rename(&retained_second, second_directory).unwrap();
    assert!(deletion.unwrap_err().contains("重定向"));
    assert_eq!(
        fs::read_to_string(&other_file).unwrap(),
        "another-task-canary"
    );
    super::script_store::remove_unreferenced(
        &state.db.lock().unwrap(),
        second.script_path.as_deref().unwrap(),
    )
    .unwrap();
}

#[cfg(windows)]
#[test]
fn literal_batch_arguments_and_paths_with_spaces_still_execute() {
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("literal routine.cmd");
    fs::write(
        &script,
        "@echo off\r\necho %~1\r\necho %~2\r\nexit /b 0\r\n",
    )
    .unwrap();
    let script = fs::canonicalize(script).unwrap();
    let working_dir = fs::canonicalize(directory.path()).unwrap();
    let command = script_command(
        &script,
        &["game name".to_string(), r"C:\some path\".to_string()],
        &working_dir,
    )
    .unwrap();
    let result = execute_script_command(command, 30, &|| false).unwrap();
    assert_eq!(result.status, "completed", "{}", result.output);
    assert_eq!(result.output, "game name\r\nC:\\some path\\");
}

#[cfg(windows)]
#[test]
fn launcher_exit_cleans_owned_descendants_that_hold_output_pipes() {
    let started = Instant::now();
    let result = run_node_script(
        "const {spawn} = require('child_process'); \
         const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], \
         {stdio: 'inherit', windowsHide: true}); child.unref(); process.stdout.write('launcher');",
        &[],
        30,
    );
    assert_eq!(result.status, "completed");
    assert_eq!(result.output, "launcher");
    assert!(started.elapsed().as_secs() < 30);
}
