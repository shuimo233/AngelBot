//! Foreground-only tool surface assembly and execution permission resolution.
//!
//! The user-facing Angel runner owns this surface. Delegated workers receive
//! their own capability-limited registry and must never call this module.

mod time_window;

use crate::agent::ToolRegistry;
use crate::AppState;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::PathBuf;
use tauri::AppHandle;

pub(crate) const AGENT_EXECUTION_PERMISSION_KEY: &str = "agent_execution_permission";

/// Single assembly point for the foreground agent's tool registry.
pub(crate) struct ForegroundToolSurface<'a> {
    state: &'a AppState,
    app: Option<&'a AppHandle>,
    memory_reading_enabled: bool,
    current_run_id: Option<String>,
}

/// Conservative pre-build estimate used by context-budget admission.
pub(crate) const ESTIMATED_TOOL_COUNT: usize = 26;

/// One Main-Agent registry and the opaque MCP definition revisions that were
/// visible when it was built. The catalog exists only long enough to bind a
/// pending confirmation to that exact capability definition.
pub(crate) struct ForegroundToolSet {
    pub(crate) registry: ToolRegistry,
    pub(crate) mcp_tool_revisions: crate::agent::handlers::McpToolRevisionCatalog,
    /// The same host-resolved root that admitted the file handlers. A caller
    /// must not pair those handlers with a runner's default Documents root.
    pub(crate) file_root: Option<PathBuf>,
    pub(crate) file_access_notice: Option<&'static str>,
    pub(crate) context_projector:
        Option<std::sync::Arc<dyn crate::agent::tool_context::ToolContextProjector>>,
}

impl<'a> ForegroundToolSurface<'a> {
    pub(crate) fn new(state: &'a AppState, app: Option<&'a AppHandle>) -> Self {
        Self {
            state,
            app,
            memory_reading_enabled: true,
            current_run_id: None,
        }
    }

    pub(crate) fn with_memory_reading(mut self, enabled: bool) -> Self {
        self.memory_reading_enabled = enabled;
        self
    }

    pub(crate) fn with_current_run(mut self, run_id: String) -> Self {
        self.current_run_id = Some(run_id);
        self
    }

    /// Install every user-facing handler exactly once into an empty registry.
    /// Delegated workers must use a separate registry and capability policy.
    pub(crate) fn install(&self, registry: &mut ToolRegistry) {
        crate::agent::handlers::register_common_builtin_handlers(registry);
        time_window::register(registry);
        crate::agent::handlers::register_extension_handlers(registry, self.state.db.clone());
        // These handlers only echo model-supplied text. Main already reasons
        // and extracts entities natively; neither is a host action or evidence.
        // Keep the generic registry compatible, without paying for them on
        // every foreground request (or encouraging an extra model round trip).
        for name in ["think", "extract_entities"] {
            registry.unregister(name);
        }
        if !self.memory_reading_enabled {
            // This is capability admission, not a suggestion to the model.
            // Unknown/stale calls fail registry validation even in full access.
            registry.unregister("recall_memories");
            registry.unregister("traverse_graph");
            registry.unregister("check_constraint");
        }
        crate::agent::handlers::register_skill_import_handlers(
            registry,
            self.state.skills.registry.clone(),
        );
        // Do not advertise a disabled or unconfigured external capability to
        // the model. The handler re-checks this durable state immediately
        // before every request as well, covering revocation after assembly.
        if let (Some(app), Ok(Some(config))) = (
            self.app,
            crate::commands::web_search::load_config(self.state),
        ) {
            if config.enabled {
                crate::agent::handlers::register_web_search_handler(
                    registry,
                    app.clone(),
                    self.state.db.clone(),
                    &config.provider,
                );
            }
        }
    }

    /// Build a fresh foreground registry. `ToolRegistry::empty` is intentional:
    /// `ToolRegistry::new` already installs builtins and would double-register
    /// them when the surface is assembled.
    pub(crate) fn build(&self) -> ToolRegistry {
        let mut registry = ToolRegistry::empty();
        self.install(&mut registry);
        registry
    }

    /// Build the complete Main-Agent surface for one durable session.  The
    /// delegated-delivery controls are intentionally session-bound, so they
    /// are installed here rather than left to individual foreground execution
    /// paths (initial turn, confirmation continuation, or retry).
    pub(crate) fn build_for_session(&self, session_id: String) -> Result<ToolRegistry, String> {
        self.build_for_session_with_mcp_revisions(session_id)
            .map(|tools| tools.registry)
    }

    /// Build the isolated capability set used only when the foreground Main
    /// Agent summarizes an independently reviewed delivery. Change candidates
    /// receive a text-only surface; this cannot accept, discard or apply them.
    ///
    /// This deliberately does not call `build`: an automatic follow-up must
    /// not inherit filesystem, desktop, MCP, automation, delegation-issuance,
    /// or skill capabilities from an interactive user turn.  Its one
    /// acknowledgement tool is also bound to the exact durable delivery id.
    pub(crate) fn build_for_reviewed_delivery_summary(
        &self,
        session_id: String,
        delivery_id: String,
    ) -> ForegroundToolSet {
        let mut registry = ToolRegistry::empty();
        let text_only = self.state.db.lock().ok().and_then(|conn|
            crate::agent::delegated_delivery_follow_up::DelegatedDeliveryFollowUpQueue::summary_is_text_only(
                &conn,&session_id,&delivery_id).ok()
        ).unwrap_or(true);
        if !text_only {
            crate::commands::foreground_delegation_control::register_review_only(
                &mut registry,
                session_id,
                self.state
                    .delegation_pump
                    .as_ref()
                    .map(|host| host.service().clone()),
                delivery_id,
            );
        }
        ForegroundToolSet {
            registry,
            mcp_tool_revisions: Default::default(),
            file_root: None,
            file_access_notice: None,
            context_projector: None,
        }
    }

    /// Rebuild the user-facing surface needed to settle one persisted
    /// confirmation. Most tools are session-bound; the one delegated network
    /// action additionally reconstructs its live foreground authority from
    /// the pending assistant reply.
    pub(crate) fn build_for_confirmation(
        &self,
        session_id: &str,
        message_id: &str,
        call_id: &str,
        tool_name: &str,
    ) -> Result<ToolRegistry, String> {
        let mut registry = self.build_for_session(session_id.to_owned())?;
        if matches!(
            tool_name,
            "delegate_network_exploration" | crate::agent::delegate_work::CODEX_TOOL
        ) {
            if let Ok(sandbox_root) = delegated_sandbox_root(self.state) {
                let _ = self.install_pending_delegation_confirmation_at(
                    &mut registry,
                    session_id,
                    message_id,
                    call_id,
                    tool_name,
                    sandbox_root,
                );
            }
        }
        Ok(registry)
    }

    /// Testable form of confirmation assembly. Production code never accepts
    /// a model-selected path; it calls `build_for_confirmation`, which resolves
    /// the app-owned root above.
    pub(crate) fn build_for_confirmation_at(
        &self,
        session_id: &str,
        message_id: &str,
        call_id: &str,
        tool_name: &str,
        sandbox_root: PathBuf,
    ) -> Result<ToolRegistry, String> {
        let mut registry = self.build_for_session(session_id.to_owned())?;
        if matches!(
            tool_name,
            "delegate_network_exploration" | crate::agent::delegate_work::CODEX_TOOL
        ) {
            let _ = self.install_pending_delegation_confirmation_at(
                &mut registry,
                session_id,
                message_id,
                call_id,
                tool_name,
                sandbox_root,
            );
        }
        Ok(registry)
    }

    pub(crate) fn build_for_session_with_mcp_revisions(
        &self,
        session_id: String,
    ) -> Result<ForegroundToolSet, String> {
        let mut registry = self.build();
        if self.memory_reading_enabled {
            crate::commands::foreground_context_recall::register(
                &mut registry,
                self.state.db.clone(),
                session_id.clone(),
            );
        }
        // Daily files reuse the same bounded file tools, never project commands
        // or delegated workspace authority.
        use crate::commands::file::{
            PROJECT_ROOT_REDIRECTED, PROJECT_ROOT_UNAVAILABLE, PROJECT_ROOT_UNCONFIRMED,
        };
        let (file_root, file_access_notice) =
            match crate::commands::file::resolve_work_dir(self.state, Some(&session_id)) {
                Ok(root) => (Some(root), None),
                Err(error) => {
                    let notice = match error.as_str() {
                        PROJECT_ROOT_UNCONFIRMED => PROJECT_ROOT_UNCONFIRMED,
                        PROJECT_ROOT_REDIRECTED => PROJECT_ROOT_REDIRECTED,
                        PROJECT_ROOT_UNAVAILABLE => {
                            "项目目录已不可访问。请恢复原目录，或在工作台重新打开项目文件夹。"
                        }
                        _ => "当前文件目录不可用。请在工作台检查文件访问状态。",
                    };
                    (None, Some(notice))
                }
            };
        let workspace_files_available = file_root.is_some();
        crate::agent::handlers::register_desktop_handlers(
            &mut registry,
            self.state.db.clone(),
            self.state.desktop_adapter.clone(),
            workspace_files_available,
        );
        if let Some(root) = file_root.as_ref() {
            crate::agent::handlers::register_session_file_handlers(
                &mut registry,
                self.state.db.clone(),
                session_id.clone(),
            );
            let workspace_kind: Option<String> = {
                let conn = self.state.db.lock().map_err(|error| error.to_string())?;
                conn.query_row(
                    "SELECT p.kind FROM sessions s JOIN projects p ON p.id=s.project_id WHERE s.id=?1",
                    [&session_id], |row| row.get(0),
                ).optional().map_err(|error| error.to_string())?
            };
            if workspace_kind.as_deref() == Some("personal") {
                registry.unregister("run_project_command");
            }
            if workspace_kind.as_deref() == Some("project") {
                registry.bind_project_root(root.clone());
            }
        }
        let mcp_tool_revisions = crate::commands::mcp::register_session_tools(
            self.state,
            self.app,
            &mut registry,
            &session_id,
        )?;
        crate::commands::foreground_automation_control::register(
            &mut registry,
            session_id.clone(),
            self.state.db.clone(),
        );
        crate::commands::foreground_delegation_control::register_status_reader(
            &mut registry,
            session_id.clone(),
            self.state.db.clone(),
        );
        // An absent service cannot accept any of these calls. Do not advertise
        // dead capabilities; a running service still exposes the entire fixed
        // contract, including controls for work created later in this turn.
        if let Some(host) = self.state.delegation_pump.as_ref() {
            crate::commands::foreground_delegation_control::register(
                &mut registry,
                session_id.clone(),
                Some(host.service().clone()),
            );
        }
        crate::commands::foreground_task_understanding_control::register(
            &mut registry,
            session_id.clone(),
            self.state.db.clone(),
        );
        let context_projector = if self.memory_reading_enabled || self.current_run_id.is_some() {
            let sources = std::sync::Arc::new(
                crate::commands::foreground_tool_sources::ForegroundToolSources::new(
                    self.state.db.clone(),
                    session_id,
                    self.current_run_id.clone(),
                    self.memory_reading_enabled,
                ),
            );
            crate::commands::foreground_tool_sources::register(&mut registry, sources.clone());
            Some(sources as std::sync::Arc<dyn crate::agent::tool_context::ToolContextProjector>)
        } else {
            None
        };
        Ok(ForegroundToolSet {
            registry,
            mcp_tool_revisions,
            file_root,
            file_access_notice,
            context_projector,
        })
    }

    /// Same confirmation assembly with an explicit app-managed sandbox root.
    /// The narrow parameter keeps the durable reconstruction logic testable
    /// without making tests write into a user's application-data directory.
    pub(crate) fn install_pending_delegation_confirmation_at(
        &self,
        registry: &mut ToolRegistry,
        session_id: &str,
        message_id: &str,
        call_id: &str,
        tool_name: &str,
        sandbox_root: PathBuf,
    ) -> Result<(), String> {
        if tool_name == crate::agent::delegate_work::CODEX_TOOL && !self.state.delegation_available
        {
            return Err("Codex delegation runtime is unavailable".into());
        }
        let (identity, binding) = {
            let conn = self
                .state
                .db
                .lock()
                .map_err(|_| "the delegation context is no longer available".to_string())?;
            let work_dir =
                crate::commands::file::resolve_delegation_workspace_root(&conn, session_id)?
                    .ok_or_else(|| "the delegation context is no longer available".to_string())?;
            let identity =
                crate::agent::delegate_work::ForegroundRunIdentity::prepare_pending_confirmation(
                    &conn, session_id, message_id, call_id, tool_name, work_dir,
                )
                .map_err(|_| "the delegation context is no longer available".to_string())?;
            let (provider, model): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT agent_provider, agent_model FROM sessions WHERE id=?1",
                    [session_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|_| "the delegation context is no longer available".to_string())?
                .ok_or_else(|| "the delegation context is no longer available".to_string())?;
            let provider = provider
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "the delegation context is no longer available".to_string())?;
            let model = model
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| "the delegation context is no longer available".to_string())?;
            let binding = crate::commands::foreground_model_factory::session_model_binding(
                &conn, session_id, &provider, &model,
            )?;
            (identity, binding)
        };
        crate::agent::delegate_work::register(
            registry,
            self.state.db.clone(),
            identity,
            sandbox_root,
            binding,
            self.state
                .delegation_pump
                .as_ref()
                .map(|host| host.service().clone()),
        );
        Ok(())
    }
}

/// Delegated sandboxes are app-managed resources, never children of the
/// user's canonical workspace.  Keep this path in the foreground assembly
/// module so initial execution and confirmation continuation cannot drift.
pub(crate) fn delegated_sandbox_root(state: &AppState) -> Result<PathBuf, String> {
    let conn = state.db.lock().map_err(|_| "runtime storage unavailable")?;
    let root = match conn.path() {
        Some(path) if !path.is_empty() => {
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err("runtime storage path must be absolute".into());
            }
            path.parent()
                .ok_or("runtime storage directory unavailable")?
                .to_owned()
        }
        // In-memory instances have no durable root. Preserve the normal
        // application default; file-backed instances must never fall back.
        _ => crate::app_data_dir(),
    };
    Ok(delegated_sandbox_root_from_app_data_dir(root))
}

fn delegated_sandbox_root_from_app_data_dir(app_data_dir: PathBuf) -> PathBuf {
    app_data_dir.join("delegated").join("sandboxes")
}

/// Normalize persisted execution permissions. Unknown values fail closed.
pub(crate) fn normalize_agent_execution_permission(value: &str) -> Result<&'static str, String> {
    match value.trim() {
        "ask" => Ok("ask"),
        "workspace_auto" => Ok("workspace_auto"),
        "full_access" => Ok("full_access"),
        _ => Err(
            "Unknown agent execution permission. Use ask, workspace_auto, or full_access."
                .to_string(),
        ),
    }
}

/// Resolve the effective permission for a foreground run from the persisted
/// grant/settings tables. Missing grants and malformed values resolve to ask.
pub(crate) fn agent_execution_permission(state: &AppState) -> Result<String, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    agent_execution_permission_from_conn(&conn)
}

pub(crate) fn agent_execution_permission_from_conn(conn: &Connection) -> Result<String, String> {
    let has_grants_table = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_permission_grants')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| error.to_string())?
        != 0;
    let grant = if has_grants_table {
        conn.query_row(
            "SELECT permission, expires_at FROM agent_permission_grants WHERE scope = 'global'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?
    } else {
        None
    };
    if let Some((permission, expires_at)) = grant {
        if expires_at
            .map(|value| value <= Utc::now().timestamp())
            .unwrap_or(false)
        {
            return Ok("ask".to_string());
        }
        return Ok(normalize_agent_execution_permission(&permission)
            .unwrap_or("ask")
            .to_string());
    }
    if has_grants_table {
        return Ok("ask".to_string());
    }
    let stored = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![AGENT_EXECUTION_PERMISSION_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .unwrap_or_else(|| "ask".to_string());
    Ok(normalize_agent_execution_permission(&stored)
        .unwrap_or("ask")
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        delegated_sandbox_root_from_app_data_dir, normalize_agent_execution_permission,
        ForegroundToolSurface,
    };
    use crate::agent::{ToolCall, ToolCancellation, ToolExecutionContext, ToolRegistry};
    use crate::AppState;
    use rusqlite::{params, Connection};
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    struct ForcedMemoryReadProvider {
        tool: &'static str,
        arguments: serde_json::Value,
        calls: std::sync::atomic::AtomicUsize,
    }

    #[test]
    #[cfg(any(windows, unix))]
    fn project_tools_recheck_the_root_at_dispatch() {
        let state = crate::tests::test_app_state();
        crate::db::migrate(&state.db.lock().unwrap()).unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let parent =
            crate::commands::file::display_work_dir(&fixture.path().canonicalize().unwrap());
        let root = std::path::Path::new(&parent).join("approved");
        let outside = std::path::Path::new(&parent).join("outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(root.join("notes.txt"), "approved fixture").unwrap();
        std::fs::write(outside.join("notes.txt"), "outside fixture").unwrap();
        let opened = crate::commands::workspace::create_project_workspace_impl(
            &state,
            root.to_string_lossy().into_owned(),
            None,
            None,
            None,
        )
        .unwrap();
        let tools = ForegroundToolSurface::new(&state, None)
            .build_for_session_with_mcp_revisions(opened.session.id.clone())
            .unwrap();
        assert_eq!(tools.file_access_notice, None);
        let call = ToolCall::new("read_file".into(), json!({"path": "notes.txt"}));
        assert!(
            tools
                .registry
                .execute(&call, "approved", &root)
                .result
                .success
        );

        std::fs::remove_file(root.join("notes.txt")).unwrap();
        std::fs::remove_dir(&root).unwrap();
        crate::tests::create_test_directory_link(&root, &outside);
        assert_eq!(
            root.canonicalize().unwrap(),
            outside.canonicalize().unwrap()
        );
        let result = tools.registry.execute(&call, "redirected", &root);
        let export = crate::commands::reply_export::session_file_snapshot(
            &state,
            &opened.session.id,
            "notes.txt",
        );
        #[cfg(windows)]
        std::fs::remove_dir(&root).unwrap();
        #[cfg(unix)]
        std::fs::remove_file(&root).unwrap();

        assert!(!result.result.success);
        assert!(export.unwrap_err().contains("已指向其他位置"));

        let missing = ForegroundToolSurface::new(&state, None)
            .build_for_session_with_mcp_revisions(opened.session.id.clone())
            .unwrap();
        assert!(!missing.registry.contains("read_file"));
        assert!(missing.file_access_notice.unwrap().contains("不可访问"));
        assert!(!missing.file_access_notice.unwrap().contains(&parent));
        state.db.lock().unwrap().execute(
            "UPDATE projects SET directory_confirmed=0 WHERE id=(SELECT project_id FROM sessions WHERE id=?1)",
            [&opened.session.id],
        ).unwrap();
        let unconfirmed = ForegroundToolSurface::new(&state, None)
            .build_for_session_with_mcp_revisions(opened.session.id)
            .unwrap();
        assert!(!unconfirmed.registry.contains("read_file"));
        assert_eq!(
            unconfirmed.file_access_notice,
            Some(crate::commands::file::PROJECT_ROOT_UNCONFIRMED)
        );
    }

    #[test]
    fn weekly_report_preserves_local_changes_across_broad_replacements() {
        let directory = tempfile::tempdir().unwrap();
        let mut state = state_with_pending_network_confirmation(directory.path());
        let conn = Connection::open(directory.path().join("data.db")).unwrap();
        crate::db::migrate(&conn).unwrap();
        let original = json!({"path":"周报.md","content":"# 周报\n联调中\n\n- 压测\n"});
        conn.execute(
            "INSERT INTO agent_steps(id, session_id, tool_name, tool_input, success, seq, created_at)
             VALUES ('first', 'personal-main', 'write_file', ?1, 1, 1, '2026-12-14')",
            [original.to_string()],
        ).unwrap();
        state.db = Arc::new(Mutex::new(conn));
        let tools = ForegroundToolSurface::new(&state, None)
            .build_for_session_with_mcp_revisions("personal-main".into())
            .unwrap()
            .registry;
        let root = crate::commands::file::resolve_work_dir(&state, Some("personal-main")).unwrap();
        let file = root.join("周报.md");
        let manual = "# 周报\r\n联调中\r\n\r\n- 北馆压测\r\n> 手写备注\r\n";
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&file, manual).unwrap();
        let apply = |name: &str, args| {
            tools
                .execute(&ToolCall::new(name.into(), args), "test", &root)
                .result
        };
        let edit = |old: &str, new: &str| {
            apply(
                "edit_file",
                json!({"path":"./周报.md","old_string":old,"new_string":new}),
            )
        };
        let rejected = edit(
            "联调中\n\n- 北馆压测\n> 手写备注\n",
            "已通过\n\n- 北馆压测\n- 无障碍\n",
        );
        assert!(
            !rejected.success && rejected.content.contains("手改"),
            "{rejected:?}"
        );
        assert!(!apply("write_file", original.clone()).success);
        let mut absolute = original.clone();
        absolute["path"] = json!(crate::commands::file::display_work_dir(
            &file.canonicalize().unwrap()
        ));
        let blocked = apply("write_file", absolute.clone());
        assert!(!blocked.success);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), manual);
        let mut corrected = absolute.clone();
        corrected["content"] = json!(manual.replace("联调中", "已通过"));
        assert!(apply("write_file", corrected.clone()).success);
        let repaired = |retry: &serde_json::Value| {
            crate::agent::operation_repair_matches(
                "write_file",
                "test",
                &absolute,
                &blocked.content,
                "write_file",
                retry,
            )
        };
        assert!(repaired(&corrected));
        corrected["path"] = json!("别的.md");
        assert!(!repaired(&corrected));
        std::fs::write(&file, manual).unwrap();
        assert!(edit("联调中", "已通过").success);
        assert!(edit("- 北馆压测", "- 北馆压测\n- 无障碍").success);
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "# 周报\r\n已通过\r\n\r\n- 北馆压测\r\n- 无障碍\r\n> 手写备注\r\n"
        );
        // A targeted edit can still intentionally correct one user-authored line.
        assert!(edit("手写备注", "修订备注").success);
        std::fs::write(&file, original["content"].as_str().unwrap()).unwrap();
        assert!(edit("联调中\n\n- 压测", "通过\n\n- 交付").success);
    }

    #[test]
    fn personal_results_use_normal_files_without_project_commands_or_delegation_root() {
        let directory = tempfile::tempdir().unwrap();
        let mut state = state_with_pending_network_confirmation(directory.path());
        let conn = Connection::open(directory.path().join("data.db")).unwrap();
        crate::db::migrate(&conn).unwrap();
        state.db = Arc::new(Mutex::new(conn));
        let tools = ForegroundToolSurface::new(&state, None)
            .build_for_session_with_mcp_revisions("personal-main".into())
            .unwrap();
        assert_eq!(
            tools.file_root.as_ref().unwrap(),
            &directory.path().canonicalize().unwrap().join("results")
        );
        let tools = tools.registry;
        for name in [
            "read_file",
            "write_file",
            "list_workspace_items",
            "create_directory",
        ] {
            assert!(tools.contains(name));
        }
        assert!(!tools.contains("run_project_command"));
        let root = crate::commands::file::resolve_work_dir(&state, Some("personal-main")).unwrap();
        let write = tools.execute(
            &ToolCall::new(
                "write_file".into(),
                json!({"path":"result.csv", "content":"item,status\nwater,pending\n"}),
            ),
            "write",
            &root,
        );
        assert!(write.result.success, "{:?}", write.result);
        let read = tools.execute(
            &ToolCall::new("read_file".into(), json!({"path":"result.csv"})),
            "read",
            &root,
        );
        assert!(read.result.success);
        assert!(read.result.content.contains("water,pending"));
        let receipt: serde_json::Value = serde_json::from_str(&read.result.content).unwrap();
        assert_eq!(
            receipt["resolvedPath"],
            crate::commands::file::display_work_dir(
                &root.join("result.csv").canonicalize().unwrap()
            )
        );
        assert_eq!(receipt["content"], "item,status\nwater,pending\n");
        std::fs::write(root.join("download.bin"), [0, 255, 1, 128]).unwrap();
        let (name, bytes) = crate::commands::reply_export::session_file_snapshot(
            &state,
            "personal-main",
            "download.bin",
        )
        .unwrap();
        assert_eq!(name, "download.bin");
        assert_eq!(bytes, [0, 255, 1, 128]);
        assert!(crate::commands::reply_export::session_file_snapshot(
            &state,
            "personal-main",
            "../data.db"
        )
        .is_err());
        assert!(
            !tools
                .execute(
                    &ToolCall::new("read_file".into(), json!({"path":"../data.db"})),
                    "escape",
                    &root
                )
                .result
                .success
        );
        assert!(
            !tools
                .execute(
                    &ToolCall::new(
                        "run_project_command".into(),
                        json!({"program":"python", "args":["--version"]})
                    ),
                    "stale",
                    &root
                )
                .result
                .success
        );
        assert!(crate::commands::file::resolve_delegation_workspace_root(
            &state.db.lock().unwrap(),
            "personal-main"
        )
        .unwrap()
        .is_none());
    }

    #[async_trait::async_trait]
    impl crate::llm::LlmProvider for ForcedMemoryReadProvider {
        fn name(&self) -> &str {
            "disabled-memory-probe"
        }
        async fn chat(
            &self,
            _messages: &[crate::llm::Message],
            tools: Option<&[crate::llm::ToolSchema]>,
            _thinking: Option<&crate::llm::ThinkingSettings>,
        ) -> Result<crate::llm::LlmResponse, String> {
            assert!(!tools.unwrap_or_default().iter().any(|tool| matches!(
                tool.name.as_str(),
                "recall_memories" | "traverse_graph" | "check_constraint"
            )));
            if self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                return Ok(crate::llm::LlmResponse::Text {
                    text: "长期记忆已关闭。".into(),
                    stop_reason: crate::llm::StopReason::EndTurn,
                });
            }
            Ok(crate::llm::LlmResponse::ToolCalls {
                calls: vec![crate::llm::ToolCall {
                    id: "stale-memory-call".into(),
                    name: self.tool.into(),
                    arguments: self.arguments.clone(),
                }],
                text: None,
                stop_reason: crate::llm::StopReason::ToolUse,
            })
        }
    }

    fn state_with_pending_network_confirmation(workspace: &std::path::Path) -> AppState {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        let project_root =
            crate::commands::file::display_work_dir(&workspace.canonicalize().unwrap());
        conn.execute(
            "INSERT OR IGNORE INTO profile (id, updated_at) VALUES (1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects
                (id, name, path, created_at, kind, updated_at, active_session_id)
             VALUES ('project-network', 'Network project', ?1, 1, 'project', 1, NULL)",
            params![project_root],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions
                (id, title, created_at, updated_at, work_dir, project_id, agent_provider, agent_model)
             VALUES ('network-session', 'Network', 1, 1, ?1, 'project-network', 'deepseek', 'deepseek-v4')",
            params![project_root],
        )
        .unwrap();
        conn.execute(
            "UPDATE projects SET active_session_id = 'network-session' WHERE id = 'project-network'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages
                (id, session_id, role, content, is_provisional, created_at)
             VALUES ('network-reply', 'network-session', 'assistant', 'Need approval', 0, 11)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_runs
                (id, session_id, message_id, goal, status, plan, confirmation_state,
                 resumable, step_count, completed_step_count, created_at, updated_at)
             VALUES ('network-reply', 'network-session', 'network-reply',
                     'Inspect public documentation', 'awaiting_confirmation',
                     '[\"network-call\"]', 'pending', 1, 1, 0, 10, 11)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_steps
                (id, call_id, session_id, tool_name, tool_input, tool_output,
                 success, seq, created_at)
             VALUES ('network-call', 'network-call', 'network-session',
                     'delegate_network_exploration', ?1,
                     'Confirmation required before executing side-effect tool ''delegate_network_exploration''.',
                     0, 1, 11)",
            params![json!({
                "goal": "Inspect public documentation",
                "explorer_operations": [{
                    "kind": "search",
                    "provider_host": "docs.example.com",
                    "query": "bounded public documentation"
                }]
            })
            .to_string()],
        )
        .unwrap();
        AppState {
            dev_event_store: None,
            ..crate::tests::test_app_state_with_connection(conn)
        }
    }

    #[test]
    fn unknown_execution_permission_is_rejected() {
        assert!(normalize_agent_execution_permission("always_yes").is_err());
        assert_eq!(normalize_agent_execution_permission("ask").unwrap(), "ask");
    }

    #[test]
    fn foreground_contract_omits_echo_tools_and_unavailable_delegation() {
        let workspace = tempfile::tempdir().unwrap();
        let state = state_with_pending_network_confirmation(workspace.path());
        let surface = ForegroundToolSurface::new(&state, None);
        let tools = surface.build_for_session("network-session".into()).unwrap();
        let omitted = [
            "think",
            "extract_entities",
            "list_delegated_work",
            "stop_delegated_work",
            "review_delegated_delivery",
            "materialize_delegated_change",
        ];

        // Reconstruct the old eager surface independently: cloning the registry
        // would share its entries and hide accidental changes to real tools.
        let mut eager = surface.build_for_session("network-session".into()).unwrap();
        crate::agent::handlers::register_common_builtin_handlers(&mut eager);
        crate::agent::extensions::knowledge::register(&mut eager, state.db.clone());
        crate::commands::foreground_delegation_control::register(
            &mut eager,
            "network-session".into(),
            None,
        );
        let expected: Vec<_> = eager
            .get_schemas()
            .into_iter()
            .filter(|schema| !omitted.contains(&schema["function"]["name"].as_str().unwrap()))
            .collect();
        assert_eq!(tools.get_schemas(), expected);
        for name in omitted {
            assert!(!tools.contains(name));
            assert!(!tools
                .get_prompt_snippets()
                .iter()
                .any(|(tool, _)| tool == name));
            assert!(
                !tools
                    .execute(
                        &crate::agent::ToolCall::new(name.into(), json!({})),
                        "unavailable-call",
                        workspace.path(),
                    )
                    .result
                    .success
            );
        }
        for name in [
            "read_file",
            "write_file",
            "edit_file",
            "run_project_command",
            "recall_memories",
            "remember_fact",
            "create_goal",
            "verify_result",
            "calculate_time_window",
            "inspect_desktop_capabilities",
            "create_automation",
            "schedule_reminder",
        ] {
            assert!(tools.contains(name), "real capability lost: {name}");
            assert_eq!(
                tools.get(name).unwrap().requires_confirmation,
                eager.get(name).unwrap().requires_confirmation,
            );
        }
        eprintln!(
            "foreground schema bytes: {} -> {}; tools: {} -> {} (unavailable service)",
            serde_json::to_vec(&eager.get_schemas()).unwrap().len(),
            serde_json::to_vec(&tools.get_schemas()).unwrap().len(),
            eager.len(),
            tools.len(),
        );
    }

    #[test]
    fn delegated_sandbox_root_follows_the_database_instance() {
        let directory = tempfile::tempdir().unwrap();
        let mut state = crate::tests::test_app_state();
        state.db = std::sync::Arc::new(std::sync::Mutex::new(
            Connection::open(directory.path().join("data.db")).unwrap(),
        ));
        assert_eq!(
            super::delegated_sandbox_root(&state).unwrap(),
            directory.path().join("delegated/sandboxes"),
            "a temporary database must not issue resources in the owner's application directory"
        );
    }

    #[cfg(feature = "desktop-e2e")]
    #[test]
    fn desktop_e2e_sandbox_root_uses_the_canonical_runtime_override() {
        // This exercises the E2E override through a pure seam instead of
        // mutating the process environment, which would race parallel tests.
        let isolated_root = std::path::PathBuf::from("e2e-isolated-app-data");
        let runtime_root = crate::app_data_dir_from_e2e_override(Some(isolated_root.clone()));

        assert_eq!(
            delegated_sandbox_root_from_app_data_dir(runtime_root),
            isolated_root.join("delegated").join("sandboxes")
        );
    }

    #[test]
    fn cached_mcp_surface_never_launches_and_frozen_handlers_recheck_scope_and_configuration() {
        for revoke in ["scope", "config", "disable"] {
            let workspace = tempfile::tempdir().unwrap();
            let state = state_with_pending_network_confirmation(workspace.path());
            let tool: crate::mcp_client::McpTool = serde_json::from_value(json!({
                "name":"inspect","inputSchema":{"type":"object"}
            }))
            .unwrap();
            {
                let conn = state.db.lock().unwrap();
                conn.execute_batch("INSERT INTO mcp_servers(id,name,command,args,enabled,created_at) VALUES('cached','Cached','never-run-this-command','',1,1),('new','New','never-run-this-command','',1,1);
                    INSERT INTO mcp_workspace_enablements(workspace_id,server_id,enabled_at) VALUES('project-network','cached',1),('project-network','new',1);").unwrap();
                super::super::mcp_catalog::store(
                    &conn,
                    "cached",
                    "never-run-this-command",
                    "",
                    &[tool],
                )
                .unwrap();
            }
            let registry = ForegroundToolSurface::new(&state, None)
                .build_for_session("network-session".into())
                .unwrap();
            let name = crate::agent::handlers::mcp_registry_tool_name("cached", "inspect");
            assert!(registry.contains(&name));
            assert!(!registry
                .get_schemas()
                .iter()
                .any(|schema| schema["function"]["name"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("mcp_new__")));
            assert!(state.mcp_manager.running_servers().is_empty());
            {
                let conn = state.db.lock().unwrap();
                conn.execute_batch(match revoke {
                    "scope" => "DELETE FROM mcp_workspace_enablements WHERE server_id='cached'",
                    "config" => "UPDATE mcp_servers SET args='changed' WHERE id='cached'",
                    _ => "UPDATE mcp_servers SET enabled=0 WHERE id='cached'",
                })
                .unwrap();
            }
            let call = crate::agent::ToolCall::new(name.clone(), json!({}));
            let result = registry.execute(&call, "call", workspace.path()).result;
            assert!(!result.success);
            assert!(result.content.contains("不再向当前工作区启用"));
            assert!(state.mcp_manager.running_servers().is_empty());
            assert!(!ForegroundToolSurface::new(&state, None)
                .build_for_session("network-session".into())
                .unwrap()
                .contains(&name));
        }
    }

    #[tokio::test]
    async fn disabled_memory_reading_removes_handlers_schemas_and_guidance_without_removing_owner_writes(
    ) {
        let workspace = tempfile::tempdir().unwrap();
        let state = state_with_pending_network_confirmation(workspace.path());
        let enabled = ForegroundToolSurface::new(&state, None)
            .build_for_session("network-session".into())
            .unwrap();
        let disabled = ForegroundToolSurface::new(&state, None)
            .with_memory_reading(false)
            .build_for_session_with_mcp_revisions("network-session".into())
            .unwrap()
            .registry;
        for (name, arguments) in [
            (
                "recall_memories",
                json!({"query":"", "include_learned_habits":true}),
            ),
            ("traverse_graph", json!({"entity":"private fact"})),
            ("check_constraint", json!({"action":"read a local file"})),
            ("recall_conversation", json!({"query":"past agreement"})),
            ("read_tool_result", json!({})),
            (
                "read_conversation",
                json!({"message_id":"missing", "revision":"0".repeat(64)}),
            ),
        ] {
            assert!(enabled.contains(name));
            assert!(!disabled.contains(name));
            assert!(!disabled
                .get_schemas()
                .iter()
                .any(|schema| schema["function"]["name"] == name));
            assert!(!disabled
                .get_prompt_snippets()
                .iter()
                .any(|(tool, _)| tool == name));
            let execution = disabled.execute(
                &ToolCall::new(name.into(), arguments.clone()),
                "stale-memory-call",
                workspace.path(),
            );
            assert!(
                !execution.result.success,
                "a hidden schema alone is not an execution guard"
            );
            for permission in ["ask", "full_access"] {
                let mut config = crate::agent::config::AgentConfig::default();
                config.preferences.use_long_term_memory = false;
                let agent = crate::agent::AgentRunner::with_registry(
                    Box::new(ForcedMemoryReadProvider {
                        tool: name,
                        arguments: arguments.clone(),
                        calls: Default::default(),
                    }),
                    config,
                    disabled.clone(),
                )
                .with_execution_permission(permission.into());
                match agent.run("你好", &[]).await {
                    crate::agent::AgentResponse::TextWithToolCalls { steps, .. } => {
                        let reads: Vec<_> =
                            steps.iter().filter(|step| step.tool_name == name).collect();
                        assert_eq!(reads.len(), 1, "unexpected steps: {steps:#?}");
                        assert!(
                            !reads[0].success,
                            "disabled reading must never execute: {steps:#?}"
                        );
                        assert!(
                            !reads[0].confirmation_required,
                            "an unavailable capability cannot be approved: {steps:#?}"
                        );
                        assert!(
                            reads[0].output.contains("not executed"),
                            "unexpected denial: {steps:#?}"
                        );
                    }
                    other => panic!("Expected denied stale memory call, got {other:?}"),
                }
            }
        }
        let current_only = ForegroundToolSurface::new(&state, None)
            .with_memory_reading(false)
            .with_current_run("host-owned-current-reply".into())
            .build_for_session_with_mcp_revisions("network-session".into())
            .unwrap();
        assert!(current_only.registry.contains("read_tool_result"));
        assert!(!current_only.registry.contains("recall_conversation"));
        assert!(current_only.context_projector.is_some());
        for name in ["remember_fact", "update_memory", "forget_memory"] {
            assert!(
                disabled.get(name).unwrap().requires_confirmation,
                "explicit owner writes must retain their existing permission flow"
            );
        }
        assert!(disabled.contains("verify_result"));
        assert!(disabled.contains("schedule_reminder"));
        assert!(
            ForegroundToolSurface::new(&state, None)
                .build_for_session("network-session".into())
                .unwrap()
                .contains("recall_memories"),
            "one request's opt-out must not mutate a different registry"
        );
    }

    #[test]
    fn delegation_status_is_read_only_scoped_and_keeps_terminal_executor_identity() {
        let workspace = tempfile::tempdir().unwrap();
        let state = state_with_pending_network_confirmation(workspace.path());
        let surface = ForegroundToolSurface::new(&state, None);
        let tools = surface.build_for_session("network-session".into()).unwrap();
        let other = surface.build_for_session("personal-main".into()).unwrap();
        let db = state.db.lock().unwrap();
        for time in 1..=14 {
            let (id, executor, status) = if time == 1 {
                ("external".to_owned(), "codex_cli", "completed")
            } else {
                (format!("local-{time}"), "internal", "running")
            };
            db.execute("INSERT INTO work_packages(id,session_id,owner_profile_id,workspace_key,task_shape,worker_profile,worker_policy_version,scope_digest,capability_scope_ref,capability_expires_at,candidate_version,status,created_at,updated_at)
                VALUES (?1,'network-session',1,'wk','change','implementer',1,'scope','approved',100,0,'active',1,1)", [&id]).unwrap();
            db.execute("INSERT INTO delegations(id,session_id,message_id,parent_run_id,work_package_id,objective,brief_json,status,state_version,created_at,updated_at,executor)
                VALUES (?1,'network-session','network-reply','network-reply',?1,'same objective','{}',?2,0,1,?3,?4)", rusqlite::params![id,status,time,executor]).unwrap();
        }
        let before = db.total_changes();
        drop(db);
        let read = |registry: &ToolRegistry, args| {
            registry
                .execute(
                    &ToolCall::new("get_delegation_status".into(), args),
                    "lookup",
                    workspace.path(),
                )
                .result
        };
        let filtered = read(&tools, json!({"executor":"codex_cli"}));
        assert!(filtered.success, "{}", filtered.content);
        let data: serde_json::Value = serde_json::from_str(&filtered.content).unwrap();
        let tasks = data["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["id"], "external");
        assert_eq!(tasks[0]["status"], "completed");
        assert_eq!(tasks[0]["executor"], "codex_cli");
        assert!(tasks[0]["stage"].is_null());
        let exact = read(&tools, json!({"delegation_id":"external"}));
        assert!(exact.success);
        assert_eq!(exact.content, filtered.content);
        let recent = read(&tools, json!({}));
        assert!(recent.success);
        let recent: serde_json::Value = serde_json::from_str(&recent.content).unwrap();
        assert_eq!(recent["tasks"].as_array().unwrap().len(), 5);
        assert_eq!(recent["tasks"][0]["id"], "local-14");
        let foreign = read(&other, json!({"delegation_id":"external"}));
        let missing = read(&tools, json!({"delegation_id":"missing"}));
        assert!(foreign.success && missing.success);
        assert_eq!(foreign.content, missing.content);
        assert!(
            serde_json::from_str::<serde_json::Value>(&missing.content).unwrap()["tasks"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        assert!(!read(&other, json!({"session_id":"network-session"})).success);
        assert_eq!(state.db.lock().unwrap().total_changes(), before);
    }

    #[test]
    fn reviewed_delivery_summary_surface_exposes_only_the_scoped_acknowledgement() {
        let workspace = tempfile::tempdir().unwrap();
        let state = state_with_pending_network_confirmation(workspace.path());
        let surface = ForegroundToolSurface::new(&state, None);

        state.db.lock().unwrap().execute_batch(
            "INSERT INTO work_packages(id,session_id,owner_profile_id,workspace_key,task_shape,worker_profile,worker_policy_version,scope_digest,capability_scope_ref,capability_expires_at,candidate_version,status,created_at,updated_at)
             VALUES ('explore-package','network-session',1,'wk','explore','explorer',1,'scope','approved',100,0,'active',1,1);
             INSERT INTO delegations(id,session_id,message_id,parent_run_id,work_package_id,objective,brief_json,status,state_version,created_at,updated_at)
             VALUES ('explore-delegation','network-session','network-reply','network-reply','explore-package','inspect','{}','awaiting_summary',0,1,1);
             INSERT INTO delegation_attempts(id,delegation_id,attempt_number,status,sandbox_ref,created_at,ended_at)
             VALUES ('explore-attempt','explore-delegation',1,'sealed','sandbox://explore',1,2);
             INSERT INTO delegation_deliveries(id,delegation_id,attempt_id,delivery_version,schema_version,payload_json,acceptance_status,created_at)
             VALUES ('delivery-reviewed','explore-delegation','explore-attempt',1,1,'{}','submitted',2);
             INSERT INTO delegation_review_jobs(id,implementation_attempt_id,delivery_id,delivery_revision,subject_json,status,reviewer_attempt_id,outcome_json,created_at,updated_at,started_at,ended_at)
             VALUES ('review','explore-attempt','delivery-reviewed',1,'{}','passed','reviewer','{}',2,2,2,2);"
        ).unwrap();
        let tools = surface.build_for_reviewed_delivery_summary(
            "network-session".to_string(),
            "delivery-reviewed".to_string(),
        );

        assert_eq!(tools.registry.len(), 1);
        assert!(tools.registry.contains("review_delegated_delivery"));
        assert!(!tools.registry.contains("materialize_delegated_change"));
        assert!(!tools.registry.contains("list_delegated_work"));
        assert!(!tools.registry.contains("stop_delegated_work"));
        assert!(!tools.registry.contains("read_file"));
        assert!(!tools.registry.contains("delegate_network_exploration"));
        assert!(tools.mcp_tool_revisions.is_empty());
        state.db.lock().unwrap().execute_batch(
            "INSERT INTO work_packages(id,session_id,owner_profile_id,workspace_key,task_shape,worker_profile,worker_policy_version,scope_digest,capability_scope_ref,capability_expires_at,candidate_version,status,created_at,updated_at)
             VALUES ('change-package','network-session',1,'wk','change','implementer',1,'scope','approved',100,0,'active',1,1);
             INSERT INTO delegations(id,session_id,message_id,parent_run_id,work_package_id,objective,brief_json,status,state_version,created_at,updated_at)
             VALUES ('change-delegation','network-session','network-reply','network-reply','change-package','prepare','{}','awaiting_summary',0,1,1);
             INSERT INTO delegation_attempts(id,delegation_id,attempt_number,status,sandbox_ref,created_at,ended_at)
             VALUES ('change-attempt','change-delegation',1,'sealed','sandbox://change',1,2);
             INSERT INTO delegation_deliveries(id,delegation_id,attempt_id,delivery_version,schema_version,payload_json,acceptance_status,created_at)
             VALUES ('change-delivery','change-delegation','change-attempt',1,1,'{}','submitted',2);"
        ).unwrap();
        let candidate = surface.build_for_reviewed_delivery_summary(
            "network-session".into(),
            "change-delivery".into(),
        );
        assert!(
            candidate.registry.is_empty(),
            "automatic Change summaries cannot accept, discard or materialize"
        );
        assert!(candidate.mcp_tool_revisions.is_empty());
        state.db.lock().unwrap().execute_batch(
            "DELETE FROM delegation_review_jobs WHERE id='review';
             INSERT INTO delegation_review_jobs(id,implementation_attempt_id,delivery_id,delivery_revision,subject_json,status,reviewer_attempt_id,outcome_json,created_at,updated_at,started_at,ended_at)
             VALUES ('review','explore-attempt','delivery-reviewed',1,'{}','failed','reviewer','{}',2,2,2,2);"
        ).unwrap();
        let failed = surface.build_for_reviewed_delivery_summary(
            "network-session".into(),
            "delivery-reviewed".into(),
        );
        assert!(
            failed.registry.is_empty(),
            "a failed review cannot be automatically accepted or retried"
        );
        assert!(surface
            .build_for_reviewed_delivery_summary(
                "network-session".into(),
                "missing-delivery".into()
            )
            .registry
            .is_empty());
    }

    #[test]
    fn pending_network_confirmation_rebuilds_and_executes_the_exact_scoped_tool() {
        let workspace = tempfile::tempdir().unwrap();
        let state = state_with_pending_network_confirmation(workspace.path());
        let surface = ForegroundToolSurface::new(&state, None);
        let registry = surface
            .build_for_confirmation_at(
                "network-session",
                "network-reply",
                "network-call",
                "delegate_network_exploration",
                workspace.path().join("delegated-sandboxes"),
            )
            .unwrap();
        let arguments = json!({
            "goal": "Inspect public documentation",
            "explorer_operations": [{
                "kind": "search",
                "provider_host": "docs.example.com",
                "query": "bounded public documentation"
            }]
        });
        let context = ToolExecutionContext::new("network-call", ToolCancellation::new())
            .with_run_id("network-reply")
            .for_confirmation(None);
        let executed = registry.execute_with_context(
            &ToolCall::new("delegate_network_exploration".into(), arguments),
            "network-call",
            workspace.path(),
            &context,
        );
        assert!(executed.result.success, "{}", executed.result.content);
        let conn = state.db.lock().unwrap();
        assert_eq!(
            conn.query_row::<i64, _, _>(
                "SELECT COUNT(*) FROM delegated_network_scope_approvals",
                [],
                |row| row.get(0),
            )
            .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row::<i64, _, _>(
                "SELECT COUNT(*) FROM delegations WHERE parent_run_id='network-reply'",
                [],
                |row| row.get(0),
            )
            .unwrap(),
            1
        );
    }
}
