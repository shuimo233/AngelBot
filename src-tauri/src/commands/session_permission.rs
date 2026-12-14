//! Local execution authority for exactly one conversation. A missing row
//! inherits the *live* default. Missing sessions and read errors never do.

use super::foreground_tool_surface::{
    agent_execution_permission_from_conn, normalize_agent_execution_permission,
};
use crate::AppState;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use tauri::State;

fn read_override(conn: &Connection, session_id: &str) -> Result<Option<String>, String> {
    if session_id.trim().is_empty() {
        return Err("缺少会话标识。".into());
    }
    let permission = conn
        .query_row(
            "SELECT p.permission FROM sessions s
             LEFT JOIN session_execution_permissions p ON p.session_id = s.id
             WHERE s.id = ?1",
            [session_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "会话不存在或已删除。".to_owned())?;
    permission
        .as_deref()
        .map(normalize_agent_execution_permission)
        .transpose()
        .map(|value| value.map(str::to_owned))
}

pub(crate) fn effective(conn: &Connection, session_id: &str) -> Result<String, String> {
    match read_override(conn, session_id)? {
        Some(value) => Ok(value),
        None => agent_execution_permission_from_conn(conn),
    }
}

#[tauri::command]
pub fn get_session_execution_permission(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<String>, String> {
    get_override(&state, &session_id)
}

pub(crate) fn get_override(state: &AppState, session_id: &str) -> Result<Option<String>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    read_override(&conn, session_id)
}

#[tauri::command]
pub fn set_session_execution_permission(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let tauri::ipc::InvokeBody::Json(args) = request.body() else {
        return Err("Execution permission must be supplied as JSON.".to_string());
    };
    set_from_payload(&state, args)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    session_id: String,
    // Require an explicit null for reset. An omitted field must never
    // remove a stricter override and expose a broader global default.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    permission: Option<String>,
}

pub(crate) fn set_from_payload(
    state: &AppState,
    args: &serde_json::Value,
) -> Result<Option<String>, String> {
    let change = Change::deserialize(args).map_err(|error| error.to_string())?;
    let mut conn = state.db.lock().map_err(|error| error.to_string())?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    read_override(&tx, &change.session_id)?;
    if let Some(value) = change.permission {
        tx.execute(
            "INSERT INTO session_execution_permissions (session_id, permission) VALUES (?1, ?2)
             ON CONFLICT(session_id) DO UPDATE SET permission = excluded.permission",
            params![
                change.session_id,
                normalize_agent_execution_permission(&value)?
            ],
        )
    } else {
        tx.execute(
            "DELETE FROM session_execution_permissions WHERE session_id = ?1",
            [&change.session_id],
        )
    }
    .map_err(|error| error.to_string())?;
    let saved = read_override(&tx, &change.session_id)?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, tests::test_app_state_with_connection};
    use serde_json::json;

    #[test]
    fn session_permission_persists_but_never_leaks_or_freezes_a_global_lease() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        let conn = db::init(&path).unwrap();
        db::migrate_through(&conn, 95).unwrap();
        conn.execute_batch(
            "INSERT INTO sessions(id, title, created_at, updated_at) VALUES ('other','Daily',1,1);
             INSERT INTO agent_permission_grants(scope, permission, expires_at, updated_at)
             VALUES ('global','workspace_auto',4102444800,1);",
        )
        .unwrap();
        db::migrate(&conn).unwrap();
        assert_eq!(effective(&conn, "personal-main").unwrap(), "workspace_auto");
        assert_eq!(read_override(&conn, "other").unwrap(), None);
        let state = test_app_state_with_connection(conn);
        set_from_payload(
            &state,
            &json!({"sessionId":"other","permission":"full_access"}),
        )
        .unwrap();
        drop(state);

        let conn = db::init(&path).unwrap();
        assert_eq!(effective(&conn, "other").unwrap(), "full_access");
        assert_eq!(effective(&conn, "personal-main").unwrap(), "workspace_auto");
        conn.execute("UPDATE agent_permission_grants SET expires_at=1", [])
            .unwrap();
        assert_eq!(effective(&conn, "personal-main").unwrap(), "ask");
        assert_eq!(effective(&conn, "other").unwrap(), "full_access");
        let state = test_app_state_with_connection(conn);
        set_from_payload(&state, &json!({"sessionId":"other","permission":null})).unwrap();
        assert_eq!(
            effective(&state.db.lock().unwrap(), "other").unwrap(),
            "ask"
        );
        super::super::message::set_agent_execution_permission_impl(&state, "full_access").unwrap();
        assert_eq!(
            effective(&state.db.lock().unwrap(), "other").unwrap(),
            "full_access"
        );
        set_from_payload(&state, &json!({"sessionId":"other","permission":"ask"})).unwrap();
        let conn = state.db.lock().unwrap();
        assert_eq!(effective(&conn, "other").unwrap(), "ask");
        assert_eq!(effective(&conn, "personal-main").unwrap(), "full_access");
        conn.execute("DELETE FROM sessions WHERE id='other'", [])
            .unwrap();
        assert!(effective(&conn, "other").is_err());
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('other','Daily',2,2)",
            [],
        )
        .unwrap();
        assert_eq!(read_override(&conn, "other").unwrap(), None);
    }

    #[test]
    fn session_permission_does_not_travel_with_conversation_backups() {
        let state = crate::tests::test_app_state();
        db::migrate(&state.db.lock().unwrap()).unwrap();
        set_from_payload(
            &state,
            &json!({"sessionId":"personal-main","permission":"full_access"}),
        )
        .unwrap();
        let backup = crate::commands::settings::export_data_impl(&state, None).unwrap();
        assert!(!backup.contains("session_execution_permissions"));
        let target = crate::tests::test_app_state();
        db::migrate(&target.db.lock().unwrap()).unwrap();
        crate::commands::settings::import_data_impl(&target, backup, None).unwrap();
        assert_eq!(get_override(&target, "personal-main").unwrap(), None);
        assert_eq!(
            effective(&target.db.lock().unwrap(), "personal-main").unwrap(),
            "ask"
        );
    }
}
