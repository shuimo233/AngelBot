use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc,
};

fn setup() -> Arc<AppState> {
    let state = Arc::new(crate::tests::test_app_state());
    {
        let conn = state.db.lock().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO automations(id,title,prompt,trigger_kind,trigger_value,enabled,permission_summary,
             executor_kind,script_args,timeout_seconds,next_run_at,created_at,updated_at)
             VALUES('script','Script','','schedule','每天 09:00',1,'','script','[]',300,10,1,1)", [],
        ).unwrap();
    }
    state
}

fn completed(_: &AppState, _: &Automation) -> ScriptRunResult {
    ScriptRunResult {
        status: "completed",
        summary: "脚本执行完成".into(),
        exit_code: Some(0),
        output: "fixture".into(),
        supervisor_input_id: None,
        maa_tasks: None,
    }
}

#[test]
fn startup_uses_owned_execution_once_and_does_not_replay_on_manual_relaunch() {
    let state = setup();
    {
        let mut conn = state.db.lock().unwrap();
        conn.execute("UPDATE automations SET trigger_kind='startup',trigger_value='登录 Windows 后',next_run_at=NULL WHERE id='script'", []).unwrap();
        assert!(
            super::super::definition_next_run_at(&conn, "startup", "登录 Windows 后", 10).is_err()
        );
        conn.execute("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('autostart_enabled','true',1),('autostart_launch_args',?1,1)", [crate::commands::settings::AUTOSTART_ARGUMENT]).unwrap();
        assert_eq!(
            super::super::definition_next_run_at(&conn, "startup", "登录 Windows 后", 10).unwrap(),
            None
        );
        super::super::prepare_startup_automations(&mut conn, false, 10).unwrap();
    }
    assert!(!execute(&state, Origin::Scheduled(10), 10).unwrap());
    {
        let mut conn = state.db.lock().unwrap();
        super::super::prepare_startup_automations(&mut conn, true, 15).unwrap();
        assert_eq!(
            super::super::claim_due_automations(&mut conn, 15)
                .unwrap()
                .len(),
            1
        );
    }
    assert!(execute(&state, Origin::Scheduled(15), 15).unwrap());
    assert_eq!(next(&state), None);
    assert!(!execute(&state, Origin::Scheduled(15), 16).unwrap());
    {
        let mut conn = state.db.lock().unwrap();
        super::super::prepare_startup_automations(&mut conn, false, 20).unwrap();
    }
    assert!(!execute(&state, Origin::Scheduled(20), 20).unwrap());
    {
        let mut conn = state.db.lock().unwrap();
        // A distinct login is a new event. Pause still prevents it.
        super::super::prepare_startup_automations(&mut conn, true, 30).unwrap();
        assert_eq!(next_run_at("startup", "登录 Windows 后", 30), None);
        conn.execute("UPDATE automations SET enabled=0 WHERE id='script'", [])
            .unwrap();
        super::super::prepare_startup_automations(&mut conn, true, 40).unwrap();
    }
    assert!(!execute(&state, Origin::Scheduled(40), 40).unwrap());
    assert_eq!(
        state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn restore_automation_schedule_leaves_startup_unarmed_until_next_login() {
    let state = setup();
    let Admission::Started(ticket) = admit(&state, "script", Origin::Manual, 15, &|| {}).unwrap()
    else {
        panic!("expected a running receipt");
    };
    let run_id = ticket.run_id.clone();
    drop(ticket);
    record_uncertain_owned_dispatch(&state, "script", &run_id, 16).unwrap();
    {
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE automations SET trigger_kind='once',trigger_value='2099-01-01T08:00:00Z' WHERE id='script'", []).unwrap();
    }
    assert!(restore_automation_schedule_impl(&state, "script", &run_id).is_err());
    {
        let conn = state.db.lock().unwrap();
        conn.execute("UPDATE automations SET trigger_kind='startup',trigger_value='登录 Windows 后' WHERE id='script'", []).unwrap();
    }
    assert!(restore_automation_schedule_impl(&state, "script", &run_id).is_err());
    {
        let conn = state.db.lock().unwrap();
        conn.execute("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('autostart_enabled','true',1),('autostart_launch_args',?1,1)", [crate::commands::settings::AUTOSTART_ARGUMENT]).unwrap();
    }
    restore_automation_schedule_impl(&state, "script", &run_id).unwrap();
    assert_eq!(next(&state), None);
    assert_eq!(owner(&state), None);
    {
        let mut conn = state.db.lock().unwrap();
        prepare_startup_automations(&mut conn, false, 20).unwrap();
    }
    assert!(!execute(&state, Origin::Scheduled(20), 20).unwrap());
    {
        let mut conn = state.db.lock().unwrap();
        prepare_startup_automations(&mut conn, true, 25).unwrap();
    }
    assert!(execute(&state, Origin::Scheduled(25), 25).unwrap());
    let runs = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].status, "completed");
    assert_eq!(runs[1].status, "attention_required");
    assert!(runs[1].owner_reviewed_at.is_some());
}

fn execute(state: &AppState, origin: Origin<'_>, now: i64) -> Result<bool, String> {
    run(state, "script", origin, now, &|| {}, &completed)
}

#[test]
fn manual_request_receipt_is_persisted_before_launch_and_duplicate_cannot_relaunch() {
    let state = setup();
    let run_id = "a509f7f8-846e-43c2-9cef-39bfd9a430e1";
    let origin = Origin::ManualRequest {
        run_id,
        expected_unknown_run_id: None,
    };
    let Admission::Started(ticket) = admit(&state, "script", origin, 15, &|| {}).unwrap() else {
        panic!("expected the first request to claim execution");
    };
    assert_eq!(ticket.run_id, run_id);
    assert!(matches!(
        admit(&state, "script", origin, 16, &|| {}).unwrap(),
        Admission::Consumed
    ));
    execute_ticket(
        &state,
        ticket,
        &|| {},
        &|_| {},
        &|state, automation, _, _| completed(state, automation),
    )
    .unwrap();
    assert!(matches!(
        admit(&state, "script", origin, 17, &|| {}).unwrap(),
        Admission::Consumed
    ));
    let conn = state.db.lock().unwrap();
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn confirmed_restart_requires_the_same_effective_unreviewed_unknown_receipt() {
    let state = setup();
    {
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO automation_runs(id,automation_id,status,summary,started_at)
             VALUES ('unknown','script','attention_required','等待核对',1),
                    ('different','script','completed','另一轮已结束',2),
                    ('skipped','script','skipped','本次未执行',3);",
        )
        .unwrap();
    }
    let request = Origin::ManualRequest {
        run_id: "confirmed-restart",
        expected_unknown_run_id: Some("unknown"),
    };
    assert!(
        matches!(admit(&state, "script", request, 15, &|| {}), Err(error) if error == UNKNOWN_RUN_CHANGED)
    );
    {
        let conn = state.db.lock().unwrap();
        conn.execute("DELETE FROM automation_runs WHERE id='different'", [])
            .unwrap();
        conn.execute(
            "UPDATE automation_runs SET owner_reviewed_at=4 WHERE id='unknown'",
            [],
        )
        .unwrap();
    }
    assert!(
        matches!(admit(&state, "script", request, 16, &|| {}), Err(error) if error == UNKNOWN_RUN_CHANGED)
    );
    {
        let conn = state.db.lock().unwrap();
        assert!(!manual_run_exists(&conn, "script", "confirmed-restart").unwrap());
        conn.execute(
            "UPDATE automation_runs SET owner_reviewed_at=NULL WHERE id='unknown'",
            [],
        )
        .unwrap();
    }
    let Admission::Started(ticket) = admit(&state, "script", request, 17, &|| {}).unwrap() else {
        panic!("expected the exact confirmed unknown receipt to admit one run");
    };
    assert_eq!(ticket.run_id, "confirmed-restart");
    execute_ticket(
        &state,
        ticket,
        &|| {},
        &|_| {},
        &|state, automation, _, _| completed(state, automation),
    )
    .unwrap();
    assert!(matches!(
        admit(&state, "script", request, 18, &|| {}).unwrap(),
        Admission::Consumed
    ));
    let outdated = Origin::ManualRequest {
        run_id: "another-request",
        expected_unknown_run_id: Some("unknown"),
    };
    assert!(
        matches!(admit(&state, "script", outdated, 18, &|| {}), Err(error) if error == UNKNOWN_RUN_CHANGED)
    );
    let conn = state.db.lock().unwrap();
    assert!(!manual_run_exists(&conn, "script", "another-request").unwrap());
}

#[test]
fn invalid_saved_process_config_rejects_manual_runs_and_pauses_only_affected_schedules() {
    let state = setup();
    {
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE automations SET script_args='[1]' WHERE id='script'",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO automations(id,title,prompt,trigger_kind,trigger_value,enabled,permission_summary,
             executor_kind,script_args,timeout_seconds,next_run_at,created_at,updated_at)
             VALUES('negative','Negative','','schedule','每天 09:00',1,'','script','[]',-1,10,1,1),
                   ('valid','Valid','','schedule','每天 09:00',1,'','script','[\"--dry-run\"]',30,10,1,1);",
        )
        .unwrap();
    }
    assert_eq!(
        get_automation_dashboard_impl(&state).unwrap().items.len(),
        3
    );

    let bad_configurations = [("script", "脚本参数"), ("negative", "脚本超时")];
    for (id, reason) in bad_configurations {
        assert!(matches!(
            run_automation_now_with_events_impl(
                &state,
                id,
                Some("a509f7f8-846e-43c2-9cef-39bfd9a430e1"),
                None,
                None,
                &|| {},
                &|_| panic!("the invalid script must not receive an execution ticket"),
            ),
            Err(ManualRunError::NotStarted(error)) if error.contains(reason)
        ));
        assert!(get_automation_runs_impl(&state, id).unwrap().is_empty());
    }

    let batch = dispatch_due_automations(&state, 15, &|| {}, &|ticket| {
        assert_eq!(ticket.automation.id, "valid");
        assert_eq!(ticket.automation.script_args, ["--dry-run"]);
        assert_eq!(ticket.automation.timeout_seconds, 30);
        execute_ticket(
            &state,
            ticket,
            &|| {},
            &|_| {},
            &|state, automation, _, _| completed(state, automation),
        )
        .map(|_| ())
    })
    .unwrap();
    assert!(!batch.failed);
    assert_eq!(
        get_automation_runs_impl(&state, "valid").unwrap()[0].status,
        "completed"
    );
    let dashboard = get_automation_dashboard_impl(&state).unwrap();
    for (id, reason) in bad_configurations {
        let item = dashboard
            .items
            .iter()
            .find(|item| item.automation.id == id)
            .unwrap();
        assert!(!item.automation.enabled);
        assert_eq!(item.automation.next_run_at, None);
        let runs = get_automation_runs_impl(&state, id).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "needs_attention");
        assert_eq!(runs[0].scheduled_at, Some(10));
        assert!(runs[0].summary.contains(reason));
        delete_automation_impl(&state, id).unwrap();
    }
    assert_eq!(
        get_automation_dashboard_impl(&state).unwrap().items.len(),
        1
    );
}

fn owner(state: &AppState) -> Option<String> {
    state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT schedule_claim_token FROM automations WHERE id='script'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

fn next(state: &AppState) -> Option<i64> {
    state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT next_run_at FROM automations WHERE id='script'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

fn start_blocked(
    state: &Arc<AppState>,
) -> (thread::JoinHandle<Result<bool, String>>, mpsc::Sender<()>) {
    let (ready_sender, ready_receiver) = mpsc::channel();
    let (release_sender, release_receiver) = mpsc::channel();
    let state = state.clone();
    let worker = thread::spawn(move || {
        run(
            &state,
            "script",
            Origin::Manual,
            15,
            &|| {},
            &|state, automation| {
                ready_sender.send(()).unwrap();
                release_receiver
                    .recv_timeout(Duration::from_secs(30))
                    .unwrap();
                completed(state, automation)
            },
        )
    });
    ready_receiver
        .recv_timeout(Duration::from_secs(30))
        .unwrap();
    (worker, release_sender)
}

#[test]
fn manual_overlap_is_rejected_and_the_same_started_receipt_is_finalized() {
    let state = setup();
    let (worker, release) = start_blocked(&state);
    let run_id = owner(&state).unwrap();
    let started: (String, Option<i64>) = state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT status,finished_at FROM automation_runs WHERE id=?1",
            [&run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(started, ("running".into(), None));
    assert!(execute(&state, Origin::Manual, 16)
        .unwrap_err()
        .contains("不会重复启动"));
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    let conn = state.db.lock().unwrap();
    let terminal: (String, Option<i32>, i64, i64) = conn
        .query_row(
            "SELECT status,exit_code,started_at,finished_at FROM automation_runs WHERE id=?1",
            [&run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        (terminal.0.as_str(), terminal.1, terminal.2),
        ("completed", Some(0), 15)
    );
    assert!(terminal.3 > terminal.2);
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    let last: i64 = conn
        .query_row(
            "SELECT last_run_at FROM automations WHERE id='script'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last, terminal.3);
    drop(conn);

    execute(&state, Origin::Manual, 15).unwrap();
    let runs = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!((runs[0].started_at, runs[1].started_at), (15, 15));
    assert_ne!(runs[0].id, run_id);
    assert_eq!(runs[1].id, run_id);

    let state = setup();
    let (workspace_id, session_id): (String, String) = {
        let conn = state.db.lock().unwrap();
        let scope: (String, String) = conn
            .query_row(
                "SELECT id,active_session_id FROM projects WHERE kind='personal'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        conn.execute(
            "UPDATE automations SET workspace_id=?1 WHERE id='script'",
            [&scope.0],
        )
        .unwrap();
        scope
    };
    let Admission::Started(ticket) = admit(&state, "script", Origin::Manual, 15, &|| {}).unwrap()
    else {
        panic!("expected one owned ticket");
    };
    let run_id = ticket.run_id.clone();
    let available = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(
        available[0].stop_control,
        Some(AutomationStopControl::Available)
    );
    assert_eq!(
        serde_json::to_value(&available[0]).unwrap()["stopControl"],
        "available"
    );
    let foreign = setup();
    {
        let conn = foreign.db.lock().unwrap();
        conn.execute("INSERT INTO automation_runs(id,automation_id,status,summary,started_at) VALUES(?1,'script','running','foreign fixture',15)", [&run_id]).unwrap();
        conn.execute(
            "UPDATE automations SET schedule_claim_token=?1 WHERE id='script'",
            [&run_id],
        )
        .unwrap();
        assert_eq!(
            stop_state(&conn, "script", &run_id).unwrap(),
            (false, false)
        );
    }
    assert!(stop_automation_run_impl(&foreign, "script", &run_id).is_err());
    for (id, target) in [("other", run_id.as_str()), ("script", "old-run")] {
        assert!(stop_automation_run_impl(&state, id, target).is_err());
    }
    for change in [
        "UPDATE automation_runs SET status='attention_required'",
        "UPDATE automations SET executor_kind='agent'",
        "UPDATE automations SET schedule_claim_token='new-owner'",
    ] {
        state.db.lock().unwrap().execute_batch(change).unwrap();
        assert!(stop_automation_run_impl(&state, "script", &run_id).is_err());
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE automation_runs SET status='running' WHERE id=?1",
            [&run_id],
        )
        .unwrap();
        conn.execute("UPDATE automations SET executor_kind='script',schedule_claim_token=?1 WHERE id='script'", [&run_id]).unwrap();
    }
    assert_eq!(
        stop_state(&state.db.lock().unwrap(), "script", &run_id).unwrap(),
        (true, false)
    );
    assert!(
        stop_workspace_automation_run(state.db.clone(), "other-workspace", "script", &run_id)
            .is_err()
    );
    let overview = workspace_automation_overview(state.db.clone(), &workspace_id, None).unwrap();
    assert_eq!(
        overview.items[0].latest_run.as_ref().unwrap().stop_control,
        Some(AutomationStopControl::Available)
    );
    let mut registry = crate::agent::ToolRegistry::empty();
    crate::commands::foreground_automation_control::register(
        &mut registry,
        session_id,
        state.db.clone(),
    );
    for args in [
        serde_json::json!({"automation_id":"script","run_id":"old-run"}),
        serde_json::json!({"automation_id":"script","run_id":run_id,"workspace_id":workspace_id}),
    ] {
        let call = crate::agent::tool::ToolCall::new("stop_automation_run".into(), args);
        assert!(
            !registry
                .execute(&call, "stop", Path::new("."))
                .result
                .success
        );
    }
    assert_eq!(
        stop_state(&state.db.lock().unwrap(), "script", &run_id).unwrap(),
        (true, false)
    );
    let call = crate::agent::tool::ToolCall::new(
        "stop_automation_run".into(),
        serde_json::json!({"automation_id":"script","run_id":run_id}),
    );
    let result = registry.execute(&call, "stop", Path::new(".")).result;
    assert!(result.success, "{}", result.content);
    let content: serde_json::Value = serde_json::from_str(&result.content).unwrap();
    assert_eq!(content["stopControl"], "requested");
    assert!(
        content.get("status").is_none(),
        "a request must not fabricate a terminal state"
    );
    let overview = workspace_automation_overview(state.db.clone(), &workspace_id, None).unwrap();
    assert_eq!(
        overview.items[0].latest_run.as_ref().unwrap().stop_control,
        Some(AutomationStopControl::Requested)
    );
    assert!(
        stop_automation_run_impl(&state, "script", &run_id).is_ok(),
        "a live exact owned run accepts a stop request"
    );
    assert!(
        stop_automation_run_impl(&state, "script", &run_id).is_ok(),
        "the same request is idempotent"
    );
    assert_eq!(
        stop_state(&state.db.lock().unwrap(), "script", &run_id).unwrap(),
        (true, true)
    );
    assert_eq!(
        get_automation_runs_impl(&state, "script").unwrap()[0].status,
        "running",
        "requesting stop is not proof of cleanup"
    );
    let requested = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(
        requested[0].stop_control,
        Some(AutomationStopControl::Requested)
    );
    assert_eq!(
        serde_json::to_value(&requested[0]).unwrap()["stopControl"],
        "requested"
    );
    assert_eq!(
        next(&state),
        Some(10),
        "stop this run does not pause future scheduling"
    );
    let effects = AtomicUsize::new(0);
    execute_ticket(
        &state,
        ticket,
        &|| {},
        &|_| {},
        &|state, automation, _, _| {
            effects.fetch_add(1, Ordering::SeqCst);
            completed(state, automation)
        },
    )
    .unwrap();
    assert_eq!(
        effects.load(Ordering::SeqCst),
        0,
        "a stopped queued ticket must not start an executor"
    );
    let runs = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, "cancelled");
    let overview = workspace_automation_overview(state.db.clone(), &workspace_id, None).unwrap();
    assert!(overview.items[0]
        .latest_run
        .as_ref()
        .unwrap()
        .stop_control
        .is_none());
    assert!(serde_json::to_value(&runs[0])
        .unwrap()
        .get("stopControl")
        .is_none());
    assert!(stop_automation_run_impl(&state, "script", &run_id).is_err());
    assert_eq!(owner(&state), None);
    assert_eq!(next(&state), Some(10));
    assert_eq!(
        stop_state(&state.db.lock().unwrap(), "script", &run_id).unwrap(),
        (false, false)
    );
}

#[test]
fn due_overlap_is_skipped_once_without_replacing_the_manual_owner() {
    let state = setup();
    let claims = {
        let mut conn = state.db.lock().unwrap();
        claim_due_automations(&mut conn, 15).unwrap()
    };
    assert_eq!(claims.len(), 1);
    assert!(!claims[0].consumed);
    let (worker, release) = start_blocked(&state);
    let run_id = owner(&state);
    assert_eq!(
        run_claimed_automations(&state, &claims, 16).unwrap().count,
        1
    );
    assert_eq!(owner(&state), run_id);
    let next_due = next(&state);
    assert!(next_due.unwrap() > 16);
    assert_eq!(run_due_automations_impl(&state, 16).unwrap(), 0);
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    assert_eq!(next(&state), next_due);
    let skipped: i64 = state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM automation_runs WHERE status='skipped'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(skipped, 1);

    // Scan while the manual owner is live, then finish it before the batch
    // reaches this item. The consumed occurrence must not be admitted again.
    let state = setup();
    let (worker, release) = start_blocked(&state);
    let run_id = owner(&state);
    let claims = {
        let mut conn = state.db.lock().unwrap();
        claim_due_automations(&mut conn, 16).unwrap()
    };
    assert_eq!(claims.len(), 1);
    assert!(claims[0].consumed);
    assert_eq!(owner(&state), run_id);
    let next_due = next(&state);
    assert!(next_due.unwrap() > 16);
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    assert_eq!(
        run_claimed_automations(&state, &claims, 17).unwrap().count,
        1
    );
    assert_eq!(run_due_automations_impl(&state, 17).unwrap(), 0);
    assert_eq!(next(&state), next_due);
    let conn = state.db.lock().unwrap();
    let statuses: Vec<String> = conn
        .prepare("SELECT status FROM automation_runs ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(statuses, ["completed", "skipped"]);
}

#[test]
fn pause_reenable_and_forward_clock_jump_cannot_revoke_live_work() {
    let state = setup();
    let (worker, release) = start_blocked(&state);
    let run_id = owner(&state);
    let jumped = 15 + AUTOMATION_CLAIM_TTL_SECONDS + 1;
    {
        let mut conn = state.db.lock().unwrap();
        set_automation_enabled_in_conn(&mut conn, "script", false, jumped).unwrap();
        set_automation_enabled_in_conn(&mut conn, "script", true, jumped).unwrap();
    }
    assert_eq!(owner(&state), run_id);
    assert!(execute(&state, Origin::Manual, jumped).is_err());
    assert_eq!(run_due_automations_impl(&state, jumped).unwrap(), 0);
    let status: String = state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT status FROM automation_runs WHERE id=?1",
            [run_id.unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "running");
    let rescheduled = next(&state);
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    assert_eq!(next(&state), rescheduled);
}

#[test]
fn manual_run_does_not_consume_future_schedule_and_scheduled_run_consumes_at_start() {
    let state = setup();
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE automations SET next_run_at=100 WHERE id='script'",
            [],
        )
        .unwrap();
    execute(&state, Origin::Manual, 15).unwrap();
    assert_eq!(next(&state), Some(100));
    let effects = AtomicUsize::new(0);
    run(
        &state,
        "script",
        Origin::Scheduled(100),
        100,
        &|| {},
        &|state, automation| {
            effects.fetch_add(1, Ordering::SeqCst);
            assert!(next(state).unwrap() > 100);
            completed(state, automation)
        },
    )
    .unwrap();
    assert!(!execute(&state, Origin::Scheduled(100), 100).unwrap());
    assert_eq!(effects.load(Ordering::SeqCst), 1);
}

#[test]
fn daily_owned_grace_records_one_miss_without_dispatch_or_changing_the_last_run() {
    for executor in ["script", "maa"] {
        let state = setup();
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE automations SET executor_kind=?1,last_run_at=5 WHERE id='script'",
                [executor],
            )
            .unwrap();
            conn.execute("INSERT INTO automation_runs(id,automation_id,status,summary,started_at,finished_at)
                          VALUES('previous','script','completed','previous result',5,5)", []).unwrap();
        }
        let missed_at = 10 + DAILY_OWNED_GRACE_SECONDS + 1;
        let batch = dispatch_due_automations(&state, missed_at, &|| {}, &|_| {
            panic!("a missed occurrence must not dispatch")
        })
        .unwrap();
        assert_eq!(batch.count, 1);
        assert_eq!(
            next(&state),
            next_run_at("schedule", "每天 09:00", missed_at)
        );
        assert_eq!(run_due_automations_impl(&state, missed_at + 1).unwrap(), 0);
        let runs = get_automation_runs_impl(&state, "script").unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].status, "missed");
        assert_eq!(runs[0].started_at, missed_at);
        assert_eq!(runs[0].scheduled_at, Some(10));
        let item = get_automation_dashboard_impl(&state)
            .unwrap()
            .items
            .pop()
            .unwrap();
        assert_eq!(item.last_missed_at, Some(10));
        assert_eq!(item.last_skipped_at, None);
        assert_eq!(item.automation.last_run_at, Some(5));
        assert_eq!(item.latest_run.unwrap().id, "previous");
    }
}

#[test]
fn daily_owned_grace_rechecks_the_exact_occurrence_at_dispatch() {
    let state = setup();
    let claims = claim_due_automations(&mut state.db.lock().unwrap(), 10).unwrap();
    let boundary = 10 + DAILY_OWNED_GRACE_SECONDS;
    let Admission::Started(ticket) = admit(
        &state,
        "script",
        Origin::Scheduled(claims[0].due_at),
        boundary,
        &|| {},
    )
    .unwrap() else {
        panic!("the exact grace boundary is still admissible");
    };
    let run_id = ticket.run_id.clone();
    execute_ticket(
        &state,
        ticket,
        &|| {},
        &|_| {},
        &|state, automation, _, _| completed(state, automation),
    )
    .unwrap();
    let run = get_automation_runs_impl(&state, "script")
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(run.id, run_id);
    assert_eq!(run.status, "completed");
    assert_eq!(run.scheduled_at, Some(10));

    let state = setup();
    let claims = claim_due_automations(&mut state.db.lock().unwrap(), 10).unwrap();
    assert_eq!(
        dispatch_claimed_automations(&state, &claims, boundary + 1, &|| {}, &|_| {
            panic!("a scan candidate cannot dispatch after its grace period")
        })
        .unwrap()
        .count,
        1
    );
    assert_eq!(
        get_automation_runs_impl(&state, "script").unwrap()[0].status,
        "missed"
    );
}

#[test]
fn daily_time_edit_replaces_due_candidate_and_preserves_running_owner_and_pause() {
    let state = setup();
    let claims = claim_due_automations(&mut state.db.lock().unwrap(), 10).unwrap();
    let (worker, release) = start_blocked(&state);
    let run_id = owner(&state).unwrap();
    {
        let mut conn = state.db.lock().unwrap();
        update_automation_daily_time_in_conn(&mut conn, "script", "每天 09:00", "07:50", 11)
            .unwrap();
        assert!(update_automation_daily_time_in_conn(
            &mut conn,
            "script",
            "每天 09:00",
            "11:50",
            12
        )
        .is_err());
        assert_eq!(stop_state(&conn, "script", &run_id).unwrap(), (true, false));
    }
    let changed_due = next(&state).unwrap();
    assert_eq!(Some(changed_due), next_run_at("schedule", "每天 07:50", 11));
    let batch = dispatch_claimed_automations(&state, &claims, changed_due, &|| {}, &|_| {
        panic!("an old candidate cannot consume the edited occurrence")
    })
    .unwrap();
    assert_eq!(batch.count, 0);
    assert_eq!(next(&state), Some(changed_due));
    {
        let mut conn = state.db.lock().unwrap();
        set_automation_enabled_in_conn(&mut conn, "script", false, 13).unwrap();
        update_automation_daily_time_in_conn(&mut conn, "script", "每天 07:50", "08:05", 14)
            .unwrap();
    }
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    let item = get_automations_impl(&state).unwrap().pop().unwrap();
    assert_eq!(item.trigger_value, "每天 08:05");
    assert!(!item.enabled);
    assert_eq!(item.next_run_at, None);
    let runs = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, run_id);
    assert_eq!(runs[0].status, "completed");
}

#[test]
fn daily_time_edit_keeps_unknown_receipt_bound_until_confirmed() {
    let state = setup();
    let Admission::Started(ticket) = admit(&state, "script", Origin::Manual, 15, &|| {}).unwrap()
    else {
        panic!("expected an owned receipt");
    };
    let run_id = ticket.run_id.clone();
    drop(ticket);
    record_uncertain_owned_dispatch(&state, "script", &run_id, 16).unwrap();
    {
        let mut conn = state.db.lock().unwrap();
        update_automation_daily_time_in_conn(&mut conn, "script", "每天 09:00", "13:27", 17)
            .unwrap();
        assert!(set_automation_enabled_in_conn(&mut conn, "script", true, 18).is_err());
    }
    assert_eq!(next(&state), None);
    assert_eq!(owner(&state).as_deref(), Some(run_id.as_str()));
    restore_automation_schedule_impl(&state, "script", &run_id).unwrap();
    assert!(next(&state).unwrap() > Utc::now().timestamp());
    let run = get_automation_runs_impl(&state, "script")
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(run.id, run_id);
    assert_eq!(run.status, "attention_required");
    assert!(run.owner_reviewed_at.is_some());
}

#[test]
fn admission_write_failure_rolls_back_without_any_external_effect() {
    let state = setup();
    state
        .db
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_started BEFORE INSERT ON automation_runs WHEN NEW.status='running'
         BEGIN SELECT RAISE(ABORT,'fixture admission failure'); END;",
        )
        .unwrap();
    let effects = AtomicUsize::new(0);
    assert!(run(
        &state,
        "script",
        Origin::Scheduled(10),
        15,
        &|| {},
        &|state, automation| {
            effects.fetch_add(1, Ordering::SeqCst);
            completed(state, automation)
        }
    )
    .is_err());
    assert_eq!(effects.load(Ordering::SeqCst), 0);
    assert_eq!(owner(&state), None);
    assert_eq!(next(&state), Some(10));
    let count: i64 = state
        .db
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn manual_finalization_failure_notifies_only_after_the_exact_receipt_and_pause_commit() {
    for (fault, sealed) in [
        ("", true),
        (
            "CREATE TRIGGER fail_attention BEFORE UPDATE ON automation_runs
          WHEN NEW.status='attention_required' BEGIN SELECT RAISE(ABORT,'private db error'); END;",
            false,
        ),
        (
            "CREATE TRIGGER skip_pause BEFORE UPDATE OF enabled ON automations
          WHEN NEW.enabled=0 BEGIN SELECT RAISE(IGNORE); END;",
            false,
        ),
    ] {
        let state = setup();
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_terminal BEFORE UPDATE ON automation_runs
             WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'private db error'); END;",
        )
        .unwrap();
        conn.execute_batch(fault).unwrap();
        drop(conn);
        let run_id = "a509f7f8-846e-43c2-9cef-39bfd9a430e1";
        let request = Origin::ManualRequest {
            run_id,
            expected_unknown_run_id: None,
        };
        let Admission::Started(ticket) = admit(&state, "script", request, 15, &|| {}).unwrap()
        else {
            panic!("expected one owned ticket");
        };
        let effects = AtomicUsize::new(0);
        let notifications = AtomicUsize::new(0);
        let error = execute_ticket(
            &state,
            ticket,
            &|| {},
            &|outcome| {
                notify_owned_run_outcome(&state, outcome, &|_, body| {
                    assert!(body.contains("需要检查"));
                    assert!(!body.contains("private db error"));
                    notifications.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
            },
            &|state, automation, _, _| {
                effects.fetch_add(1, Ordering::SeqCst);
                completed(state, automation)
            },
        )
        .unwrap_err();
        assert_eq!(error.contains("已暂停"), sealed);
        assert!(!error.contains("private db error"));
        assert_eq!(notifications.load(Ordering::SeqCst), usize::from(sealed));
        assert!(run(&state, "script", request, 16, &|| {}, &|_, _| panic!(
            "same request replayed"
        ))
        .unwrap());
        assert_eq!(
            dispatch_due_automations(&state, 16, &|| {}, &|_| panic!("uncertain effect replayed"))
                .unwrap()
                .count,
            usize::from(!sealed)
        );
        assert_eq!(effects.load(Ordering::SeqCst), 1);
        let conn = state.db.lock().unwrap();
        let (status, finished, notification, enabled, token): (String, bool, Option<String>, bool, String) = conn.query_row(
            "SELECT r.status,r.finished_at IS NOT NULL,r.notification_status,a.enabled,a.schedule_claim_token
             FROM automation_runs r JOIN automations a ON a.id=r.automation_id WHERE r.id=?1",
            [run_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
        ).unwrap();
        assert_eq!(token, run_id);
        assert_eq!(
            status,
            if sealed {
                "attention_required"
            } else {
                "running"
            }
        );
        assert_eq!(finished, sealed);
        assert_eq!(enabled, !sealed);
        assert_eq!(notification.as_deref(), sealed.then_some("requested"));
    }
}

#[test]
fn scheduled_finalization_failure_preserves_new_ownership_and_later_reminders() {
    for changed_owner in [false, true] {
        let state = setup();
        state.db.lock().unwrap().execute_batch(
            "INSERT INTO automations(id,title,prompt,trigger_kind,trigger_value,enabled,permission_summary,
               executor_kind,script_args,timeout_seconds,next_run_at,created_at,updated_at)
             VALUES('reminder','Later reminder','','once','1970-01-01T00:00:11Z',1,'',
               'notification','[]',300,11,1,1);
             CREATE TRIGGER fail_terminal BEFORE UPDATE ON automation_runs WHEN NEW.status='completed'
               AND NEW.automation_id='script'
             BEGIN SELECT RAISE(ABORT,'fixture private finalization failure'); END;",
        ).unwrap();
        let effects = AtomicUsize::new(0);
        let notifications = AtomicUsize::new(0);
        let dispatched_run = std::cell::RefCell::new(String::new());
        let batch =
            dispatch_due_automations(&state, 15, &|| {}, &|ticket| {
                *dispatched_run.borrow_mut() = ticket.run_id.clone();
                execute_ticket(&state, ticket, &|| {}, &|outcome| {
                    notify_owned_run_outcome(&state, outcome, &|_, body| {
                        assert!(body.contains("需要检查"));
                        notifications.fetch_add(1, Ordering::SeqCst);
                        Ok(())
                    }).unwrap();
                }, &|state, automation, _, _| {
                    effects.fetch_add(1, Ordering::SeqCst);
                    if changed_owner {
                        state.db.lock().unwrap().execute_batch(
                            "INSERT INTO automation_runs(id,automation_id,status,summary,started_at)
                             VALUES('new-owner','script','running','New owner',16);
                             UPDATE automations SET schedule_claim_token='new-owner' WHERE id='script';",
                        ).unwrap();
                    }
                    completed(state, automation)
                })
            })
            .unwrap();
        assert!(batch.failed);
        assert_eq!(batch.count, 1);
        assert_eq!(
            batch.notifications.len(),
            1,
            "unknown owned effects cannot block later reminders"
        );
        assert_eq!(effects.load(Ordering::SeqCst), 1);
        assert_eq!(
            notifications.load(Ordering::SeqCst),
            usize::from(!changed_owner)
        );
        let conn = state.db.lock().unwrap();
        let receipt: (String, String) = conn
            .query_row(
                "SELECT status,summary FROM automation_runs WHERE id=?1",
                [dispatched_run.borrow().as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let schedule: (bool, Option<i64>, String) = conn.query_row(
            "SELECT enabled,next_run_at,schedule_claim_token FROM automations WHERE id='script'",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        if changed_owner {
            assert_eq!(
                receipt.0, "running",
                "a stale dispatcher cannot seal another owner"
            );
            assert!(schedule.0);
            assert_eq!(schedule.2, "new-owner");
            let new_status: String = conn
                .query_row(
                    "SELECT status FROM automation_runs WHERE id='new-owner'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(new_status, "running");
            drop(conn);
            let mut conn = state.db.lock().unwrap();
            let identity = database_identity(&conn);
            let tx = conn.transaction().unwrap();
            assert_eq!(
                recover_expired(
                    &tx,
                    15 + AUTOMATION_CLAIM_TTL_SECONDS,
                    Some("script"),
                    &identity
                )
                .unwrap(),
                1
            );
            tx.commit().unwrap();
            let recovered: (String, String, bool) = conn
                .query_row(
                    "SELECT r.status,a.schedule_claim_token,a.enabled
                 FROM automation_runs r JOIN automations a ON a.id=r.automation_id WHERE r.id=?1",
                    [dispatched_run.borrow().as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                recovered,
                ("attention_required".into(), "new-owner".into(), true)
            );
        } else {
            assert_eq!(receipt.0, "attention_required");
            assert!(!receipt.1.contains("fixture private"));
            assert_eq!(schedule, (false, None, dispatched_run.borrow().clone()));
            drop(conn);
            assert_eq!(
                dispatch_due_automations(&state, 18, &|| {}, &|_| panic!(
                    "unknown effect replayed"
                ))
                .unwrap()
                .count,
                0
            );
        }
    }
}

#[test]
fn recovering_an_old_receipt_rechecks_the_current_owner_and_due_time() {
    let now = AUTOMATION_CLAIM_TTL_SECONDS + 10;
    for origin in [Origin::Manual, Origin::Scheduled(now)] {
        let state = setup();
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO automation_runs(id,automation_id,status,summary,started_at)
                VALUES('old','script','running','Old',1),('new','script','running','Current',?1)",
                [now],
            )
            .unwrap();
            conn.execute("UPDATE automations SET next_run_at=?1,schedule_claim_token='new',schedule_claimed_at=?1
                WHERE id='script'", [now]).unwrap();
        }
        let admission = admit(&state, "script", origin, now, &|| {});
        if origin == Origin::Manual {
            assert!(
                matches!(admission, Err(error) if error.contains("已在执行") && !error.contains("已暂停"))
            );
            assert_eq!(next(&state), Some(now));
        } else {
            assert!(matches!(admission, Ok(Admission::Consumed)));
            assert!(next(&state).is_some_and(|at| at > now));
        }
        let conn = state.db.lock().unwrap();
        let saved: (String, String, String, bool) = conn.query_row(
            "SELECT old.status,current.status,a.schedule_claim_token,a.enabled FROM automations a
             JOIN automation_runs old ON old.id='old' JOIN automation_runs current ON current.id='new' WHERE a.id='script'",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))
        ).unwrap();
        assert_eq!(
            saved,
            (
                "attention_required".into(),
                "running".into(),
                "new".into(),
                true
            )
        );
        let skipped: usize = conn
            .query_row(
                "SELECT count(*) FROM automation_runs WHERE status='skipped' AND scheduled_at=?1",
                [now],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(skipped, usize::from(origin == Origin::Scheduled(now)));
    }
}

#[test]
fn expired_orphan_cannot_reclaim_a_completed_newer_run_or_replay_its_old_slot() {
    let state = setup();
    let due = AUTOMATION_CLAIM_TTL_SECONDS + 30;
    {
        let conn = state.db.lock().unwrap();
        conn.execute("INSERT INTO automation_runs(id,automation_id,status,summary,started_at,finished_at,scheduled_at)
            VALUES('old','script','running','Old',10,NULL,10),('new','script','completed','Newer',5,6,NULL)", []).unwrap();
        conn.execute(
            "UPDATE automations SET next_run_at=?1,last_run_at=6 WHERE id='script'",
            [due],
        )
        .unwrap();
    }
    assert!(matches!(
        admit(&state, "script", Origin::Scheduled(10), due, &|| {}).unwrap(),
        Admission::NotDue
    ));
    assert_eq!(owner(&state), None);
    assert_eq!(next(&state), Some(due));
    let runs = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(
        runs.iter()
            .map(|r| (r.id.as_str(), r.status.as_str()))
            .collect::<Vec<_>>(),
        [("old", "attention_required"), ("new", "completed")],
        "history stays chronological across a clock rollback"
    );
    let dashboard = get_automation_dashboard_impl(&state).unwrap();
    let latest = dashboard.items[0].latest_run.as_ref().unwrap();
    assert_eq!(
        (latest.id.as_str(), latest.status.as_str()),
        ("new", "completed")
    );
    let obsolete = Origin::ManualRequest {
        run_id: "stale-confirmation",
        expected_unknown_run_id: Some("old"),
    };
    assert!(
        matches!(admit(&state, "script", obsolete, due, &|| {}), Err(error) if error == UNKNOWN_RUN_CHANGED)
    );
    assert!(execute(&state, Origin::Scheduled(due), due).unwrap());
    assert!(!execute(&state, Origin::Scheduled(due), due + 1).unwrap());
    assert_eq!(get_automation_runs_impl(&state, "script").unwrap().len(), 3);
}

#[test]
fn stale_receipt_pauses_instead_of_replaying_and_requires_explicit_manual_retry() {
    let state = setup();
    state.db.lock().unwrap().execute_batch(
        "INSERT INTO automation_runs(id,automation_id,status,summary,started_at)
             VALUES('first','script','running','unknown',16),('old','script','running','unknown',15);
         UPDATE automations SET schedule_claim_token='first',schedule_claimed_at=16 WHERE id='script';",
    ).unwrap();
    let expired_at = 15 + AUTOMATION_CLAIM_TTL_SECONDS + 1;
    assert_eq!(run_due_automations_impl(&state, expired_at).unwrap(), 0);
    assert_eq!(next(&state), None);
    assert_eq!(owner(&state).as_deref(), Some("old"));
    assert!(set_automation_enabled_in_conn(
        &mut state.db.lock().unwrap(),
        "script",
        true,
        expired_at
    )
    .is_err());
    {
        let conn = state.db.lock().unwrap();
        let uncertain: i64 = conn
            .query_row(
                "SELECT count(*) FROM automation_runs WHERE status='attention_required'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(uncertain, 2);
        assert!(schedule_recovery_trigger(&conn, "script", "old")
            .unwrap()
            .is_some());
    }
    execute(&state, Origin::Manual, expired_at + 1).unwrap();
    assert_eq!(next(&state), None);
    assert_eq!(owner(&state), None);
    let conn = state.db.lock().unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 3);
    let old: String = conn
        .query_row(
            "SELECT status FROM automation_runs WHERE id='old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, "attention_required");
}

#[test]
fn deleting_an_active_script_is_refused_without_losing_its_receipt() {
    let state = setup();
    let (worker, release) = start_blocked(&state);
    assert!(delete_automation_impl(&state, "script")
        .unwrap_err()
        .contains("不能删除"));
    assert!(owner(&state).is_some());
    release.send(()).unwrap();
    worker.join().unwrap().unwrap();
    assert_eq!(get_automation_runs_impl(&state, "script").unwrap().len(), 1);
}

#[test]
fn terminal_notification_is_claimed_once_without_changing_or_replaying_execution() {
    for mode in ["requested", "muted", "unavailable", "unconfirmed"] {
        let state = setup();
        let Admission::Started(ticket) =
            admit(&state, "script", Origin::Manual, 15, &|| {}).unwrap()
        else {
            panic!("no ticket");
        };
        let run_id = ticket.run_id.clone();
        let outcome = std::cell::RefCell::new(None);
        execute_ticket(
            &state,
            ticket,
            &|| {},
            &|done| *outcome.borrow_mut() = Some(done),
            &|state, a, _, _| {
                let mut result = completed(state, a);
                result.output = "PRIVATE_RESULT_CANARY".into();
                result
            },
        )
        .unwrap();
        let initial = get_automation_runs_impl(&state, "script").unwrap();
        assert!(initial[0].notification_status.is_none());
        let calls = AtomicUsize::new(0);
        if mode == "muted" {
            crate::commands::settings::save_notification_settings_impl(
                &state,
                crate::commands::settings::NotificationSettings {
                    task_complete: false,
                    ..Default::default()
                },
            )
            .unwrap();
        }
        if mode == "unconfirmed" {
            state
                .db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE automation_runs SET notification_status='unconfirmed' WHERE id=?1",
                    [&run_id],
                )
                .unwrap();
        }
        notify_owned_run_outcome(&state, outcome.into_inner().unwrap(), &|title, body| {
            calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(title, "AngelBot 自动化结果");
            assert!(!body.contains("PRIVATE_RESULT_CANARY"));
            let db = state.db.lock().unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT notification_status FROM automation_runs WHERE id=?1",
                    [&run_id],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                "unconfirmed"
            );
            match mode {
                "requested" => Ok(()),
                "muted" => panic!("disabled task notifications must not reach the native sink"),
                _ => Err("PRIVATE_TRANSPORT_ERROR".into()),
            }
        })
        .unwrap();
        assert_eq!(
            calls.load(Ordering::SeqCst),
            usize::from(!matches!(mode, "unconfirmed" | "muted"))
        );
        let runs = get_automation_runs_impl(&state, "script").unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "completed");
        assert_eq!(runs[0].output.as_deref(), Some("PRIVATE_RESULT_CANARY"));
        assert_eq!(runs[0].notification_status.as_deref(), Some(mode));
        assert!(!runs[0].summary.contains("PRIVATE_TRANSPORT_ERROR"));
        let db = state.db.lock().unwrap();
        assert!(db
            .execute(
                "UPDATE automation_runs SET notification_status='delivered' WHERE id=?1",
                [&run_id]
            )
            .is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM automation_runs", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}

#[test]
fn quiet_script_results_skip_only_confirmed_success_or_stop() {
    for (status, code, notify) in [
        ("completed", Some(0), false),
        ("completed", None, true),
        ("cancelled", None, false),
        ("failed", Some(2), true),
        ("timed_out", None, true),
        ("attention_required", None, true),
    ] {
        let state = setup();
        crate::commands::settings::save_notification_settings_impl(
            &state,
            crate::commands::settings::NotificationSettings {
                task_issues_only: true,
                ..Default::default()
            },
        )
        .unwrap();
        let Admission::Started(ticket) =
            admit(&state, "script", Origin::Manual, 15, &|| {}).unwrap()
        else {
            panic!("no ticket")
        };
        let calls = AtomicUsize::new(0);
        execute_ticket(
            &state,
            ticket,
            &|| {},
            &|outcome| {
                notify_owned_run_outcome(&state, outcome, &|_, _| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .unwrap();
            },
            &|state, automation, _, _| ScriptRunResult {
                status,
                exit_code: code,
                ..completed(state, automation)
            },
        )
        .unwrap();
        assert_eq!(
            calls.load(Ordering::SeqCst),
            usize::from(notify),
            "{status}"
        );
        let runs = get_automation_runs_impl(&state, "script").unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, status);
        assert_eq!(
            runs[0].notification_status.as_deref(),
            Some(if notify { "requested" } else { "muted" })
        );
        if !notify {
            assert!(runs[0].summary.contains("已按设置静音"));
        }
    }
}

#[test]
fn notification_migration_preserves_an_existing_finished_run_and_never_sends_it() {
    let state = setup();
    execute(&state, Origin::Manual, 15).unwrap();
    let before = get_automation_runs_impl(&state, "script").unwrap();
    let db = state.db.lock().unwrap();
    // Recreate precisely the pre-82 column/log state in this owned fixture.
    db.execute_batch(
        "ALTER TABLE automation_runs DROP COLUMN notification_status;
        DELETE FROM migration_log WHERE version=82;
        UPDATE settings SET value='81' WHERE key='schema_version';",
    )
    .unwrap();
    crate::db::migrate(&db).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM automation_runs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(db
        .query_row("SELECT notification_status FROM automation_runs", [], |r| r
            .get::<_, Option<String>>(0))
        .unwrap()
        .is_none());
    assert!(db
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .query([])
        .unwrap()
        .next()
        .unwrap()
        .is_none());
    drop(db);
    let after = get_automation_runs_impl(&state, "script").unwrap();
    assert_eq!(after[0].id, before[0].id);
    assert_eq!(after[0].status, before[0].status);
    assert_eq!(after[0].output, before[0].output);
    assert_eq!(after[0].summary, before[0].summary);
    let db = state.db.lock().unwrap();
    db.execute_batch(
        "UPDATE automation_runs SET notification_status='unconfirmed';
         DELETE FROM migration_log WHERE version=82;
         UPDATE settings SET value='81' WHERE key='schema_version';",
    )
    .unwrap();
    crate::db::migrate(&db).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT notification_status FROM automation_runs WHERE id=?1",
            [&before[0].id],
            |row| row.get::<_, String>(0),
        )
        .unwrap(),
        "unconfirmed"
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM migration_log WHERE version=82 AND status='applied'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        1
    );
}
