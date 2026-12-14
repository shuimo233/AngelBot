use crate::AppState;
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::State;

const VISIBLE: &str = "c.scope='global' AND c.constraint_key LIKE 'interaction_preference:%'
    AND c.constraint_value!='' AND c.status IN ('active','disabled')
    AND (c.expires_at IS NULL OR c.expires_at>?1)
    AND (c.user_value IS NOT NULL OR c.source='explicit_user_preference'
        OR (c.evidence_count>=2 AND c.confidence>=0.7))";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRule {
    id: String,
    content: String,
    original: String,
    enabled: bool,
    source: String,
    conversation: Option<String>,
    source_time: i64,
}

#[derive(Deserialize)]
pub struct RuleInput {
    id: Option<String>,
    content: String,
}

#[tauri::command]
pub async fn get_library_rules(state: State<'_, AppState>) -> Result<Vec<LibraryRule>, String> {
    #[cfg(feature = "desktop-e2e")]
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        static FIRST_LIBRARY_READ: AtomicBool = AtomicBool::new(true);
        // Keep the real SQLite read pending long enough to capture the Windows loading UI.
        if std::env::var("ANGELBOT_DESKTOP_E2E_SUITE").as_deref() == Ok("library")
            && FIRST_LIBRARY_READ.swap(false, Ordering::Relaxed)
        {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
    }
    get_library_rules_impl(&state)
}

pub(crate) fn get_library_rules_impl(state: &AppState) -> Result<Vec<LibraryRule>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    list(&db).map_err(|e| e.to_string())
}

fn list(db: &Connection) -> rusqlite::Result<Vec<LibraryRule>> {
    let mut stmt = db.prepare(&format!(
        "SELECT c.id,COALESCE(c.user_value,c.constraint_value),c.constraint_value,c.status='active',
            c.source,s.title,COALESCE(m.created_at,c.created_at)
         FROM adaptive_constraints c
         LEFT JOIN messages m ON m.rowid=(
            SELECT original.rowid FROM adaptive_constraint_evidence e JOIN messages original
              ON e.session_id=original.session_id AND e.source='explicit_user:'||original.id
            WHERE e.constraint_key=c.constraint_key AND original.role='user'
              AND original.is_provisional=0 AND instr(original.content,c.constraint_value)>0
            ORDER BY original.created_at,original.rowid LIMIT 1)
         LEFT JOIN sessions s ON s.id=m.session_id
         WHERE {VISIBLE} ORDER BY c.updated_at DESC,c.id"
    ))?;
    let rows = stmt.query_map([Utc::now().timestamp()], |r| {
        Ok(LibraryRule {
            id: r.get(0)?,
            content: r.get(1)?,
            original: r.get(2)?,
            enabled: r.get(3)?,
            source: r.get(4)?,
            conversation: r.get(5)?,
            source_time: r.get(6)?,
        })
    })?;
    rows.collect()
}

#[tauri::command]
pub fn save_library_rule(state: State<AppState>, input: RuleInput) -> Result<(), String> {
    save_library_rule_impl(&state, input)
}

pub(crate) fn save_library_rule_impl(state: &AppState, input: RuleInput) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    save(&db, input)
}

fn save(db: &Connection, input: RuleInput) -> Result<(), String> {
    let content = input.content.trim();
    if content.is_empty() || content.chars().count() > 2000 {
        return Err("约定内容须为 1 至 2000 个字符".into());
    }
    let now = Utc::now().timestamp();
    if let Some(id) = input.id {
        let changed = db
            .execute(
                &format!(
            "UPDATE adaptive_constraints AS c SET user_value=?2,updated_at=?1,expires_at=NULL
             WHERE {VISIBLE} AND c.id=?3"),
                params![now, content, id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("这条约定已失效或不存在".into());
        }
    } else {
        let id = uuid::Uuid::new_v4().to_string();
        db.execute("INSERT INTO adaptive_constraints
            (id,scope,constraint_key,constraint_value,user_value,source,status,confidence,created_at,updated_at)
            VALUES (?1,'global',?2,?3,?3,'library_user','active',1,?4,?4)",
            params![id,format!("interaction_preference:manual:{id}"),content,now]).map_err(|e|e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_library_rule_enabled(
    state: State<AppState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    set_library_rule_enabled_impl(&state, &id, enabled)
}

pub(crate) fn set_library_rule_enabled_impl(
    state: &AppState,
    id: &str,
    enabled: bool,
) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    set_enabled(&db, id, enabled)
}

fn set_enabled(db: &Connection, id: &str, enabled: bool) -> Result<(), String> {
    let changed = db
        .execute(
            &format!(
                "UPDATE adaptive_constraints AS c SET status=?2,expires_at=NULL
        WHERE {VISIBLE} AND c.id=?3"
            ),
            params![
                Utc::now().timestamp(),
                if enabled { "active" } else { "disabled" },
                id
            ],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("这条约定已失效或不存在".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::adaptive_constraints::{
        dismiss_learned_preference, find_preferences, project_for_session,
        record_explicit_preference,
    };

    #[test]
    fn library_rule_correction_keeps_evidence_and_controls_actual_recall() {
        let db = Connection::open_in_memory().unwrap();
        crate::db::migrate(&db).unwrap();
        db.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','工作周报',1,1);
            INSERT INTO messages(id,session_id,role,content,created_at) VALUES('m','s','user','以后先给结论。',1);").unwrap();
        let quote = "以后先给结论。";
        assert!(record_explicit_preference(&db, "s", "m", quote, quote).unwrap());
        let initial = list(&db).unwrap().pop().unwrap();
        assert_eq!(initial.conversation.as_deref(), Some("工作周报"));
        let id = initial.id;
        let amended = "给新同事写周报时，开头先交代项目背景。";
        save(
            &db,
            RuleInput {
                id: Some(id.clone()),
                content: amended.into(),
            },
        )
        .unwrap();
        assert!(!record_explicit_preference(&db, "s", "m", quote, quote).unwrap());
        let edited = list(&db).unwrap().pop().unwrap();
        assert_eq!(
            (edited.original.as_str(), edited.content.as_str()),
            (quote, amended)
        );
        assert_eq!(edited.conversation.as_deref(), Some("工作周报"));
        assert_eq!(
            project_for_session(&db, "s").unwrap().records[0].value,
            amended
        );
        let found = find_preferences(&db, "新同事", 10, false, false).unwrap();
        assert_eq!(found.records[0].content, amended);
        assert!(
            found.records[0].source_position().is_none(),
            "editor text must not inherit the original message timestamp"
        );
        set_enabled(&db, &id, false).unwrap();
        assert!(!list(&db).unwrap()[0].enabled);
        assert!(project_for_session(&db, "s").unwrap().records.is_empty());
        assert!(find_preferences(&db, "新同事", 10, false, false)
            .unwrap()
            .records
            .is_empty());
        set_enabled(&db, &id, true).unwrap();
        assert_eq!(
            project_for_session(&db, "s").unwrap().records[0].value,
            amended
        );
        save(
            &db,
            RuleInput {
                id: None,
                content: "开会时先给议程".into(),
            },
        )
        .unwrap();
        assert!(
            find_preferences(&db, "议程", 10, false, false)
                .unwrap()
                .records[0]
                .explicit
        );
        dismiss_learned_preference(&db, &id).unwrap();
        assert!(!list(&db).unwrap().iter().any(|r| r.id == id));
        assert!(set_enabled(&db, &id, true).is_err());
    }
}
