//! A checkpoint exists only while an interactive turn is waiting on its
//! model. It is private, transient, and never an instruction to replay a tool.
use super::*;
use crate::commands::{
    file, foreground_history::persist_tool_results,
    foreground_model_factory::ForegroundModelIdentity, session_permission,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Serialize, Deserialize)]
struct InferenceWait {
    scope: String,
    calls: Vec<ToolCallInfo>,
    results: Vec<ToolResultInfo>,
}

fn scope(identity: &ForegroundModelIdentity, root: &Path, permission: &str) -> String {
    let context = serde_json::json!([
        identity.provider,
        identity.model,
        identity.provider_profile_ref,
        identity.credential_handle_ref,
        root.to_string_lossy(),
        permission
    ]);
    format!("{:x}", Sha256::digest(context.to_string()))
}

impl ForegroundRunStore {
    pub(crate) fn checkpoint_inference(
        &self,
        run: &ForegroundRun,
        identity: &ForegroundModelIdentity,
        root: &Path,
        steps: Option<&[crate::agent::AgentStep]>,
    ) -> Result<(), String> {
        let Some(signal) = &self.chat_reply_cancellation else {
            return Ok(());
        };
        let steps = steps.filter(|steps| {
            !signal.is_cancelled()
                && steps.iter().all(|s| {
                    s.success
                        && s.verification.as_ref().is_none_or(|v| v.matched)
                        && !s.confirmation_required
                        && s.confirmation_status.is_none()
                        && s.tool_name != "pending_user_message"
                })
        });
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let wait = if let Some(steps) = steps {
            let permission = session_permission::effective(&conn, &run.session_id)?;
            let (calls, results) =
                crate::commands::foreground_response_projector::project_steps(steps);
            let snapshot = InferenceWait {
                scope: scope(identity, root, &permission),
                calls,
                results,
            };
            let raw = serde_json::to_string(&snapshot).map_err(|e| e.to_string())?;
            // Keep large transcripts on the normal explicit review path.
            (raw.len() <= 4 * 1024 * 1024).then_some(raw)
        } else {
            None
        };
        conn.execute(
            "UPDATE messages SET metadata = CASE WHEN ?3 IS NULL
                 THEN json_remove(metadata, '$.inferenceWait')
                 ELSE json_set(COALESCE(metadata, '{}'), '$.inferenceWait', json(?3)) END
             WHERE id=?1 AND session_id=?2 AND is_provisional=1 AND role='assistant'",
            params![run.reply_id, run.session_id, wait],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// A click on Pause or Stop survives even if the window closes before
/// cancellation reaches the normal completion transaction.
pub(crate) fn record_control(
    conn: &Connection,
    session: &str,
    control: Option<&str>,
) -> Result<(), String> {
    if control.is_some() {
        let leaf: Option<String> = conn
            .query_row(
                "SELECT leaf_message_id FROM sessions WHERE id=?1",
                [session],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .flatten();
        if let Some(id) = leaf {
            disarm(conn, session, &id)?;
        }
    }
    conn.execute(
        "UPDATE messages SET metadata=json_set(COALESCE(metadata,'{}'),'$.interruptedControl',?2)
         WHERE session_id=?1 AND role='assistant' AND is_provisional=1
           AND json_extract(metadata,'$.interruptedControl') IS NOT 'stop'",
        params![session, control],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

impl InferenceWait {
    fn matches_journal(
        &self,
        conn: &Connection,
        session: &str,
        id: &str,
    ) -> rusqlite::Result<bool> {
        if self.calls.len() != self.results.len() || self.scope.len() != 64 {
            return Ok(false);
        }
        let mut ids = HashSet::new();
        let mut expected = HashSet::new();
        for (call, result) in self.calls.iter().zip(&self.results) {
            if !result.success
                || result.confirmation_required
                || result.confirmation_status.is_some()
                || call.id.is_empty()
                || !ids.insert(call.id.as_str())
                || call.name.is_empty()
                || call.id != result.call_id
                || call.name != result.tool_name
                || !serde_json::from_str::<serde_json::Value>(&call.arguments)
                    .is_ok_and(|v| v.is_object())
            {
                return Ok(false);
            }
            if crate::agent::is_side_effect_tool(&call.name) {
                expected.insert((call.id.clone(), call.name.clone()));
            }
        }
        let mut statement = conn.prepare_cached(
            "SELECT json_extract(payload,'$.data.call_id'),json_extract(payload,'$.data.tool_name')
             FROM agent_run_events WHERE session_id=?1 AND run_id=?2
               AND event_type='ExternalToolDispatchReserved'",
        )?;
        let mut rows = statement.query(params![session, id])?;
        while let Some(row) = rows.next()? {
            if !expected.remove(&(row.get(0)?, row.get(1)?)) {
                return Ok(false);
            }
        }
        Ok(expected.is_empty())
    }
}

pub(super) fn promote_checkpoint(
    tx: &Transaction<'_>,
    session: &str,
    id: &str,
    now: i64,
) -> Result<bool, String> {
    let pending: Option<(String, i64)> = tx
        .query_row(
            "SELECT json_extract(m.metadata,'$.inferenceWait'),m.created_at+1
         FROM messages m JOIN sessions s ON s.id=m.session_id
         WHERE m.id=?1 AND m.session_id=?2 AND m.role='assistant' AND m.is_provisional=1
           AND m.parent_id=s.leaf_message_id AND CASE WHEN json_valid(m.metadata) THEN
              json_type(m.metadata,'$.inferenceWait')='object'
              AND json_extract(m.metadata,'$.interruptedControl') IS NULL ELSE 0 END",
            params![id, session],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((raw, at)) = pending else {
        return Ok(false);
    };
    // An approved automation can continue through the interactive entry point.
    // Leave these runs with the scheduler, even after a manual continuation.
    if table_exists(tx, "automation_runs")?
        && tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM automation_runs WHERE foreground_run_id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(true)
    {
        return Ok(false);
    }
    let Ok(wait) = serde_json::from_str::<InferenceWait>(&raw) else {
        return Ok(false);
    };
    // Reservations are mandatory before dispatch. Missing, extra or duplicate
    // reservations must never become proof of completion on startup.
    if !wait.matches_journal(tx, session, id).unwrap_or(false) {
        return Ok(false);
    }
    let count = wait.calls.len();
    let calls = (count > 0)
        .then(|| serde_json::to_string(&wait.calls))
        .transpose()
        .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE messages SET content='上次运行中断，进度已保留。',created_at=?3,is_provisional=0,
            metadata=json_set(json_remove(metadata,'$.inferenceWait'),'$.resumeScope',?4),
            tool_calls=?5 WHERE id=?1 AND session_id=?2",
        params![id, session, at, wait.scope, calls],
    )
    .map_err(|e| e.to_string())?;
    persist_tool_results(tx, session, at, Some(&wait.calls), &wait.results)?;
    tx.execute(
        "UPDATE task_runs SET status='needs_attention',resumable=1,step_count=?3,
            completed_step_count=?3,updated_at=MAX(updated_at,?4)
         WHERE id=?1 AND session_id=?2 AND status='running'",
        params![id, session, count, now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE sessions SET leaf_message_id=?1,updated_at=MAX(updated_at,?3) WHERE id=?2",
        params![id, session, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

// Read only the actual leaf, never a historical failure or an arbitrary
// resumable task. The same check runs inside the continuation admission.
const CANDIDATES:&str="SELECT m.id,json_extract(m.metadata,'$.resumeScope'),s.id
         FROM sessions s JOIN messages m ON m.id=s.leaf_message_id AND m.session_id=s.id
         JOIN task_runs r ON r.message_id=m.id AND r.session_id=s.id
         WHERE r.id=m.id AND m.is_provisional=0 AND m.role='assistant'
           AND r.status='needs_attention' AND r.resumable=1 AND r.confirmation_state='none'
           AND r.step_count=r.completed_step_count
           AND CASE WHEN json_valid(m.metadata) THEN length(json_extract(m.metadata,'$.resumeScope'))=64 ELSE 0 END";

pub(crate) fn candidate(
    conn: &Connection,
    session: &str,
) -> rusqlite::Result<Option<(String, String)>> {
    conn.prepare_cached(&format!("{CANDIDATES} AND s.id=?1"))?
        .query_row([session], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
}

/// Fetch the catalogue hints in one pass, regardless of project count.
pub(crate) fn startup_targets(
    conn: &Connection,
) -> rusqlite::Result<std::collections::HashMap<String, String>> {
    let mut stmt = conn.prepare_cached(CANDIDATES)?;
    let rows = stmt.query_map([], |row| Ok((row.get(2)?, row.get(0)?)))?;
    rows.collect()
}

pub(crate) fn claim(
    tx: &Transaction<'_>,
    session: &str,
    source: &str,
    identity: &ForegroundModelIdentity,
) -> Result<(), String> {
    let root = file::resolve_work_dir_from_connection(tx, Some(session))?;
    let permission = session_permission::effective(tx, session)?;
    let expected = scope(identity, &root, &permission);
    let current = candidate(tx, session).map_err(|e| e.to_string())?;
    if !matches!(current,Some((id,hash)) if id==source && hash==expected) {
        return Err("会话、模型或文件权限已改变，请核对后继续。".into());
    }
    disarm(tx, session, source)
}

pub(super) fn disarm(conn: &Connection, session: &str, source: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE messages SET metadata=json_remove(metadata,'$.resumeScope')
                WHERE id=?1 AND session_id=?2 AND role='assistant'
                  AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.resumeScope')='text' ELSE 0 END",
        params![source, session],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::event::{AgentEvent, AgentRunJournal};
    use crate::agent::{AgentStep, ToolCancellation};
    const SID: &str = "personal-main";

    fn fixture() -> (
        tempfile::TempDir,
        ForegroundRunStore,
        ForegroundRun,
        ForegroundModelIdentity,
        std::path::PathBuf,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(dir.path().join("data.db")).unwrap();
        crate::db::migrate(&db).unwrap();
        crate::commands::workspace::ensure_personal_workspace(&db).unwrap();
        let root = file::personal_files_root(&db).unwrap();
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(db)))
            .track_chat_reply(ToolCancellation::new());
        let run = store
            .begin(BeginForegroundTurn {
                session_id: SID.into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                content: "整理本周进度".into(),
                text_attachments: vec![],
                user_turn: ForegroundUserTurn::Append,
                now: 20,
            })
            .unwrap();
        let identity = ForegroundModelIdentity {
            provider: "local".into(),
            model: "fixture".into(),
            provider_profile_ref: "plan-a".into(),
            credential_handle_ref: "handle-a".into(),
        };
        (dir, store, run, identity, root)
    }

    fn completed_write() -> AgentStep {
        AgentStep {
            call_id: "file1".into(),
            tool_name: "write_file".into(),
            arguments: serde_json::json!({"path":"week.md","content":"alpha"}),
            success: true,
            output: "已写入 week.md".into(),
            ..Default::default()
        }
    }

    fn reserve(store: &ForegroundRunStore, call: &str) {
        AgentRunJournal::new(store.db.clone(), "a".into())
            .append(
                SID,
                &AgentEvent::ExternalToolDispatchReserved {
                    call_id: call.into(),
                    tool_name: "write_file".into(),
                },
            )
            .unwrap();
    }

    #[test]
    fn committed_receipt_survives_restart_and_claim_requires_scope_and_transaction() {
        let (_dir, store, run, model, root) = fixture();
        reserve(&store, "file1");
        store
            .checkpoint_inference(&run, &model, &root, Some(&[completed_write()]))
            .unwrap();
        assert_eq!(store.recover_interrupted_runs(30).unwrap(), 1);
        assert_eq!(store.recover_interrupted_runs(31).unwrap(), 0);
        let messages = store.project_session(SID).unwrap();
        assert_eq!(messages.len(), 2);
        let msg = &messages[1];
        assert_eq!(
            msg.tool_results.as_ref().unwrap()[0].output,
            "已写入 week.md"
        );
        assert!(msg.task_run.as_ref().unwrap().resumable);
        let mut db = store.db.lock().unwrap();
        assert_eq!(
            startup_targets(&db).unwrap().get(SID).map(String::as_str),
            Some("a")
        );
        let tx = db.transaction().unwrap();
        assert!(claim(&tx, SID, "unrelated", &model).is_err());
        let mut changed = model.clone();
        changed.provider_profile_ref = "other".into();
        assert!(claim(&tx, SID, "a", &changed).is_err());
        claim(&tx, SID, "a", &model).unwrap();
        assert!(claim(&tx, SID, "a", &model).is_err());
        tx.rollback().unwrap();
        let tx = db.transaction().unwrap();
        claim(&tx, SID, "a", &model).unwrap();
        tx.commit().unwrap();
        assert!(candidate(&db, SID).unwrap().is_none());
    }

    #[test]
    fn startup_never_guesses_about_control_unknown_dispatch_or_changed_branch() {
        for case in [
            "pause",
            "stop",
            "failed",
            "approval",
            "unreserved",
            "extra",
            "branch",
            "cleared",
            "legacy",
        ] {
            let (_dir, store, run, model, root) = fixture();
            let mut step = completed_write();
            if case == "failed" {
                step.success = false;
            }
            if case == "approval" {
                step.confirmation_required = true;
            }
            if case != "unreserved" && case != "legacy" {
                reserve(&store, "file1");
            }
            if case != "legacy" {
                store
                    .checkpoint_inference(&run, &model, &root, Some(&[step]))
                    .unwrap();
            }
            match case {
                "extra" => reserve(&store, "not-returned"),
                "cleared" => store
                    .checkpoint_inference(&run, &model, &root, None)
                    .unwrap(),
                "pause" | "stop" => {
                    record_control(&store.db.lock().unwrap(), SID, Some(case)).unwrap()
                }
                "branch" => {
                    store
                        .db
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE sessions SET leaf_message_id=NULL WHERE id=?1",
                            [SID],
                        )
                        .unwrap();
                }
                _ => {}
            }
            assert_eq!(store.recover_interrupted_runs(50).unwrap(), 1);
            assert!(
                candidate(&store.db.lock().unwrap(), SID).unwrap().is_none(),
                "{case}"
            );
        }
    }

    #[test]
    fn stop_before_claim_and_newer_turn_disarm_old_leaf() {
        for case in ["stop", "pause", "new"] {
            let (_dir, store, run, model, root) = fixture();
            store
                .checkpoint_inference(&run, &model, &root, Some(&[]))
                .unwrap();
            store.recover_interrupted_runs(35).unwrap();
            assert!(candidate(&store.db.lock().unwrap(), SID).unwrap().is_some());
            if case == "new" {
                store
                    .begin(BeginForegroundTurn {
                        session_id: SID.into(),
                        user_message_id: "u2".into(),
                        reply_id: "a2".into(),
                        role: "user".into(),
                        content: "新问题".into(),
                        text_attachments: vec![],
                        user_turn: ForegroundUserTurn::Append,
                        now: 40,
                    })
                    .unwrap();
                store
                    .db
                    .lock()
                    .unwrap()
                    .execute("UPDATE sessions SET leaf_message_id='a' WHERE id=?1", [SID])
                    .unwrap();
            } else {
                record_control(&store.db.lock().unwrap(), SID, Some(case)).unwrap();
            }
            assert!(
                candidate(&store.db.lock().unwrap(), SID).unwrap().is_none(),
                "{case}"
            );
        }
    }

    #[test]
    fn in_process_failure_never_creates_a_startup_request() {
        let (_dir, store, run, model, root) = fixture();
        store
            .checkpoint_inference(&run, &model, &root, Some(&[]))
            .unwrap();
        store.mark_needs_attention(&run).unwrap();
        assert_eq!(store.recover_interrupted_runs(40).unwrap(), 0);
        assert!(candidate(&store.db.lock().unwrap(), SID).unwrap().is_none());
    }
}
