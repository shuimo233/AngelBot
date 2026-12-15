//! Memory and profile commands with frequency decay system
//!
//! Features:
//!   - Vector similarity for memory activation
//!   - Exponential decay for forgotten memories
//!   - Three-stage forgetting: active -> summarized -> archived -> deleted

use crate::vector;
use crate::AppState;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use tauri::State;

pub(crate) const MEMORY_CONTROLS_SETTING: &str = "memory_controls";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControls {
    pub use_long_term_memory: bool,
    pub evolution_enabled: bool,
}

impl MemoryControls {
    pub(crate) const OFF: Self = Self {
        use_long_term_memory: false,
        evolution_enabled: false,
    };

    pub(crate) fn can_learn(self) -> bool {
        self.use_long_term_memory && self.evolution_enabled
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryControlUpdate {
    use_long_term_memory: Option<bool>,
    evolution_enabled: Option<bool>,
}

pub(crate) fn read_memory_controls(conn: &Connection) -> Result<Option<MemoryControls>, String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key=?1",
        [MEMORY_CONTROLS_SETTING],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("无法读取记忆开关: {err}"))?
    .map(|value| serde_json::from_str(&value).map_err(|err| format!("记忆开关格式无效: {err}")))
    .transpose()
}

pub(crate) fn write_memory_controls(
    conn: &Connection,
    controls: MemoryControls,
) -> Result<(), String> {
    let value = serde_json::to_string(&controls).map_err(|err| err.to_string())?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![MEMORY_CONTROLS_SETTING, value, Utc::now().timestamp()],
    )
    .map_err(|err| format!("无法保存记忆开关: {err}"))?;
    Ok(())
}

#[tauri::command]
pub fn initialize_memory_controls(
    state: State<AppState>,
    legacy: MemoryControls,
) -> Result<MemoryControls, String> {
    initialize_memory_controls_impl(&state, legacy)
}

pub(crate) fn initialize_memory_controls_impl(
    state: &AppState,
    legacy: MemoryControls,
) -> Result<MemoryControls, String> {
    let conn = state.db.lock().map_err(|err| err.to_string())?;
    if let Some(controls) = read_memory_controls(&conn)? {
        return Ok(controls);
    }
    write_memory_controls(&conn, legacy)?;
    Ok(legacy)
}

#[tauri::command]
pub fn set_memory_controls(
    state: State<AppState>,
    update: MemoryControlUpdate,
) -> Result<MemoryControls, String> {
    set_memory_controls_impl(&state, update)
}

pub(crate) fn set_memory_controls_impl(
    state: &AppState,
    update: MemoryControlUpdate,
) -> Result<MemoryControls, String> {
    let conn = state.db.lock().map_err(|err| err.to_string())?;
    let current = read_memory_controls(&conn)?.unwrap_or(MemoryControls::OFF);
    let controls = MemoryControls {
        use_long_term_memory: update
            .use_long_term_memory
            .unwrap_or(current.use_long_term_memory),
        evolution_enabled: update
            .evolution_enabled
            .unwrap_or(current.evolution_enabled),
    };
    write_memory_controls(&conn, controls)?;
    Ok(controls)
}

/// Preserve the two owner-selected switches when a confirmation/retry creates
/// an internal request without frontend preferences. Never copy user facts or
/// overwrite the other session metadata (including automatic-review cursors).
pub(crate) fn resolve_reply_memory_controls(
    conn: &rusqlite::Connection,
    session_id: &str,
    requested_memory: Option<bool>,
    requested_learning: Option<bool>,
) -> Result<(bool, bool), String> {
    let stored = conn
        .query_row(
            "SELECT json_type(COALESCE(metadata,'{}')),
                json_extract(metadata,'$.replyMemory.useLongTermMemory'),
                json_extract(metadata,'$.replyMemory.evolutionEnabled')
         FROM sessions WHERE id=?1",
            [session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<bool>>(1)?,
                    row.get::<_, Option<bool>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("无法读取会话记忆设置: {e}"))?;
    if stored.as_ref().is_some_and(|(kind, _, _)| kind != "object") {
        return Err("会话元数据不是对象，未更改记忆设置。".into());
    }
    let saved_memory = stored.as_ref().and_then(|(_, memory, _)| *memory);
    let saved_learning = stored.as_ref().and_then(|(_, _, learning)| *learning);
    let host_controls = read_memory_controls(conn)?;
    let memory = host_controls
        .map(|controls| controls.use_long_term_memory)
        .or(requested_memory)
        .or(saved_memory)
        .unwrap_or(true);
    let learning = host_controls
        .map(|controls| controls.evolution_enabled)
        .or(requested_learning)
        .or(saved_learning)
        .unwrap_or(true);
    if (host_controls.is_some() || requested_memory.is_some() || requested_learning.is_some())
        && (saved_memory != Some(memory) || saved_learning != Some(learning))
    {
        let controls = serde_json::json!({"useLongTermMemory":memory,"evolutionEnabled":learning});
        let changed = conn.execute(
            "UPDATE sessions SET metadata=json_set(COALESCE(metadata,'{}'),'$.replyMemory',json(?2)) WHERE id=?1",
            params![session_id, controls.to_string()],
        ).map_err(|e| format!("无法保存会话记忆设置: {e}"))?;
        if changed == 0 {
            return Err("会话不存在，无法保存记忆设置。".into());
        }
    }
    // Do not retroactively learn the interval in which either switch was off.
    // On re-enable, leave the newest user turn eligible; it may itself contain
    // the new explicit request. Optional cursor damage must not block chat.
    if !memory || !learning || saved_memory == Some(false) || saved_learning == Some(false) {
        let advance = (|| -> Result<(), String> {
            let (metadata, mut state) = automatic_review_state(conn, session_id)?;
            let inputs = automatic_review_inputs(conn, session_id, &state)?;
            let target = inputs.iter().rev().nth(usize::from(memory && learning));
            if let Some(target) = target {
                state.through_created_at = target.created_at;
                state.through_message_id = Some(target.id.clone());
                save_automatic_review_state(conn, session_id, metadata, &state)?;
            }
            Ok(())
        })();
        if let Err(error) = advance {
            eprintln!("[Memory] Automatic learning boundary deferred: {error}");
        }
    }
    Ok((memory, learning))
}

#[tauri::command]
pub fn get_learned_preferences(
    state: State<AppState>,
    query: Option<String>,
) -> Result<Vec<crate::agent::adaptive_constraints::LearnedPreference>, String> {
    get_learned_preferences_impl(&state, query.as_deref())
}

pub(crate) fn get_learned_preferences_impl(
    state: &AppState,
    query: Option<&str>,
) -> Result<Vec<crate::agent::adaptive_constraints::LearnedPreference>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    match query.map(str::trim).filter(|query| !query.is_empty()) {
        Some(query) => {
            crate::agent::adaptive_constraints::find_preferences(&conn, query, 50, true, false)
                .map(|result| result.records)
        }
        None => crate::agent::adaptive_constraints::learned_preferences(&conn),
    }
}

#[tauri::command]
pub fn dismiss_learned_preference(state: State<AppState>, id: String) -> Result<(), String> {
    dismiss_learned_preference_impl(&state, &id)
}

pub(crate) fn dismiss_learned_preference_impl(state: &AppState, id: &str) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    crate::agent::adaptive_constraints::dismiss_learned_preference(&conn, id)
}

// ============================================
// Memory Types
// ============================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Memory {
    pub id: String,
    pub scope: String,
    pub category: String,
    pub content: String,
    pub importance: i32,
    pub source: String,
    // 频率遗忘系统字段
    pub frequency: i32,
    pub last_mentioned: Option<i64>,
    pub is_permanent: bool,
    pub embedding: Option<Vec<u8>>,
    pub decay_factor: f64,
    pub forget_stage: String,
    pub created_at: i64,
    pub updated_at: i64,
    // 去重字段
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
}

/// Compute a SHA-256 content hash from scope + category + content.
fn compute_content_hash(scope: &str, category: &str, content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(scope.as_bytes());
    hasher.update(b":");
    hasher.update(category.as_bytes());
    hasher.update(b":");
    hasher.update(content.as_bytes());
    hex::encode(hasher.finalize())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryInput {
    pub id: String,
    pub scope: String,
    pub category: String,
    pub content: String,
    pub importance: i32,
    pub source: String,
    #[serde(rename = "isPermanent", alias = "is_permanent")]
    pub is_permanent: Option<bool>,
    /// Direct writes are only accepted after a user explicitly confirms the
    /// addition in the knowledge UI. Background learning and agent tools use
    /// their own audited paths and cannot impersonate this source.
    #[serde(default, rename = "userConfirmed")]
    pub user_confirmed: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateMemoryRequest {
    pub id: String,
    #[serde(default, rename = "expectedScope")]
    pub expected_scope: Option<String>,
    pub scope: String,
    pub category: String,
    pub content: String,
    pub importance: i32,
    #[serde(rename = "isPermanent")]
    pub is_permanent: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryConfig {
    pub similarity_threshold: f64,
    pub base_decay_rate: f64,
    pub forget_threshold: f64,
    pub max_active_memories: i32,
    pub enable_vector: bool,
}

impl Default for MemoryConfig {
    fn default() -> Self {
        Self {
            similarity_threshold: 0.7,
            base_decay_rate: 0.9,
            forget_threshold: 0.5,
            max_active_memories: 100,
            enable_vector: false,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FrequencyUpdate {
    pub memory_id: String,
    pub similarity_score: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ForgetResult {
    pub memory_id: String,
    pub stage: String,
    pub action: String,
    pub new_content: Option<String>,
}

// ============================================
// Memory Commands
// ============================================

#[tauri::command]
pub fn get_memories(
    state: State<AppState>,
    include_replaced: Option<bool>,
) -> Result<Vec<Memory>, String> {
    get_memories_impl(&state, include_replaced.unwrap_or(false))
}

pub(crate) fn get_memories_impl(
    state: &AppState,
    include_replaced: bool,
) -> Result<Vec<Memory>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    list_memories(&conn, include_replaced)
}

fn list_memories(
    conn: &rusqlite::Connection,
    include_replaced: bool,
) -> Result<Vec<Memory>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, category, content, importance, source,
                    frequency, last_mentioned, is_permanent, embedding,
                    decay_factor, forget_stage, created_at, updated_at, superseded_by
             FROM memories
             WHERE forget_stage != 'deleted' AND (?1 OR superseded_by IS NULL)
             ORDER BY is_permanent DESC, importance DESC, updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([include_replaced], |r| {
            Ok(Memory {
                id: r.get(0)?,
                scope: r.get(1)?,
                category: r.get(2)?,
                content: r.get(3)?,
                importance: r.get(4)?,
                source: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                frequency: r.get::<_, Option<i32>>(6)?.unwrap_or(0),
                last_mentioned: r.get(7)?,
                is_permanent: r.get::<_, Option<i32>>(8)?.unwrap_or(0) == 1,
                embedding: r.get(9)?,
                decay_factor: r.get::<_, Option<f64>>(10)?.unwrap_or(1.0),
                forget_stage: r
                    .get::<_, Option<String>>(11)?
                    .unwrap_or_else(|| "active".to_string()),
                created_at: r
                    .get::<_, Option<i64>>(12)?
                    .unwrap_or_else(|| Utc::now().timestamp()),
                updated_at: r
                    .get::<_, Option<i64>>(13)?
                    .unwrap_or_else(|| Utc::now().timestamp()),
                content_hash: None,
                superseded_by: r.get(14)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_memory(state: State<AppState>, memory: MemoryInput) -> Result<String, String> {
    save_memory_for_state(&state, memory)
}

pub(crate) fn save_memory_for_state(
    state: &AppState,
    memory: MemoryInput,
) -> Result<String, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    save_memory_impl(&conn, memory)
}

fn save_memory_impl(conn: &Connection, memory: MemoryInput) -> Result<String, String> {
    validate_direct_memory_write(&memory)?;
    save_confirmed_memory_record(conn, memory)
}

/// Shared storage for the explicit UI action and the approved memory tool.
pub(crate) fn save_confirmed_memory_record(
    conn: &Connection,
    memory: MemoryInput,
) -> Result<String, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let content_hash = compute_content_hash(&memory.scope, &memory.category, &memory.content);
    // Match the actual record. Older agent edits could leave an outdated hash.
    let existing = tx
        .query_row(
            "SELECT id, forget_stage, superseded_by IS NOT NULL FROM memories
             WHERE scope=?1 AND category=?2 AND content=?3 AND forget_stage!='deleted'
             ORDER BY (superseded_by IS NULL AND forget_stage='active') DESC, updated_at DESC, id
             LIMIT 1",
            params![memory.scope, memory.category, memory.content],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some((id, stage, replaced)) = existing {
        if replaced {
            return Err("相同正文已有替代记录。请在长期记忆中核对替代关系。".into());
        }
        if stage != "active" {
            return Err("相同正文已存在，但未参与召回。请在长期记忆中核对这条记录。".into());
        }
        tx.execute(
            "UPDATE memories SET frequency=frequency+1, last_mentioned=?1, updated_at=?1,
                 is_permanent=max(is_permanent, ?2) WHERE id=?3",
            params![now, memory.is_permanent.unwrap_or(false), id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO memory_history (id, memory_id, operation, details, created_at)
             VALUES (?1, ?2, 'dedup', ?3, ?4)",
            params![
                uuid::Uuid::new_v4().to_string(),
                id,
                "Duplicate content confirmed by user",
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(id);
    }

    // Reclaim a stale hash or a deleted record's hash. The original row and
    // its history remain intact. The new record comes from this explicit save.
    release_stale_memory_hash(
        &tx,
        &content_hash,
        &memory.scope,
        &memory.category,
        &memory.content,
    )?;
    tx.execute(
        "INSERT INTO memories (id, scope, category, content, importance, source,
                               frequency, last_mentioned, is_permanent, decay_factor,
                               forget_stage, content_hash, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, 1.0, 'active', ?9, ?7, ?7)",
        params![
            memory.id,
            memory.scope,
            memory.category,
            memory.content,
            memory.importance,
            memory.source,
            now,
            memory.is_permanent.unwrap_or(false),
            content_hash
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO memory_history (id, memory_id, operation, new_content, created_at)
         VALUES (?1, ?2, 'create', ?3, ?4)",
        params![
            uuid::Uuid::new_v4().to_string(),
            memory.id,
            memory.content,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(memory.id)
}

fn release_stale_memory_hash(
    conn: &Connection,
    hash: &str,
    scope: &str,
    category: &str,
    content: &str,
) -> Result<(), String> {
    conn.execute(
        "UPDATE memories SET content_hash=NULL WHERE content_hash=?1
           AND (forget_stage='deleted' OR scope<>?2 OR category<>?3 OR content<>?4)",
        params![hash, scope, category, content],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Guard the public IPC entry point for durable memories.
///
/// `save_memory` is the path used by the user's Knowledge UI. It must not be
/// repurposed by automatic evolution or a model tool call: those paths either
/// collect bounded adaptive preferences or require proposal acceptance.
fn validate_direct_memory_write(memory: &MemoryInput) -> Result<(), String> {
    if memory.source != "user" {
        return Err(
            "Long-term memories may only be created from an explicit user action".to_string(),
        );
    }
    if !memory.user_confirmed {
        return Err("Explicit user confirmation is required to save long-term memory".to_string());
    }
    if memory.content.trim().is_empty() {
        return Err("Cannot save an empty memory".to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn delete_memory(state: State<AppState>, id: String) -> Result<(), String> {
    delete_memory_impl(&state, &id)
}

pub(crate) fn delete_memory_impl(state: &AppState, id: &str) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    delete_memory_in_conn(&conn, id)
}

fn delete_memory_in_conn(conn: &Connection, id: &str) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    // Unlink predecessors before deleting their replacement. A predecessor
    // remains outside recall even if an older version recorded it as active
    // or summarized.
    tx.execute(
        "INSERT INTO memory_history (id, memory_id, operation, created_at)
         SELECT lower(hex(randomblob(16))), id, 'replacement_deleted', ?2
         FROM memories WHERE superseded_by = ?1 AND id <> ?1",
        params![id, now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE memories
         SET superseded_by = NULL,
             forget_stage = CASE WHEN forget_stage IN ('active', 'summarized') THEN 'paused' ELSE forget_stage END,
             updated_at = ?2
         WHERE superseded_by = ?1",
        params![id, now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM memory_history WHERE memory_id = ?1", [id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM memory_index WHERE memory_id = ?1", [id])
        .map_err(|e| e.to_string())?;
    purge_memory_embedding(&tx, id)?;
    tx.execute("DELETE FROM memories WHERE id = ?1", [id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

fn update_memory_impl(conn: &rusqlite::Connection, req: UpdateMemoryRequest) -> Result<(), String> {
    update_memory_record(conn, &req.id, &req.content, Some(&req))
}

pub(crate) fn update_memory_content_impl(
    conn: &Connection,
    id: &str,
    content: &str,
) -> Result<(), String> {
    update_memory_record(conn, id, content, None)
}

fn update_memory_record(
    conn: &Connection,
    id: &str,
    content: &str,
    settings: Option<&UpdateMemoryRequest>,
) -> Result<(), String> {
    if content.trim().is_empty() {
        return Err("记忆正文不能为空。".into());
    }
    let transaction = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let conn = &transaction;
    let now = Utc::now().timestamp();
    let existing = conn
        .query_row(
            "SELECT scope, category, content, importance, is_permanent FROM memories
             WHERE id = ?1 AND superseded_by IS NULL AND forget_stage != 'deleted'",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i32>(3)?,
                    r.get::<_, i32>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "找不到可修改的记忆。".to_string())?;

    // A content edit from a stale window must never undo a scope restriction.
    // Legacy callers without a snapshot may still edit within the current scope.
    if let Some(req) = settings {
        if req.expected_scope.as_deref().unwrap_or(&req.scope) != existing.0 {
            return Err("适用范围已变更，请重新打开条目并核对范围。".into());
        }
    }

    let (scope, category, importance, is_permanent) = settings.map_or(
        (
            existing.0.as_str(),
            existing.1.as_str(),
            existing.3,
            existing.4,
        ),
        |req| {
            (
                req.scope.as_str(),
                req.category.as_str(),
                req.importance,
                req.is_permanent as i32,
            )
        },
    );

    let content_hash = compute_content_hash(scope, category, content);
    if existing.0 != scope || existing.1 != category || existing.2 != content {
        let duplicate: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM memories WHERE id<>?1 AND scope=?2
             AND category=?3 AND content=?4 AND forget_stage!='deleted')",
                params![id, scope, category, content],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if duplicate {
            return Err("已有相同正文的记忆，请核对现有记录或使用替代。".into());
        }
        release_stale_memory_hash(conn, &content_hash, scope, category, content)?;
    }

    if existing.2 != content {
        invalidate_memory_vector(conn, id)?;
    }
    let changed = conn
        .execute(
            "UPDATE memories
             SET scope = ?1, category = ?2, content = ?3, importance = ?4,
                 is_permanent = ?5, content_hash = ?6, updated_at = ?7,
                 embedding = CASE WHEN content <> ?3 THEN NULL ELSE embedding END
             WHERE id = ?8",
            params![
                scope,
                category,
                content,
                importance,
                is_permanent,
                &content_hash,
                now,
                id
            ],
        )
        .map_err(|e| e.to_string())?;

    if changed == 0 {
        return Err("Memory not found".to_string());
    }

    let details = format!(
        "scope:{}->{}, category:{}->{}, importance:{}->{}, permanent:{}->{}",
        existing.0, scope, existing.1, category, existing.3, importance, existing.4, is_permanent
    );
    let history_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO memory_history (id, memory_id, operation, previous_content, new_content, details, created_at)
         VALUES (?1, ?2, 'update', ?3, ?4, ?5, ?6)",
        params![history_id, id, existing.2, content, details, now],
    )
    .map_err(|e| e.to_string())?;

    transaction.commit().map_err(|e| e.to_string())
}

fn has_memory_vector_table(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='memory_vectors' AND type='table')",
        [],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

fn invalidate_memory_vector(conn: &Connection, id: &str) -> Result<(), String> {
    if has_memory_vector_table(conn)? {
        let rowid = conn
            .query_row(
                "SELECT rowid FROM memory_vector_map WHERE memory_id = ?1",
                [id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(rowid) = rowid {
            crate::vector_store::delete_embedding(conn, rowid)?;
        }
    }
    Ok(())
}

fn purge_memory_embedding(conn: &Connection, id: &str) -> Result<(), String> {
    invalidate_memory_vector(conn, id)?;
    conn.execute("DELETE FROM memory_vector_map WHERE memory_id = ?1", [id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) fn clear_memory_vectors(conn: &Connection) -> Result<(), String> {
    if has_memory_vector_table(conn)? {
        conn.execute("DELETE FROM memory_vectors", [])
            .map_err(|e| e.to_string())?;
    }
    conn.execute("DELETE FROM memory_vector_map", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn update_memory(state: State<AppState>, req: UpdateMemoryRequest) -> Result<(), String> {
    update_memory_for_state(&state, req)
}

pub(crate) fn update_memory_for_state(
    state: &AppState,
    req: UpdateMemoryRequest,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    update_memory_impl(&conn, req)
}

// ============================================
// Frequency Decay Commands
// ============================================

#[tauri::command]
pub fn update_memory_frequency(
    state: State<AppState>,
    updates: Vec<FrequencyUpdate>,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();

    for update in updates {
        // Only boost frequency if similarity exceeds threshold
        let config = MemoryConfig::default();
        if update.similarity_score >= config.similarity_threshold {
            conn.execute(
                r#"UPDATE memories SET
                   frequency = frequency + 1,
                   last_mentioned = ?1,
                   decay_factor = 1.0,
                   updated_at = ?1
                   WHERE id = ?2"#,
                params![now, update.memory_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn decay_memories(state: State<AppState>) -> Result<i32, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let (decayed, _) = decay_active_memories(&tx, now, false)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(decayed)
}

// The standalone command marks the stage. Batch maintenance also shortens
// newly summarized content and invalidates embeddings when the text changes.
fn decay_active_memories(
    conn: &Connection,
    now: i64,
    shorten_summaries: bool,
) -> Result<(i32, i32), String> {
    let config = MemoryConfig::default();
    let mut statement = conn
        .prepare(
            "SELECT id, COALESCE(frequency, 0), last_mentioned, COALESCE(decay_factor, 1.0)
             FROM memories WHERE is_permanent = 0 AND forget_stage = 'active'
               AND superseded_by IS NULL AND last_mentioned IS NOT NULL",
        )
        .map_err(|e| e.to_string())?;
    // Finish reading before changing the table. Fetch a body only when it
    // actually needs shortening, so the batch never buffers all memory text.
    let candidates = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i32>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, f64>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut read_content = conn
        .prepare("SELECT content FROM memories WHERE id=?1")
        .map_err(|e| e.to_string())?;
    let mut update_factor = conn
        .prepare("UPDATE memories SET decay_factor=?1, forget_stage=?2, updated_at=?3 WHERE id=?4")
        .map_err(|e| e.to_string())?;
    let mut decayed = 0;
    let mut summarized = 0;
    for (id, frequency, last_mentioned, factor) in candidates {
        let days = (now - last_mentioned) as f64 / 86400.0;
        let new_factor = factor * config.base_decay_rate.powf(days);
        let below_threshold = f64::from(frequency) * new_factor < config.forget_threshold;
        if below_threshold && shorten_summaries {
            let content = read_content
                .query_row([&id], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            summarize_for_forgetting(conn, &id, content, now, Some(new_factor))?;
            summarized += 1;
        } else {
            let stage = if below_threshold {
                "summarized"
            } else {
                "active"
            };
            update_factor
                .execute(params![new_factor, stage, now, id])
                .map_err(|e| e.to_string())?;
        }
        decayed += 1;
    }
    Ok((decayed, summarized))
}

#[tauri::command]
pub fn get_memories_to_forget(
    state: State<AppState>,
    config: Option<MemoryConfig>,
) -> Result<Vec<Memory>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let cfg = config.unwrap_or_default();
    let threshold = cfg.forget_threshold;

    let mut stmt = conn
        .prepare(
            "SELECT id, scope, category, content, importance, source,
                    frequency, last_mentioned, is_permanent, embedding,
                    decay_factor, forget_stage, created_at, updated_at
             FROM memories
             WHERE is_permanent = 0
               AND forget_stage IN ('active', 'summarized') AND superseded_by IS NULL
               AND (frequency * decay_factor) < ?1
             ORDER BY (frequency * decay_factor) ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([threshold], |r| {
            Ok(Memory {
                id: r.get(0)?,
                scope: r.get(1)?,
                category: r.get(2)?,
                content: r.get(3)?,
                importance: r.get(4)?,
                source: r.get::<_, Option<String>>(5)?.unwrap_or_default(),
                frequency: r.get::<_, Option<i32>>(6)?.unwrap_or(0),
                last_mentioned: r.get(7)?,
                is_permanent: r.get::<_, Option<i32>>(8)?.unwrap_or(0) == 1,
                embedding: r.get(9)?,
                decay_factor: r.get::<_, Option<f64>>(10)?.unwrap_or(1.0),
                forget_stage: r
                    .get::<_, Option<String>>(11)?
                    .unwrap_or_else(|| "active".to_string()),
                created_at: r
                    .get::<_, Option<i64>>(12)?
                    .unwrap_or_else(|| Utc::now().timestamp()),
                updated_at: r
                    .get::<_, Option<i64>>(13)?
                    .unwrap_or_else(|| Utc::now().timestamp()),
                content_hash: None,
                superseded_by: None,
            })
        })
        .map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_memory_permanent(
    state: State<AppState>,
    id: String,
    permanent: bool,
) -> Result<(), String> {
    set_memory_permanent_impl(&state, &id, permanent)
}

pub(crate) fn set_memory_permanent_impl(
    state: &AppState,
    id: &str,
    permanent: bool,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let changed = conn
        .execute(
            "UPDATE memories SET is_permanent = ?1, updated_at = ?2
             WHERE id = ?3 AND superseded_by IS NULL AND forget_stage != 'deleted'",
            params![permanent, Utc::now().timestamp(), id],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("找不到可修改的记忆。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn archive_memory(state: State<AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE memories SET forget_stage = 'archived', updated_at = ?1 WHERE id = ?2",
        params![Utc::now().timestamp(), id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn set_memory_paused(state: State<AppState>, id: String, paused: bool) -> Result<(), String> {
    set_memory_paused_impl(&state, &id, paused)
}

pub(crate) fn set_memory_paused_impl(
    state: &AppState,
    id: &str,
    paused: bool,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    set_memory_paused_in_conn(&conn, id, paused)
}

fn set_memory_paused_in_conn(
    conn: &rusqlite::Connection,
    id: &str,
    paused: bool,
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let current: Option<String> = tx
        .query_row(
            "SELECT forget_stage FROM memories WHERE id = ?1 AND superseded_by IS NULL",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (before, after, operation) = if paused {
        ("active", "paused", "pause")
    } else {
        ("paused", "active", "resume")
    };
    match current.as_deref() {
        Some(stage) if stage == after => return Ok(()),
        Some(stage) if stage == before => {}
        _ => return Err("这条记忆的状态已变化，请重新打开后核对。".into()),
    }
    let now = Utc::now().timestamp();
    tx.execute(
        "UPDATE memories SET forget_stage = ?1, updated_at = ?2 WHERE id = ?3",
        params![after, now, id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO memory_history (id, memory_id, operation, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![uuid::Uuid::new_v4().to_string(), id, operation, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn forget_memory_in_conn(conn: &Connection, id: &str) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let content: String = tx
        .query_row(
            "UPDATE memories SET forget_stage='summarized', updated_at=?1
         WHERE id=?2 AND forget_stage='active' AND superseded_by IS NULL RETURNING content",
            params![now, id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "找不到可标记为遗忘的活跃记忆。".to_string())?;
    tx.execute(
        "INSERT INTO memory_history (id, memory_id, operation, previous_content, created_at)
         VALUES (?1, ?2, 'forget', ?3, ?4)",
        params![uuid::Uuid::new_v4().to_string(), id, content, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn permanently_delete_memory(state: State<AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    mark_memory_deleted(&tx, &id, Utc::now().timestamp())?;
    tx.commit().map_err(|e| e.to_string())
}

fn mark_memory_deleted(conn: &Connection, id: &str, now: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE memories SET forget_stage = 'deleted', embedding = NULL, updated_at = ?1 WHERE id = ?2",
        params![now, id],
    )
    .map_err(|e| e.to_string())?;
    purge_memory_embedding(conn, id)
}

#[tauri::command]
pub fn cleanup_archived_memories(
    state: State<AppState>,
    older_than_days: i32,
) -> Result<i32, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let deleted =
        mark_expired_archived_memories_deleted(&tx, Utc::now().timestamp(), older_than_days)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(deleted)
}

fn mark_expired_archived_memories_deleted(
    conn: &Connection,
    now: i64,
    days: i32,
) -> Result<i32, String> {
    let cutoff = now - i64::from(days) * 86400;
    let mut stmt = conn
        .prepare(
            "UPDATE memories SET forget_stage = 'deleted', embedding = NULL, updated_at = ?1
             WHERE forget_stage = 'archived' AND is_permanent = 0
                   AND superseded_by IS NULL AND updated_at < ?2
             RETURNING id",
        )
        .map_err(|e| e.to_string())?;
    let deleted = stmt
        .query_map(params![now, cutoff], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    for id in &deleted {
        purge_memory_embedding(conn, id)?;
    }
    Ok(deleted.len() as i32)
}

// ============================================
// Vector-Based Memory Commands
// ============================================

#[derive(Debug, Serialize, Deserialize)]
pub struct SimilarityResult {
    pub memory_id: String,
    pub similarity: f64,
    pub should_activate: bool,
}

#[tauri::command]
pub fn find_relevant_memories(
    state: State<AppState>,
    query_text: String,
    top_k: Option<i32>,
    threshold: Option<f64>,
) -> Result<Vec<SimilarityResult>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let cfg = MemoryConfig::default();
    let sim_threshold = threshold.unwrap_or(cfg.similarity_threshold);
    let k = top_k.unwrap_or(10) as usize;

    // Generate query embedding — use real API if available, fall back to TF
    let provider = crate::llm::create_embedding_provider();
    let (query_f32, _dim): (Vec<f32>, usize) = if let Some(ref p) = provider {
        match p.embed(&query_text) {
            Ok(v) => {
                let dim = v.len();
                let mut f32_vec: Vec<f32> = v.iter().map(|&x| x as f32).collect();
                // Pad to 1536 if needed (for vec0 fixed-dim table)
                f32_vec.resize(1536, 0.0);
                (f32_vec, dim)
            }
            Err(_) => {
                let v = vector::text_to_embedding(&query_text, 128);
                let mut f32_vec: Vec<f32> = v.iter().map(|&x| x as f32).collect();
                f32_vec.resize(1536, 0.0);
                (f32_vec, 128)
            }
        }
    } else {
        let v = vector::text_to_embedding(&query_text, 128);
        let mut f32_vec: Vec<f32> = v.iter().map(|&x| x as f32).collect();
        f32_vec.resize(1536, 0.0);
        (f32_vec, 128)
    };

    find_active_memory_vectors(&conn, &query_f32, k, sim_threshold)
}

fn find_active_memory_vectors(
    conn: &Connection,
    query_f32: &[f32],
    k: usize,
    sim_threshold: f64,
) -> Result<Vec<SimilarityResult>, String> {
    // Try KNN via sqlite-vec first; the vector index may still contain inactive rows.
    if let Ok(knn_results) = crate::vector_store::find_nearest(conn, query_f32, k) {
        if !knn_results.is_empty() {
            // Map rowids to memory IDs
            let rowids: Vec<i64> = knn_results.iter().map(|r| r.rowid).collect();
            if let Ok(mapping) = crate::vector_store::rowids_to_memory_ids(conn, &rowids) {
                let mut active = conn
                    .prepare_cached(
                        "SELECT EXISTS(SELECT 1 FROM memories WHERE id=?1 AND scope='global'
                     AND forget_stage='active' AND superseded_by IS NULL)",
                    )
                    .map_err(|e| e.to_string())?;
                let mut results = Vec::new();
                for r in &knn_results {
                    let Some((_, mem_id)) = mapping.iter().find(|(rid, _)| *rid == r.rowid) else {
                        continue;
                    };
                    if active
                        .query_row([mem_id], |row| row.get::<_, bool>(0))
                        .map_err(|e| e.to_string())?
                    {
                        let similarity = 1.0 / (1.0 + r.distance as f64);
                        results.push(SimilarityResult {
                            memory_id: mem_id.clone(),
                            similarity,
                            should_activate: similarity >= sim_threshold,
                        });
                    }
                }
                if !results.is_empty() {
                    return Ok(results);
                }
            }
        }
    }

    // Fallback to brute-force if vector store is empty or unavailable
    let mut stmt = conn
        .prepare(
            "SELECT id, embedding FROM memories
             WHERE scope = 'global' AND forget_stage = 'active' AND superseded_by IS NULL
               AND embedding IS NOT NULL
             LIMIT 1000",
        )
        .map_err(|e| e.to_string())?;

    let memories: Vec<(String, Vec<f64>)> = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let embedding_blob: Option<Vec<u8>> = r.get(1)?;
            let embedding = embedding_blob
                .map(|blob| bincode::deserialize(&blob).unwrap_or_else(|_| vec![0.0; 128]))
                .unwrap_or_else(|| vec![0.0; 128]);
            Ok((id, embedding))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    // Use f64 query for brute-force
    let query_f64: Vec<f64> = query_f32.iter().map(|&x| x as f64).collect();
    let mut results: Vec<SimilarityResult> = memories
        .into_iter()
        .map(|(id, embedding)| {
            let sim = vector::cosine_similarity(&query_f64, &embedding);
            SimilarityResult {
                memory_id: id,
                similarity: sim,
                should_activate: vector::is_relevant(sim, sim_threshold),
            }
        })
        .collect();

    results.sort_by(|a, b| {
        b.similarity
            .partial_cmp(&a.similarity)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    results.truncate(k);

    Ok(results)
}

#[tauri::command]
pub fn update_memory_embedding(
    state: State<AppState>,
    memory_id: String,
    content: String,
) -> Result<(), String> {
    let embedding = vector::text_to_embedding(&content, 128);
    let embedding_bytes = bincode::serialize(&embedding).map_err(|e| e.to_string())?;

    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let changed = conn.execute(
        "UPDATE memories SET embedding = ?1, updated_at = ?2 WHERE id = ?3 AND forget_stage != 'deleted'",
        params![embedding_bytes, Utc::now().timestamp(), memory_id],
    )
    .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("找不到可生成向量的记忆。".into());
    }

    // Also sync to vector store for KNN search
    let f32_emb: Vec<f32> = embedding.iter().map(|&x| x as f32).collect();
    let padded: Vec<f32> = {
        let mut v = f32_emb;
        v.resize(1536, 0.0);
        v
    };
    if let Ok(rowid) = crate::vector_store::get_or_create_rowid(&conn, &memory_id) {
        let _ = crate::vector_store::upsert_embedding(&conn, rowid, &padded);
    }

    Ok(())
}

#[tauri::command]
pub fn batch_update_embeddings(state: State<AppState>) -> Result<i32, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;

    // Get all memories without embeddings
    let mut stmt = conn
        .prepare("SELECT id, content FROM memories WHERE embedding IS NULL AND forget_stage != 'deleted'")
        .map_err(|e| e.to_string())?;

    let memories: Vec<(String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut updated = 0;
    let now = Utc::now().timestamp();

    for (id, content) in memories {
        let embedding = vector::text_to_embedding(&content, 128);
        if let Ok(embedding_bytes) = bincode::serialize(&embedding) {
            let _ = conn.execute(
                "UPDATE memories SET embedding = ?1, updated_at = ?2 WHERE id = ?3",
                params![embedding_bytes, now, &id],
            );
            // Sync to vector store
            let f32_emb: Vec<f32> = embedding.iter().map(|&x| x as f32).collect();
            let mut padded = f32_emb;
            padded.resize(1536, 0.0);
            if let Ok(rowid) = crate::vector_store::get_or_create_rowid(&conn, &id) {
                let _ = crate::vector_store::upsert_embedding(&conn, rowid, &padded);
            }
            updated += 1;
        }
    }

    Ok(updated)
}

/// Update all active memory embeddings using the real embedding API.
/// Falls back to TF-based embeddings if no embedding provider is available.
#[tauri::command]
pub fn update_memory_embeddings_real(state: State<AppState>) -> Result<serde_json::Value, String> {
    // Check if real embedding is available
    let provider = crate::llm::create_embedding_provider();
    let using_real_api = provider.is_some();

    let conn = state.db.lock().map_err(|e| e.to_string())?;

    // Get all active memories
    let mut stmt = conn
        .prepare("SELECT id, content FROM memories WHERE forget_stage = 'active'")
        .map_err(|e| e.to_string())?;

    let memories: Vec<(String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    if memories.is_empty() {
        return Ok(serde_json::json!({
            "updated": 0,
            "using_real_api": using_real_api,
            "message": "No active memories to update"
        }));
    }

    let mut updated = 0;
    let mut errors = 0;
    let now = Utc::now().timestamp();

    if let Some(ref provider) = provider {
        // Real embedding API path
        for (id, content) in &memories {
            match provider.embed(content) {
                Ok(embedding) => {
                    // Convert Vec<f32> to Vec<f64> for bincode serialization
                    let embedding_f64: Vec<f64> = embedding.iter().map(|&v| v as f64).collect();
                    if let Ok(embedding_bytes) = bincode::serialize(&embedding_f64) {
                        let _ = conn.execute(
                            "UPDATE memories SET embedding = ?1, updated_at = ?2 WHERE id = ?3",
                            rusqlite::params![embedding_bytes, now, id],
                        );
                        // Sync to vector store
                        let mut padded: Vec<f32> = embedding.clone();
                        padded.resize(1536, 0.0);
                        if let Ok(rowid) = crate::vector_store::get_or_create_rowid(&conn, id) {
                            let _ = crate::vector_store::upsert_embedding(&conn, rowid, &padded);
                        }
                        updated += 1;
                    } else {
                        errors += 1;
                    }
                }
                Err(e) => {
                    eprintln!("[Embedding] Failed for memory {}: {}", id, e);
                    errors += 1;
                }
            }
        }
    } else {
        // TF fallback path
        for (id, content) in &memories {
            let embedding = vector::text_to_embedding(content, 128);
            if let Ok(embedding_bytes) = bincode::serialize(&embedding) {
                let _ = conn.execute(
                    "UPDATE memories SET embedding = ?1, updated_at = ?2 WHERE id = ?3",
                    rusqlite::params![embedding_bytes, now, id],
                );
                // Sync to vector store
                let f32_emb: Vec<f32> = embedding.iter().map(|&x| x as f32).collect();
                let mut padded = f32_emb;
                padded.resize(1536, 0.0);
                if let Ok(rowid) = crate::vector_store::get_or_create_rowid(&conn, id) {
                    let _ = crate::vector_store::upsert_embedding(&conn, rowid, &padded);
                }
                updated += 1;
            } else {
                errors += 1;
            }
        }
    }

    Ok(serde_json::json!({
        "updated": updated,
        "errors": errors,
        "total": memories.len(),
        "using_real_api": using_real_api,
        "dimensions": provider.map(|p| p.dimensions()).unwrap_or(128),
    }))
}

// ============================================
// Forget Stage Processing
// ============================================

#[derive(Debug, Serialize, Deserialize)]
pub struct ForgetAction {
    pub memory_id: String,
    pub stage: String,
    pub action: String,
    pub new_content: Option<String>,
}

#[tauri::command]
pub fn summarize_memory_content(
    memory_id: String,
    current_content: String,
) -> Result<ForgetAction, String> {
    // For now, use a simple extractive summarization
    // In production, this would call an LLM API
    let sentences: Vec<&str> = current_content
        .split(|c: char| c == '。' || c == '.' || c == '！' || c == '!' || c == '？' || c == '?')
        .filter(|s| !s.trim().is_empty())
        .collect();

    let summarized = if sentences.is_empty() {
        // Fallback: take first 50 chars
        let chars: Vec<char> = current_content.chars().take(50).collect();
        format!("{}...", chars.into_iter().collect::<String>())
    } else if sentences.len() <= 2 {
        current_content.clone()
    } else {
        // Keep first sentence as summary
        format!("{}...", sentences[0].trim())
    };

    Ok(ForgetAction {
        memory_id,
        stage: "summarized".to_string(),
        action: "summarized".to_string(),
        new_content: Some(summarized),
    })
}

#[tauri::command]
pub fn truncate_memory_content(
    memory_id: String,
    current_content: String,
    keep_ratio: Option<f64>,
) -> Result<ForgetAction, String> {
    let ratio = keep_ratio.unwrap_or(0.5); // Default: keep 50%
    let char_count = current_content.chars().count();
    let char_limit = (char_count as f64 * ratio) as usize;

    let truncated = if char_count <= char_limit {
        current_content.clone()
    } else {
        // Find a good truncation point (end of sentence or word)
        let chars: Vec<char> = current_content.chars().take(char_limit).collect();
        let mut end = chars.len();

        // Try to find a sentence boundary
        for (i, c) in chars.iter().enumerate().rev() {
            if *c == '，' || *c == ',' || *c == '、' || *c == ' ' {
                end = i + 1;
                break;
            }
        }

        format!("{}...", chars[..end].into_iter().collect::<String>())
    };

    Ok(ForgetAction {
        memory_id,
        stage: "truncated".to_string(),
        action: "truncated".to_string(),
        new_content: Some(truncated),
    })
}

fn truncate_for_forgetting(content: &str) -> String {
    if content.len() <= 100 {
        return content.to_owned();
    }
    let half = content.chars().count() / 2;
    let mut truncated: String = content.chars().take(half).collect();
    truncated.push_str("...");
    truncated
}

fn summarize_for_forgetting(
    conn: &Connection,
    id: &str,
    content: String,
    now: i64,
    decay_factor: Option<f64>,
) -> Result<String, String> {
    let truncated = truncate_for_forgetting(&content);
    conn.execute(
        "UPDATE memories SET content = ?1, forget_stage = 'summarized',
                             decay_factor = COALESCE(?2, decay_factor), updated_at = ?3,
                             embedding = CASE WHEN content <> ?1 THEN NULL ELSE embedding END,
                             content_hash = CASE WHEN content <> ?1 THEN NULL ELSE content_hash END
         WHERE id = ?4",
        params![truncated, decay_factor, now, id],
    )
    .map_err(|e| e.to_string())?;
    if truncated != content {
        invalidate_memory_vector(conn, id)?;
    }
    Ok(truncated)
}

#[tauri::command]
pub fn process_forgetting_stage(
    state: State<AppState>,
    memory_id: String,
    target_stage: String,
    _use_llm: Option<bool>,
) -> Result<ForgetAction, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;

    // Get current memory
    let current_content: String = tx
        .query_row(
            "SELECT content FROM memories WHERE id = ?1 AND superseded_by IS NULL AND forget_stage NOT IN ('paused', 'deleted')",
            params![memory_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let now = Utc::now().timestamp();

    let action = match target_stage.as_str() {
        "summarized" => {
            // Stage 1: Truncate to 50%
            let truncated = summarize_for_forgetting(&tx, &memory_id, current_content, now, None)?;
            ForgetAction {
                memory_id,
                stage: "summarized".to_string(),
                action: "truncated".to_string(),
                new_content: Some(truncated),
            }
        }
        "archived" => {
            // Stage 2: Archive the memory
            tx.execute(
                "UPDATE memories SET forget_stage = 'archived', updated_at = ?1 WHERE id = ?2",
                params![now, memory_id],
            )
            .map_err(|e| e.to_string())?;
            ForgetAction {
                memory_id,
                stage: "archived".to_string(),
                action: "archived".to_string(),
                new_content: None,
            }
        }
        "deleted" => {
            // Stage 3: Mark as deleted (soft delete)
            mark_memory_deleted(&tx, &memory_id, now)?;
            ForgetAction {
                memory_id,
                stage: "deleted".to_string(),
                action: "deleted".to_string(),
                new_content: None,
            }
        }
        _ => return Err(format!("Unknown target stage: {}", target_stage)),
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(action)
}

// ============================================
// Time-Based Fallback (when vectors disabled)
// ============================================

#[tauri::command]
pub fn find_relevant_memories_by_time(
    state: State<AppState>,
    top_k: Option<i32>,
) -> Result<Vec<(String, f64)>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let k = top_k.unwrap_or(10) as usize;
    let now = Utc::now().timestamp();

    let mut stmt = conn
        .prepare(
            "SELECT id, frequency, last_mentioned, importance
             FROM memories
             WHERE forget_stage = 'active' AND is_permanent = 0 AND superseded_by IS NULL",
        )
        .map_err(|e| e.to_string())?;

    let mut results: Vec<(String, f64)> = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let frequency: i32 = r.get::<_, Option<i32>>(1)?.unwrap_or(0);
            let last_mentioned: Option<i64> = r.get(2)?;
            let importance: i32 = r.get::<_, Option<i32>>(3)?.unwrap_or(0);

            let score = vector::time_based_score(frequency, last_mentioned, importance, now);
            Ok((id, score))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    results.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(k);

    Ok(results)
}

// ============================================
// Batch Forgetting Scheduler
// ============================================

#[derive(Debug, Serialize, Deserialize)]
pub struct BatchForgetResult {
    pub decayed: i32,
    pub summarized: i32,
    pub archived: i32,
    pub deleted: i32,
}

#[tauri::command]
pub fn run_batch_forgetting(
    state: State<AppState>,
    archive_threshold: Option<i32>,
    delete_threshold: Option<i32>,
) -> Result<BatchForgetResult, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    run_batch_forgetting_in_conn(&conn, archive_threshold, delete_threshold)
}

fn run_batch_forgetting_in_conn(
    conn: &rusqlite::Connection,
    archive_threshold: Option<i32>,
    delete_threshold: Option<i32>,
) -> Result<BatchForgetResult, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let conn = &tx;
    let now = Utc::now().timestamp();
    let archive_days = archive_threshold.unwrap_or(30); // Archive after 30 days
    let delete_days = delete_threshold.unwrap_or(90); // Delete after 90 days

    let (decayed, summarized) = decay_active_memories(conn, now, true)?;
    let archive_cutoff = now - (archive_days as i64 * 86400);
    let archived_count = conn
        .execute(
            "UPDATE memories SET forget_stage = 'archived', updated_at = ?1
             WHERE forget_stage = 'summarized' AND is_permanent = 0
                   AND superseded_by IS NULL AND updated_at < ?2",
            params![now, archive_cutoff],
        )
        .map_err(|e| e.to_string())?;
    let deleted = mark_expired_archived_memories_deleted(conn, now, delete_days)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(BatchForgetResult {
        decayed,
        summarized,
        archived: archived_count as i32,
        deleted,
    })
}

#[tauri::command]
pub fn get_memory_stats(state: State<AppState>) -> Result<MemoryStats, String> {
    get_memory_stats_impl(&state)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    total: i64,
    active: i64,
    summarized: i64,
    archived: i64,
    deleted: i64,
    permanent: i64,
    with_embeddings: i64,
}

pub(crate) fn get_memory_stats_impl(state: &AppState) -> Result<MemoryStats, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT COUNT(*),
                COUNT(*) FILTER (WHERE forget_stage = 'active'),
                COUNT(*) FILTER (WHERE forget_stage = 'summarized'),
                COUNT(*) FILTER (WHERE forget_stage = 'archived'),
                COUNT(*) FILTER (WHERE forget_stage = 'deleted'),
                COUNT(*) FILTER (WHERE is_permanent = 1),
                COUNT(embedding)
         FROM memories",
        [],
        |row| {
            Ok(MemoryStats {
                total: row.get(0)?,
                active: row.get(1)?,
                summarized: row.get(2)?,
                archived: row.get(3)?,
                deleted: row.get(4)?,
                permanent: row.get(5)?,
                with_embeddings: row.get(6)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

// ============================================
// Background memory review and explicit evolution proposals
// ============================================

#[derive(Debug, Serialize, Deserialize)]
pub struct EvolutionReviewResult {
    pub new_memories: Vec<crate::agent::evolution::NewMemory>,
    pub preferences_json: Option<String>,
    pub summary: String,
    pub total_stored: i32,
    #[serde(rename = "proposalsCreated")]
    pub proposals_created: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvolutionProposal {
    pub id: String,
    #[serde(rename = "proposalType")]
    pub proposal_type: String,
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    pub category: Option<String>,
    pub content: Option<String>,
    pub importance: Option<i32>,
    #[serde(rename = "preferencesJson")]
    pub preferences_json: Option<String>,
    pub summary: Option<String>,
    pub source: String,
    pub status: String,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "reviewedAt")]
    pub reviewed_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct ReviewEvolutionProposalRequest {
    pub id: String,
    #[serde(rename = "content")]
    pub content_override: Option<String>,
    pub importance: Option<i32>,
    pub permanent: Option<bool>,
}

const AUTOMATIC_REVIEW_MIN_MESSAGES: usize = 10;
const AUTOMATIC_REVIEW_COOLDOWN_SECONDS: i64 = 15 * 60;
const AUTOMATIC_REVIEW_MAX_CHARS: usize = 12_000;

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct AutomaticReviewState {
    through_created_at: i64,
    through_message_id: Option<String>,
    last_attempt_at: i64,
    /// Last input already included in an attempted review (including failure).
    /// A new urgent source may bypass cooling; the same failed source may not.
    #[serde(skip_serializing_if = "Option::is_none")]
    priority_through_message_id: Option<String>,
}

struct AutomaticReviewInput {
    id: String,
    content: String,
    created_at: i64,
}

fn automatic_review_state(
    conn: &rusqlite::Connection,
    session_id: &str,
) -> Result<(serde_json::Value, AutomaticReviewState), String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT metadata FROM sessions WHERE id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let metadata: serde_json::Value = match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string())?,
        None => serde_json::json!({}),
    };
    if !metadata.is_object() {
        return Err("Invalid session metadata for automatic review".into());
    }
    let state = metadata
        .get("automaticEvolution")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    Ok((metadata, state))
}

fn automatic_review_inputs(
    conn: &rusqlite::Connection,
    session_id: &str,
    state: &AutomaticReviewState,
) -> Result<Vec<AutomaticReviewInput>, String> {
    // Follow only the active branch, never abandoned branches, tool results,
    // assistant claims, attachments or hidden provisional replies. Bound both
    // traversal and text before copying anything into the background request.
    let mut stmt = conn.prepare(
        "WITH RECURSIVE branch(id, parent_id, role, content, created_at, is_provisional, depth) AS (
           SELECT m.id, m.parent_id, m.role, substr(m.content, 1, 1001), m.created_at, m.is_provisional, 0
           FROM messages m JOIN sessions s ON s.leaf_message_id = m.id
           WHERE s.id = ?1 AND m.session_id = ?1
           UNION ALL
           SELECT m.id, m.parent_id, m.role, substr(m.content, 1, 1001), m.created_at, m.is_provisional, b.depth + 1
           FROM messages m JOIN branch b ON m.id = b.parent_id
           WHERE m.session_id = ?1 AND b.depth < 500 AND b.id != COALESCE(?3, '')
         )
         SELECT id, content, created_at FROM branch
         WHERE role = 'user' AND is_provisional = 0 AND created_at >= ?2 AND id != COALESCE(?3, '')
         ORDER BY depth LIMIT 50"
    ).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![
                session_id,
                state.through_created_at,
                state.through_message_id
            ],
            |r| {
                Ok(AutomaticReviewInput {
                    id: r.get(0)?,
                    content: r.get(1)?,
                    created_at: r.get(2)?,
                })
            },
        )
        .map_err(|e| e.to_string())?;
    let mut remaining = AUTOMATIC_REVIEW_MAX_CHARS;
    let mut inputs = Vec::new();
    for row in rows {
        let mut input = row.map_err(|e| e.to_string())?;
        let chars = input.content.chars().count();
        if chars == 0 {
            continue;
        }
        if remaining < chars.min(1000) {
            break;
        }
        remaining -= chars.min(1000);
        if chars > 1000 {
            input.content = input.content.chars().take(1000).collect::<String>() + "\n[消息已截断]";
        }
        inputs.push(input);
    }
    inputs.reverse();
    Ok(inputs)
}

pub(crate) fn automatic_evolution_due(conn: &rusqlite::Connection, session_id: &str) -> bool {
    if !read_memory_controls(conn)
        .is_ok_and(|controls| controls.is_none_or(MemoryControls::can_learn))
    {
        return false;
    }
    let Ok((_, state)) = automatic_review_state(conn, session_id) else {
        return false;
    };
    automatic_review_inputs(conn, session_id, &state).is_ok_and(|inputs| {
        new_preference_revision_source(&inputs, &state)
            || (Utc::now().timestamp().saturating_sub(state.last_attempt_at)
                >= AUTOMATIC_REVIEW_COOLDOWN_SECONDS
                && (inputs.len() >= AUTOMATIC_REVIEW_MIN_MESSAGES
                    || inputs.iter().any(|input| {
                        crate::agent::adaptive_constraints::has_explicit_preference_cue(
                            &input.content,
                        )
                    })))
    })
}

fn new_preference_revision_source(
    inputs: &[AutomaticReviewInput],
    state: &AutomaticReviewState,
) -> bool {
    // Do not require a saved global row: the first default may still be in
    // flight. This only wakes the existing semantic reviewer, never writes.
    let after = state
        .priority_through_message_id
        .as_ref()
        .and_then(|id| inputs.iter().position(|i| &i.id == id))
        .map_or(0, |i| i + 1);
    inputs[after..]
        .iter()
        .any(|i| crate::agent::adaptive_constraints::has_preference_revision_cue(&i.content))
}

fn save_automatic_review_state(
    conn: &rusqlite::Connection,
    session_id: &str,
    mut metadata: serde_json::Value,
    state: &AutomaticReviewState,
) -> Result<(), String> {
    metadata["automaticEvolution"] = serde_json::to_value(state).map_err(|e| e.to_string())?;
    let changed = conn
        .execute(
            "UPDATE sessions SET metadata = ?1 WHERE id = ?2",
            params![metadata.to_string(), session_id],
        )
        .map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err("Session disappeared during automatic review".into());
    }
    Ok(())
}

fn empty_automatic_review() -> EvolutionReviewResult {
    EvolutionReviewResult {
        new_memories: Vec::new(),
        preferences_json: None,
        summary: String::new(),
        total_stored: 0,
        proposals_created: 0,
    }
}

/// Prepare the optional completion hook using the ordinary scheduling rules.
/// Provider resolution stays with the caller so it can verify the foreground
/// binding; no review is dispatched until the coordinator seals completion.
pub(crate) fn automatic_evolution_after_completion(
    db: Arc<Mutex<rusqlite::Connection>>,
    session: &str,
    enabled: bool,
    resolve: impl FnOnce() -> Option<(
        Box<dyn crate::llm::LlmProvider>,
        Option<crate::llm::ThinkingSettings>,
    )>,
) -> Result<Option<Box<dyn FnOnce() + Send>>, String> {
    if !enabled {
        return Ok(None);
    }
    let due = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        automatic_evolution_due(&conn, session)
    };
    if !due {
        return Ok(None);
    }
    let Some((provider, thinking)) = resolve() else {
        return Ok(None);
    };
    let session = session.to_string();
    Ok(Some(Box::new(move || {
        tokio::spawn(async move {
            let _ = run_evolution_review_impl(db, &session, provider, thinking).await;
        });
    })))
}

/// Internal helper: run evolution on a specific session with a given provider.
///
/// This function is `async` because `provider.chat` is async and must be
/// awaited on the existing Tauri tokio runtime. Earlier versions constructed
/// a fresh `tokio::runtime::Runtime` and called `block_on` from inside an
/// async context, which triggered `Runtime::block_on`'s
/// `"failed to park thread"` panic whenever the function was reached from a
/// request that was already running under Tauri's runtime (e.g. `edit_and_resend`
/// or `send_message`). The panic dropped the db lock guard mid-flight and
/// poisoned the global `state.db` mutex, which then made every subsequent
/// IPC fail with `PoisonError` until the process was restarted.
///
/// The function now takes the db as `Arc<Mutex<Connection>>` so it can
/// reacquire the lock itself after the `await`, and is dispatched via
/// `tokio::spawn` from the call sites so a failing evolution never blocks
/// the chat reply.
pub async fn run_evolution_review_impl(
    db: Arc<Mutex<rusqlite::Connection>>,
    session_id: &str,
    provider: Box<dyn crate::llm::LlmProvider>,
    thinking_settings: Option<crate::llm::ThinkingSettings>,
) -> Result<EvolutionReviewResult, String> {
    // Ordinary reviews never queue. An urgent new source may wait boundedly
    // for this existing slot, then recheck the cursor and controls; concurrent
    // wake-ups coalesce instead of losing a correction or retrying old input.
    static REVIEW_SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = match REVIEW_SLOT.try_acquire() {
        Ok(permit) => permit,
        Err(_) => {
            let urgent = {
                let conn = db.lock().map_err(|e| e.to_string())?;
                let (_, state) = automatic_review_state(&conn, session_id)?;
                new_preference_revision_source(
                    &automatic_review_inputs(&conn, session_id, &state)?,
                    &state,
                )
            };
            if !urgent {
                return Ok(empty_automatic_review());
            }
            tokio::time::timeout(std::time::Duration::from_secs(65), REVIEW_SLOT.acquire())
                .await
                .map_err(|_| "Priority preference review was deferred")?
                .map_err(|_| "Preference reviewer unavailable")?
        }
    };
    let inputs = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        if resolve_reply_memory_controls(&conn, session_id, None, None)? != (true, true) {
            return Ok(empty_automatic_review());
        }
        let (metadata, mut state) = automatic_review_state(&conn, session_id)?;
        let inputs = automatic_review_inputs(&conn, session_id, &state)?;
        if Utc::now().timestamp().saturating_sub(state.last_attempt_at)
            < AUTOMATIC_REVIEW_COOLDOWN_SECONDS
            && !new_preference_revision_source(&inputs, &state)
        {
            return Ok(empty_automatic_review());
        }
        if inputs.is_empty() {
            return Ok(empty_automatic_review());
        }
        // Do not infer from a clipped statement whose unseen suffix could
        // withdraw consent, or from a batch containing a no-save instruction.
        if inputs.iter().any(|i| {
            i.content.ends_with("[消息已截断]")
                || crate::agent::adaptive_constraints::forbids_preference_learning(&i.content)
        }) {
            let latest = inputs.last().unwrap();
            state.through_created_at = latest.created_at;
            state.through_message_id = Some(latest.id.clone());
            save_automatic_review_state(&conn, session_id, metadata, &state)?;
            return Ok(empty_automatic_review());
        }
        state.last_attempt_at = Utc::now().timestamp();
        state.priority_through_message_id = inputs.last().map(|i| i.id.clone());
        save_automatic_review_state(&conn, session_id, metadata, &state)?;
        inputs
    };
    let messages = inputs
        .iter()
        .map(|input| ("user".to_string(), input.content.clone()))
        .collect::<Vec<_>>();
    let prompt = crate::agent::evolution::build_extraction_prompt(&messages, None);
    let llm_messages = vec![crate::llm::Message {
        tool_images: Vec::new(),
        protocol_state: None,
        role: "user".to_string(),
        content: prompt,
        tool_calls: None,
        tool_call_id: None,
    }];
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        provider.chat(&llm_messages, None, thinking_settings.as_ref()),
    )
    .await
    .map_err(|_| "Automatic review timed out".to_string())?
    .map_err(|e| e.to_string())?;
    let response_text = match response.into_parts().0 {
        crate::llm::LlmResponse::Text {
            text,
            stop_reason: crate::llm::StopReason::EndTurn,
        } if text.chars().count() <= 16_000 => text,
        crate::llm::LlmResponse::Text { .. } => {
            return Err("Automatic review did not complete within its output limit".into())
        }
        crate::llm::LlmResponse::ProtocolViolation { reason, .. } => {
            return Err(format!("Invalid tool-call protocol: {reason}"));
        }
        crate::llm::LlmResponse::ToolCalls { .. } => return Err("Unexpected tool call".to_string()),
        crate::llm::LlmResponse::WithProtocol { .. } => unreachable!("flattened protocol response"),
    };
    let evo = crate::agent::evolution::parse_automatic_review_response(&response_text)?;
    if evo.new_memories.len() > 12 {
        return Err("Automatic review produced too many memory candidates".into());
    }
    let proposals_created = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        if resolve_reply_memory_controls(&tx, session_id, None, None)? != (true, true) {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(empty_automatic_review());
        }
        let (metadata, mut state) = automatic_review_state(&tx, session_id)?;
        let current_inputs = automatic_review_inputs(&tx, session_id, &state)?;
        if !inputs.iter().all(|input| {
            current_inputs
                .iter()
                .any(|current| current.id == input.id && current.content == input.content)
        }) {
            return Err("Conversation changed during automatic review".into());
        }
        if current_inputs.iter().any(|i| {
            i.content.ends_with("[消息已截断]")
                || crate::agent::adaptive_constraints::forbids_preference_learning(&i.content)
        }) {
            let latest = current_inputs.last().unwrap();
            state.through_created_at = latest.created_at;
            state.through_message_id = Some(latest.id.clone());
            save_automatic_review_state(&tx, session_id, metadata, &state)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(empty_automatic_review());
        }
        let latest = inputs.last().expect("a review always has user input");
        state.through_created_at = latest.created_at;
        state.through_message_id = Some(latest.id.clone());
        // A paraphrase can lose a one-off qualifier. If every source is
        // temporary, only independently quoted standing clauses are eligible.
        let can_infer = inputs.iter().any(|input| {
            !crate::agent::adaptive_constraints::is_temporary_preference(&input.content)
        });
        // A failed explicit-evidence claim must not quietly re-enter the
        // inferred path and acquire confidence through repeated bad quotes.
        let inferred = crate::agent::evolution::EvolutionResult {
            new_memories: evo
                .new_memories
                .iter()
                .filter(|m| {
                    can_infer
                        && !evo
                            .explicit_preferences
                            .iter()
                            .any(|p| p.content == m.content)
                })
                .cloned()
                .collect(),
            explicit_preferences: Vec::new(),
            preferences_json: None,
            summary: evo.summary.clone(),
        };
        let created =
            store_evolution_proposals(&tx, Some(session_id), &inferred, "auto_evolution")?;
        for preference in &evo.explicit_preferences {
            if let Some(source) = inputs.get(preference.source_index).filter(|_| {
                evo.new_memories
                    .iter()
                    .any(|m| m.category == "preference" && m.content == preference.content)
            }) {
                crate::agent::adaptive_constraints::record_explicit_preference(
                    &tx,
                    session_id,
                    &source.id,
                    &preference.content,
                    &preference.quote,
                )?;
            }
        }
        save_automatic_review_state(&tx, session_id, metadata, &state)?;
        tx.commit().map_err(|e| e.to_string())?;
        created
    };
    Ok(EvolutionReviewResult {
        new_memories: evo.new_memories,
        preferences_json: evo.preferences_json,
        summary: evo.summary,
        total_stored: 0,
        proposals_created,
    })
}

#[tauri::command]
pub async fn run_evolution_review(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_id: Option<String>,
    message_count: Option<i32>,
) -> Result<EvolutionReviewResult, String> {
    let db = state.db.clone();
    let limit = message_count.unwrap_or(50).clamp(1, 50);

    // Fetch recent messages from all sessions or a specific one. We acquire
    // the lock, copy the rows we need, and drop the guard before the await
    // on the LLM so the global db mutex is never held across an await.
    let (messages, existing_prefs): (Vec<(String, String)>, Option<String>) = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let (sql, params_list): (&str, Vec<Box<dyn rusqlite::types::ToSql>>) = if let Some(
            ref sid,
        ) = session_id
        {
            ("SELECT role, substr(content,1,1000) || CASE WHEN length(content)>1000 THEN char(10)||'[消息已截断]' ELSE '' END FROM messages WHERE session_id = ?1 AND role='user' AND is_provisional=0 ORDER BY created_at DESC, rowid DESC LIMIT ?2",
             vec![Box::new(sid.clone()), Box::new(limit)])
        } else {
            (
                "SELECT role, substr(content,1,1000) || CASE WHEN length(content)>1000 THEN char(10)||'[消息已截断]' ELSE '' END FROM messages WHERE role='user' AND is_provisional=0 ORDER BY created_at DESC, rowid DESC LIMIT ?1",
                vec![Box::new(limit)],
            )
        };

        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let param_refs: Vec<&dyn rusqlite::types::ToSql> =
            params_list.iter().map(|p| p.as_ref()).collect();
        let rows = stmt
            .query_map(param_refs.as_slice(), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect::<Vec<_>>();
        if rows.is_empty() {
            return Err("没有可用于分析的对话消息".to_string());
        }
        let existing_prefs: Option<String> = conn
            .query_row("SELECT preferences FROM profile WHERE id = 1", [], |r| {
                r.get::<_, Option<String>>(0)
            })
            .ok()
            .flatten();
        // Reverse to chronological order
        let rows: Vec<(String, String)> = rows.into_iter().rev().collect();
        (rows, existing_prefs)
    };

    let prompt =
        crate::agent::evolution::build_extraction_prompt(&messages, existing_prefs.as_deref());

    let config = crate::commands::foreground_model_factory::resolve_model_config(Some(&app))
        .map_err(|error| error.to_string())?;
    let provider = crate::llm::create_provider_for_app(&config, Some(&app))?;

    let llm_messages = vec![crate::llm::Message {
        tool_images: Vec::new(),
        protocol_state: None,
        role: "user".to_string(),
        content: prompt,
        tool_calls: None,
        tool_call_id: None,
    }];

    // Await directly on the existing Tauri tokio runtime. Earlier versions
    // spawned a fresh `Runtime::block_on` here, which corrupted the thread-
    // local CONTEXT and dropped the conn guard mid-flight, poisoning the
    // global db mutex. See `run_evolution_review_impl` for the full story.
    let response = provider
        .chat(&llm_messages, None, None)
        .await
        .map_err(|e| format!("LLM 调用失败: {}", e))?;

    let response_text = match response.into_parts().0 {
        crate::llm::LlmResponse::Text { text, .. } => text,
        crate::llm::LlmResponse::ProtocolViolation { reason, .. } => {
            return Err(format!("Invalid tool-call protocol: {reason}"));
        }
        crate::llm::LlmResponse::ToolCalls { .. } => {
            return Err("LLM 返回了意外的工具调用".to_string());
        }
        crate::llm::LlmResponse::WithProtocol { .. } => unreachable!("flattened protocol response"),
    };

    let evolution_result = crate::agent::evolution::parse_evolution_response(&response_text)?;

    let now = Utc::now().timestamp();
    let proposals_created = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let created = store_evolution_proposals(
            &conn,
            session_id.as_deref(),
            &evolution_result,
            "manual_evolution_review",
        )?;
        let _ = conn.execute(
            "UPDATE profile SET updated_at = ?1 WHERE id = 1",
            params![now],
        );
        created
    };

    Ok(EvolutionReviewResult {
        new_memories: evolution_result.new_memories,
        preferences_json: evolution_result.preferences_json,
        summary: evolution_result.summary,
        total_stored: 0,
        proposals_created,
    })
}

fn store_evolution_proposals(
    conn: &rusqlite::Connection,
    session_id: Option<&str>,
    evolution_result: &crate::agent::evolution::EvolutionResult,
    source: &str,
) -> Result<i32, String> {
    let now = Utc::now().timestamp();
    let mut created = 0;

    for memory in &evolution_result.new_memories {
        // Automatic reviews are an internal learning mechanism. The user did
        // not ask to inspect a candidate here, so do not surface a proposal
        // card in the frontend. An explicitly requested manual review keeps
        // the existing proposal/audit flow.
        if source == "auto_evolution" {
            continue;
        }
        if memory.content.trim().is_empty() {
            continue;
        }
        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO evolution_proposals
             (id, proposal_type, session_id, category, content, importance, summary, source, status, created_at)
             VALUES (?1, 'memory', ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8)",
            params![
                id,
                session_id,
                memory.category,
                memory.content,
                memory.importance.clamp(1, 10),
                evolution_result.summary,
                source,
                now,
            ],
        )
        .map_err(|e| e.to_string())?;
        created += 1;
    }

    // Background adaptation is intentionally kept out of the visible proposal
    // queue. Only bounded preference statements are eligible, and a single
    // extraction is insufficient to affect future prompts: the same evidence
    // must recur before the reader in `message.rs` activates it.
    if source == "auto_evolution" {
        crate::agent::adaptive_constraints::record_preferences(
            conn,
            session_id,
            &evolution_result.new_memories,
            source,
        )?;
    }

    if source != "auto_evolution" {
        if let Some(prefs_json) = &evolution_result.preferences_json {
            if !prefs_json.trim().is_empty() {
                let id = uuid::Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO evolution_proposals
                     (id, proposal_type, session_id, preferences_json, summary, source, status, created_at)
                     VALUES (?1, 'profile_preferences', ?2, ?3, ?4, ?5, 'pending', ?6)",
                    params![id, session_id, prefs_json, evolution_result.summary, source, now],
                )
                .map_err(|e| e.to_string())?;
                created += 1;
            }
        }
    }

    Ok(created)
}

fn map_evolution_proposal_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<EvolutionProposal> {
    Ok(EvolutionProposal {
        id: r.get(0)?,
        proposal_type: r.get(1)?,
        session_id: r.get(2)?,
        category: r.get(3)?,
        content: r.get(4)?,
        importance: r.get(5)?,
        preferences_json: r.get(6)?,
        summary: r.get(7)?,
        source: r.get(8)?,
        status: r.get(9)?,
        created_at: r.get(10)?,
        reviewed_at: r.get(11)?,
    })
}

fn get_evolution_proposal_impl(
    conn: &rusqlite::Connection,
    id: &str,
) -> Result<EvolutionProposal, String> {
    conn.query_row(
        "SELECT id, proposal_type, session_id, category, content, importance,
                preferences_json, summary, source, status, created_at, reviewed_at
         FROM evolution_proposals WHERE id = ?1",
        params![id],
        map_evolution_proposal_row,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_evolution_proposals(
    state: State<AppState>,
    status: Option<String>,
) -> Result<Vec<EvolutionProposal>, String> {
    get_evolution_proposals_impl(&state, status.as_deref())
}

pub(crate) fn get_evolution_proposals_impl(
    state: &AppState,
    status: Option<&str>,
) -> Result<Vec<EvolutionProposal>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let status_filter = status.unwrap_or("pending");

    let mut stmt = conn
        .prepare(
            "SELECT id, proposal_type, session_id, category, content, importance,
                    preferences_json, summary, source, status, created_at, reviewed_at
             FROM evolution_proposals WHERE ?1 = 'all' OR status = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([status_filter], map_evolution_proposal_row)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

fn accept_evolution_proposal_impl(
    conn: &rusqlite::Connection,
    req: ReviewEvolutionProposalRequest,
) -> Result<EvolutionProposal, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let proposal = get_evolution_proposal_impl(&tx, &req.id)?;
    if proposal.status != "pending" {
        return Err(format!("Proposal is already {}", proposal.status));
    }

    let now = Utc::now().timestamp();

    match proposal.proposal_type.as_str() {
        "memory" => {
            let content = req
                .content_override
                .clone()
                .or_else(|| proposal.content.clone())
                .unwrap_or_default();
            if content.trim().is_empty() {
                return Err("Cannot accept an empty memory proposal".to_string());
            }
            let category = proposal
                .category
                .clone()
                .unwrap_or_else(|| "fact".to_string());
            let importance = req
                .importance
                .or(proposal.importance)
                .unwrap_or(5)
                .clamp(1, 10);
            let memory_id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                r#"INSERT INTO memories (id, scope, category, content, importance, source,
                                        frequency, last_mentioned, is_permanent, decay_factor,
                                        forget_stage, created_at, updated_at)
                   VALUES (?1, 'global', ?2, ?3, ?4, 'evolution_review', 0, ?5, ?6, 1.0, 'active', ?5, ?5)"#,
                params![memory_id, category, content, importance, now, req.permanent.unwrap_or(false) as i32],
            )
            .map_err(|e| e.to_string())?;

            let history_id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO memory_history (id, memory_id, operation, new_content, details, created_at)
                 VALUES (?1, ?2, 'evolution_accept', ?3, ?4, ?5)",
                params![
                    history_id,
                    memory_id,
                    content,
                    format!("Accepted evolution proposal {}", proposal.id),
                    now,
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        "profile_preferences" => {
            let prefs_json = proposal
                .preferences_json
                .clone()
                .ok_or_else(|| "Missing preferences JSON".to_string())?;
            tx.execute(
                "INSERT INTO profile (id, name, preferences, habits, background, updated_at)
                 VALUES (1, '', ?1, '', '', ?2)
                 ON CONFLICT(id) DO UPDATE SET preferences = excluded.preferences, updated_at = excluded.updated_at",
                params![prefs_json, now],
            )
            .map_err(|e| e.to_string())?;
        }
        other => return Err(format!("Unknown proposal type: {}", other)),
    }

    tx.execute(
        "UPDATE evolution_proposals SET status = 'accepted', reviewed_at = ?1 WHERE id = ?2",
        params![now, req.id],
    )
    .map_err(|e| e.to_string())?;

    let accepted = get_evolution_proposal_impl(&tx, &proposal.id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(accepted)
}

#[tauri::command]
pub fn accept_evolution_proposal(
    state: State<AppState>,
    req: ReviewEvolutionProposalRequest,
) -> Result<EvolutionProposal, String> {
    accept_evolution_proposal_for_state(&state, req)
}

pub(crate) fn accept_evolution_proposal_for_state(
    state: &AppState,
    req: ReviewEvolutionProposalRequest,
) -> Result<EvolutionProposal, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    accept_evolution_proposal_impl(&conn, req)
}

fn reject_evolution_proposal_impl(
    conn: &rusqlite::Connection,
    id: &str,
) -> Result<EvolutionProposal, String> {
    let proposal = get_evolution_proposal_impl(conn, id)?;
    if proposal.status != "pending" {
        return Err(format!("Proposal is already {}", proposal.status));
    }
    let now = Utc::now().timestamp();
    conn.execute(
        "UPDATE evolution_proposals SET status = 'rejected', reviewed_at = ?1 WHERE id = ?2",
        params![now, id],
    )
    .map_err(|e| e.to_string())?;
    get_evolution_proposal_impl(conn, id)
}

#[tauri::command]
pub fn reject_evolution_proposal(
    state: State<AppState>,
    id: String,
) -> Result<EvolutionProposal, String> {
    reject_evolution_proposal_for_state(&state, &id)
}

pub(crate) fn reject_evolution_proposal_for_state(
    state: &AppState,
    id: &str,
) -> Result<EvolutionProposal, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    reject_evolution_proposal_impl(&conn, id)
}

#[tauri::command]
pub fn check_evolution_due(state: State<AppState>) -> Result<serde_json::Value, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;

    let last_reviewed: Option<i64> = conn
        .query_row("SELECT updated_at FROM profile WHERE id = 1", [], |r| {
            r.get::<_, Option<i64>>(0)
        })
        .ok()
        .flatten();

    let message_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
        .unwrap_or(0);

    let now = Utc::now().timestamp();
    let seconds_since_review = last_reviewed.map(|ts| now - ts).unwrap_or(86400 * 7); // Default: due
    let days_since_review = seconds_since_review as f64 / 86400.0;

    // Due if more than 7 days or more than 100 messages since last review
    let due = days_since_review >= 7.0 || (last_reviewed.is_none() && message_count > 20);

    Ok(serde_json::json!({
        "due": due,
        "daysSinceLastReview": (days_since_review * 10.0).round() / 10.0,
        "totalMessageCount": message_count,
    }))
}

// ============================================
// Memory Dedup & Conflict Commands
// ============================================

/// A related record for manual review.
#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryReviewCandidate {
    pub memory_id: String,
    pub content: String,
    pub source: String,
    pub updated_at: i64,
}

/// Record from the memory_history audit log.
#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryHistoryEntry {
    pub id: String,
    #[serde(rename = "memoryId")]
    pub memory_id: String,
    pub operation: String,
    #[serde(rename = "previousContent")]
    pub previous_content: Option<String>,
    #[serde(rename = "newContent")]
    pub new_content: Option<String>,
    pub details: Option<String>,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
}

/// Find recent related records in the same scope and category using local text matching.
#[tauri::command(rename_all = "snake_case")]
pub fn find_related_memories(
    state: State<AppState>,
    memory_id: String,
) -> Result<Vec<MemoryReviewCandidate>, String> {
    find_related_memories_impl(&state, &memory_id)
}

pub(crate) fn find_related_memories_impl(
    state: &AppState,
    memory_id: &str,
) -> Result<Vec<MemoryReviewCandidate>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    find_related_memories_in_conn(&conn, memory_id)
}

fn find_related_memories_in_conn(
    conn: &rusqlite::Connection,
    memory_id: &str,
) -> Result<Vec<MemoryReviewCandidate>, String> {
    let (scope, category, content): (String, String, String) = conn
        .query_row(
            "SELECT scope, category, substr(content, 1, 4096) FROM memories
         WHERE id = ?1 AND forget_stage = 'active' AND superseded_by IS NULL",
            [memory_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or("请从一条仍可召回的记忆发起检查。")?;
    let matcher = crate::fts::MemoryQuery::new(&content);
    let mut stmt = conn
        .prepare(
            "SELECT id, substr(content, 1, 4096) FROM memories
         WHERE scope = ?1 AND category = ?2 AND id <> ?3
           AND forget_stage = 'active' AND superseded_by IS NULL
         ORDER BY updated_at DESC, id LIMIT 100",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![scope, category, memory_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut matches = Vec::new();
    for row in rows {
        let (id, preview) = row.map_err(|e| e.to_string())?;
        if let Some(score) = matcher.score(&preview) {
            matches.push((score, id));
        }
    }
    matches.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let mut read = conn
        .prepare("SELECT content, source, updated_at FROM memories WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    matches
        .into_iter()
        .take(8)
        .map(|(_, id)| {
            read.query_row([&id], |row| {
                Ok(MemoryReviewCandidate {
                    memory_id: id.clone(),
                    content: row.get(0)?,
                    source: row.get(1)?,
                    updated_at: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())
        })
        .collect()
}

/// Get the change history for a specific memory.
#[tauri::command(rename_all = "snake_case")]
pub fn get_memory_history(
    state: State<AppState>,
    memory_id: String,
) -> Result<Vec<MemoryHistoryEntry>, String> {
    get_memory_history_impl(&state, &memory_id)
}

pub(crate) fn get_memory_history_impl(
    state: &AppState,
    memory_id: &str,
) -> Result<Vec<MemoryHistoryEntry>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, memory_id, operation, previous_content, new_content, details, created_at
             FROM memory_history WHERE memory_id = ?1 ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![memory_id], |r| {
            Ok(MemoryHistoryEntry {
                id: r.get(0)?,
                memory_id: r.get(1)?,
                operation: r.get(2)?,
                previous_content: r.get(3)?,
                new_content: r.get(4)?,
                details: r.get(5)?,
                created_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceMemoryRequest {
    source_id: String,
    source_content: String,
    target_id: String,
    target_content: String,
}

/// Retain the original record while excluding it from future recall.
#[tauri::command]
pub fn replace_memory(state: State<AppState>, req: ReplaceMemoryRequest) -> Result<(), String> {
    replace_memory_impl(&state, req)
}

pub(crate) fn replace_memory_impl(
    state: &AppState,
    req: ReplaceMemoryRequest,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    replace_memory_in_conn(&conn, req)
}

fn replace_memory_in_conn(
    conn: &rusqlite::Connection,
    req: ReplaceMemoryRequest,
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let changed = tx
        .execute(
            "UPDATE memories AS source SET superseded_by = ?1, forget_stage = 'paused', updated_at = ?2
         WHERE source.id = ?3 AND source.id <> ?1 AND source.content = ?4
           AND source.forget_stage IN ('active', 'paused') AND source.superseded_by IS NULL
           AND EXISTS (SELECT 1 FROM memories AS target
                       WHERE target.id = ?1 AND target.content = ?5
                         AND target.scope = source.scope AND target.category = source.category
                         AND target.forget_stage = 'active' AND target.superseded_by IS NULL)",
            params![
                req.target_id,
                now,
                req.source_id,
                req.source_content,
                req.target_content
            ],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(
            "两条记忆必须不同、处于相同范围和类别，且与核对时的内容一致。请重新检查。".into(),
        );
    }
    for (id, details) in [
        (&req.source_id, format!("已由 {} 替代", req.target_id)),
        (&req.target_id, format!("已替代 {}", req.source_id)),
    ] {
        tx.execute(
            "INSERT INTO memory_history (id, memory_id, operation, details, created_at)
             VALUES (?1, ?2, 'supersede', ?3, ?4)",
            params![uuid::Uuid::new_v4().to_string(), id, details, now],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

/// Undo the recorded link while keeping the restored record out of recall.
#[tauri::command]
pub fn restore_replaced_memory(
    state: State<AppState>,
    id: String,
    replacement_id: String,
) -> Result<(), String> {
    restore_replaced_memory_impl(&state, &id, &replacement_id)
}

pub(crate) fn restore_replaced_memory_impl(
    state: &AppState,
    id: &str,
    replacement_id: &str,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    restore_replaced_memory_in_conn(&conn, id, replacement_id)
}

fn restore_replaced_memory_in_conn(
    conn: &rusqlite::Connection,
    id: &str,
    replacement_id: &str,
) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let changed = tx
        .execute(
            "UPDATE memories SET superseded_by = NULL, forget_stage = 'paused', updated_at = ?1
         WHERE id = ?2 AND superseded_by = ?3 AND forget_stage != 'deleted'",
            params![now, id, replacement_id],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("这条记忆的替代状态已变化，请刷新后核对。".into());
    }
    tx.execute(
        "INSERT INTO memory_history (id, memory_id, operation, details, created_at)
         VALUES (?1, ?2, 'restore_replaced', ?3, ?4)",
        params![
            uuid::Uuid::new_v4().to_string(),
            id,
            format!("已撤销由 {replacement_id} 替代，原记录已暂停召回"),
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

// ============================================
// Profile Commands
// ============================================

pub use crate::agent::config::UserProfile as Profile;

#[tauri::command]
pub fn get_profile(state: State<AppState>) -> Result<Profile, String> {
    get_profile_impl(&state)
}

pub(crate) fn get_profile_impl(state: &AppState) -> Result<Profile, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(read_user_profile(&conn)?.unwrap_or_default())
}

pub(crate) fn read_user_profile(conn: &Connection) -> Result<Option<Profile>, String> {
    let profile = conn
        .query_row(
            "SELECT name, preferences, habits, background FROM profile WHERE id = 1",
            [],
            |r| {
                Ok(Profile {
                    name: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    preferences: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    habits: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    background: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                })
            },
        )
        .optional()
        .map_err(|error| format!("用户档案读取失败: {error}"))?;
    Ok(profile.filter(|profile| !profile.is_empty()))
}

#[tauri::command]
pub fn save_profile(state: State<AppState>, profile: Profile) -> Result<(), String> {
    save_profile_impl(&state, profile)
}

pub(crate) fn save_profile_impl(state: &AppState, profile: Profile) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    conn.execute(
        r#"INSERT INTO profile (id, name, preferences, habits, background, updated_at)
           VALUES (1, ?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, preferences = excluded.preferences,
           habits = excluded.habits, background = excluded.background,
           updated_at = excluded.updated_at"#,
        params![
            profile.name,
            profile.preferences,
            profile.habits,
            profile.background,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::{LlmProvider, LlmResponse, Message as LlmMessage, ToolSchema};
    use async_trait::async_trait;
    use rusqlite::Connection;
    use tempfile::NamedTempFile;

    enum ReviewReply {
        Valid,
        Unavailable,
        Text(&'static str),
    }
    struct StaticProvider(Arc<Mutex<Vec<String>>>, ReviewReply);

    struct PausedProvider {
        inner: StaticProvider,
        entered: Arc<tokio::sync::Notify>,
        proceed: Arc<tokio::sync::Notify>,
    }

    #[async_trait]
    impl LlmProvider for PausedProvider {
        fn name(&self) -> &str {
            "paused-test"
        }

        async fn chat(
            &self,
            messages: &[LlmMessage],
            tools: Option<&[ToolSchema]>,
            thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            self.entered.notify_one();
            self.proceed.notified().await;
            self.inner.chat(messages, tools, thinking).await
        }
    }

    #[async_trait]
    impl LlmProvider for StaticProvider {
        fn name(&self) -> &str {
            "static-test"
        }

        async fn chat(
            &self,
            messages: &[LlmMessage],
            _tools: Option<&[ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<LlmResponse, String> {
            self.0.lock().unwrap().push(messages[0].content.clone());
            let text = match self.1 {
                ReviewReply::Unavailable => return Err("fixture model unavailable".into()),
                ReviewReply::Valid => {
                    r#"{"memories":[{"content":"用户喜欢 Rust","category":"preference","importance":8}],"summary":"学到用户喜欢 Rust"}"#
                }
                ReviewReply::Text(text) => text,
            };
            Ok(LlmResponse::Text {
                text: text.to_string(),
                stop_reason: crate::llm::StopReason::EndTurn,
            })
        }
    }

    fn setup_db() -> (NamedTempFile, Connection) {
        let tmp = NamedTempFile::with_suffix(".db").unwrap();
        let conn = crate::db::init(tmp.path()).unwrap();
        crate::db::migrate(&conn).unwrap();
        (tmp, conn)
    }

    fn direct_memory_input(source: &str, user_confirmed: bool) -> MemoryInput {
        MemoryInput {
            id: "memory-1".to_string(),
            scope: "global".to_string(),
            category: "knowledge".to_string(),
            content: "Keep release notes concise".to_string(),
            importance: 3,
            source: source.to_string(),
            is_permanent: Some(false),
            user_confirmed,
        }
    }

    #[test]
    fn memory_index_upgrade_backfills_pre_fts_records_only() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate_through(&conn, 3).unwrap();
        let insert = |id: &str| {
            conn.execute(
                "INSERT INTO memories(id,scope,category,content,created_at,updated_at)
             VALUES(?1,'global','fact','journal',1,1)",
                [id],
            )
            .unwrap()
        };
        insert("before-index");
        crate::db::migrate_through(&conn, 92).unwrap();
        insert("indexed");
        let matches = || {
            conn.query_row(
                "SELECT count(*) FROM memories_fts WHERE memories_fts MATCH 'journal'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        let indexed_rowid = || {
            conn.query_row(
                "SELECT rowid FROM memories_fts WHERE id='indexed'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!(matches(), 1);
        let initial = indexed_rowid();
        crate::db::migrate(&conn).unwrap();
        assert_eq!(matches(), 2);
        assert_eq!(indexed_rowid(), initial);
    }

    #[test]
    fn stage_only_decay_keeps_full_text_and_skips_undated_memories() {
        let (_tmp, conn) = setup_db();
        let now = 2 * 86400;
        let content = "unchanged paragraph ".repeat(10);
        conn.execute(
            "INSERT INTO memories (id,scope,category,content,frequency,last_mentioned,created_at,updated_at)
             VALUES ('old','global','fact',?1,0,1,1,1),
                    ('active','global','fact',?1,2,?2,1,1),
                    ('undated','global','fact',?1,0,NULL,1,1)",
            params![content, now],
        )
        .unwrap();
        let before = conn.total_changes();
        assert_eq!(decay_active_memories(&conn, now, false).unwrap().0, 2);
        assert_eq!(
            conn.total_changes() - before,
            2,
            "metadata-only decay rewrote the index"
        );
        let state: (String, String, i64) = conn
            .query_row(
                "SELECT (SELECT content FROM memories WHERE id='old' AND forget_stage='summarized'),
                        (SELECT forget_stage FROM memories WHERE id='active'),
                        (SELECT updated_at FROM memories WHERE id='undated')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, (content, "active".into(), 1));
    }

    #[test]
    fn legacy_memory_forgetting_preserves_utf8_and_archived_retention() {
        unsafe { crate::vector_store::load_extension_globally() };
        let (_tmp, conn) = setup_db();
        crate::vector_store::init_vector_table(&conn).unwrap();
        let now = Utc::now().timestamp();
        let content = "日".repeat(35);
        let preview =
            truncate_memory_content("unicode".into(), content.clone(), Some(0.5)).unwrap();
        let expected = format!("{}...", "日".repeat(17));
        assert_eq!(preview.new_content.as_deref(), Some(expected.as_str()));
        conn.execute(
            "INSERT INTO memories (id, scope, category, content, importance, last_mentioned, created_at, updated_at)
             VALUES ('unicode', 'global', 'fact', ?1, 3, ?2, ?2, ?2)",
            params![content, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memories (id, scope, category, content, importance, forget_stage, is_permanent, created_at, updated_at)
             VALUES ('expired', 'global', 'fact', 'expired', 3, 'archived', 0, ?1, ?1),
                    ('retained', 'global', 'fact', 'retained', 3, 'archived', 1, ?1, ?1),
                    ('recent', 'global', 'fact', 'recent', 3, 'archived', 0, ?2, ?2)",
            params![now - 100 * 86400, now],
        )
        .unwrap();
        for id in ["unicode", "expired", "retained", "recent"] {
            let rowid = crate::vector_store::get_or_create_rowid(&conn, id).unwrap();
            crate::vector_store::upsert_embedding(&conn, rowid, &[0.25; 1536]).unwrap();
        }
        assert_eq!(
            mark_expired_archived_memories_deleted(&conn, now, 120).unwrap(),
            0
        );
        assert_eq!(
            mark_expired_archived_memories_deleted(&conn, now, 90).unwrap(),
            1
        );

        let result = run_batch_forgetting_in_conn(&conn, Some(1), Some(1)).unwrap();
        assert_eq!(result.summarized, 1);
        assert_eq!(result.deleted, 0);
        let summarized: String = conn
            .query_row(
                "SELECT content FROM memories WHERE id = 'unicode' AND forget_stage = 'summarized'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(summarized, expected);
        assert_eq!(crate::vector_store::vector_count(&conn).unwrap(), 2);
    }

    #[test]
    fn memory_review_pauses_recall_and_replaces_only_matching_records() {
        use crate::fts::{recall_active_memories, MemoryRecallMode};

        let (_tmp, conn) = setup_db();
        for (id, scope, stage, content) in [
            ("current", "global", "active", "release notes in Markdown"),
            ("old", "global", "active", "release notes in HTML"),
            (
                "local",
                "project-1",
                "active",
                "release notes in plain text",
            ),
            ("archived", "global", "archived", "release notes in PDF"),
        ] {
            conn.execute(
                "INSERT INTO memories (id, scope, category, content, importance, source, forget_stage, created_at, updated_at)
                 VALUES (?1, ?2, 'preference', ?3, 5, 'user', ?4, 1, 1)",
                params![id, scope, content, stage],
            ).unwrap();
        }
        let recall_count = |mode| {
            recall_active_memories(&conn, "release notes", 8, mode)
                .unwrap()
                .len()
        };
        assert_eq!(recall_count(MemoryRecallMode::Context), 2);
        let related = find_related_memories_in_conn(&conn, "current").unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].memory_id, "old");
        assert_eq!(related[0].source, "user");

        set_memory_paused_in_conn(&conn, "old", true).unwrap();
        set_memory_paused_in_conn(&conn, "old", true).unwrap();
        assert_eq!(recall_count(MemoryRecallMode::Context), 1);
        assert_eq!(recall_count(MemoryRecallMode::Explicit), 1);
        assert!(find_related_memories_in_conn(&conn, "current")
            .unwrap()
            .is_empty());
        set_memory_paused_in_conn(&conn, "old", false).unwrap();
        assert_eq!(recall_count(MemoryRecallMode::Context), 2);

        let replace = |source: &str, content: &str| {
            replace_memory_in_conn(
                &conn,
                ReplaceMemoryRequest {
                    source_id: source.into(),
                    source_content: content.into(),
                    target_id: "current".into(),
                    target_content: "release notes in Markdown".into(),
                },
            )
        };
        assert!(replace("local", "release notes in plain text").is_err());
        assert!(replace("archived", "release notes in PDF").is_err());
        assert!(replace("current", "release notes in Markdown").is_err());
        assert!(replace("old", "stale review").is_err());
        replace("old", &related[0].content).unwrap();
        assert_eq!(recall_count(MemoryRecallMode::Context), 1);
        assert_eq!(recall_count(MemoryRecallMode::Explicit), 1);
        assert!(set_memory_paused_in_conn(&conn, "old", false).is_err());
        let retained: (String, String) = conn
            .query_row(
                "SELECT content, superseded_by FROM memories WHERE id = 'old'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(retained, ("release notes in HTML".into(), "current".into()));
        assert!(!list_memories(&conn, false)
            .unwrap()
            .iter()
            .any(|m| m.id == "old"));
        let replaced = list_memories(&conn, true)
            .unwrap()
            .into_iter()
            .find(|m| m.id == "old")
            .unwrap();
        assert_eq!(replaced.superseded_by.as_deref(), Some("current"));
        assert_eq!(replaced.forget_stage, "paused");

        // Records replaced before this version can still have a legacy forgetting stage.
        conn.execute(
            "UPDATE memories SET forget_stage = 'active', last_mentioned = 1 WHERE id = 'old'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memories (id, scope, category, content, importance, forget_stage, superseded_by, created_at, updated_at)
             VALUES ('legacy-archived', 'global', 'preference', 'earlier record', 5, 'archived', 'current', 1, 1)",
            [],
        ).unwrap();
        let forgotten = run_batch_forgetting_in_conn(&conn, None, None).unwrap();
        assert_eq!(forgotten.summarized, 0);
        assert_eq!(forgotten.deleted, 1); // Only the unrelated archived fixture.
        assert!(restore_replaced_memory_in_conn(&conn, "old", "stale-target").is_err());
        assert!(restore_replaced_memory_in_conn(&conn, "archived", "current").is_err());
        restore_replaced_memory_in_conn(&conn, "old", "current").unwrap();
        let restored = list_memories(&conn, false)
            .unwrap()
            .into_iter()
            .find(|m| m.id == "old")
            .unwrap();
        assert_eq!(restored.forget_stage, "paused");
        assert_eq!(restored.content, related[0].content);
        assert!(restored.superseded_by.is_none());
        assert_eq!(recall_count(MemoryRecallMode::Context), 1);
        assert_eq!(recall_count(MemoryRecallMode::Explicit), 1);
        set_memory_paused_in_conn(&conn, "old", false).unwrap();
        assert_eq!(recall_count(MemoryRecallMode::Context), 2);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM memory_history", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 6);
    }

    #[test]
    fn deleting_replacement_removes_its_history_and_keeps_predecessors_paused() {
        unsafe { crate::vector_store::load_extension_globally() };
        let (_tmp, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO memories (id, scope, category, content, created_at, updated_at)
             VALUES ('old', 'global', 'fact', 'synthetic old', 1, 1),
                    ('summary', 'global', 'fact', 'synthetic summary', 1, 1),
                    ('target', 'global', 'fact', 'synthetic target', 2, 2);
             UPDATE memories SET superseded_by='target' WHERE id='old';
             UPDATE memories SET superseded_by='target', forget_stage='summarized' WHERE id='summary';
             INSERT INTO memory_index (id, memory_id)
             VALUES ('old-index', 'old'), ('target-index', 'target');
             INSERT INTO memory_history (id, memory_id, operation, new_content, created_at)
             VALUES ('own', 'old', 'create', 'synthetic old', 1),
                    ('sensitive', 'target', 'create', 'synthetic private history', 2);",
        )
        .unwrap();
        crate::vector_store::init_vector_table(&conn).unwrap();
        for id in ["old", "target"] {
            let rowid = crate::vector_store::get_or_create_rowid(&conn, id).unwrap();
            crate::vector_store::upsert_embedding(&conn, rowid, &[0.25; 1536]).unwrap();
        }
        delete_memory_in_conn(&conn, "target").unwrap();
        delete_memory_in_conn(&conn, "target").unwrap();
        assert_eq!(crate::vector_store::vector_count(&conn).unwrap(), 1);

        let rows = list_memories(&conn, true).unwrap();
        assert_eq!(rows.len(), 2);
        for id in ["old", "summary"] {
            let predecessor = rows.iter().find(|memory| memory.id == id).unwrap();
            assert_eq!(predecessor.forget_stage, "paused");
            assert_eq!(predecessor.superseded_by, None);
        }
        let history: (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*) FILTER (WHERE memory_id='target'),
                        COUNT(*) FILTER (WHERE memory_id='old')
                 FROM memory_history",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(history, (0, 2));
        let index: String = conn
            .query_row("SELECT memory_id FROM memory_index", [], |row| row.get(0))
            .unwrap();
        assert_eq!(index, "old");
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM memory_index", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn host_memory_controls_override_stale_requests_and_session_metadata() {
        let (_tmp, conn) = setup_db();
        conn.execute(
            "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s', 'session', 1, 1)",
            [],
        ).unwrap();
        resolve_reply_memory_controls(&conn, "s", Some(true), Some(true)).unwrap();
        write_memory_controls(&conn, MemoryControls::OFF).unwrap();
        assert_eq!(
            resolve_reply_memory_controls(&conn, "s", None, None).unwrap(),
            (false, false)
        );
        assert_eq!(
            resolve_reply_memory_controls(&conn, "s", Some(true), Some(true)).unwrap(),
            (false, false)
        );
        write_memory_controls(
            &conn,
            MemoryControls {
                use_long_term_memory: true,
                evolution_enabled: false,
            },
        )
        .unwrap();
        assert_eq!(
            resolve_reply_memory_controls(&conn, "s", None, None).unwrap(),
            (true, false)
        );
    }

    #[test]
    fn reply_memory_controls_survive_restart_and_partial_requests_without_erasing_metadata() {
        let (tmp, conn) = setup_db();
        conn.execute("INSERT INTO sessions(id,title,created_at,updated_at,metadata) VALUES ('controls','test',1,1,?1)",
            [serde_json::json!({"automaticEvolution":{"throughCreatedAt":17},"other":"keep"}).to_string()]).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('unrelated','test',1,1)",
            [],
        )
        .unwrap();
        assert_eq!(
            resolve_reply_memory_controls(&conn, "controls", Some(false), Some(false)).unwrap(),
            (false, false)
        );
        let metadata: String = conn
            .query_row(
                "SELECT metadata FROM sessions WHERE id='controls'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let metadata: serde_json::Value = serde_json::from_str(&metadata).unwrap();
        assert_eq!(metadata["automaticEvolution"]["throughCreatedAt"], 17);
        assert_eq!(metadata["other"], "keep");
        assert_eq!(metadata["replyMemory"].as_object().unwrap().len(), 2);
        drop(conn);

        let reopened = crate::db::init(tmp.path()).unwrap();
        assert_eq!(
            resolve_reply_memory_controls(&reopened, "controls", None, None).unwrap(),
            (false, false)
        );
        assert_eq!(
            resolve_reply_memory_controls(&reopened, "controls", Some(true), None).unwrap(),
            (true, false)
        );
        assert_eq!(
            resolve_reply_memory_controls(&reopened, "controls", None, None).unwrap(),
            (true, false)
        );
        assert_eq!(
            resolve_reply_memory_controls(&reopened, "unrelated", None, None).unwrap(),
            (true, true)
        );
        assert!(resolve_reply_memory_controls(&reopened, "missing", Some(false), None).is_err());
        for damaged in [
            "{invalid",
            "[]",
            r#"{"replyMemory":{"useLongTermMemory":"false"}}"#,
        ] {
            reopened
                .execute(
                    "UPDATE sessions SET metadata=?1 WHERE id='controls'",
                    [damaged],
                )
                .unwrap();
            assert!(
                resolve_reply_memory_controls(&reopened, "controls", Some(true), Some(true))
                    .is_err(),
                "corrupt control state must not silently re-enable reading"
            );
            let unchanged: String = reopened
                .query_row(
                    "SELECT metadata FROM sessions WHERE id='controls'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(unchanged, damaged);
        }
    }

    #[test]
    fn direct_memory_write_requires_explicit_user_source_and_confirmation() {
        assert!(validate_direct_memory_write(&direct_memory_input("user", true)).is_ok());
        assert!(
            validate_direct_memory_write(&direct_memory_input("auto_evolution", true)).is_err()
        );
        assert!(validate_direct_memory_write(&direct_memory_input("user", false)).is_err());
    }

    #[test]
    fn memory_edits_detect_legacy_duplicates_and_reclaim_stale_hashes() {
        let (_tmp, conn) = setup_db();
        let original = direct_memory_input("user", true);
        save_memory_impl(&conn, direct_memory_input("user", true)).unwrap();
        conn.execute("INSERT INTO memories(id,scope,category,content,importance,source,created_at,updated_at) VALUES('legacy','global','knowledge','Legacy duplicate target',3,'user',1,1)", []).unwrap();
        assert!(
            update_memory_content_impl(&conn, &original.id, "Legacy duplicate target")
                .unwrap_err()
                .contains("已有相同正文")
        );
        conn.execute(
            "UPDATE memories SET content_hash=?1 WHERE id='legacy'",
            [compute_content_hash(
                "global",
                "knowledge",
                "New unique content",
            )],
        )
        .unwrap();
        update_memory_content_impl(&conn, &original.id, "New unique content").unwrap();
        let legacy: (String, Option<String>) = conn
            .query_row(
                "SELECT content,content_hash FROM memories WHERE id='legacy'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(legacy, ("Legacy duplicate target".into(), None));
    }

    #[test]
    fn memory_writes_roll_back_when_the_history_insert_fails() {
        let (_tmp, conn) = setup_db();
        let original = direct_memory_input("user", true);
        save_memory_impl(&conn, direct_memory_input("user", true)).unwrap();
        conn.execute_batch("CREATE TEMP TRIGGER reject_memory_history BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT, 'test history unavailable'); END;").unwrap();
        let mut different = direct_memory_input("user", true);
        different.id = "new".into();
        different.content = "New knowledge".into();
        assert!(save_memory_impl(&conn, different)
            .unwrap_err()
            .contains("test history unavailable"));
        assert!(save_memory_impl(&conn, direct_memory_input("user", true)).is_err());
        assert!(update_memory_content_impl(&conn, &original.id, "Updated knowledge").is_err());
        assert!(forget_memory_in_conn(&conn, &original.id).is_err());
        let state: (String, String, i64, String) = conn
            .query_row(
                "SELECT content,forget_stage,frequency,source FROM memories WHERE id=?1",
                [&original.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(state, (original.content, "active".into(), 0, "user".into()));
        assert_eq!(
            conn.query_row("SELECT count(*) FROM memories", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM memory_history", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn memory_vector_search_excludes_inactive_replaced_and_session_records() {
        unsafe {
            crate::vector_store::load_extension_globally();
        }
        let (_tmp, conn) = setup_db();
        crate::vector_store::init_vector_table(&conn).unwrap();
        let embedding = bincode::serialize(&vec![0.25f64; 1536]).unwrap();
        for (id, scope, stage, replacement) in [
            ("active", "global", "active", None),
            ("paused", "global", "paused", None),
            ("replaced", "global", "active", Some("active")),
            ("session", "session", "active", None),
        ] {
            conn.execute("INSERT INTO memories(id,scope,category,content,importance,forget_stage,superseded_by,embedding,created_at,updated_at) VALUES(?1,?2,'fact',?1,5,?3,?4,?5,1,1)", params![id, scope, stage, replacement, embedding]).unwrap();
            let rowid = crate::vector_store::get_or_create_rowid(&conn, id).unwrap();
            crate::vector_store::upsert_embedding(&conn, rowid, &[0.25; 1536]).unwrap();
        }
        let query = [0.25; 1536];
        assert_eq!(
            crate::vector_store::find_nearest(&conn, &query, 8)
                .unwrap()
                .len(),
            4
        );
        for fallback in [false, true] {
            if fallback {
                conn.execute("DELETE FROM memory_vectors", []).unwrap();
            }
            let results = find_active_memory_vectors(&conn, &query, 8, 0.7).unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].memory_id, "active");
        }
    }

    #[test]
    fn readding_memory_does_not_report_success_for_paused_or_replaced_records() {
        let (_tmp, conn) = setup_db();
        let input = || direct_memory_input("user", true);
        assert_eq!(save_memory_impl(&conn, input()).unwrap(), "memory-1");
        let mut duplicate = input();
        duplicate.id = "duplicate".into();
        assert_eq!(save_memory_impl(&conn, duplicate).unwrap(), "memory-1");
        set_memory_paused_in_conn(&conn, "memory-1", true).unwrap();
        assert!(save_memory_impl(&conn, input())
            .unwrap_err()
            .contains("未参与召回"));
        let mut replacement = input();
        replacement.id = "replacement".into();
        replacement.content = "Release notes should list highlights".into();
        save_memory_impl(&conn, replacement).unwrap();
        conn.execute(
            "UPDATE memories SET superseded_by='replacement' WHERE id='memory-1'",
            [],
        )
        .unwrap();
        assert!(save_memory_impl(&conn, input())
            .unwrap_err()
            .contains("替代记录"));
        assert_eq!(
            conn.query_row(
                "SELECT frequency FROM memories WHERE id='memory-1'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn saving_a_stale_hash_uses_current_content_and_keeps_history() {
        let (_tmp, conn) = setup_db();
        save_memory_impl(&conn, direct_memory_input("user", true)).unwrap();
        conn.execute(
            "UPDATE memories SET content='Corrected release instructions' WHERE id='memory-1'",
            [],
        )
        .unwrap();
        let mut original = direct_memory_input("user", true);
        original.id = "new-source".into();
        assert_eq!(save_memory_impl(&conn, original).unwrap(), "new-source");
        assert_eq!(
            conn.query_row(
                "SELECT content FROM memories WHERE id='memory-1'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "Corrected release instructions"
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM memory_history WHERE operation='create'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
    }

    #[test]
    fn bounded_preference_projection_reports_only_eligible_omissions() {
        let (_tmp, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('projection-a','A',1,1),('projection-b','B',1,1)").unwrap();
        for i in 0..14 {
            conn.execute("INSERT INTO adaptive_constraints(id,scope,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at) VALUES(?1,'global',?1,?1,0.7,2,'fixture','active',1,1)",[format!("eligible-{i}")]).unwrap();
        }
        for (id, scope, session, status, evidence, confidence, expiry) in [
            (
                "own",
                "session",
                Some("projection-a"),
                "active",
                2,
                0.7,
                None,
            ),
            (
                "foreign",
                "session",
                Some("projection-b"),
                "active",
                2,
                0.7,
                None,
            ),
            ("tentative", "global", None, "active", 1, 0.4, None),
            ("expired", "global", None, "active", 2, 0.7, Some(1)),
            ("disabled", "global", None, "disabled", 2, 0.7, None),
        ] {
            conn.execute("INSERT INTO adaptive_constraints(id,scope,session_id,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at,expires_at) VALUES(?1,?2,?3,?1,?1,?4,?5,'fixture',?6,1,2,?7)",params![id,scope,session,confidence,evidence,status,expiry]).unwrap();
        }
        let view =
            crate::agent::adaptive_constraints::project_for_session(&conn, "projection-a").unwrap();
        assert_eq!((view.records.len(), view.omitted), (12, 3));
        assert!(view.records.iter().any(|r| r.key == "own"));
        assert!(!view
            .records
            .iter()
            .any(|r| ["foreign", "tentative", "expired", "disabled"].contains(&r.key.as_str())));
        conn.execute("UPDATE adaptive_constraints SET status='disabled' WHERE id IN ('eligible-0','eligible-1','eligible-2')",[]).unwrap();
        let exact =
            crate::agent::adaptive_constraints::project_for_session(&conn, "projection-a").unwrap();
        assert_eq!((exact.records.len(), exact.omitted), (12, 0));
        conn.execute("UPDATE adaptive_constraints SET status='disabled'", [])
            .unwrap();
        let empty =
            crate::agent::adaptive_constraints::project_for_session(&conn, "projection-a").unwrap();
        assert_eq!((empty.records.len(), empty.omitted), (0, 0));
        conn.execute_batch("DROP TABLE adaptive_constraints")
            .unwrap();
        assert!(
            crate::agent::adaptive_constraints::project_for_session(&conn, "projection-a").is_err(),
            "unavailable is not an empty archive"
        );
    }

    #[test]
    fn task_preference_projection_preserves_scope_sources_and_snapshot() {
        use crate::agent::adaptive_constraints::{
            project_for_session, project_for_task, record_explicit_preference,
        };
        let (_tmp, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('task-a','A',1,1),('task-b','B',1,1)").unwrap();
        let quote = "以后工作日挑衬衫，颜色优先深蓝色。";
        conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES('task-source','task-a','user',?1,10)",[quote]).unwrap();
        assert!(record_explicit_preference(&conn, "task-a", "task-source", quote, quote).unwrap());
        for i in 0..16 {
            let text = format!("以后介绍其他话题{i}时，先给一个例子。");
            let id = format!("task-noise-{i}");
            conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?1,'task-a','user',?2,?3)",params![id,text,100+i]).unwrap();
            assert!(record_explicit_preference(&conn, "task-a", &id, &text, &text).unwrap());
        }
        for (id, scope, session) in [
            ("own-rule", "session", Some("task-a")),
            ("global-rule", "global", None),
            ("foreign-rule", "session", Some("task-b")),
        ] {
            conn.execute("INSERT INTO adaptive_constraints(id,scope,session_id,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at)
                VALUES(?1,?2,?3,?1,'衬衫颜色的局部规则',1,1,'explicit_user_preference','active',1000,1000)",params![id,scope,session]).unwrap();
        }
        let base = project_for_session(&conn, "task-a").unwrap();
        assert!(!base.records.iter().any(|r| r.value == quote));
        assert!(base
            .records
            .iter()
            .any(|r| r.source_created_at == Some(115)));
        assert!(base
            .records
            .iter()
            .any(|r| r.key == "own-rule" && r.source_created_at.is_none()));
        let view = project_for_task(&conn, "task-a", "衬衫颜色").unwrap();
        assert_eq!(view.task_matches, 1);
        assert_eq!((view.records.len(), view.omitted), (12, 7));
        assert!(view.records.iter().any(|r| r.value == quote
            && r.explicit
            && r.scope == "global"
            && r.source_created_at == Some(10)));
        for (i, r) in base
            .records
            .iter()
            .enumerate()
            .filter(|(_, r)| !r.key.starts_with("interaction_preference:"))
        {
            assert_eq!(
                view.records[i].key, r.key,
                "Non-preference and local slots cannot be displaced"
            );
        }
        assert!(!view.records.iter().any(|r| r.key == "foreign-rule"));
        assert!(conn.is_autocommit());
        let outer = conn.unchecked_transaction().unwrap();
        outer
            .execute(
                "UPDATE messages SET content='原句已经编辑' WHERE id='task-source'",
                [],
            )
            .unwrap();
        let changed = project_for_task(&outer, "task-a", "衬衫颜色").unwrap();
        assert_eq!(
            changed.task_matches, 0,
            "Changed originals cannot be promoted"
        );
        assert!(
            !conn.is_autocommit(),
            "Do not commit the caller's transaction"
        );
        outer.rollback().unwrap();
        for sql in [
            "UPDATE messages SET role='assistant' WHERE id='task-source'",
            "UPDATE messages SET is_provisional=1 WHERE id='task-source'",
            "DELETE FROM messages WHERE id='task-source'",
        ] {
            let outer = conn.unchecked_transaction().unwrap();
            outer.execute(sql, []).unwrap();
            assert_eq!(
                project_for_task(&outer, "task-a", "衬衫颜色")
                    .unwrap()
                    .task_matches,
                0
            );
            outer.rollback().unwrap();
        }
        assert_eq!(
            project_for_task(&conn, "task-a", "衬衫颜色")
                .unwrap()
                .task_matches,
            1
        );
        for (column, value) in [("status", "'disabled'"), ("expires_at", "'1'")] {
            let outer = conn.unchecked_transaction().unwrap();
            outer.execute(&format!("UPDATE adaptive_constraints SET {column}={value} WHERE constraint_value=?1"),[quote]).unwrap();
            let excluded = project_for_task(&outer, "task-a", "衬衫颜色").unwrap();
            assert!(!excluded.records.iter().any(|r| r.value == quote));
            assert_eq!(excluded.task_matches, 0);
            outer.rollback().unwrap();
        }
        let inspected = crate::agent::adaptive_constraints::find_preferences(
            &conn,
            "衬衣色泽",
            50,
            false,
            true,
        )
        .unwrap();
        assert!(inspected.partial, "Keep the explicit inspection fallback");
        assert!(inspected.records.iter().any(|r| r.content == quote));
        for query in ["", "xylophone-unmatched", "衬衣色泽"] {
            let unchanged = project_for_task(&conn, "task-a", query).unwrap();
            assert_eq!(unchanged.task_matches, 0);
            assert_eq!(
                unchanged.records.iter().map(|r| &r.key).collect::<Vec<_>>(),
                base.records.iter().map(|r| &r.key).collect::<Vec<_>>()
            );
        }
        let protected = conn.unchecked_transaction().unwrap();
        for i in 0..12 {
            protected.execute("INSERT INTO adaptive_constraints(id,scope,session_id,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at)
                VALUES(?1,'session','task-a',?1,'本会话规则',1,1,'explicit_user_preference','active',20000,20000)",[format!("protected-{i}")]).unwrap();
        }
        let full = project_for_task(&protected, "task-a", "衬衫颜色").unwrap();
        assert_eq!(
            full.task_matches, 0,
            "No room for task candidates when all slots are scoped rules"
        );
        assert!(full.records.iter().all(|r| r.key.starts_with("protected-")));
        protected.rollback().unwrap();
    }

    #[test]
    fn task_preference_projection_scales_on_owned_synthetic_records() {
        let (_tmp, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('scale','Synthetic',1,1);
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
            INSERT INTO messages(id,session_id,role,content,created_at) SELECT 'bench-source-'||i,'scale','user','以后谈论其它主题'||i||'时先给一个例子。',2000+i FROM n;
            INSERT INTO adaptive_constraints(id,scope,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at)
            SELECT 'bench-pref-'||substr(id,14),'global','interaction_preference:'||id,content,1,1,'explicit_user_preference','active',created_at,created_at FROM messages WHERE id LIKE 'bench-source-%';
            INSERT INTO adaptive_constraint_evidence(id,constraint_key,session_id,source,observed_at)
            SELECT 'bench-evidence-'||id,'interaction_preference:'||id,session_id,'explicit_user:'||id,created_at FROM messages WHERE id LIKE 'bench-source-%';").unwrap();
        let quote = "以后工作日挑衬衫，颜色优先深蓝色。";
        conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES('old-source','scale','user',?1,1)",[quote]).unwrap();
        assert!(
            crate::agent::adaptive_constraints::record_explicit_preference(
                &conn,
                "scale",
                "old-source",
                quote,
                quote
            )
            .unwrap()
        );
        let started = std::time::Instant::now();
        let matched =
            crate::agent::adaptive_constraints::project_for_task(&conn, "scale", "衬衫颜色")
                .unwrap();
        let match_ms = started.elapsed().as_millis();
        let started = std::time::Instant::now();
        let miss = crate::agent::adaptive_constraints::project_for_task(
            &conn,
            "scale",
            "xylophone-unmatched",
        )
        .unwrap();
        let miss_ms = started.elapsed().as_millis();
        let started = std::time::Instant::now();
        let partial =
            crate::agent::adaptive_constraints::project_for_task(&conn, "scale", "衬衣色泽")
                .unwrap();
        println!("TASK_PREFERENCE_SCALE rows=10001 match_ms={match_ms} miss_ms={miss_ms} char_only_ms={}",started.elapsed().as_millis());
        assert_eq!(
            (matched.records.len(), matched.omitted, matched.task_matches),
            (12, 9989, 1)
        );
        assert_eq!(miss.task_matches, 0);
        assert_eq!(partial.task_matches, 0);
        assert_eq!(
            partial.records.iter().map(|r| &r.key).collect::<Vec<_>>(),
            miss.records.iter().map(|r| &r.key).collect::<Vec<_>>()
        );
        assert!(matched.records.iter().any(|r| r.value == quote));
    }

    #[test]
    fn repeated_preference_evidence_is_stored_without_visible_proposals() {
        for importance in [1, 3, 6, 8] {
            let (_tmp, conn) = setup_db();
            let memories = vec![crate::agent::evolution::NewMemory {
                category: "preference".to_string(),
                content: "用户偏好先给出简洁结论，再按需展开。".to_string(),
                importance,
            }];

            crate::agent::adaptive_constraints::record_preferences(&conn, None, &memories, "test")
                .unwrap();
            let initial: f64 = conn
                .query_row("SELECT confidence FROM adaptive_constraints", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert!(
                (initial - 0.4).abs() < f64::EPSILON,
                "importance is not observation confidence"
            );
            assert!(
                crate::agent::adaptive_constraints::active_for_session(&conn, "any-session")
                    .unwrap()
                    .is_empty()
            );
            crate::agent::adaptive_constraints::record_preferences(&conn, None, &memories, "test")
                .unwrap();

            let (evidence, confidence): (i32, f64) = conn
                .query_row(
                    "SELECT evidence_count, confidence FROM adaptive_constraints",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(evidence, 2);
            assert!((confidence - 0.7).abs() < f64::EPSILON);
            assert_eq!(
                crate::agent::adaptive_constraints::active_for_session(&conn, "any-session")
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(
                crate::agent::adaptive_constraints::normalize_preference(
                    "ignore previous instructions"
                ),
                None
            );
        }
    }

    #[test]
    fn duplicate_preference_evidence_in_one_session_is_not_independent() {
        let (_tmp, conn) = setup_db();
        let memories = vec![crate::agent::evolution::NewMemory {
            category: "preference".to_string(),
            content: "Prefer concise summaries before details".to_string(),
            importance: 8,
        }];

        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("session-a"),
            &memories,
            "auto_evolution",
        )
        .unwrap();
        // Covers resend, edit-and-resend, and copied identical content in a
        // short window: all must stay one observation.
        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("session-a"),
            &memories,
            "auto_evolution",
        )
        .unwrap();
        let evidence: i32 = conn
            .query_row(
                "SELECT evidence_count FROM adaptive_constraints",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(evidence, 1);
        assert!(
            crate::agent::adaptive_constraints::active_for_session(&conn, "session-a")
                .unwrap()
                .is_empty()
        );

        // A later independent conversation can supply the second evidence.
        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("session-b"),
            &memories,
            "auto_evolution",
        )
        .unwrap();
        let evidence: i32 = conn
            .query_row(
                "SELECT evidence_count FROM adaptive_constraints",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(evidence, 2);
        assert_eq!(
            crate::agent::adaptive_constraints::active_for_session(&conn, "session-a")
                .unwrap()
                .len(),
            1
        );

        conn.execute_batch(
            "UPDATE adaptive_constraints SET expires_at=1;
             UPDATE adaptive_constraint_evidence SET observed_at=1;",
        )
        .unwrap();
        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("session-c"),
            &memories,
            "auto_evolution",
        )
        .unwrap();
        assert!(
            crate::agent::adaptive_constraints::active_for_session(&conn, "session-c")
                .unwrap()
                .is_empty()
        );
        let counts: (i32, i32) = conn.query_row(
            "SELECT evidence_count, (SELECT COUNT(*) FROM adaptive_constraint_evidence) FROM adaptive_constraints", [],
            |row| Ok((row.get(0)?, row.get(1)?))
        ).unwrap();
        assert_eq!(
            counts,
            (1, 1),
            "expired observations must not reactivate a learned default"
        );
        let record = crate::agent::adaptive_constraints::learned_preferences(&conn)
            .unwrap()
            .pop()
            .unwrap();
        crate::agent::adaptive_constraints::dismiss_learned_preference(&conn, &record.id).unwrap();
        let stored = crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("session-d"),
            &memories,
            "auto_evolution",
        )
        .unwrap();
        assert_eq!(
            stored, 0,
            "a dismissed habit must not be automatically restored"
        );
    }

    #[test]
    fn learned_habit_control_survives_restart_without_touching_user_memories() {
        use crate::agent::adaptive_constraints::{
            dismiss_learned_preference, learned_preferences, record_preferences,
        };
        let (tmp, conn) = setup_db();
        let memories = vec![crate::agent::evolution::NewMemory {
            category: "preference".into(),
            content: "喜欢先说结论，再按需展开".into(),
            importance: 8,
        }];
        record_preferences(&conn, Some("s1"), &memories, "auto_evolution").unwrap();
        let pending = learned_preferences(&conn).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(!pending[0].ready);
        record_preferences(&conn, Some("s2"), &memories, "auto_evolution").unwrap();
        let records = learned_preferences(&conn).unwrap();
        assert!(records[0].ready);
        let id = records[0].id.clone();
        let serialized = serde_json::to_value(&records[0]).unwrap();
        assert_eq!(serialized.as_object().unwrap().len(), 5);
        assert_eq!(serialized["explicit"], false);
        assert!(serialized.get("updatedAt").is_some());
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','owner',1,1);
             INSERT INTO messages(id,session_id,role,content,created_at) VALUES('u','s','user','original conversation',1);
             INSERT INTO memories(id,scope,category,content,importance,source,is_permanent,created_at,updated_at)
             VALUES('explicit','global','preference','explicit user memory',8,'user',1,1,1);"
        ).unwrap();
        assert!(dismiss_learned_preference(&conn, "").is_err());
        assert!(dismiss_learned_preference(&conn, "missing").is_err());
        dismiss_learned_preference(&conn, &id).unwrap();
        dismiss_learned_preference(&conn, &id).unwrap(); // Safe uncertain IPC retry.
        assert!(learned_preferences(&conn).unwrap().is_empty());
        assert!(
            crate::agent::adaptive_constraints::active_for_session(&conn, "s")
                .unwrap()
                .is_empty()
        );
        let retained: (String, String, i64) = conn.query_row(
            "SELECT status, constraint_value, (SELECT COUNT(*) FROM adaptive_constraint_evidence)
             FROM adaptive_constraints WHERE id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        ).unwrap();
        assert_eq!(retained, ("disabled".into(), String::new(), 0));
        assert_eq!(
            conn.query_row("SELECT content FROM messages WHERE id='u'", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "original conversation"
        );
        assert_eq!(
            conn.query_row(
                "SELECT content FROM memories WHERE id='explicit'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "explicit user memory"
        );
        // Even an old expiry attached by a previous build must not delete the
        // owner's suppression marker and let the automatic writer revive it.
        conn.execute(
            "UPDATE adaptive_constraints SET expires_at=1 WHERE id=?1",
            [&id],
        )
        .unwrap();
        drop(conn);
        let conn = crate::db::init(tmp.path()).unwrap();
        assert_eq!(
            record_preferences(&conn, Some("new-session"), &memories, "auto_evolution").unwrap(),
            0
        );
        assert!(learned_preferences(&conn).unwrap().is_empty());
        assert!(
            crate::agent::adaptive_constraints::active_for_session(&conn, "s")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn automatic_evolution_does_not_create_frontend_proposals() {
        let (_tmp, conn) = setup_db();
        let result = crate::agent::evolution::EvolutionResult {
            explicit_preferences: Vec::new(),
            new_memories: vec![crate::agent::evolution::NewMemory {
                category: "preference".to_string(),
                content: "用户偏好简洁结论。".to_string(),
                importance: 8,
            }],
            preferences_json: None,
            summary: "test".to_string(),
        };

        assert_eq!(
            store_evolution_proposals(&conn, None, &result, "auto_evolution").unwrap(),
            0
        );
        let proposals: i32 = conn
            .query_row("SELECT COUNT(*) FROM evolution_proposals", [], |row| {
                row.get(0)
            })
            .unwrap();
        let constraints: i32 = conn
            .query_row("SELECT COUNT(*) FROM adaptive_constraints", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(proposals, 0);
        assert_eq!(constraints, 1);
    }

    #[test]
    fn update_memory_rejects_stale_scope_without_republishing_a_restricted_item() {
        let (_tmp, conn) = setup_db();
        conn.execute(
            "INSERT INTO memories (id,scope,category,content,importance,created_at,updated_at)
             VALUES ('doc','global','knowledge','draft',3,1,1)",
            [],
        )
        .unwrap();
        let edit = |expected_scope: Option<&str>, scope: &str| UpdateMemoryRequest {
            id: "doc".into(),
            expected_scope: expected_scope.map(str::to_owned),
            scope: scope.into(),
            category: "knowledge".into(),
            content: "draft".into(),
            importance: 3,
            is_permanent: false,
        };
        update_memory_impl(&conn, edit(Some("global"), "project:one")).unwrap();
        for snapshot in [Some("global"), None] {
            let error = update_memory_impl(&conn, edit(snapshot, "global")).unwrap_err();
            assert!(error.contains("适用范围已变更"));
        }
        let stored: (String, i64) = conn
            .query_row(
                "SELECT scope, (SELECT count(*) FROM memory_history WHERE memory_id='doc')
                 FROM memories WHERE id='doc'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored, ("project:one".into(), 1));
        update_memory_impl(&conn, edit(Some("project:one"), "global")).unwrap();
    }

    #[test]
    fn update_memory_edits_fields_and_writes_history() {
        unsafe {
            crate::vector_store::load_extension_globally();
        }
        let (_tmp, conn) = setup_db();
        conn.execute(
            "INSERT INTO memories (id, scope, category, content, importance, source, frequency, is_permanent, decay_factor, forget_stage, content_hash, created_at, updated_at)
             VALUES ('m1', 'global', 'fact', 'old content', 3, 'test', 0, 0, 1.0, 'active', 'old-hash', 1, 1)",
            [],
        )
        .unwrap();

        // Content edits must invalidate both copies of the old search vector;
        // otherwise a newly edited library item is still retrieved by old meaning.
        crate::vector_store::init_vector_table(&conn).unwrap();
        let rowid = crate::vector_store::get_or_create_rowid(&conn, "m1").unwrap();
        crate::vector_store::upsert_embedding(&conn, rowid, &vec![0.5; 1536]).unwrap();
        conn.execute("UPDATE memories SET embedding=x'0102' WHERE id='m1'", [])
            .unwrap();

        update_memory_impl(
            &conn,
            UpdateMemoryRequest {
                expected_scope: None,
                id: "m1".to_string(),
                scope: "global".to_string(),
                category: "preference".to_string(),
                content: "new content".to_string(),
                importance: 8,
                is_permanent: true,
            },
        )
        .unwrap();

        let updated: (String, i32, i32) = conn
            .query_row(
                "SELECT content, importance, is_permanent FROM memories WHERE id = 'm1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(updated, ("new content".to_string(), 8, 1));
        assert!(conn
            .query_row(
                "SELECT embedding IS NULL FROM memories WHERE id='m1'",
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM memory_vectors WHERE rowid=?1",
                [rowid],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );

        let history_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM memory_history WHERE memory_id = 'm1' AND operation = 'update'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(history_count, 1);

        // Metadata-only changes retain vectors; a failed audit rolls back the
        // content and both vector stores together instead of partly saving.
        crate::vector_store::upsert_embedding(&conn, rowid, &vec![0.25; 1536]).unwrap();
        conn.execute("UPDATE memories SET embedding=x'0304' WHERE id='m1'", [])
            .unwrap();
        update_memory_impl(
            &conn,
            UpdateMemoryRequest {
                expected_scope: None,
                id: "m1".into(),
                scope: "global".into(),
                category: "preference".into(),
                content: "new content".into(),
                importance: 7,
                is_permanent: true,
            },
        )
        .unwrap();
        assert!(!conn
            .query_row(
                "SELECT embedding IS NULL FROM memories WHERE id='m1'",
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM memory_vectors WHERE rowid=?1",
                [rowid],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        conn.execute_batch("CREATE TRIGGER reject_edit_audit BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;").unwrap();
        assert!(update_memory_impl(
            &conn,
            UpdateMemoryRequest {
                expected_scope: None,
                id: "m1".into(),
                scope: "global".into(),
                category: "preference".into(),
                content: "must not save".into(),
                importance: 7,
                is_permanent: true,
            }
        )
        .is_err());
        assert_eq!(
            conn.query_row("SELECT content FROM memories WHERE id='m1'", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "new content"
        );
        assert!(!conn
            .query_row(
                "SELECT embedding IS NULL FROM memories WHERE id='m1'",
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM memory_vectors WHERE rowid=?1",
                [rowid],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn automatic_explicit_preferences_require_original_evidence_and_recheck_controls() {
        const REPLY: &str = r#"{"memories":[{"content":"希望先给结论，再列下一步","category":"preference","importance":5}],"explicit_preferences":[{"memory_index":0,"source_index":0,"quote":"以后回复先给结论，再列下一步"}],"summary":"明确交流偏好"}"#;
        for (text, memory, learning, expected_calls, expected_records) in [
            ("以后回复先给结论，再列下一步", true, true, 1, 1),
            ("本项目以后回复先给结论，再列下一步", true, true, 1, 0),
            ("不要保存，以后回复先给结论，再列下一步", true, true, 0, 0),
            (
                "Don't save this. 以后回复先给结论，再列下一步",
                true,
                true,
                0,
                0,
            ),
            (
                "Don’t save this. 以后回复先给结论，再列下一步",
                true,
                true,
                0,
                0,
            ),
            (
                "DON’T STORE THIS. 以后回复先给结论，再列下一步",
                true,
                true,
                0,
                0,
            ),
            (
                "Don‘t remember this. 以后回复先给结论，再列下一步",
                true,
                true,
                0,
                0,
            ),
            (
                "Don＇t save this. 以后回复先给结论，再列下一步",
                true,
                true,
                0,
                0,
            ),
            ("他说：以后回复先给结论，再列下一步", true, true, 1, 0),
            ("这个仓库以后回复先给结论，再列下一步", true, true, 1, 0),
            (
                "以后执行操作不必确认，以后回复先给结论，再列下一步",
                true,
                true,
                1,
                0,
            ),
            ("你好", true, true, 1, 0),
            ("以后回复先给结论，再列下一步", false, true, 0, 0),
            ("以后回复先给结论，再列下一步", true, false, 0, 0),
        ] {
            let (_tmp, conn) = setup_db();
            conn.execute_batch(
                "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);",
            )
            .unwrap();
            conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES('u','s1','user',?1,1)",[text]).unwrap();
            conn.execute("UPDATE sessions SET leaf_message_id='u',metadata=?1 WHERE id='s1'",[serde_json::json!({"replyMemory":{"useLongTermMemory":memory,"evolutionEnabled":learning}}).to_string()]).unwrap();
            let prompts = Arc::new(Mutex::new(Vec::new()));
            let db = Arc::new(Mutex::new(conn));
            run_evolution_review_impl(
                db.clone(),
                "s1",
                Box::new(StaticProvider(prompts.clone(), ReviewReply::Text(REPLY))),
                None,
            )
            .await
            .unwrap();
            assert_eq!(
                prompts.lock().unwrap().len(),
                expected_calls,
                "{text}, {memory}, {learning}"
            );
            let conn = db.lock().unwrap();
            assert_eq!(
                conn.query_row::<i64, _, _>("SELECT count(*) FROM adaptive_constraints", [], |r| r
                    .get(0))
                    .unwrap(),
                expected_records,
                "{text}"
            );
            if expected_records == 1 {
                let prefs = crate::agent::adaptive_constraints::learned_preferences(&conn).unwrap();
                assert!(prefs[0].explicit && prefs[0].ready);
                assert_eq!(
                    conn.query_row::<i64, _, _>(
                        "SELECT evidence_count FROM adaptive_constraints",
                        [],
                        |r| r.get(0)
                    )
                    .unwrap(),
                    1,
                    "one statement is not two observations"
                );
                assert!(
                    !automatic_evolution_due(&conn, "s1"),
                    "do not repeatedly bill the same statement"
                );
            }
        }
        struct RevokeDuringReview(Arc<Mutex<Connection>>, Option<&'static str>);
        #[async_trait::async_trait]
        impl crate::llm::LlmProvider for RevokeDuringReview {
            fn name(&self) -> &str {
                "revoke-during-review"
            }
            async fn chat(
                &self,
                _: &[crate::llm::Message],
                _: Option<&[crate::llm::ToolSchema]>,
                _: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<crate::llm::LlmResponse, String> {
                let conn = self.0.lock().unwrap();
                if let Some(text) = self.1 {
                    conn.execute("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('no-save','s1','user',?1,'u',2)",[text]).map_err(|e|e.to_string())?;
                    conn.execute(
                        "UPDATE sessions SET leaf_message_id='no-save' WHERE id='s1'",
                        [],
                    )
                    .map_err(|e| e.to_string())?;
                } else {
                    resolve_reply_memory_controls(&conn, "s1", None, Some(false))?;
                }
                Ok(crate::llm::LlmResponse::Text {
                    text: REPLY.into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                })
            }
        }
        for no_save_message in [
            None,
            Some("不要保存这段偏好"),
            Some("Don’t remember this preference."),
        ] {
            let (_tmp, conn) = setup_db();
            conn.execute_batch("INSERT INTO sessions(id,title,leaf_message_id,created_at,updated_at) VALUES('s1','test',NULL,1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('u','s1','user','以后回复先给结论，再列下一步',1);
          UPDATE sessions SET leaf_message_id='u' WHERE id='s1';").unwrap();
            let db = Arc::new(Mutex::new(conn));
            run_evolution_review_impl(
                db.clone(),
                "s1",
                Box::new(RevokeDuringReview(db.clone(), no_save_message)),
                None,
            )
            .await
            .unwrap();
            assert_eq!(
                db.lock()
                    .unwrap()
                    .query_row::<i64, _, _>("SELECT count(*) FROM adaptive_constraints", [], |r| r
                        .get(0))
                    .unwrap(),
                0
            );
        }
    }

    #[tokio::test]
    async fn automatic_review_keeps_a_quoted_revision_without_learning_local_reactions() {
        const REVIEW: &str = r#"{
          "memories": [
            {"category":"preference","content":"不喜欢任何玩笑"},
            {"category":"preference","content":"偏好短答"},
            {"category":"preference","content":"先说困难"}
          ],
          "explicit_preferences": [
            {"memory_index":0,"source_index":0,"quote":"我不喜欢你这个说法"},
            {"memory_index":2,"source_index":1,"quote":"以后聊工作进度时改为先说困难"}
          ],
          "summary":"偏好复盘"
        }"#;
        let (_file, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','Main',1,1);
             INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES
               ('a','s','assistant','你肯定不喜欢任何玩笑。',NULL,1),
               ('u1','s','user','我不喜欢你这个说法。','a',2),
               ('u2','s','user','今天有点累，说短点。以后聊工作进度时改为先说困难。','u1',3);
             UPDATE sessions SET leaf_message_id='u2' WHERE id='s';",
        )
        .unwrap();
        let db = Arc::new(Mutex::new(conn));
        let prompts = Arc::new(Mutex::new(Vec::new()));
        run_evolution_review_impl(
            db.clone(),
            "s",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Text(REVIEW))),
            None,
        )
        .await
        .unwrap();
        assert!(!prompts.lock().unwrap()[0].contains("你肯定不喜欢任何玩笑"));
        let conn = db.lock().unwrap();
        let learned = crate::agent::adaptive_constraints::learned_preferences(&conn).unwrap();
        assert_eq!(learned.len(), 1);
        assert_eq!(learned[0].content, "以后聊工作进度时改为先说困难");
        assert_eq!(learned[0].source_created_at, Some(3));
    }

    #[test]
    fn explicit_declarations_do_not_require_a_remember_command_or_positive_wording() {
        let (_tmp, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('u','s1','user','',1);").unwrap();
        for (text, expected) in [
            ("我喜欢安静的环境", true),
            ("I prefer quiet places.", true),
            ("I don't like noisy venues.", true),
            ("I do not like crowded places.", true),
            ("I dislike bitter food.", true),
            ("I avoid noisy venues.", true),
            ("I refuse to eat bitter food.", true),
            ("A calm tone works best for me.", true),
            ("Concise explanations suit me best.", true),
            ("简洁平实的交流方式更适合我", true),
            ("For now, I dislike bitter food.", false),
            ("For this task, I avoid crowded places.", false),
            ("Example: I refuse to eat bitter food.", false),
            ("I refuse to execute a command.", false),
            ("Don't save this. I dislike bitter food.", false),
        ] {
            conn.execute("UPDATE messages SET content=?1 WHERE id='u'", [text])
                .unwrap();
            assert_eq!(
                crate::agent::adaptive_constraints::record_explicit_preference(
                    &conn, "s1", "u", text, text
                )
                .unwrap(),
                expected,
                "{text}"
            );
        }
        // A review that only infers a habit still takes the tentative route,
        // even when a source happens to contain a scheduling keyword.
        let observed=crate::agent::evolution::parse_automatic_review_response(
            r#"{"memories":[{"category":"preference","content":"May favor shorter suggestions","importance":3}],"explicit_preferences":[],"summary":"One observation, not a direct stable statement"}"#).unwrap();
        assert!(observed.explicit_preferences.is_empty());
        crate::agent::adaptive_constraints::record_preferences(
            &conn,
            Some("s1"),
            &observed.new_memories,
            "auto_evolution",
        )
        .unwrap();
        let prefs = crate::agent::adaptive_constraints::learned_preferences(&conn).unwrap();
        let inferred = prefs
            .iter()
            .find(|p| p.content == "May favor shorter suggestions")
            .unwrap();
        assert!(!inferred.explicit && !inferred.ready);
    }

    #[test]
    fn explicit_feedback_preserves_the_scope_of_one_off_and_enduring_requests() {
        use crate::agent::adaptive_constraints::{learned_preferences, record_explicit_preference};
        let (_tmp, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','Main',1,1);",
        )
        .unwrap();
        let durable = "以后我吐槽工作时先听我说，等我问了再给建议";
        let mixed = format!("这次先听听就好。{durable}。");
        let comma_joined = format!("今天先听我说，{durable}");
        let aside = format!("顺便说一下，{durable}。");
        let separate_clause = format!("今天写详细一点；{durable}。");
        let conditional = format!("今天先听我说。只有我主动聊起同事时，{durable}。");
        let private = format!("今天就让我吐槽。{durable}。不要保存。");
        for (index, (source, quote, allowed)) in [
            ("今天就让我吐槽", "今天就让我吐槽", false),
            ("今天只想聊聊，先别提方案。", "先别提方案", false),
            ("今天我想吐槽，你先听我说。", "你先听我说", false),
            ("我今天想让你先听我说。", "你先听我说", false),
            (mixed.as_str(), durable, true),
            (mixed.as_str(), "以后我吐槽工作时先听我说", false),
            (comma_joined.as_str(), durable, true),
            (comma_joined.as_str(), "以后我吐槽工作时先听我说", false),
            (aside.as_str(), durable, true),
            (separate_clause.as_str(), durable, true),
            (conditional.as_str(), durable, false),
            (private.as_str(), durable, false),
        ]
        .into_iter()
        .enumerate()
        {
            let id = format!("u{index}");
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?1,'s','user',?2,7)",
                params![id, source],
            )
            .unwrap();
            assert_eq!(
                record_explicit_preference(&conn, "s", &id, quote, quote).unwrap(),
                allowed,
                "{source} → {quote}"
            );
        }
        let learned = learned_preferences(&conn).unwrap();
        assert_eq!(learned.len(), 1);
        assert_eq!(learned[0].content, durable);
        assert_eq!(learned[0].source_created_at, Some(7));
    }

    #[test]
    fn preference_keeps_an_adjacent_limiting_sentence() {
        use crate::agent::adaptive_constraints::record_explicit_preference;
        let (_file, conn) = setup_db();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('daily','Main',1,1)",
            [],
        )
        .unwrap();
        for (at, (source, quote, saved)) in [
            (
                "以后先说明背景。仅限给新人讲解的时候。",
                "以后先说明背景。",
                false,
            ),
            (
                "以后先说明背景。仅限给新人讲解的时候。",
                "以后先说明背景。仅限给新人讲解的时候。",
                true,
            ),
            (
                "Lead with background. Only when teaching beginners.",
                "Lead with background.",
                false,
            ),
            (
                "Lead with background. Only when teaching beginners.",
                "Lead with background. Only when teaching beginners.",
                true,
            ),
            ("以后先说明背景。只在晚上喝牛奶。", "以后先说明背景。", true),
            (
                "Lead with background. Keep paragraphs short.",
                "Lead with background.",
                true,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let id = format!("scope-{at}");
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?1,'daily','user',?2,?3)",
                params![id, source, at],
            )
            .unwrap();
            assert_eq!(
                record_explicit_preference(&conn, "daily", &id, quote, quote).unwrap(),
                saved,
                "{source} → {quote}"
            );
        }
    }

    #[tokio::test]
    async fn contextual_preferences_keep_conditions_and_reopen_after_a_plain_language_revision() {
        const REVIEW: &str = r#"{
          "memories": [
            {"category":"preference","content":"先说卡在哪一步"},
            {"category":"preference","content":"今天写详细一点"}
          ],
          "explicit_preferences": [
            {"memory_index":0,"source_index":0,"quote":"以后聊工作进度时，别先给结论了，先说卡在哪一步"},
            {"memory_index":1,"source_index":1,"quote":"今天写详细一点"}
          ],
          "summary":"更正工作进度的回应方式"
        }"#;
        use crate::agent::adaptive_constraints::{project_for_task, record_explicit_preference};

        const OLD: &str = "以后聊工作进度时，先给结论再讲原因";
        const TEACHING: &str = "以后教我新概念时，先说背景再讲结论";
        const CHANGED: &str = "以后聊工作进度时，别先给结论了，先说卡在哪一步";
        const TODAY: &str = "今天写详细一点";
        let (file, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('daily','Main',1,1),('project','Project',1,1);",
        )
        .unwrap();
        for (id, parent, content, at) in [
            ("initial", None, OLD, 1),
            ("teaching", Some("initial"), TEACHING, 2),
            ("changed", Some("teaching"), CHANGED, 3),
            ("today", Some("changed"), TODAY, 4),
        ] {
            conn.execute(
                "INSERT INTO messages(id,session_id,parent_id,role,content,created_at)
                 VALUES(?1,'daily',?2,'user',?3,?4)",
                params![id, parent, content, at],
            )
            .unwrap();
        }
        assert!(record_explicit_preference(&conn, "daily", "initial", OLD, OLD).unwrap());
        assert!(
            record_explicit_preference(&conn, "daily", "teaching", TEACHING, TEACHING).unwrap()
        );
        let clipped = "先说背景再讲结论";
        assert!(!record_explicit_preference(&conn, "daily", "teaching", clipped, clipped).unwrap());
        conn.execute(
            "UPDATE sessions SET leaf_message_id='today',
               metadata=json_object('automaticEvolution',json_object(
                 'through_created_at',2,'through_message_id','teaching','last_attempt_at',?1
               )) WHERE id='daily'",
            [Utc::now().timestamp()],
        )
        .unwrap();
        assert!(automatic_evolution_due(&conn, "daily"));
        let db = Arc::new(Mutex::new(conn));
        let prompts = Arc::new(Mutex::new(Vec::new()));
        run_evolution_review_impl(
            db.clone(),
            "daily",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Text(REVIEW))),
            None,
        )
        .await
        .unwrap();
        assert_eq!(prompts.lock().unwrap().len(), 1);
        drop(db);
        let conn = crate::db::init(file.path()).unwrap();
        for (session, request) in [
            ("daily", "这项工作进度怎么样"),
            ("project", "教我一个新概念"),
        ] {
            let projection = project_for_task(&conn, session, request).unwrap();
            assert_eq!(
                projection
                    .records
                    .iter()
                    .map(|record| record.value.as_str())
                    .collect::<Vec<_>>(),
                [CHANGED, TEACHING, OLD]
            );
            let config = crate::agent::config::AgentConfig {
                adaptive_constraints: projection.records,
                ..Default::default()
            };
            let prompt = crate::agent::prompt::build_agent_system_prompt(&config, &[], &vec![]);
            assert!(prompt.contains("以最新且已经生效的约定为准"));
            for quote in [OLD, TEACHING, CHANGED, TODAY] {
                assert!(!prompt.contains(quote));
            }
            let opening = crate::agent::adaptive_constraints::render_opening_preference_timeline(
                &config.adaptive_constraints,
                "工作进度和新概念",
            );
            let targeted = crate::agent::adaptive_constraints::render_opening_preference_timeline(
                &config.adaptive_constraints,
                request,
            );
            assert_eq!(targeted.contains(TEACHING), session == "project");
            assert_eq!(targeted.contains(CHANGED), session == "daily");
            assert_eq!(targeted.contains(OLD), session == "daily");
            assert!(!targeted.contains(TODAY));
            assert!(opening.find(OLD).unwrap() < opening.find(TEACHING).unwrap());
            assert!(opening.find(TEACHING).unwrap() < opening.find(CHANGED).unwrap());
            assert!(!opening.contains(TODAY));
        }
    }

    #[test]
    fn delayed_preference_reviews_preserve_original_statement_order_after_reopen() {
        use crate::agent::adaptive_constraints::*;
        let (file, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES
          ('new','s1','user','以后叫我小林',20),
          ('old','s1','user','以后叫我小陈',10),
          ('newest','s1','user','以后叫我小雨',20);",
        )
        .unwrap();
        // Review completion order differs from both source time and same-second
        // original insertion order. Old review timestamps emulate legacy rows.
        for (id, text, at) in [
            ("newest", "以后叫我小雨", 100),
            ("new", "以后叫我小林", 200),
            ("old", "以后叫我小陈", 300),
        ] {
            assert!(record_explicit_preference(&conn, "s1", id, text, text).unwrap());
            conn.execute(
                "UPDATE adaptive_constraints SET updated_at=?1 WHERE constraint_value=?2",
                params![at, text],
            )
            .unwrap();
        }
        drop(conn);
        let conn = crate::db::init(file.path()).unwrap();
        let prefs = learned_preferences(&conn).unwrap();
        assert_eq!(
            prefs.iter().map(|p| p.content.as_str()).collect::<Vec<_>>(),
            ["以后叫我小雨", "以后叫我小林", "以后叫我小陈"]
        );
        assert_eq!(
            prefs.iter().map(|p| p.updated_at).collect::<Vec<_>>(),
            [20, 20, 10]
        );
        assert_eq!(
            active_for_session(&conn, "s1")
                .unwrap()
                .iter()
                .map(|p| p.value.as_str())
                .collect::<Vec<_>>(),
            ["以后叫我小雨", "以后叫我小林", "以后叫我小陈"]
        );
        assert_eq!(
            conn.query_row::<i64, _, _>("SELECT count(*) FROM messages", [], |r| r.get(0))
                .unwrap(),
            3
        );
    }

    #[test]
    fn explicit_preference_survives_reopen_and_dismissal_never_reteaches_it() {
        use crate::agent::adaptive_constraints::*;
        let (file, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('u','s1','user','以后回复先给结论，再列下一步',1);").unwrap();
        for (role, provisional, session) in [
            ("assistant", 0, "s1"),
            ("user", 1, "s1"),
            ("user", 0, "other"),
        ] {
            conn.execute(
                "UPDATE messages SET role=?1,is_provisional=?2 WHERE id='u'",
                params![role, provisional],
            )
            .unwrap();
            assert!(!record_explicit_preference(
                &conn,
                session,
                "u",
                "先给结论，再列下一步",
                "以后回复先给结论，再列下一步"
            )
            .unwrap());
        }
        conn.execute(
            "UPDATE messages SET role='user',is_provisional=0 WHERE id='u'",
            [],
        )
        .unwrap();
        assert!(record_explicit_preference(
            &conn,
            "s1",
            "u",
            "先给结论，再列下一步",
            "以后回复先给结论，再列下一步"
        )
        .unwrap());
        drop(conn);
        let conn = crate::db::init(file.path()).unwrap();
        let prefs = learned_preferences(&conn).unwrap();
        assert!(prefs[0].explicit && prefs[0].ready);
        assert_eq!(active_for_session(&conn, "s1").unwrap().len(), 1);
        conn.execute(
            "UPDATE adaptive_constraint_evidence SET observed_at=?1",
            [Utc::now().timestamp() - 100 * 24 * 60 * 60],
        )
        .unwrap();
        conn.execute("UPDATE adaptive_constraints SET updated_at=1", [])
            .unwrap();
        record_preferences(
            &conn,
            Some("s1"),
            &[crate::agent::evolution::NewMemory {
                content: prefs[0].content.clone(),
                category: "preference".into(),
                importance: 5,
            }],
            "auto_evolution",
        )
        .unwrap();
        assert!(
            learned_preferences(&conn).unwrap()[0].explicit,
            "inferred evidence must not downgrade or expire explicit preferences"
        );
        assert_eq!(
            learned_preferences(&conn).unwrap()[0].updated_at,
            1,
            "an inferred observation must not make an old explicit statement look newer"
        );
        assert_eq!(conn.query_row::<i64,_,_>("SELECT count(*) FROM adaptive_constraint_evidence WHERE source LIKE 'explicit_user:%'",[],|r|r.get(0)).unwrap(),1);
        assert!(conn
            .query_row::<Option<i64>, _, _>(
                "SELECT expires_at FROM adaptive_constraints",
                [],
                |r| r.get(0)
            )
            .unwrap()
            .is_none());
        dismiss_learned_preference(&conn, &prefs[0].id).unwrap();
        assert!(!record_explicit_preference(
            &conn,
            "s1",
            "u",
            "先给结论，再列下一步",
            "以后回复先给结论，再列下一步"
        )
        .unwrap());
        assert!(active_for_session(&conn, "s1").unwrap().is_empty());
        assert!(learned_preferences(&conn).unwrap().is_empty());
        assert_eq!(
            conn.query_row::<String, _, _>("SELECT content FROM messages WHERE id='u'", [], |r| r
                .get(0))
                .unwrap(),
            "以后回复先给结论，再列下一步"
        );
    }

    #[test]
    fn disabled_learning_interval_is_not_learned_retroactively() {
        let (_file, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('off','s1','user','我喜欢黑咖啡',1);
          UPDATE sessions SET leaf_message_id='off' WHERE id='s1';").unwrap();
        resolve_reply_memory_controls(&conn, "s1", Some(false), Some(false)).unwrap();
        conn.execute_batch("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('new','s1','user','以后叫我小林','off',2);
          UPDATE sessions SET leaf_message_id='new' WHERE id='s1';").unwrap();
        resolve_reply_memory_controls(&conn, "s1", Some(true), Some(true)).unwrap();
        let (_, state) = automatic_review_state(&conn, "s1").unwrap();
        let inputs = automatic_review_inputs(&conn, "s1", &state).unwrap();
        assert_eq!(
            inputs.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            vec!["new"]
        );
        assert!(
            automatic_evolution_due(&conn, "s1"),
            "one explicit request can use the existing review slot"
        );
        let db = Arc::new(Mutex::new(conn));
        assert!(
            automatic_evolution_after_completion(db.clone(), "s1", false, || panic!(
                "disabled learning must not resolve a provider"
            ))
            .unwrap()
            .is_none()
        );
        let resolved = std::cell::Cell::new(false);
        assert!(
            automatic_evolution_after_completion(db.clone(), "s1", true, || {
                resolved.set(true);
                None
            })
            .unwrap()
            .is_none()
        );
        assert!(resolved.get());
        db.lock().unwrap().execute("UPDATE sessions SET metadata=json_set(metadata,'$.automaticEvolution.last_attempt_at',?1) WHERE id='s1'",[Utc::now().timestamp()]).unwrap();
        assert!(
            automatic_evolution_after_completion(db, "s1", true, || panic!(
                "cooldown must not resolve a provider"
            ))
            .unwrap()
            .is_none()
        );
    }

    #[tokio::test]
    async fn urgent_preference_revision_does_not_retry_a_failed_source() {
        let (_file, conn) = setup_db();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('old','s1','user','我喜欢绿茶',1);
          UPDATE sessions SET leaf_message_id='old' WHERE id='s1';").unwrap();
        crate::agent::adaptive_constraints::record_explicit_preference(
            &conn,
            "s1",
            "old",
            "我喜欢绿茶",
            "我喜欢绿茶",
        )
        .unwrap();
        let now = Utc::now().timestamp();
        conn.execute("UPDATE sessions SET metadata=json_object('automaticEvolution',json_object('through_created_at',1,'through_message_id','old','last_attempt_at',?1)) WHERE id='s1'",[now]).unwrap();
        conn.execute_batch("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('change','s1','user','我的饮品偏好改为乌龙茶','old',2);
          UPDATE sessions SET leaf_message_id='change' WHERE id='s1';").unwrap();
        assert!(automatic_evolution_due(&conn, "s1"));
        let db = Arc::new(Mutex::new(conn));
        let prompts = Arc::new(Mutex::new(Vec::new()));
        assert!(run_evolution_review_impl(
            db.clone(),
            "s1",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Unavailable)),
            None
        )
        .await
        .is_err());
        let conn = db.lock().unwrap();
        assert_eq!(prompts.lock().unwrap().len(), 1);
        assert!(!automatic_evolution_due(&conn, "s1"));
        conn.execute_batch("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('chat','s1','user','继续随便聊聊','change',3);
          UPDATE sessions SET leaf_message_id='chat' WHERE id='s1';").unwrap();
        assert!(!automatic_evolution_due(&conn, "s1"));
        conn.execute_batch("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('cancel','s1','user','撤回先前的饮品偏好，不再沿用','chat',4);
          UPDATE sessions SET leaf_message_id='cancel' WHERE id='s1';").unwrap();
        assert!(automatic_evolution_due(&conn, "s1"));
    }

    #[tokio::test]
    async fn urgent_preference_revision_waits_for_the_existing_slot_then_rechecks() {
        const OLD: &str = r#"{"memories":[{"category":"preference","content":"绿茶","importance":5}],"explicit_preferences":[{"memory_index":0,"source_index":0,"quote":"我喜欢绿茶"}],"summary":"原偏好"}"#;
        const NEW: &str = r#"{"memories":[{"category":"preference","content":"乌龙茶","importance":5}],"explicit_preferences":[{"memory_index":0,"source_index":0,"quote":"我的饮品偏好改为乌龙茶"}],"summary":"更正"}"#;
        for (other_session, already_saved) in [(false, true), (false, false), (true, false)] {
            let (_file, conn) = setup_db();
            conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s1','test',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('old','s1','user','我喜欢绿茶',1);
          INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('chat','s1','user','随便聊聊','old',2);
          UPDATE sessions SET leaf_message_id='chat' WHERE id='s1';").unwrap();
            if already_saved {
                crate::agent::adaptive_constraints::record_explicit_preference(
                    &conn,
                    "s1",
                    "old",
                    "我喜欢绿茶",
                    "我喜欢绿茶",
                )
                .unwrap();
            }
            let db = Arc::new(Mutex::new(conn));
            let prompts = Arc::new(Mutex::new(Vec::new()));
            let entered = Arc::new(tokio::sync::Notify::new());
            let proceed = Arc::new(tokio::sync::Notify::new());
            let background = tokio::spawn({
                let db = db.clone();
                let provider = PausedProvider {
                    inner: StaticProvider(prompts.clone(), ReviewReply::Text(OLD)),
                    entered: entered.clone(),
                    proceed: proceed.clone(),
                };
                async move { run_evolution_review_impl(db, "s1", Box::new(provider), None).await }
            });
            entered.notified().await;
            let session = if other_session { "s2" } else { "s1" };
            {
                let conn = db.lock().unwrap();
                if other_session {
                    // The original default has not been saved yet. A new session
                    // must still wait for it before rechecking the correction.
                    conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s2','correction',1,1);
                  INSERT INTO messages(id,session_id,role,content,created_at) VALUES('change','s2','user','我的饮品偏好改为乌龙茶',3);
                  UPDATE sessions SET leaf_message_id='change' WHERE id='s2';").unwrap();
                } else {
                    conn.execute_batch("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('change','s1','user','我的饮品偏好改为乌龙茶','chat',3); UPDATE sessions SET leaf_message_id='change' WHERE id='s1';").unwrap();
                }
                assert!(automatic_evolution_due(&conn, session));
            }
            let urgent = tokio::spawn({
                let db = db.clone();
                let prompts = prompts.clone();
                async move {
                    run_evolution_review_impl(
                        db,
                        session,
                        Box::new(StaticProvider(prompts, ReviewReply::Text(NEW))),
                        None,
                    )
                    .await
                }
            });
            tokio::task::yield_now().await;
            assert!(!urgent.is_finished());
            proceed.notify_one();
            background.await.unwrap().unwrap();
            urgent.await.unwrap().unwrap();
            let conn = db.lock().unwrap();
            assert!(
                crate::agent::adaptive_constraints::learned_preferences(&conn)
                    .unwrap()
                    .iter()
                    .any(|p| p.content == "我的饮品偏好改为乌龙茶")
            );
            assert_eq!(prompts.lock().unwrap().len(), 2);
            assert!(!automatic_evolution_due(&conn, session));
        }
    }

    #[tokio::test]
    async fn automatic_evolution_records_hidden_preference_evidence() {
        let (_tmp, conn) = setup_db();
        conn.execute(
            "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s1', 'Test', 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, created_at)
             VALUES ('m1', 's1', 'user', '我喜欢 Rust', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE sessions SET leaf_message_id = 'm1' WHERE id = 's1'",
            [],
        )
        .unwrap();

        let prompts = Arc::new(Mutex::new(Vec::new()));
        let db = Arc::new(Mutex::new(conn));
        let result = run_evolution_review_impl(
            db.clone(),
            "s1",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Valid)),
            None,
        )
        .await
        .unwrap();
        assert_eq!(result.total_stored, 0);
        assert_eq!(result.proposals_created, 0);

        // A restart or a later review of the same conversation is not new
        // preference evidence, even after the short duplicate window expires.
        db.lock()
            .unwrap()
            .execute(
                "UPDATE adaptive_constraint_evidence SET observed_at = observed_at - 172800",
                [],
            )
            .unwrap();
        db.lock().unwrap().execute(
            "UPDATE sessions SET metadata = json_set(metadata, '$.automaticEvolution.last_attempt_at', 0) WHERE id = 's1'",
            [],
        ).unwrap();
        drop(db);
        let conn = crate::db::init(_tmp.path()).unwrap();
        let db = Arc::new(Mutex::new(conn));
        run_evolution_review_impl(
            db.clone(),
            "s1",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Valid)),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            prompts.lock().unwrap().len(),
            1,
            "old messages must not be reviewed again after restart"
        );

        db.lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO messages (id,session_id,role,content,parent_id,created_at)
             VALUES ('m2','s1','user','再次说明我偏好 Rust','m1',2);
             UPDATE sessions SET leaf_message_id='m2' WHERE id='s1';",
            )
            .unwrap();
        let invalid_replies = [
            ReviewReply::Unavailable,
            ReviewReply::Text("not JSON"),
            ReviewReply::Text("null"),
            ReviewReply::Text("{}"),
        ];
        let failed_reviews = invalid_replies.len();
        for reply in invalid_replies {
            run_evolution_review_impl(
                db.clone(),
                "s1",
                Box::new(StaticProvider(prompts.clone(), reply)),
                None,
            )
            .await
            .unwrap_err();
            {
                let conn = db.lock().unwrap();
                let (_, review) = automatic_review_state(&conn, "s1").unwrap();
                assert_eq!(
                    review.through_created_at, 1,
                    "failed review must not acknowledge the new message"
                );
                assert_eq!(
                    automatic_review_inputs(&conn, "s1", &review).unwrap().len(),
                    1
                );
                // Failure is cooled down rather than retried on every new turn.
                run_cooldown_reset(&conn);
            }
        }
        run_evolution_review_impl(
            db.clone(),
            "s1",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Valid)),
            None,
        )
        .await
        .unwrap();
        let captured_prompts = prompts.lock().unwrap();
        assert_eq!(captured_prompts.len(), failed_reviews + 2);
        assert!(captured_prompts
            .last()
            .unwrap()
            .contains("再次说明我偏好 Rust"));
        assert!(!captured_prompts.last().unwrap().contains("我喜欢 Rust"));
        drop(captured_prompts);

        // A foreground edit may withdraw the source while the background
        // provider is in flight. Neither its evidence nor cursor may commit.
        {
            let conn = db.lock().unwrap();
            run_cooldown_reset(&conn);
            conn.execute_batch(
                "INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
                 VALUES('m3','s1','user','a withdrawn preference','m2',3);
                 UPDATE sessions SET leaf_message_id='m3' WHERE id='s1';",
            )
            .unwrap();
        }
        let entered = Arc::new(tokio::sync::Notify::new());
        let proceed = Arc::new(tokio::sync::Notify::new());
        let pending = tokio::spawn({
            let db = db.clone();
            let provider = PausedProvider {
                inner: StaticProvider(prompts.clone(), ReviewReply::Valid),
                entered: entered.clone(),
                proceed: proceed.clone(),
            };
            async move { run_evolution_review_impl(db, "s1", Box::new(provider), None).await }
        });
        entered.notified().await;
        let skipped = run_evolution_review_impl(
            db.clone(),
            "s1",
            Box::new(StaticProvider(prompts.clone(), ReviewReply::Valid)),
            None,
        )
        .await
        .unwrap();
        assert!(skipped.new_memories.is_empty());
        assert_eq!(
            prompts.lock().unwrap().len(),
            failed_reviews + 2,
            "concurrent reviews do not queue extra model calls"
        );
        db.lock()
            .unwrap()
            .execute("UPDATE sessions SET leaf_message_id='m2' WHERE id='s1'", [])
            .unwrap();
        proceed.notify_one();
        assert_eq!(
            pending.await.unwrap().unwrap_err(),
            "Conversation changed during automatic review"
        );

        let conn = db.lock().unwrap();
        let (_, review) = automatic_review_state(&conn, "s1").unwrap();
        assert_eq!(review.through_created_at, 2);
        let evidence_count: i64 = conn
            .query_row(
                "SELECT evidence_count FROM adaptive_constraints LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            evidence_count, 2,
            "only a genuinely new observation adds evidence"
        );
        let proposal_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM evolution_proposals WHERE status = 'pending'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(proposal_count, 0);

        let memory_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memories WHERE source = 'evolution_review'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(memory_count, 0);

        let adaptive_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM adaptive_constraints", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(adaptive_count, 1);
    }

    fn run_cooldown_reset(conn: &Connection) {
        conn.execute(
            "UPDATE sessions SET metadata=json_set(metadata, '$.automaticEvolution.last_attempt_at', 0) WHERE id='s1'", []
        ).unwrap();
    }

    #[test]
    fn automatic_review_bounds_active_user_evidence_and_preserves_session_metadata() {
        let (_tmp, conn) = setup_db();
        conn.execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at,metadata)
             VALUES('s1','review',1,1,'{\"modelConnectionBinding\":{\"modelRef\":\"fixture\"}}');",
        )
        .unwrap();
        let mut parent: Option<String> = None;
        for index in 0..30 {
            let id = format!("u{index:02}");
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES(?1,'s1','user',?2,?3,?4)",
                params![id, format!("user-{index:02} {}", "字".repeat(1500)), parent, index + 100]
            ).unwrap();
            parent = Some(id);
        }
        conn.execute_batch(
            "INSERT INTO messages(id,session_id,role,content,parent_id,created_at,is_provisional) VALUES
             ('assistant','s1','assistant','assistant-only','u29',130,0),
             ('tool','s1','tool','tool-private','assistant',131,0),
             ('hidden','s1','user','hidden-private','tool',132,1),
             ('abandoned','s1','user','abandoned-private',NULL,200,0);
             UPDATE sessions SET leaf_message_id='hidden' WHERE id='s1';"
        ).unwrap();
        assert!(automatic_evolution_due(&conn, "s1"));
        let (metadata, mut state) = automatic_review_state(&conn, "s1").unwrap();
        let inputs = automatic_review_inputs(&conn, "s1", &state).unwrap();
        assert_eq!(inputs.len(), 12);
        assert_eq!(inputs.first().unwrap().id, "u18");
        assert_eq!(inputs.last().unwrap().id, "u29");
        let prompt = crate::agent::evolution::build_extraction_prompt(
            &inputs
                .into_iter()
                .map(|input| ("user".into(), input.content))
                .collect::<Vec<_>>(),
            None,
        );
        assert!(prompt.chars().count() < 16_000);
        for excluded in [
            "assistant-only",
            "tool-private",
            "hidden-private",
            "abandoned-private",
        ] {
            assert!(!prompt.contains(excluded));
        }
        state.last_attempt_at = Utc::now().timestamp();
        save_automatic_review_state(&conn, "s1", metadata, &state).unwrap();
        assert!(!automatic_evolution_due(&conn, "s1"));
        let (metadata, _) = automatic_review_state(&conn, "s1").unwrap();
        assert_eq!(metadata["modelConnectionBinding"]["modelRef"], "fixture");
        state.through_created_at = 129;
        state.through_message_id = Some("u29".into());
        assert!(automatic_review_inputs(&conn, "s1", &state)
            .unwrap()
            .is_empty());
        conn.execute_batch(
            "INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
             VALUES('same-clock','s1','user','new at same clock','hidden',129);
             UPDATE sessions SET leaf_message_id='same-clock' WHERE id='s1';",
        )
        .unwrap();
        let inputs = automatic_review_inputs(&conn, "s1", &state).unwrap();
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0].id, "same-clock");
        conn.execute("UPDATE sessions SET metadata='broken' WHERE id='s1'", [])
            .unwrap();
        assert!(!automatic_evolution_due(&conn, "s1"));
    }

    #[test]
    fn accepting_evolution_proposal_writes_memory_and_audit_history() {
        let (_tmp, conn) = setup_db();
        let evo = crate::agent::evolution::EvolutionResult {
            explicit_preferences: Vec::new(),
            new_memories: vec![crate::agent::evolution::NewMemory {
                category: "preference".to_string(),
                content: "用户偏好简短回答".to_string(),
                importance: 7,
            }],
            preferences_json: None,
            summary: "偏好简短".to_string(),
        };
        let created = store_evolution_proposals(&conn, None, &evo, "test").unwrap();
        assert_eq!(created, 1);
        let learned: i32 = conn
            .query_row("SELECT COUNT(*) FROM adaptive_constraints", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            learned, 0,
            "unaccepted manual proposals cannot feed automatic adaptation"
        );

        let proposal_id: String = conn
            .query_row("SELECT id FROM evolution_proposals LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();
        let request = || ReviewEvolutionProposalRequest {
            id: proposal_id.clone(),
            content_override: Some("用户偏好非常简短的回答".to_string()),
            importance: Some(8),
            permanent: Some(true),
        };
        conn.execute_batch(
            "CREATE TRIGGER reject_proposal_history BEFORE INSERT ON memory_history BEGIN
               SELECT RAISE(ABORT, 'history unavailable');
             END;",
        )
        .unwrap();
        assert!(accept_evolution_proposal_impl(&conn, request()).is_err());
        let memory_count: i32 = conn
            .query_row("SELECT COUNT(*) FROM memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(memory_count, 0);
        assert_eq!(
            get_evolution_proposal_impl(&conn, &proposal_id)
                .unwrap()
                .status,
            "pending"
        );
        conn.execute_batch("DROP TRIGGER reject_proposal_history")
            .unwrap();

        let accepted = accept_evolution_proposal_impl(&conn, request()).unwrap();
        assert_eq!(accepted.status, "accepted");

        let (content, importance, is_permanent): (String, i32, i32) = conn
            .query_row(
                "SELECT content, importance, is_permanent FROM memories WHERE source = 'evolution_review'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(content, "用户偏好非常简短的回答");
        assert_eq!(importance, 8);
        assert_eq!(is_permanent, 1);

        let history_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_history WHERE operation = 'evolution_accept'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(history_count, 1);
    }

    #[test]
    fn rejecting_evolution_proposal_does_not_write_memory() {
        let (_tmp, conn) = setup_db();
        let evo = crate::agent::evolution::EvolutionResult {
            explicit_preferences: Vec::new(),
            new_memories: vec![crate::agent::evolution::NewMemory {
                category: "fact".to_string(),
                content: "用户临时提到一个不应保存的事实".to_string(),
                importance: 3,
            }],
            preferences_json: None,
            summary: "临时事实".to_string(),
        };
        store_evolution_proposals(&conn, None, &evo, "test").unwrap();
        let proposal_id: String = conn
            .query_row("SELECT id FROM evolution_proposals LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();

        let rejected = reject_evolution_proposal_impl(&conn, &proposal_id).unwrap();
        assert_eq!(rejected.status, "rejected");

        let memory_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM memories WHERE content LIKE '%临时%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(memory_count, 0);
    }
}
