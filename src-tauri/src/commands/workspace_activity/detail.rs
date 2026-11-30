//! Read one workspace delegation and its immutable reviewed Git snapshots.

use crate::agent::supervision::delegation_activity_adapter::{
    select_for_session, DelegationProjection,
};
use crate::AppState;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::{Component, Path};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDelegationDetail {
    delegation_id: String,
    item: DelegationProjection,
    files: Vec<String>,
    handoff_status: Option<String>,
    approval: Option<Approval>,
    previews: Vec<Preview>,
    preview_issue: Option<PreviewIssue>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Approval {
    message_id: String,
    call_id: String,
}
#[derive(Serialize)]
struct Preview {
    path: String,
    before: Option<String>,
    after: Option<String>,
}
#[derive(Serialize)]
struct PreviewIssue {
    path: String,
    reason: PreviewReason,
}
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum PreviewReason {
    TooLarge,
    Binary,
    NonUtf8,
    NotRegular,
    Missing,
    Unavailable,
}
struct Snapshot {
    root: String,
    base: String,
    candidate: String,
}

fn current_approval(
    conn: &Connection,
    session: &str,
    delivery: &str,
) -> Result<Option<Approval>, String> {
    let approval = conn.query_row(
        "SELECT m.id, COALESCE(s.call_id,s.id) FROM task_runs r
         JOIN messages m ON m.id=r.message_id AND m.session_id=r.session_id AND m.role='assistant'
         JOIN agent_steps s ON s.created_at=m.created_at AND s.session_id=m.session_id
         WHERE r.session_id=?1 AND r.status='awaiting_confirmation' AND r.confirmation_state='pending'
           AND r.resumable=1 AND s.tool_name='materialize_delegated_change' AND s.success!=1
           AND CASE WHEN json_valid(s.tool_input) THEN json_extract(s.tool_input,'$.delivery_id') END=?2
           AND (s.tool_output GLOB 'Confirmation required*' OR s.tool_output GLOB 'Error: Confirmation required*')
         ORDER BY m.created_at DESC, s.rowid DESC LIMIT 1",
        params![session, delivery],
        |r| Ok(Approval {
            message_id: r.get(0)?,
            call_id: r.get(1)?,
        }),
    ).optional().map_err(|e| e.to_string())?;
    if let Some(a) = &approval {
        if crate::commands::message::task_has_unknown_result(conn, session, &a.message_id)? {
            return Ok(None);
        }
    }
    Ok(approval)
}

fn read_detail(
    conn: &Connection,
    workspace: &str,
    session: &str,
    id: &str,
) -> Result<(WorkspaceDelegationDetail, Option<Snapshot>), String> {
    if super::selected_session(conn, workspace)? != session {
        return Err("工作区对话已切换。".into());
    }
    let item = select_for_session(conn, session, Some(id), None, 1)?
        .delegations
        .into_iter()
        .next()
        .ok_or("该委派不在当前对话中。")?;
    let mut detail = WorkspaceDelegationDetail {
        delegation_id: id.into(),
        item,
        files: vec![],
        handoff_status: None,
        approval: None,
        previews: vec![],
        preview_issue: None,
    };
    let row = conn.query_row(
        "SELECT dl.id,h.status,ar.changed_paths_json,ar.allowed_relative_paths_json,ar.base_commit,ar.commit_sha,
                (SELECT path FROM projects WHERE id=?2 AND kind='project' AND directory_confirmed=1)
         FROM delegation_deliveries dl LEFT JOIN delegation_change_handoffs h ON h.delivery_id=dl.id AND h.implementation_attempt_id=dl.attempt_id
         LEFT JOIN delegation_review_artifacts ar ON ar.id=h.artifact_id AND ar.implementation_attempt_id=h.implementation_attempt_id
            AND ar.work_package_id=h.work_package_id AND ar.verdict='passed' AND ar.reviewed_commit_sha=ar.commit_sha AND ar.reviewed_diff_hash=ar.diff_hash
         WHERE dl.delegation_id=?1 AND dl.attempt_id=(SELECT id FROM delegation_attempts WHERE delegation_id=?1 ORDER BY attempt_number DESC LIMIT 1)
         ORDER BY dl.created_at DESC, dl.delivery_version DESC LIMIT 1",
        params![id, workspace],
        |r| Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, Option<String>>(6)?,
        )),
    ).optional().map_err(|e| e.to_string())?;
    let Some((delivery, status, changed, allowed, base, candidate, root)) = row else {
        return Ok((detail, None));
    };
    if matches!(status.as_deref(), Some("ready" | "confirmation_pending")) {
        detail.approval = current_approval(conn, session, &delivery)?;
    }
    detail.handoff_status = status;
    if let (Some(changed), Some(allowed)) = (changed, allowed) {
        let paths: Vec<String> =
            serde_json::from_str(&changed).map_err(|_| "改动清单无法读取。")?;
        let allowed: Vec<String> =
            serde_json::from_str(&allowed).map_err(|_| "授权文件清单无法读取。")?;
        detail.files = paths
            .into_iter()
            .filter(|p| {
                !p.is_empty()
                    && !p.contains(['\0', '\r', '\n', '\\', ':'])
                    && Path::new(p)
                        .components()
                        .all(|c| matches!(c, Component::Normal(_)))
                    && allowed.contains(p)
            })
            .collect();
    }
    let snapshot = match (root, base, candidate) {
        (Some(root), Some(base), Some(candidate))
            if !root.is_empty() && valid_oid(&base) && valid_oid(&candidate) =>
        {
            Some(Snapshot {
                root,
                base,
                candidate,
            })
        }
        _ => None,
    };
    Ok((detail, snapshot))
}
fn valid_oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn git(root: &str, args: &[&str]) -> Option<Vec<u8>> {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = cmd
        .current_dir(root)
        .env("GIT_NO_LAZY_FETCH", "1")
        .args(["--no-replace-objects", "--literal-pathspecs"])
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}
// Git object reads do not follow symlinks, read a dirty checkout or invoke diff drivers.
fn read_blob(root: &str, commit: &str, path: &str) -> Result<Option<String>, PreviewReason> {
    use PreviewReason::*;
    let entry = git(root, &["ls-tree", "-l", "-z", commit, "--", path]).ok_or(Unavailable)?;
    if entry.is_empty() {
        return Ok(None);
    }
    let (meta, found) = std::str::from_utf8(&entry)
        .map_err(|_| Unavailable)?
        .strip_suffix('\0')
        .and_then(|entry| entry.split_once('\t'))
        .ok_or(Unavailable)?;
    let parts: Vec<_> = meta.split_ascii_whitespace().collect();
    if found != path || parts.len() != 4 || !valid_oid(parts[2]) {
        return Err(Unavailable);
    }
    if !matches!(parts[0], "100644" | "100755") || parts[1] != "blob" {
        return Err(NotRegular);
    }
    if parts[3].parse::<usize>().map_err(|_| Unavailable)? > 32 * 1024 {
        return Err(TooLarge);
    }
    let bytes = git(root, &["cat-file", "blob", parts[2]]).ok_or(Unavailable)?;
    if bytes.contains(&0) {
        return Err(Binary);
    }
    String::from_utf8(bytes).map(Some).map_err(|_| NonUtf8)
}

impl Snapshot {
    fn read_file(&self, path: &str) -> Result<Preview, PreviewReason> {
        let before = read_blob(&self.root, &self.base, path)?;
        let after = read_blob(&self.root, &self.candidate, path)?;
        if before.is_none() && after.is_none() {
            return Err(PreviewReason::Missing);
        }
        Ok(Preview {
            path: path.into(),
            before,
            after,
        })
    }
}
pub(crate) fn get_workspace_delegation_detail_impl(
    db: &std::sync::Mutex<Connection>,
    workspace: &str,
    session: &str,
    id: &str,
    preview_path: Option<&str>,
) -> Result<WorkspaceDelegationDetail, String> {
    let (mut detail, snapshot) = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        read_detail(&conn, workspace, session, id)?
    };
    let path = match preview_path {
        Some(path) if !detail.files.iter().any(|p| p == path) => {
            return Err("该文件不在本次审校的改动清单中。".into())
        }
        Some(path) => Some(path),
        None => detail.files.first().map(String::as_str),
    };
    if let Some(path) = path {
        match snapshot
            .as_ref()
            .ok_or(PreviewReason::Unavailable)
            .and_then(|s| s.read_file(path))
        {
            Ok(preview) => detail.previews.push(preview),
            Err(reason) => {
                detail.preview_issue = Some(PreviewIssue {
                    path: path.into(),
                    reason,
                })
            }
        }
    }
    Ok(detail)
}
#[tauri::command]
pub async fn get_workspace_delegation_detail(
    state: tauri::State<'_, AppState>,
    workspace_id: String,
    session_id: String,
    delegation_id: String,
    preview_path: Option<String>,
) -> Result<WorkspaceDelegationDetail, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        get_workspace_delegation_detail_impl(
            &db,
            &workspace_id,
            &session_id,
            &delegation_id,
            preview_path.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_git_blobs_distinguish_size_format_type_and_missing_objects() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let root = dir.to_str().unwrap();
        let command = |args: &[&str]| String::from_utf8(git(root, args).unwrap()).unwrap();
        command(&["init", "--quiet"]);
        command(&["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join("large"), vec![b'a'; 32 * 1024 + 1]).unwrap();
        std::fs::write(dir.join("binary"), [b'a', 0]).unwrap();
        std::fs::write(dir.join("encoded"), [0xff, b'!']).unwrap();
        std::fs::write(dir.join("target"), "private content").unwrap();
        command(&["add", "--", "large", "binary", "encoded", "target"]);
        let blob = command(&["rev-parse", ":target"]);
        // A Git symlink, even on a Windows host without native symlink rights.
        command(&[
            "update-index",
            "--add",
            "--cacheinfo",
            "120000",
            blob.trim(),
            "link",
        ]);
        let tree = command(&["write-tree"]);
        let snapshot = Snapshot {
            root: root.into(),
            base: tree.trim().into(),
            candidate: tree.trim().into(),
        };
        for (path, expected) in [
            ("large", PreviewReason::TooLarge),
            ("binary", PreviewReason::Binary),
            ("encoded", PreviewReason::NonUtf8),
            ("link", PreviewReason::NotRegular),
            ("missing", PreviewReason::Missing),
        ] {
            assert_eq!(snapshot.read_file(path).err(), Some(expected), "{path}");
        }
        assert_eq!(
            read_blob(root, &"0".repeat(40), "target"),
            Err(PreviewReason::Unavailable)
        );
    }
}
