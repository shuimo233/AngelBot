//! Tests for all tool handlers: file, memory, goal, constraint, verify, think.
#[cfg(test)]
mod tests {
    use crate::agent::extensions::constraint::{CheckConstraintHandler, ExtractConstraintsHandler};
    use crate::agent::extensions::memory::{
        ForgetMemoryHandler, RecallMemoriesHandler, RememberFactHandler, UpdateMemoryHandler,
    };
    use crate::agent::handlers::*;
    use crate::agent::tool::{ToolCall, ToolHandler};
    use crate::agent::ToolRegistry;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    fn db() -> (rusqlite::Connection, Arc<Mutex<rusqlite::Connection>>) {
        // Register sqlite-vec globally
        #[cfg(not(test))]
        unsafe {
            crate::vector_store::load_extension_globally();
        }
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            PRAGMA foreign_keys = OFF;
            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY, scope TEXT, category TEXT, content TEXT,
                importance INTEGER DEFAULT 5, source TEXT DEFAULT 'test',
                frequency INTEGER DEFAULT 0, is_permanent INTEGER DEFAULT 0,
                forget_stage TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER,
                priority TEXT DEFAULT 'fact', deleted INTEGER DEFAULT 0,
                superseded_by TEXT
            );
            CREATE TABLE IF NOT EXISTS agent_goals (
                id TEXT PRIMARY KEY, session_id TEXT, goal_text TEXT,
                status TEXT DEFAULT 'pending', progress_pct INTEGER DEFAULT 0,
                parent_goal_id TEXT, summary TEXT, created_at INTEGER, completed_at INTEGER
            );
        ",
        )
        .unwrap();
        let arc = Arc::new(Mutex::new(conn));
        (rusqlite::Connection::open_in_memory().unwrap(), arc) // second conn doesn't matter
    }

    // ─── File handlers ──────────────────────────────────────────────────────

    #[test]
    fn test_read_file_handler_invalid_args() {
        let h = ReadFileHandler::new();
        let result = h.execute(&serde_json::json!({"bad": "args"}), Path::new("."));
        assert!(!result.success);
        assert!(result.content.contains("参数"));
    }

    #[test]
    fn read_file_windows_preserve_unicode_provenance_and_legacy_output() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.txt");
        let text = format!("{}尾部标记", "中🪶\n\"\\\u{0000}".repeat(1800));
        std::fs::write(&path, &text).unwrap();
        let h = ReadFileHandler::new();
        let legacy = h.execute(&serde_json::json!({"path":"notes.txt"}), dir.path());
        assert!(legacy.success, "{}", legacy.content);
        let full: serde_json::Value = serde_json::from_str(&legacy.content).unwrap();
        assert_eq!(full["content"], text);
        assert_eq!(full.as_object().unwrap().len(), 2);
        let tail = h.execute(
            &serde_json::json!({"path":"notes.txt","tail":true,"limit":2000}),
            dir.path(),
        );
        assert!(tail.success, "{}", tail.content);
        assert!(tail.content.starts_with("{\"resolvedPath\":"));
        assert!(tail.content.len() <= crate::agent::tool_context::MAX_VIEW_BYTES);
        let end: serde_json::Value = serde_json::from_str(&tail.content).unwrap();
        assert_eq!(end["resolvedPath"], full["resolvedPath"]);
        assert!(end["content"].as_str().unwrap().ends_with("尾部标记"));
        assert_eq!(end["complete"], false);
        assert_eq!(end["omitted_before"], true);
        assert_eq!(end["has_more"], false);
        assert!(end["next_offset"].is_null());
        assert_eq!(
            end["offset"].as_u64().unwrap() as usize
                + end["content"].as_str().unwrap().chars().count(),
            text.chars().count()
        );
        let page = h.execute(
            &serde_json::json!({"path":"notes.txt","offset":1,"limit":2}),
            dir.path(),
        );
        let page: serde_json::Value = serde_json::from_str(&page.content).unwrap();
        assert_eq!(page["content"], "🪶\n");
        assert_eq!(page["next_offset"], 3);
        let mut restored = String::new();
        let mut offset = 0;
        loop {
            let page = h.execute(
                &serde_json::json!({"path":"notes.txt","offset":offset,"limit":2000}),
                dir.path(),
            );
            assert!(page.success, "{}", page.content);
            assert!(page.content.len() <= crate::agent::tool_context::MAX_VIEW_BYTES);
            let page: serde_json::Value = serde_json::from_str(&page.content).unwrap();
            restored.push_str(page["content"].as_str().unwrap());
            let Some(next) = page["next_offset"].as_u64() else {
                break;
            };
            assert!(next > offset);
            offset = next;
        }
        assert_eq!(restored, text);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let schema = crate::agent::tool::schemas::read_file();
        assert_eq!(schema["properties"]["offset"]["minimum"], 0);
        assert_eq!(schema["properties"]["limit"]["maximum"], 2000);
        assert_eq!(schema["required"], serde_json::json!(["path"]));
        println!(
            "FILE_WINDOW_BYTES full={} tail={}",
            legacy.content.len(),
            tail.content.len()
        );
    }

    #[test]
    fn read_file_windows_reject_invalid_options_and_keep_office_limitations() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("notes.txt"), "short").unwrap();
        let h = ReadFileHandler::new();
        for args in [
            serde_json::json!({"path":"notes.txt","limit":0}),
            serde_json::json!({"path":"notes.txt","limit":2001}),
            serde_json::json!({"path":"notes.txt","offset":-1}),
            serde_json::json!({"path":"notes.txt","offset":6}),
            serde_json::json!({"path":"notes.txt","tail":true,"offset":1}),
            serde_json::json!({"path":"notes.txt","tail":"true"}),
            serde_json::json!({"path":"notes.txt","line":1}),
        ] {
            assert!(!h.execute(&args, dir.path()).success, "{args}");
        }
        let complete = h.execute(
            &serde_json::json!({"path":"notes.txt","limit":2000}),
            dir.path(),
        );
        let complete: serde_json::Value = serde_json::from_str(&complete.content).unwrap();
        assert_eq!(complete["complete"], true);
        assert_eq!(complete["content"], "short");
        let package = crate::document_text::package_fixture(&[
            (
                "[Content_Types].xml",
                r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#,
            ),
            (
                "word/document.xml",
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Office body</w:t></w:r></w:p></w:body></w:document>"#,
            ),
        ]);
        std::fs::write(dir.path().join("notes.DOCX"), &package).unwrap();
        let legacy = h.execute(&serde_json::json!({"path":"notes.DOCX"}), dir.path());
        assert!(legacy.success, "{}", legacy.content);
        let full: serde_json::Value = serde_json::from_str(&legacy.content).unwrap();
        assert!(full["content"]
            .as_str()
            .unwrap()
            .starts_with(crate::document_text::DOCX_NOTICE));
        let window = h.execute(
            &serde_json::json!({"path":"notes.DOCX","tail":true}),
            dir.path(),
        );
        assert!(!window.success);
        assert!(window.content.contains("文档文字快照暂不支持局部参数"));
        assert!(!window.content.contains("Office body"));
        assert_eq!(
            std::fs::read(dir.path().join("notes.DOCX")).unwrap(),
            package
        );
    }

    #[test]
    fn edit_rejects_ambiguous_overlapping_and_stale_excerpts_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.md");
        for (original, old, reason) in [
            ("上午待办\n下午待办", "待办", "匹配多处"),
            ("哈哈哈", "哈哈", "匹配多处"),
            ("A\nB\nA\r\nB", "A\nB", "匹配多处"),
            ("手改后", "旧内容", "未找到"),
            ("保留", "", "不能为空"),
        ] {
            std::fs::write(&path, original).unwrap();
            let result = EditFileHandler::default().execute(
                &serde_json::json!({"path":"notes.md","old_string":old,"new_string":"改"}),
                dir.path(),
            );
            assert!(
                !result.success && result.content.contains(reason),
                "{}",
                result.content
            );
            assert_eq!(std::fs::read(&path).unwrap(), original.as_bytes());
        }
    }

    #[test]
    fn edit_preserves_local_line_endings_indentation_and_unrelated_manual_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes.md");
        for (original, old, new, expected) in [
            (
                "\u{feff}手改  \r\n\r\n\t甲\r\n\t乙\r\n不动\n",
                "\t甲\n\t乙",
                "\t甲\n\t新\r\n\t丙",
                "\u{feff}手改  \r\n\r\n\t甲\r\n\t新\r\n\t丙\r\n不动\n",
            ),
            ("A\r\n待办", "待办", "完成\n下一项", "A\r\n完成\r\n下一项"),
            ("A\nB\n", "A\r\nB", "C\r\nD", "C\nD\n"),
            ("保留\r\n删\r\n尾", "\n删\n", "\n", "保留\r\n尾"),
            ("上午待办\n下午待办", "上午待办\n", "", "下午待办"),
        ] {
            std::fs::write(&path, original).unwrap();
            let result = EditFileHandler::default().execute(
                &serde_json::json!({"path":"notes.md","old_string":old,"new_string":new}),
                dir.path(),
            );
            assert!(result.success, "{}", result.content);
            assert_eq!(std::fs::read(&path).unwrap(), expected.as_bytes());
        }
    }

    #[test]
    fn test_write_file_handler_invalid_args() {
        let h = WriteFileHandler::default();
        let result = h.execute(&serde_json::json!({"bad": "args"}), Path::new("."));
        assert!(!result.success);
    }

    // Issue #102: write/edit/create handlers must verify the artifact
    // actually landed on disk before reporting success.

    #[test]
    fn test_write_file_post_call_check_succeeds_when_file_exists() {
        let dir = std::env::temp_dir().join(format!(
            "angelbot-wfp-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let h = WriteFileHandler::default();
        let result = h.execute(
            &serde_json::json!({"path": "real.txt", "content": "hi"}),
            &dir,
        );
        assert!(result.success, "{}", result.content);
        assert!(dir.join("real.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_create_directory_post_call_check_succeeds_when_dir_exists() {
        let dir = std::env::temp_dir().join(format!(
            "angelbot-cdp-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let h = CreateDirectoryHandler;
        let result = h.execute(&serde_json::json!({"path": "subdir"}), &dir);
        assert!(result.success, "{}", result.content);
        assert!(dir.join("subdir").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_read_file_handler_rejects_absolute_path_outside_workspace() {
        let h = ReadFileHandler::new();
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("private.txt");
        std::fs::write(&outside_file, "must not be visible").unwrap();

        let result =
            crate::commands::file::read_file_core(workspace.path(), outside_file.to_str().unwrap());
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("path escapes the work directory"));

        // After restore, document bytes may still mention the original host.
        // The tool receipt must identify the file actually read here, without
        // rewriting that document or granting access to its embedded paths.
        let body = serde_json::json!({"attachment_path":outside_file}).to_string();
        std::fs::write(workspace.path().join("request.json"), &body).unwrap();
        let result = h.execute(
            &serde_json::json!({"path":"request.json"}),
            workspace.path(),
        );
        assert!(result.success, "{}", result.content);
        assert!(result.content.starts_with("{\"resolvedPath\":"));
        let receipt: serde_json::Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(
            receipt["resolvedPath"],
            crate::commands::file::display_work_dir(
                &workspace
                    .path()
                    .join("request.json")
                    .canonicalize()
                    .unwrap()
            )
        );
        assert_eq!(receipt["content"], body);
        assert_eq!(
            crate::commands::file::read_file_core(workspace.path(), "request.json").unwrap(),
            body
        );
        let rejected = h.execute(&serde_json::json!({"path":outside_file}), workspace.path());
        assert!(!rejected.success);
        assert!(!rejected.content.contains("must not be visible"));
        let rejected = h.execute(
            &serde_json::json!({"path":outside_file,"tail":true,"limit":20}),
            workspace.path(),
        );
        assert!(!rejected.success);
        assert!(!rejected.content.contains("must not be visible"));
        assert_eq!(
            std::fs::read_to_string(workspace.path().join("request.json")).unwrap(),
            body
        );
    }

    #[test]
    fn test_project_bootstrap_handlers_reject_invalid_args() {
        let create = CreateDirectoryHandler;
        assert!(
            !create
                .execute(&serde_json::json!({}), Path::new("."))
                .success
        );

        let command = RunProjectCommandHandler::new();
        let result = command.execute(
            &serde_json::json!({ "command": "powershell" }),
            Path::new("."),
        );
        assert!(!result.success);
        assert!(result.content.contains("不支持"));
    }

    #[test]
    fn project_command_runs_scripts_and_drains_large_output() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("calculate.py"),
            "import json\nfrom pathlib import Path\nresult = sum([7, 11, 13])\nPath('result.json').write_text(json.dumps({'sum': result}), encoding='utf-8')\nprint(f'sum={result}')\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("verbose.py"),
            "import sys\nif 'escaped' in sys.argv:\n    sys.stdout.buffer.write(bytes(100_000))\n    raise SystemExit(0)\nsys.stdout.buffer.write(('\\u4e2d' * 100_000).encode('utf-8'))\nif 'fail' in sys.argv:\n    sys.stderr.write('deliberate failure\\n' + 'e' * 262_144)\n    raise SystemExit(7)\n",
        )
        .unwrap();
        let handler = RunProjectCommandHandler::new();
        let run = |args: &[&str]| {
            handler.execute(
                &serde_json::json!({"command": "python", "args": args, "timeout_seconds": 5}),
                dir.path(),
            )
        };

        let calculation = run(&["calculate.py"]);
        assert!(calculation.success, "{}", calculation.content);
        let receipt: serde_json::Value = serde_json::from_str(&calculation.content).unwrap();
        assert_eq!(receipt["code"], "COMMAND_EXITED");
        assert_eq!(receipt["exit_code"], 0);
        assert_eq!(receipt["stdout"].as_str().unwrap().trim(), "sum=31");
        assert_eq!(receipt["stderr"], "");
        let result: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("result.json")).unwrap())
                .unwrap();
        assert_eq!(result["sum"], 31);

        let verbose = run(&["verbose.py"]);
        assert!(verbose.success, "{}", verbose.content);
        let verbose_receipt: serde_json::Value = serde_json::from_str(&verbose.content).unwrap();
        let stdout = verbose_receipt["stdout"].as_str().unwrap();
        assert!(stdout.starts_with('中'));
        assert!(!stdout.contains('\u{fffd}'));
        assert!(stdout.len() <= 16_000);
        assert_eq!(verbose_receipt["stdout_truncated"], true);
        assert_eq!(verbose_receipt["stderr_truncated"], false);

        let escaped = run(&["verbose.py", "escaped"]);
        assert!(escaped.success, "{}", escaped.content);
        let escaped_receipt: serde_json::Value = serde_json::from_str(&escaped.content).unwrap();
        assert_eq!(escaped_receipt["stdout_truncated"], true);
        assert!(escaped.content.len() < 16_250);

        let failure = run(&["verbose.py", "fail"]);
        assert!(!failure.success);
        assert!(!failure.requires_user_review());
        let failed_receipt: serde_json::Value =
            serde_json::from_str(failure.content.strip_prefix("Error: ").unwrap()).unwrap();
        let stdout = failed_receipt["stdout"].as_str().unwrap();
        let stderr = failed_receipt["stderr"].as_str().unwrap();
        assert_eq!(failed_receipt["code"], "COMMAND_FAILED");
        assert_eq!(failed_receipt["exit_code"], 7);
        assert_eq!(failed_receipt["stdout_truncated"], true);
        assert_eq!(failed_receipt["stderr_truncated"], true);
        assert!(stdout.starts_with('中'));
        assert!(stderr.starts_with("deliberate failure"));
        assert!(stdout.len() + stderr.len() <= 16_000);
    }

    #[test]
    fn project_command_honors_cancellation_before_launch() {
        use crate::agent::tool::{ToolCancellation, ToolExecutionContext};

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("fixture.py"),
            "from pathlib import Path\nPath('started').touch()\n",
        )
        .unwrap();
        let cancellation = ToolCancellation::new();
        cancellation.cancel();
        let result = RunProjectCommandHandler::new().execute_with_context(
            &serde_json::json!({"command": "python", "args": ["fixture.py"]}),
            dir.path(),
            &ToolExecutionContext::new("pre-cancelled", cancellation),
        );
        assert!(!result.success);
        assert!(!result.requires_user_review());
        assert!(result.content.contains("取消"));
        let receipt: serde_json::Value =
            serde_json::from_str(result.content.strip_prefix("Error: ").unwrap()).unwrap();
        assert_eq!(receipt["code"], "COMMAND_NOT_STARTED");
        assert!(receipt["exit_code"].is_null());
        assert!(!dir.path().join("started").exists());
    }

    #[test]
    fn project_command_pauses_after_timeout_with_prior_side_effect() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("append_then_wait.py"),
            "from pathlib import Path\nimport time\nwith Path('effects.txt').open('ab') as out:\n    out.write(b'effect\\n')\nprint('script wrote one effect', flush=True)\ntime.sleep(60)\n",
        )
        .unwrap();
        let result = RunProjectCommandHandler::new().execute(
            &serde_json::json!({
                "command": "python",
                "args": ["append_then_wait.py"],
                "timeout_seconds": 5,
            }),
            dir.path(),
        );
        assert_eq!(
            std::fs::read(dir.path().join("effects.txt")).unwrap(),
            b"effect\n",
        );
        assert!(result.requires_user_review(), "{}", result.content);
        let receipt: serde_json::Value =
            serde_json::from_str(result.content.strip_prefix("Error: ").unwrap()).unwrap();
        assert_eq!(receipt["code"], "RESULT_UNKNOWN");
        assert!(receipt["stdout"]
            .as_str()
            .unwrap()
            .contains("script wrote one effect"));
        assert!(receipt["message"]
            .as_str()
            .unwrap()
            .contains("命令执行超时"));
        assert!(receipt["exit_code"].is_null());
    }

    #[test]
    fn project_command_runs_local_npm_script() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"private":true,"scripts":{"verify":"node verify.cjs"}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("verify.cjs"),
            "require('node:fs').writeFileSync('verified.txt', String(6 * 7)); console.log('verified');",
        )
        .unwrap();
        let result = RunProjectCommandHandler::new().execute(
            &serde_json::json!({
                "command": "npm", "args": ["--offline", "--silent", "run", "verify"],
                "timeout_seconds": 15
            }),
            dir.path(),
        );
        assert!(result.success, "{}", result.content);
        let receipt: serde_json::Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(receipt["stdout"].as_str().unwrap().trim(), "verified");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("verified.txt")).unwrap(),
            "42"
        );
        let unsafe_arg = RunProjectCommandHandler::new().execute(
            &serde_json::json!({
                "command": "npm", "args": ["--offline", "--silent", "run", "missing&echo injected>unexpected.txt"],
                "timeout_seconds": 15
            }),
            dir.path(),
        );
        assert!(!unsafe_arg.success);
        assert!(!dir.path().join("unexpected.txt").exists());
    }

    #[test]
    fn project_command_can_read_a_local_git_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let handler = RunProjectCommandHandler::new();
        let run = |args: &[&str]| {
            handler.execute(
                &serde_json::json!({"command": "git", "args": args}),
                dir.path(),
            )
        };
        let init = run(&["init"]);
        assert!(init.success, "{}", init.content);
        let read = run(&["-C", ".", "rev-parse", "--is-inside-work-tree"]);
        assert!(read.success, "{}", read.content);
        let receipt: serde_json::Value = serde_json::from_str(&read.content).unwrap();
        assert_eq!(receipt["stdout"].as_str().unwrap().trim(), "true");
    }

    #[test]
    fn workspace_file_interface_lists_and_organizes_through_the_same_seam() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("draft.txt"), "hello").unwrap();

        let list = ListWorkspaceItemsHandler.execute(&serde_json::json!({}), dir.path());
        assert!(list.success, "{}", list.content);
        assert!(list.content.contains("draft.txt"));

        let organize = OrganizeWorkspaceItemHandler.execute(
            &serde_json::json!({
                "operation": "move",
                "source": "draft.txt",
                "destination": "final.txt"
            }),
            dir.path(),
        );
        assert!(organize.success, "{}", organize.content);
        assert!(!dir.path().join("draft.txt").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("final.txt")).unwrap(),
            "hello"
        );
    }

    #[test]
    fn common_builtin_surface_does_not_grant_workspace_files() {
        let mut common = ToolRegistry::empty();
        register_common_builtin_handlers(&mut common);
        assert!(common.contains("think"));
        assert!(!common.contains("read_file"));
        assert!(!common.contains("organize_workspace_item"));

        register_workspace_file_handlers(&mut common);
        assert!(common.contains("read_file"));
        assert!(common.contains("list_workspace_items"));
        assert!(common.contains("organize_workspace_item"));
    }

    #[test]
    fn project_command_rejects_interpreter_and_path_escape_hatches() {
        let command = RunProjectCommandHandler::new();
        for arguments in [
            serde_json::json!({ "command": "python3", "args": ["-c", "print('unsafe')"] }),
            serde_json::json!({ "command": "python", "args": ["-cprint(42)"] }),
            serde_json::json!({ "command": "python", "args": ["-Icprint(42)"] }),
            serde_json::json!({ "command": "git", "args": ["-C", "..", "status"] }),
            serde_json::json!({ "command": "git", "args": ["-c", "alias.probe=!echo unsafe", "probe"] }),
            serde_json::json!({ "command": "git", "args": ["-C", ".", "-c", "alias.probe=!echo unsafe", "probe"] }),
            serde_json::json!({ "command": "git", "args": ["--config-env=alias.probe=SYNTHETIC", "probe"] }),
            serde_json::json!({ "command": "git", "args": ["--git-dir=/outside", "status"] }),
            serde_json::json!({ "command": "node", "args": ["--eval", "console.log(1)"] }),
            serde_json::json!({ "command": "node", "args": ["--eval=console.log(1)"] }),
            serde_json::json!({ "command": "deno", "args": ["eval", "console.log(1)"] }),
        ] {
            let result = command.execute(&arguments, Path::new("."));
            assert!(!result.success);
            assert!(
                result.content.contains("项目命令不能"),
                "{}",
                result.content
            );
            assert!(!result.requires_user_review());
        }
    }

    // ─── Think handler ──────────────────────────────────────────────────────

    #[test]
    fn test_think_handler() {
        let h = ThinkHandler;
        let result = h.execute(
            &serde_json::json!({"thought": "我需要分析这个任务"}),
            Path::new("."),
        );
        assert!(result.success);
        assert!(result.content.contains("思考记录"));
        assert!(result.content.contains("分析"));
    }

    #[test]
    fn test_think_handler_default() {
        let h = ThinkHandler;
        let result = h.execute(&serde_json::json!({}), Path::new("."));
        assert!(result.success);
    }

    // ─── Verify handler ─────────────────────────────────────────────────────

    #[test]
    fn test_verify_result_pass() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({"expectation": "hello", "actual": "hello world"}),
            Path::new("."),
        );
        assert!(result.success);
        assert!(result.content.contains("验证通过"));
    }

    #[test]
    fn test_verify_result_fail() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({"expectation": "goodbye", "actual": "hello"}),
            Path::new("."),
        );
        assert!(!result.success);
        assert!(result.content.contains("验证失败"));
        for arguments in [
            serde_json::json!({}),
            serde_json::json!({"expectation":"hello"}),
            serde_json::json!({"expectation":"hello","actual":1}),
            serde_json::json!({"expectation":" ","actual":"hello"}),
            serde_json::json!({"expectation":"hello","actual":"\n"}),
        ] {
            let invalid = h.execute(&arguments, Path::new("."));
            assert!(
                !invalid.success,
                "missing evidence cannot pass: {arguments}"
            );
            assert!(invalid.content.contains("无法核验"));
        }
    }

    // Issue #104: synonym match prevents false negatives where the agent
    // rephrases the same fact (e.g. "存在" vs "已创建").

    #[test]
    fn test_verify_result_synonym_pass() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({
                "expectation": "AgentTestA.txt 存在",
                "actual": "AgentTestA.txt 已创建并保存"
            }),
            Path::new("."),
        );
        assert!(
            result.success,
            "synonym match should pass: {}",
            result.content
        );
        assert!(result.content.contains("验证通过"));
    }

    #[test]
    fn test_verify_result_content_token_match() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({
                "expectation": "agent 看到文件 content='hello world'",
                "actual": "AgentTestA.txt 已创建，内容为 'hello world'"
            }),
            Path::new("."),
        );
        assert!(
            result.success,
            "content token match should pass: {}",
            result.content
        );
    }

    #[test]
    fn test_verify_result_path_token_mismatch() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({
                "expectation": "AgentTestX.txt 存在",
                "actual": "AgentTestA.txt 已创建"
            }),
            Path::new("."),
        );
        assert!(!result.success, "wrong path should fail");
        assert!(result.content.contains("path"));
    }

    #[test]
    fn test_verify_result_real_content_mismatch() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({
                "expectation": "AgentTestA.txt 内容应包含 \"foo\"",
                "actual": "AgentTestA.txt 已创建，内容为 \"bar\""
            }),
            Path::new("."),
        );
        assert!(!result.success, "wrong content should fail");
        assert!(result.content.contains("content"));
    }

    #[test]
    fn test_verify_result_state_mismatch() {
        let h = VerifyResultHandler;
        let result = h.execute(
            &serde_json::json!({
                "expectation": "AgentTestA.txt 不存在",
                "actual": "AgentTestA.txt 已创建"
            }),
            Path::new("."),
        );
        assert!(!result.success, "Exists vs Gone should fail");
        assert!(result.content.contains("state"));
    }

    // ─── Memory handlers (with DB) ──────────────────────────────────────────

    fn migrated_memory_db() -> Arc<Mutex<rusqlite::Connection>> {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        crate::db::migrate(&conn).unwrap();
        Arc::new(Mutex::new(conn))
    }

    #[test]
    fn test_remember_fact_handler() {
        let arc = migrated_memory_db();
        let h = RememberFactHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(&serde_json::json!({"content": "用户喜欢 Python", "category": "preference", "importance": 7}), Path::new("."));
        assert!(result.success, "{}", result.content);
        assert!(result.content.contains("已记住"));
        // Check DB
        let db = arc.lock().unwrap();
        let count: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM memories WHERE content = '用户喜欢 Python'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn test_remember_fact_importance_capped() {
        let arc = migrated_memory_db();
        let h = RememberFactHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(
            &serde_json::json!({"content": "test", "importance": 10}),
            Path::new("."),
        );
        assert!(result.success, "{}", result.content);
        let db = arc.lock().unwrap();
        let imp: i32 = db
            .query_row(
                "SELECT importance FROM memories WHERE content='test'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(imp <= 7); // Agent cap
    }

    #[test]
    fn test_recall_memories_handler() {
        let arc = migrated_memory_db();
        // Insert a test memory
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO memories (id,scope,category,content,importance,source,frequency,forget_stage,created_at,updated_at,superseded_by)
                VALUES ('m1','global','preference','用户喜欢 Python 编程',8,'user',0,'active',1,1,NULL)", []).unwrap();
        }
        let h = RecallMemoriesHandler {
            db: Some(arc.clone()),
        };
        // Exercise the current schema and its real keyword index, without
        // fabricating a partial table or requiring a vector cache.
        let result = h.execute(
            &serde_json::json!({"query": "Python", "limit": 5}),
            Path::new("."),
        );
        assert!(result.success);
        assert!(result
            .content
            .contains("[memory:m1] \"用户喜欢 Python 编程\""));
        assert!(result.content.contains("未核实原话；保存时间"));
    }

    #[test]
    fn test_update_memory_handler() {
        let arc = migrated_memory_db();
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO memories (id,scope,category,content,importance,source,forget_stage,created_at,updated_at)
                VALUES ('m1','global','fact','旧内容',5,'user','active',1,1)", []).unwrap();
        }
        let h = UpdateMemoryHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(
            &serde_json::json!({"memory_id": "m1", "new_content": "新内容"}),
            Path::new("."),
        );
        assert!(result.success, "{}", result.content);
        let db = arc.lock().unwrap();
        let content: String = db
            .query_row("SELECT content FROM memories WHERE id='m1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(content, "新内容");
    }

    #[test]
    fn test_forget_memory_handler() {
        let arc = migrated_memory_db();
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO memories (id,scope,category,content,importance,source,forget_stage,created_at,updated_at)
                VALUES ('m1','global','fact','test',5,'user','active',1,1)", []).unwrap();
        }
        let h = ForgetMemoryHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(&serde_json::json!({"memory_id": "m1"}), Path::new("."));
        assert!(result.success, "{}", result.content);
        let db = arc.lock().unwrap();
        let stage: String = db
            .query_row("SELECT forget_stage FROM memories WHERE id='m1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stage, "summarized");
    }

    // ─── Goal handlers ──────────────────────────────────────────────────────

    #[test]
    fn test_create_goal() {
        let (_db, arc) = db();
        let h = CreateGoalHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(&serde_json::json!({"goal": "完成项目文档"}), Path::new("."));
        assert!(result.success);
        assert!(result.content.contains("目标已创建"));
    }

    #[test]
    fn test_update_goal_progress() {
        let (_db, arc) = db();
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO agent_goals (id,session_id,goal_text,status,created_at) VALUES ('g1','','test','active',1)", []).unwrap();
        }
        let h = UpdateGoalProgressHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(
            &serde_json::json!({"goal_id": "g1", "progress": 50}),
            Path::new("."),
        );
        assert!(result.success);
        let db = arc.lock().unwrap();
        let pct: i32 = db
            .query_row(
                "SELECT progress_pct FROM agent_goals WHERE id='g1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pct, 50);
    }

    #[test]
    fn test_complete_goal() {
        let (_db, arc) = db();
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO agent_goals (id,session_id,goal_text,status,created_at) VALUES ('g1','','test','active',1)", []).unwrap();
        }
        let h = CompleteGoalHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(
            &serde_json::json!({"goal_id": "g1", "summary": "全部完成"}),
            Path::new("."),
        );
        assert!(result.success);
        let db = arc.lock().unwrap();
        let status: String = db
            .query_row("SELECT status FROM agent_goals WHERE id='g1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(status, "done");
    }

    // ─── Constraint handlers ────────────────────────────────────────────────

    #[test]
    fn test_extract_constraints() {
        let (_db, arc) = db();
        let h = ExtractConstraintsHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(&serde_json::json!({"content": "永远使用 TypeScript 严格模式", "constraint_type": "constraint"}), Path::new("."));
        assert!(result.success);
        let db = arc.lock().unwrap();
        let pri: String = db
            .query_row(
                "SELECT priority FROM memories WHERE content LIKE '%TypeScript%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pri, "constraint");
    }

    #[test]
    fn test_check_constraint_uses_current_schema_without_claiming_permission() {
        let db = crate::db::init(Path::new(":memory:")).unwrap();
        crate::db::migrate(&db).unwrap();
        let arc = Arc::new(Mutex::new(db));
        {
            let db = arc.lock().unwrap();
            db.execute("INSERT INTO memories (id,scope,category,content,importance,source,forget_stage,priority,created_at,updated_at)
                VALUES ('c1','global','constraint','永远使用 Rust',9,'agent','active','constraint',1,1)", []).unwrap();
            db.execute("INSERT INTO memories (id,scope,category,content,importance,source,forget_stage,priority,created_at,updated_at,superseded_by)
                VALUES ('old','global','constraint','obsolete rule',9,'agent','active','constraint',1,1,'c1'),
                       ('forgotten','global','constraint','forgotten rule',9,'agent','forgotten','constraint',1,1,NULL),
                       ('unbound','session','constraint','unbound session rule',9,'agent','active','constraint',1,1,NULL)", []).unwrap();
        }
        let h = CheckConstraintHandler {
            db: Some(arc.clone()),
        };
        let result = h.execute(
            &serde_json::json!({"action": "使用 Python 写脚本"}),
            Path::new("."),
        );
        assert!(result.success);
        assert!(result.content.contains("永远使用 Rust"));
        assert!(result.content.contains("这不是权限判定"));
        assert!(!result.content.contains("obsolete rule"));
        assert!(!result.content.contains("forgotten rule"));
        assert!(!result.content.contains("unbound session rule"));
        assert!(result.content.contains(r#""id":"c1""#));
        assert!(result.content.contains(r#""omitted":0"#));
        assert!(!result.content.contains("符合所有已知约束"));
        assert!(!h.execute(&serde_json::json!({}), Path::new(".")).success);
        arc.lock()
            .unwrap()
            .execute("ALTER TABLE memories RENAME TO unavailable_memories", [])
            .unwrap();
        let unavailable = h.execute(&serde_json::json!({"action":"读取文件"}), Path::new("."));
        assert!(!unavailable.success);
        assert!(unavailable.content.contains("约束读取失败"));
    }

    // ─── Tool registry ──────────────────────────────────────────────────────

    #[test]
    fn test_registry_has_all_builtin_tools() {
        let reg = ToolRegistry::new();
        assert!(reg.get_schemas().len() >= 6); // read, write, think, verify, watch_file, schedule_reminder, extract_entities
    }

    #[test]
    fn test_side_effect_tools_are_marked_for_confirmation() {
        let reg = ToolRegistry::new();
        // Core tools: edit_file, write_file, create_directory, run_project_command require confirmation
        assert!(reg.get("edit_file").unwrap().requires_confirmation);
        assert!(reg.get("write_file").unwrap().requires_confirmation);
        assert!(reg.get("create_directory").unwrap().requires_confirmation);
        assert!(
            reg.get("run_project_command")
                .unwrap()
                .requires_confirmation
        );
        // read_file does NOT require confirmation
        assert!(!reg.get("read_file").unwrap().requires_confirmation);
        // think / verify_result do NOT require confirmation (read-only reasoning)
        assert!(!reg.get("think").unwrap().requires_confirmation);
        assert!(!reg.get("verify_result").unwrap().requires_confirmation);
        // Extension tools like schedule_reminder are NOT registered by default
        // They are loaded on demand via register_extension_handlers()
        // This test only checks core tools
    }

    #[test]
    fn desktop_tools_enforce_trust_and_use_bounded_arguments() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE desktop_trusted_apps (
                id TEXT PRIMARY KEY, display_name TEXT NOT NULL, executable_path TEXT NOT NULL,
                capabilities TEXT NOT NULL, draft_selector TEXT, enabled INTEGER NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        let executable = tempfile::Builder::new().suffix(".exe").tempfile().unwrap();
        conn.execute(
            "INSERT INTO desktop_trusted_apps VALUES
                ('codex', 'Codex', ?1, '[\"launch\",\"draft\"]', 'Message', 1, 1, 1)",
            rusqlite::params![executable.path().to_string_lossy()],
        )
        .unwrap();
        let db = Arc::new(Mutex::new(conn));
        let adapter = crate::desktop_control::create_mock_adapter();
        let mut registry = ToolRegistry::new();
        register_desktop_handlers(&mut registry, db, adapter, true);

        assert!(
            !registry
                .get("inspect_desktop_capabilities")
                .unwrap()
                .requires_confirmation
        );

        for name in [
            "open_trusted_app",
            "open_windows_setting",
            "reveal_workspace_item",
            "prepare_message_draft",
        ] {
            assert!(registry.get(name).unwrap().requires_confirmation);
        }
        assert!(registry
            .validate_arguments("open_trusted_app", &serde_json::json!({"app_id":"codex"}))
            .is_ok());
        assert!(registry
            .validate_arguments(
                "prepare_message_draft",
                &serde_json::json!({"app_id":"codex"})
            )
            .is_err());

        let opened = registry.execute(
            &ToolCall::new(
                "open_trusted_app".into(),
                serde_json::json!({"app_id":"codex"}),
            ),
            "desktop-1",
            Path::new("."),
        );
        assert!(opened.result.success);
        assert!(opened.result.content.contains("dispatched"));

        executable.close().unwrap();
        let unavailable = registry.execute(
            &ToolCall::new(
                "open_trusted_app".into(),
                serde_json::json!({"app_id":"codex"}),
            ),
            "desktop-unavailable",
            Path::new("."),
        );
        assert!(!unavailable.result.success);
        assert!(unavailable.result.content.contains("no longer available"));

        let unknown = registry.execute(
            &ToolCall::new(
                "open_trusted_app".into(),
                serde_json::json!({"app_id":"unknown"}),
            ),
            "desktop-2",
            Path::new("."),
        );
        assert!(!unknown.result.success);
        assert!(unknown.result.content.contains("tool enum"));
    }

    #[test]
    fn test_registry_tool_not_found() {
        let reg = ToolRegistry::new();
        let call = ToolCall::new("nonexistent".into(), serde_json::json!({}));
        let result = reg.execute(&call, "id1", Path::new("."));
        assert!(!result.result.success);
    }

    // Issue #091: ToolLifecycleHook integration tests
    #[test]
    fn test_tool_lifecycle_block_hook_blocks_execution() {
        use crate::agent::lifecycle::{BeforeToolCallResult, ToolCallContext, ToolLifecycleHook};

        struct BlockingHook;
        impl ToolLifecycleHook for BlockingHook {
            fn before_tool_call(&self, ctx: &ToolCallContext) -> BeforeToolCallResult {
                if ctx.tool_name == "block_me" {
                    BeforeToolCallResult {
                        block: true,
                        reason: Some("blocked by test".into()),
                    }
                } else {
                    BeforeToolCallResult {
                        block: false,
                        reason: None,
                    }
                }
            }
        }

        let hook = BlockingHook;

        // Tool that would be blocked
        let ctx = ToolCallContext {
            tool_call: ToolCall::new("block_me".into(), serde_json::json!({})),
            tool_name: "block_me".into(),
            args: serde_json::json!({}),
            session_id: None,
            iteration: 0,
        };
        let result = hook.before_tool_call(&ctx);
        assert!(result.block);
        assert_eq!(result.reason.as_deref(), Some("blocked by test"));

        // Tool that would pass
        let ctx2 = ToolCallContext {
            tool_call: ToolCall::new("allow_me".into(), serde_json::json!({})),
            tool_name: "allow_me".into(),
            args: serde_json::json!({}),
            session_id: None,
            iteration: 0,
        };
        let result2 = hook.before_tool_call(&ctx2);
        assert!(!result2.block);
    }

    #[test]
    fn test_tool_lifecycle_after_hook_overrides_result() {
        use crate::agent::lifecycle::{
            apply_after_hook, AfterToolCallContext, AfterToolCallResult, ToolLifecycleHook,
        };

        struct OverridingHook;
        impl ToolLifecycleHook for OverridingHook {
            fn after_tool_call(&self, ctx: &AfterToolCallContext) -> AfterToolCallResult {
                // Redact sensitive data from results
                let content = if ctx.result.content.contains("secret") {
                    "[REDACTED]"
                } else {
                    return AfterToolCallResult::default();
                };
                AfterToolCallResult {
                    content: Some(content.into()),
                    ..Default::default()
                }
            }
        }

        let hook = OverridingHook;

        // Result with "secret" should be redacted
        let result = crate::agent::tool::ToolResult {
            name: "test".into(),
            success: true,
            content: "user password: secret123".into(),
            terminate_batch: false,
            images: Vec::new(),
        };
        let ctx = AfterToolCallContext {
            tool_call: ToolCall::new("test".into(), serde_json::json!({})),
            tool_name: "test".into(),
            args: serde_json::json!({}),
            result,
            is_error: false,
            session_id: None,
            iteration: 0,
        };
        let hook_result = hook.after_tool_call(&ctx);
        let final_result = apply_after_hook(ctx.result.clone(), hook_result);
        assert_eq!(final_result.content, "[REDACTED]");
    }
}
