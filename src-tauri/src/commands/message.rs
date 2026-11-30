//! Message commands — handles chat message send/receive with personality injection
//!
//! The `send_message` command now:
//! 1. Persists the user message
//! 2. Checks token count and auto-compresses if over threshold
//! 3. Fetches user profile and relevant memories from DB
//! 4. Builds a personalized AgentConfig from frontend data + DB data
//! 5. Runs the agent with personality-aware system prompt
//! 6. Persists the AI reply and updates memory frequencies

use crate::agent::compaction::{
    checkpoint_text, foreground_checkpoint_prompt, has_rolling_checkpoint_commitments,
    CheckpointPolicy,
};
use crate::agent::config::{
    AgentConfig, MemoryContext, PersonalityTraits, UserPreferences, UserProfile,
};
use crate::agent::event::{
    AgentEvent, AgentEventEmitter, AgentRunJournal, DurableEventEmitter, TauriEventEmitter,
};
use crate::agent::foreground_lifecycle_control::ForegroundLifecycleControl;
use crate::agent::task_facts::{
    persist_task_facts, PendingConfirmationFact, PlanStepFact, PlanStepStatus, TaskFacts,
    TaskTerminalReason,
};
use crate::agent::AgentRunner;
use crate::agent::{
    derive_run_state, RunStateInput, ToolCall, ToolCancellation, ToolExecutionContext,
};
use crate::commands::foreground_context_assembler::ForegroundContextBudget;
#[cfg(test)]
use crate::commands::foreground_history::hydrate_llm_history;
use crate::commands::foreground_history::{
    hydrate_agent_steps, hydrate_task_facts_from_db, hydrate_task_runs, hydrate_task_runs_from_db,
    parse_inline_tool_calls, persist_task_run, persist_tool_results,
    refresh_persisted_task_run_from_steps, refresh_private_transcript_tool_result,
    summarize_legacy_task_run, summarize_task_run, table_exists,
};
pub use crate::commands::foreground_message_contracts::{
    AgentTaskRun, EditAndResendMessageRequest, ForegroundInteractionPayload,
    InteractiveContinuation, Message, PersonalityPayload, PreferencesPayload, SendMessageRequest,
    ToolCallInfo, ToolResultInfo, TraitsPayload, WebSearchSetupPayload,
};
use crate::commands::foreground_model_factory::{
    bind_model_identity_in_conn, ForegroundModelFactory, ForegroundModelRequest,
};
use crate::commands::foreground_run_store::{
    terminalize_pending_confirmation_in_tx, BeginForegroundTurn, ForegroundRunAdmission,
    ForegroundRunAdmissionGuard, ForegroundRunBeginResult, ForegroundRunStore, ForegroundUserTurn,
};
use crate::commands::foreground_text_attachments;
use crate::commands::foreground_tool_surface::normalize_agent_execution_permission;
pub(crate) use crate::commands::foreground_tool_surface::{
    agent_execution_permission, agent_execution_permission_from_conn,
    AGENT_EXECUTION_PERMISSION_KEY, ESTIMATED_TOOL_COUNT,
};
use crate::llm::{Message as LlmMessage, ToolCall as LlmToolCall, DEEPSEEK_DEFAULT_MODEL};
use crate::AppState;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

#[cfg(all(test, windows, not(feature = "desktop-e2e")))]
#[path = "message_live_tests.rs"]
mod live_tests;

#[path = "foreground_results_reply.rs"]
mod results_reply;

/// Estimate token count for mixed Chinese/English text.
/// Claude: English ~3.3 chars/token, CJK ~1.3 chars/token
/// GPT-4: English ~4 chars/token, CJK ~1.5 chars/token
/// Use a middle-ground: English / 3.5 + CJK / 1.5
fn estimate_tokens(text: &str) -> usize {
    let ascii_count = text.chars().filter(|c| c.is_ascii()).count();
    let non_ascii_count = text.chars().count() - ascii_count;
    (ascii_count as f64 / 3.5) as usize + (non_ascii_count as f64 / 1.5) as usize
}

/// Estimate the token count of the system prompt (built from AgentConfig + tools).
/// Used to deduct from the context window budget.
fn estimate_system_prompt_tokens(config: &crate::agent::AgentConfig, tool_count: usize) -> usize {
    use crate::agent::prompt::{IdentityLayer, PersonaSupplementLayer, PromptLayer};

    // Base sections always present
    let mut total = 150; // work_dir + common identity and safety text
    total += 200; // personality traits (verbose Chinese guidelines)
    total += estimate_tokens(&IdentityLayer(config).render());
    total += estimate_tokens(&PersonaSupplementLayer(config).render());
    if config.profile.is_some() {
        total += 150;
    }
    if !config.core_memories.is_empty() {
        total += config.core_memories.len() * 60;
    }
    if config.knowledge_graph_context.is_some() {
        total += 100;
    }
    if !config.preferences.interests.is_empty() || !config.preferences.avoid_topics.is_empty() {
        total += 100;
    }
    if !config.relevant_memories.is_empty() {
        total += config.relevant_memories.len() * 40;
    }
    // Tool section: ~30 tokens per tool
    total += tool_count * 30;
    // Plan-Execute-Reflect section
    total += 300;
    if config.context_summary.is_some() {
        total += 200;
    }
    total
}

/// Read a setting value — checks the in-memory cache first, falls back to DB.
fn get_setting(state: &AppState, key: &str, default: &str) -> String {
    // Try cache first (fast path, no DB lock needed)
    if let Ok(cache) = state.cached_settings.read() {
        if let Some(v) = cache.get(key) {
            return v.clone();
        }
    }
    // Fall back to DB
    if let Ok(conn) = state.db.lock() {
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_else(|_| default.to_string())
    } else {
        default.to_string()
    }
}

/// Parse the assistant message's inline `tool_calls` JSON column into a vector
/// of `ToolCallInfo` records. Returns `None` when the column is absent,
/// malformed, or carries no entries — matching the semantics of the column
/// being NULL.

/// Recreate the provider protocol for persisted tool-use turns. The visible
/// assistant reply stays in the transcript, while its durable tool calls and
/// tool results are appended as a valid assistant-tool / tool-result exchange
/// before the next user prompt.
///
/// After migration 034 the messages table itself stores the protocol inline:
/// - `assistant` rows may carry a `tool_calls` JSON array
/// - `tool` rows carry the `tool_call_id`, `tool_name`, and output content
///
/// We no longer join against `agent_steps` for protocol reconstruction — that
/// join was fragile (it relied on `agent_steps.created_at = messages.created_at`
/// which fails whenever the assistant message is regenerated, e.g. after
/// `handleRegenerateMessage`).
#[derive(Debug, Clone, Deserialize)]
pub struct ResolveAgentConfirmationRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "callId")]
    pub call_id: String,
    pub decision: String,
    /// Opaque backend-issued binding for a desktop target or image scope.
    /// Required for every external-app write, control invocation or image approval.
    #[serde(default, rename = "previewId")]
    pub preview_id: Option<String>,
}

/// User-initiated follow-up for a previously bounded agent slice.
#[derive(Debug, Deserialize)]
pub struct ContinueAgentTaskRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinueAgentTaskInput {
    #[serde(flatten)]
    pub continuation: InteractiveContinuation<ContinueAgentTaskRequest>,
    #[serde(default)]
    pub results_only: bool,
}

/// Explicitly dismiss a resumable slice. This only changes durable task state;
/// it never replays or rolls back a tool action.
#[derive(Debug, Deserialize)]
pub struct CancelAgentTaskRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
}

/// The exact durable state a confirmation resolver is allowed to settle.
///
/// A call id alone is deliberately insufficient: provider ids can be reused,
/// and a stale browser IPC must not settle a different attempt or revive a
/// task that has already been stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingConfirmation {
    step_id: String,
    message_created_at: i64,
    tool_name: String,
    tool_input: String,
    mcp_schema_version: Option<String>,
}

const DESKTOP_ACTION_PREVIEW_TTL: Duration = Duration::from_secs(60);
const CONFIRMED_ACTION_INTERRUPTED: &str = r#"{"code":"RESULT_UNKNOWN","message":"The operation may have been interrupted before its receipt was saved. Inspect the target before starting a new attempt; do not approve this call again."}"#;

enum DesktopActionPreviewTarget {
    Action(crate::desktop_control::DesktopDraftTargetIdentity),
    ImageScope,
    ImageClick(crate::desktop_control::DesktopImageClickTarget),
}

/// Ephemeral, runtime-owned preview binding. A restart intentionally invalidates
/// it, so a stale confirmation must prepare a fresh trusted preview.
struct DesktopActionPreviewLease {
    session_id: String,
    message_id: String,
    call_id: String,
    pending: PendingConfirmation,
    app: crate::commands::desktop::TrustedDesktopApp,
    target: DesktopActionPreviewTarget,
    expires_at: Instant,
}

#[derive(Default)]
pub struct DesktopActionPreviewStore {
    leases: Mutex<HashMap<String, DesktopActionPreviewLease>>,
}

impl DesktopActionPreviewStore {
    /// Configuration changes invalidate every outstanding live preview,
    /// including deleting and re-adding an otherwise identical entry.
    pub(crate) fn revoke_for_app(&self, app_id: &str) -> Result<(), String> {
        self.leases
            .lock()
            .map_err(|error| error.to_string())?
            .retain(|_, lease| lease.app.id != app_id);
        Ok(())
    }

    fn insert(&self, lease: DesktopActionPreviewLease) -> Result<String, String> {
        let mut leases = self.leases.lock().map_err(|error| error.to_string())?;
        leases.retain(|_, value| value.expires_at > Instant::now());
        if leases.len() >= 64 {
            if let Some(oldest) = leases
                .iter()
                .min_by_key(|(_, value)| value.expires_at)
                .map(|(id, _)| id.clone())
            {
                leases.remove(&oldest);
            }
        }
        let id = Uuid::new_v4().to_string();
        leases.insert(id.clone(), lease);
        Ok(id)
    }

    fn take(
        &self,
        id: &str,
        req: &ResolveAgentConfirmationRequest,
        pending: &PendingConfirmation,
    ) -> Result<DesktopActionPreviewLease, String> {
        let mut leases = self.leases.lock().map_err(|error| error.to_string())?;
        leases.retain(|_, value| value.expires_at > Instant::now());
        let lease = leases
            .remove(id)
            .ok_or_else(|| "Desktop preview expired; inspect the target again".to_string())?;
        if lease.session_id != req.session_id
            || lease.message_id != req.message_id
            || lease.call_id != req.call_id
            || &lease.pending != pending
        {
            return Err("Desktop preview no longer matches the pending action".to_string());
        }
        Ok(lease)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopActionConfirmationPreview {
    preview_id: String,
    operation: &'static str,
    app_display_name: String,
    executable_name: String,
    window_title: Option<String>,
    control_name: Option<String>,
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    option: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<crate::desktop_control::DesktopImageClickDisplay>,
    /// Unix milliseconds, only for the confirmation UI countdown.
    expires_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredDraftArguments {
    app_id: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFieldArguments {
    app_id: String,
    field_ref: String,
    text: String,
}

type StoredControlArguments = crate::desktop_control::DesktopControlRequest;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredImageArguments {
    app_id: String,
    mode: String,
}

pub(crate) fn preflight_pending_desktop_action_impl(
    state: &AppState,
    session_id: &str,
    message_id: &str,
    call_id: &str,
) -> Result<DesktopActionConfirmationPreview, String> {
    let pending = {
        let conn = state.db.lock().map_err(|error| error.to_string())?;
        load_pending_confirmation(&conn, session_id, message_id, call_id)?
    };
    let mut option = None;
    let mut image_click = None;
    let (app_id, text, target_ref, operation, required_capability, control_operation) =
        match pending.tool_name.as_str() {
            "click_trusted_app_image" => {
                let args: crate::desktop_control::DesktopImageClickRequest =
                    serde_json::from_str(&pending.tool_input)
                        .map_err(|_| "Stored visual click is invalid")?;
                args.validate().map_err(|error| error.to_string())?;
                let app_id = args.app_id.clone();
                image_click = Some(args);
                (
                    app_id,
                    None,
                    None,
                    "imageclick",
                    crate::commands::desktop::CAPABILITY_INTERACT,
                    None,
                )
            }
            "prepare_message_draft" => {
                let args: StoredDraftArguments = serde_json::from_str(&pending.tool_input)
                    .map_err(|error| format!("Stored draft arguments are invalid: {error}"))?;
                (
                    args.app_id,
                    Some(args.text),
                    None,
                    "draft",
                    crate::commands::desktop::CAPABILITY_DRAFT,
                    None,
                )
            }
            "set_trusted_app_text" => {
                let args: StoredFieldArguments = serde_json::from_str(&pending.tool_input)
                    .map_err(|error| format!("Stored field arguments are invalid: {error}"))?;
                if args.field_ref.is_empty() || args.field_ref.len() > 128 {
                    return Err("Stored field reference is invalid".to_string());
                }
                (
                    args.app_id,
                    Some(args.text),
                    Some(args.field_ref),
                    "field",
                    crate::commands::desktop::CAPABILITY_FILL,
                    None,
                )
            }
            "operate_trusted_app_control" => {
                let args: StoredControlArguments = serde_json::from_str(&pending.tool_input)
                    .map_err(|error| format!("Stored control arguments are invalid: {error}"))?;
                args.validate().map_err(|error| error.to_string())?;
                option = args.option;
                (
                    args.app_id,
                    None,
                    Some(args.control_ref),
                    args.action.as_str(),
                    crate::commands::desktop::CAPABILITY_INTERACT,
                    Some(args.action),
                )
            }
            "observe_trusted_app_window" => {
                let args: StoredImageArguments = serde_json::from_str(&pending.tool_input)
                    .map_err(|error| format!("Stored image arguments are invalid: {error}"))?;
                if args.mode != "image" {
                    return Err(
                        "Only image observation uses an application scope preview".to_string()
                    );
                }
                (
                    args.app_id,
                    None,
                    None,
                    "image",
                    crate::commands::desktop::CAPABILITY_OBSERVE_IMAGE,
                    None,
                )
            }
            _ => {
                return Err("This pending action does not use a desktop target preview".to_string())
            }
        };
    if text.as_ref().is_some_and(|value| {
        (operation == "draft" && value.is_empty()) || value.len() > 20_000 || value.contains('\0')
    }) {
        return Err("Stored text is invalid".to_string());
    }
    let app = crate::commands::desktop::get_trusted_desktop_app_from_db(&state.db, &app_id)?
        .ok_or_else(|| "The target application is no longer trusted".to_string())?;
    if !app.enabled
        || (operation == "imageclick"
            && !app
                .capabilities
                .iter()
                .any(|v| v == crate::commands::desktop::CAPABILITY_OBSERVE_IMAGE))
        || !app
            .capabilities
            .iter()
            .any(|value| value == required_capability)
        || !app
            .capabilities
            .iter()
            .any(|value| value == crate::commands::desktop::CAPABILITY_OBSERVE)
        || crate::commands::desktop::trusted_desktop_app_status(&app)
            != crate::commands::desktop::STATUS_AVAILABLE
    {
        return Err("The application needs an enabled, available trusted-app entry with the requested action and observation scope".to_string());
    }
    let mut image = None;
    let (target_app_id, window_title, control_name, target) =
        if let Some(args) = image_click.as_ref() {
            let preview = state
                .desktop_adapter
                .preflight_image_click(args, &app.executable_path, Duration::from_secs(8))
                .map_err(|e| e.to_string())?;
            if !preview.target.matches(args) {
                return Err("The visual preview does not match the proposed click".into());
            }
            image = Some(preview.image);
            (
                app.id.clone(),
                None,
                None,
                DesktopActionPreviewTarget::ImageClick(preview.target),
            )
        } else if operation == "image" {
            // Consent is for this DB-attested application scope, not a window read.
            // Do not inspect UIA or capture any pixels before the user approves.
            (
                app.id.clone(),
                None,
                None,
                DesktopActionPreviewTarget::ImageScope,
            )
        } else if let Some(target_ref) = target_ref {
            let target = if let Some(control_operation) = control_operation {
                state.desktop_adapter.preflight_control_ref(
                    &app.id,
                    &app.executable_path,
                    &target_ref,
                    control_operation,
                    Duration::from_secs(8),
                )
            } else {
                state.desktop_adapter.preflight_text_ref(
                    &app.id,
                    &app.executable_path,
                    &target_ref,
                    Duration::from_secs(8),
                )
            }
            .map_err(|error| error.to_string())?;
            (
                target.app_id,
                target.window_title,
                Some(target.control_label),
                DesktopActionPreviewTarget::Action(target.identity),
            )
        } else {
            let selector = app
                .draft_selector
                .as_deref()
                .ok_or_else(|| "The trusted draft target is missing".to_string())?;
            let target = state
                .desktop_adapter
                .preflight_draft(
                    &app.id,
                    &app.executable_path,
                    selector,
                    Duration::from_secs(8),
                )
                .map_err(|error| error.to_string())?;
            (
                target.app_id,
                target.window_title,
                Some(target.control_name),
                DesktopActionPreviewTarget::Action(target.identity),
            )
        };
    if target_app_id != app.id {
        return Err("Desktop target does not match the trusted application".to_string());
    }
    // A live target inspection may block. Recheck the durable pending step and app
    // configuration before offering a confirmation for what was just observed.
    // Keep this short critical section through insertion. Configuration
    // deletion uses the same DB -> preview order, so an in-flight old check
    // cannot insert its preview after the revocation has cleared the store.
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    let current = load_pending_confirmation(&conn, session_id, message_id, call_id)?;
    let current_app = crate::commands::desktop::get_trusted_desktop_app_from_conn(&conn, &app.id)?;
    if current != pending || current_app.as_ref() != Some(&app) {
        return Err("Desktop target changed during inspection; retry".to_string());
    }
    let ttl = match &target {
        DesktopActionPreviewTarget::ImageClick(target) => {
            DESKTOP_ACTION_PREVIEW_TTL.min(target.remaining())
        }
        _ => DESKTOP_ACTION_PREVIEW_TTL,
    };
    if ttl.is_zero() {
        return Err("Desktop preview expired; observe a fresh image".into());
    }
    let preview_id = state
        .desktop_action_previews
        .insert(DesktopActionPreviewLease {
            session_id: session_id.to_string(),
            message_id: message_id.to_string(),
            call_id: call_id.to_string(),
            pending,
            app: app.clone(),
            target,
            expires_at: Instant::now() + ttl,
        })?;
    drop(conn);
    Ok(DesktopActionConfirmationPreview {
        preview_id,
        operation,
        app_display_name: app.display_name,
        executable_name: std::path::Path::new(&app.executable_path)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("application")
            .to_string(),
        window_title,
        control_name,
        text,
        option,
        image,
        expires_at: (Utc::now()
            + chrono::Duration::from_std(ttl).map_err(|error| error.to_string())?)
        .timestamp_millis(),
    })
}

#[tauri::command]
pub async fn preflight_pending_desktop_action(
    app: AppHandle,
    session_id: String,
    message_id: String,
    call_id: String,
) -> Result<DesktopActionConfirmationPreview, String> {
    // UIA can take seconds or wait on a poorly behaved provider. Keep the
    // interactive command runtime responsive while the bounded helper runs.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        preflight_pending_desktop_action_impl(&state, &session_id, &message_id, &call_id)
    })
    .await
    .map_err(|error| format!("Desktop target inspection task failed: {error}"))?
}

fn load_pending_confirmation(
    conn: &Connection,
    session_id: &str,
    message_id: &str,
    call_id: &str,
) -> Result<PendingConfirmation, String> {
    // An unknown sibling disables Continue/Approve, but must still allow
    // Reject. Preserve the existing resumability gate in all other cases;
    // approval callers reject unknown outcomes before reaching this lookup.
    let unknown_sibling = task_has_unknown_result(conn, session_id, message_id)?;
    conn.query_row(
        "SELECT steps.id, messages.created_at, steps.tool_name,
                COALESCE(steps.tool_input, ''), steps.mcp_schema_version
         FROM messages
         JOIN agent_steps AS steps
           ON steps.session_id = messages.session_id
          AND steps.created_at = messages.created_at
         WHERE messages.id = ?1
           AND messages.session_id = ?2
           AND messages.role = 'assistant'
           AND COALESCE(steps.call_id, steps.id) = ?3
           AND steps.success != 1
           AND (steps.tool_output GLOB 'Confirmation required*'
                OR steps.tool_output GLOB 'Error: Confirmation required*')
           AND EXISTS (
                SELECT 1 FROM task_runs
                WHERE task_runs.session_id = ?2
                  AND task_runs.message_id = ?1
                  AND task_runs.status = 'awaiting_confirmation'
                  AND task_runs.confirmation_state = 'pending'
                  AND (task_runs.resumable = 1 OR ?4)
           )",
        params![message_id, session_id, call_id, unknown_sibling],
        |row| {
            Ok(PendingConfirmation {
                step_id: row.get(0)?,
                message_created_at: row.get(1)?,
                tool_name: row.get(2)?,
                tool_input: row.get(3)?,
                mcp_schema_version: row.get(4)?,
            })
        },
    )
    .map_err(|_| "confirmation step is no longer pending".to_string())
}

/// Persist a confirmation outcome only while the exact durable pending state
/// remains present.  The caller owns the transaction so the step, task summary
/// and facts cannot be partially revived by a late resolver.
fn settle_pending_confirmation_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    call_id: &str,
    pending: &PendingConfirmation,
    success: bool,
    output: &str,
) -> Result<(), String> {
    let unknown_sibling = task_has_unknown_result(tx, session_id, message_id)?;
    let changed = tx
        .execute(
            "UPDATE agent_steps
             SET tool_output = ?1, success = ?2
             WHERE id = ?3
               AND session_id = ?4
               AND created_at = ?5
               AND COALESCE(call_id, id) = ?6
               AND success != 1
               AND (tool_output GLOB 'Confirmation required*'
                    OR tool_output GLOB 'Error: Confirmation required*')
               AND EXISTS (
                    SELECT 1 FROM task_runs
                    WHERE task_runs.session_id = ?4
                      AND task_runs.message_id = ?7
                      AND task_runs.status = 'awaiting_confirmation'
                      AND task_runs.confirmation_state = 'pending'
                      AND (task_runs.resumable = 1 OR ?8)
               )",
            params![
                output,
                if success { 1 } else { 0 },
                &pending.step_id,
                session_id,
                pending.message_created_at,
                call_id,
                message_id,
                unknown_sibling,
            ],
        )
        .map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err("confirmation step is no longer pending".to_string());
    }

    tx.execute(
        "UPDATE messages SET content=?1
         WHERE session_id=?2 AND role='tool' AND created_at=?3 AND tool_call_id=?4",
        params![output, session_id, pending.message_created_at, call_id],
    )
    .map_err(|error| error.to_string())?;
    refresh_private_transcript_tool_result(tx, session_id, message_id, call_id, output)?;
    refresh_persisted_task_run_from_steps(tx, session_id, message_id, pending.message_created_at)?;
    refresh_task_facts_after_confirmation(
        tx, session_id, message_id, call_id, pending, success, output,
    )
}

/// Replacing an executable invalidates pending launches of its previous binding.
/// Settle the exact calls in the settings transaction so approval cannot race
/// the replacement or leave its durable tool receipt pending.
pub(crate) fn cancel_pending_desktop_launches_in_tx(
    tx: &Transaction<'_>,
    app_id: &str,
) -> Result<(), String> {
    if !table_exists(tx, "task_runs")? {
        return Ok(());
    }
    let has_inline_calls: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('messages') WHERE name = 'tool_calls')",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let inline_calls = if has_inline_calls {
        "m.tool_calls"
    } else {
        "NULL"
    };
    let pending_calls = {
        let mut statement = tx.prepare(&format!(
            "SELECT m.session_id, m.id, m.created_at, COALESCE(s.call_id, s.id), s.id, {inline_calls}
             FROM task_runs r
             JOIN messages m ON m.id = r.message_id AND m.session_id = r.session_id
             JOIN agent_steps s ON s.session_id = m.session_id AND s.created_at = m.created_at
             WHERE r.status = 'awaiting_confirmation' AND r.confirmation_state = 'pending'
               AND r.resumable = 1 AND m.role = 'assistant'
               AND s.tool_name = 'open_trusted_app' AND s.success != 1
               AND (s.tool_output GLOB 'Confirmation required*'
                    OR s.tool_output GLOB 'Error: Confirmation required*')
               AND json_extract(IIF(json_valid(s.tool_input), s.tool_input, '{{}}'), '$.app_id') = ?1"
        )).map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([app_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };

    let mut settled_steps = std::collections::HashSet::new();
    for (session_id, message_id, created_at, call_id, step_id, inline_calls) in pending_calls {
        if let Some(inline_calls) = inline_calls.as_deref() {
            let calls = parse_inline_tool_calls(Some(inline_calls))
                .ok_or("Pending confirmation has invalid stored calls")?;
            if !calls
                .iter()
                .any(|call| call.id == call_id && call.name == "open_trusted_app")
            {
                continue;
            }
        } else {
            let owners: i64 = tx.query_row(
                "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND created_at = ?2 AND role = 'assistant'",
                params![session_id, created_at], |row| row.get(0),
            ).map_err(|error| error.to_string())?;
            if owners != 1 {
                return Err("Pending confirmation ownership is ambiguous".into());
            }
        }
        let pending = load_pending_confirmation(tx, &session_id, &message_id, &call_id)?;
        let unique: bool = tx
            .query_row(
                "SELECT
               (SELECT COUNT(*) FROM agent_steps WHERE session_id = ?1 AND created_at = ?2
                  AND COALESCE(call_id, id) = ?3) = 1
               AND (SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND created_at = ?2
                  AND role = 'tool' AND tool_call_id = ?3) <= 1",
                params![session_id, created_at, call_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if !unique || pending.step_id != step_id || !settled_steps.insert(step_id) {
            return Err("Pending confirmation ownership is ambiguous".into());
        }
        settle_pending_confirmation_in_tx(
            tx, &session_id, &message_id, &call_id, &pending, false,
            "Confirmation cancelled: the trusted executable changed or was removed. The operation was not run.",
        )?;
    }
    Ok(())
}

/// Commit this fail-closed outcome before dispatching a confirmed action with uncertain effects.
/// If the process dies after this transaction, the step is no longer pending
/// and cannot be approved again without a new model/user turn.
fn arm_confirmed_action_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    call_id: &str,
    pending: &PendingConfirmation,
) -> Result<(), String> {
    settle_pending_confirmation_in_tx(
        tx,
        session_id,
        message_id,
        call_id,
        pending,
        false,
        CONFIRMED_ACTION_INTERRUPTED,
    )?;
    let changed = tx
        .execute(
            "UPDATE messages SET content = ?1
         WHERE session_id = ?2 AND role = 'tool' AND created_at = ?3
           AND tool_call_id = ?4",
            params![
                CONFIRMED_ACTION_INTERRUPTED,
                session_id,
                pending.message_created_at,
                call_id
            ],
        )
        .map_err(|error| error.to_string())?;
    if changed != 1 {
        return Err(
            "Confirmed action has no unique durable tool result; nothing was executed".to_string(),
        );
    }
    Ok(())
}

/// Replace only the exact armed outcome. A failed settlement leaves the
/// durable RESULT_UNKNOWN in place instead of re-opening the confirmation.
fn finish_confirmed_action_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    call_id: &str,
    pending: &PendingConfirmation,
    success: bool,
    output: &str,
) -> Result<(), String> {
    let changed = tx
        .execute(
            "UPDATE agent_steps SET tool_output = ?1, success = ?2
             WHERE id = ?3 AND session_id = ?4 AND created_at = ?5
               AND COALESCE(call_id, id) = ?6 AND success = 0
               AND tool_output = ?7",
            params![
                output,
                if success { 1 } else { 0 },
                &pending.step_id,
                session_id,
                pending.message_created_at,
                call_id,
                CONFIRMED_ACTION_INTERRUPTED,
            ],
        )
        .map_err(|error| error.to_string())?;
    if changed != 1 {
        return Err(
            "Confirmed action outcome can no longer be settled; inspect the target application"
                .to_string(),
        );
    }
    let changed = tx
        .execute(
            "UPDATE messages SET content = ?1
         WHERE session_id = ?2 AND role = 'tool' AND created_at = ?3
           AND tool_call_id = ?4 AND content = ?5",
            params![
                output,
                session_id,
                pending.message_created_at,
                call_id,
                CONFIRMED_ACTION_INTERRUPTED,
            ],
        )
        .map_err(|error| error.to_string())?;
    if changed != 1 {
        return Err(
            "Confirmed action tool result changed; inspect the target application".to_string(),
        );
    }
    refresh_private_transcript_tool_result(tx, session_id, message_id, call_id, output)?;
    refresh_persisted_task_run_from_steps(tx, session_id, message_id, pending.message_created_at)?;
    refresh_task_facts_after_confirmation(
        tx, session_id, message_id, call_id, pending, success, output,
    )
}

pub(crate) fn cancel_agent_task_impl(
    state: &AppState,
    session_id: &str,
    message_id: &str,
) -> Result<(), String> {
    // Confirmation resolution is itself a foreground run.  Serialising this
    // durable stop with it prevents a resolver that has already loaded a tool
    // call from executing or settling after this cancellation commits.
    let _run_permit = state.steering.try_start_run(session_id)?;
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let terminalized_confirmation = terminalize_pending_confirmation_in_tx(
        &tx,
        session_id,
        message_id,
        now,
        "Confirmation cancelled: the user stopped this task. The operation was not run.",
    )?;
    let changed = if terminalized_confirmation {
        1
    } else {
        tx.execute(
            "UPDATE task_runs
             SET status = 'stopped', resumable = 0, updated_at = ?1
             WHERE session_id = ?2 AND message_id = ?3 AND resumable = 1",
            params![now, session_id, message_id],
        )
        .map_err(|e| e.to_string())?
    };
    if changed == 0 {
        return Err("No resumable task found to cancel".to_string());
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug)]
struct TaskContinuation {
    goal: String,
    content: String,
}

pub(super) fn task_has_unknown_result(
    conn: &Connection,
    session_id: &str,
    message_id: &str,
) -> Result<bool, String> {
    let mut statement = conn
        .prepare_cached(
            "SELECT COALESCE(s.tool_output, '')
             FROM agent_steps s JOIN messages m
               ON s.session_id=m.session_id AND s.created_at=m.created_at
             WHERE m.session_id=?1 AND m.id=?2 AND m.role='assistant' AND s.success!=1",
        )
        .map_err(|error| error.to_string())?;
    let mut rows = statement
        .query(params![session_id, message_id])
        .map_err(|error| error.to_string())?;
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let output: String = row.get(0).map_err(|error| error.to_string())?;
        if crate::agent::ToolResult::is_result_unknown(false, &output) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_task_outcome_known(
    conn: &Connection,
    session_id: &str,
    message_id: &str,
) -> Result<(), String> {
    if task_has_unknown_result(conn, session_id, message_id)? {
        return Err(
            "A prior operation has an unknown result. Inspect the target before starting a new task turn."
                .to_string(),
        );
    }
    Ok(())
}

// The durable goal and model-only continuation instructions have different
// lifetimes. Never persist the latter as the next slice's original goal.
fn prepare_task_continuation(
    state: &AppState,
    session_id: &str,
    message_id: &str,
) -> Result<TaskContinuation, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    if !table_exists(&conn, "task_runs")? {
        return Err(
            "This task cannot be continued because task history is unavailable".to_string(),
        );
    }
    let (goal, status, resumable, continuation_context): (String, String, i32, String) = conn
        .query_row(
            "SELECT goal, status, resumable, continuation_context
             FROM task_runs WHERE session_id = ?1 AND message_id = ?2",
            params![session_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Task run not found".to_string())?;
    ensure_task_outcome_known(&conn, session_id, message_id)?;
    if resumable == 0 {
        return Err(format!(
            "Task is not resumable in its current state: {status}"
        ));
    }

    let facts = if continuation_context.trim().is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT tool_name, COALESCE(tool_output, ''), success
                 FROM agent_steps
                 WHERE session_id = ?1
                   AND created_at = (SELECT created_at FROM messages WHERE id = ?2 AND session_id = ?1)
                 ORDER BY seq ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![session_id, message_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i32>(2)? != 0,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|(tool_name, output, success)| {
                let state = if success { "已完成" } else { "未完成" };
                format!(
                    "{state} {tool_name}: {}",
                    output.chars().take(600).collect::<String>()
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        continuation_context
    };

    let content = format!(
        "继续以下任务，使用工具前先阅读已完成事实；不要重复已成功或已批准的副作用。\n\n原始目标：{goal}\n\n已知事实：\n{facts}\n\n请判断下一步：如果目标已经满足，先给出验证证据；如果仍需工作，执行下一个最小步骤，并按既有确认规则请求副作用操作。"
    );
    Ok(TaskContinuation { goal, content })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TaskContinuationKind {
    Explicit,
    Confirmed,
    Image,
}

// Validate the source and move any automation receipt at the same seam that
// reserves its next slice. Neither a UI refresh nor a matching goal is authority.
fn task_continuation_admission(
    state: &AppState,
    session_id: &str,
    source_id: &str,
    reply_id: &str,
    kind: TaskContinuationKind,
    cancellation: Option<ToolCancellation>,
) -> Result<ForegroundRunAdmissionGuard, String> {
    let session_id = session_id.to_string();
    let source_id = source_id.to_string();
    let reply_id = reply_id.to_string();
    let expected_leaf: Option<String> = state
        .db
        .lock()
        .map_err(|error| error.to_string())?
        .query_row(
            "SELECT leaf_message_id FROM sessions WHERE id=?1",
            [&session_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .flatten();
    Ok(Box::new(move |tx| {
        let refuse = || {
            if kind == TaskContinuationKind::Confirmed {
                Ok(ForegroundRunAdmission::Skip)
            } else {
                Err("任务状态已改变或不在当前分支，请重新检查后继续。".to_string())
            }
        };
        if cancellation
            .as_ref()
            .is_some_and(ToolCancellation::is_cancelled)
        {
            return refuse();
        }
        let leaf: Option<String> = tx
            .query_row(
                "SELECT leaf_message_id FROM sessions WHERE id=?1",
                [&session_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .flatten();
        if leaf.is_none() || leaf != expected_leaf {
            return refuse();
        }
        if kind == TaskContinuationKind::Explicit {
            if leaf.as_deref() != Some(source_id.as_str()) {
                return refuse();
            }
        } else if !crate::commands::foreground_run_store::is_continuation_chain_in_tx(
            tx,
            &session_id,
            leaf.as_deref().unwrap(),
            &source_id,
        )? {
            return refuse();
        }
        let eligible: bool = tx.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM task_runs r JOIN messages m ON m.id=r.message_id AND m.session_id=r.session_id
               WHERE r.session_id=?1 AND r.message_id=?2 AND m.role='assistant' AND r.resumable!=0
                 AND (?3=0 OR r.status='continue_suggested')
                 AND NOT EXISTS(SELECT 1 FROM agent_steps s WHERE s.session_id=r.session_id
                   AND s.created_at=m.created_at AND s.success!=1
                   AND ?4=0 AND (s.tool_output GLOB 'Confirmation required*'
                                  OR s.tool_output GLOB 'Error: Confirmation required*'))
             )",
            params![session_id, source_id, kind == TaskContinuationKind::Confirmed, kind == TaskContinuationKind::Image],
            |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        if !eligible || task_has_unknown_result(tx, &session_id, &source_id)? {
            return refuse();
        }
        crate::commands::automation::handoff_agent_automation_dispatch_in_tx(
            tx,
            &session_id,
            leaf.as_deref().unwrap(),
            &reply_id,
        )?;
        Ok(ForegroundRunAdmission::Continue)
    }))
}

fn refresh_task_facts_after_confirmation(
    conn: &Connection,
    session_id: &str,
    message_id: &str,
    call_id: &str,
    pending: &PendingConfirmation,
    success: bool,
    output: &str,
) -> Result<(), String> {
    if !table_exists(conn, "task_run_facts")? {
        return Ok(());
    }
    let stored: Option<(String, String)> = conn
        .query_row(
            "SELECT task_run_id, facts_json FROM task_run_facts
             WHERE session_id = ?1 AND message_id = ?2",
            params![session_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((task_run_id, facts_json)) = stored else {
        return Ok(());
    };
    let mut facts: TaskFacts = serde_json::from_str(&facts_json)
        .map_err(|error| format!("Stored task facts are invalid: {error}"))?;

    if facts
        .pending_confirmation
        .as_ref()
        .is_some_and(|pending| pending.call_id == call_id)
    {
        facts.pending_confirmation = conn
            .query_row(
                "SELECT COALESCE(call_id, id), tool_name, COALESCE(tool_input, 'null')
                 FROM agent_steps
                 WHERE session_id = ?1 AND created_at = ?2 AND success != 1
                   AND (tool_output GLOB 'Confirmation required*'
                        OR tool_output GLOB 'Error: Confirmation required*')
                 ORDER BY seq DESC LIMIT 1",
                params![session_id, pending.message_created_at],
                |row| {
                    let arguments: String = row.get(2)?;
                    Ok(PendingConfirmationFact {
                        call_id: row.get(0)?,
                        tool_name: row.get(1)?,
                        arguments: serde_json::from_str(&arguments)
                            .unwrap_or(serde_json::Value::Null),
                        requested_at: pending.message_created_at,
                    })
                },
            )
            .optional()
            .map_err(|error| error.to_string())?;
    }
    facts.completed_steps.retain(|step| step != call_id);
    facts.failed_steps.retain(|step| step != call_id);
    if success {
        facts.completed_steps.push(call_id.to_string());
        let arguments =
            serde_json::from_str(&pending.tool_input).unwrap_or(serde_json::Value::Null);
        facts.record_successful_project_step(&pending.tool_name, &arguments, output);
    } else {
        facts.failed_steps.push(call_id.to_string());
    }
    if let Some(step) = facts.plan.iter_mut().find(|step| step.id == call_id) {
        step.status = if success {
            PlanStepStatus::Completed
        } else {
            PlanStepStatus::Failed
        };
    }
    facts.terminal_reason = if facts.pending_confirmation.is_some() {
        Some(TaskTerminalReason::AwaitingConfirmation)
    } else if success {
        None
    } else {
        Some(TaskTerminalReason::NeedsAttention)
    };

    persist_task_facts(
        conn,
        &task_run_id,
        session_id,
        message_id,
        &facts,
        Utc::now().timestamp(),
    )
}

/// One owner for confirmation release, including preflight failures and unwind.
/// The raw session slot must be free before a deferred follow-up is scheduled.
struct ConfirmationRunPermit {
    permit: Option<crate::commands::steering::AgentRunPermit>,
    on_release: Option<Box<dyn FnOnce() + Send>>,
}

impl Drop for ConfirmationRunPermit {
    fn drop(&mut self) {
        drop(self.permit.take());
        if let Some(on_release) = self.on_release.take() {
            on_release();
        }
    }
}

struct ConfirmationExecution {
    receipt: ToolResultInfo,
    output: Option<crate::commands::foreground_turn_coordinator::ConfirmedToolOutput>,
    cancellation: ToolCancellation,
    permit: ConfirmationRunPermit,
}

#[cfg(test)]
pub(crate) fn resolve_agent_confirmation_impl(
    state: &AppState,
    req: ResolveAgentConfirmationRequest,
) -> Result<ToolResultInfo, String> {
    resolve_confirmation_execution(state, req, || {}).map(|execution| execution.receipt)
}

/// Compose a successful approval with its next bounded slice while retaining
/// the session slot. Task execution never belongs to the selected UI page.
pub(crate) async fn resolve_agent_confirmation_and_continue(
    state: &AppState,
    app: Option<&AppHandle>,
    req: impl Into<InteractiveContinuation<ResolveAgentConfirmationRequest>>,
) -> Result<ToolResultInfo, String> {
    let InteractiveContinuation {
        request: req,
        interaction,
    } = req.into();
    let pump = state.foreground_automation_pump.clone();
    let release_app = app.cloned();
    let session_id = req.session_id.clone();
    let execution = resolve_confirmation_execution_with_app(state, app, req.clone(), move || {
        if let Some(app) = release_app {
            pump.wake_after_session_release(app, &session_id);
        }
    })?;
    complete_confirmation_execution(state, app, req, execution, interaction).await
}

async fn complete_confirmation_execution(
    state: &AppState,
    app: Option<&AppHandle>,
    req: ResolveAgentConfirmationRequest,
    execution: ConfirmationExecution,
    interaction: ForegroundInteractionPayload,
) -> Result<ToolResultInfo, String> {
    let ConfirmationExecution {
        mut receipt,
        output,
        cancellation,
        permit,
    } = execution;
    let mut persistence_error = None;
    let image_handoff = output.is_some();
    if image_handoff || (receipt.success && !cancellation.is_cancelled()) {
        let continued = async {
            if cancellation.is_cancelled()
                || output
                    .as_ref()
                    .is_some_and(|output| output.context.is_expired())
            {
                return Err("运行已取消或已超过截止时间；图像未发送。".to_string());
            }
            let continuation = prepare_task_continuation(state, &req.session_id, &req.message_id)?;
            let reply_id = Uuid::new_v4().to_string();
            let admission = task_continuation_admission(
                state,
                &req.session_id,
                &req.message_id,
                &reply_id,
                if image_handoff {
                    TaskContinuationKind::Image
                } else {
                    TaskContinuationKind::Confirmed
                },
                Some(cancellation.clone()),
            )?;
            send_message_after_run_admission(
                state,
                app,
                task_continuation_request(
                    req.session_id.clone(),
                    continuation.content,
                    interaction,
                ),
                Some(continuation.goal),
                ForegroundUserTurn::Preserve,
                None, // Use the run store's logical cutoff, which may be ahead of wall time.
                None,
                Some(reply_id),
                Some(admission),
                crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard,
                false, // The approved tool already ran; preserve normal finalization.
                output,
                cancellation.clone(),
            )
            .await
            .map(|_| ())
        }
        .await;
        if continued.is_err() && image_handoff {
            // The external call has already completed. A failed image handoff
            // must never turn its successful durable receipt into a replay.
            let notice = format!(
                "{}\n[操作结果已记录，但图像交接未完成。不要声称已经查看图像，也不要重复执行已完成的操作；请检查设置后明确继续。]",
                receipt.output
            );
            if let Err(error) = persist_image_handoff_notice(state, &req, &notice) {
                persistence_error = Some(error);
            }
            receipt.success = false;
            receipt.output = notice.clone();
            receipt.error = Some(notice);
        }
    }
    // No new slice is reserved for rejection, Stop or an unknown outcome.
    // Settle the original binding as well; after a handoff it no longer matches.
    if super::automation::sync_agent_automation_continuation(
        state,
        &req.session_id,
        &req.message_id,
        Utc::now().timestamp(),
    )
    .is_err()
        && persistence_error.is_none()
    {
        persistence_error =
            Some("操作结果已记录，但自动化回执未同步；请刷新状态，不要重复执行操作。".into());
    }
    if let Some(app) = app {
        let _ = app.emit("angelbot:automations-updated", ());
    }
    drop(permit);
    match persistence_error {
        Some(error) => Err(error),
        None => Ok(receipt),
    }
}

fn persist_image_handoff_notice(
    state: &AppState,
    req: &ResolveAgentConfirmationRequest,
    notice: &str,
) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|error| error.to_string())?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let created_at: i64 = tx
        .query_row(
            "SELECT created_at FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant'",
            params![req.message_id, req.session_id],
            |row| row.get(0),
        )
        .map_err(|_| "The confirmed image source is no longer in this conversation")?;
    tx.execute(
        "UPDATE agent_steps SET tool_output=?1 WHERE session_id=?2 AND created_at=?3
         AND COALESCE(call_id,id)=?4 AND success=1",
        params![notice, req.session_id, created_at, req.call_id],
    )
    .map_err(|error| error.to_string())?;
    tx.execute(
        "UPDATE messages SET content=?1 WHERE session_id=?2 AND role='tool'
         AND created_at=?3 AND tool_call_id=?4",
        params![notice, req.session_id, created_at, req.call_id],
    )
    .map_err(|error| error.to_string())?;
    refresh_private_transcript_tool_result(
        &tx,
        &req.session_id,
        &req.message_id,
        &req.call_id,
        notice,
    )?;
    refresh_persisted_task_run_from_steps(&tx, &req.session_id, &req.message_id, created_at)?;
    tx.execute(
        "UPDATE task_runs SET status='needs_attention', updated_at=?1
         WHERE session_id=?2 AND message_id=?3",
        params![Utc::now().timestamp(), req.session_id, req.message_id],
    )
    .map_err(|error| error.to_string())?;
    if table_exists(&tx, "task_run_facts")? {
        let stored: Option<(String, String)> = tx.query_row(
            "SELECT task_run_id,facts_json FROM task_run_facts WHERE session_id=?1 AND message_id=?2",
            params![req.session_id, req.message_id], |row| Ok((row.get(0)?,row.get(1)?)),
        ).optional().map_err(|error| error.to_string())?;
        if let Some((run_id, encoded)) = stored {
            let mut facts: TaskFacts =
                serde_json::from_str(&encoded).map_err(|error| error.to_string())?;
            facts.terminal_reason = Some(TaskTerminalReason::NeedsAttention);
            persist_task_facts(
                &tx,
                &run_id,
                &req.session_id,
                &req.message_id,
                &facts,
                Utc::now().timestamp(),
            )?;
        }
    }
    tx.commit().map_err(|error| error.to_string())
}

fn resolve_confirmation_execution(
    state: &AppState,
    req: ResolveAgentConfirmationRequest,
    on_release: impl FnOnce() + Send + 'static,
) -> Result<ConfirmationExecution, String> {
    resolve_confirmation_execution_with_app(state, None, req, on_release)
}

fn resolve_confirmation_execution_with_app(
    state: &AppState,
    app: Option<&AppHandle>,
    req: ResolveAgentConfirmationRequest,
    on_release: impl FnOnce() + Send + 'static,
) -> Result<ConfirmationExecution, String> {
    let (permit, cancellation) = if req.decision.eq_ignore_ascii_case("approved") {
        state.steering.try_start_running_run(&req.session_id)?
    } else {
        (
            state.steering.try_start_run(&req.session_id)?,
            state.steering.cancellation(&req.session_id),
        )
    };
    let permit = ConfirmationRunPermit {
        permit: Some(permit),
        on_release: Some(Box::new(on_release)),
    };
    let decision = req.decision.to_lowercase();
    if decision != "approved" && decision != "rejected" {
        return Err("decision must be 'approved' or 'rejected'".to_string());
    }

    let pending = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        if decision == "approved" {
            // An earlier call in this batch may already have changed its target.
            // Rejection/Stop remain available, but no more actions may execute.
            ensure_task_outcome_known(&conn, &req.session_id, &req.message_id)?;
        }
        load_pending_confirmation(&conn, &req.session_id, &req.message_id, &req.call_id)?
    };
    let tool_name = pending.tool_name.clone();
    let tool_input = pending.tool_input.clone();
    let mcp_schema_version = pending.mcp_schema_version.clone();
    let mut confirmed_action_armed = false;
    let mut output = None;

    let (new_success, new_output): (bool, String) = if decision == "rejected" {
        if tool_name == "materialize_delegated_change" {
            let arguments: serde_json::Value = serde_json::from_str(&tool_input)
                .map_err(|e| format!("stored materialization arguments are invalid JSON: {e}"))?;
            match crate::commands::foreground_delegation_control::reject_materialize_change_confirmation(
                state.delegation_pump.as_ref().map(|host| host.service()),
                &req.session_id,
                &arguments,
            ) {
                Ok(()) => (
                    false,
                    "Confirmation rejected: user discarded the reviewed delegated change; its temporary resources are being cleaned up.".to_string(),
                ),
                Err(error) => (
                    false,
                    format!(
                        "Confirmation rejected: the reviewed delegated change could not be discarded ({error}). Cleanup remains pending."
                    ),
                ),
            }
        } else {
            (
                false,
                format!(
                    "Confirmation rejected: user rejected side-effect tool '{}'.",
                    tool_name
                ),
            )
        }
    } else {
        let arguments: serde_json::Value = serde_json::from_str(&tool_input)
            .map_err(|e| format!("stored tool arguments are invalid JSON: {e}"))?;
        let registry =
            crate::commands::foreground_tool_surface::ForegroundToolSurface::new(state, app)
                .build_for_confirmation(
                    &req.session_id,
                    &req.message_id,
                    &req.call_id,
                    &tool_name,
                )?;
        let unavailable = match registry.get(&tool_name) {
            None => Some(format!(
                "Confirmation could not execute '{}': the capability is no longer available in the current workspace. The operation was not run.",
                tool_name
            )),
            Some(tool)
                if !tool.requires_confirmation
                    && !crate::agent::requires_argument_confirmation(
                        &tool_name,
                        &arguments,
                    ) => Some(format!(
                "Confirmation could not execute '{}': this tool does not use the confirmation flow. The operation was not run.",
                tool_name
            )),
            Some(_) => None,
        };
        if let Some(error) = unavailable {
            (false, error)
        } else {
            // File handlers must never inherit a fallback directory if their
            // host-owned root became unavailable after registry assembly.
            // Root-less desktop/reminder handlers still receive a neutral cwd.
            let work_dir = crate::commands::file::resolve_work_dir(state, Some(&req.session_id))
                .or_else(|error| {
                    if registry.contains("read_file") {
                        Err(error)
                    } else {
                        Ok(std::env::temp_dir())
                    }
                })?;
            match registry.validate_arguments(&tool_name, &arguments) {
                Ok(()) => {
                    // The run permit serializes normal resolution and explicit
                    // cancellation. Re-read the exact durable pending state at
                    // the side-effect boundary as a second line of defence for
                    // stale IPC or future callers that bypass that permit.
                    let current = {
                        let conn = state.db.lock().map_err(|e| e.to_string())?;
                        load_pending_confirmation(
                            &conn,
                            &req.session_id,
                            &req.message_id,
                            &req.call_id,
                        )?
                    };
                    if current.step_id != pending.step_id {
                        return Err("confirmation step is no longer pending".to_string());
                    }
                    let image_approval = crate::agent::requires_argument_confirmation(&tool_name, &arguments);
                    let (desktop_target, desktop_scope, desktop_image_click) = if image_approval || matches!(
                        tool_name.as_str(),
                        "prepare_message_draft" | "set_trusted_app_text" | "operate_trusted_app_control" | "click_trusted_app_image"
                    ) {
                        let preview_id = req.preview_id.as_deref().ok_or_else(|| {
                            "Inspect the live desktop target before approving".to_string()
                        })?;
                        let lease = state
                            .desktop_action_previews
                            .take(preview_id, &req, &current)?;
                        let current_app = crate::commands::desktop::get_trusted_desktop_app_from_db(
                            &state.db,
                            &lease.app.id,
                        )?;
                        if current_app.as_ref() != Some(&lease.app) {
                            return Err("Trusted application changed; inspect the target again".to_string());
                        }
                        match (lease.target, image_approval) {
                            (DesktopActionPreviewTarget::Action(target), false) => (Some(target), None, None),
                            (DesktopActionPreviewTarget::ImageScope, true) => (None, Some(lease.app), None),
                            (DesktopActionPreviewTarget::ImageClick(target), false) if tool_name=="click_trusted_app_image" => (None,Some(lease.app),Some(target)),
                            _ => return Err("Desktop preview does not match this operation".to_string()),
                        }
                    } else {
                        (None, None, None)
                    };
                    if cancellation.is_cancelled() {
                        return Err("Confirmation stopped before executing the operation".to_string());
                    }
                    let execution_permission = if desktop_scope.is_some() || tool_name.starts_with("mcp_") {
                        agent_execution_permission(state)?
                    } else { String::new() };
                    // A confirmed operation can change project files, local
                    // records, or an external target before its receipt is
                    // saved. Consume the approval before any such dispatch.
                    // The image-only approval reads pixels into memory.
                    if !image_approval {
                        let mut conn = state.db.lock().map_err(|error| error.to_string())?;
                        let tx = conn.unchecked_transaction().map_err(|error| error.to_string())?;
                        arm_confirmed_action_in_tx(
                            &tx,
                            &req.session_id,
                            &req.message_id,
                            &req.call_id,
                            &pending,
                        )?;
                        tx.commit().map_err(|error| error.to_string())?;
                        confirmed_action_armed = true;
                    }
                    let tool_call = ToolCall::new(tool_name.clone(), arguments.clone());
                    let _ = AgentRunJournal::new(state.db.clone(), req.message_id.clone()).append(
                        &req.session_id,
                        &AgentEvent::ToolExecutionStart {
                            call_id: req.call_id.clone(),
                            tool_name: tool_name.clone(),
                            arguments: tool_call.arguments.clone(),
                        },
                    );
                    let mut context = ToolExecutionContext::new(
                        &req.call_id,
                        cancellation.clone(),
                    )
                    .with_run_id(&req.message_id)
                    .for_confirmation(mcp_schema_version.clone());
                    if let Some(target) = desktop_target {
                        context = context.with_desktop_expected_target(target);
                    }
                    if let Some(scope) = desktop_scope.as_ref() {
                        context = context.with_desktop_expected_image_scope(scope.clone());
                    }
                    if let Some(target)=desktop_image_click {context=context.with_desktop_expected_image_click(target);}
                    let exec = registry.execute_with_context(
                        &tool_call,
                        &req.call_id,
                        &work_dir,
                        &context,
                    );
                    // Only the native gate's structured busy refusal proves
                    // no dispatch. Keep this call pending, but the consumed
                    // preview must be replaced by an explicit fresh preflight.
                    // Never grant this treatment to MCP/text errors or unknown
                    // results that may already have changed the application.
                    if matches!(tool_name.as_str(), "prepare_message_draft" | "set_trusted_app_text" | "operate_trusted_app_control" | "click_trusted_app_image")
                        && !exec.result.success && !exec.result.terminate_batch
                    {
                        let content = exec.result.content.strip_prefix("Error: ").unwrap_or(&exec.result.content);
                        if let Ok(error) = serde_json::from_str::<crate::desktop_control::DesktopAdapterError>(content) {
                            if error.code == "TARGET_BUSY" {
                                // Approval was already durably armed. Only
                                // this proven no-dispatch refusal may undo
                                // that marker; reuse its exact-state CAS and
                                // refresh transcript/task facts atomically.
                                let mut conn = state.db.lock().map_err(|e| e.to_string())?;
                                let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
                                finish_confirmed_action_in_tx(
                                    &tx, &req.session_id, &req.message_id, &req.call_id, &pending,
                                    false, &format!("Confirmation required before executing side-effect tool '{}'. Native gate was busy; no action was dispatched. Inspect a fresh preview before approving.", tool_name),
                                )?;
                                tx.commit().map_err(|e| e.to_string())?;
                                drop(conn);
                                let _ = AgentRunJournal::new(state.db.clone(), req.message_id.clone()).append(
                                    &req.session_id,
                                    &AgentEvent::ToolExecutionEnd {
                                        call_id: req.call_id.clone(), tool_name: tool_name.clone(),
                                        success: false, output: exec.result.content.clone(),
                                        error: Some(exec.result.content.clone()),
                                    },
                                );
                                return Err(error.to_string());
                            }
                        }
                    }
                    if exec.result.requires_user_review() {
                        // Preserve the structured code for the confirmation
                        // response and durable history. A free-form wrapper
                        // would hide RESULT_UNKNOWN from the UI and could
                        // cause an automatic continuation after approval.
                        (false, exec.result.content.clone())
                    } else if exec.result.success {
                        if !exec.result.images.is_empty() {
                            output = Some(crate::commands::foreground_turn_coordinator::ConfirmedToolOutput {
                                message_id: req.message_id.clone(),
                                call_id: req.call_id.clone(),
                                arguments,
                                result: exec.result.clone(),
                                desktop_scope,
                                mcp_revision: mcp_schema_version.clone(),
                                execution_permission,
                                context,
                            });
                        }
                        (
                            true,
                            format!("Confirmation approved: {}", exec.result.content),
                        )
                    } else {
                        (
                            false,
                            format!(
                                "Confirmation could not complete '{}': {}.",
                                tool_name, exec.result.content
                            ),
                        )
                    }
                }
                Err(error) => (
                    false,
                    format!(
                        "Confirmation could not execute '{}': saved tool arguments are invalid ({error}). The operation was not run.",
                        tool_name
                    ),
                ),
            }
        }
    };

    {
        let mut conn = state.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        if confirmed_action_armed {
            finish_confirmed_action_in_tx(
                &tx,
                &req.session_id,
                &req.message_id,
                &req.call_id,
                &pending,
                new_success,
                &new_output,
            )?;
        } else {
            settle_pending_confirmation_in_tx(
                &tx,
                &req.session_id,
                &req.message_id,
                &req.call_id,
                &pending,
                new_success,
                &new_output,
            )?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    let confirmation_status =
        crate::agent::ToolResult::confirmation_status_from_output(new_success, &new_output);
    // Rejection has no corresponding execution-start event, but it remains a
    // terminal audit fact for this pending call. Approved calls append a start
    // above; both paths append exactly one end event here.
    let _ = AgentRunJournal::new(state.db.clone(), req.message_id.clone()).append(
        &req.session_id,
        &AgentEvent::ToolExecutionEnd {
            call_id: req.call_id.clone(),
            tool_name: tool_name.clone(),
            success: new_success,
            output: new_output.clone(),
            error: (!new_success).then(|| new_output.clone()),
        },
    );
    Ok(ConfirmationExecution {
        receipt: ToolResultInfo {
            call_id: req.call_id,
            tool_name,
            success: new_success,
            output: new_output.clone(),
            error: if new_success { None } else { Some(new_output) },
            confirmation_required: confirmation_status == Some("pending"),
            confirmation_status: confirmation_status.map(str::to_owned),
        },
        output,
        cancellation,
        permit,
    })
}

// SendMessageRequest is defined in foreground_message_contracts.
// ─── Personality injection ───────────────────────────────────────────
// personality/preferences fields are defined in foreground_message_contracts.
// ─── Thinking budget (extended_thinking) ─────────────────────────────
/// Sensitive setup data is consumed before the user turn is persisted and
/// never included in model history or task context.
// web search setup is defined in foreground_message_contracts.

/// Replaces the future of a user turn and starts a new assistant response from
/// that edited point. The user turn itself remains durable; the response is
/// generated without inserting a duplicate user message.
// EditAndResendMessageRequest is defined in foreground_message_contracts.

/// Personality data from frontend (mirrors types.ts PersonalityTemplate)
// PersonalityPayload is defined in foreground_message_contracts.

/// Trait values from frontend (-5 to +5)
// TraitsPayload is defined in foreground_message_contracts.

/// User preferences from frontend (mirrors types.ts UserPreferences)
// PreferencesPayload is defined in foreground_message_contracts.

/// Call DeepSeek API with tool support (legacy — kept for backward compatibility)
pub async fn call_deepseek_with_tools(
    messages: &[serde_json::Value],
    tool_schemas: &[serde_json::Value],
) -> Result<String, String> {
    let api_key = std::env::var("DEEPSEEK_API_KEY")
        .map_err(|_| "DEEPSEEK_API_KEY not found in environment")?;

    let body = serde_json::json!({
        "model": DEEPSEEK_DEFAULT_MODEL,
        "messages": messages,
        "tools": tool_schemas,
        "tool_choice": "auto",
        "max_tokens": 4096,
        "temperature": 0.7
    });

    let client = reqwest::Client::new();
    let resp = client
        .post("https://api.deepseek.com/chat/completions")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("DeepSeek API error {}: {}", status, body));
    }

    let resp_json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

    if let Some(tool_call) = resp_json["choices"][0]["message"]["tool_calls"].as_array() {
        if !tool_call.is_empty() {
            let call = &tool_call[0];
            let name = call["function"]["name"].as_str().unwrap_or("unknown");
            let args = call["function"]["arguments"].to_string();
            return Ok(format!(
                r#"{{"tool_call": {{"name": "{}", "arguments": {}}}}}"#,
                name, args
            ));
        }
    }

    resp_json["choices"][0]["message"]["content"]
        .as_str()
        .map(String::from)
        .ok_or_else(|| "Unexpected response format from DeepSeek".to_string())
}

/// Legacy function for backward compatibility (no tool support)
pub async fn call_deepseek(
    history: &[(String, String)],
    current_content: &str,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let api_key = std::env::var("DEEPSEEK_API_KEY")
        .map_err(|_| "DEEPSEEK_API_KEY not found in environment")?;

    let mut messages: Vec<serde_json::Value> = history
        .iter()
        .map(|(role, content)| {
            serde_json::json!({
                "role": if *role == "assistant" { "assistant" } else { "user" },
                "content": content
            })
        })
        .collect();
    messages.push(serde_json::json!({
        "role": "user",
        "content": current_content
    }));

    let body = serde_json::json!({
        "model": DEEPSEEK_DEFAULT_MODEL,
        "messages": messages,
        "max_tokens": 4096,
        "temperature": 0.7
    });

    let client = reqwest::Client::new();
    let resp = client
        .post("https://api.deepseek.com/chat/completions")
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("DeepSeek API error {}: {}", status, body).into());
    }

    let resp_json: serde_json::Value = resp.json().await?;
    resp_json["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| "Unexpected response format from DeepSeek".into())
        .map(String::from)
}

/// Auto-compress the session context if the estimated token count exceeds the threshold.
/// Returns the latest context summary text if compression was performed, or None.
#[cfg(test)]
fn task_facts_compression_context(
    state: &AppState,
    session_id: &str,
    summarized_ids: &[String],
) -> Result<Option<String>, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    task_facts_compression_context_from_connection(&conn, session_id, summarized_ids)
}

fn task_facts_compression_context_from_connection(
    conn: &rusqlite::Connection,
    session_id: &str,
    summarized_ids: &[String],
) -> Result<Option<String>, String> {
    if !table_exists(&conn, "task_run_facts")? {
        return Ok(None);
    }
    let stored: Option<(String, String, String)> = conn
        .query_row(
            "SELECT task_run_id,message_id,facts_json FROM task_run_facts
             WHERE session_id = ?1 AND message_id IN (SELECT value FROM json_each(?2))
             ORDER BY updated_at DESC, task_run_id LIMIT 1",
            params![
                session_id,
                serde_json::to_string(summarized_ids).map_err(|e| e.to_string())?
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((task_run_id, message_id, facts_json)) = stored else {
        return Ok(None);
    };
    let facts: TaskFacts = serde_json::from_str(&facts_json)
        .map_err(|error| format!("Stored task facts are invalid: {error}"))?;

    let pending = facts
        .pending_confirmation
        .as_ref()
        .map(|confirmation| confirmation.tool_name.as_str());
    // This is one covered run, not the conversation's complete task ledger.
    // Empty verification/approval records do not negate older observations or
    // the user's unfinished work. Never export private provider state here.
    Ok(Some(serde_json::json!({
        "scope":"one_covered_task_run_only","task_run_id":task_run_id,"message_id":message_id,
        "goal":facts.goal,"terminal_reason":facts.terminal_reason,
        "modified_files":facts.modified_files,"verification_evidence":facts.verification_evidence,
        "pending_confirmation_tool":pending,"failed_steps":facts.failed_steps,
        "no_progress_count":facts.no_progress_count,
    }).to_string()))
}

fn persisted_checkpoint_prompt(
    policy: CheckpointPolicy,
    agent_config: &crate::agent::AgentConfig,
    conversation: &str,
    task_facts: Option<&str>,
) -> String {
    foreground_checkpoint_prompt(
        policy,
        agent_config
            .context_summary
            .as_deref()
            .filter(|summary| !summary.trim().is_empty()),
        conversation,
        task_facts,
    )
}

fn foreground_checkpoint_scope(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<(String, CheckpointPolicy)>, String> {
    let has_workspace_schema: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name='project_id')
                 AND (SELECT COUNT(*) FROM pragma_table_info('projects')
                      WHERE name IN ('id','kind','active_session_id')) = 3",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !has_workspace_schema {
        return Ok(None);
    }
    let owner: Option<(String, String)> = conn
        .query_row(
            "SELECT p.id, p.kind FROM sessions s JOIN projects p ON p.id=s.project_id
             WHERE s.id=?1 AND p.active_session_id=s.id",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    let Some((id, kind)) = owner else {
        return Ok(None);
    };
    let policy = match (id.as_str(), kind.as_str()) {
        (crate::commands::workspace::PERSONAL_WORKSPACE_ID, "personal") => CheckpointPolicy::Daily,
        (crate::commands::workspace::PERSONAL_WORKSPACE_ID, _) => return Ok(None),
        (_, "project") => CheckpointPolicy::Project,
        _ => return Ok(None),
    };
    Ok(Some((id, policy)))
}

#[cfg(test)]
pub(crate) fn foreground_checkpoint_policy(
    conn: &Connection,
    session_id: &str,
) -> Result<CheckpointPolicy, String> {
    Ok(foreground_checkpoint_scope(conn, session_id)?
        .map_or(CheckpointPolicy::Generic, |(_, policy)| policy))
}

pub(crate) async fn auto_compress_if_needed(
    state: &AppState,
    app: Option<&AppHandle>,
    session_id: &str,
    history_before_created_at: i64,
    agent_config: &crate::agent::AgentConfig,
    budget: ForegroundContextBudget,
    provider: &dyn crate::llm::LlmProvider,
    native_control: bool,
) -> Result<Option<String>, String> {
    let snapshot = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        crate::commands::foreground_history::CheckpointHistory::load(
            &tx,
            session_id,
            history_before_created_at,
            !native_control && agent_config.preferences.use_long_term_memory,
        )?
    };
    let Some(snapshot) = snapshot else {
        return Ok(None);
    };
    let window = snapshot.window;
    let messages = snapshot.messages;
    // Limits and provider belong to the same resolved turn. Settings may change
    // concurrently, but must not switch a summary's model or context budget.
    let mut checkpoint_config = agent_config.clone();
    checkpoint_config.context_summary = window.summary.clone();
    let system_tokens =
        estimate_system_prompt_tokens(&checkpoint_config, budget.estimated_tool_count);
    let usable_context = usable_context_tokens(agent_config, budget)?;
    // Reserve headroom for a tool-result turn and the final answer. Waiting
    // until the provider's hard context limit is reached makes recovery depend
    // on a failed request; compact while the foreground loop can still proceed.
    let threshold = (usable_context.saturating_mul(70) / 100).max(1);

    let msg_tokens: usize = messages
        .iter()
        .map(|(_, role, content)| estimate_tokens(role) + estimate_tokens(content))
        .sum();
    let total_tokens = system_tokens + msg_tokens;

    if total_tokens < threshold {
        return Ok(None);
    }

    // Need compression: take older messages (keep last ~10 for recency),
    // generate a summary using the LLM provider
    let keep_count = 10usize.min(messages.len() / 4);
    let mut split_point = messages.len().saturating_sub(keep_count);
    while split_point > 0 && messages.get(split_point).is_some_and(|m| m.1 != "user") {
        split_point -= 1;
    }
    let old_messages = &messages[..split_point];

    if old_messages.is_empty() {
        return Ok(None);
    }

    // Build prompt for compression
    let conversation_text: String = old_messages
        .iter()
        .map(|(_, role, content)| format!("{}: {}", role, content))
        .collect::<Vec<_>>()
        .join("\n");

    let summarized_ids = old_messages.iter().map(|m| m.0.clone()).collect::<Vec<_>>();
    let (scope, facts_context) = {
        let conn = state.db.lock().map_err(|error| error.to_string())?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| error.to_string())?;
        (
            foreground_checkpoint_scope(&tx, session_id)?,
            task_facts_compression_context_from_connection(&tx, session_id, &summarized_ids)?,
        )
    };
    let policy = scope
        .as_ref()
        .map_or(CheckpointPolicy::Generic, |(_, policy)| *policy);
    let includes_task_facts = facts_context.is_some();
    // Keep the same structured contract while emphasizing what this verified
    // workspace will need when the user resumes.
    let compression_prompt = persisted_checkpoint_prompt(
        policy,
        &checkpoint_config,
        &conversation_text,
        facts_context.as_deref(),
    );

    let llm_messages = vec![crate::llm::Message {
        role: "user".to_string(),
        content: compression_prompt,
        tool_calls: None,
        tool_call_id: None,
        tool_images: Vec::new(),
        protocol_state: None,
    }];

    let summary = match provider
        .chat(&llm_messages, None, None)
        .await
        .and_then(checkpoint_text)
    {
        Ok(text) => text,
        Err(e) => {
            eprintln!("[AutoCompress] Compression failed: {}", e);
            return Ok(None); // Graceful degradation: skip compression
        }
    };

    if window
        .summary
        .as_deref()
        .is_some_and(|old| !old.trim().is_empty())
        && !has_rolling_checkpoint_commitments(&summary)
    {
        return Err("Rolling checkpoint omitted the continuing commitments section; original history retained".into());
    }

    let replaced_bytes =
        conversation_text.len() + window.summary.as_deref().unwrap_or_default().len();
    if summary.len() >= replaced_bytes {
        return Err(
            "Checkpoint did not reduce the persisted context; original history retained".into(),
        );
    }

    // Store the compression result
    let now = Utc::now().timestamp();
    let summary_id = uuid::Uuid::new_v4().to_string();
    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let current = crate::commands::foreground_history::CheckpointHistory::load(
            &tx,
            session_id,
            history_before_created_at,
            !native_control && agent_config.preferences.use_long_term_memory,
        )?
        .ok_or("Conversation checkpoint source changed; original history retained")?;
        if current.window.summary != window.summary
            || !current.messages.starts_with(old_messages)
            || foreground_checkpoint_scope(&tx, session_id)? != scope
            || task_facts_compression_context_from_connection(&tx, session_id, &summarized_ids)?
                != facts_context
        {
            return Err("Conversation checkpoint source changed; original history retained".into());
        }
        tx.execute(
            "INSERT INTO context_summaries (id, session_id, summary, compressed_at, message_count_before, message_count_after, trigger,anchor_message_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,?8)",
            params![
                summary_id,
                session_id,
                summary,
                now,
                old_messages.len() as i32,
                messages.len() as i32,
                "auto_token_threshold",
                old_messages.last().unwrap().0,
            ],
        )
        .map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE sessions SET context_version = context_version + 1, last_compressed_at = ?1 WHERE id = ?2",
            params![now, session_id],
        )
        .map_err(|e| e.to_string())?;

        // The branch anchor owns the live cutoff. Do not rewrite original
        // message/attachment/protocol metadata with global compression flags.
        tx.commit().map_err(|e| e.to_string())?;
    }

    eprintln!(
        "[AutoCompress] Session {} compressed: {} total tokens → summary stored ({} old msgs marked compressed)",
        session_id, total_tokens, old_messages.len()
    );
    if let Some(app) = app {
        crate::commands::agent_event::emit_agent_event(
            app,
            session_id,
            AgentEvent::ContextCompressed {
                session_id: session_id.to_string(),
                turn_id: summary_id.clone(),
                before_tokens: total_tokens,
                after_tokens: estimate_tokens(&summary),
                summary_id: Some(summary_id),
                includes_task_facts,
            },
        );
    }

    Ok(Some(summary))
}

pub(crate) fn live_context_compaction_budget(
    agent_config: &crate::agent::AgentConfig,
    budget: ForegroundContextBudget,
) -> Result<(usize, usize), String> {
    let threshold = (usable_context_tokens(agent_config, budget)?.saturating_mul(70) / 100).max(1);
    // A fixed 2048-token floor can exceed a small model's entire available
    // window. Keep the recent-turn allowance proportional to this binding.
    Ok((threshold, (threshold / 2).max(1)))
}

fn usable_context_tokens(
    agent_config: &crate::agent::AgentConfig,
    budget: ForegroundContextBudget,
) -> Result<usize, String> {
    let system_tokens = estimate_system_prompt_tokens(agent_config, budget.estimated_tool_count);
    let reserved_tokens = system_tokens.saturating_add(budget.max_output_tokens);
    budget.context_window_tokens.checked_sub(reserved_tokens)
        .filter(|available| *available > 0)
        .ok_or_else(|| format!(
            "Configured output budget ({}) and system prompt leave no room in the {} token context window",
            budget.max_output_tokens, budget.context_window_tokens
        ))
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, AppState>,
    app: AppHandle,
    req: SendMessageRequest,
) -> Result<Message, String> {
    let id = req
        .client_message_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    send_message_impl(
        &state,
        Some(&app),
        req,
        None,
        ForegroundUserTurn::Append,
        None,
        Some(id.clone()),
        None,
    )
    .await
}

/// Dev HTTP is an adapter, not a second agent runtime.  It deliberately uses
/// the same foreground turn pipeline as Tauri, with durable events written to
/// the development event store instead of a window emitter.
pub(crate) async fn send_message_from_dev_http(
    state: &AppState,
    req: SendMessageRequest,
) -> Result<Message, String> {
    let id = req
        .client_message_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    send_message_impl(
        state,
        None,
        req,
        None,
        ForegroundUserTurn::Append,
        None,
        Some(id),
        None,
    )
    .await
}

/// Deliver one durable automation follow-up through the same Main-Agent turn
/// pipeline as the visible chat. The caller supplies the pre-reserved reply id
/// so a process interruption can be reconciled without executing the prompt a
/// second time. No synthetic user message is persisted; `ForegroundRunStore`
/// keeps the reply attached to the session's current visible leaf.
pub(crate) async fn run_supervised_follow_up(
    state: &AppState,
    app: &AppHandle,
    session_id: String,
    content: String,
    reply_id: String,
) -> Result<Message, String> {
    send_message_impl(
        state,
        Some(app),
        SendMessageRequest {
            session_id,
            role: "user".to_string(),
            content,
            text_attachments: Vec::new(),
            personality: None,
            preferences: Some(supervised_follow_up_memory_defaults()),
            thinking_effort: None,
            model_override: None,
            fast_mode: None,
            client_message_id: None,
            web_search_setup: None,
        },
        None,
        ForegroundUserTurn::Preserve,
        None,
        None,
        Some(reply_id),
    )
    .await
}

/// Result of an internal follow-up whose caller supplied an atomic admission
/// guard. `Skipped` is a normal policy outcome: no provisional reply, task run,
/// or model invocation was created.
#[derive(Debug)]
pub(crate) enum SupervisedFollowUpOutcome {
    Completed(Message),
    Skipped,
}

/// Execute a supervised follow-up only if its caller-owned admission guard
/// approves inside the foreground reservation transaction. The guard is
/// intentionally opaque here, keeping the Main-Agent execution module free of
/// automation, queue, and policy knowledge.
pub(crate) async fn run_supervised_follow_up_with_admission(
    state: &AppState,
    app: &AppHandle,
    session_id: String,
    content: String,
    reply_id: String,
    admission: ForegroundRunAdmissionGuard,
) -> Result<SupervisedFollowUpOutcome, String> {
    run_supervised_follow_up_with_tool_mode(
        state,
        app,
        session_id,
        content,
        reply_id,
        admission,
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard,
    )
    .await
}

/// Deliver a reviewed, read-only delegated result through the same durable
/// Main-Agent turn seam as every other foreground reply.  Its capability
/// surface is intentionally restricted to acknowledging this one delivery;
/// background delivery can never inherit file, desktop, MCP, automation, or
/// delegation-issuance tools.
pub(crate) async fn run_reviewed_delivery_follow_up_with_admission(
    state: &AppState,
    app: &AppHandle,
    session_id: String,
    content: String,
    reply_id: String,
    delivery_id: String,
    admission: ForegroundRunAdmissionGuard,
) -> Result<SupervisedFollowUpOutcome, String> {
    run_supervised_follow_up_with_tool_mode(
        state,
        app,
        session_id,
        content,
        reply_id,
        admission,
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::ReviewedDeliverySummary {
            delivery_id,
        },
    )
    .await
}

fn supervised_follow_up_memory_defaults() -> PreferencesPayload {
    // Before the renderer migrates legacy settings, a scheduled task cannot
    // know the user's current WebView choice. Once set, host controls win.
    PreferencesPayload {
        use_long_term_memory: Some(false),
        evolution_enabled: Some(false),
        ..PreferencesPayload::default()
    }
}

async fn run_supervised_follow_up_with_tool_mode(
    state: &AppState,
    app: &AppHandle,
    session_id: String,
    content: String,
    reply_id: String,
    admission: ForegroundRunAdmissionGuard,
    tool_mode: crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode,
) -> Result<SupervisedFollowUpOutcome, String> {
    match send_message_impl_with_admission(
        state,
        Some(app),
        SendMessageRequest {
            session_id,
            role: "user".to_string(),
            content,
            text_attachments: Vec::new(),
            personality: None,
            preferences: Some(supervised_follow_up_memory_defaults()),
            thinking_effort: None,
            model_override: None,
            fast_mode: None,
            client_message_id: None,
            web_search_setup: None,
        },
        None,
        ForegroundUserTurn::Preserve,
        None,
        None,
        Some(reply_id),
        Some(admission),
        tool_mode,
        false,
    )
    .await?
    {
        ForegroundMessageDispatch::Completed(message) => {
            Ok(SupervisedFollowUpOutcome::Completed(message))
        }
        ForegroundMessageDispatch::Skipped => Ok(SupervisedFollowUpOutcome::Skipped),
    }
}

enum ForegroundMessageDispatch {
    Completed(Message),
    Skipped,
}

fn always_admit_foreground_run(
    _: &rusqlite::Transaction<'_>,
) -> Result<crate::commands::foreground_run_store::ForegroundRunAdmission, String> {
    Ok(ForegroundRunAdmission::Start)
}

/// Bind a session to the first explicitly resolved provider/model. A later
/// mismatch is a user-visible session boundary, never an implicit failover.
fn bind_session_provider(
    state: &AppState,
    session_id: &str,
    provider: &str,
    model: &str,
    now: i64,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    bind_session_provider_in_conn(&conn, session_id, provider, model, now)
}

fn bind_session_provider_in_conn(
    conn: &rusqlite::Connection,
    session_id: &str,
    provider: &str,
    model: &str,
    now: i64,
) -> Result<(), String> {
    if provider.trim().is_empty() || model.trim().is_empty() {
        return Err(
            "Provider and model must be configured before starting an agent session".to_string(),
        );
    }

    // Always overwrite the binding so that model changes in Settings take effect
    // for the current session without requiring a restart.
    conn.execute(
        "UPDATE sessions SET agent_provider = ?1, agent_model = ?2, updated_at = ?3 WHERE id = ?4",
        params![provider, model, now, session_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Execute one bounded agent slice.  Public entry points decide how a slice is
/// initiated; the runner itself never becomes a background task scheduler.
async fn send_message_impl(
    state: &AppState,
    app: Option<&AppHandle>,
    req: SendMessageRequest,
    continuation_goal: Option<String>,
    user_turn: ForegroundUserTurn,
    history_before_created_at: Option<i64>,
    // `user_message_id`: the ID of the user message being replied to.
    // Normal send: the auto-inserted user message's ID (`id` above).
    // Edit-and-resend: the existing user message ID (passed from caller).
    user_message_id: Option<String>,
    // Internal supervised follow-ups reserve this before dispatch so a crash
    // can be reconciled without replaying a potentially side-effecting turn.
    reply_id: Option<String>,
) -> Result<Message, String> {
    match send_message_impl_with_admission(
        state,
        app,
        req,
        continuation_goal,
        user_turn,
        history_before_created_at,
        user_message_id,
        reply_id,
        None,
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard,
        false,
    )
    .await?
    {
        ForegroundMessageDispatch::Completed(message) => Ok(message),
        ForegroundMessageDispatch::Skipped => {
            Err("unconditional foreground message was unexpectedly skipped".to_string())
        }
    }
}

async fn send_message_impl_with_admission(
    state: &AppState,
    app: Option<&AppHandle>,
    req: SendMessageRequest,
    continuation_goal: Option<String>,
    user_turn: ForegroundUserTurn,
    history_before_created_at: Option<i64>,
    user_message_id: Option<String>,
    reply_id: Option<String>,
    admission: Option<ForegroundRunAdmissionGuard>,
    tool_mode: crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode,
    explicit_continuation: bool,
) -> Result<ForegroundMessageDispatch, String> {
    if user_turn != ForegroundUserTurn::Replace {
        foreground_text_attachments::validate_turn(&req.role, &req.content, &req.text_attachments)?;
    }
    // The chat parser can carry a short-lived Web Search setup envelope so a
    // user never has to paste a credential into the actual conversation.  It
    // must be handled before the turn starts: neither the key nor the setup
    // instruction belongs in durable messages, model context, or telemetry.
    if let Some(setup) = req.web_search_setup.as_ref() {
        let app = app.ok_or_else(|| "联网搜索配置只能在桌面应用中保存。".to_string())?;
        crate::commands::web_search::configure_impl(
            state,
            app,
            crate::commands::web_search::ConfigureWebSearchRequest {
                provider: setup.provider.clone(),
                api_key: setup.api_key.clone(),
                endpoint: setup.endpoint.clone(),
            },
        )?;
    }

    let (run_permit, cancellation) = state.steering.try_start_running_run(&req.session_id)?;
    let session_id = req.session_id.clone();
    let dispatch = send_message_after_run_admission(
        state,
        app,
        req,
        continuation_goal,
        user_turn,
        history_before_created_at,
        user_message_id,
        reply_id,
        admission,
        tool_mode,
        explicit_continuation,
        None,
        cancellation,
    )
    .await;
    // The foreground permit is the session's mutual-exclusion boundary. Drop
    // it before waking a deferred follow-up so that retry cannot immediately
    // observe the same session as busy again.
    drop(run_permit);
    if let Some(app) = app {
        state
            .foreground_automation_pump
            .wake_after_session_release(app.clone(), &session_id);
    }
    dispatch
}

fn complete_unavailable_foreground_reply(
    store: &ForegroundRunStore,
    lifecycle: &ForegroundLifecycleControl,
    run: &crate::commands::foreground_run_store::ForegroundRun,
    goal: &str,
    content: &str,
) -> Result<Message, String> {
    let reply = store.complete_model_unavailable(run, goal, content)?;
    crate::commands::foreground_turn_coordinator::commit_foreground_reply_events(
        lifecycle,
        run,
        Some(reply.content.as_str()),
    )?;
    Ok(reply)
}

/// Execute the durable foreground slice after its session execution slot has
/// been acquired. The outer seam owns the permit lifetime so every success,
/// skip, and error path releases it before considering a deferred follow-up.
async fn send_message_after_run_admission(
    state: &AppState,
    app: Option<&AppHandle>,
    mut req: SendMessageRequest,
    continuation_goal: Option<String>,
    user_turn: ForegroundUserTurn,
    history_before_created_at: Option<i64>,
    user_message_id: Option<String>,
    reply_id: Option<String>,
    admission: Option<ForegroundRunAdmissionGuard>,
    tool_mode: crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode,
    explicit_continuation: bool,
    confirmed_output: Option<crate::commands::foreground_turn_coordinator::ConfirmedToolOutput>,
    cancellation: ToolCancellation,
) -> Result<ForegroundMessageDispatch, String> {
    let now = Utc::now().timestamp();
    let is_task_continuation = continuation_goal.is_some();
    let notify_chat_reply =
        req.role == "user" && (user_turn != ForegroundUserTurn::Preserve || is_task_continuation);
    // Normal send: caller (send_message) supplies `user_message_id`, which becomes
    // both the persisted user message id and the assistant reply's parent_id.
    // Continuations / edit-and-resend also supply it from outside. If absent
    // (rare — e.g. internal continuation flows), generate a fresh id so the
    // assistant reply still points at the freshly inserted user message.
    let id = user_message_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    // Allocate the assistant message ID before the loop so its durable event
    // journal and eventual task_run share one stable run identifier.
    let reply_id = reply_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let session_id = req.session_id.clone();
    // Create Tauri event emitter for real-time frontend updates
    let transport_emitter: Arc<dyn AgentEventEmitter> = match app {
        Some(app) => Arc::new(TauriEventEmitter::new(
            app.clone(),
            state.dev_event_store.clone(),
        )),
        None => state
            .dev_event_store
            .clone()
            .map(|store| store as Arc<dyn AgentEventEmitter>)
            .unwrap_or_else(|| Arc::new(crate::agent::event::NullEventEmitter)),
    };
    let lifecycle_control = Arc::new(ForegroundLifecycleControl::new(
        transport_emitter,
        state.db.clone(),
        reply_id.clone(),
    ));
    let run_store = ForegroundRunStore::new(state.db.clone());
    let run_store = if notify_chat_reply {
        run_store.track_chat_reply(cancellation.clone())
    } else {
        run_store
    };
    let admission = admission
        .unwrap_or_else(|| Box::new(always_admit_foreground_run) as ForegroundRunAdmissionGuard);
    let model_factory = ForegroundModelFactory::new(app, state);
    let (prepared_continuation_model, admission) = if explicit_continuation {
        // Preparation does not bind the session or dispatch inference. Keep
        // the last resumable leaf available if configuration is still down.
        let model = model_factory
            .prepare_explicit_continuation(ForegroundModelRequest {
                session_id: &session_id,
                requested_thinking_effort: req.thinking_effort.as_deref(),
                model_override: req.model_override.as_deref(),
                fast_mode: req.fast_mode,
                now,
            })
            .map_err(|_| "模型暂时不可用。请检查模型设置，恢复连接后返回此任务继续。".to_owned())?;
        let identity = model.identity.clone();
        let binding_session = session_id.clone();
        let admission: ForegroundRunAdmissionGuard = Box::new(move |tx| {
            let decision = admission(tx)?;
            if decision == ForegroundRunAdmission::Continue {
                bind_model_identity_in_conn(tx, &binding_session, &identity, now)
                    .map_err(|error| error.to_string())?;
            }
            Ok(decision)
        });
        (Some(model), admission)
    } else {
        (None, admission)
    };
    let goal = continuation_goal.unwrap_or_else(|| req.content.clone());
    let foreground_run = match run_store.begin_with_admission(
        BeginForegroundTurn {
            session_id: session_id.clone(),
            user_message_id: id.clone(),
            reply_id: reply_id.clone(),
            role: req.role.clone(),
            content: goal.clone(),
            text_attachments: req.text_attachments.clone(),
            user_turn,
            now,
        },
        admission,
    )? {
        ForegroundRunBeginResult::Started(run) => run,
        ForegroundRunBeginResult::Skipped => return Ok(ForegroundMessageDispatch::Skipped),
    };
    if prepared_continuation_model.is_some() {
        crate::llm::invalidate_foreground_websocket_for_app(app, &session_id);
    }
    // The admitted transaction is authoritative for edit attachments, not a
    // pre-admission read or any new data supplied by the caller.
    req.text_attachments = foreground_run.text_attachments.clone();
    if is_task_continuation {
        if let Some(app) = app {
            let _ = app.emit("angelbot:automations-updated", ());
        }
    }
    // The durable reservation precedes context preparation and normal model
    // resolution. Any later error must promote that one known provisional
    // reply rather than leaving a hidden "running" turn in the active branch.
    let recovery_store = run_store.clone();
    let recovery_run = foreground_run.clone();
    let result = async {

    let agent_config =
        crate::commands::foreground_context_assembler::ForegroundContextAssembler::load_config(state, &req, &goal)?;
    // Bind once before preparation: summary inference, budget and execution
    // must use the same model even if settings change during this turn.
    let model_request = ForegroundModelRequest {
        session_id: &session_id,
        requested_thinking_effort: req.thinking_effort.as_deref(),
                model_override: req.model_override.as_deref(),
                fast_mode: req.fast_mode,
        now,
    };
    let append = user_turn == ForegroundUserTurn::Append
        && req.role == "user"
        && matches!(&tool_mode, crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard);
    let (resolved_model, plan_append) = match if let Some(model) = prepared_continuation_model {
        Ok((model, false))
    } else if append {
        model_factory.resolve_for_turn(model_request, true)
    } else {
        model_factory.resolve(model_request).map(|model| (model, false))
    } {
        Ok(model) => model,
        Err(error) => {
            let Some(content) = error.provider_unavailable_message() else {
                return Err(error.to_string());
            };
            // One durable reply owns both the explanation and task state.
            return complete_unavailable_foreground_reply(&run_store, &lifecycle_control, &foreground_run, &goal, content);
        }
    };
    // Workspace creation owns the stable Main-conversation title. Never send
    // user content to an unrelated provider for background title generation.
    // 1.6. Prepare the complete foreground context through one deep seam.
    // This preserves compaction, native history filtering, workspace expansion,
    // skill guidance, and bounded Attention projection in a single module.
    let context_request = crate::commands::foreground_context_assembler::ForegroundContextRequest {
                state: &state,
                app,
                provider: resolved_model.provider.as_ref(),
                agent_config,
                request: &req,
                admitted_user_message_id: foreground_run.parent_message_id.as_deref(),
                summary_delivery_id: match &tool_mode {
                    crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard => None,
                    crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::ReviewedDeliverySummary {delivery_id} => Some(delivery_id.as_str()),
                },
                history_before_created_at: history_before_created_at.unwrap_or(foreground_run.history_before_created_at),
                budget: crate::commands::foreground_context_assembler::ForegroundContextBudget {
                    context_window_tokens: resolved_model.context_window_tokens,
                    max_output_tokens: resolved_model.max_output_tokens,
                    estimated_tool_count: match &tool_mode {
                        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard => ESTIMATED_TOOL_COUNT,
                        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::ReviewedDeliverySummary { .. } => 1,
                    },
                },
            };
    use crate::commands::foreground_context_assembler::ForegroundContextAssembler;
    let prepared_context = if plan_append {
        ForegroundContextAssembler::prepare_plan_append(context_request).await?
    } else {
        ForegroundContextAssembler::prepare(context_request).await?
    };
    // Only an interactive user turn receives an issuance identity and
    // app-managed sandbox capability. A reviewed delivery summary gets its
    // own one-tool surface later and must never prepare these credentials or
    // paths, even transiently.
    let (delegation_identity, sandbox_root, delegated_model_binding) = match &tool_mode {
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard => {
            let delegation_identity = {
                let conn = state.db.lock().map_err(|error| error.to_string())?;
                crate::commands::file::resolve_delegation_workspace_root(&conn, &session_id)?
                    .map(|work_dir| {
                        crate::agent::delegate_work::ForegroundRunIdentity::prepare(
                            &conn,
                            &session_id,
                            &reply_id,
                            work_dir,
                        )
                    })
                    .transpose()?
            };
            // Delegated sandboxes are app-managed resources, never children
            // of the user's canonical workspace. The worker receives only the
            // provider's opaque capability; cleanup resolves this root through
            // its manifest.
            let sandbox_root =
                crate::commands::foreground_tool_surface::delegated_sandbox_root(state)?;
            let model = resolved_model.identity.model.clone();
            let delegated_model_binding =
                crate::agent::delegated_model_binding::DelegatedModelBindingRequest::new(
                    resolved_model.identity.provider_profile_ref.clone(),
                    format!("model:{model}"),
                    resolved_model.identity.credential_handle_ref.clone(),
                    1,
                )
                .map_err(|_| "resolved model identity is invalid".to_string())?;
            (
                delegation_identity,
                Some(sandbox_root),
                Some(delegated_model_binding),
            )
        }
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::ReviewedDeliverySummary { .. } => {
            (None, None, None)
        }
    };
    let evolution_enabled = matches!(
            &tool_mode,
            crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard
        ) && prepared_context.agent_config.preferences.evolution_enabled
            && prepared_context.agent_config.preferences.use_long_term_memory;
    let after_completion = crate::commands::memory::automatic_evolution_after_completion(
        state.db.clone(), &req.session_id, evolution_enabled, || {
        let config = crate::commands::foreground_model_factory::resolve_model_config(app).ok()?;
        let config = crate::commands::foreground_model_factory::apply_model_override(
            config, req.model_override.as_deref()
        ).ok()?;
        resolved_model.completion_review_provider(&config, |current| {
            crate::llm::create_provider_for_app(current, app)
        })
    })?;

    crate::commands::foreground_turn_coordinator::ForegroundTurnCoordinator::new(
        state,
        app,
        lifecycle_control.clone(),
        run_store,
    )
    .run(
        crate::commands::foreground_turn_coordinator::ForegroundTurnInput {
            request: req,
            goal,
            session_id: session_id.clone(),
            message_id: reply_id.clone(),
            reply_id: reply_id.clone(),
            prepared_context,
            resolved_model,
            foreground_run,
            delegation_identity,
            sandbox_root,
            delegated_model_binding,
            tool_mode,
            after_completion,
            confirmed_output,
            cancellation,
        },
    )
    .await
    }
    .await;
    let dispatch = match result {
        Ok(message) => {
            if notify_chat_reply {
                if let Some(app) = app {
                    crate::commands::chat_reply_notification::notify_saved_reply(
                        state, app, &message,
                    );
                }
            }
            Ok(ForegroundMessageDispatch::Completed(message))
        }
        Err(error) => {
            // Only a newly promoted provisional reply needs a notification.
            // The coordinator may already have saved and notified this turn.
            if let Ok(content) = recovery_store.mark_needs_attention(&recovery_run) {
                if let Err(notification_error) =
                    crate::commands::foreground_turn_coordinator::commit_foreground_reply_events(
                        &lifecycle_control,
                        &recovery_run,
                        Some(&content),
                    )
                {
                    eprintln!("[ForegroundTurn] {notification_error}");
                }
            }
            Err(error)
        }
    };
    if is_task_continuation {
        let synced = crate::commands::automation::sync_agent_automation_continuation(
            state,
            &session_id,
            &reply_id,
            Utc::now().timestamp(),
        );
        if let Some(app) = app {
            let _ = app.emit("angelbot:automations-updated", ());
        }
        if synced.is_err() && dispatch.is_ok() {
            return Err(
                "执行结果已记录，但自动化回执未同步。请刷新检查，不要重复执行已完成操作。".into(),
            );
        }
    }
    dispatch
}

/// Return the active persisted execution policy for the Settings UI.
#[tauri::command]
pub fn get_agent_execution_permission(state: State<AppState>) -> Result<String, String> {
    agent_execution_permission(&state)
}

/// Persist a user-selected execution policy.  The value is validated here so
/// both Tauri IPC and Dev HTTP share the same fail-closed contract.
#[tauri::command]
pub fn set_agent_execution_permission(
    state: State<AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Json(args) = request.body() else {
        return Err("Execution permission must be supplied as JSON.".to_string());
    };
    set_agent_execution_permission_from_payload(&state, args)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionPermissionRequest {
    permission: String,
    #[serde(
        default,
        alias = "expires_at",
        deserialize_with = "present_permission_field"
    )]
    expires_at: Option<i64>,
    #[serde(default, deserialize_with = "present_permission_field")]
    permanent: Option<bool>,
}

fn present_permission_field<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

pub(crate) fn set_agent_execution_permission_from_payload(
    state: &AppState,
    args: &serde_json::Value,
) -> Result<String, String> {
    let request =
        ExecutionPermissionRequest::deserialize(args).map_err(|error| error.to_string())?;
    set_agent_execution_permission_impl_with_expiry(
        state,
        &request.permission,
        request.expires_at,
        request.permanent,
    )
}

pub(crate) fn set_agent_execution_permission_impl(
    state: &AppState,
    permission: &str,
) -> Result<String, String> {
    set_agent_execution_permission_impl_with_expiry(state, permission, None, Some(true))
}

fn set_agent_execution_permission_impl_with_expiry(
    state: &AppState,
    permission: &str,
    expires_at: Option<i64>,
    permanent: Option<bool>,
) -> Result<String, String> {
    let permission = normalize_agent_execution_permission(permission)?;
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let now = Utc::now().timestamp();
    match (permanent, expires_at) {
        (Some(true), Some(_)) => {
            return Err("Permanent execution permission cannot include an expiry.".to_string());
        }
        (Some(false), None) => {
            return Err("Temporary execution permission requires an expiry.".to_string());
        }
        (_, Some(expiry)) if expiry <= now => {
            return Err("Execution permission expiry must be in the future.".to_string());
        }
        _ => {}
    }
    tx.execute(
        "INSERT INTO agent_permission_grants (scope, permission, expires_at, updated_at)
         VALUES ('global', ?1, ?2, ?3)
         ON CONFLICT(scope) DO UPDATE SET permission=excluded.permission,
           expires_at=excluded.expires_at, updated_at=excluded.updated_at",
        params![permission, expires_at, now],
    )
    .map_err(|e| e.to_string())?;
    // The legacy setting cannot represent a temporary grant. A backup or
    // install reading only that setting must never inherit permanent access.
    let legacy_permission = if expires_at.is_some() {
        "ask"
    } else {
        permission
    };
    crate::settings_cache::write_setting(
        &tx,
        AGENT_EXECUTION_PERMISSION_KEY,
        legacy_permission,
        now,
    )?;
    tx.commit().map_err(|error| error.to_string())?;
    crate::settings_cache::cache_setting(
        &state.cached_settings,
        AGENT_EXECUTION_PERMISSION_KEY,
        legacy_permission,
    );
    Ok(permission.to_string())
}

#[tauri::command]
pub fn get_agent_execution_permission_expiry(
    state: State<AppState>,
) -> Result<Option<i64>, String> {
    agent_execution_permission_expiry(&state)
}

pub(crate) fn agent_execution_permission_expiry(state: &AppState) -> Result<Option<i64>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT expires_at FROM agent_permission_grants WHERE scope = 'global'",
        [],
        |row| row.get::<_, Option<i64>>(0),
    )
    .optional()
    .map_err(|error| error.to_string())
    .map(|value| value.flatten())
}

#[tauri::command]
pub async fn resolve_agent_confirmation(
    app: AppHandle,
    req: InteractiveContinuation<ResolveAgentConfirmationRequest>,
) -> Result<ToolResultInfo, String> {
    // Approval may call a slow UIA provider or external tool. Reuse the same
    // blocking-task boundary as preflight rather than freezing Tauri's UI.
    let blocking_app = app.clone();
    let blocking_req = req.request.clone();
    let execution = tauri::async_runtime::spawn_blocking(move || {
        let state = blocking_app.state::<AppState>();
        let pump = state.foreground_automation_pump.clone();
        let release_app = blocking_app.clone();
        let session_id = blocking_req.session_id.clone();
        resolve_confirmation_execution_with_app(
            &state,
            Some(&blocking_app),
            blocking_req,
            move || {
                pump.wake_after_session_release(release_app, &session_id);
            },
        )
    })
    .await
    .map_err(|_| {
        "Confirmation task was interrupted; inspect the target before continuing".to_string()
    })??;
    let state = app.state::<AppState>();
    complete_confirmation_execution(&state, Some(&app), req.request, execution, req.interaction)
        .await
}

/// Resolve file references inserted by the workspace panel into the actual
/// model request. The durable user message keeps the compact marker, while the
/// Agent receives bounded file contents from the session's write sandbox.
pub(crate) fn expand_workspace_file_references(
    state: &crate::AppState,
    session_id: &str,
    content: &str,
) -> String {
    const PREFIX: &str = "[引用文件: ";
    const SUFFIX: &str = "]";
    const MAX_REFERENCE_CHARS: usize = 16_000;
    let Ok(work_dir) = crate::commands::file::resolve_work_dir(state, Some(session_id)) else {
        return content.to_string();
    };
    content.lines().map(|line| {
        let Some(path) = line.trim().strip_prefix(PREFIX).and_then(|value| value.strip_suffix(SUFFIX)) else {
            return line.to_string();
        };
        let path = path.trim();
        let resolved = crate::commands::file::resolve_and_validate(&work_dir, std::path::Path::new(path), true);
        match resolved.and_then(|target| std::fs::read_to_string(target).map_err(|error| crate::commands::file::FileReadError::Io(error))) {
            Ok(file_content) => format!("<referenced_file path=\"{path}\">\n{}\n</referenced_file>", file_content.chars().take(MAX_REFERENCE_CHARS).collect::<String>()),
            Err(error) => format!("<referenced_file path=\"{path}\" unavailable=\"true\">{error}</referenced_file>"),
        }
    }).collect::<Vec<_>>().join("\n")
}

/// Start a fresh, bounded slice from persisted task facts after an explicit
/// user action.  It never resumes a hidden stack or replays side effects.
#[tauri::command]
pub async fn continue_agent_task(
    state: State<'_, AppState>,
    app: AppHandle,
    req: ContinueAgentTaskInput,
) -> Result<Message, String> {
    continue_agent_task_from_input(&state, Some(&app), req).await
}

pub(crate) async fn continue_agent_task_from_input(
    state: &AppState,
    app: Option<&AppHandle>,
    input: ContinueAgentTaskInput,
) -> Result<Message, String> {
    if input.results_only {
        results_reply::answer(state, app, input.continuation).await
    } else {
        continue_agent_task_impl(state, app, input.continuation).await
    }
}

fn task_continuation_request(
    session_id: String,
    content: String,
    interaction: ForegroundInteractionPayload,
) -> SendMessageRequest {
    SendMessageRequest {
        session_id,
        role: "user".into(),
        content,
        text_attachments: Vec::new(),
        personality: interaction.personality,
        preferences: interaction.preferences,
        thinking_effort: interaction.thinking_effort,
        model_override: interaction.model_override,
        fast_mode: interaction.fast_mode,
        client_message_id: None,
        web_search_setup: None,
    }
}

pub(crate) async fn continue_agent_task_impl(
    state: &AppState,
    app: Option<&AppHandle>,
    req: impl Into<InteractiveContinuation<ContinueAgentTaskRequest>>,
) -> Result<Message, String> {
    let InteractiveContinuation {
        request: req,
        interaction,
    } = req.into();
    let continuation = prepare_task_continuation(state, &req.session_id, &req.message_id)?;
    let reply_id = Uuid::new_v4().to_string();
    let admission = task_continuation_admission(
        state,
        &req.session_id,
        &req.message_id,
        &reply_id,
        TaskContinuationKind::Explicit,
        None,
    )?;
    match send_message_impl_with_admission(
        state,
        app,
        task_continuation_request(req.session_id, continuation.content, interaction),
        Some(continuation.goal),
        ForegroundUserTurn::Preserve,
        None,
        None,
        Some(reply_id),
        Some(admission),
        crate::commands::foreground_turn_coordinator::ForegroundTurnToolMode::Standard,
        true,
    )
    .await?
    {
        ForegroundMessageDispatch::Completed(message) => Ok(message),
        ForegroundMessageDispatch::Skipped => Err("任务未继续，请重新检查当前状态。".into()),
    }
}

#[tauri::command]
pub async fn cancel_agent_task(
    state: State<'_, AppState>,
    app: AppHandle,
    req: CancelAgentTaskRequest,
) -> Result<(), String> {
    let result = cancel_agent_task_impl(&state, &req.session_id, &req.message_id);
    if !state.steering.has_active_run(&req.session_id)? {
        state
            .foreground_automation_pump
            .wake_after_session_release(app, &req.session_id);
    }
    result
}

#[tauri::command]
pub fn get_messages(state: State<AppState>, session_id: String) -> Result<Vec<Message>, String> {
    // Tauri and the development adapter share the same durable projection,
    // including hidden-run filtering and explicit text snapshots.
    ForegroundRunStore::new(state.db.clone()).project_session(&session_id)
}

#[tauri::command]
pub fn delete_message(
    state: State<AppState>,
    app: AppHandle,
    message_id: String,
) -> Result<(), String> {
    delete_message_impl(&state, Some(&app), &message_id)?;
    super::chat_reply_notification::announce_chat_replies_update(&app);
    Ok(())
}

// UI disabling is only a convenience. Hold the existing session slot across
// each history mutation so another transport cannot alter an active run's input.
fn mutate_idle_message(
    state: &AppState,
    app: Option<&AppHandle>,
    message_id: &str,
    mutation: impl FnOnce(&Transaction<'_>, &str) -> Result<(), String>,
) -> Result<(), String> {
    let session_id: String = state
        .db
        .lock()
        .map_err(|e| e.to_string())?
        .query_row(
            "SELECT session_id FROM messages WHERE id=?1",
            [message_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())?;
    let permit = state.steering.try_start_run(&session_id)?;
    let result = (|| {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id=?1 AND session_id=?2)",
                params![message_id, &session_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !exists {
            return Err("Message not found".into());
        }
        mutation(&tx, &session_id)?;
        tx.commit().map_err(|e| e.to_string())
    })();
    drop(permit);
    if let Some(app) = app {
        state
            .foreground_automation_pump
            .wake_after_session_release(app.clone(), &session_id);
    }
    result
}

pub(crate) fn delete_message_impl(
    state: &AppState,
    app: Option<&AppHandle>,
    message_id: &str,
) -> Result<(), String> {
    mutate_idle_message(state, app, message_id, |tx, session_id| {
        crate::commands::foreground_run_store::prune_message_branch_in_tx(
            tx, session_id, message_id, false,
        )
    })
}

#[tauri::command]
pub fn update_message_content(
    state: State<AppState>,
    app: AppHandle,
    message_id: String,
    content: String,
) -> Result<(), String> {
    update_message_content_impl(&state, Some(&app), &message_id, &content)
}

pub(crate) fn update_message_content_impl(
    state: &AppState,
    app: Option<&AppHandle>,
    message_id: &str,
    content: &str,
) -> Result<(), String> {
    mutate_idle_message(state, app, message_id, |tx, session_id| {
        tx.execute(
            "UPDATE messages SET content=?1 WHERE id=?2 AND session_id=?3",
            params![content, message_id, session_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Edit a user message and resend — discards all messages after it permanently.
///
/// When a user edits a message and resends, the entire subtree rooted at that
/// message (the edited message and all its descendants) is hard-deleted, then a
/// fresh user message is inserted and an AI response is generated.
///
/// This is the simplest and safest semantic: "start over from here" means the
/// old branch is gone, not hidden. No is_deleted, no orphan parent_id chains.
#[tauri::command]
pub async fn edit_and_resend_message(
    state: State<'_, AppState>,
    app: AppHandle,
    req: EditAndResendMessageRequest,
) -> Result<Message, String> {
    edit_and_resend_message_impl(&state, Some(&app), req).await
}

pub(crate) async fn edit_and_resend_message_impl(
    state: &AppState,
    app: Option<&AppHandle>,
    req: EditAndResendMessageRequest,
) -> Result<Message, String> {
    let content = req.content.trim().to_string();
    // Session admission precedes all mutations. The run store replaces the
    // original branch and reserves its reply in one SQLite transaction.
    send_message_impl(
        state,
        app,
        SendMessageRequest {
            session_id: req.session_id,
            role: "user".to_string(),
            content,
            text_attachments: Vec::new(),
            personality: req.personality,
            preferences: req.preferences,
            thinking_effort: req.thinking_effort,
            model_override: req.model_override,
            fast_mode: req.fast_mode,
            client_message_id: None,
            web_search_setup: None,
        },
        None,
        ForegroundUserTurn::Replace,
        None,
        // The frontend has already rendered this user turn optimistically.
        // Reinsert it under the same durable ID after pruning its old branch;
        // otherwise a refresh replaces the visible row with a different ID and
        // can briefly (or permanently after an overlapping reload) drop the
        // edited turn from the active transcript.
        Some(req.message_id),
        None,
    )
    .await
}

// ─── AgentConfig builder ──────────────────────────────────────────────────────

/// Decode the explicit presentation settings without reading tools, profile,
/// or memory. Both a complete Main turn and a scoped answer use these choices.
pub(crate) fn foreground_interaction_style(
    personality: Option<&PersonalityPayload>,
    requested_preferences: Option<&PreferencesPayload>,
) -> Result<AgentConfig, String> {
    // ── Build personality traits ─────────────────────────────────────────────
    let traits = if let Some(t) = personality.and_then(|p| p.traits.as_ref()) {
        PersonalityTraits {
            tone: t.tone,
            verbosity: t.verbosity,
            formality: t.formality,
            humor: t.humor,
            dependence: t.dependence,
            intimacy: t.intimacy,
            patience: t.patience,
        }
    } else {
        PersonalityTraits::default()
    };

    // ── Build persona metadata ───────────────────────────────────────────────
    let (persona_name, persona_description, persona_greeting) = if let Some(p) = personality {
        (
            p.name.clone().unwrap_or_default(),
            p.description.clone().unwrap_or_default(),
            p.greeting.clone().unwrap_or_default(),
        )
    } else {
        (String::new(), String::new(), String::new())
    };

    let persona_supplement = personality
        .and_then(|p| p.supplement.as_deref())
        .unwrap_or_default()
        .trim()
        .to_owned();
    if persona_supplement.chars().count() > 4096 {
        return Err("人设补充不能超过 4096 字，请先精简后再发送。".to_owned());
    }

    // ── Build user preferences ───────────────────────────────────────────────
    let preferences = if let Some(p) = requested_preferences {
        UserPreferences {
            response_length: p.response_length.clone().unwrap_or_default(),
            response_language: p
                .response_language
                .clone()
                .unwrap_or_else(|| "auto".to_string()),
            use_long_term_memory: p.use_long_term_memory.unwrap_or(true),
            interests: p.interests.clone().unwrap_or_default(),
            avoid_topics: p.avoid_topics.clone().unwrap_or_default(),
            disliked_words: p.disliked_words.clone().unwrap_or_default(),
            pet_peeves: p.pet_peeves.clone().unwrap_or_default(),
            evolution_enabled: p.evolution_enabled.unwrap_or(true),
        }
    } else {
        UserPreferences::default()
    };

    Ok(AgentConfig {
        persona_name,
        persona_description,
        persona_greeting,
        persona_supplement,
        interaction_habits: personality
            .and_then(|p| p.interaction_habits.clone())
            .unwrap_or_default(),
        dialogue_examples: personality
            .and_then(|p| p.dialogue_examples.clone())
            .unwrap_or_default(),
        traits,
        preferences,
        ..AgentConfig::default()
    })
}

/// Build an AgentConfig from the incoming request and database state.
/// Merges frontend personality/preferences with DB profile and relevant memories.
pub(crate) fn build_agent_config(
    state: &AppState,
    req: &SendMessageRequest,
) -> Result<AgentConfig, String> {
    // Resolve the work directory before holding the DB guard; it uses the same mutex.
    let work_dir = crate::commands::file::resolve_work_dir(state, Some(&req.session_id)).ok();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let profile = fetch_profile(&conn);
    let mut config =
        foreground_interaction_style(req.personality.as_ref(), req.preferences.as_ref())?;
    let preferences = &mut config.preferences;
    (
        preferences.use_long_term_memory,
        preferences.evolution_enabled,
    ) = crate::commands::memory::resolve_reply_memory_controls(
        &conn,
        &req.session_id,
        req.preferences
            .as_ref()
            .and_then(|p| p.use_long_term_memory),
        req.preferences.as_ref().and_then(|p| p.evolution_enabled),
    )?;

    // ── Fetch relevant memories (Phase 5: Memory Recall) ─────────────────────
    let memory_enabled = preferences.use_long_term_memory;
    let saved_constraint_context = if memory_enabled {
        crate::agent::extensions::constraint::saved_constraint_context(&conn)?
    } else {
        None
    };
    let relevant_memories = if memory_enabled {
        fetch_relevant_memories(&conn, &req.content)?
    } else {
        Vec::new()
    };

    // ── Fetch core memory blocks (Issue #25) ───────────────────────────────
    let core_memories = if memory_enabled {
        fetch_core_memories(&*conn)
    } else {
        Vec::new()
    };

    // ── Fetch latest context summary for this session (Issue #35) ─────────
    let context_summary = fetch_latest_summary(&conn, &req.session_id)?;
    let workspace_context = workspace_context_for_session(&conn, &req.session_id)?;

    // ── Fetch knowledge graph context (Issue #37 Phase 4) ──────────────────
    let graph_ctx = if memory_enabled {
        crate::knowledge_graph::get_graph_context(&conn, &req.content, 2)
    } else {
        String::new()
    };
    let knowledge_graph_context = if graph_ctx.is_empty() {
        None
    } else {
        Some(graph_ctx)
    };

    let adaptive_projection = if memory_enabled && preferences.evolution_enabled {
        crate::agent::adaptive_constraints::project_for_task(&conn, &req.session_id, &req.content)?
    } else {
        Default::default()
    };

    Ok(AgentConfig {
        profile,
        relevant_memories,
        saved_constraint_context,
        adaptive_constraints: adaptive_projection.records,
        adaptive_constraints_omitted: adaptive_projection.omitted,
        adaptive_constraints_task_matches: adaptive_projection.task_matches,
        skill_instructions: Vec::new(),
        core_memories,
        knowledge_graph_context,
        context_summary,
        workspace_context,
        work_dir,
        ..config
    })
}

fn workspace_context_for_session(
    conn: &rusqlite::Connection,
    session_id: &str,
) -> Result<Option<String>, String> {
    let workspace = conn.query_row(
        "SELECT p.kind, p.name, p.path, p.directory_confirmed FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?1",
        params![session_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,row.get::<_, bool>(3)?)),
    )
    .optional()
    .map_err(|error| error.to_string())?;
    Ok(workspace.map(|(kind, name, path, confirmed)| {
        if kind == "personal" {
            "## 当前工作区\n{\"kind\":\"personal\",\"name\":\"AngelBot 日常\",\"rule\":\"当前文件根目录仅为 AngelBot 自有的日常结果区。可用现有文件工具生成 Markdown、TXT、CSV、JSON 等文本结果，读回核验后用 [文件名](angelbot-file:相对路径) 交付。文件默认保留，可在工作台预览、另存及备份。不能将文本伪装为二进制文件；没有下载证据不能声称已下载。不得访问结果区之外的项目或用户目录，不得执行项目命令或委派项目任务；不得假定任何项目文件或项目历史。\"}".to_owned()
        } else if !confirmed {
            format!("## 当前工作区\n{{\"kind\":\"project\",\"name\":{},\"directoryAccess\":\"unconfirmed\",\"rule\":\"仅可讨论已恢复的会话；项目目录尚未由用户确认，不得访问其文件、执行项目命令或派发项目工作。请引导用户在设置的数据备份页批量确认目录。旧任务不会自动继续。\"}}", serde_json::to_string(&name).unwrap_or_default())
        } else {
            format!("## 当前工作区\n{{\"kind\":\"project\",\"name\":{},\"root\":{},\"rule\":\"仅使用本项目的会话、文件和委派结果；不得引用其他项目上下文。\"}}", serde_json::to_string(&name).unwrap_or_default(), serde_json::to_string(&path).unwrap_or_default())
        }
    }))
}

/// Fetch user profile from the database
fn fetch_profile(conn: &std::sync::MutexGuard<rusqlite::Connection>) -> Option<UserProfile> {
    let result = conn.query_row(
        "SELECT name, preferences, habits, background FROM profile WHERE id = 1",
        [],
        |r| {
            Ok(UserProfile {
                name: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                preferences: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                habits: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                background: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
            })
        },
    );

    match result {
        Ok(profile) => {
            if profile.name.is_empty() && profile.background.is_empty() {
                None
            } else {
                Some(profile)
            }
        }
        Err(_) => None,
    }
}

/// Fetch the latest context summary for a session (Issue #35).
fn fetch_latest_summary(
    conn: &rusqlite::Connection,
    session_id: &str,
) -> Result<Option<String>, String> {
    crate::commands::foreground_history::ConversationWindow::load(conn, session_id, i64::MAX)
        .map(|window| window.summary)
}

/// Fetch core memory blocks for persistent identity/context.
fn fetch_core_memories(conn: &rusqlite::Connection) -> Vec<crate::agent::config::CoreMemoryBlock> {
    let mut stmt = match conn.prepare(
        "SELECT block_type, label, content, importance FROM core_memory_blocks ORDER BY importance DESC",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    stmt.query_map([], |r| {
        Ok(crate::agent::config::CoreMemoryBlock {
            block_type: r.get(0)?,
            label: r.get(1)?,
            content: r.get(2)?,
            importance: r.get::<_, Option<i32>>(3)?.unwrap_or(5),
        })
    })
    .unwrap()
    .filter_map(|r| r.ok())
    .collect()
}

/// Main and explicit recall use the same bounded, source-filtered retrieval.
fn fetch_relevant_memories(
    conn: &rusqlite::Connection,
    query_text: &str,
) -> Result<Vec<MemoryContext>, String> {
    crate::fts::recall_active_memories(conn, query_text, 5, crate::fts::MemoryRecallMode::Context)
        .map(|records| {
            records
                .into_iter()
                .map(|memory| MemoryContext {
                    category: memory.category,
                    content: memory.content,
                    importance: memory.importance,
                })
                .collect()
        })
}

#[cfg(test)]
mod tests {
    #[test]
    fn structured_unknown_receipts_are_not_classified_as_legacy_confirmations() {
        for stdout in [
            "Confirmation required",
            "Confirmation rejected",
            "Confirmation cancelled",
        ] {
            let output = serde_json::json!({"code": "RESULT_UNKNOWN", "stdout": stdout});
            assert_eq!(
                crate::agent::ToolResult::confirmation_status_from_output(
                    false,
                    &output.to_string()
                ),
                None
            );
        }
    }
    use super::*;
    use crate::db::migrate;

    #[cfg(not(feature = "desktop-e2e"))]
    #[tokio::test]
    async fn daily_model_failure_reopens_and_only_resends_on_a_new_user_turn() {
        use serde_json::json;
        use std::time::Duration;

        const TEST: &str = "commands::message::tests::daily_model_failure_reopens_and_only_resends_on_a_new_user_turn";
        const PROBE: &str = "ANGELBOT_PRIVATE_MAIN_RECOVERY_PROBE";
        const ROOT: &str = "ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR";
        if std::env::var_os(PROBE).is_none() {
            let directory = tempfile::tempdir().unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            for (name, _) in std::env::vars_os() {
                if name.to_string_lossy().starts_with("ANGELBOT_")
                    || name.to_string_lossy().starts_with("LLM_")
                {
                    child.env_remove(name);
                }
            }
            let output = child
                .args([TEST, "--exact", "--nocapture"])
                .env(ROOT, directory.path())
                .env(PROBE, "1")
                .env("NO_PROXY", "127.0.0.1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let directory = std::path::PathBuf::from(std::env::var_os(ROOT).unwrap());
        let db_path = directory.join("daily.sqlite3");
        let open_state = || app_state_from_connection(crate::db::init(&db_path).unwrap());
        let mut state = open_state();
        migrate(&state.db.lock().unwrap()).unwrap();
        let partial = "PARTIAL_STREAM_MUST_NOT_BECOME_A_REPLY";
        let diagnostic = "RAW_LOOPBACK_PROVIDER_ERROR";
        let reply = "恢复后的实际回复";
        let event = |value: serde_json::Value| format!("data: {value}\n\n");
        let interrupted = event(json!({"type":"response.output_text.delta", "delta":partial}));
        let malformed = event(json!({"type":"response.completed","response":{
            "id":"resp_bad","status":"completed","output":[]
        }}));
        let completed = event(json!({"type":"response.completed","response":{
            "id":"resp_recovery","object":"response","status":"completed","model":"owned-daily-recovery","output":[{
                "id":"msg_recovery","type":"message","role":"assistant","status":"completed","phase":"final_answer",
                "content":[{"type":"output_text","text":reply,"annotations":[]}]
            }],"usage":{"input_tokens":30,"output_tokens":6}
        }}));
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let address = server.server_addr().to_ip().unwrap();
        crate::commands::api_config::save_config_to_file(
            &crate::commands::api_config::ApiProviderConfig {
                provider: "custom".into(),
                model: "owned-daily-recovery".into(),
                base_url: format!("http://{address}/v1"),
                max_tokens: 1024,
                protocol: Some(crate::llm::ModelProtocol::OpenaiResponses),
                auth_mode: crate::llm::ModelAuthMode::None,
                ..Default::default()
            },
        )
        .unwrap();
        let mock = std::thread::spawn(move || {
            for (status, mime, response, user_content) in [
                (
                    429,
                    "application/json",
                    json!({"error":{"code":"rate_limit_exceeded", "message":diagnostic}})
                        .to_string(),
                    "第一个请求：请只回复文字。",
                ),
                (
                    200,
                    "text/event-stream",
                    interrupted,
                    "第二个请求：请只回复文字。",
                ),
                (
                    200,
                    "text/event-stream",
                    malformed,
                    "第三个请求：请只回复文字。",
                ),
                (
                    200,
                    "text/event-stream",
                    completed,
                    "第四个请求：请只回复文字。",
                ),
            ] {
                let mut request = server
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap()
                    .expect(user_content);
                assert_eq!(request.url(), "/v1/responses");
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                assert!(
                    body.contains(user_content),
                    "wrong or repeated inference for {user_content}"
                );
                assert!(!body.contains(partial) && !body.contains(diagnostic));
                request
                    .respond(
                        tiny_http::Response::from_string(response)
                            .with_status_code(tiny_http::StatusCode(status))
                            .with_header(
                                tiny_http::Header::from_bytes("Content-Type", mime).unwrap(),
                            ),
                    )
                    .unwrap();
            }
        });
        let send = |id: &str, content: &str| SendMessageRequest {
            session_id: "personal-main".into(),
            role: "user".into(),
            content: content.into(),
            text_attachments: vec![],
            personality: None,
            preferences: None,
            thinking_effort: None,
            model_override: None,
            fast_mode: None,
            client_message_id: Some(id.into()),
            web_search_setup: None,
        };
        for (id, content, notice) in [
            ("limit", "第一个请求：请只回复文字。", "模型请求过于频繁"),
            ("partial", "第二个请求：请只回复文字。", "模型输出中途断开"),
            (
                "protocol",
                "第三个请求：请只回复文字。",
                "响应协议校验；HTTP 200",
            ),
        ] {
            let error = send_message_from_dev_http(&state, send(id, content))
                .await
                .unwrap_err();
            assert!(error.contains(notice), "{error}");
            drop(state);
            state = open_state();
            let messages = ForegroundRunStore::new(state.db.clone())
                .project_session("personal-main")
                .unwrap();
            let saved = messages.last().unwrap();
            assert_eq!(saved.parent_id.as_deref(), Some(id));
            assert_eq!(saved.content, error);
            assert_eq!(saved.task_run.as_ref().unwrap().status, "needs_attention");
            assert_eq!(
                messages.iter().filter(|message| message.id == id).count(),
                1
            );
            for message in &messages {
                assert!(!message.content.contains(diagnostic));
                assert!(!message.content.contains(partial));
            }
            assert!(send_message_from_dev_http(&state, send(id, content))
                .await
                .is_err());
        }
        let recovered =
            send_message_from_dev_http(&state, send("recovered", "第四个请求：请只回复文字。"))
                .await
                .unwrap();
        assert_eq!(recovered.content, reply);
        mock.join().unwrap();
        drop(state);

        let reopened = open_state();
        let messages = ForegroundRunStore::new(reopened.db.clone())
            .project_session("personal-main")
            .unwrap();
        assert_eq!(messages.len(), 8);
        assert_eq!(messages.last().unwrap().id, recovered.id);
        let conn = reopened.db.lock().unwrap();
        for table in ["agent_steps", "automations"] {
            assert_eq!(
                conn.query_row::<usize, _, _>(
                    &format!("SELECT COUNT(*) FROM {table}"),
                    [],
                    |row| row.get(0)
                )
                .unwrap(),
                0
            );
        }
        assert_eq!(
            conn.query_row::<usize, _, _>(
                "SELECT COUNT(*) FROM task_runs WHERE status='running'",
                [],
                |row| row.get(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn model_initialization_failure_notifies_only_after_its_reply_is_visible() {
        struct TranscriptObserver {
            store: ForegroundRunStore,
            notifications: Mutex<Vec<String>>,
        }
        impl AgentEventEmitter for TranscriptObserver {
            fn emit(&self, session_id: &str, event: crate::agent::event::AgentEvent) {
                let crate::agent::event::AgentEvent::MessageEnd {
                    message_id,
                    full_text,
                    ..
                } = event
                else {
                    panic!("model preparation must not invent runner or tool activity");
                };
                assert_eq!(session_id, "personal-main");
                let saved = self
                    .store
                    .project_session(session_id)
                    .unwrap()
                    .into_iter()
                    .find(|message| message.id == message_id)
                    .expect("notify only after the reply is visible");
                assert_eq!(saved.content, full_text);
                assert_eq!(saved.task_run.unwrap().status, "provider_unavailable");
                self.notifications.lock().unwrap().push(message_id);
            }
        }
        let state = crate::tests::test_app_state();
        migrate(&state.db.lock().unwrap()).unwrap();
        let store = ForegroundRunStore::new(state.db.clone());
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "personal-main".into(),
                user_message_id: "fixture-user".into(),
                reply_id: "fixture-reply".into(),
                role: "user".into(),
                content: "Hello".into(),
                text_attachments: vec![],
                user_turn: ForegroundUserTurn::Append,
                now: 100,
            })
            .unwrap();
        let observer = Arc::new(TranscriptObserver {
            store: store.clone(),
            notifications: Mutex::default(),
        });
        let lifecycle = ForegroundLifecycleControl::new(
            observer.clone(),
            state.db.clone(),
            run.reply_id.clone(),
        );
        let guidance = "模型配置不可用，请检查后发送新消息。";
        let reply =
            complete_unavailable_foreground_reply(&store, &lifecycle, &run, "Hello", guidance)
                .unwrap();
        assert_eq!(reply.content, guidance);
        assert_eq!(*observer.notifications.lock().unwrap(), vec![reply.id]);
    }

    #[tokio::test]
    async fn explicit_continuation_keeps_confirmed_work_available_until_model_is_ready() {
        const TEST: &str = "commands::message::tests::explicit_continuation_keeps_confirmed_work_available_until_model_is_ready";
        const PROBE: &str = "ANGELBOT_PRIVATE_EXPLICIT_CONTINUATION_PROBE";
        if std::env::var_os(PROBE).is_none() {
            for mode in ["automation", "interactive", "approved"] {
                let directory = tempfile::tempdir().unwrap();
                let result = std::process::Command::new(std::env::current_exe().unwrap())
                    .args([TEST, "--exact", "--nocapture"])
                    .env("ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR", directory.path())
                    .env(PROBE, mode)
                    .output()
                    .unwrap();
                assert!(
                    result.status.success(),
                    "{mode}\n{}\n{}",
                    String::from_utf8_lossy(&result.stdout),
                    String::from_utf8_lossy(&result.stderr)
                );
            }
            return;
        }

        let mode = std::env::var(PROBE).unwrap();
        let automation_linked = mode == "automation";
        let bound_run_id = if automation_linked { "a2" } else { "a1" };
        let work = tempfile::tempdir().unwrap();
        let receipt_path = work.path().join("receipt.txt");
        std::fs::write(&receipt_path, "one confirmed write").unwrap();
        let conn = private_protocol_edit_fixture();
        conn.execute_batch(
            "UPDATE messages SET metadata=NULL WHERE session_id='s';
             INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,confirmation_state,resumable,step_count,completed_step_count,created_at,updated_at)
             VALUES('a2','s','a2','Write and report the receipt','needs_attention','[\"write_file\"]','none',1,1,1,30,31);
             INSERT INTO agent_steps(id,call_id,session_id,tool_name,tool_input,tool_output,success,seq,created_at)
             VALUES('write-once','write-once','s','write_file','{\"path\":\"receipt.txt\"}','one confirmed write',1,1,31);
             INSERT INTO automations(id,title,prompt,trigger_kind,trigger_value,enabled,created_at,updated_at,executor_kind)
             VALUES('auto','Receipt','Write and report the receipt','manual','',1,1,1,'agent');
             INSERT INTO workspace_supervisor_inputs(id,workspace_id,kind,content,priority,status,created_at,updated_at)
             VALUES('automation-input','personal','user_task','Write and report the receipt',0,'completed',30,31);
             INSERT INTO automation_runs(id,automation_id,status,summary,started_at,finished_at,foreground_run_id,supervisor_input_id)
             VALUES('automation-receipt','auto','needs_attention','one confirmed write',30,31,'a2','automation-input');",
        )
        .unwrap();
        conn.execute_batch(
            "UPDATE sessions SET project_id='personal' WHERE id='s';
             UPDATE projects SET active_session_id='s' WHERE id='personal';",
        )
        .unwrap();
        conn.execute(
            "UPDATE automation_runs SET foreground_run_id=?1 WHERE id='automation-receipt'",
            [bound_run_id],
        )
        .unwrap();
        conn.execute(
            "UPDATE sessions SET work_dir=?1 WHERE id='s'",
            [work.path().to_string_lossy().as_ref()],
        )
        .unwrap();
        let state = app_state_from_connection(conn);
        let config_path = crate::commands::api_config::get_config_path();
        std::fs::write(&config_path, "{invalid settings").unwrap();
        let request = || ContinueAgentTaskRequest {
            session_id: "s".into(),
            message_id: "a2".into(),
        };
        let error = continue_agent_task_impl(&state, None, request())
            .await
            .unwrap_err();
        assert!(error.contains("恢复连接后返回此任务继续"));
        {
            let conn = state.db.lock().unwrap();
            let record: (String, String, i64, i64, String, String) = conn
                .query_row(
                    "SELECT s.leaf_message_id, r.status, r.resumable,
                        (SELECT COUNT(*) FROM messages WHERE session_id='s'),
                        a.foreground_run_id, a.status
                     FROM sessions s JOIN task_runs r ON r.message_id=s.leaf_message_id
                     JOIN automation_runs a ON a.id='automation-receipt' WHERE s.id='s'",
                    [],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )
                .unwrap();
            assert_eq!(
                record,
                (
                    "a2".into(),
                    "needs_attention".into(),
                    1,
                    4,
                    bound_run_id.into(),
                    "needs_attention".into()
                )
            );
        }

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", server.server_addr().to_ip().unwrap());
        crate::commands::api_config::save_config_to_file(
            &crate::commands::api_config::ApiProviderConfig {
                provider: "custom".into(),
                model: "recovered-local-fixture".into(),
                base_url: endpoint,
                protocol: Some(crate::llm::ModelProtocol::OpenaiChatCompletions),
                auth_mode: crate::llm::ModelAuthMode::None,
                ..Default::default()
            },
        )
        .unwrap();
        let model = std::thread::spawn(move || {
            let mut request = server
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
                .unwrap();
            assert_eq!(request.url(), "/chat/completions");
            let body: serde_json::Value = serde_json::from_reader(request.as_reader()).unwrap();
            let history = serde_json::to_string(&body["messages"]).unwrap();
            assert!(history.contains("one confirmed write"));
            assert!(history.contains("不要重复已成功或已批准的副作用"));
            let content = r#"data: {"choices":[{"delta":{"content":"Receipt already written."},"finish_reason":null}]}

data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

data: [DONE]

"#;
            request
                .respond(tiny_http::Response::from_string(content).with_header(
                    tiny_http::Header::from_bytes("Content-Type", "text/event-stream").unwrap(),
                ))
                .unwrap();
        });
        let reply = if mode == "approved" {
            // The confirmation's actual side effect and receipt precede this
            // seam. Reuse the successful durable receipt seeded above.
            state
                .db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE task_runs SET status='continue_suggested' WHERE id='a2'",
                    [],
                )
                .unwrap();
            let (permit, cancellation) = state.steering.try_start_running_run("s").unwrap();
            let execution = ConfirmationExecution {
                receipt: ToolResultInfo {
                    call_id: "write-once".into(),
                    tool_name: "write_file".into(),
                    success: true,
                    output: "one confirmed write".into(),
                    error: None,
                    confirmation_required: false,
                    confirmation_status: Some("approved".into()),
                },
                output: None,
                cancellation,
                permit: ConfirmationRunPermit {
                    permit: Some(permit),
                    on_release: None,
                },
            };
            let receipt = complete_confirmation_execution(
                &state,
                None,
                ResolveAgentConfirmationRequest {
                    session_id: "s".into(),
                    message_id: "a2".into(),
                    call_id: "write-once".into(),
                    decision: "approved".into(),
                    preview_id: None,
                },
                execution,
                ForegroundInteractionPayload::default(),
            )
            .await
            .unwrap();
            assert!(receipt.success);
            ForegroundRunStore::new(state.db.clone())
                .project_session("s")
                .unwrap()
                .pop()
                .unwrap()
        } else {
            continue_agent_task_impl(&state, None, request())
                .await
                .unwrap()
        };
        model.join().unwrap();
        assert_eq!(reply.parent_id.as_deref(), Some("a2"));
        assert!(reply.content.contains("Receipt already written."));
        assert_eq!(
            std::fs::read_to_string(receipt_path).unwrap(),
            "one confirmed write"
        );
        let unread =
            super::super::chat_reply_notification::get_unread_chat_replies_impl(&state).unwrap();
        let unread = serde_json::to_value(unread).unwrap();
        if automation_linked {
            assert_eq!(unread, serde_json::json!([]));
        } else {
            assert_eq!(
                unread,
                serde_json::json!([{
                    "workspaceId": "personal", "sessionId": "s", "messageId": reply.id
                }])
            );
        }
        let conn = state.db.lock().unwrap();
        let settlement: (i64, String, String) = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM agent_steps WHERE session_id='s' AND tool_name='write_file'),
                    foreground_run_id,status FROM automation_runs WHERE id='automation-receipt'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            settlement,
            if automation_linked {
                (1, reply.id, "completed".into())
            } else {
                (1, bound_run_id.into(), "needs_attention".into())
            }
        );
    }

    #[test]
    fn long_knowledge_main_context_keeps_tail_source_and_partial_read_notice() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let original = format!(
            "{} Main source maincanary20261104 remains unchanged.",
            "background ".repeat(900)
        );
        conn.execute("INSERT INTO memories(id,scope,category,content,importance,forget_stage,created_at,updated_at) VALUES('long-main','global','knowledge',?1,5,'active',1,1)",[&original]).unwrap();
        let rows = fetch_relevant_memories(&conn, "maincanary20261104").unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].content.contains("maincanary20261104"));
        assert!(rows[0].content.contains("memory:long-main"));
        assert!(rows[0].content.contains("资料片段") && rows[0].content.contains("非全文"));
        assert!(rows[0].content.len() <= 8192);
        assert!(!rows[0].content.contains(&original));
    }

    #[tokio::test]
    async fn interactive_continuations_keep_persona_and_memory_choices_in_inference() {
        struct Capture(Arc<Mutex<Vec<String>>>);
        #[async_trait::async_trait]
        impl crate::llm::LlmProvider for Capture {
            fn name(&self) -> &str {
                "interaction-capture"
            }
            async fn chat(
                &self,
                messages: &[LlmMessage],
                _: Option<&[crate::llm::ToolSchema]>,
                _: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<crate::llm::LlmResponse, String> {
                self.0.lock().unwrap().push(
                    messages
                        .iter()
                        .find(|message| message.role == "system")
                        .unwrap()
                        .content
                        .clone(),
                );
                Ok(crate::llm::LlmResponse::Text {
                    text: "Done".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                })
            }
        }
        let state = app_state_from_connection(private_protocol_edit_fixture());
        let interaction = serde_json::json!({
            "personality": {"name":"Mira", "supplement":"SELECTED_CONTINUATION_NOTES"},
            "preferences": {"responseLanguage":"en-US", "useLongTermMemory":false, "evolutionEnabled":false},
            "thinkingEffort":"low",
            "modelOverride":"gpt-6.2-sol", "fastMode":false,
            "webSearchSetup":{"provider":"untrusted"}, "executionPermission":"full_access",
        });
        let original: SendMessageRequest = serde_json::from_value(serde_json::json!({
            "sessionId":"s", "role":"user", "content":"Original request",
            "personality":interaction["personality"], "preferences":interaction["preferences"], "thinkingEffort":"low",
            "modelOverride":interaction["modelOverride"], "fastMode":interaction["fastMode"],
        })).unwrap();
        let approval: InteractiveContinuation<ResolveAgentConfirmationRequest> = serde_json::from_value(serde_json::json!({
            "sessionId":"s", "messageId":"a1", "callId":"call-image", "decision":"approved", "previewId":"host-attested", "interaction":interaction,
        })).unwrap();
        assert_eq!(
            approval.request.preview_id.as_deref(),
            Some("host-attested")
        );
        let explicit: InteractiveContinuation<ContinueAgentTaskRequest> =
            serde_json::from_value(serde_json::json!({
                "sessionId":"s", "messageId":"a1", "interaction":interaction,
            }))
            .unwrap();
        let legacy: InteractiveContinuation<ContinueAgentTaskRequest> =
            serde_json::from_value(serde_json::json!({
                "sessionId":"s", "messageId":"a1",
            }))
            .unwrap();
        assert!(
            legacy.interaction.personality.is_none() && legacy.interaction.preferences.is_none()
        );
        assert!(
            legacy.interaction.model_override.is_none() && legacy.interaction.fast_mode.is_none()
        );
        let capture = Arc::new(Mutex::new(Vec::new()));
        for request in [
            original,
            task_continuation_request(
                approval.request.session_id,
                "Host-owned next step".into(),
                approval.interaction,
            ),
            task_continuation_request(
                explicit.request.session_id,
                "Host-owned next step".into(),
                explicit.interaction,
            ),
        ] {
            assert!(request.web_search_setup.is_none() && request.text_attachments.is_empty());
            assert_eq!(request.thinking_effort.as_deref(), Some("low"));
            assert_eq!(request.model_override.as_deref(), Some("gpt-6.2-sol"));
            assert_eq!(request.fast_mode, Some(false));
            assert_eq!(agent_execution_permission(&state).unwrap(), "ask");
            let config = crate::commands::foreground_context_assembler::ForegroundContextAssembler::load_config(&state, &request, &request.content).unwrap();
            assert!(!config.preferences.use_long_term_memory);
            assert!(!config.preferences.evolution_enabled);
            let runner = AgentRunner::new(Box::new(Capture(capture.clone())), config);
            assert!(matches!(
                runner.run(&request.content, &[]).await,
                crate::agent::AgentResponse::Text(_)
            ));
        }
        let prompts = capture.lock().unwrap();
        assert_eq!(prompts.len(), 3);
        assert!(prompts
            .iter()
            .all(|prompt| prompt.contains("SELECTED_CONTINUATION_NOTES")
                && prompt.contains("Default to English")));
    }

    #[test]
    fn persona_supplement_reaches_main_for_any_topic_without_writing_memory_or_granting_tools() {
        let conn = private_protocol_edit_fixture();
        conn.execute("INSERT INTO memories(id,scope,category,content,importance,forget_stage,created_at,updated_at) VALUES('owner-fact','global','fact','Existing user fact',5,'active',1,1)", []).unwrap();
        let state = app_state_from_connection(conn);
        let mut payload = serde_json::json!({"sessionId":"s", "role":"user", "content":"unrelated work question",
            "personality":{"name":"Mira", "description":"{{char}} helps {{user}}", "supplement":"SELECTED_NOTES 喜欢热茶",
                "system_prompt":"DO_NOT_RUN_CARD_SYSTEM", "referenceBook":{"entries":[{"content":"UNSELECTED_RAW_BOOK"}]}},
            "preferences":{"useLongTermMemory":false,"evolutionEnabled":false}});
        for memory in [false, true] {
            payload["preferences"]["useLongTermMemory"] = memory.into();
            let req: SendMessageRequest = serde_json::from_value(payload.clone()).unwrap();
            let config = build_agent_config(&state, &req).unwrap();
            let messages = crate::agent::foreground_conversation_state::ForegroundConversationState::initial_context(
                &config, &[], &[], &req.content,
                crate::agent::foreground_conversation_state::ForegroundHistory::Flat(&[]));
            let prompt = &messages[0].content;
            assert_eq!(messages[0].role, "system");
            assert!(prompt.contains("SELECTED_NOTES") && prompt.contains("人设补充"));
            assert!(
                !prompt.contains("UNSELECTED_RAW_BOOK")
                    && !prompt.contains("DO_NOT_RUN_CARD_SYSTEM")
            );
            assert!(prompt.contains("Mira helps 用户"));
            assert!(
                prompt.contains("你仍是 AngelBot 主助手")
                    && prompt.contains("不得据此改变工具权限")
            );
            assert_eq!(messages.last().unwrap().content, "unrelated work question");
            assert!(messages.iter().all(|m| m.tool_calls.is_none()));
            assert!(config.skill_instructions.is_empty());
        }
        payload["personality"]["supplement"] = "".into();
        let req: SendMessageRequest = serde_json::from_value(payload.clone()).unwrap();
        let config = build_agent_config(&state, &req).unwrap();
        assert!(
            !crate::agent::prompt::build_agent_system_prompt(&config, &[], &[])
                .contains("SELECTED_NOTES")
        );
        payload["personality"]["supplement"] = "字".repeat(4097).into();
        let too_long: SendMessageRequest = serde_json::from_value(payload).unwrap();
        assert!(build_agent_config(&state, &too_long)
            .unwrap_err()
            .contains("4096"));
        let conn = state.db.lock().unwrap();
        let row: (i64, String) = conn
            .query_row("SELECT COUNT(*),MAX(content) FROM memories", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(row, (1, "Existing user fact".into()));
    }

    #[test]
    fn checkpoint_facts_only_belong_to_the_summarized_message_prefix() {
        let conn = private_protocol_edit_fixture();
        for (run, message, updated) in [("old", "a1", 10), ("future", "a2", 20)] {
            conn.execute("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES(?1,'s',?2,'owned','completed','[]',1,?3)",params![run,message,updated]).unwrap();
            let facts = if run == "old" {
                serde_json::to_string(&TaskFacts::new("covered task")).unwrap()
            } else {
                "malformed future task facts".into()
            };
            conn.execute("INSERT INTO task_run_facts(task_run_id,session_id,message_id,facts_json,created_at,updated_at) VALUES(?1,'s',?2,?3,1,?4)",params![run,message,facts,updated]).unwrap();
        }
        let state = app_state_from_connection(conn);
        let context = task_facts_compression_context(&state, "s", &["u1".into(), "a1".into()])
            .unwrap()
            .unwrap();
        let facts: serde_json::Value = serde_json::from_str(&context).unwrap();
        assert_eq!(facts["scope"], "one_covered_task_run_only");
        assert_eq!(facts["task_run_id"], "old");
        assert_eq!(facts["message_id"], "a1");
        assert_eq!(facts["goal"], "covered task");
        assert_eq!(facts["verification_evidence"], serde_json::json!([]));
        assert!(facts["pending_confirmation_tool"].is_null());
        assert!(task_facts_compression_context(&state, "s", &["u1".into()])
            .unwrap()
            .is_none());
        assert!(task_facts_compression_context(&state, "s", &["a2".into()]).is_err());
    }

    struct CheckpointProvider {
        text: String,
        stop_reason: crate::llm::StopReason,
        calls: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl crate::llm::LlmProvider for CheckpointProvider {
        fn name(&self) -> &str {
            "owned-checkpoint"
        }
        async fn chat(
            &self,
            _: &[LlmMessage],
            _: Option<&[crate::llm::ToolSchema]>,
            _: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<crate::llm::LlmResponse, String> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(crate::llm::LlmResponse::Text {
                text: self.text.clone(),
                stop_reason: self.stop_reason.clone(),
            })
        }
    }

    #[test]
    fn unattended_main_context_waits_for_host_memory_controls() {
        use crate::commands::memory::{write_memory_controls, MemoryControls};

        let conn = private_protocol_edit_fixture();
        crate::commands::memory::resolve_reply_memory_controls(&conn, "s", Some(true), Some(true))
            .unwrap();
        let state = app_state_from_connection(conn);
        let mut request: SendMessageRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "s", "role": "user", "content": "synthetic follow up"
        }))
        .unwrap();
        request.preferences = Some(supervised_follow_up_memory_defaults());
        let pending = build_agent_config(&state, &request).unwrap();
        assert!(!pending.preferences.use_long_term_memory);
        assert!(!pending.preferences.evolution_enabled);

        write_memory_controls(
            &state.db.lock().unwrap(),
            MemoryControls {
                use_long_term_memory: true,
                evolution_enabled: false,
            },
        )
        .unwrap();
        let configured = build_agent_config(&state, &request).unwrap();
        assert!(configured.preferences.use_long_term_memory);
        assert!(!configured.preferences.evolution_enabled);
    }

    #[test]
    fn main_task_projection_is_current_request_scoped_and_respects_memory_controls() {
        let conn = private_protocol_edit_fixture();
        let quote = "以后工作日挑衬衫，颜色优先深蓝色。";
        conn.execute("UPDATE messages SET content=?1 WHERE id='u1'", [quote])
            .unwrap();
        assert!(
            crate::agent::adaptive_constraints::record_explicit_preference(
                &conn, "s", "u1", quote, quote
            )
            .unwrap()
        );
        for i in 0..16 {
            let text = format!("以后介绍其他话题{i}时，先给一个例子。");
            let id = format!("main-task-noise-{i}");
            conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES(?1,'s','user',?2,?3)",params![id,text,chrono::Utc::now().timestamp()+100+i]).unwrap();
            assert!(
                crate::agent::adaptive_constraints::record_explicit_preference(
                    &conn, "s", &id, &text, &text
                )
                .unwrap()
            );
        }
        let state = app_state_from_connection(conn);
        for (memory, evolution) in [(false, true), (true, false), (true, true)] {
            let request: SendMessageRequest = serde_json::from_value(
                serde_json::json!({"sessionId":"s","role":"user","content":"衬衫颜色",
                "preferences":{"useLongTermMemory":memory,"evolutionEnabled":evolution}}),
            )
            .unwrap();
            let config = build_agent_config(&state, &request).unwrap();
            assert_eq!(
                config.adaptive_constraints_task_matches,
                usize::from(memory && evolution)
            );
            assert_eq!(
                config.adaptive_constraints.iter().any(|r| r.value == quote),
                memory && evolution
            );
            let prompt = crate::agent::prompt::build_agent_system_prompt(&config, &[], &[]);
            assert!(!prompt.contains("Task preference lookup:"));
            assert!(!prompt.contains(quote));
            if memory && evolution {
                assert!(!prompt.contains("\"facts_searched\":false"));
                let mut next = request;
                next.content = "xylophone-unmatched".into();
                assert_eq!(
                    build_agent_config(&state, &next)
                        .unwrap()
                        .adaptive_constraints_task_matches,
                    0,
                    "No stale lookup note on the next task"
                );
            }
        }
    }

    #[test]
    fn disabling_memory_or_evolution_omits_learned_defaults_from_main_context() {
        let conn = private_protocol_edit_fixture();
        conn.execute(
            "INSERT INTO memories (id,scope,category,content,importance,source,forget_stage,created_at,updated_at)
             VALUES ('saved-rule','global','constraint','不要自行删除原始文件',9,'manual','active',1,1)",
            [],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO memories (id,scope,category,content,importance,forget_stage,created_at,updated_at,superseded_by)
            VALUES ('superseded-rule','global','constraint','stale saved rule',9,'active',1,1,'saved-rule'),
                   ('unbound-rule','session','constraint','another session rule',9,'active',1,1,NULL),
                   ('forgotten-rule','global','constraint','forgotten saved rule',9,'forgotten',1,1,NULL),
                   ('old-preference','global','preference','继续用旧偏好',9,'active',1,1,'saved-rule');").unwrap();
        let memories = vec![crate::agent::evolution::NewMemory {
            category: "preference".into(),
            content: "先总结，再解释".into(),
            importance: 8,
        }];
        for session in ["s", "independent-observation"] {
            crate::agent::adaptive_constraints::record_preferences(
                &conn,
                Some(session),
                &memories,
                "auto_evolution",
            )
            .unwrap();
        }
        conn.execute(
            "UPDATE messages SET content='以后回复先给结论，再列下一步' WHERE id='u1'",
            [],
        )
        .unwrap();
        assert!(
            crate::agent::adaptive_constraints::record_explicit_preference(
                &conn,
                "s",
                "u1",
                "明确交流偏好标记",
                "以后回复先给结论，再列下一步"
            )
            .unwrap()
        );
        let state = app_state_from_connection(conn);
        for (memory, evolution) in [(false, true), (true, false), (true, true)] {
            let request = serde_json::from_value::<SendMessageRequest>(serde_json::json!({
                "sessionId":"s", "role":"user", "content":"你好",
                "preferences":{"useLongTermMemory":memory,"evolutionEnabled":evolution}
            }))
            .unwrap();
            let config = build_agent_config(&state, &request).unwrap();
            let prompt = crate::agent::prompt::build_agent_system_prompt(&config, &[], &[]);
            assert_eq!(
                prompt.contains("不要自行删除原始文件"),
                memory,
                "saved constraints must not depend on query similarity or learning"
            );
            assert_eq!(
                config.adaptive_constraints.len(),
                2 * usize::from(memory && evolution)
            );
            assert!(!prompt.contains("以后回复先给结论，再列下一步"));
            let opening = crate::agent::adaptive_constraints::render_opening_preference_timeline(
                &config.adaptive_constraints,
            );
            assert_eq!(
                opening.contains("以后回复先给结论，再列下一步"),
                memory && evolution,
                "explicit preferences must survive unrelated queries in the opening timeline"
            );
            if !memory {
                assert!(config.relevant_memories.is_empty());
                assert!(config.core_memories.is_empty());
                assert!(config.knowledge_graph_context.is_none());
            }
            let continuation: SendMessageRequest = serde_json::from_value(serde_json::json!({
                "sessionId":"s", "role":"user", "content":"继续"
            }))
            .unwrap();
            let continued = build_agent_config(&state, &continuation).unwrap();
            let continued_prompt =
                crate::agent::prompt::build_agent_system_prompt(&continued, &[], &[]);
            assert_eq!(continued_prompt.contains("不要自行删除原始文件"), memory);
            for excluded in [
                "stale saved rule",
                "another session rule",
                "forgotten saved rule",
                "继续用旧偏好",
            ] {
                assert!(!continued_prompt.contains(excluded));
            }
            assert!(continued
                .relevant_memories
                .iter()
                .all(|memory| memory.category != "constraint"));
            if memory {
                assert_eq!(
                    continued.saved_constraint_context,
                    config.saved_constraint_context
                );
            }
            assert_eq!(continued.preferences.use_long_term_memory, memory);
            assert_eq!(continued.preferences.evolution_enabled, evolution);
            assert_eq!(
                continued.adaptive_constraints.len(),
                2 * usize::from(memory && evolution)
            );
            assert!(!continued_prompt.contains("以后回复先给结论，再列下一步"));
            assert_eq!(
                crate::agent::adaptive_constraints::render_opening_preference_timeline(
                    &continued.adaptive_constraints
                )
                .contains("以后回复先给结论，再列下一步"),
                memory && evolution
            );
        }
        state
            .db
            .lock()
            .unwrap()
            .execute("ALTER TABLE memories RENAME TO unavailable_memories", [])
            .unwrap();
        let request: SendMessageRequest = serde_json::from_value(serde_json::json!({
            "sessionId":"s", "role":"user", "content":"继续",
            "preferences":{"useLongTermMemory":true}
        }))
        .unwrap();
        assert!(build_agent_config(&state, &request)
            .unwrap_err()
            .contains("约束读取失败"));
    }

    fn private_protocol_edit_fixture() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
            INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','fixture',1,1);
            INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES
                ('u1','s','user','first',NULL,10), ('a1','s','assistant','first answer','u1',11),
                ('u2','s','user','second','a1',30), ('a2','s','assistant','second answer','u2',31);
            UPDATE sessions SET leaf_message_id='a2' WHERE id='s';",
        )
        .unwrap();
        for (id, marker) in [("a1", "retained-marker"), ("a2", "pruned-marker")] {
            let metadata =
                crate::commands::foreground_history::private_transcript_metadata(&[LlmMessage {
                    role: "assistant".into(),
                    content: "answer".into(),
                    tool_calls: None,
                    tool_call_id: None,
                    tool_images: Vec::new(),
                    protocol_state: Some(crate::llm::ProtocolContinuation {
                        protocol: crate::llm::ModelProtocol::OpenaiResponses,
                        model: "fixture".into(),
                        credential_ref: "fixture-profile".into(),
                        output_items: vec![
                            serde_json::json!({"type":"reasoning","encrypted_content":marker}),
                        ],
                    }),
                }])
                .unwrap();
            conn.execute(
                "UPDATE messages SET metadata=?1 WHERE id=?2",
                params![metadata, id],
            )
            .unwrap();
        }
        conn
    }

    fn private_protocol_confirmation_fixture(work_dir: &std::path::Path) -> AppState {
        let state = setup_confirmation_state(work_dir);
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            "ALTER TABLE messages ADD COLUMN metadata TEXT;
             ALTER TABLE messages ADD COLUMN tool_calls TEXT;
             ALTER TABLE messages ADD COLUMN parent_id TEXT REFERENCES messages(id);
             ALTER TABLE messages ADD COLUMN is_provisional INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE sessions ADD COLUMN leaf_message_id TEXT REFERENCES messages(id);
             CREATE TABLE context_summaries(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),summary TEXT NOT NULL,anchor_message_id TEXT REFERENCES messages(id),compressed_at INTEGER NOT NULL);
             UPDATE sessions SET leaf_message_id='msg-1' WHERE id='s1';",
        )
        .unwrap();
        let transcript = vec![
            LlmMessage {
                role: "assistant".into(),
                content: "Needs approval".into(),
                tool_calls: Some(vec![crate::llm::ToolCall {
                    id: "call-1".into(),
                    name: "write_file".into(),
                    arguments: serde_json::json!({"path":"approved.txt","content":"hello"}),
                }]),
                tool_call_id: None,
                tool_images: Vec::new(),
                protocol_state: Some(crate::llm::ProtocolContinuation {
                    protocol: crate::llm::ModelProtocol::OpenaiResponses,
                    model: "fixture".into(),
                    credential_ref: "fixture-profile".into(),
                    output_items: vec![
                        serde_json::json!({"type":"reasoning","encrypted_content":"approval-marker"}),
                        serde_json::json!({"type":"function_call","id":"fc-1","call_id":"call-1","name":"write_file","arguments":"{\"path\":\"approved.txt\",\"content\":\"hello\"}"}),
                    ],
                }),
            },
            LlmMessage {
                role: "tool".into(),
                content: "Confirmation required before executing side-effect tool 'write_file'."
                    .into(),
                tool_calls: None,
                tool_call_id: Some("call-1".into()),
                tool_images: Vec::new(),
                protocol_state: None,
            },
        ];
        let encoded = crate::commands::foreground_history::private_transcript_metadata(&transcript)
            .unwrap()
            .unwrap();
        let mut metadata: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        metadata["fixtureExtra"] = serde_json::json!("preserved");
        conn.execute(
            "UPDATE messages SET metadata=?1 WHERE id='msg-1'",
            [metadata.to_string()],
        )
        .unwrap();
        drop(conn);
        state
    }

    #[test]
    fn private_protocol_history_never_truncates_a_native_turn_by_ui_row_limit() {
        let conn = private_protocol_edit_fixture();
        for index in 0..120 {
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,created_at,tool_call_id)
                 VALUES(?1,'s','tool','ui aggregate',11,?1)",
                [format!("z-ui-tool-{index:03}")],
            )
            .unwrap();
        }
        let history = hydrate_llm_history(&conn, "s", i64::MAX).unwrap();
        assert_eq!(history.len(), 4);
        assert_eq!(
            history[1].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "retained-marker"
        );
    }

    #[test]
    fn main_history_restores_only_selected_ancestry_before_decoding_private_ledgers() {
        let conn = private_protocol_edit_fixture();
        conn.execute_batch(
            "INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES
          ('discarded-user','s','user','ABANDONED instructions','a1',20),
          ('discarded-answer','s','assistant','ABANDONED answer','discarded-user',21);",
        )
        .unwrap();
        let history = hydrate_llm_history(&conn, "s", i64::MAX).unwrap();
        assert!(
            !serde_json::to_string(&history)
                .unwrap()
                .contains("ABANDONED"),
            "Main preparation must obey the same selected branch as source recall"
        );
        conn.execute(
            "UPDATE messages SET metadata='not json' WHERE id='discarded-answer'",
            [],
        )
        .unwrap();
        assert!(
            hydrate_llm_history(&conn, "s", i64::MAX).is_ok(),
            "do not decode private data from a discarded branch and only filter it afterward"
        );
        conn.execute(
            "UPDATE sessions SET leaf_message_id='discarded-user' WHERE id='s'",
            [],
        )
        .unwrap();
        let switched = hydrate_llm_history(&conn, "s", i64::MAX).unwrap();
        let body = serde_json::to_string(&switched).unwrap();
        assert!(body.contains("ABANDONED instructions"));
        assert!(!body.contains("pruned-marker"));
        assert!(body.contains("retained-marker"));
    }

    #[test]
    fn working_checkpoint_keeps_its_branch_cutoff_and_legacy_originals() {
        use crate::commands::foreground_history::ConversationWindow;
        let conn = private_protocol_edit_fixture();
        conn.execute_batch("INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger)
          VALUES('legacy','s','UNSCOPED assumption',100,2,2,'auto_token_threshold');
          UPDATE messages SET metadata='{\"compressed\":true}' WHERE id='u1';").unwrap();
        assert!(ConversationWindow::load(&conn, "s", i64::MAX)
            .unwrap()
            .summary
            .is_none());
        assert_eq!(
            hydrate_llm_history(&conn, "s", i64::MAX).unwrap()[0].content,
            "first",
            "unusable legacy summaries must not hide their original input"
        );
        conn.execute_batch("INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id)
          VALUES('owned','s','User prefers short replies; task pending',1,1,3,'auto_token_threshold','u1');
          INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES('side','s','user','Side branch','u1',20);").unwrap();
        assert_eq!(
            ConversationWindow::load(&conn, "s", 10).unwrap().summary,
            None,
            "a history cutoff must not import a later checkpoint"
        );
        conn.execute_batch("UPDATE sessions SET leaf_message_id='side' WHERE id='s';
          INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id)
          VALUES('discarded','s','WRONG future complete',200,4,0,'auto_token_threshold','a2');").unwrap();
        let window = ConversationWindow::load(&conn, "s", i64::MAX).unwrap();
        assert_eq!(
            window.summary.as_deref(),
            Some("User prefers short replies; task pending")
        );
        assert_eq!(window.ids, vec!["side"]);
        assert_eq!(
            hydrate_llm_history(&conn, "s", i64::MAX).unwrap()[0].content,
            "Side branch"
        );
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('other','Other',1,1);
          INSERT INTO messages(id,session_id,role,content,created_at) VALUES('foreign','other','user','Private',1);").unwrap();
        assert!(conn
            .execute(
                "UPDATE context_summaries SET anchor_message_id='foreign' WHERE id='owned'",
                []
            )
            .is_err());
        conn.execute("DELETE FROM migration_log WHERE version=83", [])
            .unwrap();
        conn.execute(
            "UPDATE settings SET value='82' WHERE key='schema_version'",
            [],
        )
        .unwrap();
        migrate(&conn).unwrap();
        assert_eq!(
            ConversationWindow::load(&conn, "s", i64::MAX)
                .unwrap()
                .summary,
            window.summary,
            "journal repair must preserve anchored and legacy rows"
        );
        // A forced rollback of a modern database into v35 is not a supported
        // upgrade. Keep the counterexample: never disable FKs to force that
        // destructive historical table swap through a surviving live graph.
        conn.execute("DELETE FROM migration_log WHERE version>=36", [])
            .unwrap();
        conn.execute(
            "UPDATE settings SET value='35' WHERE key='schema_version'",
            [],
        )
        .unwrap();
        let error = migrate(&conn).unwrap_err();
        assert!(
            error.contains("v36") && error.contains("FOREIGN KEY"),
            "{error}"
        );
        assert!(conn.is_autocommit());
        assert!(conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, bool>(0))
            .unwrap());
        assert_eq!(
            ConversationWindow::load(&conn, "s", i64::MAX)
                .unwrap()
                .summary,
            window.summary,
            "a failed historical swap must roll back checkpoint data and guards"
        );
        conn.execute(
            "UPDATE messages SET content='User corrected the original instruction' WHERE id='u1'",
            [],
        )
        .unwrap();
        assert!(
            ConversationWindow::load(&conn, "s", i64::MAX)
                .unwrap()
                .summary
                .is_none(),
            "a retained anchor ID cannot preserve a summary of edited input"
        );
        assert_eq!(
            hydrate_llm_history(&conn, "s", i64::MAX).unwrap()[0].content,
            "User corrected the original instruction"
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM context_summaries WHERE id='legacy'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn private_protocol_confirmation_settlement_keeps_exact_native_result_and_opaque_items() {
        for (success, output) in [
            (true, "Confirmation approved: written"),
            (false, "Confirmation rejected: the operation was not run."),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let state = private_protocol_confirmation_fixture(dir.path());
            let mut conn = state.db.lock().unwrap();
            let initial = hydrate_llm_history(&conn, "s1", 100).unwrap();
            let pending = load_pending_confirmation(&conn, "s1", "msg-1", "call-1").unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            settle_pending_confirmation_in_tx(
                &tx, "s1", "msg-1", "call-1", &pending, success, output,
            )
            .unwrap();
            tx.commit().unwrap();
            let replay = hydrate_llm_history(&conn, "s1", 100).unwrap();
            assert_eq!(replay[1].content, output);
            assert_eq!(replay[1].tool_call_id.as_deref(), Some("call-1"));
            assert_eq!(
                serde_json::to_value(&replay[0].protocol_state).unwrap(),
                serde_json::to_value(&initial[0].protocol_state).unwrap()
            );
            let metadata: String = conn
                .query_row(
                    "SELECT metadata FROM messages WHERE id='msg-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&metadata).unwrap()["fixtureExtra"],
                "preserved"
            );
            let ui_result: String = conn
                .query_row(
                    "SELECT content FROM messages WHERE id='tool-msg-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(ui_result, output);
        }
    }

    #[test]
    fn private_protocol_desktop_arm_finish_and_cancel_refresh_native_ledger_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let state = private_protocol_confirmation_fixture(dir.path());
        let pending =
            load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").unwrap();
        {
            let mut conn = state.db.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            arm_confirmed_action_in_tx(&tx, "s1", "msg-1", "call-1", &pending).unwrap();
            tx.commit().unwrap();
            let replay = hydrate_llm_history(&conn, "s1", 100).unwrap();
            assert_eq!(replay[1].content, CONFIRMED_ACTION_INTERRUPTED);
        }
        assert!(prepare_task_continuation(&state, "s1", "msg-1")
            .unwrap_err()
            .contains("unknown result"));
        {
            let mut conn = state.db.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            finish_confirmed_action_in_tx(
                &tx,
                "s1",
                "msg-1",
                "call-1",
                &pending,
                true,
                "Confirmation approved: verified",
            )
            .unwrap();
            tx.commit().unwrap();
            let replay = hydrate_llm_history(&conn, "s1", 100).unwrap();
            assert_eq!(replay[1].content, "Confirmation approved: verified");
            assert_eq!(
                replay[0].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
                "approval-marker"
            );
        }
        assert!(prepare_task_continuation(&state, "s1", "msg-1")
            .unwrap()
            .content
            .contains("verified"));
        let cancelled = private_protocol_confirmation_fixture(dir.path());
        cancel_agent_task_impl(&cancelled, "s1", "msg-1").unwrap();
        let conn = cancelled.db.lock().unwrap();
        let replay = hydrate_llm_history(&conn, "s1", 100).unwrap();
        assert!(replay[1].content.contains("Confirmation cancelled"));
        assert_eq!(
            replay[0].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "approval-marker"
        );
    }

    #[test]
    fn private_protocol_edit_cutoff_and_prune_preserve_only_the_selected_prefix() {
        let conn = private_protocol_edit_fixture();
        let cutoff = hydrate_llm_history(&conn, "s", 30).unwrap();
        assert_eq!(cutoff.len(), 2);
        assert_eq!(
            cutoff[1].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "retained-marker"
        );
        let db = Arc::new(Mutex::new(conn));
        let run = ForegroundRunStore::new(db.clone())
            .begin(replacement_turn())
            .unwrap();
        assert_eq!(run.history_before_created_at, 30);
        let conn = db.lock().unwrap();
        let replay = hydrate_llm_history(&conn, "s", run.history_before_created_at).unwrap();
        assert_eq!(replay.len(), 2);
        assert_eq!(
            replay[1].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "retained-marker"
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages WHERE id = 'a2'", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
    }

    #[test]
    fn persisted_checkpoint_keeps_previous_summary_inside_untrusted_transcript() {
        let conn = private_protocol_edit_fixture();
        conn.execute(
            "INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id) VALUES('previous','s',?1,1,12,2,'auto_token_threshold','a1')",
            ["earlier-checkpoint: user requires drafts only; report still pending"],
        ).unwrap();
        let config = AgentConfig {
            context_summary: fetch_latest_summary(&conn, "s").unwrap(),
            ..AgentConfig::default()
        };
        let transcript = "user: report has now been verified; next check is read-only";
        let facts = Some("completed_steps: report readback");
        let prompt =
            persisted_checkpoint_prompt(CheckpointPolicy::Generic, &config, transcript, facts);
        let conversation = prompt.split_once("<conversation>\n").unwrap().1;
        assert!(
            conversation.contains(config.context_summary.as_deref().unwrap()),
            "a second checkpoint must carry the persisted earlier context"
        );
        assert!(conversation.contains(transcript));
        assert!(!conversation.contains("<verified-task-facts>"));
        assert!(prompt.contains("<verified-task-facts>\ncompleted_steps: report readback"));
        assert_eq!(
            persisted_checkpoint_prompt(
                CheckpointPolicy::Generic,
                &AgentConfig::default(),
                transcript,
                facts
            ),
            crate::agent::compaction::checkpoint_prompt(transcript, facts),
            "the first checkpoint keeps the existing prompt contract"
        );
    }

    #[test]
    fn foreground_checkpoint_policy_requires_active_workspace_ownership() {
        let legacy = Connection::open_in_memory().unwrap();
        legacy
            .execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY)")
            .unwrap();
        assert_eq!(
            foreground_checkpoint_policy(&legacy, "personal-main").unwrap(),
            CheckpointPolicy::Generic
        );

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions(id TEXT PRIMARY KEY, project_id TEXT);
             CREATE TABLE projects(id TEXT PRIMARY KEY, kind TEXT NOT NULL, active_session_id TEXT);
             INSERT INTO sessions VALUES
                ('personal-main', 'personal'), ('old-daily', 'personal'),
                ('project-main', 'owned-project'), ('not-owner', 'missing-owner'),
                ('unknown-kind', 'other'), ('unverified-daily', 'not-personal'),
                ('not-canonical', 'claimed-project');
             INSERT INTO projects VALUES
                ('personal','personal','personal-main'),
                ('owned-project','project','project-main'),
                ('other','unrecognized','unknown-kind'),
                ('not-personal','personal','unverified-daily'),
                ('wrong-owner','project','not-owner'),
                ('claimed-project','project','different-session');",
        )
        .unwrap();
        for (session, expected) in [
            ("personal-main", CheckpointPolicy::Daily),
            ("project-main", CheckpointPolicy::Project),
            ("old-daily", CheckpointPolicy::Generic),
            ("not-owner", CheckpointPolicy::Generic),
            ("unknown-kind", CheckpointPolicy::Generic),
            ("unverified-daily", CheckpointPolicy::Generic),
            ("not-canonical", CheckpointPolicy::Generic),
        ] {
            assert_eq!(
                foreground_checkpoint_policy(&conn, session).unwrap(),
                expected,
                "{session}"
            );
        }
    }

    #[tokio::test]
    async fn rolling_checkpoint_without_commitments_keeps_previous_anchor_and_history() {
        let conn = private_protocol_edit_fixture();
        conn.execute_batch(
            "UPDATE messages SET metadata=NULL;
             INSERT INTO context_summaries(id,session_id,summary,compressed_at,message_count_before,message_count_after,trigger,anchor_message_id)
             VALUES('prior','s','Pending user confirmation; do not send.',1,2,0,'auto_token_threshold','a1');",
        ).unwrap();
        conn.execute(
            "UPDATE messages SET content=?1 WHERE id='u2'",
            ["new task ".repeat(3000)],
        )
        .unwrap();
        let state = app_state_from_connection(conn);
        let budget = ForegroundContextBudget {
            estimated_tool_count: 0,
            context_window_tokens: 4096,
            max_output_tokens: 1024,
        };
        let summarize = |text: &str| CheckpointProvider {
            text: text.into(),
            stop_reason: crate::llm::StopReason::EndTurn,
            calls: Default::default(),
        };
        let rejected = auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &AgentConfig::default(),
            budget,
            &summarize("## Goal\nLatest task only"),
            false,
        )
        .await;
        assert!(rejected.unwrap_err().contains("continuing commitments"));
        {
            let conn = state.db.lock().unwrap();
            assert_eq!(
                fetch_latest_summary(&conn, "s").unwrap().as_deref(),
                Some("Pending user confirmation; do not send.")
            );
            assert_eq!(hydrate_llm_history(&conn, "s", i64::MAX).unwrap().len(), 2);
        }
        let accepted = auto_compress_if_needed(&state, None, "s", i64::MAX, &AgentConfig::default(), budget,
            &summarize("## Continuing Commitments\n- Pending user confirmation; do not send.\n\n## Goal\nLatest task only"), false).await.unwrap();
        assert!(accepted.is_some());
        assert_eq!(
            fetch_latest_summary(&state.db.lock().unwrap(), "s").unwrap(),
            accepted
        );
    }

    #[tokio::test]
    async fn private_protocol_auto_compression_keeps_opaque_ledger_without_summary_merge() {
        let conn = private_protocol_edit_fixture();
        let before: String = conn
            .query_row("SELECT metadata FROM messages WHERE id='a1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let state = app_state_from_connection(conn);
        let provider = CheckpointProvider {
            text: "must not be used".into(),
            stop_reason: crate::llm::StopReason::EndTurn,
            calls: Default::default(),
        };
        assert!(auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &AgentConfig::default(),
            ForegroundContextBudget {
                estimated_tool_count: 0,
                context_window_tokens: 8192,
                max_output_tokens: 1024
            },
            &provider,
            false,
        )
        .await
        .unwrap()
        .is_none());
        assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        let conn = state.db.lock().unwrap();
        let after: String = conn
            .query_row("SELECT metadata FROM messages WHERE id='a1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(before, after);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM context_summaries", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "protocol-aware compaction is deferred; a text summary must not replace opaque state"
        );
    }

    #[tokio::test]
    async fn completed_working_checkpoint_survives_reopen_without_rewriting_native_archive() {
        struct ViewProvider;
        #[async_trait::async_trait]
        impl crate::llm::LlmProvider for ViewProvider {
            fn name(&self) -> &str {
                "working-checkpoint-fixture"
            }
            async fn chat(
                &self,
                messages: &[LlmMessage],
                tools: Option<&[crate::llm::ToolSchema]>,
                _: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<crate::llm::LlmResponse, String> {
                assert!(tools.is_none());
                assert!(messages[0].content.contains("以中文回答"));
                assert!(!messages[0].content.contains("retained-marker"));
                assert!(!messages[0].content.contains("pruned-marker"));
                let text = if messages[0].content.contains("<previous-checkpoint>") {
                    "## Continuing Commitments\n- 以中文回答；周末计划仍待用户确认，尚未执行。\n\n## Goal\n继续对话。"
                } else {
                    "以中文回答；周末计划仍待用户确认，尚未执行。"
                };
                Ok(crate::llm::LlmResponse::Text {
                    text: text.into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                })
            }
        }
        let conn = private_protocol_edit_fixture();
        conn.execute_batch("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES
            ('a1','s','a1','chat','completed','[]',11,11),('a2','s','a2','chat','completed','[]',31,31);").unwrap();
        conn.execute(
            "UPDATE messages SET content=?1 WHERE id='u1'",
            [format!(
                "以中文回答，周末计划先暂定。{}",
                "background ".repeat(3000)
            )],
        )
        .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("working.db");
        conn.execute("VACUUM INTO ?1", [path.to_string_lossy().as_ref()])
            .unwrap();
        drop(conn);
        let state = app_state_from_connection(Connection::open(&path).unwrap());
        let original: Vec<(String, String, Option<String>)> = {
            let conn = state.db.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT id,content,metadata FROM messages ORDER BY rowid")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        let mut config = AgentConfig::default();
        config.preferences.use_long_term_memory = true;
        let summary = auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &config,
            ForegroundContextBudget {
                estimated_tool_count: 0,
                context_window_tokens: 8192,
                max_output_tokens: 1024,
            },
            &ViewProvider,
            false,
        )
        .await
        .unwrap()
        .unwrap();
        drop(state);
        let conn = Connection::open(&path).unwrap();
        let window =
            crate::commands::foreground_history::ConversationWindow::load(&conn, "s", i64::MAX)
                .unwrap();
        assert_eq!(window.summary.as_deref(), Some(summary.as_str()));
        assert_eq!(window.ids, vec!["u2", "a2"]);
        let mut stmt = conn
            .prepare("SELECT id,content,metadata FROM messages ORDER BY rowid")
            .unwrap();
        let after: Vec<(String, String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            original, after,
            "checkpoint must not replace originals or opaque archive"
        );
        assert!(hydrate_llm_history(&conn, "s", i64::MAX)
            .unwrap()
            .iter()
            .any(|m| m.protocol_state.is_some()));
        drop(stmt);
        drop(conn);
        // Deterministic growth mechanics, not a model-quality or multi-day
        // score: many closed native turns must leave a smaller working window
        // while an archived attachment remains independently readable.
        let state = app_state_from_connection(Connection::open(&path).unwrap());
        let mut old_reference = serde_json::Value::Null;
        for i in 0..24 {
            {
                let conn = state.db.lock().unwrap();
                let parent: String = conn
                    .query_row(
                        "SELECT leaf_message_id FROM sessions WHERE id='s'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                let user = format!("grow-{i}-u");
                let reply = format!("grow-{i}-a");
                let metadata = crate::commands::foreground_text_attachments::metadata(&[
                    crate::commands::foreground_text_attachments::TextAttachment {
                        name: format!("note-{i}.txt"),
                        text: format!("DOC-{i}-ORIGINAL {}", "background ".repeat(400)),
                        reference_only: false,
                    },
                ]);
                conn.execute("INSERT INTO messages(id,session_id,role,content,metadata,parent_id,created_at) VALUES(?1,'s','user','聊聊这个话题',?2,?3,?4)",params![user,metadata,parent,100+i*2]).unwrap();
                conn.execute("INSERT INTO messages(id,session_id,role,content,metadata,parent_id,created_at) SELECT ?1,'s','assistant','好的，先聊当前话题。',metadata,?2,?3 FROM messages WHERE id='a2'",params![reply,user,101+i*2]).unwrap();
                conn.execute("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES(?1,'s',?1,'chat','completed','[]',?2,?2)",params![reply,101+i*2]).unwrap();
                if i == 1 {
                    conn.execute(
                        "UPDATE task_runs SET status='needs_attention' WHERE id=?1",
                        [&reply],
                    )
                    .unwrap();
                    conn.execute("INSERT INTO agent_run_events(id,run_id,session_id,sequence,event_type,payload,created_at) VALUES('growth-provider-failure',?1,'s',1,'Error',?2,?3)",params![reply,serde_json::json!({"type":"Error","data":{"code":"LlmError","message":"request ended before dispatch","recoverable":true,"turn_id":null}}).to_string(),101+i*2]).unwrap();
                }
                conn.execute(
                    "UPDATE sessions SET leaf_message_id=?1 WHERE id='s'",
                    [reply],
                )
                .unwrap();
                if i == 0 {
                    old_reference =
                        crate::commands::foreground_context_recall::checkpoint_reference(
                            &conn, "s", &user,
                        )
                        .unwrap()
                        .unwrap();
                }
            }
            auto_compress_if_needed(
                &state,
                None,
                "s",
                i64::MAX,
                &config,
                ForegroundContextBudget {
                    estimated_tool_count: 0,
                    context_window_tokens: 8192,
                    max_output_tokens: 1024,
                },
                &ViewProvider,
                false,
            )
            .await
            .unwrap();
        }
        {
            let conn = state.db.lock().unwrap();
            let history = crate::commands::foreground_history::CheckpointHistory::load(
                &conn,
                "s",
                i64::MAX,
                true,
            )
            .unwrap()
            .unwrap();
            let active: usize = history.messages.iter().map(|m| m.2.len()).sum();
            let archived:i64=conn.query_row("SELECT sum(length(CAST(content AS BLOB))+length(CAST(COALESCE(metadata,'') AS BLOB))) FROM messages WHERE session_id='s'",[],|r|r.get(0)).unwrap();
            assert!(
                active * 2 < archived as usize,
                "active={active}, archive={archived}"
            );
            assert!(
                conn.query_row::<i64, _, _>("SELECT count(*) FROM context_summaries", [], |r| r
                    .get(0))
                    .unwrap()
                    >= 3
            );
            assert_eq!(
                conn.query_row::<i64, _, _>("SELECT count(*) FROM messages", [], |r| r.get(0))
                    .unwrap(),
                52
            );
        }
        let mut registry = crate::agent::ToolRegistry::empty();
        crate::commands::foreground_context_recall::register(
            &mut registry,
            state.db.clone(),
            "s".into(),
        );
        let restored=registry.execute(&crate::agent::ToolCall::new("read_conversation".into(),serde_json::json!({"message_id":old_reference["message_id"],"revision":old_reference["revision"],"attachment_index":0})),"growth-read",std::path::Path::new(".")).result;
        assert!(
            restored.success && restored.content.contains("DOC-0-ORIGINAL"),
            "{}",
            restored.content
        );
    }

    #[tokio::test]
    async fn checkpoint_rejects_source_mutations_during_summary_inference() {
        struct EditingProvider(Arc<Mutex<rusqlite::Connection>>, &'static str);
        #[async_trait::async_trait]
        impl crate::llm::LlmProvider for EditingProvider {
            fn name(&self) -> &str {
                "editing-checkpoint-fixture"
            }
            async fn chat(
                &self,
                _: &[crate::llm::Message],
                _: Option<&[crate::llm::ToolSchema]>,
                _: Option<&crate::llm::ThinkingSettings>,
            ) -> Result<crate::llm::LlmResponse, String> {
                self.0.lock().unwrap().execute(self.1, []).unwrap();
                Ok(crate::llm::LlmResponse::Text {
                    text: "A stale but concise checkpoint".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                })
            }
        }
        for mutation in [
            "UPDATE messages SET content='A newer user correction' WHERE id='u1'",
            "UPDATE task_run_facts SET facts_json=json_set(facts_json,'$.goal','A newer fact') WHERE task_run_id='a1'",
            "UPDATE task_runs SET status='awaiting_confirmation' WHERE id='a1'",
            "INSERT INTO agent_run_events(id,run_id,session_id,sequence,event_type,payload,created_at) VALUES('late','a1','s',1,'ToolExecutionEnd','{}',11)",
        ] {
        let conn = private_protocol_edit_fixture();
        conn.execute(
            "UPDATE messages SET metadata=NULL,content=?1",
            ["source ".repeat(1000)],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES
            ('a1','s','a1','chat','completed','[]',11,11),('a2','s','a2','chat','completed','[]',31,31);").unwrap();
        persist_task_facts(&conn,"a1","s","a1",&TaskFacts::new("original fact"),11).unwrap();
        let state = app_state_from_connection(conn);
        let provider = EditingProvider(state.db.clone(),mutation);
        let error = auto_compress_if_needed(
            &state,
            None,
            "s",
            i64::MAX,
            &AgentConfig::default(),
            ForegroundContextBudget {
                estimated_tool_count: 0,
                context_window_tokens: 4096,
                max_output_tokens: 1024,
            },
            &provider,
            false,
        )
        .await
        .unwrap_err();
        assert!(error.contains("source changed"), "{error}");
        let conn = state.db.lock().unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM context_summaries", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        if mutation.starts_with("UPDATE messages") { assert_eq!(
            hydrate_llm_history(&conn, "s", i64::MAX).unwrap()[0].content,
            "A newer user correction"
        ); }
        }
    }

    #[test]
    fn private_protocol_unknown_metadata_version_fails_closed_without_secret_errors() {
        let conn = private_protocol_edit_fixture();
        conn.execute("UPDATE messages SET metadata=?1 WHERE id='a1'", [r#"{"privateProtocolTranscript":{"version":2,"messages":[],"secret":"opaque-marker"}}"#]).unwrap();
        let error = hydrate_llm_history(&conn, "s", 30).unwrap_err();
        assert!(!error.contains("opaque-marker"));
    }

    #[test]
    fn invalid_or_busy_turns_fail_without_transcript_or_run_effects() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let state = app_state_from_connection(conn);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        for (role, content, files) in [
            (
                "user",
                "read",
                serde_json::json!([{ "name": "../private.txt", "text": "data" }]),
            ),
            (
                "assistant",
                "read",
                serde_json::json!([{ "name": "notes.txt", "text": "data" }]),
            ),
            ("user", "", serde_json::json!([])),
            (
                "user",
                "read",
                serde_json::json!([{ "name": "notes.txt", "text": "a".repeat(16 * 1024 + 1) }]),
            ),
        ] {
            let req: SendMessageRequest = serde_json::from_value(serde_json::json!({
                "sessionId": "uncreated", "role": role, "content": content, "textAttachments": files,
            })).unwrap();
            assert!(runtime
                .block_on(send_message_from_dev_http(&state, req))
                .is_err());
        }
        let conn = state.db.lock().unwrap();
        for table in ["messages", "task_runs", "usage_stats"] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "invalid attachments must not write {table}");
        }
        conn.execute_batch("INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s', 'test', 1, 1);
            INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('u', 's', 'user', 'original', 1);
            INSERT INTO messages (id, session_id, role, content, parent_id, created_at) VALUES ('a', 's', 'assistant', 'original reply', 'u', 2);
            UPDATE sessions SET leaf_message_id = 'a' WHERE id = 's';").unwrap();
        drop(conn);
        let occupied = state.steering.try_start_run("s").unwrap();
        let req = serde_json::from_value(serde_json::json!({
            "sessionId": "s", "messageId": "u", "content": "replacement",
        }))
        .unwrap();
        assert!(runtime
            .block_on(edit_and_resend_message_impl(&state, None, req))
            .is_err());
        assert!(delete_message_impl(&state, None, "u").is_err());
        assert!(update_message_content_impl(&state, None, "u", "changed").is_err());
        assert!(state.steering.try_start_run("s").is_err());
        let conn = state.db.lock().unwrap();
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            conn.query_row(
                "SELECT leaf_message_id FROM sessions WHERE id='s'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "a"
        );
        assert_eq!(
            conn.query_row("SELECT content FROM messages WHERE id='u'", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "original"
        );
        conn.execute_batch("INSERT INTO sessions (id,title,created_at,updated_at) VALUES ('other','Other',1,1);
            INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('other-user','other','user','other',1);").unwrap();
        drop(conn);
        // A busy session must not freeze another workspace's idle history.
        update_message_content_impl(&state, None, "other-user", "updated").unwrap();
        state
            .db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER reject_delete BEFORE DELETE ON messages
            WHEN OLD.id='other-user' BEGIN SELECT RAISE(ABORT,'forced delete failure'); END;",
            )
            .unwrap();
        assert!(delete_message_impl(&state, None, "other-user").is_err());
        assert!(
            state.steering.try_start_run("other").is_ok(),
            "failed mutation must release the session slot"
        );
        state
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_delete")
            .unwrap();
        delete_message_impl(&state, None, "other-user").unwrap();
        assert!(update_message_content_impl(&state, None, "other-user", "missing").is_err());
        drop(occupied);
        state.db.lock().unwrap().execute_batch("INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('off-branch','s','assistant','other branch',3);
            INSERT INTO messages (id,session_id,role,content,tool_call_id,created_at) VALUES ('off-tool','s','tool','legacy tool','off-branch',4);").unwrap();
        delete_message_impl(&state, None, "off-branch").unwrap();
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT leaf_message_id FROM sessions WHERE id='s'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "a"
        );
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE id IN ('off-branch','off-tool')",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        delete_message_impl(&state, None, "u").unwrap();
        let conn = state.db.lock().unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE session_id='s'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT leaf_message_id FROM sessions WHERE id='s'",
                [],
                |row| row.get::<_, Option<String>>(0)
            )
            .unwrap(),
            None
        );
    }

    fn replacement_turn() -> BeginForegroundTurn {
        BeginForegroundTurn {
            session_id: "s".into(),
            user_message_id: "u2".into(),
            reply_id: "edit-reply".into(),
            role: "user".into(),
            content: "replacement".into(),
            text_attachments: Vec::new(),
            user_turn: ForegroundUserTurn::Replace,
            now: 100,
        }
    }

    fn edit_transcript(db: &Arc<Mutex<Connection>>) -> Vec<serde_json::Value> {
        let conn = db.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id,session_id,role,content,parent_id,metadata,created_at,is_provisional FROM messages ORDER BY id").unwrap();
        stmt.query_map([], |row| {
            Ok(serde_json::json!([
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
            ]))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    #[test]
    fn edit_resend_preserves_the_original_snapshot_and_validates_before_pruning() {
        let conn = private_protocol_edit_fixture();
        conn.execute(
            "UPDATE messages SET metadata=?1 WHERE id='u2'",
            [r#"{"textAttachments":[{"name":"photo.png","text":"invalid"}]}"#],
        )
        .unwrap();
        let db = Arc::new(Mutex::new(conn));
        let store = ForegroundRunStore::new(db.clone());
        let before = edit_transcript(&db);
        assert!(store.begin(replacement_turn()).is_err());
        assert_eq!(edit_transcript(&db), before);

        let files = vec![foreground_text_attachments::TextAttachment {
            name: "notes.txt".into(),
            text: "original snapshot".into(),
            reference_only: false,
        }];
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET metadata=?1 WHERE id='u2'",
                [foreground_text_attachments::compressed_metadata(
                    foreground_text_attachments::metadata(&files).as_deref(),
                )],
            )
            .unwrap();
        let before = edit_transcript(&db);
        for (session, message, role) in [
            ("other", "u2", "user"),
            ("s", "a2", "user"),
            ("s", "missing", "user"),
            ("s", "u2", "assistant"),
        ] {
            let mut input = replacement_turn();
            input.session_id = session.into();
            input.user_message_id = message.into();
            input.role = role.into();
            assert!(store.begin(input).is_err());
            assert_eq!(edit_transcript(&db), before);
        }
        // A declined admission is still a true no-op for a valid replacement.
        assert!(matches!(
            store
                .begin_with_admission(replacement_turn(), |_| Ok(ForegroundRunAdmission::Skip))
                .unwrap(),
            ForegroundRunBeginResult::Skipped
        ));
        assert_eq!(edit_transcript(&db), before);
        assert_eq!(
            db.lock()
                .unwrap()
                .query_row(
                    "SELECT leaf_message_id FROM sessions WHERE id='s'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "a2"
        );

        let mut input = replacement_turn();
        input.content.clear(); // Attachment-only edits use the original snapshots.
        input.text_attachments = vec![foreground_text_attachments::TextAttachment {
            name: "forged.txt".into(),
            text: "not the original".into(),
            reference_only: false,
        }];
        let run = store.begin(input).unwrap();
        assert_eq!(run.history_before_created_at, 30);
        assert_eq!(run.text_attachments, files);
        let conn = db.lock().unwrap();
        let (body, parent, metadata): (String, String, String) = conn
            .query_row(
                "SELECT content,parent_id,metadata FROM messages WHERE id='u2'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(body, "");
        assert_eq!(parent, "a1");
        assert_eq!(
            foreground_text_attachments::from_metadata(Some(&metadata)).unwrap(),
            files
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages WHERE id='a2'", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT leaf_message_id FROM sessions WHERE id='s'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "u2"
        );
    }

    #[test]
    fn edit_resend_can_reuse_the_same_user_message_id_repeatedly() {
        let conn = private_protocol_edit_fixture();
        conn.execute("INSERT INTO messages (id,session_id,role,content,tool_call_id,created_at) VALUES ('legacy-tool','s','tool','legacy result','a2',32)", []).unwrap();
        let db = Arc::new(Mutex::new(conn));
        let store = ForegroundRunStore::new(db.clone());
        let before = edit_transcript(&db);
        for table in ["messages", "task_runs"] {
            db.lock().unwrap().execute_batch(&format!("CREATE TRIGGER reject_edit BEFORE INSERT ON {table}
                WHEN NEW.id='edit-reply' BEGIN SELECT RAISE(ABORT,'forced reservation failure'); END;")).unwrap();
            assert!(store.begin(replacement_turn()).is_err());
            assert_eq!(
                edit_transcript(&db),
                before,
                "failed {table} insert must restore the original branch"
            );
            let conn = db.lock().unwrap();
            assert_eq!(
                conn.query_row(
                    "SELECT leaf_message_id FROM sessions WHERE id='s'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                "a2"
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM task_runs", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0
            );
            conn.execute_batch("DROP TRIGGER reject_edit").unwrap();
        }
        for (now, reply, cutoff) in [(100, "edit-1", 30), (200, "edit-2", 100)] {
            let mut input = replacement_turn();
            input.now = now;
            input.reply_id = reply.into();
            let run = store.begin(input).unwrap();
            assert_eq!(run.history_before_created_at, cutoff);
            assert!(store.recover_interrupted_run(&run, now + 1).unwrap());
            let conn = db.lock().unwrap();
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM messages WHERE id='u2' AND parent_id='a1'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                4
            );
            assert_eq!(
                conn.query_row(
                    "SELECT leaf_message_id FROM sessions WHERE id='s'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                reply
            );
            assert!(!conn
                .prepare("PRAGMA foreign_key_check")
                .unwrap()
                .exists([])
                .unwrap());
        }
    }

    #[test]
    fn usable_context_uses_the_selected_model_window() {
        let agent_config = crate::agent::AgentConfig::default();
        let deepseek = crate::llm::ProviderConfig {
            provider: "deepseek".to_string(),
            model: "deepseek-chat".to_string(),
            ..Default::default()
        };
        let custom = crate::llm::ProviderConfig {
            provider: "custom".to_string(),
            model: "internal-model".to_string(),
            ..Default::default()
        };

        let budget = |config: &crate::llm::ProviderConfig| ForegroundContextBudget {
            estimated_tool_count: 15,
            context_window_tokens: crate::llm::context_window_tokens(config),
            max_output_tokens: config.max_tokens as usize,
        };
        let deepseek_budget = usable_context_tokens(&agent_config, budget(&deepseek)).unwrap();
        let custom_budget = usable_context_tokens(&agent_config, budget(&custom)).unwrap();

        assert!(deepseek_budget > custom_budget);
        assert_eq!(deepseek_budget - custom_budget, 1_000_000 - 8_192);
    }

    #[test]
    fn live_compaction_uses_bound_limits_without_small_window_floor_or_fallback() {
        let config = AgentConfig::default();
        let system = estimate_system_prompt_tokens(&config, 15);
        for window in [system + 1025, 8192, 1_000_000] {
            let budget = ForegroundContextBudget {
                estimated_tool_count: 15,
                context_window_tokens: window,
                max_output_tokens: 1024,
            };
            let (threshold, tail) = live_context_compaction_budget(&config, budget).unwrap();
            assert!(0 < tail && tail <= threshold);
            assert!(threshold <= window - system - 1024);
        }
        for output in [8192 - system, 8192] {
            assert!(
                live_context_compaction_budget(
                    &config,
                    ForegroundContextBudget {
                        estimated_tool_count: 15,
                        context_window_tokens: 8192,
                        max_output_tokens: output,
                    }
                )
                .is_err(),
                "invalid limits must not become a default 8192-token budget"
            );
        }
    }

    #[test]
    fn small_context_reserves_rendered_persona_text_before_history() {
        let mut config = AgentConfig::default();
        let base = estimate_system_prompt_tokens(&config, 0);
        let budget = ForegroundContextBudget {
            estimated_tool_count: 0,
            context_window_tokens: base + 1024 + 512,
            max_output_tokens: 1024,
        };
        assert_eq!(usable_context_tokens(&config, budget).unwrap(), 512);
        config.persona_description = "设".repeat(4096);
        assert!(usable_context_tokens(&config, budget).is_err());
        config.persona_description.clear();
        config.persona_name = "长".repeat(100);
        config.persona_supplement = "{{char}}".repeat(64);
        assert!(estimate_tokens(&config.persona_supplement) < 512);
        assert!(
            usable_context_tokens(&config, budget).is_err(),
            "reserve for expanded labels, not their short source text"
        );
    }

    #[tokio::test]
    async fn persisted_checkpoint_uses_bound_provider_and_retains_history_on_invalid_output() {
        use crate::llm::StopReason;
        for (text, stop_reason, accepted) in [
            ("partial".into(), StopReason::MaxTokens, false),
            (" ".into(), StopReason::EndTurn, false),
            ("x".repeat(30_000), StopReason::EndTurn, false),
            (
                "Concise supported checkpoint".into(),
                StopReason::EndTurn,
                true,
            ),
        ] {
            for transparent_ledger in [false, true] {
                let conn = private_protocol_edit_fixture();
                conn.execute(
                    "UPDATE messages SET metadata=NULL, content=?1",
                    ["source ".repeat(1000)],
                )
                .unwrap();
                if transparent_ledger {
                    let metadata =
                        crate::commands::foreground_history::private_transcript_metadata(&[
                            crate::llm::Message {
                                role: "assistant".into(),
                                content: "source ".repeat(1000),
                                tool_calls: None,
                                tool_call_id: None,
                                tool_images: vec![],
                                protocol_state: None,
                            },
                        ])
                        .unwrap()
                        .unwrap();
                    conn.execute(
                        "UPDATE messages SET metadata=?1 WHERE role='assistant'",
                        [metadata],
                    )
                    .unwrap();
                }
                let state = app_state_from_connection(conn);
                let provider = CheckpointProvider {
                    text: text.clone(),
                    stop_reason: stop_reason.clone(),
                    calls: Default::default(),
                };
                let result = auto_compress_if_needed(
                    &state,
                    None,
                    "s",
                    i64::MAX,
                    &AgentConfig::default(),
                    ForegroundContextBudget {
                        estimated_tool_count: 0,
                        context_window_tokens: 4096,
                        max_output_tokens: 1024,
                    },
                    &provider,
                    false,
                )
                .await;
                assert_eq!(result.ok().flatten().is_some(), accepted);
                assert_eq!(provider.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
                let conn = state.db.lock().unwrap();
                let summaries: i64 = conn
                    .query_row("SELECT count(*) FROM context_summaries", [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                let marked: i64 = conn
                .query_row(
                    "SELECT count(*) FROM messages WHERE metadata LIKE '%\"compressed\": true%'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
                assert_eq!(summaries, i64::from(accepted));
                assert_eq!(
                    marked, 0,
                    "the checkpoint does not mutate its original sources"
                );
                if accepted {
                    assert!(fetch_latest_summary(&conn, "s").unwrap().is_some());
                    assert_eq!(
                        hydrate_llm_history(&conn, "s", i64::MAX).unwrap().len(),
                        2,
                        "completed turns before the anchor stay archived, not replayed"
                    );
                }
            }
        }
    }

    #[test]
    fn execution_permission_validation_fails_closed() {
        assert_eq!(normalize_agent_execution_permission("ask").unwrap(), "ask");
        assert_eq!(
            normalize_agent_execution_permission("workspace_auto").unwrap(),
            "workspace_auto"
        );
        assert_eq!(
            normalize_agent_execution_permission("full_access").unwrap(),
            "full_access"
        );
        assert!(normalize_agent_execution_permission("always_yes").is_err());
    }

    #[test]
    fn execution_permission_uses_the_persisted_value_for_new_agent_runs() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 1)",
            params![AGENT_EXECUTION_PERMISSION_KEY, "full_access"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_permission_grants (scope, permission, expires_at, updated_at)
             VALUES ('global', 'full_access', NULL, 1)",
            [],
        )
        .unwrap();

        assert_eq!(
            agent_execution_permission_from_conn(&conn).unwrap(),
            "full_access"
        );
        conn.execute("DELETE FROM agent_permission_grants", [])
            .unwrap();
        assert_eq!(
            agent_execution_permission_from_conn(&conn).unwrap(),
            "ask",
            "a current grants table must never resurrect legacy full access"
        );
        conn.execute("DROP TABLE agent_permission_grants", [])
            .unwrap();
        assert_eq!(
            agent_execution_permission_from_conn(&conn).unwrap(),
            "full_access",
            "legacy settings apply only when the grants table is absent"
        );
        conn.execute(
            "UPDATE settings SET value='invalid' WHERE key=?1",
            [AGENT_EXECUTION_PERMISSION_KEY],
        )
        .unwrap();
        assert_eq!(agent_execution_permission_from_conn(&conn).unwrap(), "ask");
    }

    #[test]
    fn bind_session_provider_always_overwrites() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('s1', 'test', 1, 1)",
            [],
        )
        .unwrap();

        bind_session_provider_in_conn(&conn, "s1", "anthropic", "claude-test", 2).unwrap();
        bind_session_provider_in_conn(&conn, "s1", "openai", "gpt-test", 3).unwrap();
        bind_session_provider_in_conn(&conn, "s1", "deepseek", "v3", 4).unwrap();

        let binding: (Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT agent_provider, agent_model, updated_at FROM sessions WHERE id = 's1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(binding.0.as_deref(), Some("deepseek"));
        assert_eq!(binding.1.as_deref(), Some("v3"));
        assert_eq!(binding.2, 4, "the last binding overwrites the previous one");

        let empty_error = bind_session_provider_in_conn(&conn, "s1", "", "", 5)
            .expect_err("empty provider identity must fail closed");
        assert!(empty_error.contains("must be configured"));
    }
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    #[test]
    fn hydrate_agent_steps_restores_tool_calls_for_assistant_messages() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE agent_steps (
                id TEXT PRIMARY KEY,
                call_id TEXT,
                session_id TEXT NOT NULL,
                thought TEXT,
                tool_name TEXT NOT NULL,
                tool_input TEXT,
                tool_output TEXT,
                mcp_schema_version TEXT,
                success INTEGER NOT NULL DEFAULT 1,
                latency_ms INTEGER,
                seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_steps (id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
             VALUES ('step-1', 's1', 'recall_memories', '{\"query\":\"Rust\"}', '[preference] User likes Rust', 1, 1, 42)",
            [],
        )
        .unwrap();

        let mut messages = vec![Message {
            id: "m1".to_string(),
            session_id: "s1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "Done".to_string(),
            created_at: 42,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];

        hydrate_agent_steps(&conn, &mut messages).unwrap();

        let calls = messages[0].tool_calls.as_ref().unwrap();
        let results = messages[0].tool_results.as_ref().unwrap();
        assert_eq!(calls[0].id, "step-1");
        assert_eq!(calls[0].name, "recall_memories");
        assert_eq!(calls[0].arguments, "{\"query\":\"Rust\"}");
        assert_eq!(results[0].output, "[preference] User likes Rust");
        assert!(results[0].success);
    }

    #[test]
    fn hydrate_agent_steps_restores_results_when_calls_are_already_inline() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE agent_steps (
                id TEXT PRIMARY KEY, call_id TEXT, session_id TEXT NOT NULL,
                thought TEXT, tool_name TEXT NOT NULL, tool_input TEXT,
                tool_output TEXT, mcp_schema_version TEXT, success INTEGER NOT NULL DEFAULT 1,
                latency_ms INTEGER, seq INTEGER NOT NULL, created_at INTEGER NOT NULL
            );
            INSERT INTO agent_steps
                (id, call_id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
            VALUES
                ('step-1', 'call-1', 's1', 'create_automation', '{}', 'created', 1, 1, 42);
            "#,
        )
        .unwrap();

        let inline_calls = vec![ToolCallInfo {
            id: "call-1".to_string(),
            name: "create_automation".to_string(),
            arguments: "{}".to_string(),
        }];
        let mut messages = vec![Message {
            id: "m1".to_string(),
            session_id: "s1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "Automation created".to_string(),
            created_at: 42,
            parent_id: None,
            is_deleted: None,
            tool_calls: Some(inline_calls.clone()),
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];

        hydrate_agent_steps(&conn, &mut messages).unwrap();

        assert_eq!(
            messages[0].tool_calls.as_ref().unwrap()[0].id,
            inline_calls[0].id
        );
        let results = messages[0].tool_results.as_ref().unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].call_id, "call-1");
        assert!(results[0].success);
        assert_eq!(results[0].output, "created");
    }

    #[test]
    fn persist_tool_results_keeps_reused_provider_call_ids_from_separate_slices() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE messages (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
                content TEXT NOT NULL, tool_call_id TEXT, tool_name TEXT, created_at INTEGER NOT NULL
            );
            CREATE TABLE agent_steps (
                id TEXT PRIMARY KEY, call_id TEXT, session_id TEXT NOT NULL,
                tool_name TEXT NOT NULL, tool_input TEXT, tool_output TEXT,
                mcp_schema_version TEXT, success INTEGER NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();
        let calls = [ToolCallInfo {
            id: "call_00reused".to_string(),
            name: "write_file".to_string(),
            arguments: r#"{"path":"first.txt"}"#.to_string(),
        }];
        let first = [ToolResultInfo {
            call_id: "call_00reused".to_string(),
            tool_name: "write_file".to_string(),
            success: true,
            output: "first result".to_string(),
            error: None,
            confirmation_required: false,
            confirmation_status: None,
        }];
        let mut second = first.clone();
        second[0].output = "second result".to_string();

        persist_tool_results(&conn, "s1", 10, Some(&calls), &first).unwrap();
        persist_tool_results(&conn, "s1", 11, Some(&calls), &second).unwrap();

        let message_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE tool_call_id = 'call_00reused'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let step_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_steps WHERE call_id = 'call_00reused'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let unique_step_ids: i64 = conn
            .query_row(
                "SELECT COUNT(DISTINCT id) FROM agent_steps WHERE call_id = 'call_00reused'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        assert_eq!(message_count, 2);
        assert_eq!(step_count, 2);
        assert_eq!(unique_step_ids, 2);
    }

    // These compact fixtures exercise legacy inline protocol payloads, not a
    // legacy database reader. Supply the current selected-ancestry contract.
    fn select_legacy_history_fixture(conn: &rusqlite::Connection, leaf: &str) {
        conn.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY,leaf_message_id TEXT REFERENCES messages(id));
          CREATE TABLE context_summaries(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),summary TEXT NOT NULL,anchor_message_id TEXT REFERENCES messages(id),compressed_at INTEGER NOT NULL);
          ALTER TABLE messages ADD COLUMN parent_id TEXT REFERENCES messages(id);
          ALTER TABLE messages ADD COLUMN is_provisional INTEGER NOT NULL DEFAULT 0;
          UPDATE messages SET parent_id=(SELECT older.id FROM messages older
            WHERE older.session_id=messages.session_id AND older.role!='tool'
              AND (older.created_at<messages.created_at OR (older.created_at=messages.created_at AND older.rowid<messages.rowid))
            ORDER BY older.created_at DESC,older.rowid DESC LIMIT 1) WHERE role!='tool';").unwrap();
        conn.execute(
            "INSERT INTO sessions(id,leaf_message_id) VALUES('s1',?1)",
            [leaf],
        )
        .unwrap();
    }

    #[test]
    fn hydrate_llm_history_restores_native_tool_result_pairs() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        // After migration 034 the assistant message carries its tool_calls
        // inline and each tool result is a separate `role='tool'` row. The
        // hydrator must reconstruct the assistant-tool / tool-result exchange
        // directly from these columns, without joining agent_steps.
        conn.execute_batch(
            r#"
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT,
                tool_calls TEXT,
                tool_call_id TEXT,
                tool_name TEXT,
                created_at INTEGER NOT NULL
            );
            INSERT INTO messages VALUES
                ('u1', 's1', 'user', 'read notes', NULL, NULL, NULL, NULL, 1);
            INSERT INTO messages VALUES
                ('call-1', 's1', 'assistant', 'Found the note.',
                 NULL,
                 '[{"id":"call-1","name":"read_file","arguments":{"path":"notes.txt"}}]',
                 NULL, NULL, 2);
            INSERT INTO messages VALUES
                ('t1', 's1', 'tool', 'hello', NULL, NULL, 'call-1', 'read_file', 2);
            "#,
        )
        .unwrap();

        select_legacy_history_fixture(&conn, "call-1");
        let history = hydrate_llm_history(&conn, "s1", 3).unwrap();

        assert_eq!(history.len(), 3);
        assert_eq!(history[1].role, "assistant");
        let calls = history[1].tool_calls.as_ref().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call-1");
        assert_eq!(calls[0].name, "read_file");
        assert_eq!(history[2].role, "tool");
        assert_eq!(history[2].tool_call_id.as_deref(), Some("call-1"));
        assert_eq!(history[2].content, "hello");
    }

    /// Regression: after `handleRegenerateMessage` sends the same user message
    /// again, the model must see its previous tool calls and results in the
    /// hydrator output. Without this, the model has no idea what it already
    /// tried and ends up re-running the same tools until the soft
    /// LoopGuards pause the run.
    #[test]
    fn hydrate_llm_history_survives_resend_of_same_user_message() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT,
                tool_calls TEXT,
                tool_call_id TEXT,
                tool_name TEXT,
                created_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();

        // Turn 1: user asks, assistant calls read_file, tool returns content.
        conn.execute(
            "INSERT INTO messages VALUES
                ('u1', 's1', 'user', 'read notes', NULL, NULL, NULL, NULL, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages VALUES
                ('c1', 's1', 'assistant', 'Here are the notes.',
                 NULL,
                 '[{\"id\":\"c1\",\"name\":\"read_file\",\"arguments\":{\"path\":\"notes.txt\"}}]',
                 NULL, NULL, 2)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages VALUES
                ('t1', 's1', 'tool', 'hello world', NULL, NULL, 'c1', 'read_file', 2)",
            [],
        )
        .unwrap();

        // Turn 2: the user re-sends the same question (handleRegenerateMessage
        // path). A new user message is appended, then the LLM history is
        // hydrated up to right before it.
        conn.execute(
            "INSERT INTO messages VALUES
                ('u1-dup', 's1', 'user', 'read notes', NULL, NULL, NULL, NULL, 3)",
            [],
        )
        .unwrap();

        select_legacy_history_fixture(&conn, "u1-dup");
        let history = hydrate_llm_history(&conn, "s1", 3).unwrap();

        // The hydrated history must contain the original assistant tool call
        // and tool result, so the model can see what it already did.
        let assistant_with_calls = history
            .iter()
            .find(|m| m.role == "assistant" && m.tool_calls.is_some())
            .expect("assistant message with tool_calls must survive resend");
        let calls = assistant_with_calls.tool_calls.as_ref().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "read_file");
        assert_eq!(calls[0].arguments, serde_json::json!({"path":"notes.txt"}));

        let tool_result = history
            .iter()
            .find(|m| m.role == "tool" && m.tool_call_id.as_deref() == Some("c1"))
            .expect("tool result for c1 must be hydrated");
        assert_eq!(tool_result.content, "hello world");
    }

    /// Regression: even when an `assistant` message has no `tool_calls` (a
    /// plain text reply), resend must still emit one user message and skip
    /// the call/result blocks. This guards the case where the previous
    /// assistant turn was a tool-less conversation.
    #[test]
    fn hydrate_llm_history_handles_conversational_turns() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT,
                tool_calls TEXT,
                tool_call_id TEXT,
                tool_name TEXT,
                created_at INTEGER NOT NULL
            );
            INSERT INTO messages VALUES
                ('u1', 's1', 'user', 'hi', NULL, NULL, NULL, NULL, 1);
            INSERT INTO messages VALUES
                ('a1', 's1', 'assistant', 'hello!', NULL, NULL, NULL, NULL, 2);
            INSERT INTO messages VALUES
                ('u2', 's1', 'user', 'hi again', NULL, NULL, NULL, NULL, 3);
            "#,
        )
        .unwrap();

        select_legacy_history_fixture(&conn, "u2");
        let history = hydrate_llm_history(&conn, "s1", 4).unwrap();

        assert_eq!(history.len(), 3);
        assert_eq!(history[0].role, "user");
        assert_eq!(history[0].content, "hi");
        assert_eq!(history[1].role, "assistant");
        assert!(history[1].tool_calls.is_none());
        assert_eq!(history[2].role, "user");
        assert_eq!(history[2].content, "hi again");
    }

    /// Regression: when a tool result's tool_call_id has no matching assistant
    /// message in the result window (e.g. the assistant was truncated by LIMIT 100
    /// or the tool result was written without its assistant), the hydrator must
    /// silently drop the orphan tool message rather than returning it and causing
    /// "tool result without preceding assistant" errors at the LLM provider.
    #[test]
    fn hydrate_llm_history_drops_orphan_tool_results() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                metadata TEXT,
                tool_calls TEXT,
                tool_call_id TEXT,
                tool_name TEXT,
                created_at INTEGER NOT NULL
            );
            -- user message
            INSERT INTO messages VALUES
                ('u1', 's1', 'user', 'do task', NULL, NULL, NULL, NULL, 1);
            -- assistant message with tool_calls. The assistant id is 'c1', matching the
            -- tool_call id inside the tool_calls JSON.
            INSERT INTO messages VALUES
                ('c1', 's1', 'assistant', 'Doing it.',
                 NULL,
                 '[{"id":"c1","name":"read_file","arguments":{"path":"x"}}]',
                 NULL, NULL, 2);
            -- tool result with tool_call_id='c1' — valid, matching the assistant above
            INSERT INTO messages VALUES
                ('t1', 's1', 'tool', 'file content', NULL, NULL, 'c1', 'read_file', 2);
            -- orphan tool result whose tool_call_id='unknown-id' — no matching assistant
            -- in the window. This must NOT appear in the hydrated history.
            INSERT INTO messages VALUES
                ('t2', 's1', 'tool', 'orphan output', NULL, NULL, 'unknown-id', 'read_file', 3);
            "#,
        )
        .unwrap();

        select_legacy_history_fixture(&conn, "c1");
        let history = hydrate_llm_history(&conn, "s1", 4).unwrap();

        // Must have 3 messages: user + assistant with tool_calls + tool result for c1
        assert_eq!(history.len(), 3, "orphan tool result must be dropped");
        assert_eq!(history[0].role, "user");
        assert_eq!(history[1].role, "assistant");
        assert!(history[1].tool_calls.is_some());
        assert_eq!(history[2].role, "tool");
        assert_eq!(history[2].tool_call_id.as_deref(), Some("c1"));

        // Verify no orphan remains by checking all tool results have valid call_ids
        for msg in &history {
            if msg.role == "tool" {
                assert_ne!(
                    msg.tool_call_id.as_deref(),
                    Some("unknown-id"),
                    "orphan tool result 'unknown-id' must not be in history"
                );
            }
        }
    }

    #[test]
    fn hydrate_task_runs_summarizes_agent_step_state() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE agent_steps (
                id TEXT PRIMARY KEY,
                call_id TEXT,
                session_id TEXT NOT NULL,
                thought TEXT,
                tool_name TEXT NOT NULL,
                tool_input TEXT,
                tool_output TEXT,
                mcp_schema_version TEXT,
                success INTEGER NOT NULL DEFAULT 1,
                latency_ms INTEGER,
                seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE task_runs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                goal TEXT NOT NULL,
                status TEXT NOT NULL,
                plan TEXT NOT NULL,
                confirmation_state TEXT NOT NULL DEFAULT 'none',
                resumable INTEGER NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0,
                completed_step_count INTEGER NOT NULL DEFAULT 0,
                continuation_context TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_steps (id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                "call-write",
                "session-1",
                "write_file",
                r#"{"path":"notes.md"}"#,
                "Confirmation required for side-effect tool 'write_file'.",
                0,
                1,
                101
            ],
        )
        .unwrap();

        let mut messages = vec![
            Message {
                id: "user-1".to_string(),
                session_id: "session-1".to_string(),
                role: "user".to_string(),
                text_attachments: Vec::new(),
                content: "Update my notes".to_string(),
                created_at: 100,
                parent_id: None,
                is_deleted: None,
                tool_calls: None,
                tool_results: None,
                task_run: None,
                task_facts: None,
            },
            Message {
                id: "assistant-1".to_string(),
                session_id: "session-1".to_string(),
                role: "assistant".to_string(),
                text_attachments: Vec::new(),
                content: "I need approval before writing.".to_string(),
                created_at: 101,
                parent_id: None,
                is_deleted: None,
                tool_calls: None,
                tool_results: None,
                task_run: None,
                task_facts: None,
            },
        ];

        hydrate_agent_steps(&conn, &mut messages).unwrap();
        hydrate_task_runs(&mut messages);

        let task_run = messages[1].task_run.as_ref().unwrap();
        assert_eq!(task_run.id, "assistant-1");
        assert_eq!(task_run.goal, "Update my notes");
        assert_eq!(task_run.status, "awaiting_confirmation");
        assert_eq!(task_run.confirmation_state, "pending");
        assert!(task_run.resumable);
        assert_eq!(task_run.plan, vec!["write_file"]);
    }

    #[test]
    fn soft_pause_text_only_controls_legacy_task_runs() {
        let message = Message {
            id: "assistant-paused".to_string(),
            session_id: "session-1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "已暂停，等待用户介入（side effect limit reached (10); user confirmation needed before more）。".to_string(),
            created_at: 101,
            parent_id: None,
            is_deleted: None,
            tool_calls: Some(vec![ToolCallInfo {
                id: "call-1".to_string(),
                name: "write_file".to_string(),
                arguments: r#"{"path":"item-01.md","content":"done"}"#.to_string(),
            }]),
            tool_results: Some(vec![ToolResultInfo {
                call_id: "call-1".to_string(),
                tool_name: "write_file".to_string(),
                success: true,
                output: "written".to_string(),
                error: None,
                confirmation_required: false,
                confirmation_status: None,
            }]),
            task_run: None,
            task_facts: None,
        };

        let current_run = summarize_task_run(&message, "Create fifty files".into()).unwrap();
        assert_eq!(current_run.status, "completed");
        assert!(!current_run.resumable);

        let task_run = summarize_legacy_task_run(&message, "Create fifty files".into()).unwrap();

        assert_eq!(task_run.status, "needs_attention");
        assert_eq!(task_run.confirmation_state, "none");
        assert!(task_run.resumable);
    }

    #[test]
    fn persist_task_run_stores_durable_summary() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE task_runs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                goal TEXT NOT NULL,
                status TEXT NOT NULL,
                plan TEXT NOT NULL,
                confirmation_state TEXT NOT NULL DEFAULT 'none',
                resumable INTEGER NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0,
                completed_step_count INTEGER NOT NULL DEFAULT 0,
                continuation_context TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();

        let message = Message {
            id: "assistant-1".to_string(),
            session_id: "session-1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "I need approval.".to_string(),
            created_at: 101,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: Some(AgentTaskRun {
                id: "assistant-1".to_string(),
                goal: "Update my notes".to_string(),
                status: "awaiting_confirmation".to_string(),
                plan: vec!["write_file".to_string()],
                confirmation_state: "pending".to_string(),
                resumable: true,
                step_count: 1,
                completed_step_count: 0,
            }),
            task_facts: None,
        };

        persist_task_run(&conn, &message).unwrap();

        let stored: (String, String, String, i32, i32, i32) = conn
            .query_row(
                "SELECT goal, status, confirmation_state, resumable, step_count, completed_step_count
                 FROM task_runs WHERE message_id = 'assistant-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "Update my notes");
        assert_eq!(stored.1, "awaiting_confirmation");
        assert_eq!(stored.2, "pending");
        assert_eq!(stored.3, 1);
        assert_eq!(stored.4, 1);
        assert_eq!(stored.5, 0);

        let plan: String = conn
            .query_row(
                "SELECT plan FROM task_runs WHERE message_id = 'assistant-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(plan, r#"["write_file"]"#);
    }

    #[test]
    fn hydrate_task_runs_prefers_durable_task_run_rows() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE task_runs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                goal TEXT NOT NULL,
                status TEXT NOT NULL,
                plan TEXT NOT NULL,
                confirmation_state TEXT NOT NULL DEFAULT 'none',
                resumable INTEGER NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0,
                completed_step_count INTEGER NOT NULL DEFAULT 0,
                continuation_context TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            INSERT INTO task_runs (
                id, session_id, message_id, goal, status, plan, confirmation_state,
                resumable, step_count, completed_step_count, created_at, updated_at
            ) VALUES (
                'task-1', 'session-1', 'assistant-1', 'Persisted goal',
                'needs_attention', '["write_file","verify_result"]', 'rejected',
                1, 2, 1, 100, 101
            );
            "#,
        )
        .unwrap();

        let mut messages = vec![Message {
            id: "assistant-1".to_string(),
            session_id: "session-1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "Stored task".to_string(),
            created_at: 101,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];

        hydrate_task_runs_from_db(&conn, &mut messages).unwrap();

        let task_run = messages[0].task_run.as_ref().unwrap();
        assert_eq!(task_run.id, "task-1");
        assert_eq!(task_run.goal, "Persisted goal");
        assert_eq!(task_run.status, "needs_attention");
        assert_eq!(task_run.plan, vec!["write_file", "verify_result"]);
        assert_eq!(task_run.confirmation_state, "rejected");
        assert!(task_run.resumable);
        assert_eq!(task_run.step_count, 2);
        assert_eq!(task_run.completed_step_count, 1);
    }

    #[test]
    fn hydrate_task_facts_reads_durable_facts_into_message() {
        // The backend persists TaskFacts to `task_run_facts` on every
        // agent turn. The chat fetch path must read it back so the
        // timeline can render structured task state without a separate
        // IPC call. This is the round-trip half of the durability
        // contract; the persist half is covered in task_facts tests.
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE task_run_facts (
                task_run_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                facts_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();

        let mut facts = TaskFacts::new("write a Rust function");
        facts.modified_files = vec!["src/lib.rs".to_string()];
        facts.completed_steps = vec!["plan".to_string()];
        facts.terminal_reason = Some(TaskTerminalReason::Completed);
        let facts_json = serde_json::to_string(&facts).unwrap();
        conn.execute(
            "INSERT INTO task_run_facts
                (task_run_id, session_id, message_id, facts_json, created_at, updated_at)
             VALUES ('task-1', 'session-1', 'assistant-1', ?1, 100, 100)",
            params![facts_json],
        )
        .unwrap();

        let mut messages = vec![Message {
            id: "assistant-1".to_string(),
            session_id: "session-1".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "Done".to_string(),
            created_at: 101,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];
        hydrate_task_facts_from_db(&conn, &mut messages).unwrap();

        let hydrated = messages[0]
            .task_facts
            .as_ref()
            .expect("facts must be populated from task_run_facts");
        assert_eq!(hydrated.goal, "write a Rust function");
        assert_eq!(hydrated.modified_files, vec!["src/lib.rs".to_string()]);
        assert_eq!(hydrated.completed_steps, vec!["plan".to_string()]);
        assert_eq!(
            hydrated.terminal_reason,
            Some(TaskTerminalReason::Completed)
        );
    }

    #[test]
    fn hydrate_task_facts_leaves_user_messages_alone() {
        // `task_run_facts` is keyed by assistant `message_id`. The hydrate
        // loop must skip non-assistant rows so a stray write against a
        // user message id cannot leak into the user-facing view.
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE task_run_facts (
                task_run_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                facts_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        let mut messages = vec![Message {
            id: "user-1".to_string(),
            session_id: "session-1".to_string(),
            role: "user".to_string(),
            text_attachments: Vec::new(),
            content: "hi".to_string(),
            created_at: 100,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];
        hydrate_task_facts_from_db(&conn, &mut messages).unwrap();
        assert!(messages[0].task_facts.is_none());
    }

    #[test]
    fn hydrate_task_facts_tolerates_malformed_json() {
        // A historical corruption in `facts_json` must not break the
        // chat fetch path. The hydrate function should propagate the
        // parse error so the caller can log it, but the existing
        // tests use `?` propagation which is the desired contract:
        // failing loud beats silent skip for a durability bug.
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE task_run_facts (
                task_run_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                facts_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_run_facts
                (task_run_id, session_id, message_id, facts_json, created_at, updated_at)
             VALUES ('t', 's', 'm', '{ this is not json', 1, 1)",
            [],
        )
        .unwrap();
        let mut messages = vec![Message {
            id: "m".to_string(),
            session_id: "s".to_string(),
            role: "assistant".to_string(),
            text_attachments: Vec::new(),
            content: "x".to_string(),
            created_at: 1,
            parent_id: None,
            is_deleted: None,
            tool_calls: None,
            tool_results: None,
            task_run: None,
            task_facts: None,
        }];
        let result = hydrate_task_facts_from_db(&conn, &mut messages);
        assert!(result.is_err(), "malformed JSON must surface as an error");
    }

    fn setup_confirmation_state(work_dir: &std::path::Path) -> AppState {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('project', 'personal')),
                directory_confirmed INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                work_dir TEXT,
                project_id TEXT
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                tool_call_id TEXT,
                tool_name TEXT,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE agent_steps (
                id TEXT PRIMARY KEY,
                call_id TEXT,
                session_id TEXT NOT NULL,
                thought TEXT,
                tool_name TEXT NOT NULL,
                tool_input TEXT,
                tool_output TEXT,
                mcp_schema_version TEXT,
                success INTEGER NOT NULL DEFAULT 1,
                latency_ms INTEGER,
                seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE task_runs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                goal TEXT NOT NULL,
                status TEXT NOT NULL,
                plan TEXT NOT NULL,
                confirmation_state TEXT NOT NULL DEFAULT 'none',
                resumable INTEGER NOT NULL DEFAULT 0,
                step_count INTEGER NOT NULL DEFAULT 0,
                completed_step_count INTEGER NOT NULL DEFAULT 0,
                continuation_context TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            "#,
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TABLE task_run_facts (
                task_run_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                facts_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (id, title, created_at, updated_at, work_dir) VALUES ('s1', 'test', 1, 1, ?1)",
            params![work_dir.to_string_lossy().to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('work_directory', ?1, 1)",
            params![work_dir.to_string_lossy().to_string()],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO messages (id, session_id, role, content, created_at)
             VALUES ('msg-1', 's1', 'assistant', 'Needs approval', 11);
             INSERT INTO messages (id, session_id, role, content, tool_call_id, tool_name, created_at)
             VALUES ('tool-msg-1', 's1', 'tool',
                     'Confirmation required before executing side-effect tool ''write_file''.',
                     'call-1', 'write_file', 11);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_steps (id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
             VALUES ('call-1', 's1', 'write_file', '{\"path\":\"approved.txt\",\"content\":\"hello\"}', 'Confirmation required before executing side-effect tool ''write_file''.', 0, 1, 11)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_runs (
                id, session_id, message_id, goal, status, plan, confirmation_state,
                resumable, step_count, completed_step_count, created_at, updated_at
            ) VALUES (
                'msg-1', 's1', 'msg-1', 'Write a file', 'awaiting_confirmation',
                '[\"write_file\"]', 'pending', 1, 1, 0, 10, 11
            )",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_run_facts (
                task_run_id, session_id, message_id, facts_json, created_at, updated_at
             ) VALUES (
                'msg-1', 's1', 'msg-1',
                '{\"goal\":\"Write a file\",\"plan\":[{\"id\":\"call-1\",\"description\":\"write_file\",\"depends_on\":[],\"status\":\"pending\"}],\"completed_steps\":[],\"failed_steps\":[],\"modified_files\":[],\"verification_evidence\":[],\"pending_confirmation\":{\"call_id\":\"call-1\",\"tool_name\":\"write_file\",\"arguments\":{\"path\":\"approved.txt\",\"content\":\"hello\"},\"requested_at\":11},\"repair_attempts\":0,\"no_progress_count\":0,\"context_summary\":null,\"provider_attempts\":0,\"provider_binding\":null,\"terminal_reason\":\"awaiting_confirmation\"}',
                10, 11
             )",
            [],
        )
        .unwrap();

        app_state_from_connection(conn)
    }

    fn app_state_from_connection(conn: rusqlite::Connection) -> AppState {
        AppState {
            db: Arc::new(Mutex::new(conn)),
            runtime_health: crate::runtime_health::RuntimeHealthState::default(),
            delegation_pump: None,
            delegation_available: false,
            delegated_model_factory:
                crate::agent::delegated_model_host::DeferredKeychainDelegatedModelHostFactory::new(),
            foreground_automation_pump: Default::default(),
            mcp_manager: Arc::new(crate::mcp_client::McpProcessManager::new()),
            file_watcher: crate::file_watcher::FileWatcherManager::new(),
            cached_settings: crate::settings_cache::new_cache(),
            steering: crate::commands::steering::SteeringState::new(),
            skills: crate::commands::skill::SkillState::new(),
            event_emitter: None,
            dev_event_store: None,
            desktop_adapter: crate::desktop_control::create_mock_adapter(),
            desktop_action_previews: Default::default(),
        }
    }

    fn setup_draft_confirmation_state(
        work_dir: &std::path::Path,
    ) -> (AppState, Arc<crate::desktop_control::MockDesktopAdapter>) {
        let mut state = setup_confirmation_state(work_dir);
        let executable = work_dir.join("draft-target.exe");
        std::fs::write(&executable, b"test executable placeholder").unwrap();
        let executable = std::fs::canonicalize(executable).unwrap();
        let mock = Arc::new(crate::desktop_control::MockDesktopAdapter::default());
        state.desktop_adapter = mock.clone();
        {
            let conn = state.db.lock().unwrap();
            conn.execute_batch(
                "CREATE TABLE desktop_trusted_apps (
                    id TEXT PRIMARY KEY,
                    display_name TEXT NOT NULL,
                    executable_path TEXT NOT NULL,
                    capabilities TEXT NOT NULL,
                    draft_selector TEXT,
                    enabled INTEGER NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO desktop_trusted_apps
                 (id, display_name, executable_path, capabilities, draft_selector, enabled, created_at, updated_at)
                 VALUES ('draft-app', 'Draft App', ?1, '[\"draft\",\"observe\"]', 'Message editor', 1, 1, 1)",
                params![executable.to_string_lossy().to_string()],
            )
            .unwrap();
            conn.execute(
                "UPDATE agent_steps
                 SET tool_name = 'prepare_message_draft',
                     tool_input = '{\"app_id\":\"draft-app\",\"text\":\"exact pending draft\"}',
                     tool_output = 'Confirmation required before executing side-effect tool ''prepare_message_draft''.'
                 WHERE id = 'call-1'",
                [],
            )
            .unwrap();
        }
        (state, mock)
    }

    #[test]
    fn desktop_executable_replacement_cancels_pending_launch_for_that_app() {
        for remove_first in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (state, adapter) = setup_draft_confirmation_state(dir.path());
            {
                let conn = state.db.lock().unwrap();
                conn.execute_batch(
                    "UPDATE desktop_trusted_apps SET capabilities='[\"launch\"]', draft_selector=NULL;
                     UPDATE agent_steps SET tool_name='open_trusted_app',
                        tool_input='{\"app_id\":\"draft-app\"}' WHERE id='call-1';
                     UPDATE messages SET tool_name='open_trusted_app' WHERE id='tool-msg-1';
                     INSERT INTO agent_steps (id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
                       VALUES ('call-2', 's1', 'open_trusted_app', '{\"app_id\":\"other-app\"}', 'Confirmation required', 0, 2, 11);",
                ).unwrap();
                if !remove_first {
                    conn.execute("ALTER TABLE messages ADD COLUMN tool_calls TEXT", [])
                        .unwrap();
                    conn.execute(
                        "UPDATE messages SET tool_calls = ?1 WHERE id = 'msg-1'",
                        [serde_json::json!([
                            {"id":"call-1", "name":"open_trusted_app", "arguments":{"app_id":"draft-app"}},
                            {"id":"call-2", "name":"open_trusted_app", "arguments":{"app_id":"other-app"}}
                        ]).to_string()],
                    ).unwrap();
                }
            }
            let mut saved =
                crate::commands::desktop::get_trusted_desktop_app_impl(&state, "draft-app")
                    .unwrap()
                    .unwrap();
            saved.display_name = "Renamed only".into();
            saved = crate::commands::desktop::save_desktop_trusted_app_impl(&state, saved).unwrap();
            assert!(
                load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1")
                    .is_ok()
            );

            // A surface assembled just before the settings write must never
            // dispatch to the replacement, even if approval was already armed.
            let mut old_registry = crate::agent::ToolRegistry::empty();
            crate::agent::handlers::register_desktop_handlers(
                &mut old_registry,
                state.db.clone(),
                adapter.clone(),
                false,
            );
            let replacement = dir.path().join("replacement.exe");
            std::fs::write(&replacement, b"fixture executable").unwrap();
            saved.executable_path = replacement.to_string_lossy().into();
            if remove_first {
                crate::commands::desktop::delete_desktop_trusted_app_impl(&state, &saved.id)
                    .unwrap();
            }
            let new_app =
                crate::commands::desktop::save_desktop_trusted_app_impl(&state, saved).unwrap();

            let stale_approval = resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: None,
                },
            );
            assert!(stale_approval.unwrap_err().contains("no longer pending"));
            let launch = ToolCall::new(
                "open_trusted_app".into(),
                serde_json::json!({"app_id":"draft-app"}),
            );
            let stale_dispatch = old_registry.execute(&launch, "call-1", dir.path());
            assert!(!stale_dispatch.result.success);
            assert!(stale_dispatch
                .result
                .content
                .contains("Trusted executable changed"));
            assert!(adapter.actions().is_empty());

            {
                let conn = state.db.lock().unwrap();
                assert!(load_pending_confirmation(&conn, "s1", "msg-1", "call-2").is_ok());
                let (step, result): (String, String) = conn
                    .query_row(
                        "SELECT s.tool_output, m.content FROM agent_steps s, messages m
                     WHERE s.id='call-1' AND m.id='tool-msg-1'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert!(step.starts_with("Confirmation cancelled"));
                assert_eq!(step, result);
                let facts: String = conn
                    .query_row(
                        "SELECT facts_json FROM task_run_facts WHERE message_id='msg-1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                let facts: TaskFacts = serde_json::from_str(&facts).unwrap();
                assert_eq!(facts.failed_steps, vec!["call-1"]);
                assert_eq!(facts.pending_confirmation.unwrap().call_id, "call-2");
                assert_eq!(
                    facts.terminal_reason,
                    Some(TaskTerminalReason::AwaitingConfirmation)
                );
            }

            let mut current_registry = crate::agent::ToolRegistry::empty();
            crate::agent::handlers::register_desktop_handlers(
                &mut current_registry,
                state.db.clone(),
                adapter.clone(),
                false,
            );
            assert!(
                current_registry
                    .execute(&launch, "new-launch", dir.path())
                    .result
                    .success
            );
            assert!(matches!(adapter.actions().as_slice(),
                [crate::desktop_control::DesktopAction::OpenApp { executable_path, .. }]
                if executable_path == &new_app.executable_path));
        }
    }

    #[test]
    fn visual_click_uses_one_exact_preview_without_persisting_pixels_or_replaying() {
        for case in ["approve", "reject", "changed", "missing"] {
            let dir = tempfile::tempdir().unwrap();
            let (mut state, _) = setup_draft_confirmation_state(dir.path());
            let adapter = Arc::new(
                crate::agent::handlers::desktop_handler_tests::ImageObservationAdapter::new(),
            );
            state.desktop_adapter = adapter.clone();
            {
                let db = state.db.lock().unwrap();
                db.execute("UPDATE desktop_trusted_apps SET capabilities='[\"observe\",\"observeImage\",\"interact\"]' WHERE id='draft-app'",[]).unwrap();
                db.execute("UPDATE agent_steps SET tool_name='click_trusted_app_image', tool_input=?1, tool_output='Confirmation required before executing side-effect tool' WHERE id='call-1'",
                    [serde_json::json!({"app_id":"draft-app","image_ref":"source","x":0,"y":0}).to_string()]).unwrap();
            }
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            assert_eq!(preview.operation, "imageclick");
            assert!(preview
                .image
                .as_ref()
                .unwrap()
                .image_data_url
                .starts_with("data:image/png;base64,"));
            if case == "changed" {
                state
                    .db
                    .lock()
                    .unwrap()
                    .execute("UPDATE desktop_trusted_apps SET updated_at=2", [])
                    .unwrap();
            }
            let request = ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: if case == "reject" {
                    "rejected"
                } else {
                    "approved"
                }
                .into(),
                preview_id: if case == "missing" {
                    None
                } else {
                    Some(preview.preview_id.clone())
                },
            };
            let result = resolve_agent_confirmation_impl(&state, request);
            if case == "approve" {
                let receipt = result.unwrap();
                assert!(receipt.success, "{}", receipt.output);
                assert!(receipt.output.contains("dispatched"));
                assert!(resolve_agent_confirmation_impl(
                    &state,
                    ResolveAgentConfirmationRequest {
                        session_id: "s1".into(),
                        message_id: "msg-1".into(),
                        call_id: "call-1".into(),
                        decision: "approved".into(),
                        preview_id: Some(preview.preview_id)
                    }
                )
                .is_err());
            } else if case != "reject" {
                assert!(result.is_err(), "{case}");
            }
            assert_eq!(
                adapter
                    .click_calls
                    .load(std::sync::atomic::Ordering::SeqCst),
                usize::from(case == "approve"),
                "{case}"
            );
            let db = state.db.lock().unwrap();
            for sql in [
                "SELECT content FROM messages",
                "SELECT COALESCE(tool_output,'') FROM agent_steps",
            ] {
                let mut query = db.prepare(sql).unwrap();
                for row in query.query_map([], |row| row.get::<_, String>(0)).unwrap() {
                    assert!(!row.unwrap().contains("iVBOR"), "pixels persisted: {case}");
                }
            }
        }
    }

    #[cfg(windows)]
    fn native_uia_fixture_parameters() -> (
        std::path::PathBuf,
        std::path::PathBuf,
        std::path::PathBuf,
        u32,
        String,
    ) {
        let runner_executable = std::path::PathBuf::from(
            std::env::var_os("ANGELBOT_NATIVE_UIA_SMOKE_EXE")
                .expect("run via scripts/native_uia_smoke.py"),
        );
        assert!(runner_executable.is_absolute());
        let executable = std::fs::canonicalize(&runner_executable).unwrap();
        let snapshot = std::path::PathBuf::from(
            std::env::var_os("ANGELBOT_NATIVE_UIA_SMOKE_SNAPSHOT").unwrap(),
        );
        let process_id: u32 = std::env::var("ANGELBOT_NATIVE_UIA_SMOKE_PID")
            .unwrap()
            .parse()
            .unwrap();
        let title = std::env::var("ANGELBOT_NATIVE_UIA_SMOKE_TITLE").unwrap();
        assert_eq!(
            executable.file_name().unwrap(),
            "AngelBotNativeUiaFixture.exe"
        );
        let fixture_directory = executable.parent().unwrap();
        assert!(fixture_directory
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("angelbot-native-uia-"));
        assert_eq!(
            std::fs::canonicalize(snapshot.parent().unwrap()).unwrap(),
            fixture_directory
        );
        assert_eq!(snapshot.file_name().unwrap(), "fixture-state.json");
        (runner_executable, executable, snapshot, process_id, title)
    }

    #[cfg(windows)]
    fn read_native_uia_fixture(
        snapshot: &std::path::Path,
        process_id: u32,
        title: &str,
    ) -> serde_json::Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(value) = std::fs::read(snapshot)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            {
                assert_eq!(value["processId"].as_u64(), Some(u64::from(process_id)));
                assert_eq!(value["windowTitle"].as_str(), Some(title));
                return value;
            }
            assert!(
                Instant::now() < deadline,
                "owned fixture snapshot unavailable"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    /// Real UIA stays outside offline `verify.py full`; its Python runner owns
    /// the only trusted process/window and supplies this explicit opt-in.
    #[cfg(windows)]
    #[test]
    #[ignore = "requires scripts/native_uia_smoke.py and its owned interactive WPF fixture"]
    fn native_uia_fixture_confirmation() {
        let (_, executable, snapshot, process_id, title) = native_uia_fixture_parameters();
        let fixture_directory = executable.parent().unwrap();
        let text = std::env::var("ANGELBOT_NATIVE_UIA_SMOKE_TEXT").unwrap();

        let wait_for_fixture = |read_only: bool, expected_text: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut last_observed = None;
            loop {
                if let Some(value) = std::fs::read(&snapshot)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                {
                    assert_eq!(value["processId"].as_u64(), Some(u64::from(process_id)));
                    assert_eq!(value["windowTitle"].as_str(), Some(title.as_str()));
                    last_observed = Some(serde_json::json!({
                        "ordinaryReadOnly": value["ordinaryReadOnly"],
                        "ordinaryValue": value["ordinaryValue"],
                    }));
                    if value["ordinaryReadOnly"].as_bool() == Some(read_only)
                        && value["ordinaryValue"].as_str() == Some(expected_text)
                    {
                        assert_eq!(value["readOnlyValue"], "read-only-seed");
                        assert_eq!(value["duplicateOneValue"], "duplicate-one-seed");
                        assert_eq!(value["duplicateTwoValue"], "duplicate-two-seed");
                        assert_eq!(value["passwordUnchanged"], true);
                        break;
                    }
                }
                assert!(
                    Instant::now() < deadline,
                    "owned fixture readback timed out: expected readOnly={read_only}, text={expected_text:?}; last={last_observed:?}",
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        };
        wait_for_fixture(false, "ordinary-seed");

        let work_dir = tempfile::tempdir_in(fixture_directory).unwrap();
        let make_state = || {
            let (mut state, _) = setup_draft_confirmation_state(work_dir.path());
            state.desktop_adapter = crate::desktop_control::create_runtime_adapter();
            assert_eq!(state.desktop_adapter.name(), "windows-native-uia");
            state.db.lock().unwrap().execute(
                "UPDATE desktop_trusted_apps SET executable_path = ?1,
                 capabilities = '[\"fill\",\"interact\",\"observe\"]', draft_selector = NULL WHERE id = 'draft-app'",
                params![executable.to_string_lossy().to_string()],
            ).unwrap();
            state
        };
        // The fixture creates real unowned HWNDs, not synthetic window records.
        // An auxiliary surface must not displace the primary window, while a
        // second independent window must still require target disambiguation.
        {
            let wait_windows = |auxiliary: bool, second: bool| {
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    if let Some(value) = std::fs::read(&snapshot)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                    {
                        assert_eq!(value["processId"].as_u64(), Some(u64::from(process_id)));
                        if value["auxiliaryOpen"].as_bool() == Some(auxiliary)
                            && value["secondWindowOpen"].as_bool() == Some(second)
                        {
                            break;
                        }
                    }
                    assert!(
                        Instant::now() < deadline,
                        "owned extra-window state was not published"
                    );
                    std::thread::sleep(Duration::from_millis(25));
                }
            };
            let window_state = make_state();
            std::fs::write(snapshot.with_extension("command"), "auxiliary").unwrap();
            wait_windows(true, false);
            let primary = window_state
                .desktop_adapter
                .observe_trusted_window("draft-app", executable.to_str().unwrap())
                .expect("non-activating auxiliary HWND must not displace the primary window");
            assert!(primary
                .controls
                .iter()
                .any(|control| control.automation_id.as_deref() == Some("ordinaryField")));
            std::fs::write(snapshot.with_extension("command"), "second-window").unwrap();
            wait_windows(true, true);
            assert_eq!(
                window_state
                    .desktop_adapter
                    .observe_trusted_window("draft-app", executable.to_str().unwrap())
                    .unwrap_err()
                    .code,
                "TARGET_AMBIGUOUS"
            );
            std::fs::write(snapshot.with_extension("command"), "extras-close").unwrap();
            wait_windows(false, false);
            let untouched = read_native_uia_fixture(&snapshot, process_id, &title);
            assert_eq!(untouched["ordinaryValue"], "ordinary-seed");
            for key in [
                "invocationCount",
                "selectionCount",
                "checkedCount",
                "uncheckedCount",
                "expansionCount",
                "collapseCount",
                "scrollCount",
            ] {
                assert_eq!(
                    untouched[key], 0,
                    "window discovery must not apply control operations: {key}"
                );
            }
        }
        let observe_and_bind = |state: &AppState| {
            let observed = state
                .desktop_adapter
                .observe_trusted_window("draft-app", executable.to_str().unwrap())
                .unwrap();
            assert!(!observed.truncated);
            let serialized = serde_json::to_string(&observed).unwrap();
            for private_value in [
                "ordinary-seed",
                "read-only-seed",
                "native-uia-password-sentinel",
            ] {
                assert!(
                    !serialized.contains(private_value),
                    "observation leaked a field value"
                );
            }
            assert!(!observed
                .controls
                .iter()
                .any(|control| control.automation_id.as_deref() == Some("passwordField")));
            let readonly: Vec<_> = observed
                .controls
                .iter()
                .filter(|control| control.automation_id.as_deref() == Some("readOnlyField"))
                .collect();
            assert_eq!(readonly.len(), 1);
            assert!(readonly[0].field_ref.is_none());
            assert!(!readonly[0]
                .capabilities
                .iter()
                .any(|capability| capability == "setValue"));
            let duplicates: Vec<_> = observed
                .controls
                .iter()
                .filter(|control| control.automation_id.as_deref() == Some("duplicateField"))
                .collect();
            assert_eq!(duplicates.len(), 2);
            assert!(duplicates.iter().all(|control| control.field_ref.is_none()));
            let ordinary: Vec<_> = observed
                .controls
                .iter()
                .filter(|control| control.automation_id.as_deref() == Some("ordinaryField"))
                .collect();
            assert_eq!(ordinary.len(), 1);
            let field_ref = ordinary[0]
                .field_ref
                .as_ref()
                .expect("ordinary field must be fillable");
            assert!(state
                .desktop_adapter
                .preflight_text_ref(
                    "draft-app",
                    executable.to_str().unwrap(),
                    "unissued-field-ref",
                    Duration::from_secs(8),
                )
                .is_err());
            let arguments =
                serde_json::json!({"app_id": "draft-app", "field_ref": field_ref, "text": text});
            state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name = 'set_trusted_app_text', tool_input = ?1,
                 tool_output = 'Confirmation required before executing side-effect tool ''set_trusted_app_text''.'
                 WHERE id = 'call-1'",
                params![arguments.to_string()],
            ).unwrap();
        };
        let approve = |preview_id| ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id,
        };

        let state = make_state();
        observe_and_bind(&state);
        let missing = resolve_agent_confirmation_impl(&state, approve(None));
        assert!(missing.unwrap_err().contains("Inspect the live"));
        wait_for_fixture(false, "ordinary-seed");
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(preview.window_title.as_deref(), Some(title.as_str()));
        assert_eq!(preview.control_name.as_deref(), Some("ordinaryField"));
        assert_eq!(preview.text.as_deref(), Some(text.as_str()));
        assert!(matches!(
            &state.desktop_action_previews.leases.lock().unwrap()[&preview.preview_id].target,
            DesktopActionPreviewTarget::Action(target) if target.process_id == process_id
        ));
        wait_for_fixture(false, "ordinary-seed");

        // The approved identity must not bypass a safety change after preview.
        let command_path = snapshot.with_extension("command");
        std::fs::write(&command_path, "read-only").unwrap();
        wait_for_fixture(true, "ordinary-seed");
        let stale =
            resolve_agent_confirmation_impl(&state, approve(Some(preview.preview_id))).unwrap();
        assert!(!stale.success);
        assert!(
            stale.output.contains("TARGET_UNAVAILABLE"),
            "{}",
            stale.output
        );
        wait_for_fixture(true, "ordinary-seed");

        std::fs::write(&command_path, "editable").unwrap();
        wait_for_fixture(false, "ordinary-seed");
        let state = make_state();
        observe_and_bind(&state);
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        wait_for_fixture(false, "ordinary-seed");
        let result =
            resolve_agent_confirmation_impl(&state, approve(Some(preview.preview_id))).unwrap();
        assert!(result.success, "{}", result.output);
        let approved_output = result
            .output
            .strip_prefix("Confirmation approved: ")
            .expect("successful confirmation must retain its approved response envelope");
        let result: serde_json::Value = serde_json::from_str(approved_output).unwrap();
        assert_eq!(result["adapter"], "windows-native-uia");
        assert_eq!(result["status"], "verified");
        assert_eq!(result["target"], "draft-app");
        wait_for_fixture(false, &text);

        // A second real chain invokes only the fixture-owned button. Receipt
        // dispatch is distinguished from the separately observed effect.
        let invoke_state = make_state();
        let observation = invoke_state
            .desktop_adapter
            .observe_trusted_window("draft-app", executable.to_str().unwrap())
            .unwrap();
        assert!(!observation.truncated);
        let button = observation
            .controls
            .iter()
            .find(|control| control.automation_id.as_deref() == Some("actionButton"))
            .unwrap();
        assert_eq!(button.name.as_deref(), Some("Apply action"));
        let control_ref = button
            .control_ref
            .as_ref()
            .expect("fixture button must be invokable");
        let input =
            serde_json::json!({"app_id":"draft-app","control_ref":control_ref,"action":"invoke"});
        invoke_state.db.lock().unwrap().execute(
            "UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = ?1,
             tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1'",
            params![input.to_string()],
        ).unwrap();
        let preview =
            preflight_pending_desktop_action_impl(&invoke_state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(preview.operation, "invoke");
        assert_eq!(preview.control_name.as_deref(), Some("Apply action"));
        assert!(preview.text.is_none());
        let receipt = resolve_agent_confirmation_impl(
            &invoke_state,
            approve(Some(preview.preview_id.clone())),
        )
        .unwrap();
        assert!(receipt.success, "{}", receipt.output);
        let dispatched: serde_json::Value = serde_json::from_str(
            receipt
                .output
                .strip_prefix("Confirmation approved: ")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(dispatched["status"], "dispatched");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(value) = std::fs::read(&snapshot)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            {
                assert_eq!(value["processId"].as_u64(), Some(u64::from(process_id)));
                if value["invocationCount"].as_u64() == Some(1) {
                    break;
                }
            }
            assert!(
                Instant::now() < deadline,
                "fixture Invoke effect not observed"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        let observed_effect = invoke_state
            .desktop_adapter
            .observe_trusted_window("draft-app", executable.to_str().unwrap())
            .unwrap();
        assert!(!observed_effect.truncated);
        assert!(observed_effect
            .controls
            .iter()
            .any(|control| control.name.as_deref() == Some("Action applied")));
        assert!(invoke_state
            .desktop_adapter
            .preflight_control_ref(
                "draft-app",
                executable.to_str().unwrap(),
                control_ref,
                crate::desktop_control::DesktopControlOperation::Invoke,
                Duration::from_secs(8)
            )
            .is_err());
        assert!(
            resolve_agent_confirmation_impl(&invoke_state, approve(Some(preview.preview_id)))
                .is_err()
        );
        // Same production approval path for stateful controls; each action
        // starts with a fresh observation. Repeating an already-desired state
        // must be a verified no-op, not a second fixture event.
        use crate::desktop_control::DesktopControlOperation;
        let read_owned_fixture = || read_native_uia_fixture(&snapshot, process_id, &title);
        let mut expected_scroll_count = 0;
        let mut expected_checked_count = 0;
        let mut expected_unchecked_count = 0;
        for operation in [
            DesktopControlOperation::Select,
            DesktopControlOperation::Select,
            DesktopControlOperation::Check,
            DesktopControlOperation::Check,
            DesktopControlOperation::Uncheck,
            DesktopControlOperation::Uncheck,
            DesktopControlOperation::Expand,
            DesktopControlOperation::Expand,
            DesktopControlOperation::Collapse,
            DesktopControlOperation::Collapse,
            DesktopControlOperation::ScrollDown,
            DesktopControlOperation::ScrollDown,
            DesktopControlOperation::ScrollUp,
            DesktopControlOperation::ScrollUp,
        ] {
            let control_state = make_state();
            let mut observation = control_state
                .desktop_adapter
                .observe_trusted_window("draft-app", executable.to_str().unwrap())
                .unwrap();
            assert!(!observation.truncated);
            let scoped_scroll_root =
                operation == DesktopControlOperation::ScrollDown && expected_scroll_count == 0;
            if scoped_scroll_root {
                let region_ref = observation
                    .regions
                    .iter()
                    .find(|region| region.name == "Fixture scroll area")
                    .and_then(|region| region.region_ref.clone())
                    .expect("named fixture ScrollViewer must offer a read-only region ref");
                observation = control_state
                    .desktop_adapter
                    .observe_trusted_window_with_control(
                        "draft-app",
                        executable.to_str().unwrap(),
                        Some(&region_ref),
                        false,
                        &|| false,
                        Duration::from_secs(8),
                    )
                    .unwrap();
                assert!(!observation.truncated);
                assert_eq!(observation.region_ref.as_deref(), Some(region_ref.as_str()));
                let scroll_root = observation
                    .controls
                    .iter()
                    .find(|control| control.automation_id.as_deref() == Some("fixtureScroll"))
                    .expect("selected scroll region root must remain an observed control");
                assert_eq!(scroll_root.depth, 1);
                assert_eq!(scroll_root.role, "pane");
                assert!(scroll_root.control_ref.is_some());
            }
            let (id, label, snapshot_key, desired) = match operation {
                DesktopControlOperation::Select => {
                    ("fixtureOption", "Fixture option", "selected", true)
                }
                DesktopControlOperation::Check => (
                    "fixtureCheckbox",
                    "Fixture checkbox",
                    "checkboxChecked",
                    true,
                ),
                DesktopControlOperation::Uncheck => (
                    "fixtureCheckbox",
                    "Fixture checkbox",
                    "checkboxChecked",
                    false,
                ),
                DesktopControlOperation::Expand => {
                    ("fixtureMenu", "More actions", "menuExpanded", true)
                }
                DesktopControlOperation::Collapse => {
                    ("fixtureMenu", "More actions", "menuExpanded", false)
                }
                DesktopControlOperation::ScrollDown => (
                    "fixtureScroll",
                    "Fixture scroll area",
                    "scrollAtBottom",
                    true,
                ),
                DesktopControlOperation::ScrollUp => {
                    ("fixtureScroll", "Fixture scroll area", "scrollAtTop", true)
                }
                DesktopControlOperation::Invoke | DesktopControlOperation::Choose => {
                    unreachable!()
                }
            };
            let before_preview = read_owned_fixture();
            assert!(before_preview["scrollableHeight"].as_f64().unwrap() > 0.0);
            assert!(before_preview["scrollViewportHeight"].as_f64().unwrap() > 0.0);
            assert_eq!(
                before_preview["scrollCount"],
                expected_scroll_count,
                "{} unexpected prior scroll event",
                operation.as_str()
            );
            assert_eq!(
                before_preview["checkedCount"],
                expected_checked_count,
                "{} unexpected prior check event",
                operation.as_str()
            );
            assert_eq!(
                before_preview["uncheckedCount"],
                expected_unchecked_count,
                "{} unexpected prior uncheck event",
                operation.as_str()
            );
            assert_eq!(before_preview["indeterminateCount"], 0);
            assert_eq!(before_preview["scrollHorizontalOffset"].as_f64(), Some(0.0));
            let reference = observation
                .controls
                .iter()
                .find(|control| control.automation_id.as_deref() == Some(id))
                .unwrap()
                .control_ref
                .as_ref()
                .expect("fixture state control must be actionable");
            control_state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = ?1,
                 tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1'",
                params![serde_json::json!({"app_id":"draft-app","control_ref":reference,"action":operation}).to_string()],
            ).unwrap();
            let preview =
                preflight_pending_desktop_action_impl(&control_state, "s1", "msg-1", "call-1")
                    .unwrap();
            assert_eq!(preview.operation, operation.as_str());
            if scoped_scroll_root {
                assert_eq!(preview.control_name, Some(format!("{label} / {label}")));
            } else {
                assert_eq!(preview.control_name.as_deref(), Some(label));
            }
            assert!(preview.text.is_none());
            let after_preview = read_owned_fixture();
            for key in [
                "scrollCount",
                "scrollOffset",
                "scrollHorizontalOffset",
                "checkboxChecked",
                "checkboxState",
                "checkedCount",
                "uncheckedCount",
                "indeterminateCount",
            ] {
                assert_eq!(
                    after_preview[key], before_preview[key],
                    "observation/preflight must not change fixture controls"
                );
            }
            if matches!(
                operation,
                DesktopControlOperation::ScrollDown
                    | DesktopControlOperation::ScrollUp
                    | DesktopControlOperation::Check
                    | DesktopControlOperation::Uncheck
            ) {
                assert!(resolve_agent_confirmation_impl(&control_state, approve(None)).is_err());
                assert_eq!(read_owned_fixture()["scrollCount"], expected_scroll_count);
                assert_eq!(read_owned_fixture()["checkedCount"], expected_checked_count);
                assert_eq!(
                    read_owned_fixture()["uncheckedCount"],
                    expected_unchecked_count
                );
            }
            let receipt = resolve_agent_confirmation_impl(
                &control_state,
                approve(Some(preview.preview_id.clone())),
            )
            .unwrap();
            assert!(
                receipt.success,
                "{}: {}",
                operation.as_str(),
                receipt.output
            );
            let output: serde_json::Value = serde_json::from_str(
                receipt
                    .output
                    .strip_prefix("Confirmation approved: ")
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(output["status"], "verified");
            assert_eq!(output["action"], operation.as_str());
            if operation == DesktopControlOperation::Check
                && before_preview["checkboxChecked"].as_bool() == Some(false)
            {
                expected_checked_count += 1;
            }
            if operation == DesktopControlOperation::Uncheck
                && before_preview["checkboxChecked"].as_bool() == Some(true)
            {
                expected_unchecked_count += 1;
            }
            if (operation == DesktopControlOperation::ScrollDown && expected_scroll_count == 0)
                || (operation == DesktopControlOperation::ScrollUp && expected_scroll_count == 1)
            {
                expected_scroll_count += 1;
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Some(value) = std::fs::read(&snapshot)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                {
                    assert_eq!(value["processId"].as_u64(), Some(u64::from(process_id)));
                    if value[snapshot_key].as_bool() == Some(desired) {
                        assert_eq!(
                            value["scrollCount"],
                            expected_scroll_count,
                            "{} scroll event count",
                            operation.as_str()
                        );
                        assert_eq!(
                            value["checkedCount"],
                            expected_checked_count,
                            "{} check event count",
                            operation.as_str()
                        );
                        assert_eq!(
                            value["uncheckedCount"],
                            expected_unchecked_count,
                            "{} uncheck event count",
                            operation.as_str()
                        );
                        assert_eq!(
                            value["indeterminateCount"],
                            0,
                            "{} indeterminate event count",
                            operation.as_str()
                        );
                        assert_eq!(value["scrollHorizontalOffset"].as_f64(), Some(0.0));
                        assert_eq!(value["selectionCount"], 1);
                        assert_eq!(value["invocationCount"], 1);
                        if operation == DesktopControlOperation::Collapse {
                            assert_eq!(
                                value["expansionCount"], 1,
                                "collapse expansion event count"
                            );
                            assert_eq!(value["collapseCount"], 1, "collapse event count");
                        }
                        break;
                    }
                }
                assert!(
                    Instant::now() < deadline,
                    "{} effect not observed",
                    operation.as_str()
                );
                std::thread::sleep(Duration::from_millis(25));
            }
            assert!(
                control_state
                    .desktop_adapter
                    .preflight_control_ref(
                        "draft-app",
                        executable.to_str().unwrap(),
                        reference,
                        operation,
                        Duration::from_secs(8)
                    )
                    .is_err(),
                "all refs must be renewed after an operation"
            );
            assert!(
                resolve_agent_confirmation_impl(&control_state, approve(Some(preview.preview_id)))
                    .is_err(),
                "a settled control approval must not replay"
            );
        }
        assert_eq!(expected_checked_count, 1);
        assert_eq!(expected_unchecked_count, 1);

        // Change only this owned checkbox into a tri-state control. Both
        // desired-state actions must refuse its live indeterminate state;
        // preflight must not advance it through another Toggle cycle.
        std::fs::write(&command_path, "checkbox-indeterminate").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let value = read_owned_fixture();
            if value["checkboxState"] == "indeterminate" {
                assert!(value["checkboxChecked"].is_null());
                assert_eq!(value["checkedCount"], 1);
                assert_eq!(value["uncheckedCount"], 1);
                assert_eq!(value["indeterminateCount"], 1);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "fixture tri-state change not observed"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        for operation in [
            DesktopControlOperation::Check,
            DesktopControlOperation::Uncheck,
        ] {
            let control_state = make_state();
            let observation = control_state
                .desktop_adapter
                .observe_trusted_window("draft-app", executable.to_str().unwrap())
                .unwrap();
            assert!(!observation.truncated);
            let reference = observation
                .controls
                .iter()
                .find(|control| control.automation_id.as_deref() == Some("fixtureCheckbox"))
                .unwrap()
                .control_ref
                .as_ref()
                .expect("named enabled checkbox must retain its observed identity");
            control_state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = ?1,
                 tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1'",
                params![serde_json::json!({"app_id":"draft-app","control_ref":reference,"action":operation}).to_string()],
            ).unwrap();
            assert!(
                preflight_pending_desktop_action_impl(&control_state, "s1", "msg-1", "call-1")
                    .is_err()
            );
            assert!(resolve_agent_confirmation_impl(&control_state, approve(None)).is_err());
            let value = read_owned_fixture();
            assert_eq!(value["checkboxState"], "indeterminate");
            assert!(value["checkboxChecked"].is_null());
            assert_eq!(value["checkedCount"], 1);
            assert_eq!(value["uncheckedCount"], 1);
            assert_eq!(value["indeterminateCount"], 1);
        }
        wait_for_fixture(false, &text);

        // A dense window cannot issue action refs from a partial root scan.
        // A complete bounded region can, even with the same IDs elsewhere.
        let legacy = read_owned_fixture();
        assert_eq!(legacy["scrollCount"], 2);
        assert_eq!(legacy["scrollOffset"].as_f64(), Some(0.0));
        assert_eq!(legacy["scrollHorizontalOffset"].as_f64(), Some(0.0));
        assert!(legacy["scrollableHeight"].as_f64().unwrap() > 0.0);
        // Reuse this owned fixture and the production approval path for common
        // dropdown/list patterns. No additional application grant is introduced.
        std::fs::write(&command_path, "choices").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while read_owned_fixture()["choicesReady"] != true {
            assert!(Instant::now() < deadline, "choice controls not ready");
            std::thread::sleep(Duration::from_millis(25));
        }
        for (operation, label) in [
            (DesktopControlOperation::Expand, "Fixture choices"),
            (DesktopControlOperation::Expand, "Fixture choices"),
            (DesktopControlOperation::Collapse, "Fixture choices"),
            (DesktopControlOperation::Collapse, "Fixture choices"),
            (DesktopControlOperation::Select, "Fixture second option"),
            (DesktopControlOperation::Select, "Fixture second option"),
            (DesktopControlOperation::Choose, "Fixture choices"),
            (DesktopControlOperation::Choose, "Fixture choices"),
        ] {
            let choice_state = make_state();
            let observe = |labels| {
                choice_state
                    .desktop_adapter
                    .observe_trusted_window_with_control(
                        "draft-app",
                        executable.to_str().unwrap(),
                        None,
                        labels,
                        &|| false,
                        Duration::from_secs(8),
                    )
                    .unwrap()
            };
            let hidden = observe(false);
            assert!(!hidden.truncated);
            for control in hidden
                .controls
                .iter()
                .filter(|control| matches!(control.role.as_str(), "comboBox" | "listItem"))
            {
                assert!(control.name.is_none());
                assert!(control.control_ref.is_none());
                assert!(control
                    .state
                    .as_ref()
                    .and_then(|s| s.selection_container_role.as_deref())
                    .is_none());
            }
            let observed = observe(true);
            assert!(!observed.truncated);
            assert!(
                observed.controls.iter().any(|control| {
                    control.name.as_deref() == Some("Combo option two")
                        && control
                            .state
                            .as_ref()
                            .and_then(|s| s.selection_container_role.as_deref())
                            == Some("list")
                }),
                "the same-name ListBox item must not be mistaken for this ComboBox's option"
            );
            // A provider may expose a metadata-only alias with the same Name.
            // Use the public operation capability and fresh reference, never
            // the first matching label; ambiguous actionable items still fail.
            let capability = if operation == DesktopControlOperation::Choose {
                "selectOption"
            } else if operation == DesktopControlOperation::Select {
                "select"
            } else {
                "expandCollapse"
            };
            let candidates = observed
                .controls
                .iter()
                .filter(|control| {
                    control.name.as_deref() == Some(label)
                        && control.control_ref.is_some()
                        && control.capabilities.iter().any(|c| c == capability)
                })
                .collect::<Vec<_>>();
            assert_eq!(
                candidates.len(),
                1,
                "expected one actionable choice {label:?}: {observed:?}"
            );
            let control = candidates[0];
            assert_eq!(
                control.role,
                if operation == DesktopControlOperation::Select {
                    "listItem"
                } else {
                    "comboBox"
                }
            );
            let reference = control
                .control_ref
                .as_ref()
                .expect("fresh named choice ref");
            let mut choice_arguments = serde_json::json!({"app_id":"draft-app","control_ref":reference,"action":operation});
            if operation == DesktopControlOperation::Choose {
                choice_arguments["option"] = serde_json::json!("Combo option two");
            }
            choice_state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name='operate_trusted_app_control',tool_input=?1,
                    tool_output='Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id='call-1'",
                params![choice_arguments.to_string()],
            ).unwrap();
            let preview =
                preflight_pending_desktop_action_impl(&choice_state, "s1", "msg-1", "call-1")
                    .unwrap();
            assert_eq!(preview.control_name.as_deref(), Some(label));
            assert_eq!(preview.operation, operation.as_str());
            if operation == DesktopControlOperation::Choose {
                assert_eq!(preview.option.as_deref(), Some("Combo option two"));
            }
            let result = resolve_agent_confirmation_impl(
                &choice_state,
                approve(Some(preview.preview_id.clone())),
            )
            .unwrap();
            assert!(result.success, "{}", result.output);
            let receipt: serde_json::Value = serde_json::from_str(
                result
                    .output
                    .strip_prefix("Confirmation approved: ")
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(receipt["status"], "verified");
            let after = read_owned_fixture();
            // Selection may close a provider's dropdown; an explicit collapse
            // below verifies its final state without assuming that behaviour.
            if operation != DesktopControlOperation::Choose {
                assert_eq!(
                    after["choicesExpanded"],
                    operation == DesktopControlOperation::Expand
                );
            }
            if matches!(
                operation,
                DesktopControlOperation::Select | DesktopControlOperation::Choose
            ) {
                assert_eq!(after["choicesSelected"], true);
                if operation == DesktopControlOperation::Choose {
                    assert_eq!(
                        receipt["choice"],
                        serde_json::json!({"controlName":"Fixture choices","option":"Combo option two","expanded":false})
                    );
                    assert_eq!(after["choicesComboSelected"], true);
                    assert_eq!(after["choicesComboSelectionCount"], 1);
                    assert_eq!(after["choicesExpanded"], false);
                }
            }
            assert!(resolve_agent_confirmation_impl(
                &choice_state,
                approve(Some(preview.preview_id))
            )
            .is_err());
            assert!(choice_state
                .desktop_adapter
                .preflight_control_ref(
                    "draft-app",
                    executable.to_str().unwrap(),
                    reference,
                    operation,
                    Duration::from_secs(8)
                )
                .is_err());
        }
        let choices = read_owned_fixture();
        assert_eq!(choices["choicesExpansionCount"], 3);
        assert_eq!(choices["choicesCollapseCount"], 3);
        assert_eq!(choices["choicesSelectionCount"], 1);
        assert_eq!(choices["choicesComboSelected"], true);
        assert_eq!(choices["choicesComboSelectionCount"], 1);
        std::fs::write(&command_path, "dense").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while read_owned_fixture()["denseMode"] != true {
            assert!(
                Instant::now() < deadline,
                "fixture dense regions not observed"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        let observe_region_a = |state: &AppState| {
            let root = state
                .desktop_adapter
                .observe_trusted_window("draft-app", executable.to_str().unwrap())
                .unwrap();
            assert!(
                root.truncated,
                "48 dense controls must exceed the unchanged root budget"
            );
            assert!(root.region_ref.is_none());
            assert!(root
                .controls
                .iter()
                .all(|control| control.field_ref.is_none() && control.control_ref.is_none()));
            assert_eq!(root.regions.len(), 4);
            for suffix in ["A", "B", "C", "D"] {
                assert!(root
                    .regions
                    .iter()
                    .any(|region| region.name == format!("Fixture region {suffix}")
                        && region.region_ref.is_some()));
            }
            let region_ref = root
                .regions
                .iter()
                .find(|region| region.name == "Fixture region A")
                .unwrap()
                .region_ref
                .as_deref()
                .unwrap();
            let scoped = state
                .desktop_adapter
                .observe_trusted_window_with_control(
                    "draft-app",
                    executable.to_str().unwrap(),
                    Some(region_ref),
                    false,
                    &|| false,
                    Duration::from_secs(8),
                )
                .unwrap();
            assert!(
                !scoped.truncated,
                "one dense group must fit the unchanged scope budget: {} controls, {} regions, {:?}",
                scoped.controls.len(), scoped.regions.len(), scoped.diagnostics
            );
            assert_eq!(scoped.region_ref.as_deref(), Some(region_ref));
            assert_eq!(
                scoped
                    .controls
                    .iter()
                    .filter(|control| control.automation_id.as_deref() == Some("regionField"))
                    .count(),
                1
            );
            let serialized = serde_json::to_string(&scoped).unwrap();
            for private_value in [
                "region-A-seed",
                "region-B-seed",
                "region-C-seed",
                "region-D-seed",
            ] {
                assert!(
                    !serialized.contains(private_value),
                    "scoped observation leaked a field value"
                );
            }
            scoped
        };
        let wait_for_dense = |expected_text: &str, changes: u64, checked: bool, swapped: bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let value = read_owned_fixture();
                if value["denseFieldValues"][0].as_str() == Some(expected_text)
                    && value["denseFieldChangeCounts"][0].as_u64() == Some(changes)
                    && value["denseChecked"][0].as_bool() == Some(checked)
                    && value["denseSwapped"].as_bool() == Some(swapped)
                {
                    assert_eq!(
                        value["denseFieldValues"],
                        serde_json::json!([
                            expected_text,
                            "region-B-seed",
                            "region-C-seed",
                            "region-D-seed"
                        ])
                    );
                    assert_eq!(
                        value["denseFieldChangeCounts"],
                        serde_json::json!([changes, 0, 0, 0])
                    );
                    assert_eq!(
                        value["denseChecked"],
                        serde_json::json!([checked, false, false, false])
                    );
                    assert_eq!(
                        value["denseCheckedCounts"],
                        serde_json::json!([if checked { 1 } else { 0 }, 0, 0, 0])
                    );
                    assert_eq!(
                        value["denseUncheckedCounts"],
                        serde_json::json!([0, 0, 0, 0])
                    );
                    assert_eq!(
                        value["denseButtonInvocationCounts"],
                        serde_json::json!([0, 0, 0, 0])
                    );
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "owned dense region readback timed out"
                );
                std::thread::sleep(Duration::from_millis(25));
            }
        };
        wait_for_dense("region-A-seed", 0, false, false);
        for (index, pending_text) in [
            "Region A confirmed — 中文",
            "Region A moved — 中文",
            "Region A moved — 中文",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            let state = make_state();
            let scoped = observe_region_a(&state);
            let field_ref = scoped
                .controls
                .iter()
                .find(|control| control.automation_id.as_deref() == Some("regionField"))
                .unwrap()
                .field_ref
                .as_deref()
                .expect("complete region must issue a field ref");
            state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name = 'set_trusted_app_text', tool_input = ?1,
                 tool_output = 'Confirmation required before executing side-effect tool ''set_trusted_app_text''.' WHERE id = 'call-1'",
                params![serde_json::json!({"app_id":"draft-app","field_ref":field_ref,"text":pending_text}).to_string()],
            ).unwrap();
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            assert_eq!(preview.text.as_deref(), Some(pending_text));
            assert!(preview
                .control_name
                .as_deref()
                .unwrap()
                .contains("Fixture region A"));
            assert!(preview
                .control_name
                .as_deref()
                .unwrap()
                .contains("regionField"));
            if index == 1 {
                std::fs::write(&command_path, "dense-swap").unwrap();
                wait_for_dense("Region A confirmed — 中文", 1, true, true);
            }
            let receipt =
                resolve_agent_confirmation_impl(&state, approve(Some(preview.preview_id))).unwrap();
            if index == 1 {
                assert!(!receipt.success);
                assert!(
                    receipt.output.contains("TARGET_CHANGED"),
                    "{}",
                    receipt.output
                );
                wait_for_dense("Region A confirmed — 中文", 1, true, true);
                continue;
            }
            assert!(receipt.success, "{}", receipt.output);
            let output: serde_json::Value = serde_json::from_str(
                receipt
                    .output
                    .strip_prefix("Confirmation approved: ")
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(output["status"], "verified");
            wait_for_dense(
                pending_text,
                if index == 0 {
                    1
                } else if index == 3 {
                    3
                } else {
                    2
                },
                index != 0,
                index != 0,
            );
            assert!(state
                .desktop_adapter
                .preflight_text_ref(
                    "draft-app",
                    executable.to_str().unwrap(),
                    field_ref,
                    Duration::from_secs(8)
                )
                .is_err());
            if index == 0 {
                let state = make_state();
                let scoped = observe_region_a(&state);
                let control_ref = scoped
                    .controls
                    .iter()
                    .find(|control| control.automation_id.as_deref() == Some("regionCheckbox"))
                    .unwrap()
                    .control_ref
                    .as_deref()
                    .expect("complete region must issue a checkbox ref");
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = ?1,
                     tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","control_ref":control_ref,"action":"check"}).to_string()],
                ).unwrap();
                let preview =
                    preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
                assert_eq!(preview.operation, "check");
                assert!(preview
                    .control_name
                    .as_deref()
                    .unwrap()
                    .contains("Fixture region A"));
                assert!(preview
                    .control_name
                    .as_deref()
                    .unwrap()
                    .contains("Region checkbox"));
                let receipt =
                    resolve_agent_confirmation_impl(&state, approve(Some(preview.preview_id)))
                        .unwrap();
                assert!(receipt.success, "{}", receipt.output);
                wait_for_dense(pending_text, 1, true, false);
            }
        }
        // A verified desired-state receipt must agree with a fresh observation
        // of the same region, even after its duplicate-ID sibling moved.
        let state = make_state();
        let scoped = observe_region_a(&state);
        let checkbox = scoped
            .controls
            .iter()
            .find(|control| control.automation_id.as_deref() == Some("regionCheckbox"))
            .unwrap();
        assert_eq!(
            checkbox.state.as_ref().and_then(|state| state.toggle),
            Some(crate::desktop_control::DesktopToggleState::On)
        );
        state.db.lock().unwrap().execute(
            "UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = ?1,
             tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1'",
            params![serde_json::json!({"app_id":"draft-app","control_ref":checkbox.control_ref.as_deref().unwrap(),"action":"uncheck"}).to_string()],
        ).unwrap();
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(preview.operation, "uncheck");
        let receipt =
            resolve_agent_confirmation_impl(&state, approve(Some(preview.preview_id))).unwrap();
        assert!(receipt.success, "{}", receipt.output);
        let output: serde_json::Value = serde_json::from_str(
            receipt
                .output
                .strip_prefix("Confirmation approved: ")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(output["status"], "verified");
        assert_eq!(output["action"], "uncheck");
        let value = read_owned_fixture();
        assert_eq!(
            value["denseChecked"],
            serde_json::json!([false, false, false, false])
        );
        assert_eq!(value["denseCheckedCounts"], serde_json::json!([1, 0, 0, 0]));
        assert_eq!(
            value["denseUncheckedCounts"],
            serde_json::json!([1, 0, 0, 0])
        );
        let observed = observe_region_a(&state);
        let checkbox = observed
            .controls
            .iter()
            .find(|control| control.automation_id.as_deref() == Some("regionCheckbox"))
            .unwrap();
        assert_eq!(
            checkbox.state.as_ref().and_then(|state| state.toggle),
            Some(crate::desktop_control::DesktopToggleState::Off),
            "fresh scoped observation disagrees with the verified uncheck receipt"
        );
        wait_for_fixture(false, &text);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "explicit owned pixel click; scripts/native_uia_smoke.py --visual-click and foreground time required"]
    fn native_visual_click_fixture_confirmation() {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let (runner, executable, snapshot, pid, title) = native_uia_fixture_parameters();
        let target = crate::desktop_control::capture_target_probe(
            runner.to_str().unwrap(),
            &|| false,
            Duration::from_secs(8),
        )
        .unwrap();
        assert_eq!(target.process_id, pid);
        println!("Waiting for user activation of the owned visual-click fixture; no input is sent while another app is foreground.");
        let deadline = Instant::now() + Duration::from_secs(60);
        while unsafe { GetForegroundWindow() } != target.window_handle as _ {
            assert!(
                Instant::now() < deadline,
                "Owned fixture was not activated; no visual input sent"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        let baseline = read_native_uia_fixture(&snapshot, pid, &title);
        let adapter = crate::desktop_control::create_runtime_adapter();
        let source = adapter
            .capture_trusted_window_with_control(
                "draft-app",
                executable.to_str().unwrap(),
                &|| false,
                Duration::from_secs(10),
            )
            .unwrap();
        let reference = source
            .image_ref()
            .expect("Current unscaled capture must have an exact image reference");
        let mut reader = png::Decoder::new(source.png_bytes()).read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size()];
        let frame = reader.next_frame(&mut pixels).unwrap();
        assert_eq!(frame.color_type, png::ColorType::Rgba);
        let (mut left, mut top, mut right, mut bottom) = (frame.width, frame.height, 0, 0);
        let mut count = 0;
        for (index, pixel) in pixels[..frame.buffer_size()].chunks_exact(4).enumerate() {
            if pixel[3] == 255
                && pixel[..3]
                    .iter()
                    .zip([7u8, 59, 173])
                    .all(|(v, expected)| v.abs_diff(expected) <= 1)
            {
                let x = index as u32 % frame.width;
                let y = index as u32 / frame.width;
                left = left.min(x);
                right = right.max(x);
                top = top.min(y);
                bottom = bottom.max(y);
                count += 1;
            }
        }
        assert!(
            count >= 16 && right - left < 100 && bottom - top < 100,
            "Owned pixel canary must be unique and bounded"
        );
        let (x, y) = ((left + right) / 2, (top + bottom) / 2);
        let dir = tempfile::tempdir().unwrap();
        let (mut state, _) = setup_draft_confirmation_state(dir.path());
        state.desktop_adapter = adapter;
        let input =
            serde_json::json!({"app_id":"draft-app","image_ref":reference.image_ref,"x":x,"y":y});
        {
            let db = state.db.lock().unwrap();
            db.execute("UPDATE desktop_trusted_apps SET executable_path=?1, capabilities='[\"observe\",\"observeImage\",\"interact\"]' WHERE id='draft-app'",[executable.to_str().unwrap()]).unwrap();
            db.execute("UPDATE agent_steps SET tool_name='click_trusted_app_image',tool_input=?1,tool_output='Confirmation required before executing side-effect tool' WHERE id='call-1'",[input.to_string()]).unwrap();
        }
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(preview.operation, "imageclick");
        assert!(preview.image.is_some());
        let preview_id = preview.preview_id.clone();
        let receipt = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: Some(preview_id.clone()),
            },
        )
        .unwrap();
        assert!(receipt.success, "{}", receipt.output);
        assert!(receipt.output.contains("dispatched"));
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let observed = read_native_uia_fixture(&snapshot, pid, &title);
            if observed["visualClickCount"].as_u64()
                == Some(baseline["visualClickCount"].as_u64().unwrap() + 1)
            {
                assert_eq!(
                    observed["visualClickAtCenter"], true,
                    "Input did not reach the pixel canary's center"
                );
                for key in [
                    "invocationCount",
                    "selectionCount",
                    "checkedCount",
                    "keyDownCount",
                    "mouseWheelCount",
                    "denseButtonInvocationCounts",
                    "denseFieldChangeCounts",
                ] {
                    assert_eq!(observed[key], baseline[key], "unrequested effect: {key}");
                }
                break;
            }
            assert!(
                Instant::now() < deadline,
                "No independent pixel click receipt"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: Some(preview_id)
            }
        )
        .is_err());
        let report = serde_json::json!({"status":"passed","provider":"synthetic-no-model","clicks":1,"centerVerified":true,"sameConfirmationReplayDenied":true,"width":frame.width,"height":frame.height});
        std::fs::write(
            snapshot.parent().unwrap().join("visual-click-report.json"),
            serde_json::to_vec(&report).unwrap(),
        )
        .unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires scripts/native_uia_smoke.py and its owned interactive WPF fixture"]
    fn native_uia_fixture_capture() {
        let (runner_executable, executable, snapshot, process_id, title) =
            native_uia_fixture_parameters();
        let read_owned_fixture = || read_native_uia_fixture(&snapshot, process_id, &title);
        assert_eq!(read_owned_fixture()["denseMode"], true);

        // The libtest executable cannot enter the production helper's main.
        // The runner builds an isolated capture helper before this owned
        // fixture starts; only this opt-in test reads its explicit path.
        let capture_binary = std::fs::canonicalize(
            std::env::var_os("ANGELBOT_NATIVE_UIA_CAPTURE_EXE")
                .expect("run via scripts/native_uia_smoke.py"),
        )
        .unwrap();
        assert_eq!(capture_binary.file_name().unwrap(), "angelbot.exe");
        assert_ne!(capture_binary, std::env::current_exe().unwrap());
        // The private probe expects a process-comparison path, not Rust's
        // verbatim canonical Windows spelling. The production adapter already
        // performs this conversion; the runner supplies the original spelling.
        assert_eq!(
            std::fs::canonicalize(&runner_executable).unwrap(),
            executable
        );
        let before_capture = read_owned_fixture();
        // Start with the production adapter, before any UIA warm-up. Separate
        // discovery/helper budgets can pass while their combined call times out.
        let started = Instant::now();
        let image_result = crate::desktop_control::create_runtime_adapter()
            .capture_trusted_window_with_control(
                "draft-app",
                executable.to_str().unwrap(),
                &|| false,
                Duration::from_secs(8),
            );
        let cold_elapsed = started.elapsed();
        let cold_code = image_result
            .as_ref()
            .map(|_| "OK")
            .unwrap_or_else(|failure| failure.code.as_str())
            .to_owned();
        let probe_started = Instant::now();
        let target = crate::desktop_control::capture_target_probe(
            runner_executable.to_str().unwrap(),
            &|| false,
            Duration::from_secs(8),
        )
        .unwrap_or_else(|failure| {
            panic!(
                "cold={cold_code} ({cold_elapsed:?}); target probe={} ({:?})",
                failure.code,
                probe_started.elapsed()
            )
        });
        let probe_elapsed = probe_started.elapsed();
        assert_eq!(target.process_id, process_id);
        assert_eq!(
            std::fs::canonicalize(&target.executable_path).unwrap(),
            executable
        );
        let run_capture_helper = |target: &crate::window_capture::CaptureTarget| {
            use std::process::{Command, Stdio};
            let mut command = Command::new(&capture_binary);
            crate::child_process_env::apply_minimal_child_environment(&mut command);
            command
                .arg("--angelbot-window-capture-helper-v1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            // This existing host creates a hidden, bounded process-tree job,
            // drains pipes and reaps the helper and descendants on every exit.
            let helper_started = Instant::now();
            crate::window_capture::run_bounded_child(
                &mut command,
                Some(serde_json::to_vec(target).unwrap()),
                crate::window_capture::MAX_PNG_BYTES,
                &|| false,
                Duration::from_secs(8),
            )
            .unwrap_or_else(|failure| panic!(
                "cold={cold_code} ({cold_elapsed:?}); target probe=OK ({probe_elapsed:?}); helper={} ({:?})",
                failure.code, helper_started.elapsed()
            ))
        };
        let image = image_result.unwrap_or_else(|failure| {
            // Read-only phase isolation, never a retry of the production call.
            // Even if these independent probes succeed, preserve the cold failure.
            let helper_started = Instant::now();
            let helper = run_capture_helper(&target);
            let helper_code = if helper.status.success() { "EXIT_0".to_owned() }
                else { crate::window_capture::helper_failure(&helper.stderr).code };
            panic!("cold production capture failed: {} ({cold_elapsed:?}); target probe=OK ({probe_elapsed:?}); helper={helper_code} ({:?})",
                failure.code, helper_started.elapsed());
        });
        let captured = image.png_bytes();
        assert!(!captured.is_empty());
        assert!(captured.len() <= crate::window_capture::MAX_PNG_BYTES);
        let mut reader = png::Decoder::new(std::io::Cursor::new(captured))
            .read_info()
            .unwrap();
        let (width, height) = (reader.info().width, reader.info().height);
        assert!(width > 0 && height > 0 && width <= 2048 && height <= 2048);
        assert!(u64::from(width) * u64::from(height) <= 4 * 1024 * 1024);
        assert_eq!(reader.info().color_type, png::ColorType::Rgba);
        assert_eq!(reader.info().bit_depth, png::BitDepth::Eight);
        let mut pixels = vec![0; reader.output_buffer_size()];
        let frame = reader.next_frame(&mut pixels).unwrap();
        let pixels = &pixels[..frame.buffer_size()];
        crate::window_capture::validate_visible_pixels(pixels).unwrap();
        let marker_counts = [[17_u8, 201, 221], [239_u8, 31, 177]].map(|marker| {
            pixels
                .chunks_exact(4)
                .filter(|pixel| {
                    pixel[3] == 255
                        && pixel[..3]
                            .iter()
                            .zip(marker.iter())
                            .all(|(channel, expected)| channel.abs_diff(*expected) <= 3)
                })
                .count()
        });
        assert!(
            marker_counts.iter().all(|count| *count >= 32),
            "both owned opaque group colors must be captured; counts={marker_counts:?}"
        );

        let mut wrong_pid = target.clone();
        wrong_pid.process_id = if target.process_id == u32::MAX {
            1
        } else {
            target.process_id + 1
        };
        let rejected = run_capture_helper(&wrong_pid);
        assert!(!rejected.status.success());
        assert!(
            rejected.stdout.is_empty(),
            "wrong-PID capture must return no pixels"
        );
        assert_eq!(
            std::str::from_utf8(&rejected.stderr).unwrap().trim(),
            "TARGET_CHANGED"
        );
        // Only the fixture itself changes its window state. Capture must not
        // restore a minimized window or misreport it as an identity change.
        let command_path = snapshot.with_extension("command");
        let set_window_state = |command: &str, expected: &str| {
            std::fs::write(&command_path, command).unwrap();
            let started = Instant::now();
            while read_owned_fixture()["windowState"] != expected {
                assert!(started.elapsed() < Duration::from_secs(3));
                std::thread::sleep(Duration::from_millis(25));
            }
        };
        set_window_state("minimize", "Minimized");
        let minimized = run_capture_helper(&target);
        assert!(!minimized.status.success());
        assert!(minimized.stdout.is_empty());
        assert_eq!(
            std::str::from_utf8(&minimized.stderr).unwrap().trim(),
            "TARGET_MINIMIZED"
        );
        assert_eq!(read_owned_fixture()["windowState"], "Minimized");
        let probe_failure = crate::desktop_control::capture_target_probe(
            runner_executable.to_str().unwrap(),
            &|| false,
            Duration::from_secs(8),
        )
        .err()
        .expect("the production target probe must also reject minimized windows");
        assert_eq!(probe_failure.code, "TARGET_MINIMIZED");
        set_window_state("restore", "Normal");
        let restored = run_capture_helper(&target);
        assert!(restored.status.success());
        assert!(restored.stderr.is_empty());
        let restored = png::Decoder::new(std::io::Cursor::new(restored.stdout))
            .read_info()
            .unwrap();
        assert_eq!(
            (restored.info().width, restored.info().height),
            (width, height)
        );
        let after_capture = read_owned_fixture();
        for key in [
            "ordinaryValue",
            "ordinaryReadOnly",
            "readOnlyValue",
            "duplicateOneValue",
            "duplicateTwoValue",
            "passwordUnchanged",
            "denseFieldValues",
            "denseFieldChangeCounts",
            "denseChecked",
            "denseCheckedCounts",
            "denseUncheckedCounts",
            "denseButtonInvocationCounts",
            "invocationCount",
            "selectionCount",
            "checkedCount",
            "uncheckedCount",
            "indeterminateCount",
            "expansionCount",
            "collapseCount",
        ] {
            assert_eq!(
                after_capture[key], before_capture[key],
                "capture must not change owned controls"
            );
        }
    }

    #[test]
    fn desktop_draft_approval_requires_attested_live_target_and_exact_pending_text() {
        let dir = tempfile::tempdir().unwrap();
        let (state, mock) = setup_draft_confirmation_state(dir.path());
        let without_preview = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: None,
            },
        );
        assert!(without_preview.unwrap_err().contains("Inspect the live"));
        assert!(mock.actions().is_empty());

        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(preview.text.as_deref(), Some("exact pending draft"));
        assert_eq!(preview.app_display_name, "Draft App");
        assert_eq!(preview.control_name.as_deref(), Some("Message editor"));
        assert!(mock.actions().is_empty(), "preflight must not write");

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: Some(preview.preview_id),
            },
        )
        .unwrap();
        assert!(result.success);
        let actions = mock.actions();
        assert_eq!(actions.len(), 1);
        assert!(matches!(
            &actions[0],
            crate::desktop_control::DesktopAction::PrepareDraft {
                app_id,
                text,
                expected_target: Some(_),
                ..
            } if app_id == "draft-app" && text == "exact pending draft"
        ));
    }

    #[test]
    fn desktop_draft_preview_rejects_changed_configuration_or_pending_arguments() {
        for change_config in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_draft_confirmation_state(dir.path());
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            {
                let conn = state.db.lock().unwrap();
                if change_config {
                    conn.execute(
                        "UPDATE desktop_trusted_apps SET draft_selector = 'Other editor' WHERE id = 'draft-app'",
                        [],
                    )
                    .unwrap();
                } else {
                    conn.execute(
                        "UPDATE agent_steps SET tool_input = '{\"app_id\":\"draft-app\",\"text\":\"different draft\"}' WHERE id = 'call-1'",
                        [],
                    )
                    .unwrap();
                }
            }
            let result = resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: Some(preview.preview_id),
                },
            );
            assert!(result.is_err());
            assert!(mock.actions().is_empty());
            let conn = state.db.lock().unwrap();
            assert!(load_pending_confirmation(&conn, "s1", "msg-1", "call-1").is_ok());
        }
    }

    fn setup_field_confirmation_state(
        work_dir: &std::path::Path,
    ) -> (AppState, Arc<crate::desktop_control::MockDesktopAdapter>) {
        let (state, mock) = setup_draft_confirmation_state(work_dir);
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE desktop_trusted_apps
                 SET capabilities = '[\"fill\",\"observe\"]', draft_selector = NULL
                 WHERE id = 'draft-app'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE agent_steps
                 SET tool_name = 'set_trusted_app_text',
                     tool_input = '{\"app_id\":\"draft-app\",\"field_ref\":\"mock-field-ref\",\"text\":\"exact field value\"}',
                     tool_output = 'Confirmation required before executing side-effect tool ''set_trusted_app_text''.'
                 WHERE id = 'call-1'",
                [],
            )
            .unwrap();
        }
        let app = crate::commands::desktop::get_trusted_desktop_app_from_db(&state.db, "draft-app")
            .unwrap()
            .unwrap();
        let observed = state
            .desktop_adapter
            .observe_trusted_window(&app.id, &app.executable_path)
            .unwrap();
        assert_eq!(
            observed.controls[0].field_ref.as_deref(),
            Some("mock-field-ref")
        );
        (state, mock)
    }

    fn setup_control_confirmation_state(
        work_dir: &std::path::Path,
    ) -> (AppState, Arc<crate::desktop_control::MockDesktopAdapter>) {
        let (state, mock) = setup_draft_confirmation_state(work_dir);
        {
            let conn = state.db.lock().unwrap();
            conn.execute_batch(
                "UPDATE desktop_trusted_apps SET capabilities = '[\"interact\",\"observe\",\"observeImage\"]', draft_selector = NULL WHERE id = 'draft-app';
                 UPDATE agent_steps SET tool_name = 'operate_trusted_app_control', tool_input = '{\"app_id\":\"draft-app\",\"control_ref\":\"mock-control-ref\",\"action\":\"invoke\"}',
                 tool_output = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'call-1';
                 UPDATE messages SET tool_name = 'operate_trusted_app_control', content = 'Confirmation required before executing side-effect tool ''operate_trusted_app_control''.' WHERE id = 'tool-msg-1';"
            ).unwrap();
        }
        let app = crate::commands::desktop::get_trusted_desktop_app_from_db(&state.db, "draft-app")
            .unwrap()
            .unwrap();
        state
            .desktop_adapter
            .observe_trusted_window(&app.id, &app.executable_path)
            .unwrap();
        (state, mock)
    }

    #[test]
    fn control_actions_require_exact_live_preview_and_are_not_task_completion() {
        use crate::desktop_control::DesktopControlOperation;
        for (operation, reference, label) in [
            (
                DesktopControlOperation::Invoke,
                "mock-control-ref",
                "mockButton",
            ),
            (
                DesktopControlOperation::Select,
                "mock-select-ref",
                "mockOption",
            ),
            (
                DesktopControlOperation::Choose,
                "mock-choice-ref",
                "mockChoice",
            ),
            (
                DesktopControlOperation::Check,
                "mock-toggle-ref",
                "Test checkbox",
            ),
            (
                DesktopControlOperation::Uncheck,
                "mock-toggle-ref",
                "Test checkbox",
            ),
            (
                DesktopControlOperation::Expand,
                "mock-expand-ref",
                "mockMenu",
            ),
            (
                DesktopControlOperation::Collapse,
                "mock-expand-ref",
                "mockMenu",
            ),
            (
                DesktopControlOperation::ScrollDown,
                "mock-scroll-ref",
                "mockScrollPane",
            ),
            (
                DesktopControlOperation::ScrollUp,
                "mock-scroll-ref",
                "mockScrollPane",
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_control_confirmation_state(dir.path());
            if matches!(
                operation,
                DesktopControlOperation::ScrollDown
                    | DesktopControlOperation::ScrollUp
                    | DesktopControlOperation::Choose
            ) {
                let conn = state.db.lock().unwrap();
                conn.execute_batch(
                    "CREATE TABLE agent_permission_grants (scope TEXT PRIMARY KEY, permission TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL);
                     INSERT INTO agent_permission_grants VALUES ('global', 'full_access', NULL, 1);",
                ).unwrap();
                conn.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, 'full_access', 1)",
                    params![AGENT_EXECUTION_PERMISSION_KEY],
                )
                .unwrap();
                assert_eq!(
                    agent_execution_permission_from_conn(&conn).unwrap(),
                    "full_access"
                );
            }
            let mut arguments = serde_json::json!({"app_id":"draft-app","control_ref":reference,"action":operation});
            if operation == DesktopControlOperation::Choose {
                arguments["option"] = serde_json::json!("Second option");
            }
            state
                .db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![arguments.to_string()],
                )
                .unwrap();
            let request = |preview_id| ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id,
            };
            assert!(resolve_agent_confirmation_impl(&state, request(None)).is_err());
            assert!(mock.actions().is_empty());
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            assert_eq!(preview.operation, operation.as_str());
            assert_eq!(preview.control_name.as_deref(), Some(label));
            assert!(preview.text.is_none());
            assert_eq!(
                preview.option.as_deref(),
                if operation == DesktopControlOperation::Choose {
                    Some("Second option")
                } else {
                    None
                }
            );
            let displayed = serde_json::to_string(&preview).unwrap();
            assert!(!displayed.contains(reference));
            assert!(!displayed.contains("runtimeId"));
            assert!(mock.actions().is_empty(), "preview cannot invoke");
            let result =
                resolve_agent_confirmation_impl(&state, request(Some(preview.preview_id.clone())))
                    .unwrap();
            assert!(result.success, "{}", result.output);
            let receipt: serde_json::Value = serde_json::from_str(
                result
                    .output
                    .strip_prefix("Confirmation approved: ")
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                receipt["status"],
                if operation == DesktopControlOperation::Invoke {
                    "dispatched"
                } else {
                    "verified"
                }
            );
            assert_eq!(receipt["action"], operation.as_str());
            assert!(matches!(
                mock.actions().as_slice(),
                [crate::desktop_control::DesktopAction::OperateControl {
                    operation: approved_operation,
                    expected_target: Some(_),
                    ..
                }] if *approved_operation == operation
            ));
            assert!(
                resolve_agent_confirmation_impl(&state, request(Some(preview.preview_id))).is_err()
            );
            assert_eq!(mock.actions().len(), 1, "same approval cannot invoke twice");
        }
    }

    #[test]
    fn control_invocation_rejects_forged_expired_changed_or_revoked_targets() {
        for scenario in [
            "forged",
            "unsupported_action",
            "missing_action",
            "unknown_action",
            "expired",
            "changed",
            "changed_action",
            "changed_scroll_direction",
            "changed_check_action",
            "changed_choice_option",
            "revoked",
            "replaced",
            "revoke_restore",
            "delete_readd",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_control_confirmation_state(dir.path());
            if scenario == "changed_choice_option" {
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-choice-ref","action":"choose","option":"Approved option"}).to_string()],
                ).unwrap();
            }
            if scenario == "changed_scroll_direction" {
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-scroll-ref","action":"scrolldown"}).to_string()],
                ).unwrap();
            }
            if scenario == "changed_check_action" {
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-toggle-ref","action":"check"}).to_string()],
                ).unwrap();
            }
            if matches!(
                scenario,
                "forged" | "unsupported_action" | "missing_action" | "unknown_action"
            ) {
                let mut input = serde_json::json!({"app_id":"draft-app","control_ref":"mock-control-ref","action":"invoke"});
                match scenario {
                    "forged" => input["control_ref"] = serde_json::json!("forged"),
                    "unsupported_action" => input["action"] = serde_json::json!("select"),
                    "missing_action" => {
                        input.as_object_mut().unwrap().remove("action");
                    }
                    "unknown_action" => input["action"] = serde_json::json!("toggle"),
                    _ => unreachable!(),
                }
                state
                    .db
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                        params![input.to_string()],
                    )
                    .unwrap();
                assert!(
                    preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").is_err()
                );
            } else {
                if scenario == "revoke_restore" {
                    // Force wall-clock writes below the existing revision:
                    // model same-second saves and backwards clock changes.
                    state.db.lock().unwrap().execute("UPDATE desktop_trusted_apps SET updated_at = ?1 WHERE id = 'draft-app'", params![Utc::now().timestamp() + 3600]).unwrap();
                }
                let preview =
                    preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
                match scenario {
                    "expired" => {
                        state
                            .desktop_action_previews
                            .leases
                            .lock()
                            .unwrap()
                            .get_mut(&preview.preview_id)
                            .unwrap()
                            .expires_at = Instant::now()
                    }
                    "changed" => {
                        state.db.lock().unwrap().execute("UPDATE agent_steps SET tool_input = '{\"app_id\":\"draft-app\",\"control_ref\":\"other-ref\",\"action\":\"invoke\"}' WHERE id = 'call-1'", []).unwrap();
                    }
                    "changed_action" => {
                        state.db.lock().unwrap().execute("UPDATE agent_steps SET tool_input = '{\"app_id\":\"draft-app\",\"control_ref\":\"mock-control-ref\",\"action\":\"select\"}' WHERE id = 'call-1'", []).unwrap();
                    }
                    "changed_scroll_direction" => {
                        state.db.lock().unwrap().execute(
                            "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                            params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-scroll-ref","action":"scrollup"}).to_string()],
                        ).unwrap();
                    }
                    "changed_check_action" => {
                        state.db.lock().unwrap().execute(
                            "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                            params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-toggle-ref","action":"uncheck"}).to_string()],
                        ).unwrap();
                    }
                    "changed_choice_option" => {
                        state.db.lock().unwrap().execute(
                            "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                            params![serde_json::json!({"app_id":"draft-app","control_ref":"mock-choice-ref","action":"choose","option":"Different option"}).to_string()],
                        ).unwrap();
                    }
                    "revoked" => {
                        state.db.lock().unwrap().execute("UPDATE desktop_trusted_apps SET capabilities = '[\"observe\"]' WHERE id = 'draft-app'", []).unwrap();
                    }
                    "replaced" => {
                        state.db.lock().unwrap().execute("UPDATE desktop_trusted_apps SET updated_at = 999 WHERE id = 'draft-app'", []).unwrap();
                    }
                    "revoke_restore" | "delete_readd" => {
                        let original = crate::commands::desktop::get_trusted_desktop_app_from_db(
                            &state.db,
                            "draft-app",
                        )
                        .unwrap()
                        .unwrap();
                        if scenario == "revoke_restore" {
                            let mut revoked = original.clone();
                            revoked.capabilities.retain(|value| {
                                value != crate::commands::desktop::CAPABILITY_INTERACT
                            });
                            let revoked = crate::commands::desktop::save_desktop_trusted_app_impl(
                                &state, revoked,
                            )
                            .unwrap();
                            let restored = crate::commands::desktop::save_desktop_trusted_app_impl(
                                &state,
                                original.clone(),
                            )
                            .unwrap();
                            assert!(revoked.updated_at > original.updated_at);
                            assert!(restored.updated_at > revoked.updated_at);
                            assert_eq!(restored.capabilities, original.capabilities);
                        } else {
                            crate::commands::desktop::delete_desktop_trusted_app_impl(
                                &state,
                                &original.id,
                            )
                            .unwrap();
                            crate::commands::desktop::save_desktop_trusted_app_impl(
                                &state, original,
                            )
                            .unwrap();
                        }
                    }
                    _ => unreachable!(),
                }
                let resolved = resolve_agent_confirmation_impl(
                    &state,
                    ResolveAgentConfirmationRequest {
                        session_id: "s1".into(),
                        message_id: "msg-1".into(),
                        call_id: "call-1".into(),
                        decision: "approved".into(),
                        preview_id: Some(preview.preview_id),
                    },
                );
                assert!(
                    resolved.is_err() || !resolved.unwrap().success,
                    "{scenario}"
                );
            }
            assert!(mock.actions().is_empty(), "{scenario} must not invoke");
        }
    }

    #[test]
    fn busy_desktop_confirmation_requires_new_preview_without_settling_or_replaying() {
        let dir = tempfile::tempdir().unwrap();
        let (state, mock) = setup_field_confirmation_state(dir.path());
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        let request = |preview_id: String| ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id: Some(preview_id),
        };
        mock.fail_next_action_before_dispatch(crate::desktop_control::DesktopAdapterError::new(
            "TARGET_BUSY",
            "another operation owns the gate",
        ));
        let error = resolve_agent_confirmation_impl(&state, request(preview.preview_id.clone()))
            .unwrap_err();
        assert!(error.starts_with("TARGET_BUSY:"));
        assert!(mock.actions().is_empty());
        assert!(
            load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").is_ok()
        );
        assert!(
            resolve_agent_confirmation_impl(&state, request(preview.preview_id)).is_err(),
            "consumed preview cannot be replayed"
        );
        let fresh = preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        assert!(
            resolve_agent_confirmation_impl(&state, request(fresh.preview_id.clone()))
                .unwrap()
                .success
        );
        assert!(resolve_agent_confirmation_impl(&state, request(fresh.preview_id)).is_err());
        assert_eq!(mock.actions().len(), 1);
        for code in ["RESULT_UNKNOWN", "ADAPTER_FAILED"] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_field_confirmation_state(dir.path());
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            mock.fail_next_action_before_dispatch(
                crate::desktop_control::DesktopAdapterError::new(
                    code,
                    "not a pre-dispatch busy refusal",
                ),
            );
            let receipt =
                resolve_agent_confirmation_impl(&state, request(preview.preview_id)).unwrap();
            assert!(!receipt.success);
            assert!(
                load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1")
                    .is_err(),
                "{code} is not safe to repeat"
            );
        }
    }

    #[test]
    fn trusted_field_write_uses_observed_ref_and_backend_preview_not_model_target() {
        {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_field_confirmation_state(dir.path());
            for input in [
                serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref"}),
                serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":null}),
                serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":false}),
                serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":"\0"}),
                serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":"x".repeat(20_001)}),
            ] {
                state
                    .db
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                        params![input.to_string()],
                    )
                    .unwrap();
                assert!(
                    preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").is_err()
                );
                assert!(mock.actions().is_empty());
            }
            state.db.lock().unwrap().execute(
                "UPDATE agent_steps SET tool_name = 'prepare_message_draft', tool_input = ?1 WHERE id = 'call-1'",
                params![serde_json::json!({"app_id":"draft-app","text":""}).to_string()],
            ).unwrap();
            assert_eq!(
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap_err(),
                "Stored text is invalid"
            );
            assert!(mock.actions().is_empty());
        }
        for requested_text in ["exact field value", "", " \n"] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_field_confirmation_state(dir.path());
            state.db.lock().unwrap().execute(
            "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
            params![serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":requested_text}).to_string()],
        ).unwrap();
            let missing = resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: None,
                },
            );
            assert!(missing.is_err());
            assert!(mock.actions().is_empty());

            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            assert_eq!(preview.operation, "field");
            assert_eq!(preview.control_name.as_deref(), Some("mockField"));
            assert_eq!(preview.text.as_deref(), Some(requested_text));
            assert!(mock.actions().is_empty());

            let result = resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: Some(preview.preview_id),
                },
            )
            .unwrap();
            assert!(result.success);
            assert!(matches!(mock.actions().as_slice(), [
            crate::desktop_control::DesktopAction::SetText {
                app_id,
                text,
                expected_target: Some(identity),
                ..
            }
        ] if app_id == "draft-app"
            && identity.automation_id.as_deref() == Some("mock-field-ref")
            && text == requested_text));
        }
    }

    #[test]
    fn trusted_field_write_rejects_revoked_fill_or_invalid_observation_ref() {
        for scenario in ["identity", "reference", "contentToEmpty", "emptyToContent"] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = setup_field_confirmation_state(dir.path());
            if scenario == "emptyToContent" {
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","field_ref":"mock-field-ref","text":""}).to_string()],
                ).unwrap();
            }
            let preview =
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
            assert_eq!(preview.control_name.as_deref(), Some("mockField"));
            if scenario == "identity" {
                let mut previews = state.desktop_action_previews.leases.lock().unwrap();
                let DesktopActionPreviewTarget::Action(target) =
                    &mut previews.get_mut(&preview.preview_id).unwrap().target
                else {
                    panic!("a field preview must bind its target");
                };
                target.automation_id = Some("other-field-ref".into());
            } else {
                let field_ref = if scenario == "reference" {
                    "other-field-ref"
                } else {
                    "mock-field-ref"
                };
                let text = if scenario == "contentToEmpty" {
                    ""
                } else {
                    "exact field value"
                };
                state.db.lock().unwrap().execute(
                    "UPDATE agent_steps SET tool_input = ?1 WHERE id = 'call-1'",
                    params![serde_json::json!({"app_id":"draft-app","field_ref":field_ref,"text":text}).to_string()],
                ).unwrap();
            }
            let result = resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: Some(preview.preview_id),
                },
            );
            assert!(result.is_err() || !result.unwrap().success);
            assert!(
                mock.actions().is_empty(),
                "{scenario} mismatch must reject before an effect"
            );
        }
        let dir = tempfile::tempdir().unwrap();
        let (state, mock) = setup_field_confirmation_state(dir.path());
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE agent_steps SET tool_input = '{\"app_id\":\"draft-app\",\"field_ref\":\"forged-ref\",\"text\":\"exact field value\"}' WHERE id = 'call-1'",
                [],
            )
            .unwrap();
        }
        assert!(preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").is_err());
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE agent_steps SET tool_input = '{\"app_id\":\"draft-app\",\"field_ref\":\"mock-field-ref\",\"text\":\"exact field value\"}' WHERE id = 'call-1'",
                [],
            )
            .unwrap();
        }
        let preview =
            preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").unwrap();
        state.db.lock().unwrap().execute(
            "UPDATE desktop_trusted_apps SET capabilities = '[\"observe\"]' WHERE id = 'draft-app'",
            [],
        ).unwrap();
        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: Some(preview.preview_id),
            },
        );
        let result = result.unwrap();
        assert!(!result.success);
        assert!(result.output.contains("no longer available"));
        assert!(mock.actions().is_empty());
        assert!(
            load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").is_err()
        );
    }

    #[test]
    fn desktop_action_attempt_is_not_reapprovable_after_interruption() {
        for invocation in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (state, mock) = if invocation {
                setup_control_confirmation_state(dir.path())
            } else {
                setup_field_confirmation_state(dir.path())
            };
            let pending =
                load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1")
                    .unwrap();
            {
                let mut conn = state.db.lock().unwrap();
                let tx = conn.unchecked_transaction().unwrap();
                arm_confirmed_action_in_tx(&tx, "s1", "msg-1", "call-1", &pending).unwrap();
                tx.commit().unwrap();
            }
            assert!(
                mock.actions().is_empty(),
                "arming precedes any OS side effect"
            );
            let conn = state.db.lock().unwrap();
            assert!(load_pending_confirmation(&conn, "s1", "msg-1", "call-1").is_err());
            assert!(conn
                .query_row(
                    "SELECT tool_output FROM agent_steps WHERE id = 'call-1'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
                .contains("RESULT_UNKNOWN"));
            assert!(conn
                .query_row(
                    "SELECT content FROM messages WHERE id = 'tool-msg-1'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
                .contains("RESULT_UNKNOWN"));
            drop(conn);
            assert!(
                preflight_pending_desktop_action_impl(&state, "s1", "msg-1", "call-1").is_err()
            );

            {
                let mut conn = state.db.lock().unwrap();
                let tx = conn.unchecked_transaction().unwrap();
                finish_confirmed_action_in_tx(
                    &tx,
                    "s1",
                    "msg-1",
                    "call-1",
                    &pending,
                    true,
                    "Confirmation approved: verified",
                )
                .unwrap();
                tx.commit().unwrap();
            }
            let conn = state.db.lock().unwrap();
            assert_eq!(
                conn.query_row(
                    "SELECT success FROM agent_steps WHERE id = 'call-1'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                1
            );
            assert!(conn
                .query_row(
                    "SELECT content FROM messages WHERE id = 'tool-msg-1'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
                .contains("verified"));
        }
    }

    #[test]
    fn desktop_text_write_does_not_arm_without_durable_tool_result() {
        let dir = tempfile::tempdir().unwrap();
        let (state, mock) = setup_field_confirmation_state(dir.path());
        let pending =
            load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").unwrap();
        let mut conn = state.db.lock().unwrap();
        conn.execute("DELETE FROM messages WHERE id = 'tool-msg-1'", [])
            .unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        assert!(
            arm_confirmed_action_in_tx(&tx, "s1", "msg-1", "call-1", &pending)
                .unwrap_err()
                .contains("durable tool result")
        );
        drop(tx);
        assert!(load_pending_confirmation(&conn, "s1", "msg-1", "call-1").is_ok());
        assert!(mock.actions().is_empty());
    }

    #[test]
    fn unknown_external_write_blocks_other_approvals_and_continuation() {
        let dir = tempfile::tempdir().unwrap();
        {
            let (state, mock) = setup_field_confirmation_state(dir.path());
            state
                .db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE task_runs SET resumable=0 WHERE session_id='s1' AND message_id='msg-1'",
                    [],
                )
                .unwrap();
            assert!(load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").is_err(),
                "without an unknown sibling, a non-resumable task must retain the old pending-action gate");
            assert!(mock.actions().is_empty());
        }
        let (state, mock) = setup_field_confirmation_state(dir.path());
        {
            let conn = state.db.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO messages
                     (id, session_id, role, content, tool_call_id, tool_name, created_at)
                 VALUES ('tool-msg-2', 's1', 'tool',
                      'Error: Confirmation required before executing side-effect tool ''open_windows_setting''.',
                     'call-2', 'open_windows_setting', 11);
                 INSERT INTO agent_steps
                     (id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
                 VALUES ('call-2', 's1', 'open_windows_setting', '{\"page\":\"sound\"}',
                      'Error: Confirmation required before executing side-effect tool ''open_windows_setting''.',
                     0, 2, 11);",
            )
            .unwrap();
        }
        let first =
            load_pending_confirmation(&state.db.lock().unwrap(), "s1", "msg-1", "call-1").unwrap();
        let ordinary_output = r#"Error: {"code":"COMMAND_FAILED","stderr":"The text RESULT_UNKNOWN appears in an error message."}"#;
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_steps (id,session_id,tool_name,tool_output,success,seq,created_at)
                 VALUES ('known-failure','s1','run_project_command',?1,0,3,11)",
                [ordinary_output],
            )
            .unwrap();
            ensure_task_outcome_known(&conn, "s1", "msg-1").unwrap();
            conn.execute("DELETE FROM agent_steps WHERE id='known-failure'", [])
                .unwrap();
        }
        let unknown = r#"Error: {"code":"RESULT_UNKNOWN","message":"Confirmation required in command stdout"}"#;
        {
            let mut conn = state.db.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            arm_confirmed_action_in_tx(&tx, "s1", "msg-1", "call-1", &first).unwrap();
            finish_confirmed_action_in_tx(&tx, "s1", "msg-1", "call-1", &first, false, unknown)
                .unwrap();
            tx.commit().unwrap();
        }
        let error = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-2".into(),
                decision: "approved".into(),
                preview_id: None,
            },
        )
        .unwrap_err();
        assert!(error.contains("unknown result"));
        let error = prepare_task_continuation(&state, "s1", "msg-1").unwrap_err();
        assert!(error.contains("unknown result"));
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT resumable FROM task_runs WHERE session_id='s1' AND message_id='msg-1'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
        assert!(mock.actions().is_empty());
        assert!(resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "rejected".into(),
                preview_id: None,
            },
        )
        .is_err());
        let rejected = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-2".into(),
                decision: "rejected".into(),
                preview_id: None,
            },
        )
        .unwrap();
        assert_eq!(rejected.confirmation_status.as_deref(), Some("rejected"));
        let saved: (String, String) = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT tool_output, (SELECT content FROM messages WHERE id='tool-msg-1')
             FROM agent_steps WHERE id='call-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(saved, (unknown.into(), unknown.into()));
        assert!(mock.actions().is_empty());
    }

    struct LiveMcpEchoServer {
        calls_path: PathBuf,
        schema_path: PathBuf,
    }

    fn start_live_mcp_echo_server(state: &AppState, dir: &tempfile::TempDir) -> LiveMcpEchoServer {
        let calls_path = dir.path().join("mcp-calls.jsonl");
        let schema_path = dir.path().join("mcp-schema-mode.txt");
        let server_path = dir.path().join("mcp-server.cjs");
        let calls_path_js = calls_path.to_string_lossy().replace('\\', "\\\\");
        let schema_path_js = schema_path.to_string_lossy().replace('\\', "\\\\");
        fs::write(&schema_path, "string").unwrap();
        fs::write(
            &server_path,
            format!(
                r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = "{calls_path}";
const schemaPath = "{schema_path}";
const rl = readline.createInterface({{ input: process.stdin }});
function send(id, result) {{
  process.stdout.write(JSON.stringify({{ jsonrpc: '2.0', id, result }}) + '\n');
}}
rl.on('line', (line) => {{
  const req = JSON.parse(line);
  if (req.method === 'initialize') {{
    send(req.id, {{ protocolVersion: '2024-11-05', capabilities: {{ tools: {{}} }}, serverInfo: {{ name: 'angelbot-test-mcp', version: '1.0.0' }} }});
    return;
  }}
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {{
    const schemaMode = fs.readFileSync(schemaPath, 'utf8').trim();
    if (schemaMode === 'removed') {{
      send(req.id, {{ tools: [] }});
      return;
    }}
    const messageType = schemaMode === 'number' ? 'number' : 'string';
    send(req.id, {{ tools: [{{ name: 'echo', description: 'Echo a message', inputSchema: {{ type: 'object', properties: {{ message: {{ type: messageType }} }}, required: ['message'], additionalProperties: false }} }}] }});
    return;
  }}
  if (req.method === 'tools/call') {{
    fs.appendFileSync(callsPath, JSON.stringify(req.params) + '\n');
    send(req.id, {{ content: [{{ type: 'text', text: 'echo:' + req.params.arguments.message }}] }});
    return;
  }}
  send(req.id, {{}});
}});
"#,
                calls_path = calls_path_js,
                schema_path = schema_path_js,
            ),
        )
        .unwrap();

        state
            .mcp_manager
            .start(
                "mcp-test",
                "test mcp",
                "node",
                &server_path.to_string_lossy(),
                "",
            )
            .unwrap();
        assert_eq!(state.mcp_manager.list_tools("mcp-test").unwrap().len(), 1);
        LiveMcpEchoServer {
            calls_path,
            schema_path,
        }
    }

    fn configure_test_mcp_workspace(state: &AppState, enabled: bool) {
        let conn = state.db.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, command TEXT NOT NULL DEFAULT 'node', args TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL);
            CREATE TABLE mcp_workspace_enablements (
                workspace_id TEXT NOT NULL,
                server_id TEXT NOT NULL,
                enabled_at INTEGER NOT NULL,
                PRIMARY KEY (workspace_id, server_id)
            );
            "#,
        )
        .unwrap();
        conn.execute_batch(include_str!("../migrations/080_mcp_tool_catalog.sql"))
            .unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, path, kind) SELECT 'workspace-1', 'Test workspace', work_dir, 'project' FROM sessions WHERE id='s1'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE sessions SET project_id = 'workspace-1' WHERE id = 's1'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers (id, enabled) VALUES ('mcp-test', 1)",
            [],
        )
        .unwrap();
        if enabled {
            conn.execute(
                "INSERT INTO mcp_workspace_enablements (workspace_id, server_id, enabled_at)
                 VALUES ('workspace-1', 'mcp-test', 1)",
                [],
            )
            .unwrap();
        }
    }

    fn cached_mcp_echo_schema_version(state: &AppState) -> String {
        state
            .mcp_manager
            .get_cached_tools("mcp-test")
            .into_iter()
            .find(|tool| tool.name == "echo")
            .expect("echo tool should have been discovered")
            .snapshot_for("mcp-test")
            .revision
    }

    fn configure_pending_mcp_echo_confirmation(
        state: &AppState,
        tool_name: &str,
        mcp_schema_version: Option<&str>,
    ) {
        let output =
            format!("Confirmation required before executing side-effect tool '{tool_name}'.");
        let plan = serde_json::json!([tool_name]).to_string();
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE agent_steps
             SET tool_name = ?1,
                 tool_input = ?2,
                 tool_output = ?3,
                 mcp_schema_version = ?4
             WHERE id = 'call-1'",
            params![
                tool_name,
                r#"{"message":"hello"}"#,
                output,
                mcp_schema_version
            ],
        )
        .unwrap();
        conn.execute(
            "UPDATE task_runs
             SET goal = 'Call MCP echo', plan = ?1
             WHERE message_id = 'msg-1'",
            params![plan],
        )
        .unwrap();
    }

    #[test]
    fn rejecting_confirmation_updates_step_without_executing_tool() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "rejected".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_eq!(result.confirmation_status.as_deref(), Some("rejected"));
        assert!(!dir.path().join("approved.txt").exists());

        let conn = state.db.lock().unwrap();
        let stored: (String, String, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "needs_attention");
        assert_eq!(stored.1, "rejected");
        assert_eq!(stored.2, 1);
        let facts_json: String = conn
            .query_row(
                "SELECT facts_json FROM task_run_facts WHERE message_id = 'msg-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let facts: TaskFacts = serde_json::from_str(&facts_json).unwrap();
        assert!(facts.pending_confirmation.is_none());
        assert_eq!(facts.failed_steps, vec!["call-1"]);
        assert_eq!(facts.plan[0].status, PlanStepStatus::Failed);
        assert_eq!(
            facts.terminal_reason,
            Some(TaskTerminalReason::NeedsAttention)
        );
    }

    #[test]
    fn cancelling_pending_confirmation_makes_it_non_executable() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());

        cancel_agent_task_impl(&state, "s1", "msg-1").unwrap();

        {
            let conn = state.db.lock().unwrap();
            let stored: (String, String, i32) = conn
                .query_row(
                    "SELECT status, confirmation_state, resumable
                     FROM task_runs WHERE message_id = 'msg-1'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(stored, ("stopped".to_string(), "none".to_string(), 0));

            let step_output: String = conn
                .query_row(
                    "SELECT tool_output FROM agent_steps WHERE id = 'call-1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(step_output.contains("Confirmation cancelled"));
            assert!(!step_output.contains("Confirmation required"));

            let tool_output: String = conn
                .query_row(
                    "SELECT content FROM messages WHERE id = 'tool-msg-1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(tool_output, step_output);

            let facts_json: String = conn
                .query_row(
                    "SELECT facts_json FROM task_run_facts WHERE message_id = 'msg-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let facts: TaskFacts = serde_json::from_str(&facts_json).unwrap();
            assert!(facts.pending_confirmation.is_none());
            assert_eq!(facts.plan[0].status, PlanStepStatus::Skipped);
            assert_eq!(facts.terminal_reason, Some(TaskTerminalReason::Stopped));
        }

        let approval = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        );
        assert!(
            approval.is_err(),
            "cancelled confirmation must not be approved"
        );
        assert!(!dir.path().join("approved.txt").exists());
    }

    #[test]
    fn stale_confirmation_resolver_cannot_execute_or_revive_a_cancelled_task() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        // Simulate a browser confirmation request that read its durable inputs
        // just before another user action stopped the task.
        let stale_pending = {
            let conn = state.db.lock().unwrap();
            load_pending_confirmation(&conn, "s1", "msg-1", "call-1").unwrap()
        };

        cancel_agent_task_impl(&state, "s1", "msg-1").unwrap();

        // A late resolver must fail its compare-and-swap rather than changing
        // the cancelled step back to an approved result.
        let stale_settlement = {
            let mut conn = state.db.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            settle_pending_confirmation_in_tx(
                &tx,
                "s1",
                "msg-1",
                "call-1",
                &stale_pending,
                true,
                "Confirmation approved: stale resolver result",
            )
        };
        assert!(stale_settlement.is_err());

        // The public resolver now rechecks the same exact pending state before
        // it can reach the write_file handler.
        let approval = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        );
        assert!(approval.is_err());
        assert!(!dir.path().join("approved.txt").exists());

        let conn = state.db.lock().unwrap();
        let state_after: (String, String, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable
                 FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state_after, ("stopped".into(), "none".into(), 0));
        let output: String = conn
            .query_row(
                "SELECT tool_output FROM agent_steps WHERE id = 'call-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(output.contains("Confirmation cancelled"));
    }

    #[test]
    fn rejecting_a_pending_tool_still_works_after_the_capability_disappears() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_steps SET tool_name='no-longer-available' WHERE id='call-1'",
                [],
            )
            .unwrap();

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "rejected".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_eq!(result.confirmation_status.as_deref(), Some("rejected"));
    }

    #[test]
    fn delegated_change_materialization_uses_the_standard_confirmation_flow() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = setup_confirmation_state(dir.path());
        let (service, calls) = crate::agent::delegation_service::test_support::recording_service(
            crate::agent::delegation_contract::ContractLimits::default(),
        );
        state.delegation_pump =
            Some(crate::agent::delegation_pump::DelegationPumpHostHandle::new(service));
        let registry =
            crate::commands::foreground_tool_surface::ForegroundToolSurface::new(&state, None)
                .build_for_session("s1".to_string())
                .unwrap();
        assert!(
            registry
                .get("materialize_delegated_change")
                .expect("materialization tool should be registered")
                .requires_confirmation
        );
        for name in [
            "list_delegated_work",
            "stop_delegated_work",
            "review_delegated_delivery",
        ] {
            assert!(
                registry.contains(name),
                "live service control missing: {name}"
            );
        }
        assert!(
            calls.lock().unwrap().is_empty(),
            "assembly must not start work"
        );
        state.delegation_pump = None;
        let unavailable =
            crate::commands::foreground_tool_surface::ForegroundToolSurface::new(&state, None)
                .build_for_session("s1".to_string())
                .unwrap();
        assert!(!unavailable.contains("materialize_delegated_change"));
    }

    #[test]
    fn personal_workspace_can_approve_a_reminder_without_gaining_file_tools() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        let when = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        conn.execute_batch(
            "INSERT INTO messages (id,session_id,role,content,created_at)
             VALUES ('personal-reminder-message','personal-main','assistant','Needs approval',11);
             INSERT INTO messages (id,session_id,role,content,tool_call_id,tool_name,created_at)
             VALUES ('personal-reminder-receipt','personal-main','tool',
                     'Confirmation required before executing side-effect tool ''schedule_reminder''.',
                     'personal-reminder-call','schedule_reminder',11);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_steps
             (id,call_id,session_id,tool_name,tool_input,tool_output,success,seq,created_at)
             VALUES ('personal-reminder-call','personal-reminder-call','personal-main','schedule_reminder',?1,
                     'Confirmation required before executing side-effect tool ''schedule_reminder''.',0,1,11)",
            params![serde_json::json!({
                "title": "喝水",
                "body": "记得喝水",
                "when": when
            })
            .to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_runs
             (id,session_id,message_id,goal,status,plan,confirmation_state,resumable,
              step_count,completed_step_count,continuation_context,created_at,updated_at)
             VALUES ('personal-reminder-message','personal-main','personal-reminder-message',
                     'Create reminder','awaiting_confirmation','[\"schedule_reminder\"]','pending',
                     1,1,0,'',10,11)",
            [],
        )
        .unwrap();
        let state = app_state_from_connection(conn);
        let registry =
            crate::commands::foreground_tool_surface::ForegroundToolSurface::new(&state, None)
                .build_for_session("personal-main".to_string())
                .unwrap();
        assert!(!registry.contains("read_file"));
        assert!(!registry.contains("organize_workspace_item"));
        assert!(!registry.contains("reveal_workspace_item"));
        assert!(registry.contains("inspect_desktop_capabilities"));
        assert!(registry.contains("schedule_reminder"));

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "personal-main".to_string(),
                message_id: "personal-reminder-message".to_string(),
                call_id: "personal-reminder-call".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(result.success, "{}", result.output);
        let reminders: i64 = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM automations WHERE executor_kind='notification' AND workspace_id='personal'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(reminders, 1);
    }

    fn setup_pending_project_command(work_dir: &std::path::Path, script: &str) -> AppState {
        let state = setup_confirmation_state(work_dir);
        let args = serde_json::json!({"command":"python","args":[script]}).to_string();
        let conn = state.db.lock().unwrap();
        conn.execute(
            "UPDATE agent_steps SET tool_name='run_project_command',tool_input=?1 WHERE id='call-1'",
            [&args],
        ).unwrap();
        conn.execute(
            "UPDATE messages SET tool_name='run_project_command' WHERE id='tool-msg-1'",
            [],
        )
        .unwrap();
        drop(conn);
        state
    }

    #[test]
    fn project_command_confirmation_is_consumed_before_execution() {
        for (decision, loses_receipt) in
            [("approved", false), ("rejected", false), ("approved", true)]
        {
            let dir = tempfile::tempdir().unwrap();
            let marker = dir.path().join("runs.txt");
            std::fs::write(
                dir.path().join("once.py"),
                "with open('runs.txt', 'ab') as f:\n    f.write(b'ran\\n')\nprint('owned command ran')\n",
            ).unwrap();
            let state = setup_pending_project_command(dir.path(), "once.py");
            if loses_receipt {
                let conn = state.db.lock().unwrap();
                conn.execute_batch(
                    "CREATE TRIGGER lose_command_receipt BEFORE UPDATE ON agent_steps
                     WHEN NEW.id='call-1' AND NEW.success=1
                     BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END;",
                )
                .unwrap();
            }
            let request = ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: decision.into(),
                preview_id: None,
            };
            let result = resolve_agent_confirmation_impl(&state, request.clone());
            if loses_receipt {
                assert!(result.unwrap_err().contains("synthetic receipt failure"));
                let conn = state.db.lock().unwrap();
                for query in [
                    "SELECT tool_output FROM agent_steps WHERE id='call-1'",
                    "SELECT content FROM messages WHERE id='tool-msg-1'",
                ] {
                    let receipt: String = conn.query_row(query, [], |row| row.get(0)).unwrap();
                    assert_eq!(receipt, CONFIRMED_ACTION_INTERRUPTED);
                }
                drop(conn);
                assert!(prepare_task_continuation(&state, "s1", "msg-1").is_err());
            } else {
                let receipt = result.unwrap();
                assert_eq!(receipt.success, decision == "approved");
                assert_eq!(receipt.confirmation_status.as_deref(), Some(decision));
            }
            let mut replay = request;
            replay.decision = "approved".into();
            assert!(resolve_agent_confirmation_impl(&state, replay).is_err());
            if decision == "approved" {
                assert_eq!(std::fs::read(&marker).unwrap(), b"ran\n");
            } else {
                assert!(!marker.exists());
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn stopping_approved_project_command_ends_the_running_process_tree() {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use std::time::{Duration, Instant};
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("wait.py"),
            r#"import subprocess
import sys
subprocess.run([sys.executable, "-c", """
import os
import time
from pathlib import Path
Path('child.tmp').write_text(str(os.getpid()))
Path('child.tmp').replace('child.pid')
time.sleep(12)
Path('late.txt').touch()
"""])
"#,
        )
        .unwrap();
        let state = setup_pending_project_command(dir.path(), "wait.py");
        let approval = ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id: None,
        };

        std::thread::scope(|scope| {
            let execution =
                scope.spawn(|| resolve_agent_confirmation_impl(&state, approval.clone()));
            let deadline = Instant::now() + Duration::from_secs(8);
            let child = loop {
                if let Ok(pid) = std::fs::read_to_string(dir.path().join("child.pid")) {
                    break pid.parse::<u32>().unwrap();
                }
                assert!(
                    Instant::now() < deadline,
                    "command never started its child process"
                );
                std::thread::sleep(Duration::from_millis(20));
            };
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, child) };
            assert!(!handle.is_null());
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            crate::commands::steering::interrupt_agent_impl(&state.steering, "s1".into()).unwrap();
            let receipt = execution.join().unwrap().unwrap();
            assert!(!receipt.success && receipt.output.contains("命令已由用户取消"));
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 1_000) },
                WAIT_OBJECT_0
            );
        });

        assert!(!dir.path().join("late.txt").exists());
        assert!(resolve_agent_confirmation_impl(&state, approval).is_err());
    }

    #[test]
    fn approving_confirmation_executes_tool_and_updates_step() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        state.db.lock().unwrap().execute(
            "UPDATE task_run_facts SET facts_json=json_set(facts_json,'$.verification_evidence',json(?1))
             WHERE message_id='msg-1'",
            [r#"[{"command":"cargo test","exit_code":0,"summary":"prior check","verified_at":10}]"#],
        ).unwrap();

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(result.success);
        assert_eq!(result.confirmation_status.as_deref(), Some("approved"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("approved.txt")).unwrap(),
            "hello"
        );

        let conn = state.db.lock().unwrap();
        let stored: (String, String, i32, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable, completed_step_count
                 FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "continue_suggested");
        assert_eq!(stored.1, "approved");
        assert_eq!(stored.2, 1);
        assert_eq!(stored.3, 1);
        let facts_json: String = conn
            .query_row(
                "SELECT facts_json FROM task_run_facts WHERE message_id='msg-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let facts: TaskFacts = serde_json::from_str(&facts_json).unwrap();
        assert_eq!(facts.modified_files, vec!["approved.txt"]);
        assert!(facts.verification_evidence.is_empty());
        drop(conn);

        let mut continuation = prepare_task_continuation(&state, "s1", "msg-1").unwrap();
        assert_eq!(continuation.goal, "Write a file");
        assert!(continuation.content.contains("write_file"));
        assert!(continuation
            .content
            .contains("不要重复已成功或已批准的副作用"));
        assert!(continuation
            .content
            .contains("\n\n原始目标：Write a file\n"));
        assert!(!continuation.content.contains("\\n"));
        // A new slice replaces its facts, but never turns the model-only
        // instructions into the next durable task goal.
        for index in 0..8 {
            let projected = crate::commands::foreground_response_projector::project_agent_response(
                &continuation.goal,
                crate::agent::AgentResponse::Text("continue".into()),
            )
            .unwrap();
            let facts = format!("latest confirmation {index}");
            state.db.lock().unwrap().execute(
                "UPDATE task_runs SET goal = ?1, continuation_context = ?2 WHERE message_id = 'msg-1'",
                params![projected.goal, facts],
            ).unwrap();
            let next = prepare_task_continuation(&state, "s1", "msg-1").unwrap();
            assert_eq!(next.goal, "Write a file");
            assert_eq!(next.content.matches("原始目标：").count(), 1);
            assert!(next.content.contains(&facts));
            assert!(!next.content.contains("write_file"));
            continuation = next;
        }

        // Stop while confirmation setup is blocked must survive preparation,
        // not be replaced by a late mark_running immediately before execution.
        let stopped_dir = tempfile::tempdir().unwrap();
        let stopped_state = Arc::new(setup_confirmation_state(stopped_dir.path()));
        let blocked_database = stopped_state.db.lock().unwrap();
        let running_states = stopped_state.steering.control_states();
        let resolving_state = stopped_state.clone();
        let resolving = std::thread::spawn(move || {
            resolve_confirmation_execution(
                &resolving_state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: None,
                },
                || {},
            )
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // Observe admission without competing for its execution slot: a probe
        // permit could reject the resolver before it reaches the DB barrier.
        while running_states.lock().unwrap().get("s1")
            != Some(&crate::agent::steering::AgentControlState::Running)
        {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        stopped_state.steering.cancellation("s1").cancel();
        drop(blocked_database);
        let stopped_error = resolving.join().unwrap().err().expect("must stop");
        assert_eq!(
            stopped_error,
            "Confirmation stopped before executing the operation"
        );
        assert!(!stopped_dir.path().join("approved.txt").exists());
        assert!(stopped_state.steering.cancellation("s1").is_cancelled());

        // Ordinary confirmations must own their next slice in the backend,
        // without a ChatArea caller or a currently selected workspace.
        for case in [
            "ready",
            "cancelled",
            "pending",
            "unknown",
            "stale",
            "rejected",
        ] {
            let case_dir = tempfile::tempdir().unwrap();
            let case_state = setup_confirmation_state(case_dir.path());
            {
                let conn = case_state.db.lock().unwrap();
                conn.execute_batch(
                    "ALTER TABLE sessions ADD COLUMN leaf_message_id TEXT;
                     ALTER TABLE messages ADD COLUMN parent_id TEXT;
                     ALTER TABLE messages ADD COLUMN is_provisional INTEGER NOT NULL DEFAULT 0;
                     ALTER TABLE messages ADD COLUMN metadata TEXT;
                     UPDATE sessions SET leaf_message_id='msg-1' WHERE id='s1';
                     CREATE TABLE automations (id TEXT PRIMARY KEY, executor_kind TEXT NOT NULL);
                     CREATE TABLE automation_runs (
                         id TEXT PRIMARY KEY, automation_id TEXT NOT NULL,
                         supervisor_input_id TEXT, foreground_run_id TEXT,
                         status TEXT NOT NULL, summary TEXT NOT NULL, finished_at INTEGER
                     );
                     INSERT INTO automations VALUES ('automation-1','agent');
                     INSERT INTO automation_runs VALUES (
                         'automation-run-1','automation-1','consumed-input-1','msg-1',
                         'awaiting_confirmation','Waiting for approval',11
                     );",
                )
                .unwrap();
            }
            let req = ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: if case == "rejected" {
                    "rejected"
                } else {
                    "approved"
                }
                .into(),
                preview_id: None,
            };
            let execution =
                resolve_confirmation_execution(&case_state, req.clone(), || {}).unwrap();
            match case {
                "cancelled" => case_state.steering.cancellation("s1").cancel(),
                "pending" | "unknown" => {
                    let conn = case_state.db.lock().unwrap();
                    conn.execute(
                        "INSERT INTO agent_steps (id,session_id,tool_name,tool_output,success,seq,created_at)
                         VALUES ('other-call','s1','write_file',?1,0,2,11)",
                        [if case == "pending" { "Confirmation required before executing tool." } else { CONFIRMED_ACTION_INTERRUPTED }],
                    ).unwrap();
                    refresh_persisted_task_run_from_steps(&conn, "s1", "msg-1", 11).unwrap();
                }
                "stale" => {
                    case_state
                        .db
                        .lock()
                        .unwrap()
                        .execute_batch(
                            "INSERT INTO messages (id,session_id,role,content,created_at,parent_id)
                         VALUES ('newer-turn','s1','assistant','New task',12,'msg-1');
                         UPDATE sessions SET leaf_message_id='newer-turn' WHERE id='s1';",
                        )
                        .unwrap();
                }
                "ready" | "rejected" => {}
                _ => unreachable!(),
            }
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let receipt = runtime
                .block_on(complete_confirmation_execution(
                    &case_state,
                    None,
                    req,
                    execution,
                    ForegroundInteractionPayload::default(),
                ))
                .unwrap();
            assert!(
                receipt.success == (case != "rejected"),
                "the completed operation must not become replayable: {case}"
            );
            if case == "rejected" {
                assert!(!case_dir.path().join("approved.txt").exists());
            } else {
                assert_eq!(
                    std::fs::read_to_string(case_dir.path().join("approved.txt")).unwrap(),
                    "hello"
                );
            }
            let conn = case_state.db.lock().unwrap();
            let continuations: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM task_runs WHERE session_id='s1' AND message_id!='msg-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                continuations,
                i64::from(case == "ready"),
                "backend continuation: {case}"
            );
            if case == "ready" {
                let next: (String, String, i32) = conn.query_row(
                    "SELECT r.goal,m.parent_id,m.is_provisional FROM task_runs r JOIN messages m ON m.id=r.message_id WHERE r.message_id!='msg-1'",
                    [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                ).unwrap();
                // Missing owner/model configuration deliberately fails before
                // any credentials/network: the failed slice must be visible.
                assert_eq!(next, ("Write a file".into(), "msg-1".into(), 0));
            }
            let automation: (String, String, Option<i64>) = conn.query_row(
                "SELECT foreground_run_id,status,finished_at FROM automation_runs WHERE id='automation-run-1'",
                [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).unwrap();
            if case == "ready" {
                let leaf: String = conn
                    .query_row(
                        "SELECT leaf_message_id FROM sessions WHERE id='s1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    automation.0, leaf,
                    "the production reservation must move the same automation receipt"
                );
                assert_eq!(
                    automation.1, "needs_attention",
                    "the production error recovery must settle that new receipt"
                );
                assert!(automation.2.is_some());
            } else {
                assert_eq!(
                    automation.0, "msg-1",
                    "a blocked continuation must not move the automation receipt: {case}"
                );
                assert_eq!(
                    automation.1,
                    if case == "pending" {
                        "awaiting_confirmation"
                    } else {
                        "needs_attention"
                    }
                );
                assert!(automation.2.is_some());
            }
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM automation_runs", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            drop(conn);
            if case != "cancelled" && case != "rejected" {
                let error = runtime
                    .block_on(continue_agent_task_impl(
                        &case_state,
                        None,
                        ContinueAgentTaskRequest {
                            session_id: "s1".into(),
                            message_id: "msg-1".into(),
                        },
                    ))
                    .unwrap_err();
                assert!(!error.is_empty());
                assert_eq!(case_state.db.lock().unwrap().query_row(
                    "SELECT COUNT(*) FROM task_runs WHERE session_id='s1' AND message_id!='msg-1'",
                    [], |row| row.get::<_, i64>(0),
                ).unwrap(), continuations, "a stale or blocked explicit continuation must not reserve a turn: {case}");
            }
            if case == "cancelled" {
                let cancellation = ToolCancellation::new();
                let admission = task_continuation_admission(
                    &case_state,
                    "s1",
                    "msg-1",
                    "cancelled-reply",
                    TaskContinuationKind::Confirmed,
                    Some(cancellation.clone()),
                )
                .unwrap();
                cancellation.cancel();
                let reserved = ForegroundRunStore::new(case_state.db.clone())
                    .begin_with_admission(
                        BeginForegroundTurn {
                            session_id: "s1".into(),
                            user_message_id: "not-a-user-turn".into(),
                            reply_id: "cancelled-reply".into(),
                            role: "user".into(),
                            content: "Write a file".into(),
                            text_attachments: Vec::new(),
                            user_turn: ForegroundUserTurn::Preserve,
                            now: 100,
                        },
                        admission,
                    )
                    .unwrap();
                assert!(matches!(reserved, ForegroundRunBeginResult::Skipped));
                assert!(case_state.steering.cancellation("s1").is_cancelled());
                assert_eq!(
                    case_state
                        .db
                        .lock()
                        .unwrap()
                        .query_row(
                            "SELECT COUNT(*) FROM messages WHERE id='cancelled-reply'",
                            [],
                            |row| row.get::<_, i64>(0),
                        )
                        .unwrap(),
                    0
                );
            }
            if case == "ready" {
                let source: String = case_state
                    .db
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT leaf_message_id FROM sessions WHERE id='s1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                let admission = task_continuation_admission(
                    &case_state,
                    "s1",
                    &source,
                    "late-reply",
                    TaskContinuationKind::Explicit,
                    None,
                )
                .unwrap();
                case_state
                    .db
                    .lock()
                    .unwrap()
                    .execute_batch(
                        "INSERT INTO messages (id,session_id,role,content,created_at)
                     VALUES ('redirect','s1','user','Different task',100);
                     UPDATE sessions SET leaf_message_id='redirect' WHERE id='s1';",
                    )
                    .unwrap();
                let reserved = ForegroundRunStore::new(case_state.db.clone()).begin_with_admission(
                    BeginForegroundTurn {
                        session_id: "s1".into(),
                        user_message_id: "not-a-user-turn".into(),
                        reply_id: "late-reply".into(),
                        role: "user".into(),
                        content: "Write a file".into(),
                        text_attachments: Vec::new(),
                        user_turn: ForegroundUserTurn::Preserve,
                        now: 101,
                    },
                    admission,
                );
                assert!(
                    reserved.is_err(),
                    "the source must be checked again inside reservation"
                );
                assert_eq!(
                    case_state
                        .db
                        .lock()
                        .unwrap()
                        .query_row(
                            "SELECT COUNT(*) FROM messages WHERE id='late-reply'",
                            [],
                            |row| row.get::<_, i64>(0),
                        )
                        .unwrap(),
                    0
                );
            }
            assert!(
                resolve_agent_confirmation_impl(
                    &case_state,
                    ResolveAgentConfirmationRequest {
                        session_id: "s1".into(),
                        message_id: "msg-1".into(),
                        call_id: "call-1".into(),
                        decision: "approved".into(),
                        preview_id: None,
                    }
                )
                .is_err(),
                "a completed approval must not execute twice: {case}"
            );
        }

        // A batch's original pending calls may outlive an image continuation.
        // Only persisted continuation edges, not arbitrary assistant ancestry
        // or a matching goal, authorize their next slice.
        for (case, kind, allowed) in [
            ("same", TaskContinuationKind::Confirmed, true),
            ("linked", TaskContinuationKind::Confirmed, true),
            ("linked", TaskContinuationKind::Image, true),
            ("linked", TaskContinuationKind::Explicit, false),
            ("unmarked", TaskContinuationKind::Confirmed, false),
            ("unmarked", TaskContinuationKind::Image, false),
            ("mismatch", TaskContinuationKind::Confirmed, false),
            ("user", TaskContinuationKind::Confirmed, false),
            ("cycle", TaskContinuationKind::Confirmed, false),
            ("foreign", TaskContinuationKind::Confirmed, false),
            ("broken-middle", TaskContinuationKind::Confirmed, false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let state = setup_confirmation_state(dir.path());
            resolve_agent_confirmation_impl(
                &state,
                ResolveAgentConfirmationRequest {
                    session_id: "s1".into(),
                    message_id: "msg-1".into(),
                    call_id: "call-1".into(),
                    decision: "approved".into(),
                    preview_id: None,
                },
            )
            .unwrap();
            {
                let conn = state.db.lock().unwrap();
                conn.execute_batch(
                    "ALTER TABLE sessions ADD COLUMN leaf_message_id TEXT;
                     ALTER TABLE messages ADD COLUMN parent_id TEXT;
                     ALTER TABLE messages ADD COLUMN is_provisional INTEGER NOT NULL DEFAULT 0;
                     ALTER TABLE messages ADD COLUMN metadata TEXT;
                     UPDATE sessions SET leaf_message_id='msg-1' WHERE id='s1';",
                )
                .unwrap();
                if case != "same" {
                    let parent = if case == "cycle" {
                        "child"
                    } else if case == "broken-middle" {
                        "middle"
                    } else {
                        "msg-1"
                    };
                    let marker = if case == "mismatch" {
                        "other-task"
                    } else {
                        parent
                    };
                    let metadata = (case != "unmarked").then(|| {
                        serde_json::json!({
                            "angelbotContinuation": { "parentMessageId": marker }
                        })
                        .to_string()
                    });
                    if case == "broken-middle" {
                        conn.execute_batch("INSERT INTO messages (id,session_id,role,content,created_at,parent_id) VALUES ('middle','s1','assistant','same goal',12,'msg-1');").unwrap();
                    }
                    conn.execute(
                        "INSERT INTO messages (id,session_id,role,content,created_at,parent_id,metadata) VALUES ('child',?1,?2,'same goal',13,?3,?4)",
                        params![if case == "foreign" { "s2" } else { "s1" }, if case == "user" { "user" } else { "assistant" }, parent, metadata],
                    ).unwrap();
                    conn.execute_batch(
                        "UPDATE sessions SET leaf_message_id='child' WHERE id='s1';",
                    )
                    .unwrap();
                }
            }
            let admission =
                task_continuation_admission(&state, "s1", "msg-1", "next", kind, None).unwrap();
            let result = ForegroundRunStore::new(state.db.clone()).begin_with_admission(
                BeginForegroundTurn {
                    session_id: "s1".into(),
                    user_message_id: "not-a-user-turn".into(),
                    reply_id: "next".into(),
                    role: "user".into(),
                    content: "Write a file".into(),
                    text_attachments: Vec::new(),
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 20,
                },
                admission,
            );
            assert_eq!(
                matches!(result, Ok(ForegroundRunBeginResult::Started(_))),
                allowed,
                "continuation provenance: {case}"
            );
            assert_eq!(
                state
                    .db
                    .lock()
                    .unwrap()
                    .query_row("SELECT COUNT(*) FROM messages WHERE id='next'", [], |row| {
                        row.get::<_, i64>(0)
                    })
                    .unwrap(),
                i64::from(allowed)
            );
        }

        // The same approval seam must admit argument-sensitive image reads,
        // even though ordinary controls observation needs no confirmation.
        let image_dir = tempfile::tempdir().unwrap();
        let (mut image_state, _) = setup_draft_confirmation_state(image_dir.path());
        let image_adapter =
            Arc::new(crate::agent::handlers::desktop_handler_tests::ImageObservationAdapter::new());
        image_state.desktop_adapter = image_adapter.clone();
        let image_state = Arc::new(image_state);
        {
            let conn = image_state.db.lock().unwrap();
            conn.execute_batch("CREATE TABLE agent_permission_grants (scope TEXT PRIMARY KEY, permission TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL);").unwrap();
            conn.execute(
                "UPDATE desktop_trusted_apps SET id = 'observer', capabilities = '[\"observe\",\"observeImage\"]'",
                [],
            ).unwrap();
            conn.execute(
                "UPDATE agent_steps SET tool_name = 'observe_trusted_app_window',
                 tool_input = '{\"app_id\":\"observer\",\"mode\":\"image\"}',
                 tool_output = 'Confirmation required before executing tool ''observe_trusted_app_window''.'
                 WHERE id = 'call-1'",
                [],
            ).unwrap();
        }
        let release_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        image_state
            .foreground_automation_pump
            .defer_until_session_release("s1");
        let occupied = image_state.steering.try_start_run("s1").unwrap();
        let released = image_state.clone();
        let calls = release_calls.clone();
        let busy = resolve_confirmation_execution(
            &image_state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: None,
            },
            move || {
                released
                    .foreground_automation_pump
                    .take_deferred_session_release("s1");
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            },
        )
        .err()
        .unwrap();
        assert!(busy.contains("already running"));
        assert_eq!(release_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(
            image_state
                .foreground_automation_pump
                .take_deferred_session_release("s1"),
            "failed admission must not consume the occupied run's deferred wake"
        );
        drop(occupied);

        image_state
            .foreground_automation_pump
            .defer_until_session_release("s1");
        let released = image_state.clone();
        let calls = release_calls.clone();
        let missing_preview = resolve_confirmation_execution(
            &image_state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: None,
            },
            move || {
                assert!(
                    released.steering.try_start_run("s1").is_ok(),
                    "release wake must happen after the slot is free"
                );
                if released
                    .foreground_automation_pump
                    .take_deferred_session_release("s1")
                {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            },
        )
        .err()
        .expect("image approval without a trusted-app preview must be rejected before capture");
        assert!(missing_preview.contains("Inspect"));
        assert_eq!(release_calls.load(std::sync::atomic::Ordering::SeqCst), 1, "an acquired permit must release and wake deferred automation even when preview validation fails");
        assert!(!image_state
            .foreground_automation_pump
            .take_deferred_session_release("s1"));
        assert_eq!(
            image_adapter
                .capture_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        let image_preview =
            preflight_pending_desktop_action_impl(&image_state, "s1", "msg-1", "call-1").unwrap();
        assert_eq!(image_preview.operation, "image");
        assert_eq!(image_preview.app_display_name, "Draft App");
        assert_eq!(image_preview.executable_name, "draft-target.exe");
        assert!(image_preview.window_title.is_none());
        assert!(image_preview.control_name.is_none());
        assert!(image_preview.text.is_none());
        let displayed = serde_json::to_value(&image_preview).unwrap();
        assert!(displayed["windowTitle"].is_null());
        assert!(displayed["controlName"].is_null());
        assert!(displayed["text"].is_null());
        for forbidden in ["executablePath", "runtimeId", "windowHandle", "iVBOR"] {
            assert!(!displayed.to_string().contains(forbidden));
        }
        assert_eq!(
            image_adapter
                .capture_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "the application scope preview must not capture pixels"
        );
        image_state
            .foreground_automation_pump
            .defer_until_session_release("s1");
        let released = image_state.clone();
        let calls = release_calls.clone();
        let image_execution = resolve_confirmation_execution(
            &image_state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".into(),
                message_id: "msg-1".into(),
                call_id: "call-1".into(),
                decision: "approved".into(),
                preview_id: Some(image_preview.preview_id),
            },
            move || {
                assert!(released.steering.try_start_run("s1").is_ok());
                if released
                    .foreground_automation_pump
                    .take_deferred_session_release("s1")
                {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            },
        )
        .unwrap();
        let image_result = &image_execution.receipt;
        let captures = image_adapter
            .capture_calls
            .load(std::sync::atomic::Ordering::SeqCst);
        assert!(
            image_result.success,
            "image approval failed (captures={captures}): {}",
            image_result.output
        );
        assert_eq!(
            image_result.confirmation_status.as_deref(),
            Some("approved")
        );
        assert_eq!(captures, 1);
        assert_eq!(
            release_calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "successful image execution must retain its release wake through delivery"
        );
        assert_eq!(
            image_execution
                .output
                .as_ref()
                .map(|output| output.result.images.len()),
            Some(1),
            "the approval must preserve its captured image for the same bounded continuation"
        );
        assert!(
            image_state.steering.try_start_run("s1").is_err(),
            "approval must retain the session slot for image delivery"
        );
        let mut output = image_execution.output.unwrap();
        let history = vec![
            LlmMessage {
                role: "assistant".into(),
                content: String::new(),
                protocol_state: None,
                tool_calls: Some(vec![LlmToolCall {
                    id: "call-1".into(),
                    name: "observe_trusted_app_window".into(),
                    arguments: serde_json::json!({"app_id":"observer","mode":"image"}),
                }]),
                tool_call_id: None,
                tool_images: Vec::new(),
            },
            LlmMessage {
                role: "tool".into(),
                content: image_execution.receipt.output.clone(),
                protocol_state: None,
                tool_calls: None,
                tool_call_id: Some("call-1".into()),
                tool_images: Vec::new(),
            },
        ];
        let revisions = Default::default();
        let original_context = output.context.clone();
        output.context = original_context.clone().with_timeout(Duration::ZERO);
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut history.clone())
            .unwrap_err()
            .contains("截止时间"));
        output.context = ToolExecutionContext::new("call-1", crate::agent::ToolCancellation::new());
        output.context.cancellation.cancel();
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut history.clone())
            .unwrap_err()
            .contains("取消"));
        output.context = original_context;
        image_state
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO agent_permission_grants VALUES ('global','full_access',NULL,1)",
                [],
            )
            .unwrap();
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut history.clone())
            .unwrap_err()
            .contains("权限已改变"));
        image_state
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM agent_permission_grants", [])
            .unwrap();
        assert!(output
            .attach_to_history(&image_state, "s1", false, &revisions, &mut history.clone())
            .unwrap_err()
            .contains("未接入"));
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut [])
            .is_err());
        let mut changed = history.clone();
        changed[0].tool_calls.as_mut().unwrap()[0].arguments["mode"] =
            serde_json::json!("controls");
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut changed)
            .is_err());
        let mut duplicate = history.clone();
        duplicate.push(duplicate[1].clone());
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut duplicate)
            .is_err());
        image_state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE desktop_trusted_apps SET capabilities='[\"observe\"]'",
                [],
            )
            .unwrap();
        assert!(output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut history.clone())
            .unwrap_err()
            .contains("权限已改变"));
        image_state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE desktop_trusted_apps SET capabilities='[\"observe\",\"observeImage\"]'",
                [],
            )
            .unwrap();
        let mut delivered = history.clone();
        output
            .attach_to_history(&image_state, "s1", true, &revisions, &mut delivered)
            .unwrap();
        assert_eq!(delivered[1].tool_images.len(), 1);
        assert!(output.result.images.is_empty());
        let wire = serde_json::to_string(&delivered).unwrap();
        assert!(!wire.contains("tool_images") && !wire.contains("data:image/"));
        assert!(
            output
                .attach_to_history(&image_state, "s1", true, &revisions, &mut history.clone())
                .is_err(),
            "a consumed image cannot be sent twice"
        );
        drop(image_execution.permit);
        assert_eq!(release_calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(!image_state
            .foreground_automation_pump
            .take_deferred_session_release("s1"));
        let approve = || ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id: None,
        };
        assert!(
            resolve_confirmation_execution(&image_state, approve(), || {})
                .err()
                .unwrap()
                .contains("no longer pending")
        );
        assert_eq!(
            image_adapter
                .capture_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        for (mode, decision, image_scope, change) in [
            (None, "approved", true, "none"),
            (Some("controls"), "approved", true, "none"),
            (Some("image"), "rejected", true, "none"),
            (Some("image"), "approved", false, "none"),
            (Some("image"), "approved", true, "none"),
            (Some("image"), "approved", true, "forged"),
            (Some("image"), "approved", true, "expired"),
            (Some("image"), "approved", true, "changed_args"),
            (Some("image"), "approved", true, "renamed"),
            (Some("image"), "approved", true, "revision"),
            (Some("image"), "approved", true, "revoked"),
            (Some("image"), "approved", true, "disabled"),
            (Some("image"), "approved", true, "revoke_restore"),
            (Some("image"), "approved", true, "delete_readd"),
            (Some("image"), "approved", true, "unknown_argument"),
            (Some("image"), "approved", true, "region_argument"),
            (Some("image"), "approved", true, "unavailable"),
            (Some("image"), "approved", true, "missing_observe"),
        ] {
            let case_dir = tempfile::tempdir().unwrap();
            let (mut case_state, _) = setup_draft_confirmation_state(case_dir.path());
            let adapter = Arc::new(
                crate::agent::handlers::desktop_handler_tests::ImageObservationAdapter::new(),
            );
            case_state.desktop_adapter = adapter.clone();
            let mut args = serde_json::json!({"app_id":"observer"});
            if let Some(mode) = mode {
                args["mode"] = serde_json::json!(mode);
            }
            if change == "unknown_argument" {
                args["confirmed"] = serde_json::json!(true);
            }
            if change == "region_argument" {
                args["region_ref"] = serde_json::json!("untrusted-region");
            }
            {
                let conn = case_state.db.lock().unwrap();
                conn.execute_batch("CREATE TABLE agent_permission_grants (scope TEXT PRIMARY KEY, permission TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL);").unwrap();
                conn.execute(
                    "UPDATE desktop_trusted_apps SET id='observer', capabilities=?1",
                    [if image_scope {
                        "[\"observe\",\"observeImage\"]"
                    } else {
                        "[\"observe\"]"
                    }],
                )
                .unwrap();
                conn.execute("UPDATE agent_steps SET tool_name='observe_trusted_app_window', tool_input=?1, tool_output='Confirmation required before executing tool.' WHERE id='call-1'", [args.to_string()]).unwrap();
                if change == "unavailable" {
                    conn.execute(
                        "UPDATE desktop_trusted_apps SET executable_path='missing-target.exe'",
                        [],
                    )
                    .unwrap();
                }
                if change == "missing_observe" {
                    conn.execute(
                        "UPDATE desktop_trusted_apps SET capabilities='[\"observeImage\"]'",
                        [],
                    )
                    .unwrap();
                }
            }
            let mut req = approve();
            req.decision = decision.into();
            let preview =
                preflight_pending_desktop_action_impl(&case_state, "s1", "msg-1", "call-1");
            assert_eq!(
                adapter
                    .capture_calls
                    .load(std::sync::atomic::Ordering::SeqCst),
                0,
                "preflight must not capture for {change}"
            );
            if mode != Some("image") {
                assert!(preview.is_err());
            } else if !image_scope
                || matches!(
                    change,
                    "unknown_argument" | "region_argument" | "unavailable" | "missing_observe"
                )
            {
                assert!(
                    preview.is_err(),
                    "invalid image scope must not issue a preview: {change}"
                );
                if let Ok(result) = resolve_confirmation_execution(&case_state, req, || {}) {
                    assert!(!result.receipt.success);
                    assert!(result.output.is_none());
                }
                assert_eq!(
                    adapter
                        .capture_calls
                        .load(std::sync::atomic::Ordering::SeqCst),
                    0
                );
                continue;
            } else {
                let preview = preview.unwrap();
                req.preview_id = Some(preview.preview_id.clone());
                match change {
                    "forged" => req.preview_id = Some("forged-preview".into()),
                    "expired" => {
                        case_state
                            .desktop_action_previews
                            .leases
                            .lock()
                            .unwrap()
                            .get_mut(&preview.preview_id)
                            .unwrap()
                            .expires_at = Instant::now()
                    }
                    "changed_args" => {
                        let executable = case_dir.path().join("another-target.exe");
                        std::fs::write(&executable, b"test executable placeholder").unwrap();
                        let executable = std::fs::canonicalize(executable).unwrap();
                        let conn = case_state.db.lock().unwrap();
                        conn.execute(
                            "INSERT INTO desktop_trusted_apps
                             SELECT 'another-app', display_name, ?1, capabilities,
                                    draft_selector, enabled, created_at, updated_at
                             FROM desktop_trusted_apps WHERE id='observer'",
                            [executable.to_str().unwrap()],
                        )
                        .unwrap();
                        conn.execute("UPDATE agent_steps SET tool_input='{\"app_id\":\"another-app\",\"mode\":\"image\"}' WHERE id='call-1'", []).unwrap();
                    }
                    "renamed" => {
                        case_state
                            .db
                            .lock()
                            .unwrap()
                            .execute(
                                "UPDATE desktop_trusted_apps SET display_name='Replacement'",
                                [],
                            )
                            .unwrap();
                    }
                    "revision" => {
                        case_state
                            .db
                            .lock()
                            .unwrap()
                            .execute(
                                "UPDATE desktop_trusted_apps SET updated_at=updated_at+1",
                                [],
                            )
                            .unwrap();
                    }
                    "revoked" => {
                        case_state
                            .db
                            .lock()
                            .unwrap()
                            .execute(
                                "UPDATE desktop_trusted_apps SET capabilities='[\"observe\"]'",
                                [],
                            )
                            .unwrap();
                    }
                    "disabled" => {
                        case_state
                            .db
                            .lock()
                            .unwrap()
                            .execute("UPDATE desktop_trusted_apps SET enabled=0", [])
                            .unwrap();
                    }
                    "revoke_restore" | "delete_readd" => {
                        let original = crate::commands::desktop::get_trusted_desktop_app_from_db(
                            &case_state.db,
                            "observer",
                        )
                        .unwrap()
                        .unwrap();
                        if change == "revoke_restore" {
                            let mut revoked = original.clone();
                            revoked.enabled = false;
                            crate::commands::desktop::save_desktop_trusted_app_impl(
                                &case_state,
                                revoked,
                            )
                            .unwrap();
                        } else {
                            crate::commands::desktop::delete_desktop_trusted_app_impl(
                                &case_state,
                                "observer",
                            )
                            .unwrap();
                        }
                        crate::commands::desktop::save_desktop_trusted_app_impl(
                            &case_state,
                            original,
                        )
                        .unwrap();
                    }
                    "none" => {}
                    _ => unreachable!(),
                }
            }
            let resolved = resolve_confirmation_execution(&case_state, req, || {});
            if change != "none" {
                if change == "disabled" {
                    let result = resolved.unwrap();
                    assert!(!result.receipt.success);
                    assert!(result.receipt.output.contains("not run"));
                    assert!(!result.receipt.output.contains("RESULT_UNKNOWN"));
                    assert!(result.output.is_none());
                    assert_eq!(
                        adapter
                            .capture_calls
                            .load(std::sync::atomic::Ordering::SeqCst),
                        0
                    );
                    continue;
                }
                assert!(
                    resolved.is_err(),
                    "changed preview must be rejected: {change}"
                );
                assert_eq!(
                    adapter
                        .capture_calls
                        .load(std::sync::atomic::Ordering::SeqCst),
                    0
                );
                let conn = case_state.db.lock().unwrap();
                assert!(load_pending_confirmation(&conn, "s1", "msg-1", "call-1").is_ok());
                continue;
            }
            let result = resolved.unwrap();
            if result.receipt.success {
                result
                    .output
                    .as_ref()
                    .unwrap()
                    .context
                    .cancellation
                    .cancel();
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let resolved = runtime
                    .block_on(complete_confirmation_execution(
                        &case_state,
                        None,
                        approve(),
                        result,
                        ForegroundInteractionPayload::default(),
                    ))
                    .unwrap();
                assert!(!resolved.success);
                assert!(
                    resolved.output.contains("操作结果已记录")
                        && resolved.output.contains("不要重复")
                );
                assert_eq!(
                    adapter
                        .capture_calls
                        .load(std::sync::atomic::Ordering::SeqCst),
                    1
                );
                let conn = case_state.db.lock().unwrap();
                let durable: (i32, String) = conn
                    .query_row(
                        "SELECT success,tool_output FROM agent_steps WHERE id='call-1'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(
                    durable.0, 1,
                    "cancelling image delivery must not erase the completed operation"
                );
                assert!(durable.1.contains("操作结果已记录"));
                let status: String = conn
                    .query_row(
                        "SELECT status FROM task_runs WHERE message_id='msg-1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(status, "needs_attention");
                assert!(case_state.steering.try_start_run("s1").is_ok());
                continue;
            }
            assert!(!result.receipt.success, "{mode:?}/{decision}/{image_scope}");
            assert!(result.output.is_none());
            assert_eq!(
                adapter
                    .capture_calls
                    .load(std::sync::atomic::Ordering::SeqCst),
                0
            );
        }
    }

    #[test]
    fn approving_create_directory_confirmation_executes_the_pending_step() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE agent_steps
                 SET tool_name = 'create_directory',
                     tool_input = '{\"path\":\"created-by-confirmation\"}',
                     tool_output = 'Confirmation required before executing side-effect tool ''create_directory''.'
                 WHERE id = 'call-1'",
                [],
            )
            .unwrap();
        }

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(result.success);
        assert_eq!(result.tool_name, "create_directory");
        assert_eq!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(dir.path().join("created-by-confirmation").is_dir());
    }

    #[test]
    fn approving_empty_write_file_arguments_does_not_report_approval() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_steps SET tool_input = '{}' WHERE id = 'call-1'",
                [],
            )
            .unwrap();

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_ne!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(result.output.contains("saved tool arguments are invalid"));
        assert!(!dir.path().join("approved.txt").exists());
    }

    #[test]
    fn approving_create_directory_confirmation_updates_task_run() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE agent_steps
                 SET tool_name = 'create_directory',
                     tool_input = '{\"path\":\"approved-directory\"}',
                     tool_output = 'Confirmation required before executing side-effect tool ''create_directory''.'
                 WHERE id = 'call-1'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE task_runs
                 SET goal = 'Create a directory',
                     plan = '[\"create_directory\"]'
                 WHERE message_id = 'msg-1'",
                [],
            )
            .unwrap();
        }

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(result.success);
        assert_eq!(result.tool_name, "create_directory");
        assert_eq!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(result.output.contains("Confirmation approved"));
        assert!(dir.path().join("approved-directory").is_dir());

        let conn = state.db.lock().unwrap();
        let stored: (String, String, i32, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable, completed_step_count
                 FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "continue_suggested");
        assert_eq!(stored.1, "approved");
        assert_eq!(stored.2, 1);
        assert_eq!(stored.3, 1);
    }

    #[test]
    fn approving_live_mcp_confirmation_executes_real_mcp_tool_and_updates_task_run() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        let schema_version = cached_mcp_echo_schema_version(&state);
        configure_pending_mcp_echo_confirmation(&state, &tool_name, Some(&schema_version));

        assert!(!server.calls_path.exists());

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(result.success);
        assert_eq!(result.tool_name, tool_name);
        assert_eq!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(result.output.contains("echo:hello"));

        let calls = fs::read_to_string(&server.calls_path).unwrap();
        let call: serde_json::Value = serde_json::from_str(calls.trim()).unwrap();
        assert_eq!(call["name"], "echo");
        assert_eq!(call["arguments"], serde_json::json!({ "message": "hello" }));

        let conn = state.db.lock().unwrap();
        let stored: (String, String, i32, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable, completed_step_count
                 FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "continue_suggested");
        assert_eq!(stored.1, "approved");
        assert_eq!(stored.2, 1);
        assert_eq!(stored.3, 1);

        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn file_confirmation_lost_receipt_cannot_replay_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let db_path = dir.path().join("confirmation.db");
        {
            let mut conn = state.db.lock().unwrap();
            conn.execute("VACUUM INTO ?1", params![db_path.to_string_lossy()])
                .unwrap();
            *conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TEMP TRIGGER lose_file_receipt BEFORE UPDATE ON agent_steps
                 WHEN NEW.tool_output LIKE 'Confirmation approved:%'
                 BEGIN SELECT RAISE(ABORT, 'synthetic receipt persistence failure'); END;",
            )
            .unwrap();
        }
        let approve = || ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id: None,
        };
        let error = resolve_agent_confirmation_impl(&state, approve()).unwrap_err();
        assert!(error.contains("synthetic receipt persistence failure"));
        let written_file = dir.path().join("approved.txt");
        assert_eq!(fs::read_to_string(&written_file).unwrap(), "hello");

        *state.db.lock().unwrap() = Connection::open(&db_path).unwrap();
        fs::write(&written_file, "user inspected and updated the file").unwrap();
        let replay = resolve_agent_confirmation_impl(&state, approve());
        assert_eq!(
            fs::read_to_string(&written_file).unwrap(),
            "user inspected and updated the file"
        );
        assert!(replay.unwrap_err().contains("unknown result"));
    }

    #[test]
    fn mcp_confirmation_lost_receipt_cannot_replay_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        let revision = cached_mcp_echo_schema_version(&state);
        configure_pending_mcp_echo_confirmation(&state, &tool_name, Some(&revision));
        let db_path = dir.path().join("confirmation.db");
        {
            let mut conn = state.db.lock().unwrap();
            conn.execute("VACUUM INTO ?1", params![db_path.to_string_lossy()])
                .unwrap();
            *conn = Connection::open(&db_path).unwrap();
            // Fail only the receipt commit, after the real stdio server has
            // recorded its effect. The pre-dispatch durable arm must survive.
            conn.execute_batch(
                "CREATE TEMP TRIGGER lose_mcp_receipt BEFORE UPDATE ON agent_steps
                 WHEN NEW.tool_output LIKE 'Confirmation approved:%'
                 BEGIN SELECT RAISE(ABORT, 'synthetic receipt persistence failure'); END;",
            )
            .unwrap();
        }
        let approve = || ResolveAgentConfirmationRequest {
            session_id: "s1".into(),
            message_id: "msg-1".into(),
            call_id: "call-1".into(),
            decision: "approved".into(),
            preview_id: None,
        };
        let error = resolve_agent_confirmation_impl(&state, approve()).unwrap_err();
        assert!(error.contains("synthetic receipt persistence failure"));
        assert_eq!(
            fs::read_to_string(&server.calls_path)
                .unwrap()
                .lines()
                .count(),
            1
        );
        {
            let mut conn = state.db.lock().unwrap();
            *conn = Connection::open(&db_path).unwrap();
            assert!(
                load_pending_confirmation(&conn, "s1", "msg-1", "call-1").is_err(),
                "an external effect without a durable receipt must not become approvable after reopen"
            );
            let output: String = conn
                .query_row(
                    "SELECT tool_output FROM agent_steps WHERE id='call-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(output.contains("RESULT_UNKNOWN"));
            let tool_output: String = conn
                .query_row(
                    "SELECT content FROM messages WHERE id='tool-msg-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(tool_output, output);
        }
        assert!(prepare_task_continuation(&state, "s1", "msg-1")
            .unwrap_err()
            .contains("unknown result"));
        assert!(resolve_agent_confirmation_impl(&state, approve()).is_err());
        assert_eq!(
            fs::read_to_string(&server.calls_path)
                .unwrap()
                .lines()
                .count(),
            1
        );
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn mcp_pre_call_authorization_refusal_never_calls_the_server() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        let expected = state
            .mcp_manager
            .get_cached_tools("mcp-test")
            .into_iter()
            .find(|tool| tool.name == "echo")
            .expect("echo tool should have been discovered")
            .snapshot_for("mcp-test");
        let authorization_checked = Arc::new(AtomicBool::new(false));

        let error = state
            .mcp_manager
            .call_tool_if_current_snapshot(
                "mcp-test",
                "echo",
                &expected,
                &serde_json::json!({ "message": "hello" }),
                {
                    let authorization_checked = authorization_checked.clone();
                    move || {
                        authorization_checked.store(true, Ordering::SeqCst);
                        Err("execution permission was revoked".to_string())
                    }
                },
            )
            .unwrap_err();

        assert!(authorization_checked.load(Ordering::SeqCst));
        assert!(error
            .to_string()
            .contains("execution permission was revoked"));
        assert!(!server.calls_path.exists());
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn legacy_mcp_confirmation_without_schema_snapshot_never_calls_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        configure_pending_mcp_echo_confirmation(&state, &tool_name, None);

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_ne!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(result.output.contains("历史确认没有可校验的定义版本"));
        assert!(!server.calls_path.exists());
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn changed_mcp_schema_after_confirmation_never_calls_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        let schema_version = cached_mcp_echo_schema_version(&state);
        configure_pending_mcp_echo_confirmation(&state, &tool_name, Some(&schema_version));
        fs::write(&server.schema_path, "number").unwrap();

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_ne!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(
            result.output.contains("定义已在确认后发生变化"),
            "{}",
            result.output
        );
        assert!(!server.calls_path.exists());
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn removed_mcp_tool_after_confirmation_never_calls_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        let schema_version = cached_mcp_echo_schema_version(&state);
        configure_pending_mcp_echo_confirmation(&state, &tool_name, Some(&schema_version));
        fs::write(&server.schema_path, "removed").unwrap();

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_ne!(result.confirmation_status.as_deref(), Some("approved"));
        assert!(result.output.contains("未执行"));
        assert!(!server.calls_path.exists());
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn rejecting_live_mcp_confirmation_does_not_call_real_mcp_tool() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, true);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        configure_pending_mcp_echo_confirmation(&state, &tool_name, None);

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "rejected".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert_eq!(result.tool_name, tool_name);
        assert_eq!(result.confirmation_status.as_deref(), Some("rejected"));
        assert!(!server.calls_path.exists());

        let conn = state.db.lock().unwrap();
        let stored: (String, String, i32, i32) = conn
            .query_row(
                "SELECT status, confirmation_state, resumable, completed_step_count
                 FROM task_runs WHERE message_id = 'msg-1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(stored.0, "needs_attention");
        assert_eq!(stored.1, "rejected");
        assert_eq!(stored.2, 1);
        assert_eq!(stored.3, 0);

        drop(conn);
        state.mcp_manager.stop("mcp-test").unwrap();
    }

    #[test]
    fn approving_mcp_confirmation_outside_the_enabled_workspace_never_calls_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let state = setup_confirmation_state(dir.path());
        let server = start_live_mcp_echo_server(&state, &dir);
        configure_test_mcp_workspace(&state, false);
        let tool_name = crate::agent::handlers::mcp_registry_tool_name("mcp-test", "echo");
        configure_pending_mcp_echo_confirmation(&state, &tool_name, None);

        let result = resolve_agent_confirmation_impl(
            &state,
            ResolveAgentConfirmationRequest {
                session_id: "s1".to_string(),
                message_id: "msg-1".to_string(),
                call_id: "call-1".to_string(),
                decision: "approved".to_string(),
                preview_id: None,
            },
        )
        .unwrap();

        assert!(!result.success);
        assert!(!server.calls_path.exists());
        state.mcp_manager.stop("mcp-test").unwrap();
    }
}
