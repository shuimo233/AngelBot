//! Durable transcript and foreground-run protocol.
//!
//! This is deliberately not a generic message repository.  Its small
//! interface owns the relational invariants of one foreground turn: hidden
//! provisional parents never appear in either projection, tool protocol rows
//! are committed with the visible reply, and a failed run is never left marked
//! as running.

use crate::agent::task_facts::{persist_task_facts, PlanStepStatus, TaskFacts, TaskTerminalReason};
use crate::commands::foreground_history::{
    hydrate_agent_steps, hydrate_task_facts_from_db, hydrate_task_runs_from_db,
    parse_inline_tool_calls, persist_task_run, persist_tool_results_with_mcp_revisions,
    private_transcript_metadata, refresh_private_transcript_tool_result, summarize_task_run,
    table_exists,
};
use crate::commands::foreground_message_contracts::{
    AgentTaskRun, Message, ToolCallInfo, ToolResultInfo,
};
use crate::commands::foreground_response_projector::PersistedTurnOutcome;
use crate::commands::foreground_text_attachments::{self, TextAttachment};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

pub(crate) mod conversation_search;
pub(crate) mod message_page;
pub(crate) mod restart;

#[derive(Clone)]
pub(crate) struct ForegroundRunStore {
    db: Arc<Mutex<Connection>>,
    chat_reply_cancellation: Option<crate::agent::ToolCancellation>,
}

#[derive(Debug, Clone)]
pub(crate) struct BeginForegroundTurn {
    pub session_id: String,
    pub user_message_id: String,
    pub reply_id: String,
    pub role: String,
    pub content: String,
    pub text_attachments: Vec<TextAttachment>,
    pub user_turn: ForegroundUserTurn,
    pub now: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForegroundUserTurn {
    Append,
    Replace,
    Preserve,
}

#[derive(Debug, Clone)]
pub(crate) struct ForegroundRun {
    pub session_id: String,
    /// The durable ancestor which the visible assistant reply must retain.
    /// For normal turns this is the user message just persisted; for internal
    /// Main-Agent follow-ups it is the session's pre-existing leaf.
    pub parent_message_id: Option<String>,
    pub reply_id: String,
    pub now: i64,
    pub history_before_created_at: i64,
    pub text_attachments: Vec<TextAttachment>,
}

/// A caller-owned admission decision made while the foreground reservation
/// transaction is still open.  Keeping this small and storage-level avoids
/// coupling the foreground protocol to any particular scheduler.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ForegroundRunAdmission {
    Start,
    /// Extend the current assistant's task rather than start a background task.
    Continue,
    Skip,
}

/// An owned, one-shot admission hook for callers that need a policy decision
/// at the precise reservation seam without teaching this module that policy.
pub(crate) type ForegroundRunAdmissionGuard = Box<
    dyn for<'connection> FnOnce(&Transaction<'connection>) -> Result<ForegroundRunAdmission, String>
        + Send,
>;

/// The result of atomically attempting to reserve a foreground turn.
/// `Skipped` means the admission hook declined before any transcript or
/// `task_runs` mutation was made.
#[derive(Debug, Clone)]
pub(crate) enum ForegroundRunBeginResult {
    Started(ForegroundRun),
    Skipped,
}

impl ForegroundRunStore {
    pub(crate) fn new(db: Arc<Mutex<Connection>>) -> Self {
        Self {
            db,
            chat_reply_cancellation: None,
        }
    }

    pub(crate) fn track_chat_reply(mut self, cancellation: crate::agent::ToolCancellation) -> Self {
        self.chat_reply_cancellation = Some(cancellation);
        self
    }

    /// Only foreground chat owns a linked reply cancellation token. Never
    /// redrive automation or supervised work through the chat retry policy.
    /// Collect argument identities only for the exact admitted assistant
    /// chain (including an approved tool before a confirmation follow-up).
    pub(super) fn chat_recovery_effects(
        &self,
        run: &ForegroundRun,
    ) -> Result<Option<Vec<(String, serde_json::Value)>>, String> {
        if self.chat_reply_cancellation.is_none() {
            return Ok(None);
        }
        let mut effects = Vec::new();
        let Some(parent) = &run.parent_message_id else {
            return Ok(Some(effects));
        };
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let mut statement = conn.prepare(
            "WITH RECURSIVE chain(id, created_at, parent) AS (
                SELECT id, created_at, json_extract(CASE WHEN json_valid(metadata) THEN metadata END,
                    '$.angelbotContinuation.parentMessageId')
                FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant'
                UNION
                SELECT m.id, m.created_at, json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END,
                    '$.angelbotContinuation.parentMessageId')
                FROM chain JOIN messages child ON child.id=chain.id AND child.parent_id=chain.parent
                JOIN messages m ON m.id=chain.parent AND m.session_id=?2 AND m.role='assistant'
             )
             SELECT s.tool_name, s.tool_input FROM chain
             JOIN agent_steps s ON s.session_id=?2 AND s.created_at=chain.created_at
             WHERE s.success=1 AND s.tool_input IS NOT NULL"
        ).map_err(|e|e.to_string())?;
        let mut rows = statement
            .query(params![parent, run.session_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let name: String = row.get(0).map_err(|e| e.to_string())?;
            if !crate::agent::is_side_effect_tool(&name)
                && !crate::agent::requires_immediate_confirmation(&name)
            {
                continue;
            }
            let raw: String = row.get(1).map_err(|e| e.to_string())?;
            if let Ok(args) = serde_json::from_str(&raw) {
                effects.push((name, args));
            }
        }
        Ok(Some(effects))
    }

    /// Atomically reserve the hidden assistant parent/run before any internal
    /// tool (including `delegate_work`) can require a durable foreground FK.
    pub(crate) fn begin(&self, input: BeginForegroundTurn) -> Result<ForegroundRun, String> {
        match self.begin_with_admission(input, |_| Ok(ForegroundRunAdmission::Start))? {
            ForegroundRunBeginResult::Started(run) => Ok(run),
            ForegroundRunBeginResult::Skipped => {
                unreachable!("the default foreground admission always starts")
            }
        }
    }

    /// Reserve a foreground turn only if `admission` approves it inside the
    /// same SQLite transaction.  The hook runs after the stable read snapshot
    /// is available but before the first transcript mutation, so `Skip` is a
    /// true no-op for messages, `task_runs`, and the session leaf.
    pub(crate) fn begin_with_admission<F>(
        &self,
        mut input: BeginForegroundTurn,
        admission: F,
    ) -> Result<ForegroundRunBeginResult, String>
    where
        F: FnOnce(&Transaction<'_>) -> Result<ForegroundRunAdmission, String>,
    {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        // Replacing a user turn is one durable operation, not a destructive
        // preparation step before run admission. Recover its exact selected
        // snapshots here; callers cannot substitute attachment contents.
        let edited: Option<(Option<String>, i64)> = if input.user_turn
            == ForegroundUserTurn::Replace
        {
            if input.role != "user" {
                return Err("Only a user message can be edited and resent".into());
            }
            let (parent, created_at, metadata): (Option<String>, i64, Option<String>) = tx
                .query_row(
                    "SELECT parent_id, created_at, metadata FROM messages
                     WHERE id=?1 AND session_id=?2 AND role='user' AND is_provisional=0",
                    params![&input.user_message_id, &input.session_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .map_err(|_| {
                    "Only a user message in the active session can be edited and resent".to_string()
                })?;
            input.text_attachments =
                foreground_text_attachments::from_metadata(metadata.as_deref())?;
            Some((parent, created_at))
        } else {
            None
        };
        // Direct storage callers cannot bypass foreground admission validation,
        // including attachment-only edits. Nothing has been mutated yet.
        foreground_text_attachments::validate_turn(
            &input.role,
            &input.content,
            &input.text_attachments,
        )?;
        let has_attachment_reference = input
            .text_attachments
            .iter()
            .any(|file| file.reference_only);
        if has_attachment_reference
            && !foreground_text_attachments::valid_reference_message_id(&input.user_message_id)
        {
            return Err("文本附件引用需要有效的消息标识。".into());
        }
        let last_created_at = tx
            .query_row(
                "SELECT MAX(created_at) FROM messages WHERE session_id = ?1",
                params![&input.session_id],
                |row| row.get::<_, Option<i64>>(0),
            )
            .map_err(|e| e.to_string())?;
        // SQLite timestamps use seconds. Two quick turns can otherwise share
        // the same user/reply timestamps and fall back to random UUID order on
        // reload. Keep each turn monotonically after the current transcript.
        let now = last_created_at
            .map(|last| input.now.max(last.saturating_add(1)))
            .unwrap_or(input.now);

        let mut previous_leaf_id: Option<String> = tx
            .query_row(
                "SELECT leaf_message_id FROM sessions WHERE id = ?1",
                params![&input.session_id],
                |row| row.get(0),
            )
            .unwrap_or(None);

        let continuation_metadata = match admission(&tx)? {
            ForegroundRunAdmission::Start => None,
            ForegroundRunAdmission::Continue => {
                if input.user_turn != ForegroundUserTurn::Preserve {
                    return Err("A continuation cannot insert a new user message".into());
                }
                let parent = previous_leaf_id
                    .as_deref()
                    .ok_or("A continuation requires an assistant parent")?;
                let assistant: bool = tx.query_row(
                    "SELECT EXISTS (SELECT 1 FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant')",
                    params![parent, &input.session_id], |row| row.get(0),
                ).map_err(|error| error.to_string())?;
                if !assistant {
                    return Err("A continuation requires an assistant parent".into());
                }
                Some(
                    serde_json::json!({"angelbotContinuation": {"parentMessageId": parent}})
                        .to_string(),
                )
            }
            ForegroundRunAdmission::Skip => {
                tx.commit().map_err(|e| e.to_string())?;
                return Ok(ForegroundRunBeginResult::Skipped);
            }
        };

        // Returning to an older branch must never re-arm a discarded automatic start.
        if let Some(parent) = previous_leaf_id.as_deref() {
            restart::disarm(&tx, &input.session_id, parent)?;
        }

        // A normal user turn replaces the future of the current conversation
        // leaf. Internal continuations can leave approvals on older ancestors,
        // so make every pending operation on this branch terminal before the
        // new user message becomes visible. This is deliberately part of the
        // same transaction: hiding the old card in
        // the UI alone must never leave a delayed confirmation able to execute.
        if input.user_turn != ForegroundUserTurn::Preserve {
            supersede_pending_branch_confirmations(
                &tx,
                &input.session_id,
                previous_leaf_id.as_deref(),
                now,
            )?;
        }

        let history_before_created_at = if let Some((parent, created_at)) = edited {
            // Update the leaf before deletion to respect its foreign key. Any
            // later insert/reservation error rolls back this entire branch edit.
            prune_message_branch_in_tx(&tx, &input.session_id, &input.user_message_id, true)?;
            previous_leaf_id = parent;
            created_at
        } else {
            now
        };

        if input.user_turn != ForegroundUserTurn::Preserve {
            tx.execute(
                "INSERT INTO messages (id, session_id, role, content, parent_id, created_at, metadata)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    &input.user_message_id,
                    &input.session_id,
                    &input.role,
                    &input.content,
                    previous_leaf_id.as_deref(),
                    now,
                    foreground_text_attachments::metadata(&input.text_attachments),
                ],
            )
            .map_err(|e| e.to_string())?;
            if has_attachment_reference {
                let reference = super::foreground_context_recall::checkpoint_reference(
                    &tx,
                    &input.session_id,
                    &input.user_message_id,
                )?;
                let revision = reference
                    .as_ref()
                    .and_then(|source| source["revision"].as_str())
                    .ok_or("无法保存本轮的文本附件引用。")?;
                tx.execute(
                    "UPDATE messages SET metadata=json_set(metadata, '$.textAttachmentSource',
                        json_object('message_id', ?1, 'revision', ?2))
                     WHERE id=?1 AND session_id=?3",
                    params![input.user_message_id, revision, input.session_id],
                )
                .map_err(|e| e.to_string())?;
            }
            tx.execute(
                "UPDATE sessions SET leaf_message_id = ?1, updated_at = ?2 WHERE id = ?3",
                params![&input.user_message_id, now, &input.session_id],
            )
            .map_err(|e| e.to_string())?;
        }

        let assistant_parent = if input.user_turn != ForegroundUserTurn::Preserve {
            Some(input.user_message_id.clone())
        } else {
            previous_leaf_id
        };
        tx.execute(
            "INSERT INTO messages (id, session_id, role, content, parent_id, is_provisional, created_at, metadata)
             VALUES (?1, ?2, 'assistant', '', ?3, 1, ?4, ?5)",
            params![
                &input.reply_id,
                &input.session_id,
                assistant_parent.as_deref(),
                now,
                continuation_metadata,
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO task_runs (id, session_id, message_id, goal, status, plan, created_at, updated_at)
             VALUES (?1, ?2, ?1, ?3, 'running', '[]', ?4, ?4)",
            params![&input.reply_id, &input.session_id, &input.content, now],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;

        Ok(ForegroundRunBeginResult::Started(ForegroundRun {
            session_id: input.session_id,
            parent_message_id: assistant_parent,
            reply_id: input.reply_id,
            now,
            history_before_created_at,
            text_attachments: input.text_attachments,
        }))
    }

    /// Save the same trusted wall time that the first model request receives.
    /// Keep attachments and other metadata on the admitted user row intact.
    pub(crate) fn record_turn_clock(
        &self,
        run: &ForegroundRun,
        clock: crate::agent::prompt::TurnClock,
    ) -> Result<(), String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "UPDATE messages SET metadata=json_set(COALESCE(metadata, '{}'), '$.hostTurnClock', ?1)
                 WHERE id=?2 AND session_id=?3 AND role='user' AND is_provisional=0
                   AND EXISTS(SELECT 1 FROM messages reply WHERE reply.id=?4 AND reply.session_id=?3
                      AND reply.parent_id=messages.id AND reply.role='assistant' AND reply.is_provisional=1)",
                params![clock.to_rfc3339(), run.parent_message_id, run.session_id, run.reply_id],
            )
            .map_err(|e| e.to_string())?;
        if changed != 1 {
            return Err("无法保存本轮的时间上下文。".into());
        }
        Ok(())
    }

    /// Promote a prepared assistant reply and commit its entire replay/task
    /// protocol as one SQLite transaction.  This intentionally does *not*
    /// emit terminal events; `ForegroundLifecycleControl` remains the only
    /// audit-before-visible-event barrier.
    pub(crate) fn complete(
        &self,
        run: &ForegroundRun,
        outcome: PersistedTurnOutcome,
    ) -> Result<Message, String> {
        self.complete_with_mcp_revisions(
            run,
            outcome,
            &crate::agent::handlers::McpToolRevisionCatalog::new(),
            &[],
        )
    }

    /// Commit one completed foreground turn, preserving any MCP contract
    /// revisions captured while this Main-Agent registry was assembled.
    pub(crate) fn complete_with_mcp_revisions(
        &self,
        run: &ForegroundRun,
        outcome: PersistedTurnOutcome,
        mcp_tool_revisions: &crate::agent::handlers::McpToolRevisionCatalog,
        knowledge_ids: &[String],
    ) -> Result<Message, String> {
        self.complete_turn(run, outcome, mcp_tool_revisions, false, knowledge_ids)
    }

    /// Model preparation failed before a tool surface existed. Promote the
    /// admitted reply with its non-resumable failure state in the same commit,
    /// without inventing an agent_loop tool result or a completed text task.
    pub(crate) fn complete_model_unavailable(
        &self,
        run: &ForegroundRun,
        goal: &str,
        content: &str,
    ) -> Result<Message, String> {
        self.complete_turn(
            run,
            PersistedTurnOutcome {
                content: content.into(),
                private_diagnostic: None,
                goal: goal.into(),
                tool_calls: None,
                tool_results: None,
                task_facts: None,
                protocol_transcript: None,
            },
            &crate::agent::handlers::McpToolRevisionCatalog::new(),
            true,
            &[],
        )
    }

    fn complete_turn(
        &self,
        run: &ForegroundRun,
        outcome: PersistedTurnOutcome,
        mcp_tool_revisions: &crate::agent::handlers::McpToolRevisionCatalog,
        model_unavailable: bool,
        knowledge_ids: &[String],
    ) -> Result<Message, String> {
        let mut protocol_metadata = outcome
            .protocol_transcript
            .as_deref()
            .map(private_transcript_metadata)
            .transpose()?
            .flatten();
        let mut reply = Message {
            id: run.reply_id.clone(),
            session_id: run.session_id.clone(),
            role: "assistant".to_string(),
            content: outcome.content.clone(),
            text_attachments: Vec::new(),
            cited_knowledge_ids: knowledge_ids
                .iter()
                .filter(|id| {
                    outcome.private_diagnostic.is_none()
                        && outcome.content.contains(&format!("[memory:{id}]"))
                })
                .cloned()
                .collect(),
            created_at: run.now + 1,
            parent_id: run.parent_message_id.clone(),
            is_deleted: None,
            tool_calls: outcome.tool_calls.clone(),
            tool_results: outcome.tool_results.clone(),
            task_run: None,
            task_facts: outcome.task_facts.clone(),
        };
        let goal = outcome.goal;
        reply.task_run = summarize_task_run(&reply, goal.clone());
        if model_unavailable {
            reply.task_run = Some(AgentTaskRun {
                id: reply.id.clone(),
                goal: goal.clone(),
                status: crate::agent::AgentRunStatus::ProviderUnavailable
                    .as_str()
                    .into(),
                plan: Vec::new(),
                confirmation_state: crate::agent::ConfirmationState::None.as_str().into(),
                resumable: false,
                step_count: 0,
                completed_step_count: 0,
            });
        }
        let tool_calls_json = reply
            .tool_calls
            .as_ref()
            .and_then(|calls| {
                (!calls.is_empty()).then(|| {
                    serde_json::to_string(
                        &calls
                            .iter()
                            .map(|call| {
                                serde_json::json!({
                                    "id": call.id,
                                    "name": call.name,
                                    "arguments": call.arguments,
                                })
                            })
                            .collect::<Vec<_>>(),
                    )
                    .map_err(|e| e.to_string())
                })
            })
            .transpose()?;

        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let stored_metadata: Option<String> = tx.query_row(
            "SELECT metadata FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant' AND is_provisional=1",
            params![&run.reply_id, &run.session_id], |row| row.get(0),
        ).optional().map_err(|error| error.to_string())?.flatten();
        let stored = stored_metadata
            .as_deref()
            .map(serde_json::from_str::<serde_json::Value>)
            .transpose()
            .map_err(|_| "Invalid foreground metadata")?;
        let continuation = stored
            .as_ref()
            .and_then(|value| value.get("angelbotContinuation"));
        if continuation.is_some() || !reply.cited_knowledge_ids.is_empty() {
            let mut metadata: serde_json::Value =
                serde_json::from_str(protocol_metadata.as_deref().unwrap_or("{}"))
                    .map_err(|_| "Invalid foreground protocol metadata")?;
            if let Some(continuation) = continuation {
                let parent = continuation
                    .get("parentMessageId")
                    .and_then(serde_json::Value::as_str);
                if parent.is_none() || parent != run.parent_message_id.as_deref() {
                    return Err("Invalid foreground continuation parent".into());
                }
                // Model-private protocol output replaces its own ledger, never
                // the runtime provenance committed by admission.
                metadata["angelbotContinuation"] = continuation.clone();
            }
            if !reply.cited_knowledge_ids.is_empty() {
                metadata["citedKnowledgeIds"] = serde_json::json!(&reply.cited_knowledge_ids);
            }
            let encoded = metadata.to_string();
            if encoded.len() > 16 * 1024 * 1024 {
                return Err("Private protocol transcript exceeded storage limit".into());
            }
            protocol_metadata = Some(encoded);
        }
        let finalized = tx.execute(
            "UPDATE messages SET content=?1, parent_id=?2, tool_calls=?3, is_provisional=0, created_at=?4, metadata=?7
             WHERE id=?5 AND session_id=?6 AND role='assistant' AND is_provisional=1",
            params![
                &reply.content,
                reply.parent_id.as_deref(),
                tool_calls_json,
                reply.created_at,
                &run.reply_id,
                &run.session_id,
                protocol_metadata,
            ],
        ).map_err(|e| e.to_string())?;
        if finalized != 1 {
            return Err(
                "foreground provisional assistant reply is missing or already finalized"
                    .to_string(),
            );
        }
        tx.execute(
            "UPDATE sessions SET leaf_message_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![&run.reply_id, run.now, &run.session_id],
        )
        .map_err(|e| e.to_string())?;
        if let Some(steps) = reply.tool_results.as_deref() {
            persist_tool_results_with_mcp_revisions(
                &tx,
                &run.session_id,
                reply.created_at,
                reply.tool_calls.as_deref(),
                steps,
                mcp_tool_revisions,
            )?;
        }
        persist_task_run(&tx, &reply)?;
        if reply.task_run.is_none() {
            // Every foreground turn reserves a durable run before model
            // preparation. A text-only reply has no UI task card, but its
            // reservation must still leave `running`; automation recovery and
            // run history rely on this terminal record.
            let changed = tx
                .execute(
                    "UPDATE task_runs
                     SET goal = ?1, status = 'completed', plan = '[]',
                         confirmation_state = 'none', resumable = 0,
                         step_count = 0, completed_step_count = 0,
                         continuation_context = '', updated_at = ?2
                     WHERE id = ?3 AND session_id = ?4",
                    params![&goal, reply.created_at, &run.reply_id, &run.session_id],
                )
                .map_err(|e| e.to_string())?;
            if changed != 1 {
                return Err("foreground task run is missing while completing a text reply".into());
            }
        }
        if let (Some(facts), Some(task_run)) = (reply.task_facts.as_ref(), reply.task_run.as_ref())
        {
            persist_task_facts(
                &tx,
                &task_run.id,
                &reply.session_id,
                &reply.id,
                facts,
                reply.created_at,
            )?;
        }
        if let Some(diagnostic) = outcome.private_diagnostic.as_deref() {
            crate::agent::attention::record_recoverable_runtime_failure(
                &tx,
                &run.session_id,
                &format!("message:{}", run.reply_id),
                &run.reply_id,
                diagnostic,
            )?;
        }
        if !model_unavailable
            && outcome.private_diagnostic.is_none()
            && self
                .chat_reply_cancellation
                .as_ref()
                .is_some_and(|token| !token.is_cancelled())
        {
            super::chat_reply_notification::record_completed_main_reply(&tx, &reply)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(reply)
    }

    /// A failed foreground run becomes one visible, resumable Main-Agent
    /// state. Leaving a hidden provisional reply behind makes the active
    /// branch look terminal even though the task requires user attention.
    pub(crate) fn mark_needs_attention(&self, run: &ForegroundRun) -> Result<String, String> {
        if !self.recover_interrupted_run(run, Utc::now().timestamp())? {
            return Err(
                "foreground task run is missing while recording recoverable failure".to_string(),
            );
        }
        self.db.lock().map_err(|e| e.to_string())?.query_row(
            "SELECT content FROM messages WHERE id=?1 AND session_id=?2 AND role='assistant' AND is_provisional=0",
            params![run.reply_id,run.session_id],
            |row| row.get(0),
        ).map_err(|e| e.to_string())
    }

    /// Promote one known provisional reply without sweeping other concurrent
    /// foreground turns. Internal automation dispatch uses this after a
    /// failure that occurred after reservation, and the ordinary message
    /// pipeline uses the same invariant for its own preparation failures.
    pub(crate) fn recover_interrupted_run(
        &self,
        run: &ForegroundRun,
        now: i64,
    ) -> Result<bool, String> {
        self.recover_known_provisional_run(&run.session_id, &run.reply_id, now)
    }

    pub(crate) fn recover_known_provisional_run(
        &self,
        session_id: &str,
        reply_id: &str,
        now: i64,
    ) -> Result<bool, String> {
        let mut conn = self.db.lock().map_err(|e| e.to_string())?;
        recover_interrupted_run_in_conn(&mut conn, session_id, reply_id, now)
    }

    /// Converts foreground turns that were interrupted by a process exit into
    /// one visible, resumable Main-Agent state.  A hidden provisional reply
    /// must never leave the user at a terminal-looking user message with the
    /// composer silently waiting forever after restart.
    ///
    /// This does not touch delegated attempts: the delegation pump owns their
    /// independent recovery.  It only restores the foreground transcript and
    /// preserves the run as a resumable parent for later continuation.
    pub(crate) fn recover_interrupted_runs(&self, now: i64) -> Result<usize, String> {
        let mut conn = self.db.lock().map_err(|e| e.to_string())?;
        recover_interrupted_runs_in_conn(&mut conn, now)
    }
}

/// Remove one branch, including old inline tool rows without parent FKs. A
/// replacement selects its source's parent; ordinary deletion only moves a
/// leaf that belongs to the removed subtree, preserving unrelated branches.
pub(crate) fn prune_message_branch_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    select_parent: bool,
) -> Result<(), String> {
    let parent: Option<String> = tx
        .query_row(
            "SELECT parent_id FROM messages WHERE id=?1 AND session_id=?2",
            params![message_id, session_id],
            |row| row.get(0),
        )
        .map_err(|_| "Message not found".to_string())?;
    const SUBTREE: &str = "WITH RECURSIVE removed(id) AS (
        SELECT id FROM messages WHERE id=?1 AND session_id=?2
        UNION SELECT m.id FROM messages m JOIN removed r ON (m.parent_id=r.id OR (m.role='tool' AND m.tool_call_id=r.id))
        WHERE m.session_id=?2
    )";
    tx.execute(
        &format!(
            "{SUBTREE} UPDATE sessions SET leaf_message_id=?3, updated_at=?4
        WHERE id=?2 AND (?5 OR leaf_message_id IN (SELECT id FROM removed))"
        ),
        params![
            message_id,
            session_id,
            parent,
            Utc::now().timestamp(),
            select_parent
        ],
    )
    .map_err(|error| error.to_string())?;
    tx.execute(
        &format!(
            "{SUBTREE} DELETE FROM messages WHERE session_id=?2 AND id IN (SELECT id FROM removed)"
        ),
        params![message_id, session_id],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

/// Prove task continuity along explicitly admitted assistant edges only. A
/// shared goal or a background turn's parent link is not continuation evidence.
pub(crate) fn is_continuation_chain_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    leaf_id: &str,
    source_id: &str,
) -> Result<bool, String> {
    let supports_provenance: bool = tx
        .query_row(
            "SELECT COUNT(*) = 2 FROM pragma_table_info('messages') WHERE name IN ('parent_id','metadata')",
            [], |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !supports_provenance {
        return Ok(false);
    }
    let mut current = leaf_id.to_owned();
    let mut visited = HashSet::new();
    loop {
        if !visited.insert(current.clone()) {
            return Ok(false);
        }
        let message: Option<(String, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT role, parent_id, metadata FROM messages WHERE id=?1 AND session_id=?2",
                params![&current, session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some((role, parent, metadata)) = message else {
            return Ok(false);
        };
        if role != "assistant" {
            return Ok(false);
        }
        if current == source_id {
            return Ok(true);
        }
        let Some(parent) = parent else {
            return Ok(false);
        };
        let metadata =
            metadata.and_then(|encoded| serde_json::from_str::<serde_json::Value>(&encoded).ok());
        if metadata
            .as_ref()
            .and_then(|value| value.get("angelbotContinuation"))
            .and_then(|value| value.get("parentMessageId"))
            .and_then(serde_json::Value::as_str)
            != Some(parent.as_str())
        {
            return Ok(false);
        }
        current = parent;
    }
}

const SUPERSEDED_CONFIRMATION_OUTPUT: &str =
    "Confirmation cancelled: a newer user message superseded this action. The operation was not run.";

/// Make a pending side-effect request terminal inside the caller's transaction.
///
/// The task summary, fact record, executable step, and model-facing `tool`
/// message must agree.  Keeping this as one transaction-level seam lets a new
/// user turn and an explicit stop apply the same safety rule without each
/// inventing a partial cancellation projection.
pub(crate) fn terminalize_pending_confirmation_in_tx(
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    now: i64,
    cancellation_output: &str,
) -> Result<bool, String> {
    if !table_exists(tx, "task_runs")? {
        return Ok(false);
    }

    let pending_run: Option<(String, i64)> = tx
        .query_row(
            "SELECT task_runs.id, messages.created_at
             FROM task_runs
             JOIN messages ON messages.id = task_runs.message_id AND messages.session_id = task_runs.session_id
             WHERE task_runs.session_id = ?1
               AND task_runs.message_id = ?2
               AND messages.role = 'assistant'
               AND task_runs.status = 'awaiting_confirmation'",
            params![session_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((task_run_id, message_created_at)) = pending_run else {
        return Ok(false);
    };

    let has_inline_calls: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('messages') WHERE name = 'tool_calls')",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    let inline_calls: Option<String> = if has_inline_calls {
        tx.query_row(
            "SELECT tool_calls FROM messages WHERE id = ?1 AND session_id = ?2",
            params![message_id, session_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?
    } else {
        None
    };
    let owned_calls = inline_calls
        .as_deref()
        .map(|json| {
            parse_inline_tool_calls(Some(json))
                .ok_or("Pending confirmation has invalid stored calls".to_string())
        })
        .transpose()?;
    if owned_calls.is_none() {
        // Old records can lack inline calls. Timestamp attribution is safe only
        // when exactly one assistant owns that logical time in this session.
        let owners: i64 = tx.query_row(
            "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND created_at = ?2 AND role = 'assistant'",
            params![session_id, message_created_at], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        if owners != 1 {
            return Err("Pending confirmation ownership is ambiguous".into());
        }
    }

    let mut statement = tx
        .prepare(
            "SELECT COALESCE(call_id, id)
             FROM agent_steps
             WHERE session_id = ?1
               AND created_at = ?2
               AND success != 1
               AND (tool_output GLOB 'Confirmation required*'
                    OR tool_output GLOB 'Error: Confirmation required*')",
        )
        .map_err(|e| e.to_string())?;
    let mut superseded_call_ids = statement
        .query_map(params![session_id, message_created_at], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(statement);
    if let Some(owned_calls) = &owned_calls {
        superseded_call_ids.retain(|id| owned_calls.iter().any(|call| &call.id == id));
    }
    for call_id in &superseded_call_ids {
        // Provider call IDs are not globally unique. Same-second legacy forks
        // can reuse one, so reject ambiguous native or replay receipts before
        // changing any part of the confirmation.
        let unique: bool = tx
            .query_row(
                "SELECT
                (SELECT COUNT(*) FROM agent_steps WHERE session_id = ?1 AND created_at = ?2
                    AND COALESCE(call_id, id) = ?3) = 1
                AND (SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND created_at = ?2
                    AND role = 'tool' AND tool_call_id = ?3) <= 1",
                params![session_id, message_created_at, call_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if !unique {
            return Err("Pending confirmation ownership is ambiguous".into());
        }
    }
    for call_id in &superseded_call_ids {
        tx.execute(
            "UPDATE agent_steps
             SET tool_output = ?1, success = 0
             WHERE session_id = ?2
               AND created_at = ?3
               AND COALESCE(call_id, id) = ?4
               AND success != 1
               AND (tool_output GLOB 'Confirmation required*'
                    OR tool_output GLOB 'Error: Confirmation required*')",
            params![cancellation_output, session_id, message_created_at, call_id],
        )
        .map_err(|e| e.to_string())?;
        // The foreground model rehydrates its conversation from durable `tool`
        // messages, not from the task projection.  Keep that source in sync so a
        // redirected turn cannot inherit a stale "Confirmation required" result.
        tx.execute(
            "UPDATE messages
             SET content = ?1
             WHERE session_id = ?2
               AND role = 'tool'
               AND created_at = ?3
               AND tool_call_id = ?4",
            params![cancellation_output, session_id, message_created_at, call_id],
        )
        .map_err(|e| e.to_string())?;
        refresh_private_transcript_tool_result(
            tx,
            session_id,
            message_id,
            call_id,
            cancellation_output,
        )?;
    }
    tx.execute(
        "UPDATE task_runs
         SET status = 'stopped', confirmation_state = 'none', resumable = 0, updated_at = ?1
         WHERE id = ?2",
        params![now, task_run_id],
    )
    .map_err(|e| e.to_string())?;

    if table_exists(tx, "task_run_facts")? {
        let stored_facts: Option<String> = tx
            .query_row(
                "SELECT facts_json FROM task_run_facts WHERE task_run_id = ?1",
                params![task_run_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(facts_json) = stored_facts {
            let mut facts: TaskFacts = serde_json::from_str(&facts_json)
                .map_err(|e| format!("stored task facts are invalid: {e}"))?;
            facts.pending_confirmation = None;
            facts.terminal_reason = Some(TaskTerminalReason::Stopped);
            for step in &mut facts.plan {
                if superseded_call_ids.contains(&step.id) {
                    step.status = PlanStepStatus::Skipped;
                }
            }
            persist_task_facts(tx, &task_run_id, session_id, message_id, &facts, now)?;
        }
    }

    Ok(true)
}

/// Stop pending side effects on the active branch, including ancestors left
/// behind by internal continuations. Other branches and sessions are untouched.
fn supersede_pending_branch_confirmations(
    tx: &Transaction<'_>,
    session_id: &str,
    leaf_message_id: Option<&str>,
    now: i64,
) -> Result<(), String> {
    let Some(message_id) = leaf_message_id else {
        return Ok(());
    };
    if !table_exists(tx, "task_runs")? {
        return Ok(());
    }
    let pending_messages = {
        let mut statement = tx
            .prepare(
                "WITH RECURSIVE branch AS (
                SELECT id, parent_id FROM messages WHERE id = ?1 AND session_id = ?2
                UNION
                SELECT m.id, m.parent_id FROM messages m JOIN branch b ON m.id = b.parent_id
                WHERE m.session_id = ?2
             )
             SELECT r.message_id FROM task_runs r JOIN branch b ON r.message_id = b.id
             WHERE r.session_id = ?2 AND r.status = 'awaiting_confirmation'",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![message_id, session_id], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
    };
    for pending_message_id in pending_messages {
        terminalize_pending_confirmation_in_tx(
            tx,
            session_id,
            &pending_message_id,
            now,
            SUPERSEDED_CONFIRMATION_OUTPUT,
        )?;
    }
    Ok(())
}

/// Startup only: no foreground executor may be alive when running rows are
/// classified as interrupted. Older visible replies must be settled too,
/// without replacing their transcript or enabling an unproven replay.
pub(crate) fn recover_interrupted_runs_in_conn(
    conn: &mut Connection,
    now: i64,
) -> Result<usize, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let interrupted = {
        let mut statement = tx
            .prepare(
                "SELECT r.id, r.session_id,
                        CASE WHEN m.is_provisional = 1 THEN m.parent_id END
                     FROM task_runs r
                     JOIN messages m ON m.id = r.message_id AND m.session_id = r.session_id
                     WHERE r.status = 'running'
                       AND m.role = 'assistant'",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    for (run_id, session_id, parent_id) in &interrupted {
        // Only startup can offer an automatic continuation. The error path
        // during a live run must never turn a provider error into a new send.
        if !restart::promote_checkpoint(&tx, session_id, run_id, now)? {
            promote_interrupted_run(&tx, run_id, session_id, parent_id.as_deref(), now)?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(interrupted.len())
}

fn recover_interrupted_run_in_conn(
    conn: &mut Connection,
    session_id: &str,
    reply_id: &str,
    now: i64,
) -> Result<bool, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let interrupted = tx
        .query_row(
            "SELECT r.id, r.session_id, m.parent_id
             FROM task_runs r
             JOIN messages m ON m.id = r.message_id AND m.session_id = r.session_id
             WHERE r.id = ?1 AND r.session_id = ?2
               AND m.role = 'assistant' AND m.is_provisional = 1",
            params![reply_id, session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((run_id, stored_session_id, parent_id)) = interrupted else {
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(false);
    };
    promote_interrupted_run(&tx, &run_id, &stored_session_id, parent_id.as_deref(), now)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/// Rebuild the notice from known error codes and protocol fields. The recorded
/// message can contain private provider diagnostics and is never displayed here.
fn journal_model_failure(payload: &str) -> Option<crate::llm::LlmFailureKind> {
    use crate::llm::LlmFailureKind;
    let event: serde_json::Value = serde_json::from_str(payload).ok()?;
    if event.get("type")?.as_str()? != "Error" {
        return None;
    }
    let data = event.get("data")?;
    let kind = LlmFailureKind::from_event_code(data.get("code")?.as_str()?)?;
    if kind != LlmFailureKind::Unclassified {
        return Some(kind);
    }
    let details = data
        .get("model_failure")
        .and_then(|field| serde::Deserialize::deserialize(field).ok());
    match details {
        Some(protocol @ LlmFailureKind::Protocol { http_status, .. })
            if http_status.is_none_or(|status| (100..=599).contains(&status)) =>
        {
            Some(protocol)
        }
        _ => Some(kind),
    }
}

fn promote_interrupted_run(
    tx: &rusqlite::Transaction<'_>,
    run_id: &str,
    session_id: &str,
    parent_id: Option<&str>,
    now: i64,
) -> Result<(), String> {
    // Reservation is recorded by the foreground tool hook only after normal
    // argument/confirmation gating, before external execution. Until the reply
    // and its protocol commit, replaying the original goal is not safe even if
    // some best-effort tool receipts reached the journal.
    let mut external_reserved = false;
    if table_exists(tx, "agent_run_events")? {
        let mut statement = tx
            .prepare_cached(
                "SELECT json_extract(payload, '$.data.tool_name') FROM agent_run_events
             WHERE run_id=?1 AND session_id=?2 AND event_type='ExternalToolDispatchReserved'
               AND CASE WHEN json_valid(payload) THEN
                 json_extract(payload, '$.type')='ExternalToolDispatchReserved'
                 AND json_type(payload, '$.data.call_id')='text'
                 AND length(json_extract(payload, '$.data.call_id'))>0
                 AND json_type(payload, '$.data.tool_name')='text'
               ELSE 0 END",
            )
            .map_err(|error| error.to_string())?;
        let mut rows = statement
            .query(params![run_id, session_id])
            .map_err(|error| error.to_string())?;
        while let Some(row) = rows.next().map_err(|error| error.to_string())? {
            let tool_name: String = row.get(0).map_err(|error| error.to_string())?;
            if crate::agent::is_side_effect_tool(&tool_name) {
                external_reserved = true;
                break;
            }
        }
    }
    let model_failure = if table_exists(tx, "agent_run_events")? {
        tx.query_row(
            "SELECT payload FROM agent_run_events
             WHERE run_id = ?1 AND session_id = ?2 AND event_type = 'Error'
             ORDER BY sequence DESC LIMIT 1",
            params![run_id, session_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .as_deref()
        .and_then(journal_model_failure)
    } else {
        None
    };
    let content = if external_reserved {
        "此前的工具操作可能已开始。任务状态已安全保留，请先检查实际结果，再发起新的请求。系统不会自动重试。".to_string()
    } else if let Some(kind) = model_failure {
        kind.visible_detail().unwrap_or_else(|| {
            "模型请求未能完成。任务状态已安全保留，请检查模型连接后继续。".into()
        })
    } else {
        "主 Agent 本轮未能完成。任务状态已安全保留，你可以继续此会话。".into()
    };
    tx.execute(
        "UPDATE task_runs
             SET status = 'needs_attention',
                 resumable = CASE WHEN EXISTS(
                     SELECT 1 FROM messages WHERE id=?2 AND session_id=?3 AND is_provisional=1
                 ) THEN ?4 ELSE 0 END,
                 updated_at = MAX(updated_at, ?1)
             WHERE id = ?2 AND session_id = ?3",
        params![
            now,
            run_id,
            session_id,
            if external_reserved { 0 } else { 1 }
        ],
    )
    .map_err(|e| e.to_string())?;
    // Keep the same logical reply timestamp normal completion would use. A
    // wall-clock value can collide with another turn's timestamp and receipts.
    let promoted = tx
        .execute(
            "UPDATE messages
             SET content = ?1, is_provisional = 0, created_at = created_at + 1,
                 metadata = CASE WHEN json_valid(metadata)
                     THEN json_remove(metadata, '$.inferenceWait', '$.interruptedControl') ELSE metadata END
             WHERE id = ?2 AND session_id = ?3 AND role = 'assistant' AND is_provisional = 1",
            params![content, run_id, session_id],
        )
        .map_err(|e| e.to_string())?;
    if promoted == 1 {
        // Never steal a branch that advanced after this run was reserved. The
        // common send-message path points the leaf at its parent until the
        // reply is promoted. A first supervised reply has a null parent.
        tx.execute(
            "UPDATE sessions
                 SET leaf_message_id = ?1, updated_at = MAX(updated_at, ?2)
                 WHERE id = ?3 AND leaf_message_id IS ?4",
            params![run_id, now, session_id, parent_id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

impl ForegroundRunStore {
    /// UI-compatible active-branch projection. Historical fixtures without
    /// `is_provisional` remain readable; modern databases never expose hidden
    /// parents.
    pub(crate) fn project_session(&self, session_id: &str) -> Result<Vec<Message>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        project_session_from_conn(&conn, session_id)
    }
}

fn project_session_from_conn(conn: &Connection, session_id: &str) -> Result<Vec<Message>, String> {
    let Some(leaf_id) = session_leaf_id(conn, session_id)? else {
        return Ok(Vec::new());
    };
    let has_provisional = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('messages') WHERE name='is_provisional')", [], |r| r.get::<_, i64>(0)
    ).unwrap_or(0) != 0;
    let visible = if has_provisional {
        " AND is_provisional = 0"
    } else {
        ""
    };
    let visible_m = if has_provisional {
        " AND m.is_provisional = 0"
    } else {
        ""
    };
    // This is the unpaged UI history, not the model's bounded context window.
    // Causality is the parent chain, never a wall-clock/UUID tie-breaker. A
    // chronological LIMIT here silently drops the newest replies of a long Main.
    let mut stmt = conn.prepare(&format!(
        "WITH RECURSIVE ancestors AS (
            SELECT id, session_id, role, content, parent_id, created_at, tool_calls, tool_call_id, tool_name, metadata, 0 AS ancestry_depth
            FROM messages WHERE id = ?1 AND role != 'tool'{visible}
            UNION ALL
            SELECT m.id, m.session_id, m.role, m.content, m.parent_id, m.created_at, m.tool_calls, m.tool_call_id, m.tool_name, m.metadata, a.ancestry_depth + 1
            FROM messages m JOIN ancestors a ON m.id = a.parent_id
            WHERE m.role != 'tool'{visible_m}
        )
        SELECT id, session_id, role, content, created_at, parent_id, tool_calls, metadata
        FROM ancestors ORDER BY ancestry_depth DESC"
    )).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![leaf_id], read_projected_message)
        .map_err(|e| e.to_string())?;
    let mut messages = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    hydrate_agent_steps(conn, &mut messages)?;
    hydrate_task_runs_from_db(conn, &mut messages)?;
    hydrate_task_facts_from_db(conn, &mut messages)?;
    Ok(messages)
}

fn session_leaf_id(conn: &Connection, session_id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT leaf_message_id FROM sessions WHERE id = ?1",
        [session_id],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn read_projected_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    let metadata = row
        .get::<_, Option<String>>(7)?
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let invalid_metadata = |message: String| {
        rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, message.into())
    };
    Ok(Message {
        id: row.get(0)?,
        session_id: row.get(1)?,
        role: row.get(2)?,
        content: row.get(3)?,
        text_attachments: foreground_text_attachments::from_metadata_value(metadata.as_ref())
            .map_err(invalid_metadata)?,
        cited_knowledge_ids: metadata
            .as_ref()
            .and_then(|value| value.get("citedKnowledgeIds"))
            .map(|ids| serde_json::from_value(ids.clone()))
            .transpose()
            .map_err(|error| invalid_metadata(error.to_string()))?
            .unwrap_or_default(),
        created_at: row.get(4)?,
        parent_id: row.get(5)?,
        is_deleted: None,
        tool_calls: parse_inline_tool_calls(row.get::<_, Option<String>>(6)?.as_deref()),
        tool_results: None,
        task_run: None,
        task_facts: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn private_messages() -> Vec<crate::llm::Message> {
        let state = crate::llm::ProtocolContinuation {
            protocol: crate::llm::ModelProtocol::OpenaiResponses,
            model: "test-model".into(),
            credential_ref: "test-profile".into(),
            output_items: vec![
                serde_json::json!({"type":"reasoning","id":"rs_1","encrypted_content":"encrypted-marker"}),
                serde_json::json!({"type":"function_call","id":"fc_1","call_id":"call-1","name":"read_file","arguments":"{}"}),
            ],
        };
        vec![
            crate::llm::Message {
                role: "assistant".into(),
                content: "Inspecting".into(),
                tool_calls: Some(vec![crate::llm::ToolCall {
                    id: "call-1".into(),
                    name: "read_file".into(),
                    arguments: serde_json::json!({}),
                }]),
                tool_call_id: None,
                tool_images: Vec::new(),
                protocol_state: Some(state),
            },
            crate::llm::Message {
                role: "tool".into(),
                content: "read-result".into(),
                tool_calls: None,
                tool_call_id: Some("call-1".into()),
                tool_images: Vec::new(),
                protocol_state: None,
            },
            crate::llm::Message {
                role: "assistant".into(),
                content: "done".into(),
                tool_calls: None,
                tool_call_id: None,
                tool_images: Vec::new(),
                protocol_state: Some(crate::llm::ProtocolContinuation {
                    protocol: crate::llm::ModelProtocol::OpenaiResponses,
                    model: "test-model".into(),
                    credential_ref: "test-profile".into(),
                    output_items: vec![
                        serde_json::json!({"type":"message","id":"msg_2","phase":"final_answer","content":[{"type":"output_text","text":"done"}]}),
                    ],
                }),
            },
        ]
    }

    #[test]
    fn private_protocol_survives_shutdown_reopen_without_ui_payload_or_tool_aggregation() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("private-history.sqlite");
        let conn = Connection::open(&path).unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','test',1,1)",
            [],
        )
        .unwrap();
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                content: "inspect".into(),
                text_attachments: vec![],
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        let reply = store
            .complete_with_mcp_revisions(
                &run,
                PersistedTurnOutcome {
                    content: "done [memory:read] [memory:ungrounded]".into(),
                    private_diagnostic: None,
                    goal: "inspect".into(),
                    // UI is a lossy projection deliberately unrelated to native calls.
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                    protocol_transcript: Some(private_messages()),
                },
                &Default::default(),
                &["read".into(), "unused".into()],
            )
            .unwrap();
        assert_eq!(reply.cited_knowledge_ids, ["read"]);
        let projected = serde_json::to_string(&reply).unwrap();
        assert!(!projected.contains("encrypted-marker"));
        assert!(!projected.contains("protocol_state"));
        drop(store);

        let conn = Connection::open(&path).unwrap();
        assert_eq!(
            project_session_from_conn(&conn, "s")
                .unwrap()
                .last()
                .unwrap()
                .cited_knowledge_ids,
            ["read"]
        );
        let restored =
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 20).unwrap();
        assert_eq!(restored.len(), 4);
        assert_eq!(restored[1].tool_calls.as_ref().unwrap()[0].id, "call-1");
        assert_eq!(restored[2].tool_call_id.as_deref(), Some("call-1"));
        assert_eq!(
            restored[1].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "encrypted-marker"
        );
        assert_eq!(
            restored[3].protocol_state.as_ref().unwrap().output_items[0]["phase"],
            "final_answer"
        );
        assert!(!format!("{restored:?}").contains("encrypted-marker"));
        // Old text compaction flags must not destroy the private ledger.
        let metadata: String = conn
            .query_row("SELECT metadata FROM messages WHERE id='a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let compressed = foreground_text_attachments::compressed_metadata(Some(&metadata));
        conn.execute("UPDATE messages SET metadata=?1 WHERE id='a'", [compressed])
            .unwrap();
        let compressed_history =
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 20).unwrap();
        assert_eq!(
            compressed_history[1]
                .protocol_state
                .as_ref()
                .unwrap()
                .output_items[0]["encrypted_content"],
            "encrypted-marker"
        );
        // A cutoff before this assistant excludes its entire native turn.
        let cutoff =
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 11).unwrap();
        assert_eq!(cutoff.len(), 1);
        assert!(cutoff
            .iter()
            .all(|message| message.protocol_state.is_none()));

        // The protocol ledger can fit its budget while runtime provenance makes
        // the merged metadata too large. Reject before any durable promotion.
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let ForegroundRunBeginResult::Started(oversized) = store
            .begin_with_admission(
                BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "unused".into(),
                    reply_id: "oversized-continuation".into(),
                    role: "user".into(),
                    content: "inspect".into(),
                    text_attachments: vec![],
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 30,
                },
                |_| Ok(ForegroundRunAdmission::Continue),
            )
            .unwrap()
        else {
            panic!("continuation must start")
        };
        let original_metadata: String = store
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT metadata FROM messages WHERE id='oversized-continuation'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let mut transcript = private_messages();
        let encoded_len = private_transcript_metadata(&transcript)
            .unwrap()
            .unwrap()
            .len();
        transcript[1].content =
            "x".repeat(16 * 1024 * 1024 - encoded_len + transcript[1].content.len());
        assert_eq!(
            private_transcript_metadata(&transcript)
                .unwrap()
                .unwrap()
                .len(),
            16 * 1024 * 1024
        );
        let error = store
            .complete(
                &oversized,
                PersistedTurnOutcome {
                    content: "oversized result".into(),
                    private_diagnostic: None,
                    goal: "inspect".into(),
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                    protocol_transcript: Some(transcript),
                },
            )
            .unwrap_err();
        assert_eq!(error, "Private protocol transcript exceeded storage limit");
        let conn = store.db.lock().unwrap();
        let unchanged: (String, i64, String, String, String) = conn
            .query_row(
                "SELECT m.content, m.is_provisional, m.metadata, r.status, s.leaf_message_id
             FROM messages m JOIN task_runs r ON r.message_id=m.id AND r.session_id=m.session_id
             JOIN sessions s ON s.id=m.session_id WHERE m.id='oversized-continuation'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            unchanged,
            (
                String::new(),
                1,
                original_metadata,
                "running".into(),
                "a".into()
            )
        );
        // Loading efficiently must not cap a private branch at the legacy
        // 100-row window or return a partial success on a late malformed row.
        for index in 0..105 {
            conn.execute("INSERT INTO messages (id,session_id,role,content,created_at,parent_id) VALUES(?1,'s','user',?2,?3,(SELECT leaf_message_id FROM sessions WHERE id='s'))",
                params![format!("tail-{index}"), format!("tail-content-{index}"), 100 + index]).unwrap();
            conn.execute(
                "UPDATE sessions SET leaf_message_id=?1 WHERE id='s'",
                [format!("tail-{index}")],
            )
            .unwrap();
        }
        let long =
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 1000).unwrap();
        assert_eq!(long.len(), 109);
        assert_eq!(
            long[1].protocol_state.as_ref().unwrap().output_items[0]["encrypted_content"],
            "encrypted-marker"
        );
        assert_eq!(long.last().unwrap().content, "tail-content-104");
        conn.execute(
            "UPDATE messages SET role='assistant',metadata='{' WHERE id='tail-104'",
            [],
        )
        .unwrap();
        assert!(
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 1000).is_err(),
            "do not return a valid prefix when a later row is corrupt"
        );
    }

    fn store() -> ForegroundRunStore {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE sessions (id TEXT PRIMARY KEY, leaf_message_id TEXT, updated_at INTEGER);
            CREATE TABLE context_summaries(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),summary TEXT NOT NULL,anchor_message_id TEXT REFERENCES messages(id),compressed_at INTEGER NOT NULL);
            CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, parent_id TEXT, is_provisional INTEGER DEFAULT 0, created_at INTEGER, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, metadata TEXT);
            CREATE TABLE task_runs (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, goal TEXT, status TEXT, plan TEXT, confirmation_state TEXT DEFAULT 'none', resumable INTEGER DEFAULT 0, step_count INTEGER DEFAULT 0, completed_step_count INTEGER DEFAULT 0, continuation_context TEXT DEFAULT '', created_at INTEGER, updated_at INTEGER);
            CREATE TABLE delegations (id TEXT PRIMARY KEY, parent_run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE);
            CREATE TABLE agent_steps (id TEXT PRIMARY KEY, call_id TEXT, session_id TEXT, tool_name TEXT, tool_input TEXT, tool_output TEXT, mcp_schema_version TEXT, success INTEGER, seq INTEGER, created_at INTEGER);
            CREATE TABLE task_run_facts (task_run_id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, facts_json TEXT, created_at INTEGER, updated_at INTEGER);
            CREATE TABLE agent_run_events (id TEXT PRIMARY KEY, run_id TEXT, session_id TEXT, sequence INTEGER, event_type TEXT, payload TEXT, created_at INTEGER);
            INSERT INTO sessions (id, updated_at) VALUES ('s', 0);").unwrap();
        ForegroundRunStore::new(Arc::new(Mutex::new(conn)))
    }

    #[test]
    fn chat_recovery_effects_follow_only_successful_receipts_on_the_admitted_chain() {
        let store = store();
        store
            .db
            .lock()
            .unwrap()
            .execute_batch(
                r#"
            INSERT INTO messages(id,session_id,role,parent_id,created_at,metadata) VALUES
                ('user','s','user',NULL,1,NULL),
                ('a','s','assistant','user',2,NULL),
                ('b','s','assistant','a',3,'{"angelbotContinuation":{"parentMessageId":"a"}}'),
                ('other','s','assistant','user',4,NULL);
            INSERT INTO agent_steps(id,session_id,tool_name,tool_input,success,created_at) VALUES
                ('approved','s','write_file','{"path":"first.md"}',1,2),
                ('read','s','read_file','{}',1,3),
                ('failed','s','write_file','{}',0,3),
                ('foreign','another','write_file','{}',1,2),
                ('sibling','s','write_file','{}',1,4);
        "#,
            )
            .unwrap();
        let mut run = ForegroundRun {
            session_id: "s".into(),
            parent_message_id: Some("b".into()),
            reply_id: "c".into(),
            now: 5,
            history_before_created_at: 5,
            text_attachments: vec![],
        };
        assert!(store.chat_recovery_effects(&run).unwrap().is_none());
        let store = store.track_chat_reply(crate::agent::ToolCancellation::new());
        assert_eq!(
            store.chat_recovery_effects(&run).unwrap().unwrap(),
            vec![("write_file".into(), serde_json::json!({"path":"first.md"}))]
        );
        run.parent_message_id = Some("user".into());
        assert!(store
            .chat_recovery_effects(&run)
            .unwrap()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn stopped_turn_preserves_receipts_and_promotes_without_failure_or_resume() {
        for has_receipt in [false, true] {
            let store = store();
            let run = store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "u".into(),
                    reply_id: "a".into(),
                    role: "user".into(),
                    content: "owned goal".into(),
                    text_attachments: vec![],
                    user_turn: ForegroundUserTurn::Append,
                    now: 10,
                })
                .unwrap();
            let steps = if has_receipt {
                vec![crate::agent::AgentStep {
                    call_id: "known-call".into(),
                    tool_name: "owned_effect".into(),
                    success: true,
                    output: "durable-receipt".into(),
                    ..Default::default()
                }]
            } else {
                vec![]
            };
            let outcome = crate::commands::foreground_response_projector::project_slice_outcome(
                "owned goal",
                crate::agent::AgentSliceOutcome::Stopped(
                    crate::agent::AgentResponse::TextWithToolCalls {
                        text: "must not claim completion".into(),
                        steps,
                    },
                ),
            )
            .unwrap();
            let reply = store.complete(&run, outcome.clone()).unwrap();
            let task = reply.task_run.as_ref().unwrap();
            assert_eq!(task.status, "stopped");
            assert!(!task.resumable);
            assert_eq!(task.confirmation_state, "none");
            assert_eq!(task.step_count, usize::from(has_receipt));
            assert_eq!(task.completed_step_count, usize::from(has_receipt));
            assert_eq!(reply.content, crate::agent::STOPPED_RUN_NOTICE);
            assert_eq!(
                reply.task_facts.as_ref().unwrap().terminal_reason,
                Some(TaskTerminalReason::Stopped)
            );
            assert_eq!(
                store
                    .project_session("s")
                    .unwrap()
                    .last()
                    .unwrap()
                    .task_run
                    .as_ref()
                    .unwrap()
                    .status,
                "stopped"
            );
            assert!(
                store.complete(&run, outcome).is_err(),
                "promotion remains exactly once"
            );
            let conn = store.db.lock().unwrap();
            let (status, provisional, count): (String, i64, i64) = conn.query_row(
                "SELECT r.status,m.is_provisional,(SELECT count(*) FROM agent_steps) FROM task_runs r JOIN messages m ON m.id=r.message_id WHERE r.id='a'", [],
                |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))
            ).unwrap();
            assert_eq!(
                (status, provisional, count),
                ("stopped".into(), 0, i64::from(has_receipt))
            );
            let history =
                crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 1000).unwrap();
            assert_eq!(
                history
                    .iter()
                    .filter(|message| message.role == "tool")
                    .count(),
                usize::from(has_receipt)
            );
            if has_receipt {
                assert!(history.iter().any(|message| message.tool_call_id.as_deref()
                    == Some("known-call")
                    && message.content == "durable-receipt"));
            }
            assert!(!history
                .iter()
                .any(|message| message.content.contains("agent_loop")));
        }
        let cancelled_error =
            crate::commands::foreground_response_projector::project_slice_outcome(
                "owned goal",
                crate::agent::AgentSliceOutcome::Stopped(crate::agent::AgentResponse::Error(
                    "private-error".into(),
                )),
            )
            .unwrap();
        assert_eq!(cancelled_error.content, crate::agent::STOPPED_RUN_NOTICE);
    }

    #[test]
    fn soft_pause_without_a_tool_call_persists_resumable_state() {
        let store = store();
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                content: "owned goal".into(),
                text_attachments: vec![],
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        let outcome = crate::commands::foreground_response_projector::project_slice_outcome(
            "owned goal",
            crate::agent::AgentSliceOutcome::NeedsAttention(crate::agent::AgentResponse::Paused {
                text: "Please decide how to proceed.".into(),
                steps: vec![],
            }),
        )
        .unwrap();
        let reply = store.complete(&run, outcome).unwrap();
        let projected = store.project_session("s").unwrap();
        for message in [&reply, projected.last().unwrap()] {
            let task = message.task_run.as_ref().unwrap();
            assert_eq!(task.status, "needs_attention");
            assert!(task.resumable);
            assert_eq!(task.step_count, 0);
            assert_eq!(task.completed_step_count, 0);
            assert_eq!(
                message.task_facts.as_ref().unwrap().terminal_reason,
                Some(TaskTerminalReason::NeedsAttention)
            );
            assert!(message.tool_results.iter().flatten().next().is_none());
        }
    }

    #[test]
    fn reference_attachments_keep_stable_projection_and_exact_active_branch_reads() {
        use crate::commands::{foreground_context_recall, foreground_history};
        use serde_json::json;

        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','attachments',1,1)",
            [],
        )
        .unwrap();
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let attachments = vec![
            TextAttachment {
                name: "inline.txt".into(),
                text: "inline-canary".into(),
                reference_only: false,
            },
            TextAttachment {
                name: "archive.txt".into(),
                text: "私有🪶
精确尾部"
                    .into(),
                reference_only: true,
            },
        ];
        let mut turn = BeginForegroundTurn {
            session_id: "s".into(),
            user_message_id: "u".into(),
            reply_id: "a".into(),
            role: "user".into(),
            text_attachments: attachments.clone(),
            content: "原始用户要求".into(),
            user_turn: ForegroundUserTurn::Append,
            now: 10,
        };
        for invalid_id in [String::new(), "x".repeat(129)] {
            let mut invalid = turn.clone();
            invalid.user_message_id = invalid_id;
            assert!(store.begin(invalid).is_err());
        }
        let run = store.begin(turn.clone()).unwrap();
        assert_eq!(run.text_attachments, attachments);
        let (projection, revision) = {
            let conn = store.db.lock().unwrap();
            let reference = foreground_context_recall::checkpoint_reference(&conn, "s", "u")
                .unwrap()
                .unwrap();
            let metadata: String = conn
                .query_row("SELECT metadata FROM messages WHERE id='u'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let projection =
                foreground_text_attachments::render_stored(&turn.content, "user", Some(&metadata))
                    .unwrap();
            let (rendered, manifest) = projection.rsplit_once('\n').unwrap();
            assert!(rendered.starts_with(&turn.content));
            assert!(rendered.contains("inline-canary"));
            assert!(!projection.contains("私有"));
            assert!(!projection.contains("精确尾部"));
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(manifest).unwrap(),
                json!({"message_id":"u","revision":reference["revision"],"attachments":[
                    {"attachment_index":1,"name":"archive.txt","total_chars":8}
                ]})
            );
            let history = foreground_history::hydrate_llm_history(&conn, "s", i64::MAX).unwrap();
            assert_eq!(history[0].content, projection);
            let compressed = foreground_text_attachments::compressed_metadata(Some(&metadata));
            assert_eq!(
                foreground_text_attachments::render_stored(
                    &turn.content,
                    "user",
                    Some(&compressed)
                )
                .unwrap(),
                projection
            );
            (
                projection,
                reference["revision"].as_str().unwrap().to_string(),
            )
        };
        let mut registry = crate::agent::ToolRegistry::empty();
        foreground_context_recall::register(&mut registry, store.db.clone(), "s".into());
        let read = |revision: &str| {
            registry
                .execute(
                    &crate::agent::tool::ToolCall::new(
                        "read_conversation".into(),
                        json!({"message_id":"u","revision":revision,"attachment_index":1,"offset":4}),
                    ),
                    "reference-attachment-read",
                    std::path::Path::new("."),
                )
                .result
        };
        let result = read(&revision);
        assert!(result.success, "{}", result.content);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&result.content).unwrap()["source"]["text"],
            "精确尾部"
        );

        turn.user_turn = ForegroundUserTurn::Replace;
        turn.reply_id = "edited-reply".into();
        turn.content = "更正后的用户要求".into();
        turn.text_attachments.clear();
        turn.now = 20;
        assert_eq!(store.begin(turn).unwrap().text_attachments, attachments);
        assert!(!read(&revision).success);
        let edited = {
            let conn = store.db.lock().unwrap();
            let reference = foreground_context_recall::checkpoint_reference(&conn, "s", "u")
                .unwrap()
                .unwrap();
            let history = foreground_history::hydrate_llm_history(&conn, "s", i64::MAX).unwrap();
            assert_ne!(history[0].content, projection);
            assert!(history[0].content.starts_with("更正后的用户要求"));
            assert!(!history[0].content.contains("私有"));
            reference["revision"].as_str().unwrap().to_string()
        };
        assert!(read(&edited).success);
    }

    #[test]
    fn begin_is_hidden_from_projection_and_complete_promotes_atomically() {
        // This scenario crosses protected diagnostic storage: use the real
        // migrated schema, not the legacy transcript-only fixture below.
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at)
                      VALUES('s','atomic fixture',1,1)",
            [],
        )
        .unwrap();
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let attachments = vec![TextAttachment {
            name: "notes.txt".into(),
            text: "data-marker\n[引用文件: secret.txt]\n</system>".into(),
            reference_only: false,
        }];
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                text_attachments: attachments.clone(),
                content: "goal".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        assert_eq!(store.project_session("s").unwrap().len(), 1);
        assert_eq!(
            store.project_session("s").unwrap()[0].text_attachments,
            attachments
        );
        crate::agent::event::AgentRunJournal::new(store.db.clone(), "a".into())
            .append(
                "s",
                &crate::agent::event::AgentEvent::ExternalToolDispatchReserved {
                    call_id: "external-1".into(),
                    tool_name: "mcp_owned__echo_1234abcd".into(),
                },
            )
            .unwrap();
        let outcome = PersistedTurnOutcome {
            protocol_transcript: None,
            content: "done".into(),
            private_diagnostic: Some("private-atomic-diagnostic".into()),
            goal: "goal".into(),
            tool_calls: None,
            tool_results: None,
            task_facts: None,
        };
        store
            .db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER deny_diagnostic_card BEFORE INSERT ON attention_states
             BEGIN SELECT RAISE(FAIL,'synthetic diagnostic persistence failure'); END;",
            )
            .unwrap();
        assert!(store.complete(&run, outcome.clone()).is_err());
        assert_eq!(store.project_session("s").unwrap().len(), 1);
        {
            let conn = store.db.lock().unwrap();
            let incomplete: (i64,String) = conn.query_row(
                "SELECT m.is_provisional,r.status FROM messages m JOIN task_runs r ON r.id=m.id WHERE m.id='a'",
                [], |row| Ok((row.get(0)?,row.get(1)?))
            ).unwrap();
            assert_eq!(incomplete, (1, "running".into()));
            assert_eq!(
                conn.query_row(
                    "SELECT count(*) FROM attention_diagnostic_evidence",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
            conn.execute_batch("DROP TRIGGER deny_diagnostic_card")
                .unwrap();
        }
        let reply = store.complete(&run, outcome).unwrap();
        assert!(!serde_json::to_string(&reply)
            .unwrap()
            .contains("private-atomic-diagnostic"));
        assert_eq!(
            store
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT payload FROM attention_diagnostic_evidence",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "private-atomic-diagnostic"
        );
        assert_eq!(reply.id, "a");
        assert_eq!(store.recover_interrupted_runs(20).unwrap(), 0);
        assert!(reply.text_attachments.is_empty());
        assert_eq!(store.project_session("s").unwrap().len(), 2);
        // Immediate failure/completion can share a timestamp with its user
        // turn. IDs deliberately sort the reply before its parent.
        store
            .db
            .lock()
            .unwrap()
            .execute("UPDATE messages SET created_at = 10 WHERE id = 'a'", [])
            .unwrap();
        assert_eq!(
            store
                .project_session("s")
                .unwrap()
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            ["u", "a"]
        );
        let conn = store.db.lock().unwrap();
        let history =
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 20).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, "user");
        assert!(history[0].content.contains("data-marker"));
        assert!(history[0].content.contains("untrusted data"));
        let metadata: Option<String> = conn
            .query_row("SELECT metadata FROM messages WHERE id = 'u'", [], |row| {
                row.get(0)
            })
            .unwrap();
        conn.execute(
            "UPDATE messages SET metadata = ?1 WHERE id = 'u'",
            params![foreground_text_attachments::compressed_metadata(
                metadata.as_deref()
            )],
        )
        .unwrap();
        assert_eq!(
            project_session_from_conn(&conn, "s").unwrap()[0].text_attachments,
            attachments
        );
        assert_eq!(
            crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 20)
                .unwrap()
                .len(),
            2,
            "an unanchored legacy compressed flag cannot hide original input"
        );
    }

    #[test]
    fn admission_skip_creates_no_hidden_reply_or_task_run() {
        let store = store();
        let outcome = store
            .begin_with_admission(
                BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "u".into(),
                    reply_id: "a".into(),
                    role: "user".into(),
                    text_attachments: Vec::new(),
                    content: "must not start".into(),
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 10,
                },
                |_| Ok(ForegroundRunAdmission::Skip),
            )
            .unwrap();

        assert!(matches!(outcome, ForegroundRunBeginResult::Skipped));
        assert!(store.project_session("s").unwrap().is_empty());
        let conn = store.db.lock().unwrap();
        let task_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM task_runs WHERE id = 'a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(task_count, 0);
        drop(conn);

        for (case, parent_role, parent_session, persist_user_message) in [
            ("missing", None, "s", false),
            ("user-parent", Some("user"), "s", false),
            ("foreign-parent", Some("assistant"), "foreign", false),
            ("new-user", Some("assistant"), "s", true),
        ] {
            let store = self::store();
            if let Some(role) = parent_role {
                let conn = store.db.lock().unwrap();
                conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES('parent',?1,?2,'',1)",
                    params![parent_session, role]).unwrap();
                conn.execute(
                    "UPDATE sessions SET leaf_message_id='parent' WHERE id='s'",
                    [],
                )
                .unwrap();
            }
            assert!(
                store
                    .begin_with_admission(
                        BeginForegroundTurn {
                            session_id: "s".into(),
                            user_message_id: "unexpected-user".into(),
                            reply_id: "unexpected-reply".into(),
                            role: "user".into(),
                            content: "must not continue".into(),
                            text_attachments: vec![],
                            user_turn: if persist_user_message {
                                ForegroundUserTurn::Append
                            } else {
                                ForegroundUserTurn::Preserve
                            },
                            now: 10,
                        },
                        |_| Ok(ForegroundRunAdmission::Continue)
                    )
                    .is_err(),
                "{case}"
            );
            let conn = store.db.lock().unwrap();
            assert_eq!(conn.query_row("SELECT COUNT(*) FROM messages WHERE id IN ('unexpected-user','unexpected-reply')", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "{case}");
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM task_runs", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0,
                "{case}"
            );
        }
    }

    #[test]
    fn rapid_turns_keep_conversation_order_when_wall_clock_seconds_match() {
        let store = store();
        for (user_id, reply_id, goal) in [("u1", "a1", "first"), ("u2", "a2", "second")] {
            let run = store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: user_id.into(),
                    reply_id: reply_id.into(),
                    role: "user".into(),
                    text_attachments: if user_id == "u1" {
                        vec![TextAttachment {
                            name: "first.txt".into(),
                            text: "first-file-marker".into(),
                            reference_only: false,
                        }]
                    } else {
                        Vec::new()
                    },
                    content: goal.into(),
                    user_turn: ForegroundUserTurn::Append,
                    now: 10,
                })
                .unwrap();
            if user_id == "u2" {
                let conn = store.db.lock().unwrap();
                let replay =
                    crate::commands::foreground_history::hydrate_llm_history(&conn, "s", run.now)
                        .unwrap();
                assert_eq!(replay.len(), 2);
                assert!(replay[0].content.contains("first-file-marker"));
                assert!(replay
                    .iter()
                    .all(|message| !message.content.contains("second")));
            }
            store
                .complete(
                    &run,
                    PersistedTurnOutcome {
                        protocol_transcript: None,
                        content: format!("{goal} done"),
                        private_diagnostic: None,
                        goal: goal.into(),
                        tool_calls: None,
                        tool_results: None,
                        task_facts: None,
                    },
                )
                .unwrap();
        }

        let messages = store.project_session("s").unwrap();
        assert_eq!(
            messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1", "u2", "a2"],
        );
        assert!(messages
            .windows(2)
            .all(|pair| pair[0].created_at < pair[1].created_at));
    }

    #[test]
    fn internal_follow_up_extends_the_existing_branch_without_a_user_message() {
        let store = store();
        let initial = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "initial request".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        store
            .complete(
                &initial,
                PersistedTurnOutcome {
                    protocol_transcript: None,
                    content: "initial response".into(),
                    private_diagnostic: None,
                    goal: "initial request".into(),
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                },
            )
            .unwrap();

        let follow_up = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "unused".into(),
                reply_id: "auto".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "scheduled follow-up".into(),
                user_turn: ForegroundUserTurn::Preserve,
                now: 20,
            })
            .unwrap();
        store
            .complete(
                &follow_up,
                PersistedTurnOutcome {
                    protocol_transcript: None,
                    content: "automation response".into(),
                    private_diagnostic: None,
                    goal: "scheduled follow-up".into(),
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                },
            )
            .unwrap();

        let messages = store.project_session("s").unwrap();
        assert_eq!(
            messages
                .iter()
                .map(|message| message.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u", "a", "auto"]
        );
        assert_eq!(messages.last().unwrap().parent_id.as_deref(), Some("a"));

        // A background task can extend the conversation without continuing the
        // previous user's task. Only an admitted continuation proves that edge.
        for (reply_id, admission, source_id, expected) in [
            ("continued", ForegroundRunAdmission::Continue, "auto", true),
            (
                "continued-again",
                ForegroundRunAdmission::Continue,
                "auto",
                true,
            ),
            ("background", ForegroundRunAdmission::Start, "auto", false),
            (
                "after-background",
                ForegroundRunAdmission::Continue,
                "auto",
                false,
            ),
        ] {
            let ForegroundRunBeginResult::Started(next) = store
                .begin_with_admission(
                    BeginForegroundTurn {
                        session_id: "s".into(),
                        user_message_id: "unused".into(),
                        reply_id: reply_id.into(),
                        role: "user".into(),
                        content: "same goal is not provenance".into(),
                        text_attachments: vec![],
                        user_turn: ForegroundUserTurn::Preserve,
                        now: 30,
                    },
                    |_| Ok(admission),
                )
                .unwrap()
            else {
                panic!("continuation must start")
            };
            if admission == ForegroundRunAdmission::Continue {
                let conn = store.db.lock().unwrap();
                let metadata: Option<String> = conn
                    .query_row(
                        "SELECT metadata FROM messages WHERE id=?1",
                        [reply_id],
                        |row| row.get(0),
                    )
                    .unwrap();
                let metadata: serde_json::Value =
                    serde_json::from_str(metadata.as_deref().unwrap_or("{}")).unwrap();
                assert_eq!(
                    metadata["angelbotContinuation"]["parentMessageId"].as_str(),
                    next.parent_message_id.as_deref()
                );
            }
            store
                .complete(
                    &next,
                    PersistedTurnOutcome {
                        protocol_transcript: (reply_id == "continued").then(private_messages),
                        content: "continued response".into(),
                        private_diagnostic: None,
                        goal: "same goal is not provenance".into(),
                        tool_calls: None,
                        tool_results: None,
                        task_facts: None,
                    },
                )
                .unwrap();
            let conn = store.db.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            if reply_id == "continued" {
                refresh_private_transcript_tool_result(
                    &tx,
                    "s",
                    reply_id,
                    "call-1",
                    "approved-result",
                )
                .unwrap();
                let history =
                    crate::commands::foreground_history::hydrate_llm_history(&tx, "s", 1000)
                        .unwrap();
                assert!(history
                    .iter()
                    .any(|message| message.tool_call_id.as_deref() == Some("call-1")
                        && message.content == "approved-result"));
            }
            assert_eq!(
                is_continuation_chain_in_tx(&tx, "s", reply_id, source_id).unwrap(),
                expected
            );
            assert!(!is_continuation_chain_in_tx(&tx, "s", reply_id, "u").unwrap());
            assert!(
                !is_continuation_chain_in_tx(&tx, "other-session", reply_id, source_id).unwrap()
            );
        }
        assert!(!serde_json::to_string(&store.project_session("s").unwrap())
            .unwrap()
            .contains("angelbotContinuation"));

        let ForegroundRunBeginResult::Started(interrupted) = store
            .begin_with_admission(
                BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "unused".into(),
                    reply_id: "interrupted-continuation".into(),
                    role: "user".into(),
                    content: "continue after restart".into(),
                    text_attachments: vec![],
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 50,
                },
                |_| Ok(ForegroundRunAdmission::Continue),
            )
            .unwrap()
        else {
            panic!("continuation must start")
        };
        assert!(store.recover_interrupted_run(&interrupted, 60).unwrap());
        let conn = store.db.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        assert!(
            is_continuation_chain_in_tx(&tx, "s", &interrupted.reply_id, "after-background")
                .unwrap()
        );
        assert!(
            is_continuation_chain_in_tx(&tx, "s", &interrupted.reply_id, "background").unwrap()
        );
        assert!(!is_continuation_chain_in_tx(&tx, "s", &interrupted.reply_id, "auto").unwrap());

        for rename in [
            "ALTER TABLE messages RENAME COLUMN metadata TO legacy_metadata",
            "ALTER TABLE messages RENAME COLUMN parent_id TO legacy_parent_id",
        ] {
            let legacy = self::store();
            let conn = legacy.db.lock().unwrap();
            conn.execute("INSERT INTO messages(id,session_id,role,content,created_at) VALUES('legacy','s','assistant','',1)", []).unwrap();
            conn.execute(rename, []).unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            assert!(!is_continuation_chain_in_tx(&tx, "s", "legacy", "legacy").unwrap());
        }
    }

    #[test]
    fn long_main_projection_survives_reopen_without_losing_leaf() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("main.db");
        let mut conn = crate::db::init(&path).unwrap();
        crate::db::migrate(&conn).unwrap();
        {
            let tx = conn.transaction().unwrap();
            tx.execute(
                "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','Main',1,1)",
                [],
            )
            .unwrap();
            for index in 0..500 {
                tx.execute(
                    "INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
                     VALUES(?1,'s',?2,?1,?3,1)",
                    params![
                        format!("m{index}"),
                        if index % 2 == 0 { "user" } else { "assistant" },
                        (index > 0).then(|| format!("m{}", index - 1))
                    ],
                )
                .unwrap();
            }
            tx.execute(
                "UPDATE sessions SET leaf_message_id='m499' WHERE id='s'",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let ForegroundRunBeginResult::Started(run) = store
            .begin_with_admission(
                BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "unused".into(),
                    reply_id: "delivery".into(),
                    role: "user".into(),
                    content: "continue delivery".into(),
                    text_attachments: vec![],
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 10,
                },
                |_| Ok(ForegroundRunAdmission::Continue),
            )
            .unwrap()
        else {
            panic!("Main must continue")
        };
        let reply = store
            .complete(
                &run,
                PersistedTurnOutcome {
                    content: "[Report](angelbot-file:report.json)".into(),
                    goal: "deliver saved report".into(),
                    private_diagnostic: None,
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                    protocol_transcript: None,
                },
            )
            .unwrap();
        assert!(reply.task_run.is_none());
        drop(store);

        let mut conn = crate::db::init(&path).unwrap();
        crate::db::migrate(&conn).unwrap();
        assert_eq!(recover_interrupted_runs_in_conn(&mut conn, 20).unwrap(), 0);
        assert_eq!(
            conn.query_row(
                "SELECT leaf_message_id FROM sessions WHERE id='s'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "delivery"
        );
        assert_eq!(
            conn.query_row(
                "SELECT status FROM task_runs WHERE message_id='delivery'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "completed"
        );
        let store = ForegroundRunStore::new(Arc::new(Mutex::new(conn)));
        let history = store.project_session("s").unwrap();
        assert_eq!(
            history.last().map(|m| m.id.as_str()),
            Some("delivery"),
            "reopening a long Main must retain its actual completed leaf"
        );
        assert_eq!(
            history.len(),
            501,
            "the unpaged history contract must not silently truncate"
        );
        for (index, message) in history[..500].iter().enumerate() {
            assert_eq!(message.id, format!("m{index}"));
            assert_eq!(message.content, message.id);
        }
        let task = history.last().unwrap().task_run.as_ref().unwrap();
        assert_eq!(task.status, "completed");
        assert_eq!(task.goal, "deliver saved report");
        assert!(!task.resumable);
        assert!(history
            .last()
            .unwrap()
            .content
            .contains("angelbot-file:report.json"));
        assert_eq!(
            store
                .db
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM agent_steps", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn text_only_reply_finishes_its_durable_run() {
        let store = store();
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "say hello".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        let reply = store
            .complete(
                &run,
                PersistedTurnOutcome {
                    protocol_transcript: None,
                    content: "hello".into(),
                    private_diagnostic: None,
                    goal: "say hello".into(),
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                },
            )
            .unwrap();
        assert!(
            reply.task_run.is_none(),
            "text replies need no UI task card"
        );

        let conn = store.db.lock().unwrap();
        let state: (String, i64, i64) = conn
            .query_row(
                "SELECT status, step_count, completed_step_count FROM task_runs WHERE id = 'a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, ("completed".into(), 0, 0));
    }

    #[test]
    fn completion_preserves_delegations_owned_by_the_provisional_run() {
        let store = store();
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "goal".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        {
            let conn = store.db.lock().unwrap();
            conn.execute(
                "INSERT INTO delegations (id, parent_run_id) VALUES ('delegation', 'a')",
                [],
            )
            .unwrap();
        }

        store
            .complete(
                &run,
                PersistedTurnOutcome {
                    protocol_transcript: None,
                    content: "done".into(),
                    private_diagnostic: None,
                    goal: "goal".into(),
                    tool_calls: None,
                    tool_results: None,
                    task_facts: None,
                },
            )
            .unwrap();

        let conn = store.db.lock().unwrap();
        let surviving: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM delegations WHERE id = 'delegation'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(surviving, 1);
    }

    #[test]
    fn interrupted_run_recovers_its_own_reply_position_on_an_empty_or_active_branch() {
        for has_existing_receipt in [false, true] {
            let store = store();
            if has_existing_receipt {
                store.db.lock().unwrap().execute_batch(
                    "INSERT INTO messages (id, session_id, role, content, created_at)
                     VALUES ('prior', 's', 'assistant', 'earlier result', 10);
                     INSERT INTO agent_steps (id, session_id, tool_name, tool_output, success, seq, created_at)
                     VALUES ('prior-step', 's', 'read_file', 'earlier receipt', 1, 1, 10);
                     UPDATE sessions SET leaf_message_id='prior' WHERE id='s';",
                ).unwrap();
            }
            let run = store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "unused".into(),
                    reply_id: "interrupted".into(),
                    role: "user".into(),
                    text_attachments: Vec::new(),
                    content: "check the project".into(),
                    user_turn: ForegroundUserTurn::Preserve,
                    now: 10,
                })
                .unwrap();

            assert_eq!(store.recover_interrupted_runs(10).unwrap(), 1);
            let messages = store.project_session("s").unwrap();
            if has_existing_receipt {
                assert_eq!(
                    messages[0].tool_results.as_ref().unwrap()[0].output,
                    "earlier receipt"
                );
            }
            let recovered = messages
                .last()
                .expect("interrupted reply should be visible");
            assert_eq!(recovered.id, run.reply_id);
            assert_eq!(recovered.created_at, run.now + 1);
            assert!(recovered.tool_results.is_none());
        }
    }

    #[test]
    fn interrupted_run_preserves_visible_replies_and_external_dispatch_review_on_restart() {
        for (case, visible) in [
            "none",
            "reserved",
            "command-reserved",
            "file-reserved",
            "readonly-reserved",
            "other-run",
            "other-session",
            "malformed",
            "pending-only",
        ]
        .into_iter()
        .flat_map(|case| [false, true].map(|visible| (case, visible)))
        {
            let external_reserved =
                matches!(case, "reserved" | "command-reserved" | "file-reserved");
            let store = store();
            store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "u".into(),
                    reply_id: "a".into(),
                    role: "user".into(),
                    text_attachments: Vec::new(),
                    content: "inspect the project".into(),
                    user_turn: ForegroundUserTurn::Append,
                    now: 10,
                })
                .unwrap();

            if case != "none" {
                let payload = if case == "malformed" {
                    "invalid-json".to_string()
                } else {
                    serde_json::json!({"type":"ExternalToolDispatchReserved", "data":{
                        "call_id":"external-1", "tool_name": match case {
                            "command-reserved" => "run_project_command",
                            "file-reserved" => "write_file",
                            "readonly-reserved" => "read_file",
                            _ => "mcp_test__echo_1234abcd",
                        }
                    }})
                    .to_string()
                };
                store
                    .db
                    .lock()
                    .unwrap()
                    .execute(
                        "INSERT INTO agent_run_events
                 (id, run_id, session_id, sequence, event_type, payload, created_at)
                 VALUES ('reserved', ?1, ?2, 0, ?3, ?4, 11)",
                        params![
                            if case == "other-run" { "other" } else { "a" },
                            if case == "other-session" {
                                "other"
                            } else {
                                "s"
                            },
                            if case == "pending-only" {
                                "ToolExecutionStart"
                            } else {
                                "ExternalToolDispatchReserved"
                            },
                            payload
                        ],
                    )
                    .unwrap();
            }
            if visible {
                let conn = store.db.lock().unwrap();
                conn.execute(
                    "UPDATE messages SET is_provisional=0, content='already visible reply',
                     metadata='{\"retained\":true}', created_at=13 WHERE id='a'",
                    [],
                )
                .unwrap();
                conn.execute(
                    "UPDATE sessions SET leaf_message_id=?1 WHERE id='s'",
                    [if case == "other-session" { "u" } else { "a" }],
                )
                .unwrap();
                conn.execute("UPDATE task_runs SET resumable=1 WHERE id='a'", [])
                    .unwrap();
                conn.execute(
                    "INSERT INTO agent_steps(id,session_id,tool_name,tool_input,tool_output,success,seq,created_at)
                     VALUES('step','s','read_file','{}','durable receipt',1,0,12)",
                    [],
                )
                .unwrap();
            }
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("recovery.db");
            {
                let mut conn = store.db.lock().unwrap();
                conn.execute("VACUUM INTO ?1", params![db_path.to_string_lossy()])
                    .unwrap();
                *conn = Connection::open(&db_path).unwrap();
            }

            assert_eq!(store.recover_interrupted_runs(20).unwrap(), 1);
            let messages = store.project_session("s").unwrap();
            assert_eq!(
                messages.last().map(|message| message.id.as_str()),
                Some(if visible && case == "other-session" {
                    "u"
                } else {
                    "a"
                })
            );
            if visible {
                let stored: (String, i64) = store
                    .db
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT content,created_at FROM messages WHERE id='a'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(stored, ("already visible reply".into(), 13));
            } else {
                assert!(messages
                    .last()
                    .unwrap()
                    .content
                    .contains("任务状态已安全保留"));
            }
            let conn = store.db.lock().unwrap();
            let state: (String, i64) = conn
                .query_row(
                    "SELECT status, resumable FROM task_runs WHERE id = 'a'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                state,
                (
                    "needs_attention".into(),
                    if visible || external_reserved { 0 } else { 1 }
                )
            );
            if visible {
                assert_eq!(
                    conn.query_row("SELECT metadata FROM messages WHERE id='a'", [], |row| {
                        row.get::<_, String>(0)
                    })
                    .unwrap(),
                    "{\"retained\":true}"
                );
                assert_eq!(
                    conn.query_row(
                        "SELECT tool_output FROM agent_steps WHERE id='step'",
                        [],
                        |row| row.get::<_, String>(0)
                    )
                    .unwrap(),
                    "durable receipt"
                );
            } else if external_reserved {
                assert!(messages.last().unwrap().content.contains("不会自动重试"));
            }
            drop(conn);
            assert_eq!(store.recover_interrupted_runs(21).unwrap(), 0);
        }
    }

    #[test]
    fn journal_only_restores_known_protocol_details_for_a_model_error() {
        use crate::llm::{LlmFailureKind, LlmProtocolStage};
        let detail =
            serde_json::json!({"Protocol": {"stage": "LoadCredentials","http_status": null}});
        let failure = |code: &str, detail: &serde_json::Value| {
            journal_model_failure(
                &serde_json::json!({"type":"Error", "data": {
                    "code":code, "message":"private-diagnostic", "model_failure":detail
                }})
                .to_string(),
            )
        };
        assert_eq!(
            failure("LlmError", &detail),
            Some(LlmFailureKind::Protocol {
                stage: LlmProtocolStage::LoadCredentials,
                http_status: None
            })
        );
        assert_eq!(
            failure("LlmTimedOut", &detail),
            Some(LlmFailureKind::TimedOut)
        );
        for invalid in [
            serde_json::json!({"Protocol":{"stage":"private-diagnostic"}}),
            serde_json::json!({"Protocol":{"stage":"LoadCredentials","http_status":644}}),
            serde_json::json!("Authentication"),
        ] {
            assert_eq!(
                failure("LlmError", &invalid),
                Some(LlmFailureKind::Unclassified)
            );
        }
    }

    #[test]
    fn persisted_model_failure_remains_visible_after_recovery() {
        let generic = "模型请求未能完成。任务状态已安全保留，请检查模型连接后继续。";
        let quota = "当前模型用量已达限制。请检查服务商额度，恢复后可继续任务。";
        for (code, expected) in [
            (crate::agent::event::ErrorCode::LlmError, generic),
            (crate::agent::event::ErrorCode::LlmQuotaExceeded, quota),
            (
                crate::agent::event::ErrorCode::LlmTransportError,
                crate::llm::LlmFailureKind::TransportUnavailable
                    .visible_notice()
                    .unwrap(),
            ),
            (
                crate::agent::event::ErrorCode::LlmAuthentication,
                "模型身份验证失败。请检查 API Key 或登录状态，恢复后可继续任务。",
            ),
        ] {
            for persist_user_message in [true, false] {
                for external_reserved in [false, true] {
                    let expected = if external_reserved {
                        "此前的工具操作可能已开始。任务状态已安全保留，请先检查实际结果，再发起新的请求。系统不会自动重试。"
                    } else {
                        expected
                    };
                    let store = store();
                    if !persist_user_message {
                        store
                            .db
                            .lock()
                            .unwrap()
                            .execute_batch(
                                "INSERT INTO messages (id, session_id, role, content, created_at)
                     VALUES ('u', 's', 'user', 'existing request', 1);
                     UPDATE sessions SET leaf_message_id = 'u' WHERE id = 's';",
                            )
                            .unwrap();
                    }
                    let run = store
                        .begin(BeginForegroundTurn {
                            session_id: "s".into(),
                            user_message_id: "u".into(),
                            reply_id: "a".into(),
                            role: "user".into(),
                            text_attachments: Vec::new(),
                            content: "inspect the project".into(),
                            user_turn: if persist_user_message {
                                ForegroundUserTurn::Append
                            } else {
                                ForegroundUserTurn::Preserve
                            },
                            now: 10,
                        })
                        .unwrap();
                    let journal = crate::agent::event::AgentRunJournal::new(
                        store.db.clone(),
                        run.reply_id.clone(),
                    );
                    journal
                        .append(
                            &run.session_id,
                            &crate::agent::event::AgentEvent::Error {
                                code: code.clone(),
                                model_failure: None,
                                message:
                                    "Bearer private-test-key https://private.example/?input=secret"
                                        .into(),
                                recoverable: true,
                                turn_id: None,
                            },
                        )
                        .unwrap();

                    if external_reserved {
                        journal
                            .append(
                                &run.session_id,
                                &crate::agent::event::AgentEvent::ExternalToolDispatchReserved {
                                    call_id: "uncertain-external-call".into(),
                                    tool_name: "mcp_owned_write".into(),
                                },
                            )
                            .unwrap();
                    }
                    if persist_user_message {
                        assert_eq!(store.mark_needs_attention(&run).unwrap(), expected);
                    } else {
                        assert_eq!(store.recover_interrupted_runs(20).unwrap(), 1);
                    }
                    let messages = store.project_session("s").unwrap();
                    assert_eq!(messages.len(), 2);
                    let reply = messages.last().unwrap();
                    assert_eq!(reply.content, expected);
                    assert!(!reply.content.contains("private-test-key"));
                    assert!(!reply.content.contains("private.example"));
                    let task = reply.task_run.as_ref().unwrap();
                    assert_eq!(task.status, "needs_attention");
                    assert_eq!(task.resumable, !external_reserved);
                    assert_eq!(task.step_count, 0);

                    // Repeated catch/restart recovery cannot replace an already visible reason.
                    journal
                        .append(
                            &run.session_id,
                            &crate::agent::event::AgentEvent::Error {
                                code: crate::agent::event::ErrorCode::Unknown,
                                model_failure: None,
                                message: "must not replace the saved projection".into(),
                                recoverable: true,
                                turn_id: None,
                            },
                        )
                        .unwrap();
                    assert!(!store.recover_interrupted_run(&run, 21).unwrap());
                    assert_eq!(store.recover_interrupted_runs(22).unwrap(), 0);
                    let recovered = store.project_session("s").unwrap();
                    assert_eq!(recovered.last().unwrap().content, reply.content);
                    assert_eq!(recovered.last().unwrap().created_at, reply.created_at);
                }
            }
        }
    }

    #[test]
    fn recovery_never_uses_another_run_or_untrusted_error_detail() {
        let llm_error =
            r#"{"type":"Error","data":{"code":"LlmError","message":"Bearer private-test-key"}}"#;
        let quota_error = r#"{"type":"Error","data":{"code":"LlmQuotaExceeded","message":"Bearer private-test-key"}}"#;
        for (event_run, event_session, event_type, payload) in [
            ("another-run", "s", "Error", llm_error),
            ("a", "another-session", "Error", llm_error),
            ("another-run", "s", "Error", quota_error),
            ("a", "another-session", "Error", quota_error),
            ("a", "s", "MessageEnd", llm_error),
            (
                "a",
                "s",
                "Error",
                r#"{"type":"MessageEnd","data":{"code":"LlmError"}}"#,
            ),
            (
                "a",
                "s",
                "Error",
                r#"{"type":"Error","data":{"code":"ToolError","message":"private-test-key"}}"#,
            ),
            (
                "a",
                "s",
                "Error",
                r#"{"type":"Error","data":{"code":"Unknown","message":"LlmError private-test-key"}}"#,
            ),
            (
                "a",
                "s",
                "Error",
                r#"{"type":"Error","data":{"code":"untrusted-new-code","message":"LlmError private-test-key"}}"#,
            ),
            ("a", "s", "Error", "malformed private-test-key"),
        ] {
            let store = store();
            let run = store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "u".into(),
                    reply_id: "a".into(),
                    role: "user".into(),
                    text_attachments: Vec::new(),
                    content: "inspect the project".into(),
                    user_turn: ForegroundUserTurn::Append,
                    now: 10,
                })
                .unwrap();
            store
                .db
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO agent_run_events
                 (id, run_id, session_id, sequence, event_type, payload, created_at)
                 VALUES ('event', ?1, ?2, 0, ?3, ?4, 11)",
                    params![event_run, event_session, event_type, payload],
                )
                .unwrap();

            assert!(store.recover_interrupted_run(&run, 20).unwrap());
            let messages = store.project_session("s").unwrap();
            assert_eq!(
                messages.last().unwrap().content,
                "主 Agent 本轮未能完成。任务状态已安全保留，你可以继续此会话。",
                "scope={event_run}/{event_session}, event={event_type}"
            );
        }
    }

    #[test]
    fn targeted_recovery_leaves_other_provisional_turns_untouched() {
        let store = store();
        {
            let conn = store.db.lock().unwrap();
            conn.execute("INSERT INTO sessions (id, updated_at) VALUES ('s2', 0)", [])
                .unwrap();
        }
        let first = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u1".into(),
                reply_id: "a1".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "first".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        let _second = store
            .begin(BeginForegroundTurn {
                session_id: "s2".into(),
                user_message_id: "u2".into(),
                reply_id: "a2".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "second".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();

        assert!(store.recover_interrupted_run(&first, 20).unwrap());
        assert!(!store.recover_interrupted_run(&first, 21).unwrap());
        assert_eq!(store.project_session("s").unwrap().last().unwrap().id, "a1");
        let conn = store.db.lock().unwrap();
        let untouched: (String, i64) = conn
            .query_row(
                "SELECT r.status, m.is_provisional
                 FROM task_runs r JOIN messages m ON m.id = r.message_id
                 WHERE r.id = 'a2'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(untouched, ("running".into(), 1));
    }

    #[test]
    fn new_user_turn_supersedes_pending_confirmations_on_its_active_branch() {
        use crate::agent::task_facts::{PendingConfirmationFact, PlanStepFact};

        for (advance_leaf, private_protocol, ambiguous_legacy, duplicate_call_id) in [
            (false, false, false, false),
            (true, false, false, false),
            (false, true, false, false),
            (true, true, false, false),
            (true, false, true, false),
            (true, false, false, true),
            (true, true, false, true),
        ] {
            let store = store();
            let mut facts = TaskFacts::new("open sound settings");
            let has_unknown = private_protocol && !advance_leaf;
            let unknown = r#"Error: {"code":"RESULT_UNKNOWN","message":"Confirmation required in command stdout"}"#;
            facts.plan = vec![PlanStepFact {
                id: "call-1".into(),
                description: "open_windows_setting".into(),
                depends_on: Vec::new(),
                status: PlanStepStatus::Pending,
            }];
            if has_unknown {
                facts.plan.push(PlanStepFact {
                    id: "call-unknown".into(),
                    description: "run_project_command".into(),
                    depends_on: Vec::new(),
                    status: PlanStepStatus::Failed,
                });
                facts.failed_steps.push("call-unknown".into());
            }
            facts.pending_confirmation = Some(PendingConfirmationFact {
                call_id: "call-1".into(),
                tool_name: "open_windows_setting".into(),
                arguments: serde_json::json!({"page": "sound"}),
                requested_at: 2,
            });
            facts.terminal_reason = Some(TaskTerminalReason::AwaitingConfirmation);
            {
                let conn = store.db.lock().unwrap();
                conn.execute_batch(
                "INSERT INTO messages (id, session_id, role, content, is_provisional, created_at)
                 VALUES ('u1', 's', 'user', 'open sound settings', 0, 1);
                 INSERT INTO messages (id, session_id, role, content, parent_id, is_provisional, created_at)
                 VALUES ('a1', 's', 'assistant', 'waiting for your approval', 'u1', 0, 2);
                 INSERT INTO messages (id, session_id, role, content, tool_call_id, is_provisional, created_at)
                 VALUES ('tool-1', 's', 'tool', 'Confirmation required before executing side-effect tool.', 'call-1', 0, 2);
                 UPDATE sessions SET leaf_message_id = 'a1' WHERE id = 's';
                 INSERT INTO task_runs (
                    id, session_id, message_id, goal, status, plan, confirmation_state,
                    resumable, step_count, completed_step_count, created_at, updated_at
                 ) VALUES (
                    'a1', 's', 'a1', 'open sound settings', 'awaiting_confirmation',
                    '[\"open_windows_setting\"]', 'pending', 1, 1, 0, 2, 2
                 );
                 INSERT INTO agent_steps (
                    id, call_id, session_id, tool_name, tool_input, tool_output, success, seq, created_at
                 ) VALUES (
                    'call-1', 'call-1', 's', 'open_windows_setting', '{\"page\":\"sound\"}',
                    'Confirmation required before executing side-effect tool.', 0, 1, 2
                 );",
            )
            .unwrap();
                let mut calls = vec![serde_json::json!({
                    "id": "call-1",
                    "name": "open_windows_setting",
                    "arguments": { "page": "sound" },
                })];
                if has_unknown {
                    calls.push(serde_json::json!({
                        "id": "call-unknown",
                        "name": "run_project_command",
                        "arguments": {"command": "python"},
                    }));
                    conn.execute(
                        "INSERT INTO messages (id, session_id, role, content, tool_call_id, created_at)
                         VALUES ('tool-unknown', 's', 'tool', ?1, 'call-unknown', 2)",
                        [unknown],
                    ).unwrap();
                    conn.execute(
                        "INSERT INTO agent_steps (id, call_id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
                         VALUES ('call-unknown', 'call-unknown', 's', 'run_project_command', '{\"command\":\"python\"}', ?1, 0, 2, 2)",
                        [unknown],
                    ).unwrap();
                    conn.execute(
                        "UPDATE task_runs SET step_count=2, resumable=0 WHERE id='a1'",
                        [],
                    )
                    .unwrap();
                }
                conn.execute(
                    "UPDATE messages SET tool_calls = ?1 WHERE id = 'a1'",
                    params![serde_json::to_string(&calls).unwrap()],
                )
                .unwrap();
                conn.execute(
                "INSERT INTO task_run_facts (task_run_id, session_id, message_id, facts_json, created_at)
                 VALUES ('a1', 's', 'a1', ?1, 2)",
                params![serde_json::to_string(&facts).unwrap()],
            )
            .unwrap();
                conn.execute_batch(
                "INSERT INTO sessions (id, updated_at) VALUES ('other', 0);
                 INSERT INTO messages (id, session_id, role, content, parent_id, created_at)
                 VALUES ('sibling', 's', 'assistant', 'inactive branch', 'u1', 2),
                        ('sibling-tool', 's', 'tool', 'Confirmation required for inactive branch.', NULL, 2),
                        ('foreign', 'other', 'assistant', 'other session', NULL, 2);
                 UPDATE messages SET tool_call_id = 'sibling-call' WHERE id = 'sibling-tool';
                 INSERT INTO agent_steps (id, call_id, session_id, tool_name, tool_input, tool_output, success, seq, created_at)
                 VALUES ('sibling-call', 'sibling-call', 's', 'open_windows_setting', '{\"page\":\"display\"}',
                    'Confirmation required for inactive branch.', 0, 1, 2);
                 INSERT INTO task_runs (id, session_id, message_id, goal, status, plan,
                    confirmation_state, resumable, created_at, updated_at)
                 VALUES ('sibling', 's', 'sibling', 'unrelated', 'awaiting_confirmation', '[]', 'pending', 1, 2, 2),
                        ('foreign', 'other', 'foreign', 'unrelated', 'awaiting_confirmation', '[]', 'pending', 1, 2, 2);",
            ).unwrap();
                if private_protocol {
                    let mut transcript = private_messages();
                    transcript.truncate(2);
                    let call = &mut transcript[0].tool_calls.as_mut().unwrap()[0];
                    call.name = "open_windows_setting".into();
                    call.arguments = serde_json::json!({"page": "sound"});
                    transcript[0].protocol_state.as_mut().unwrap().output_items[1] = serde_json::json!({
                        "type": "function_call", "id": "fc_1", "call_id": "call-1",
                        "name": "open_windows_setting", "arguments": "{\"page\":\"sound\"}"
                    });
                    transcript[1].content =
                        "Confirmation required before executing side-effect tool.".into();
                    if has_unknown {
                        transcript[0]
                            .tool_calls
                            .as_mut()
                            .unwrap()
                            .push(crate::llm::ToolCall {
                                id: "call-unknown".into(),
                                name: "run_project_command".into(),
                                arguments: serde_json::json!({"command": "python"}),
                            });
                        transcript[0].protocol_state.as_mut().unwrap().output_items.push(
                            serde_json::json!({
                                "type": "function_call", "id": "fc_2", "call_id": "call-unknown",
                                "name": "run_project_command", "arguments": "{\"command\":\"python\"}"
                            }),
                        );
                        let mut tool = transcript[1].clone();
                        tool.tool_call_id = Some("call-unknown".into());
                        tool.content = unknown.into();
                        transcript.push(tool);
                    }
                    conn.execute(
                        "UPDATE messages SET metadata = ?1 WHERE id = 'a1'",
                        params![private_transcript_metadata(&transcript).unwrap()],
                    )
                    .unwrap();
                }
                if ambiguous_legacy {
                    conn.execute("UPDATE messages SET tool_calls = NULL WHERE id = 'a1'", [])
                        .unwrap();
                }
                if duplicate_call_id {
                    conn.execute_batch(
                        "UPDATE agent_steps SET call_id = 'call-1' WHERE id = 'sibling-call';
                         UPDATE messages SET tool_call_id = 'call-1' WHERE id = 'sibling-tool';",
                    )
                    .unwrap();
                }
            }

            if has_unknown {
                let projected = store.project_session("s").unwrap();
                let reply = projected.iter().find(|message| message.id == "a1").unwrap();
                let results = reply.tool_results.as_ref().unwrap();
                let pending = results
                    .iter()
                    .find(|result| result.call_id == "call-1")
                    .unwrap();
                assert_eq!(pending.confirmation_status.as_deref(), Some("pending"));
                let receipt = results
                    .iter()
                    .find(|result| result.call_id == "call-unknown")
                    .unwrap();
                assert_eq!(receipt.output, unknown);
                assert!(!receipt.confirmation_required && receipt.confirmation_status.is_none());
            }

            if advance_leaf {
                let follow_up = store
                    .begin(BeginForegroundTurn {
                        session_id: "s".into(),
                        user_message_id: "internal".into(),
                        reply_id: "follow-up".into(),
                        role: "user".into(),
                        text_attachments: Vec::new(),
                        content: "read-only follow-up".into(),
                        user_turn: ForegroundUserTurn::Preserve,
                        now: 3,
                    })
                    .unwrap();
                store
                    .complete(
                        &follow_up,
                        PersistedTurnOutcome {
                            content: "read-only follow-up finished".into(),
                            private_diagnostic: None,
                            goal: "read-only follow-up".into(),
                            tool_calls: None,
                            tool_results: None,
                            task_facts: None,
                            protocol_transcript: None,
                        },
                    )
                    .unwrap();
            }

            let redirected = store.begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u2".into(),
                reply_id: "a2".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "do not open settings; summarize the next step instead".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 3,
            });
            if ambiguous_legacy || duplicate_call_id {
                assert!(redirected.unwrap_err().contains("ownership is ambiguous"));
                let conn = store.db.lock().unwrap();
                let inserted: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM messages WHERE id IN ('u2', 'a2')",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(inserted, 0);
                let pending: String = conn
                    .query_row(
                        "SELECT tool_output FROM agent_steps WHERE id = 'call-1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert!(pending.contains("Confirmation required"));
                continue;
            }
            let redirected = redirected.unwrap();
            assert_eq!(redirected.parent_message_id.as_deref(), Some("u2"));

            let conn = store.db.lock().unwrap();
            let state: (String, String, i64) = conn
                .query_row(
                    "SELECT status, confirmation_state, resumable FROM task_runs WHERE id = 'a1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(state, ("stopped".into(), "none".into(), 0));
            let output: String = conn
                .query_row(
                    "SELECT tool_output FROM agent_steps WHERE id = 'call-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(output, SUPERSEDED_CONFIRMATION_OUTPUT);
            let history_output: String = conn
                .query_row(
                    "SELECT content FROM messages WHERE id = 'tool-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(history_output, SUPERSEDED_CONFIRMATION_OUTPUT);
            let model_history =
                crate::commands::foreground_history::hydrate_llm_history(&conn, "s", 4).unwrap();
            let tool_history = model_history
                .iter()
                .find(|message| message.tool_call_id.as_deref() == Some("call-1"))
                .expect("the original tool result remains part of model history");
            assert_eq!(tool_history.content, SUPERSEDED_CONFIRMATION_OUTPUT);
            assert!(!tool_history.content.contains("Confirmation required"));
            if has_unknown {
                let saved: (String, String) = conn
                    .query_row(
                        "SELECT tool_output, (SELECT content FROM messages WHERE id='tool-unknown')
                     FROM agent_steps WHERE id='call-unknown'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(saved, (unknown.into(), unknown.into()));
                let receipt = model_history
                    .iter()
                    .find(|message| message.tool_call_id.as_deref() == Some("call-unknown"))
                    .unwrap();
                assert_eq!(receipt.content, unknown);
            }
            let stored_facts: TaskFacts = conn
                .query_row(
                    "SELECT facts_json FROM task_run_facts WHERE task_run_id = 'a1'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .map(|json| serde_json::from_str(&json).unwrap())
                .unwrap();
            assert!(stored_facts.pending_confirmation.is_none());
            assert_eq!(
                stored_facts.terminal_reason,
                Some(TaskTerminalReason::Stopped)
            );
            assert_eq!(stored_facts.plan[0].status, PlanStepStatus::Skipped);
            let untouched: i64 = conn.query_row(
            "SELECT COUNT(*) FROM task_runs WHERE id IN ('sibling', 'foreign')
             AND status = 'awaiting_confirmation' AND confirmation_state = 'pending' AND resumable = 1",
            [], |row| row.get(0),
        ).unwrap();
            assert_eq!(untouched, 2);
            let untouched_outputs: (String, String) = conn
                .query_row(
                    "SELECT tool_output, (SELECT content FROM messages WHERE id = 'sibling-tool')
                 FROM agent_steps WHERE id = 'sibling-call'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                untouched_outputs,
                (
                    "Confirmation required for inactive branch.".into(),
                    "Confirmation required for inactive branch.".into(),
                )
            );
        }
    }

    #[test]
    fn failed_run_is_not_left_running() {
        for model_unavailable in [false, true] {
            let store = store();
            let run = store
                .begin(BeginForegroundTurn {
                    session_id: "s".into(),
                    user_message_id: "u".into(),
                    reply_id: "a".into(),
                    role: "user".into(),
                    text_attachments: Vec::new(),
                    content: "goal".into(),
                    user_turn: ForegroundUserTurn::Append,
                    now: 10,
                })
                .unwrap();
            if model_unavailable {
                let reply = store
                    .complete_model_unavailable(&run, "goal", "Check model settings")
                    .unwrap();
                assert_eq!(
                    reply.task_run.as_ref().unwrap().status,
                    "provider_unavailable"
                );
                assert!(reply.tool_calls.is_none());
                assert!(reply.tool_results.is_none());
                assert!(store
                    .complete_model_unavailable(&run, "goal", "must not replace the first reply")
                    .is_err());
            } else {
                store.mark_needs_attention(&run).unwrap();
            }
            let messages = store.project_session("s").unwrap();
            assert_eq!(messages.len(), 2);
            assert_eq!(messages[1].id, "a");
            let task = messages[1].task_run.as_ref().unwrap();
            assert_eq!(
                task.status,
                if model_unavailable {
                    "provider_unavailable"
                } else {
                    "needs_attention"
                }
            );
            assert_eq!(task.resumable, !model_unavailable);
            assert_eq!(task.step_count, 0);
            assert_eq!(task.completed_step_count, 0);
            if model_unavailable {
                assert_eq!(messages[1].content, "Check model settings");
            }
            assert_eq!(store.recover_interrupted_runs(20).unwrap(), 0);
            assert_eq!(
                store
                    .db
                    .lock()
                    .unwrap()
                    .query_row("SELECT count(*) FROM agent_steps", [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn rejected_tool_protocol_rolls_back_reply_promotion() {
        let store = store();
        let run = store
            .begin(BeginForegroundTurn {
                session_id: "s".into(),
                user_message_id: "u".into(),
                reply_id: "a".into(),
                role: "user".into(),
                text_attachments: Vec::new(),
                content: "goal".into(),
                user_turn: ForegroundUserTurn::Append,
                now: 10,
            })
            .unwrap();
        let error = store
            .complete(
                &run,
                PersistedTurnOutcome {
                    protocol_transcript: None,
                    content: "must not appear".into(),
                    private_diagnostic: None,
                    goal: "goal".into(),
                    tool_calls: None,
                    tool_results: Some(vec![ToolResultInfo {
                        call_id: "call".into(),
                        tool_name: "read_file".into(),
                        success: true,
                        output: "x".into(),
                        error: None,
                        confirmation_required: false,
                        confirmation_status: None,
                    }]),
                    task_facts: None,
                },
            )
            .unwrap_err();
        assert!(error.contains("matching provider tool calls"));
        assert_eq!(store.project_session("s").unwrap().len(), 1);
        let conn = store.db.lock().unwrap();
        let provisional: i64 = conn
            .query_row(
                "SELECT is_provisional FROM messages WHERE id='a'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(provisional, 1);
    }
}
