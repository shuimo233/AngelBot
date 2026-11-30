use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use tauri::State;

use crate::AppState;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QueueAction {
    Read,
    Add { id: String, text: String },
    Claim { id: String },
    Release { id: String },
    Edit { id: String, text: String },
    MoveUp { id: String },
    Remove { id: String },
}

#[derive(Debug, Serialize)]
pub struct QueuedFollowUp {
    id: String,
    text: String,
    unconfirmed: bool,
}

#[tauri::command]
pub fn composer_queue(
    state: State<'_, AppState>,
    session_id: String,
    action: QueueAction,
) -> Result<Vec<QueuedFollowUp>, String> {
    composer_queue_impl(&state, &session_id, action)
}

pub(crate) fn composer_queue_impl(
    state: &AppState,
    session_id: &str,
    action: QueueAction,
) -> Result<Vec<QueuedFollowUp>, String> {
    let mut conn = state.db.lock().map_err(|error| error.to_string())?;
    apply(&mut conn, session_id, action)
}

fn apply(
    conn: &mut Connection,
    session_id: &str,
    action: QueueAction,
) -> Result<Vec<QueuedFollowUp>, String> {
    use QueueAction::*;
    if let Add { text, .. } | Edit { text, .. } = &action {
        // Same prefix as isSecureWebSearchSetupDraft: even a partially typed
        // setup command belongs to the credential flow, never a durable draft.
        static SEARCH_SETUP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)^\s*(?:配置|设置|启用)\s*(?:联网搜索|web\s*search)").unwrap()
        });
        if SEARCH_SETUP.is_match(text) {
            return Err("联网搜索凭据请在当前任务结束后直接发送。".into());
        }
        if text.trim().is_empty() {
            return Err("待发消息不能为空。".into());
        }
    }
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let changed = match action {
        Read => Ok(1),
        Add { id, text } => enqueue(&tx, session_id, &id, &text),
        Claim { id } => tx.execute(
            "UPDATE composer_follow_ups SET unconfirmed=1 WHERE session_id=?1 AND id=?2 AND unconfirmed=0
             AND position=(SELECT MIN(position) FROM composer_follow_ups WHERE session_id=?1)",
            params![session_id, id],
        ),
        Release { id } => tx.execute(
            "UPDATE composer_follow_ups SET unconfirmed=0 WHERE session_id=?1 AND id=?2 AND unconfirmed=1",
            params![session_id, id],
        ),
        Edit { id, text } => tx.execute(
            "UPDATE composer_follow_ups SET text=?3 WHERE session_id=?1 AND id=?2 AND unconfirmed=0",
            params![session_id, id, text],
        ),
        MoveUp { id } => move_up(&tx, session_id, &id),
        Remove { id } => tx.execute(
            "DELETE FROM composer_follow_ups WHERE session_id=?1 AND id=?2",
            params![session_id, id],
        ),
    }.map_err(|error| error.to_string())?;
    if changed == 0 {
        return Err("队列已变化，请核对最新顺序。".into());
    }
    let items = {
        let mut stmt = tx.prepare("SELECT id,text,unconfirmed FROM composer_follow_ups WHERE session_id=?1 ORDER BY position")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([session_id], |r| {
                Ok(QueuedFollowUp {
                    id: r.get(0)?,
                    text: r.get(1)?,
                    unconfirmed: r.get(2)?,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };
    tx.commit().map_err(|error| error.to_string())?;
    Ok(items)
}

fn move_up(tx: &Transaction<'_>, session: &str, id: &str) -> rusqlite::Result<usize> {
    let pair = tx
        .query_row(
            "SELECT a.position,b.position,b.unconfirmed FROM composer_follow_ups a
         JOIN composer_follow_ups b ON b.session_id=a.session_id AND b.position<a.position
         WHERE a.session_id=?1 AND a.id=?2 AND a.unconfirmed=0 ORDER BY b.position DESC LIMIT 1",
            params![session, id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((current, previous, false)) = pair else {
        return Ok(0);
    };
    tx.execute(
        "UPDATE composer_follow_ups SET position=CASE position WHEN ?2 THEN ?3 ELSE ?2 END
         WHERE session_id=?1 AND position IN (?2,?3)",
        params![session, current, previous],
    )
}

fn enqueue(tx: &Transaction<'_>, session: &str, id: &str, text: &str) -> rusqlite::Result<usize> {
    // Retrying after a lost enqueue response must not append another copy,
    // including after the original queue item has already been delivered.
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM composer_follow_ups WHERE session_id=?1 AND id=?2)
             OR EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id=?2 AND role='user')",
        params![session, id],
        |row| row.get(0),
    )?;
    if exists {
        return Ok(1);
    }
    tx.execute(
        "INSERT INTO composer_follow_ups(id,session_id,position,text)
         SELECT ?2,?1,COALESCE(MAX(position),0)+1,?3 FROM composer_follow_ups WHERE session_id=?1",
        params![session, id, text],
    )
}

#[cfg(test)]
mod tests {
    use super::{apply, QueueAction::*};

    #[test]
    fn queue_never_stores_a_credential_setup_from_add_or_edit() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&db).unwrap();
        let session = "personal-main";
        apply(
            &mut db,
            session,
            Add {
                id: "safe".into(),
                text: "查资料".into(),
            },
        )
        .unwrap();
        for text in [
            "配置联网搜索 tavily dummy-value",
            "  设置 WEB Search",
            "启用 联网搜索",
        ] {
            assert!(apply(
                &mut db,
                session,
                Add {
                    id: "credential".into(),
                    text: text.into()
                }
            )
            .is_err());
            assert!(apply(
                &mut db,
                session,
                Edit {
                    id: "safe".into(),
                    text: text.into()
                }
            )
            .is_err());
        }
        let saved = apply(&mut db, session, Read).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].text, "查资料");
    }

    #[test]
    fn queue_reopens_with_receipts_unknowns_and_remaining_work_scoped_to_the_session() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.db");
        let mut db = crate::db::init(&path).unwrap();
        crate::db::migrate(&db).unwrap();
        let session = "personal-main";
        db.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('other','',1,1)",
            [],
        )
        .unwrap();
        let add = |id: &str| Add {
            id: id.into(),
            text: id.into(),
        };
        for id in ["accepted", "pending", "next"] {
            apply(&mut db, session, add(id)).unwrap();
        }
        assert_eq!(apply(&mut db, session, add("accepted")).unwrap().len(), 3);
        apply(&mut db, "other", add("other task")).unwrap();
        assert!(apply(
            &mut db,
            "other",
            Claim {
                id: "accepted".into()
            }
        )
        .is_err());
        assert!(apply(
            &mut db,
            session,
            Claim {
                id: "pending".into()
            }
        )
        .is_err());
        apply(
            &mut db,
            session,
            Claim {
                id: "accepted".into(),
            },
        )
        .unwrap();
        db.execute(
            "INSERT INTO messages(id,session_id,role,content,created_at)
                    VALUES('accepted',?1,'user','accepted',1)",
            [session],
        )
        .unwrap();
        drop(db);

        let mut db = crate::db::init(&path).unwrap();
        let items = apply(&mut db, session, add("accepted")).unwrap();
        assert_eq!(
            items
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>(),
            ["pending", "next"]
        );
        assert_eq!(apply(&mut db, "other", Read).unwrap()[0].id, "other task");
        apply(&mut db, session, MoveUp { id: "next".into() }).unwrap();
        let items = apply(
            &mut db,
            session,
            Edit {
                id: "next".into(),
                text: "edited".into(),
            },
        )
        .unwrap();
        assert_eq!((&items[0].id[..], &items[0].text[..]), ("next", "edited"));
        apply(&mut db, session, Claim { id: "next".into() }).unwrap();
        drop(db);

        let mut db = crate::db::init(&path).unwrap();
        assert!(apply(&mut db, session, Read).unwrap()[0].unconfirmed);
        assert!(apply(&mut db, session, Claim { id: "next".into() }).is_err());
        assert!(apply(
            &mut db,
            session,
            MoveUp {
                id: "pending".into()
            }
        )
        .is_err());
        assert!(apply(
            &mut db,
            session,
            Edit {
                id: "next".into(),
                text: "changed".into()
            }
        )
        .is_err());
        apply(&mut db, session, Remove { id: "next".into() }).unwrap();
        apply(
            &mut db,
            session,
            Claim {
                id: "pending".into(),
            },
        )
        .unwrap();
        let pending = apply(
            &mut db,
            session,
            Release {
                id: "pending".into(),
            },
        )
        .unwrap();
        assert!(!pending[0].unconfirmed);
        db.execute("DELETE FROM sessions WHERE id='other'", [])
            .unwrap();
        assert!(apply(&mut db, "other", Read).unwrap().is_empty());
    }
}
