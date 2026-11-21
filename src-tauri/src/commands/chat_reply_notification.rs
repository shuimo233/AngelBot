//! Host notification for newly completed, user-initiated workspace Main replies.

use super::foreground_message_contracts::Message;
use super::settings;
use crate::AppState;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, WebviewWindow};

const TITLE: &str = "AngelBot · 回复完成";
const BODY: &str = "有一条新的回复，可返回 AngelBot 查看。";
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatReplyTarget {
    workspace_id: String,
    session_id: String,
    message_id: String,
}

fn completed_main_target(
    state: &AppState,
    reply: &Message,
) -> Result<Option<ChatReplyTarget>, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    conn.query_row(
        "SELECT p.id, s.id, m.id
         FROM messages m
         JOIN task_runs r ON r.message_id = m.id AND r.session_id = m.session_id
         JOIN sessions s ON s.id = m.session_id AND s.leaf_message_id = m.id
         JOIN projects p ON p.id = s.project_id AND p.active_session_id = s.id
         WHERE m.id = ?1 AND m.session_id = ?2 AND m.role = 'assistant'
           AND m.is_provisional = 0 AND r.status = 'completed'",
        params![reply.id, reply.session_id],
        |row| {
            Ok(ChatReplyTarget {
                workspace_id: row.get(0)?,
                session_id: row.get(1)?,
                message_id: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn notify_with(
    state: &AppState,
    reply: &Message,
    foreground: impl FnOnce() -> bool,
    show: impl FnOnce(ChatReplyTarget, &str, &str) -> Result<(), String>,
) -> Result<bool, String> {
    if foreground() {
        return Ok(false);
    }
    let Some(target) = completed_main_target(state, reply)? else {
        return Ok(false);
    };
    settings::request_notification_with(state, "chat_reply", TITLE, BODY, |title, body| {
        show(target, title, body)
    })
}

/// This is called only from the turn that just committed its reply and terminal
/// event. Reopening the chat or replaying either record has no delivery path.
pub(crate) fn notify_saved_reply(state: &AppState, app: &AppHandle, reply: &Message) {
    let result = notify_with(
        state,
        reply,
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
    );
    if let Err(error) = result {
        eprintln!("[ChatReplyNotification] 无法请求通知: {error}");
    }
}

#[cfg(windows)]
fn show_notification(
    app: &AppHandle,
    target: ChatReplyTarget,
    title: &str,
    body: &str,
) -> Result<(), String> {
    use tauri::Emitter;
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
        let state = crate::tests::test_app_state();
        {
            let conn = state.db.lock().unwrap();
            crate::db::migrate(&conn).unwrap();
            crate::commands::workspace::ensure_personal_workspace(&conn).unwrap();
        }
        let store = ForegroundRunStore::new(state.db.clone());
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "personal-main".into(),
                user_message_id: "user".into(),
                reply_id: "reply".into(),
                role: "user".into(),
                content: "private prompt".into(),
                text_attachments: Vec::new(),
                user_turn: ForegroundUserTurn::Append,
                now: 1,
            })
            .unwrap();
        let projected = project_agent_response(
            "private prompt",
            crate::agent::AgentResponse::Text("private answer".into()),
        )
        .unwrap();
        let reply = store
            .complete_with_mcp_revisions(&run, projected.clone(), &Default::default())
            .unwrap();
        assert!(store
            .complete_with_mcp_revisions(&run, projected, &Default::default())
            .is_err());
        let unexpected = |_, _: &str, _: &str| panic!("should not request a notification");
        assert!(!notify_with(&state, &reply, || true, unexpected).unwrap());
        assert!(notify_with(
            &state,
            &reply,
            || false,
            |target, title, body| {
                assert_eq!(
                    target,
                    ChatReplyTarget {
                        workspace_id: "personal".into(),
                        session_id: "personal-main".into(),
                        message_id: "reply".into(),
                    }
                );
                assert_eq!(title, "AngelBot · 回复完成");
                assert_eq!(body, "有一条新的回复，可返回 AngelBot 查看。");
                Ok(())
            }
        )
        .unwrap());
        settings::save_notification_settings_impl(
            &state,
            settings::NotificationSettings {
                chat_reply: false,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!notify_with(&state, &reply, || false, unexpected).unwrap());
        settings::save_notification_settings_impl(&state, Default::default()).unwrap();
        let set = |sql: &str| state.db.lock().unwrap().execute_batch(sql).unwrap();
        for status in [
            "running",
            "awaiting_confirmation",
            "needs_attention",
            "failed",
            "stopped",
        ] {
            state
                .db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE task_runs SET status=?1 WHERE message_id='reply'",
                    [status],
                )
                .unwrap();
            assert!(!notify_with(&state, &reply, || false, unexpected).unwrap());
        }
        set(
            "UPDATE task_runs SET status='completed' WHERE message_id='reply';
             UPDATE messages SET is_provisional=1 WHERE id='reply';",
        );
        assert!(!notify_with(&state, &reply, || false, unexpected).unwrap());
        set("UPDATE messages SET is_provisional=0 WHERE id='reply';
             UPDATE projects SET active_session_id=NULL WHERE id='personal';");
        assert!(!notify_with(&state, &reply, || false, unexpected).unwrap());
    }
}
