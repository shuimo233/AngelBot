//! Skill management commands
//!
//! Issue #45: Skill system standardization
//!
//! Provides commands for managing and invoking skills.

use crate::skill::{SkillManifest, SkillRegistry};
use crate::AppState;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashSet;
use std::io::Read;
use std::sync::{Arc, Mutex};
use tauri::State;

/// Global skill registry
pub struct SkillState {
    pub registry: Arc<Mutex<SkillRegistry>>,
}

impl SkillState {
    pub fn new() -> Self {
        let mut registry = SkillRegistry::new();
        // A registry is only an in-memory index. Rebuild it from AngelBot's
        // managed local store so installed skills survive application restart.
        if let Err(error) = registry.load_managed_skills() {
            eprintln!("[Skills] Failed to restore managed skills: {error}");
        }

        // Load built-in skills from embedded directory
        // In production, these would be loaded from the app bundle
        Self {
            registry: Arc::new(Mutex::new(registry)),
        }
    }
}

impl Default for SkillState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize)]
pub struct LibrarySkill {
    #[serde(flatten)]
    manifest: SkillManifest,
    enabled: bool,
    source: Option<String>,
}

const DISABLED_PREFIX: &str = "skill.disabled:";

pub(crate) fn disabled_skills(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut stmt = conn
        .prepare("SELECT key FROM settings WHERE key GLOB 'skill.disabled:*' AND value = 'true'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.map(|key| key.map(|key| key[DISABLED_PREFIX.len()..].to_string()))
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())
}

pub(crate) fn list_skills(state: &AppState) -> Result<Vec<LibrarySkill>, String> {
    let disabled = disabled_skills(&*state.db.lock().map_err(|e| e.to_string())?)?;
    let registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    let mut entries: Vec<_> = registry
        .all()
        .into_iter()
        .map(|skill| LibrarySkill {
            manifest: skill.clone(),
            enabled: !disabled.contains(&skill.id),
            source: registry
                .source(&skill.id)
                .map(|path| path.display().to_string()),
        })
        .collect();
    entries.sort_by(|a, b| {
        a.manifest
            .name
            .cmp(&b.manifest.name)
            .then(a.manifest.id.cmp(&b.manifest.id))
    });
    Ok(entries)
}

#[tauri::command]
pub fn get_skills(state: State<'_, AppState>) -> Result<Vec<LibrarySkill>, String> {
    list_skills(&state)
}

pub(crate) fn save_skill_enabled(state: &AppState, id: &str, enabled: bool) -> Result<(), String> {
    if state
        .skills
        .registry
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .is_none()
    {
        return Err("找不到该技能".to_string());
    }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let key = format!("{DISABLED_PREFIX}{id}");
    if enabled {
        conn.execute("DELETE FROM settings WHERE key = ?1", params![key])
            .map_err(|e| e.to_string())?;
    } else {
        crate::settings_cache::write_setting(&conn, &key, "true", chrono::Utc::now().timestamp())?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_skill_enabled(
    state: State<'_, AppState>,
    skill_id: String,
    enabled: bool,
) -> Result<(), String> {
    save_skill_enabled(&state, &skill_id, enabled)
}

#[derive(Serialize)]
pub struct SkillText {
    text: String,
    truncated: bool,
}

pub(crate) fn read_skill_source(state: &AppState, id: &str) -> Result<SkillText, String> {
    let path = state
        .skills
        .registry
        .lock()
        .map_err(|e| e.to_string())?
        .source(id)
        .ok_or_else(|| "此技能没有来源文件".to_string())?
        .to_path_buf();
    const MAX_BYTES: usize = 32 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("读取技能原文失败：{e}"))?;
    let truncated = bytes.len() > MAX_BYTES;
    bytes.truncate(MAX_BYTES);
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(e) if truncated && e.error_len().is_none() => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).map_err(|e| e.to_string())?
        }
        Err(e) => return Err(e.to_string()),
    };
    Ok(SkillText {
        text: text.into(),
        truncated,
    })
}

#[tauri::command]
pub fn get_skill_source(state: State<'_, AppState>, skill_id: String) -> Result<SkillText, String> {
    read_skill_source(&state, &skill_id)
}

/// Get a skill by ID
#[tauri::command]
pub fn get_skill(
    state: State<'_, AppState>,
    skill_id: String,
) -> Result<Option<SkillManifest>, String> {
    let registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    Ok(registry.get(&skill_id).cloned())
}

/// Load skills from a directory
#[tauri::command]
pub fn load_skills(state: State<'_, AppState>, directory: String) -> Result<usize, String> {
    let mut registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    let path = std::path::Path::new(&directory);
    registry.import_directory(path).map_err(|e| e.to_string())
}

/// Import templates from a public GitHub repository into the local skill store.
/// Network access and filesystem writes are intentionally exposed as a separate
/// command so UI and agent callers can require confirmation before invoking it.
#[tauri::command]
pub fn import_github_skills(
    state: State<'_, AppState>,
    repository_url: String,
) -> Result<usize, String> {
    let mut registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    registry.import_github_repository(&repository_url)
}

/// Register a skill from manifest
#[tauri::command]
pub fn register_skill(state: State<'_, AppState>, manifest: SkillManifest) -> Result<(), String> {
    let mut registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    registry.register(manifest);
    Ok(())
}

/// Check if a skill has an action
#[tauri::command]
pub fn skill_has_action(
    state: State<'_, AppState>,
    skill_id: String,
    action_name: String,
) -> Result<bool, String> {
    if disabled_skills(&*state.db.lock().map_err(|e| e.to_string())?)?.contains(&skill_id) {
        return Ok(false);
    }
    let registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    Ok(registry.has_action(&skill_id, &action_name))
}

/// Get skill IDs
#[tauri::command]
pub fn get_skill_ids(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let registry = state.skills.registry.lock().map_err(|e| e.to_string())?;
    Ok(registry.ids())
}
