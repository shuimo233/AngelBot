//! Prevent broad automatic rewrites from discarding lines added since delivery.
//! The on-disk document stays authoritative. History is used only for comparison.
use super::{read_file_snapshot_core, replace_unique_excerpt};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub(super) struct DeliveryHistory {
    db: Arc<Mutex<Connection>>,
    session: String,
}

impl DeliveryHistory {
    pub(super) fn new(db: Arc<Mutex<Connection>>, session: String) -> Self {
        Self { db, session }
    }

    // seq restarts on each turn. Replay only successful file operations in
    // insertion order, never a model summary or a partial read as the baseline.
    fn delivered(&self, root: &Path, path: &str) -> Result<Option<String>, String> {
        let history = {
            let conn = self.db.lock().map_err(|_| "无法核对交付历史")?;
            let mut statement = conn
                .prepare(
                    "SELECT tool_name, tool_input FROM agent_steps
                 WHERE session_id = ?1 AND success = 1 AND tool_name IN ('write_file','edit_file')
                 ORDER BY rowid DESC LIMIT 64",
                )
                .map_err(|_| "无法读取交付历史")?;
            let mut rows = statement
                .query([&self.session])
                .map_err(|_| "无法查询交付历史")?;
            let mut history = Vec::new();
            while let Some(row) = rows.next().map_err(|_| "无法读取交付记录")? {
                let Ok(input) = row.get::<_, String>(1) else {
                    continue;
                };
                let Ok(args) = serde_json::from_str::<Value>(&input) else {
                    continue;
                };
                let Some(name) = args["path"].as_str() else {
                    continue;
                };
                if !same_path(root, name, path) {
                    continue;
                }
                let created = row.get::<_, String>(0).ok().as_deref() == Some("write_file");
                history.push(args);
                if created {
                    break;
                }
            }
            history
        };
        let mut ops = history.into_iter().rev();
        let Some(mut text) = ops
            .next()
            .and_then(|args| args["content"].as_str().map(str::to_owned))
        else {
            return Ok(None);
        };
        for args in ops {
            if let (Some(old), Some(new)) =
                (args["old_string"].as_str(), args["new_string"].as_str())
            {
                if !old.is_empty() {
                    // An edit anchored in an external addition may not replay.
                    // Keep the last known text; never write a reconstructed copy.
                    let _ = replace_unique_excerpt(&mut text, old, new);
                }
            }
        }
        Ok(Some(text))
    }

    pub(super) fn would_drop_changes(
        &self,
        root: &Path,
        path: &str,
        current: Option<&str>,
        next: &str,
    ) -> Result<bool, String> {
        let Some(base) = self.delivered(root, path)? else {
            return Ok(false);
        };
        let snapshot;
        let current = if let Some(current) = current {
            current
        } else {
            let resolved =
                crate::commands::file::resolve_and_validate(root, Path::new(path), false)
                    .map_err(|e| e.to_string())?;
            if !resolved.try_exists().map_err(|e| e.to_string())? {
                return Ok(false);
            }
            snapshot = read_file_snapshot_core(root, path)?;
            &snapshot.content
        };
        Ok(drops_additions(&base, current, next))
    }
}

pub(crate) fn same_path(root: &Path, a: &str, b: &str) -> bool {
    // The previous delivery can use a relative name while a retry uses the
    // resolvedPath returned by read_file. Never open a path from history.
    let normalized = |s: &str| {
        let joined = root.join(s.trim());
        let display = crate::commands::file::display_work_dir(&joined);
        let mut path = std::path::PathBuf::new();
        for part in Path::new(&display).components() {
            match part {
                std::path::Component::CurDir => (),
                std::path::Component::ParentDir => {
                    path.pop();
                }
                _ => path.push(part),
            }
        }
        path
    };
    let a = normalized(a);
    let b = normalized(b);
    a == b || (cfg!(windows) && a.as_os_str().eq_ignore_ascii_case(b.as_os_str()))
}

fn drops_additions(base: &str, current: &str, next: &str) -> bool {
    if base == current {
        return false;
    }
    // Compare counts, not just membership. Duplicate notes and CRLF must survive.
    let mut counts = HashMap::new();
    for (index, text) in [base, current, next].into_iter().enumerate() {
        for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
            counts.entry(line).or_insert([0usize; 3])[index] += 1;
        }
    }
    counts
        .values()
        .any(|[old, now, proposed]| now > old && proposed < now)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compare_line_counts_without_normalizing_away_user_content() {
        let base = "一\n二\n";
        assert!(!drops_additions(base, "一\r\n二\r\n", "新内容"));
        assert!(drops_additions(base, "一\n二\n二\n", base));
        assert!(drops_additions(base, "一\n改写\n", base));
        assert!(!drops_additions(base, "一\n改写\n", "新内容\n改写\n"));
    }
}
