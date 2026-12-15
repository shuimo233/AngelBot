//! User-selected, no-clobber exports of durable replies and session files.
//! Neither native picker grants the Agent access to the chosen directory.

use std::{io::Write, path::Path};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;

const MAX_REPLY_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
const FILE_TOO_LARGE: &str = "文件超过 16 MiB，请通过文件管理器复制。";
const MAX_PNG_EDGE: u32 = 8192;
const MAX_PNG_PIXELS: u64 = 16 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ReplyExportOutcome {
    Cancelled,
    Saved { name: String, bytes: usize },
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReplyExportError {
    ReplyUnavailable,
    ReplyTooLarge,
    InvalidDestination,
    FileExists,
    SaveFailed,
}

fn reply_snapshot(
    conn: &Connection,
    session_id: &str,
    message_id: &str,
) -> Result<String, ReplyExportError> {
    // Do not allocate oversized text, hydrate private transcripts, or export
    // provisional replies, tool rows, deleted messages or another session.
    let content: Option<Option<String>> = conn
        .query_row(
            "SELECT CASE WHEN length(CAST(content AS BLOB)) <= ?3 THEN content END
             FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant'
             AND is_provisional=0",
            params![message_id, session_id, MAX_REPLY_BYTES as i64],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| ReplyExportError::ReplyUnavailable)?;
    match content {
        None => Err(ReplyExportError::ReplyUnavailable),
        Some(None) => Err(ReplyExportError::ReplyTooLarge),
        Some(Some(text)) if text.trim().is_empty() => Err(ReplyExportError::ReplyUnavailable),
        Some(Some(text)) => Ok(text),
    }
}

fn persist_reply(text: &str, destination: &Path) -> Result<ReplyExportOutcome, ReplyExportError> {
    if !destination
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("md") || extension.eq_ignore_ascii_case("txt")
        })
    {
        return Err(ReplyExportError::InvalidDestination);
    }
    persist_file(text.as_bytes(), destination)
}

fn persist_file(bytes: &[u8], destination: &Path) -> Result<ReplyExportOutcome, ReplyExportError> {
    let name = destination
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.chars().any(|c| {
                c.is_control()
                    || matches!(c, ':' | '/' | '\\' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
                && !name.ends_with([' ', '.'])
        })
        .ok_or(ReplyExportError::InvalidDestination)?;
    if !destination.is_absolute() {
        return Err(ReplyExportError::InvalidDestination);
    }
    let parent = destination
        .parent()
        .ok_or(ReplyExportError::InvalidDestination)?;
    let mut temporary = tempfile::Builder::new()
        .prefix(".angelbot-reply-")
        .tempfile_in(parent)
        .map_err(|_| ReplyExportError::SaveFailed)?;
    temporary
        .write_all(bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|_| ReplyExportError::SaveFailed)?;
    // Atomic no-clobber publication, including when another writer creates the
    // destination after the picker closes. Errors drop the temporary file.
    temporary.persist_noclobber(destination).map_err(|error| {
        if error.error.kind() == std::io::ErrorKind::AlreadyExists {
            ReplyExportError::FileExists
        } else {
            ReplyExportError::SaveFailed
        }
    })?;
    Ok(ReplyExportOutcome::Saved {
        name: name.to_owned(),
        bytes: bytes.len(),
    })
}

/// A bounded binary snapshot permits exporting downloaded files too, without
/// rendering them as text or giving model-supplied paths authority outside the
/// active session. The native picker is the only destination authority.
pub(crate) fn session_file_snapshot(
    state: &crate::AppState,
    session_id: &str,
    path: &str,
) -> Result<(String, Vec<u8>), String> {
    use std::io::Read;
    let root = super::file::resolve_work_dir(state, Some(session_id))?;
    let source = super::file::resolve_and_validate(&root, Path::new(path), true)
        .map_err(|error| error.to_string())?;
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "无法另存该文件。".to_owned())?
        .to_owned();
    let file = std::fs::File::open(&source).map_err(|error| error.to_string())?;
    if !file
        .metadata()
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("只能另存文件，不能另存目录。".to_owned());
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err(FILE_TOO_LARGE.to_owned());
    }
    Ok((name, bytes))
}

/// Display-only snapshot from a user-selected workspace entry.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPng {
    data_url: String,
    width: u32,
    height: u32,
}

fn visible_png_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && part.trim() == part)
        && !path.chars().any(|c| {
            c.is_control()
                || matches!(c, ':' | '\\' | '\u{061c}' | '\u{200b}'..='\u{200f}' |
                    '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
}

pub(crate) fn read_session_png_impl(
    state: &crate::AppState,
    session_id: &str,
    path: &str,
) -> Result<SessionPng, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    if !visible_png_path(path) {
        return Err("仅支持当前工作区中可见的 PNG 相对路径。".into());
    }
    let (name, bytes) = session_file_snapshot(state, session_id, path).map_err(|error| {
        if error == FILE_TOO_LARGE {
            "图片超过 16 MiB，无法预览。"
        } else {
            // File errors may include the absolute workspace path.
            "无法读取当前会话的图片，请检查文件是否存在及工作区访问权限。"
        }
    })?;
    if !visible_png_path(&name) {
        return Err("该路径指向的文件不支持 PNG 预览。".into());
    }
    let (width, height) =
        crate::bounded_png::validate(&bytes, MAX_FILE_BYTES, MAX_PNG_EDGE, MAX_PNG_PIXELS)
            .map_err(|_| "请使用有效的静态 PNG，单边不超过 8192 像素，总像素不超过 16777216。")?;
    let mut data_url = String::from("data:image/png;base64,");
    STANDARD.encode_string(&bytes, &mut data_url);
    Ok(SessionPng {
        data_url,
        width,
        height,
    })
}

#[tauri::command]
pub async fn read_session_png(
    app: tauri::AppHandle,
    session_id: String,
    path: String,
) -> Result<SessionPng, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        read_session_png_impl(&app.state::<crate::AppState>(), &session_id, &path)
    })
    .await
    .map_err(|_| "图片预览暂不可用。".to_owned())?
}

#[tauri::command]
pub async fn save_session_file(
    state: tauri::State<'_, crate::AppState>,
    window: tauri::Window,
    session_id: String,
    path: String,
) -> Result<ReplyExportOutcome, String> {
    let (name, bytes) = session_file_snapshot(&state, &session_id, &path)?;
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("文件另存为（仅新建文件，不覆盖已有文件）")
        .set_file_name(name)
        .save_file(move |destination| {
            let _ = send.send(destination);
        });
    let Some(destination) = receive.await.map_err(|_| "另存窗口未返回结果。")? else {
        return Ok(ReplyExportOutcome::Cancelled);
    };
    let destination = destination.into_path().map_err(|_| "另存位置无效。")?;
    tauri::async_runtime::spawn_blocking(move || persist_file(&bytes, &destination))
        .await
        .map_err(|_| "无法确认保存结果，请检查所选位置，不要自动重试。")?
        .map_err(|error| match error {
            ReplyExportError::FileExists => "目标文件已存在，未覆盖；请选择新名称。".to_owned(),
            _ => "无法确认保存结果，请检查所选位置；原文件未改变。".to_owned(),
        })
}

#[tauri::command]
pub async fn save_message_reply(
    state: tauri::State<'_, crate::AppState>,
    window: tauri::Window,
    session_id: String,
    message_id: String,
) -> Result<ReplyExportOutcome, ReplyExportError> {
    let text = {
        let conn = state
            .db
            .lock()
            .map_err(|_| ReplyExportError::ReplyUnavailable)?;
        reply_snapshot(&conn, &session_id, &message_id)?
    };
    // Paths and text are not supplied by the frontend or a model. The native
    // picker is the user's authority for this one new output file only.
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("保存回复（仅新建文件，不覆盖已有文件）")
        .set_file_name(format!(
            "AngelBot-{}.md",
            chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")
        ))
        .add_filter("Markdown / 文本", &["md", "txt"])
        .save_file(move |destination| {
            let _ = send.send(destination);
        });
    let Some(destination) = receive.await.map_err(|_| ReplyExportError::SaveFailed)? else {
        return Ok(ReplyExportOutcome::Cancelled);
    };
    let destination = destination
        .into_path()
        .map_err(|_| ReplyExportError::InvalidDestination)?;
    tauri::async_runtime::spawn_blocking(move || persist_reply(&text, &destination))
        .await
        .map_err(|_| ReplyExportError::SaveFailed)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_png_preview_is_bounded_and_stays_in_the_selected_root() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use std::fs;

        fn image(width: u32) -> Vec<u8> {
            let mut bytes = Vec::new();
            let mut encoder = png::Encoder::new(&mut bytes, width, 1);
            encoder.set_color(png::ColorType::Grayscale);
            encoder.set_depth(png::BitDepth::Eight);
            encoder
                .write_header()
                .unwrap()
                .write_image_data(&vec![42; width as usize])
                .unwrap();
            bytes
        }

        let state = crate::tests::test_app_state();
        let temp = tempfile::tempdir().unwrap();
        let selected = temp.path().join("personal");
        let other = temp.path().join("outside");
        fs::create_dir_all(selected.join("图表")).unwrap();
        fs::create_dir(&other).unwrap();
        let bytes = image(2);
        let path = "图表/结果.PNG";
        fs::write(selected.join(path), &bytes).unwrap();
        fs::write(other.join("other.png"), &bytes).unwrap();
        fs::write(selected.join("fake.png"), b"<svg></svg>").unwrap();
        fs::write(selected.join("wrong.bin"), &bytes).unwrap();
        fs::write(selected.join("wide.png"), image(MAX_PNG_EDGE + 1)).unwrap();
        fs::File::create(selected.join("large.png"))
            .unwrap()
            .set_len(MAX_FILE_BYTES as u64 + 1)
            .unwrap();
        crate::tests::create_test_directory_link(&selected.join("redirect"), &other);
        {
            let conn = state.db.lock().unwrap();
            crate::db::migrate(&conn).unwrap();
            conn.execute(
                "INSERT INTO sessions(id,title,created_at,updated_at,work_dir)
                 VALUES('selected','',1,1,?1),('other','',1,1,?2)",
                params![selected.to_str().unwrap(), other.to_str().unwrap()],
            )
            .unwrap();
        }
        let read = |session: &str, path: &str| read_session_png_impl(&state, session, path);
        let preview = read("selected", path).unwrap();
        assert_eq!((preview.width, preview.height), (2, 1));
        assert_eq!(
            preview.data_url,
            format!("data:image/png;base64,{}", STANDARD.encode(bytes))
        );
        #[cfg(debug_assertions)]
        {
            let result = crate::handle_dev_command(
                "read_session_png",
                &serde_json::json!({
                    "sessionId": "selected", "path": path
                }),
                &state,
            );
            assert_eq!(result["ok"], true);
            assert_eq!(result["data"]["dataUrl"], preview.data_url);
        }
        for bad in ["fake.png", "wrong.bin", "wide.png", "redirect/other.png"] {
            assert!(read("selected", bad).is_err(), "{bad}");
        }
        let absolute = selected.join(path);
        for bad in [
            "../outside/other.png",
            ".hidden/secret.png",
            "https://example.invalid/p.png",
            "图表/../图表/结果.PNG",
            "图表/结\u{202e}果.png",
            absolute.to_str().unwrap(),
        ] {
            assert!(!visible_png_path(bad), "{bad}");
            assert!(read("selected", bad).is_err(), "{bad}");
        }
        assert!(read("missing", path).is_err());
        let missing = read("other", path).err().unwrap();
        assert!(!missing.contains(temp.path().to_str().unwrap()));
        assert!(read("selected", "large.png")
            .err()
            .unwrap()
            .contains("16 MiB"));
    }

    #[test]
    fn only_visible_bounded_assistant_text_can_be_selected() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('session','test',1,1)",
            [],
        )
        .unwrap();
        for (id, role, text, provisional) in [
            ("visible", "assistant", "# 清单\r\n事项\n", 0),
            ("user", "user", "private user", 0),
            ("tool", "tool", "private tool", 0),
            ("hidden", "assistant", "private provisional", 1),
            ("deleted", "assistant", "deleted", 0),
            ("empty", "assistant", " \n\t", 0),
        ] {
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,created_at,is_provisional) VALUES (?1,'session',?2,?3,1,?4)",
                params![id, role, text, provisional],
            )
            .unwrap();
        }
        conn.execute("DELETE FROM messages WHERE id='deleted'", [])
            .unwrap();
        assert_eq!(
            reply_snapshot(&conn, "session", "visible").unwrap(),
            "# 清单\r\n事项\n"
        );
        for (session, id) in [
            ("other", "visible"),
            ("session", "missing"),
            ("session", "user"),
            ("session", "tool"),
            ("session", "hidden"),
            ("session", "deleted"),
            ("session", "empty"),
        ] {
            assert_eq!(
                reply_snapshot(&conn, session, id),
                Err(ReplyExportError::ReplyUnavailable)
            );
        }
        conn.execute(
            "UPDATE messages SET content=?1 WHERE id='visible'",
            ["中".repeat(MAX_REPLY_BYTES / 3 + 1)],
        )
        .unwrap();
        assert_eq!(
            reply_snapshot(&conn, "session", "visible"),
            Err(ReplyExportError::ReplyTooLarge)
        );
        conn.execute(
            "UPDATE messages SET content=?1 WHERE id='visible'",
            ["a".repeat(MAX_REPLY_BYTES)],
        )
        .unwrap();
        assert_eq!(
            reply_snapshot(&conn, "session", "visible").unwrap().len(),
            MAX_REPLY_BYTES
        );
        assert_eq!(
            serde_json::to_string(&ReplyExportError::ReplyUnavailable).unwrap(),
            "\"REPLY_UNAVAILABLE\""
        );
        assert_eq!(
            serde_json::to_string(&ReplyExportOutcome::Cancelled).unwrap(),
            "{\"status\":\"cancelled\"}"
        );
    }

    #[test]
    fn export_is_exact_atomic_and_never_replaces_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let text = "# 清单\r\n- 事项 <not executable>\n";
        for name in ["reply.md", "清单.TXT"] {
            let path = dir.path().join(name);
            let saved = persist_reply(text, &path).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes());
            assert_eq!(
                saved,
                ReplyExportOutcome::Saved {
                    name: name.into(),
                    bytes: text.len()
                }
            );
            assert!(!serde_json::to_string(&saved)
                .unwrap()
                .contains(&dir.path().to_string_lossy().to_string()));
            assert_eq!(
                persist_reply("replacement", &path),
                Err(ReplyExportError::FileExists)
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        for path in [
            Path::new("relative.md").to_path_buf(),
            dir.path().join("run.ps1"),
            dir.path().join("reply.txt:stream.md"),
            dir.path().join("bad\n.md"),
            dir.path().join("bad\u{202e}.md"),
            dir.path().join("no-extension"),
        ] {
            assert_eq!(
                persist_reply(text, &path),
                Err(ReplyExportError::InvalidDestination)
            );
            if path.is_absolute() {
                assert!(!path.exists());
            }
        }
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let target = dir.path().join("race.md");
        let workers: Vec<_> = ["first", "second"]
            .into_iter()
            .map(|text| {
                let barrier = barrier.clone();
                let target = target.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    persist_reply(text, &target)
                })
            })
            .collect();
        let results: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == Err(ReplyExportError::FileExists))
                .count(),
            1
        );
        assert!(["first", "second"].contains(&std::fs::read_to_string(target).unwrap().as_str()));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
        let binary = [0, 255, 1, 128];
        let binary_path = dir.path().join("download.bin");
        assert!(persist_file(&binary, &binary_path).is_ok());
        assert_eq!(std::fs::read(&binary_path).unwrap(), binary);
        assert_eq!(
            persist_file(b"replacement", &binary_path),
            Err(ReplyExportError::FileExists)
        );
    }
}
