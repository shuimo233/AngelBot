//! Usage tracking commands
//!
//! Issue #43: Provider cost tracking
//!
//! Provides commands for querying usage statistics and cost summaries.

use crate::llm::{CostSummary, UsageStats, UsageTracker};
use crate::AppState;
use tauri::State;

/// Get usage stats for a specific session
#[tauri::command]
pub fn get_session_usage(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<UsageStats>, String> {
    get_session_usage_impl(&state, &session_id)
}

pub(crate) fn get_session_usage_impl(
    state: &AppState,
    session_id: &str,
) -> Result<Vec<UsageStats>, String> {
    if session_id.trim().is_empty() {
        return Err("Session ID cannot be empty".to_string());
    }
    let tracker = UsageTracker::new(state.db.clone());
    tracker
        .get_session_usage(session_id)
        .map_err(|e| e.to_string())
}

/// Get total cost summary
#[tauri::command]
pub fn get_cost_summary(state: State<'_, AppState>) -> Result<CostSummary, String> {
    let tracker = UsageTracker::new(state.db.clone());
    tracker.get_cost_summary(None).map_err(|e| e.to_string())
}

/// Get usage history within a time range
#[tauri::command]
pub fn get_usage_history(
    state: State<'_, AppState>,
    from_timestamp: i64,
    to_timestamp: i64,
) -> Result<Vec<UsageStats>, String> {
    let tracker = UsageTracker::new(state.db.clone());
    tracker
        .get_usage_history(from_timestamp, to_timestamp)
        .map_err(|e| e.to_string())
}

/// Record a usage entry manually (for testing or external tracking)
#[tauri::command]
pub fn record_usage(
    state: State<'_, AppState>,
    session_id: Option<String>,
    provider: String,
    model: String,
    prompt_tokens: u32,
    completion_tokens: u32,
    latency_ms: Option<u32>,
) -> Result<UsageStats, String> {
    let tracker = UsageTracker::new(state.db.clone());
    tracker
        .record_usage(
            session_id.as_deref(),
            &provider,
            &model,
            prompt_tokens,
            completion_tokens,
            latency_ms,
        )
        .map_err(|e| e.to_string())
}

/// Get usage summary for the last N days
#[tauri::command]
pub fn get_usage_last_n_days(state: State<'_, AppState>, days: i64) -> Result<CostSummary, String> {
    let now = chrono::Utc::now().timestamp();
    let from = now.saturating_sub(days.saturating_mul(86_400));
    UsageTracker::new(state.db.clone())
        .get_cost_summary(Some([from, now]))
        .map_err(|e| e.to_string())
}
