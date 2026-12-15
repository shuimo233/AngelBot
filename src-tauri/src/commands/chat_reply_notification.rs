//! Main conversation indicators. Only completed replies can send desktop notifications.
//! A request for approval is derived from the current Main, never recorded as an unread reply.

use super::foreground_message_contracts::Message;
use super::settings;
use crate::AppState;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

const TITLE: &str = "AngelBot · 回复完成";
const BODY: &str = "有一条新的回复，可返回 AngelBot 查看。";
const CHAT_REPLIES_UPDATED: &str = "angelbot:chat-replies-updated";
#[cfg(windows)]
const OPEN_CHAT_REPLY: &str = "angelbot:open-chat-reply";

#[derive(Default)]
pub(crate) struct ChatPresence(Mutex<ChatView>);

#[derive(Default)]
enum ChatView {
    #[default]
    Unreported,
    OtherSurface,
    Session(String),
}

impl ChatPresence {
    fn is_foreground(
        &self,
        session_id: &str,
        visible: bool,
        minimized: bool,
        focused: bool,
    ) -> bool {
        visible
            && !minimized
            && focused
            // Before this window reports its first view, avoid interrupting a
            // focused chat. A registered None identifies a different surface.
            && match self.0.lock().as_deref() {
                Ok(ChatView::Session(active)) => active == session_id,
                Ok(ChatView::OtherSurface) => false,
                _ => true,
            }
    }
}

#[tauri::command]
pub(crate) fn set_visible_chat_session(
    window: WebviewWindow,
    presence: State<'_, ChatPresence>,
    session_id: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可以报告对话可见状态。".into());
    }
    *presence.0.lock().map_err(|error| error.to_string())? =
        session_id.map_or(ChatView::OtherSurface, ChatView::Session);
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatReplyTarget {
    workspace_id: String,
    session_id: String,
    message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<TargetKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum TargetKind {
    Approval,
}

/// Invoked within the transaction that promotes the final reply. Automation
/// continuations transfer their binding at admission, before any tool runs.
pub(crate) fn record_completed_main_reply(
    conn: &Connection,
    reply: &Message,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO chat_reply_state(session_id, message_id)
         SELECT s.id, m.id
         FROM messages m
         JOIN task_runs r ON r.message_id = m.id AND r.session_id = m.session_id
         JOIN sessions s ON s.id = m.session_id AND s.leaf_message_id = m.id
         JOIN projects p ON p.id = s.project_id AND p.active_session_id = s.id
         WHERE m.id = ?1 AND m.session_id = ?2 AND m.role = 'assistant'
           AND m.is_provisional = 0 AND r.status = 'completed'
           AND NOT EXISTS (
               SELECT 1 FROM automation_runs a WHERE a.foreground_run_id = r.id
           )
         ON CONFLICT(session_id) DO UPDATE SET message_id = excluded.message_id,
             is_read = 0, notification_claimed = 0
         WHERE chat_reply_state.message_id <> excluded.message_id",
        params![reply.id, reply.session_id],
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

fn unread_targets(
    conn: &Connection,
    session_id: Option<&str>,
) -> Result<Vec<ChatReplyTarget>, String> {
    let mut statement = conn
        .prepare(
            "WITH RECURSIVE branch(workspace_id, session_id, target, cursor) AS (
             SELECT p.id, s.id, state.message_id, s.leaf_message_id
             FROM chat_reply_state state
             JOIN sessions s ON s.id = state.session_id
             JOIN projects p ON p.id = s.project_id AND p.active_session_id = s.id
             WHERE state.is_read = 0 AND (?1 IS NULL OR state.session_id = ?1)
             UNION
             SELECT b.workspace_id, b.session_id, b.target, m.parent_id
             FROM branch b JOIN messages m ON m.id = b.cursor AND m.session_id = b.session_id
             WHERE b.cursor <> b.target AND m.parent_id IS NOT NULL
         )
         SELECT workspace_id, session_id, target FROM branch WHERE cursor = target",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([session_id], |row| {
            Ok(ChatReplyTarget {
                workspace_id: row.get(0)?,
                session_id: row.get(1)?,
                message_id: row.get(2)?,
                kind: None,
            })
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())
}

pub(crate) fn get_unread_chat_replies_impl(
    state: &AppState,
) -> Result<Vec<ChatReplyTarget>, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    let mut targets = unread_targets(&conn, None)?;
    // A pending decision survives looking at the message. Project the same
    // step ownership as load_pending_confirmation, without returning any text.
    let mut query = conn
        .prepare_cached(
            "SELECT p.id, s.id, m.id
           FROM projects p
           JOIN sessions s ON s.id=p.active_session_id AND s.project_id=p.id
           JOIN messages m ON m.session_id=s.id AND m.id=s.leaf_message_id
           JOIN task_runs r ON r.session_id=s.id AND r.message_id=m.id
          WHERE m.role='assistant' AND m.is_provisional=0
            AND r.status='awaiting_confirmation' AND r.confirmation_state='pending'
            AND NOT EXISTS(SELECT 1 FROM automation_runs a WHERE a.foreground_run_id=r.id)
            AND EXISTS(
              SELECT 1 FROM agent_steps x
               WHERE x.session_id=s.id AND x.created_at=m.created_at AND x.success!=1
                 AND (x.tool_output GLOB 'Confirmation required*'
                      OR x.tool_output GLOB 'Error: Confirmation required*')
            )",
        )
        .map_err(|e| e.to_string())?;
    let rows = query
        .query_map([], |row| {
            Ok(ChatReplyTarget {
                workspace_id: row.get(0)?,
                session_id: row.get(1)?,
                message_id: row.get(2)?,
                kind: Some(TargetKind::Approval),
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        targets.push(row.map_err(|e| e.to_string())?);
    }
    Ok(targets)
}

#[tauri::command]
pub(crate) fn get_unread_chat_replies(
    state: State<'_, AppState>,
) -> Result<Vec<ChatReplyTarget>, String> {
    get_unread_chat_replies_impl(&state)
}

pub(crate) fn mark_chat_reply_read_impl(
    state: &AppState,
    target: &ChatReplyTarget,
) -> Result<bool, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    if target.kind.is_some() || !unread_targets(&conn, Some(&target.session_id))?.contains(target) {
        return Ok(false);
    }
    conn.execute(
        "UPDATE chat_reply_state SET is_read = 1 WHERE session_id = ?1 AND message_id = ?2",
        params![target.session_id, target.message_id],
    )
    .map(|updated| updated == 1)
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn mark_chat_reply_read(
    window: WebviewWindow,
    state: State<'_, AppState>,
    target: ChatReplyTarget,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("仅主窗口可以标记已查看的回复。".into());
    }
    if !window.is_visible().unwrap_or(false)
        || window.is_minimized().unwrap_or(true)
        || !window.is_focused().unwrap_or(false)
    {
        return Ok(false);
    }
    mark_chat_reply_read_impl(&state, &target)
}

fn claim_notification(state: &AppState, target: &ChatReplyTarget) -> Result<bool, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    conn.execute(
        "UPDATE chat_reply_state SET notification_claimed = 1
         WHERE session_id = ?1 AND message_id = ?2 AND is_read = 0 AND notification_claimed = 0",
        params![target.session_id, target.message_id],
    )
    .map(|updated| updated == 1)
    .map_err(|error| error.to_string())
}

fn notify_with(
    state: &AppState,
    target: ChatReplyTarget,
    foreground: impl FnOnce() -> bool,
    show: impl FnOnce(ChatReplyTarget, &str, &str) -> Result<(), String>,
) -> Result<bool, String> {
    if foreground() || !claim_notification(state, &target)? {
        return Ok(false);
    }
    settings::request_notification_with(state, "chat_reply", TITLE, BODY, |title, body| {
        show(target, title, body)
    })
}

/// This is called only from the turn that just committed its reply and terminal
/// event. Reopening the chat or replaying either record has no delivery path.
pub(crate) fn notify_saved_reply(state: &AppState, app: &AppHandle, reply: &Message) {
    if let Err(error) = notify_main(state, app, reply) {
        eprintln!("[ChatReplyNotification] 无法请求通知: {error}");
    }
}

fn notify_main(state: &AppState, app: &AppHandle, reply: &Message) -> Result<(), String> {
    // Announce updates even while focused or with notifications disabled.
    // The renderer fetches the current snapshot rather than trusting events
    // to arrive in the order they were committed.
    announce_chat_replies_update(app);
    let target = {
        let conn = state.db.lock().map_err(|error| error.to_string())?;
        unread_targets(&conn, Some(&reply.session_id))?
            .into_iter()
            .find(|target| target.message_id == reply.id)
    };
    let Some(target) = target else {
        return Ok(());
    };
    notify_with(
        state,
        target,
        || {
            let Some(window) = app.get_webview_window("main") else {
                return false;
            };
            app.state::<ChatPresence>().is_foreground(
                &reply.session_id,
                window.is_visible().unwrap_or(false),
                window.is_minimized().unwrap_or(true),
                window.is_focused().unwrap_or(false),
            )
        },
        |target, title, body| show_notification(app, target, title, body),
    )?;
    Ok(())
}

pub(crate) fn announce_chat_replies_update(app: &AppHandle) {
    let _ = app.emit_to("main", CHAT_REPLIES_UPDATED, ());
}

#[cfg(windows)]
fn show_notification(
    app: &AppHandle,
    target: ChatReplyTarget,
    title: &str,
    body: &str,
) -> Result<(), String> {
    use tauri_winrt_notification::Toast;

    // Use the same app identity as the desktop plugin, including its local
    // development fallback. The plugin's desktop builder drops click handlers.
    let executable = tauri::utils::platform::current_exe().map_err(|error| error.to_string())?;
    let local_build = executable.parent().is_some_and(|directory| {
        directory.ends_with("target/debug") || directory.ends_with("target/release")
    });
    let app_id = if local_build {
        Toast::POWERSHELL_APP_ID
    } else {
        &app.config().identifier
    };
    let app = app.clone();
    let mut target = Some(target);
    Toast::new(app_id)
        .title(title)
        .text1(body)
        .on_activated(move |_| {
            if let Some(target) = target.take() {
                let app = app.clone();
                let main_thread_app = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = crate::desktop_pet::show_main(&main_thread_app);
                    let _ = main_thread_app.emit_to("main", OPEN_CHAT_REPLY, target);
                });
            }
            Ok(())
        })
        .show()
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
fn show_notification(
    app: &AppHandle,
    _target: ChatReplyTarget,
    title: &str,
    body: &str,
) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;

    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::foreground_response_projector::project_agent_response;
    use crate::commands::foreground_run_store::{
        BeginForegroundTurn, ForegroundRunStore, ForegroundUserTurn,
    };

    #[test]
    fn only_the_current_visible_focused_chat_is_foreground() {
        let presence = ChatPresence::default();
        *presence.0.lock().unwrap() = ChatView::Session("origin".into());
        assert!(presence.is_foreground("origin", true, false, true));
        assert!(!presence.is_foreground("another", true, false, true));
        assert!(!presence.is_foreground("origin", true, true, true));
        assert!(!presence.is_foreground("origin", false, false, true));
        assert!(!presence.is_foreground("origin", true, false, false));
        *presence.0.lock().unwrap() = ChatView::OtherSurface;
        assert!(!presence.is_foreground("origin", true, false, true));
    }

    #[test]
    fn requests_private_copy_only_for_the_saved_workspace_reply_when_enabled() {
        let state = main_state();
        let target = save_reply(&state, "reply");
        let unexpected = |_, _: &str, _: &str| panic!("should not request a notification");
        assert!(!notify_with(&state, target.clone(), || true, unexpected).unwrap());
        assert!(notify_with(
            &state,
            target.clone(),
            || false,
            |target, title, body| {
                assert_eq!(target.workspace_id, "personal");
                assert_eq!(target.session_id, "personal-main");
                assert_eq!(target.message_id, "reply");
                assert_eq!(title, "AngelBot · 回复完成");
                assert_eq!(body, "有一条新的回复，可返回 AngelBot 查看。");
                Ok(())
            }
        )
        .unwrap());
        assert!(!notify_with(&state, target, || false, unexpected).unwrap());

        let target = save_reply(&state, "second");
        settings::save_notification_settings_impl(
            &state,
            settings::NotificationSettings {
                chat_reply: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!notify_with(&state, target.clone(), || false, unexpected).unwrap());
        assert_eq!(get_unread_chat_replies_impl(&state).unwrap(), vec![target]);
    }

    #[test]
    fn latest_marker_survives_another_turn_and_acknowledgement_must_match() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("replies.sqlite");
        let mut state = crate::tests::test_app_state();
        state.db = std::sync::Arc::new(Mutex::new(crate::db::init(&database).unwrap()));
        prepare_main(&state);
        let previous = save_reply(&state, "previous");
        let latest = save_reply(&state, "latest");
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
             VALUES('next-user','personal-main','user','busy','latest',99);
             UPDATE sessions SET leaf_message_id='next-user' WHERE id='personal-main';",
        )
        .unwrap();
        drop(conn);
        state.db = std::sync::Arc::new(Mutex::new(crate::db::init(&database).unwrap()));
        assert!(!mark_chat_reply_read_impl(&state, &previous).unwrap());
        let wrong_workspace = ChatReplyTarget {
            workspace_id: "another".into(),
            ..latest.clone()
        };
        assert!(!mark_chat_reply_read_impl(&state, &wrong_workspace).unwrap());
        assert_eq!(
            get_unread_chat_replies_impl(&state).unwrap(),
            vec![latest.clone()]
        );
        assert!(mark_chat_reply_read_impl(&state, &latest).unwrap());
        assert!(!mark_chat_reply_read_impl(&state, &latest).unwrap());
        assert!(get_unread_chat_replies_impl(&state).unwrap().is_empty());
    }

    #[test]
    fn blocked_terminal_states_and_non_main_replies_never_create_a_marker() {
        let state = main_state();
        let _ = save_reply(&state, "first");
        let conn = state.db.lock().unwrap();
        conn.execute("DELETE FROM chat_reply_state", []).unwrap();
        let reply = ForegroundRunStore::new(state.db.clone());
        drop(conn);
        let reply = reply
            .project_session("personal-main")
            .unwrap()
            .pop()
            .unwrap();
        let conn = state.db.lock().unwrap();
        for status in [
            "running",
            "awaiting_confirmation",
            "needs_attention",
            "failed",
            "stopped",
        ] {
            conn.execute(
                "UPDATE task_runs SET status=?1 WHERE message_id='first'",
                [status],
            )
            .unwrap();
            record_completed_main_reply(&conn, &reply).unwrap();
            assert!(unread_targets(&conn, None).unwrap().is_empty());
        }
        conn.execute_batch(
            "UPDATE task_runs SET status='completed' WHERE message_id='first';
             UPDATE projects SET active_session_id=NULL WHERE id='personal';",
        )
        .unwrap();
        record_completed_main_reply(&conn, &reply).unwrap();
        assert!(unread_targets(&conn, None).unwrap().is_empty());
    }

    #[test]
    fn pending_main_is_a_live_decision_not_an_unread_reply() {
        let state = main_state();
        let unread = save_reply(&state, "old");
        let _ = save_turn(
            &state,
            "ask",
            crate::agent::AgentResponse::TextWithToolCalls {
                text: "private approval".into(),
                steps: vec![crate::agent::AgentStep {
                    call_id: "once".into(),
                    tool_name: "write_file".into(),
                    arguments: serde_json::json!({"path":"weekly.md","content":"private notes"}),
                    success: false,
                    confirmation_required: true,
                    confirmation_status: Some("pending".into()),
                    output: "Confirmation required: write_file".into(),
                    ..Default::default()
                }],
            },
        );
        let decision = ChatReplyTarget {
            workspace_id: "personal".into(),
            session_id: "personal-main".into(),
            message_id: "ask".into(),
            kind: Some(TargetKind::Approval),
        };
        let snapshot = || get_unread_chat_replies_impl(&state).unwrap();
        assert_eq!(snapshot(), vec![unread.clone(), decision.clone()]);
        assert_eq!(
            serde_json::to_value(&decision).unwrap(),
            serde_json::json!({
                "workspaceId":"personal","sessionId":"personal-main","messageId":"ask","kind":"approval"
            })
        );
        assert!(serde_json::to_value(&unread).unwrap().get("kind").is_none());
        assert!(!mark_chat_reply_read_impl(&state, &decision).unwrap());
        assert!(!claim_notification(&state, &decision).unwrap());
        assert!(mark_chat_reply_read_impl(&state, &unread).unwrap());
        let update = |sql| state.db.lock().unwrap().execute_batch(sql).unwrap();
        for change in [
             "UPDATE projects SET active_session_id=NULL WHERE id='personal'",
             "UPDATE sessions SET leaf_message_id='old' WHERE id='personal-main'",
             "UPDATE task_runs SET confirmation_state='none' WHERE message_id='ask'",
             "UPDATE agent_steps SET tool_output='Confirmation rejected'",
             "UPDATE messages SET is_provisional=1 WHERE id='ask'",
             "INSERT INTO automations(id,title,prompt,trigger_kind,trigger_value,created_at,updated_at)
              VALUES ('auto','test','test','daily','09:00',1,1);
              INSERT INTO automation_runs(id,automation_id,status,started_at,foreground_run_id)
              VALUES ('auto-run','auto','running',1,'ask')",
        ] {
            update("SAVEPOINT fixture");
            update(change);
            assert!(snapshot().is_empty(), "{change}");
            update("ROLLBACK TO fixture; RELEASE fixture");
        }
        assert_eq!(snapshot(), vec![decision]);
        crate::commands::message::cancel_agent_task_impl(&state, "personal-main", "ask").unwrap();
        assert!(snapshot().is_empty());
    }

    fn main_state() -> AppState {
        let state = crate::tests::test_app_state();
        prepare_main(&state);
        state
    }

    fn prepare_main(state: &AppState) {
        let conn = state.db.lock().unwrap();
        crate::db::migrate(&conn).unwrap();
        crate::commands::workspace::ensure_personal_workspace(&conn).unwrap();
    }

    fn save_reply(state: &AppState, id: &str) -> ChatReplyTarget {
        save_turn(
            state,
            id,
            crate::agent::AgentResponse::Text("private answer".into()),
        )
    }

    fn save_turn(
        state: &AppState,
        id: &str,
        response: crate::agent::AgentResponse,
    ) -> ChatReplyTarget {
        let store = ForegroundRunStore::new(state.db.clone())
            .track_chat_reply(crate::agent::ToolCancellation::new());
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "personal-main".into(),
                user_message_id: format!("{id}-user"),
                reply_id: id.into(),
                role: "user".into(),
                content: "private prompt".into(),
                text_attachments: Vec::new(),
                user_turn: ForegroundUserTurn::Append,
                now: 1,
            })
            .unwrap();
        let projected = project_agent_response("private prompt", response).unwrap();
        store
            .complete_with_mcp_revisions(&run, projected.clone(), &Default::default(), &[])
            .unwrap();
        assert!(store
            .complete_with_mcp_revisions(&run, projected, &Default::default(), &[])
            .is_err());
        get_unread_chat_replies_impl(state).unwrap().pop().unwrap()
    }
}
