//! The MAA preset binds routine consent to one trusted application revision.
//! Protocol/process ownership stays in maa_routine; scheduling stays here.

use super::*;
use crate::commands::desktop::{self, TrustedDesktopApp, CAPABILITY_LAUNCH};

struct Options {
    trusted_app_id: String,
    app_revision: i64,
    launch_emulator: bool,
    allow_auto_update: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedMaaApp {
    executable_path: String,
    revision: i64,
}

fn trusted_maa_app(
    conn: &Connection,
    id: &str,
    expected: Option<&ExpectedMaaApp>,
) -> Result<TrustedDesktopApp, String> {
    const CHANGED: &str = "可信 MAA 已变更，请刷新并重新选择。";
    let app = desktop::get_trusted_desktop_app_from_conn(conn, id)?.ok_or_else(|| {
        if expected.is_some() {
            CHANGED
        } else {
            "MAA 不在可信应用列表中"
        }
        .to_string()
    })?;
    // Compare the exact persisted row displayed by the page, before resolving
    // its executable. The caller holds the creation transaction here.
    if expected.is_some_and(|selected| {
        selected.executable_path != app.executable_path || selected.revision != app.updated_at
    }) {
        return Err(CHANGED.into());
    }
    if !app.enabled
        || !app
            .capabilities
            .iter()
            .any(|value| value == CAPABILITY_LAUNCH)
    {
        return Err("MAA 已停用或未授予打开应用权限".to_string());
    }
    Ok(app)
}

fn maa_executable(app: &TrustedDesktopApp) -> std::io::Result<String> {
    let executable = std::fs::canonicalize(&app.executable_path)?;
    if !std::fs::metadata(&executable)?.is_file()
        || !executable
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("MAA.exe"))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "MAA 预设需要可信的 MAA.exe",
        ));
    }
    Ok(executable.to_string_lossy().into_owned())
}

fn executable_error(error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        "找不到已授权的 MAA.exe，请检查更新是否完成或安装位置是否改变".to_string()
    } else {
        format!("MAA 可执行文件不可用：{error}")
    }
}

fn temporarily_unavailable(error: &std::io::Error) -> bool {
    // Windows sharing and lock violations are common during in-place updates.
    error.kind() == std::io::ErrorKind::NotFound
        || (cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)))
}

pub fn create_maa_automation_impl(
    state: &AppState,
    title: String,
    trigger_value: String,
    workspace_id: String,
    app_id: String,
    launch_emulator: bool,
    allow_auto_update: bool,
    timeout_seconds: Option<u64>,
    expected_app: ExpectedMaaApp,
) -> Result<Automation, String> {
    create_with_validation(
        &state.db,
        title,
        trigger_value,
        workspace_id,
        app_id,
        launch_emulator,
        allow_auto_update,
        timeout_seconds,
        Some(&expected_app),
        &crate::maa_routine::validate_install,
    )
}

/// The Main Agent and UI share creation; only the caller resolves its workspace.
pub(crate) fn create_maa_automation_definition(
    db: Arc<Mutex<Connection>>,
    title: String,
    trigger_value: String,
    workspace_id: String,
    app_id: String,
    launch_emulator: bool,
    timeout_seconds: Option<u64>,
) -> Result<Automation, String> {
    create_with_validation(
        &db,
        title,
        trigger_value,
        workspace_id,
        app_id,
        launch_emulator,
        false,
        timeout_seconds,
        None,
        &crate::maa_routine::validate_install,
    )
}

#[allow(clippy::too_many_arguments)]
fn create_with_validation(
    db: &Arc<Mutex<Connection>>,
    title: String,
    trigger_value: String,
    workspace_id: String,
    app_id: String,
    launch_emulator: bool,
    allow_auto_update: bool,
    timeout_seconds: Option<u64>,
    expected_app: Option<&ExpectedMaaApp>,
    validate: &dyn Fn(&str) -> Result<(), String>,
) -> Result<Automation, String> {
    if title.trim().is_empty() {
        return Err("自动化名称不能为空".to_string());
    }
    let now = Utc::now().timestamp();
    let next_due = validated_next_run_at("schedule", &trigger_value, now)?;
    let timeout_seconds = normalize_timeout(Some(timeout_seconds.unwrap_or(MAX_TIMEOUT_SECONDS)))?;
    let mut conn = db.lock().map_err(|error| error.to_string())?;
    let transaction = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let exists: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",
            [&workspace_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !exists {
        return Err("归属工作区不存在".to_string());
    }
    let app = trusted_maa_app(&transaction, &app_id, expected_app)?;
    // Read-only structural validation. Creating a preset never edits MAA files.
    validate(&maa_executable(&app).map_err(executable_error)?)?;
    let item = Automation {
        id: Uuid::new_v4().to_string(), title: title.trim().to_string(), prompt: String::new(),
        trigger_kind: "schedule".to_string(), trigger_value, enabled: true,
        permission_summary: format!(
            "明确批准无人值守按需启动可信 MAA「{}」的当前 GUI 勾选队列；{}；核验队列结束与部分失败，清理本次启动的 MAA 和模拟器进程树，不接管原先打开的 MAA 或关闭原先运行的模拟器进程；游戏操作仍由 MAA 当前队列执行，队列结束不等于游戏日常全部完成。",
            app.display_name, if launch_emulator { "按需启动 MAA 已配置的模拟器" } else { "不启动模拟器" }),
        executor_kind: "maa".to_string(), workspace_id: Some(workspace_id),
        script_path: None, script_args: Vec::new(), script_plan: None, working_dir: None,
        timeout_seconds, next_run_at: Some(next_due), last_run_at: None,
    };
    persist_automation_in_conn(&transaction, &item, now)?;
    transaction.execute(
        "INSERT INTO maa_automation_options(automation_id,trusted_app_id,app_revision,launch_emulator,allow_auto_update)
         VALUES(?1,?2,?3,?4,?5)",
        params![item.id, app.id, app.updated_at, launch_emulator, allow_auto_update],
    ).map_err(|error| error.to_string())?;
    transaction.commit().map_err(|error| error.to_string())?;
    Ok(item)
}

fn binding(conn: &Connection, id: &str) -> Result<(Options, TrustedDesktopApp), String> {
    let options = conn.query_row(
        "SELECT trusted_app_id,app_revision,launch_emulator,allow_auto_update FROM maa_automation_options WHERE automation_id=?1",
        [id], |row| Ok(Options { trusted_app_id: row.get(0)?, app_revision: row.get(1)?, launch_emulator: row.get(2)?, allow_auto_update: row.get(3)? }),
    ).map_err(|error| format!("MAA 预设绑定不可用：{error}"))?;
    let app = trusted_maa_app(conn, &options.trusted_app_id, None)?;
    if app.updated_at != options.app_revision {
        return Err("MAA 可信应用授权已变化；请重新创建预设确认授权".to_string());
    }
    Ok((options, app))
}

pub fn set_maa_auto_update_impl(state: &AppState, id: &str, enabled: bool) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if enabled {
        let (_, app) = binding(&tx, id)?;
        maa_executable(&app).map_err(executable_error)?;
    }
    let changed = tx
        .execute(
            "UPDATE maa_automation_options SET allow_auto_update=?2 WHERE automation_id=?1
         AND EXISTS (SELECT 1 FROM automations WHERE id=?1 AND executor_kind='maa')",
            params![id, enabled],
        )
        .map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err("找不到此任务的 MAA 授权，请检查任务绑定。".into());
    }
    tx.commit().map_err(|e| e.to_string())
}

pub(super) fn execute(
    state: &AppState,
    automation: &Automation,
    run_id: &str,
    cancelled: &dyn Fn() -> bool,
) -> ScriptRunResult {
    execute_with(
        state,
        automation,
        run_id,
        cancelled,
        &crate::maa_routine::validate_install,
        &crate::maa_routine::run_once_with_update,
    )
}

type Runner<'a> = dyn Fn(
        &str,
        bool,
        &str,
        Duration,
        Option<Duration>,
        &dyn Fn(bool) -> bool,
    ) -> crate::maa_routine::MaaRunResult
    + 'a;

fn execute_with(
    state: &AppState,
    automation: &Automation,
    run_id: &str,
    cancelled: &dyn Fn() -> bool,
    validate: &dyn Fn(&str) -> Result<(), String>,
    runner: &Runner<'_>,
) -> ScriptRunResult {
    let checked = (|| {
        let conn = state.db.lock().map_err(|error| error.to_string())?;
        let (options, app) = binding(&conn, &automation.id)?;
        let slot_start = if options.allow_auto_update {
            Some(
                conn.query_row(
                    "SELECT COALESCE(scheduled_at,started_at) FROM automation_runs
                 WHERE id=?1 AND automation_id=?2 AND status='running'",
                    params![run_id, automation.id],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(|e| format!("无法核对本次 MAA 更新的计划时段：{e}"))?,
            )
        } else {
            None
        };
        Ok((options, app, slot_start))
    })();
    let (options, app, slot_start) = match checked {
        Ok(value) => value,
        Err(error) => return run_error("attention_required", error),
    };
    let executable = match maa_executable(&app)
        .map_err(executable_error)
        .and_then(|path| validate(&path).map(|()| path))
    {
        Ok(path) => path,
        Err(error) => {
            return run_error("failed", format!("MAA 启动前检查失败，未派发队列：{error}"))
        }
    };
    // Pausing the definition only stops future scheduling. Revoking its trusted
    // application grant/revision does request cleanup of this owned invocation.
    #[derive(Clone, Copy, PartialEq)]
    enum Interruption {
        Unavailable,
        Revoked,
        UpdateDisabled,
    }
    let interruption = std::cell::Cell::new(None);
    let must_stop = |updating| {
        let current = state
            .db
            .lock()
            .map_err(|error| error.to_string())
            .and_then(|conn| binding(&conn, &automation.id));
        let reason = match current {
            Ok((bound, current))
                if bound.trusted_app_id == options.trusted_app_id
                    && bound.app_revision == options.app_revision
                    && bound.launch_emulator == options.launch_emulator
                    && current.executable_path == app.executable_path =>
            {
                if updating && (!options.allow_auto_update || !bound.allow_auto_update) {
                    Some(Interruption::UpdateDisabled)
                } else {
                    match maa_executable(&current) {
                        Ok(path) if path == executable => None,
                        Err(error) if updating && temporarily_unavailable(&error) => None,
                        Err(error) if temporarily_unavailable(&error) => {
                            Some(Interruption::Unavailable)
                        }
                        _ => Some(Interruption::Revoked),
                    }
                }
            }
            _ => Some(Interruption::Revoked),
        };
        if reason.is_some() && interruption.get() != Some(Interruption::Revoked) {
            interruption.set(reason);
        }
        interruption.get().is_some() || cancelled()
    };
    let timeout = Duration::from_secs(automation.timeout_seconds);
    let update_window = slot_start.map(|start| {
        let seconds = start
            .saturating_add(DAILY_OWNED_GRACE_SECONDS)
            .saturating_sub(Utc::now().timestamp());
        Duration::from_secs(seconds.clamp(0, DAILY_OWNED_GRACE_SECONDS) as u64).min(timeout)
    });
    let result = runner(
        &executable,
        options.launch_emulator,
        run_id,
        timeout,
        update_window,
        &must_stop,
    );
    if result.status == "cancelled" {
        match interruption.get() {
            Some(Interruption::UpdateDisabled) => {
                return run_error(
                    "cancelled",
                    "本次 MAA 自动更新授权已关闭，未继续派发队列。".into(),
                );
            }
            Some(Interruption::Revoked) => {
                return run_error(
                    "attention_required",
                    "MAA 授权已撤销，已请求清理本次运行；请检查后重新确认授权".into(),
                )
            }
            Some(Interruption::Unavailable) => {
                return run_error(
                    "failed",
                    "MAA 启动前检查失败，未派发队列：已授权的 MAA.exe 暂时不可用，请检查软件更新。"
                        .into(),
                )
            }
            None => {}
        }
    }
    ScriptRunResult {
        status: result.status,
        summary: result.summary,
        exit_code: result.exit_code,
        output: result.output,
        supervisor_input_id: None,
        maa_tasks: result.tasks,
    }
}

fn run_error(status: &'static str, summary: String) -> ScriptRunResult {
    ScriptRunResult {
        status,
        summary,
        exit_code: None,
        output: String::new(),
        supervisor_input_id: None,
        maa_tasks: None,
    }
}

pub(super) fn read_tasks(
    row: &rusqlite::Row<'_>,
    column: usize,
) -> rusqlite::Result<Option<crate::maa_routine::MaaTaskResults>> {
    row.get::<_, Option<String>>(column)?
        .map(|raw| {
            serde_json::from_str(&raw).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    column,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()
}

#[cfg(test)]
mod tests;
