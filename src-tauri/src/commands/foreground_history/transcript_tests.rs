use super::*;
use crate::db::migrate;

pub(in crate::commands) fn private_protocol_edit_fixture() -> Connection {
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
        let metadata = private_transcript_metadata(&[LlmMessage {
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
fn private_protocol_unknown_metadata_version_fails_closed_without_secret_errors() {
    let conn = private_protocol_edit_fixture();
    conn.execute(
        "UPDATE messages SET metadata=?1 WHERE id='a1'",
        [r#"{"privateProtocolTranscript":{"version":2,"messages":[],"secret":"opaque-marker"}}"#],
    )
    .unwrap();
    let error = hydrate_llm_history(&conn, "s", 30).unwrap_err();
    assert!(!error.contains("opaque-marker"));
}
