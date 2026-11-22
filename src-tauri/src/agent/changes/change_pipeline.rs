//! Main-Agent-owned Change hand-off after a producer delivery has passed its
//! semantic Reviewer.
//!
//! This module is deliberately outside the scheduler and worker hosts.  It
//! resolves an opaque worktree binding, captures an immutable artifact, creates
//! a candidate/change-set, records the already-distinct semantic Reviewer as
//! the independent review fact, and exposes a separate confirmed materialize
//! operation.  No child receives a canonical workspace path or confirmation
//! authority.

use rusqlite::{params, OptionalExtension};
use std::sync::Arc;

use super::{
    change_handoff_store::{ChangeHandoffStatus, ChangeHandoffStore},
    delegation_contract::{DelegationDelivery, DeliveryStatus},
    delivery_inbox::{DeliveryInbox, DeliveryScope},
    materializer::{
        CanonicalWorkspaceLocator, ManifestCanonicalWorkspaceLocator, MaterializationError,
        MaterializationReceipt, Materializer,
    },
    resource_binding::{ResourceBindingRepository, ResourceKind},
    review_artifact_store::{ReviewArtifactStore, ReviewArtifactStoreError},
    review_contract::SemanticReviewVerdict,
    review_coordinator::ReviewCoordinator,
    reviewer_attempt::{ReviewerAttemptError, ReviewerAttemptRequest, ReviewerAttemptService},
    shared_db::SharedDb,
    work_package::{
        CandidateArtifact, ChangeSet, Confirmation, ConfirmationStatus, WorkPackageError,
        WorkPackageRepository, WorkPackageScope, WorkPackageStatus,
    },
    workspace_isolation::{
        GitWorktreeProvider, ProcessGitCommandRunner, ReviewArtifact, ReviewCaptureRequest,
        ReviewVerdict, WorktreeCapability, WorktreeFileProvider, WorktreeManifestIdentity,
        WorktreeManifestProvider, WorktreeOperation,
    },
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedChange {
    pub delivery_id: String,
    pub attempt_id: String,
    pub work_package_id: String,
    pub scope: WorkPackageScope,
    pub change_set_id: String,
    pub artifact_id: String,
    pub base_revision: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ChangePipelineError {
    #[error("delegated Change delivery is unavailable")]
    DeliveryUnavailable,
    #[error("delegated Change review has not passed")]
    ReviewNotPassed,
    #[error("delegated Change worktree is unavailable")]
    WorktreeUnavailable,
    #[error("delegated Change cannot be materialized")]
    MaterializationUnavailable,
    #[error("canonical write outcome is unknown; inspect existing effects before any retry")]
    MaterializationIndeterminate,
    #[error("another reviewed change is being applied to this workspace")]
    WorkspaceBusy,
    #[error("canonical materialization was refused: {0}")]
    MaterializationRefused(MaterializationError),
    #[error("delegated Change storage failed")]
    Storage,
    #[error("delegated Change workflow rejected the request")]
    Workflow,
}

/// Private workflow implementation for `ChangePipeline`.
///
/// Its operations are intentionally not a separate Module: the pipeline is
/// the only caller and owns the external seam for reviewed delegated changes.
/// Keeping the persistence choreography here preserves locality without
/// exposing another interface for callers to coordinate.
struct ChangeWorkflow {
    db: SharedDb,
    artifacts: ReviewArtifactStore,
    reviewer: ReviewerAttemptService,
}

#[derive(Debug, thiserror::Error)]
enum ChangeWorkflowError {
    #[error("delivery is not a semantically reviewed completed change delivery")]
    DeliveryNotReviewed,
    #[error("delivery does not belong to the requested package")]
    DeliveryScopeMismatch,
    #[error("delivery contains no candidate artifacts")]
    NoCandidates,
    #[error("work-package operation failed: {0}")]
    WorkPackage(WorkPackageError),
    #[error("review artifact operation failed: {0}")]
    ReviewStore(ReviewArtifactStoreError),
    #[error("reviewer attempt failed: {0}")]
    Reviewer(ReviewerAttemptError),
    #[error("canonical materialization failed: {0}")]
    Materialization(#[from] MaterializationError),
    #[error("database error")]
    Storage,
}

impl ChangeWorkflow {
    fn new(db: SharedDb) -> Self {
        let artifacts = ReviewArtifactStore::new(db.clone());
        Self {
            reviewer: ReviewerAttemptService::new(artifacts.clone()),
            db,
            artifacts,
        }
    }

    fn reviewed_delivery_to_change_set(
        &self,
        scope: &WorkPackageScope,
        package_id: &str,
        delivery: &DelegationDelivery,
        expected_candidate_version: i64,
        base_revision: &str,
    ) -> Result<ChangeSet, ChangeWorkflowError> {
        let trusted_delivery = self
            .db
            .with_conn(|conn| {
                let scope = DeliveryScope {
                    session_id: delivery.identity.session_id.clone(),
                    message_id: delivery.identity.message_id.clone(),
                    parent_run_id: delivery.identity.parent_run_id.clone(),
                };
                DeliveryInbox::pending_from_connection(
                    conn,
                    &scope,
                    &super::delegation_contract::ContractLimits::default(),
                )
                .map_err(|_| ())?
                .into_iter()
                .find(|candidate| candidate.delivery.delivery_id == delivery.delivery_id)
                .map(|candidate| candidate.delivery)
                .ok_or(())
            })
            .map_err(|_| ChangeWorkflowError::Storage)?
            .map_err(|_| ChangeWorkflowError::DeliveryNotReviewed)?;
        if trusted_delivery.delivery_id != delivery.delivery_id
            || trusted_delivery.delivery_revision != delivery.delivery_revision
            || trusted_delivery.identity != delivery.identity
        {
            return Err(ChangeWorkflowError::DeliveryScopeMismatch);
        }
        if trusted_delivery.status != DeliveryStatus::Completed
            || trusted_delivery.candidate_artifacts.is_empty()
        {
            return Err(ChangeWorkflowError::NoCandidates);
        }
        let reviewer_passed = self
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT status FROM delegation_review_jobs
                     WHERE delivery_id=?1 AND delivery_revision=?2",
                    [
                        &trusted_delivery.delivery_id,
                        &trusted_delivery.delivery_revision.to_string(),
                    ],
                    |row| row.get::<_, String>(0),
                )
                .map(|status| status == "passed")
                .map_err(|_| ())
            })
            .map_err(|_| ChangeWorkflowError::Storage)?
            .map_err(|_| ChangeWorkflowError::DeliveryNotReviewed)?;
        if !reviewer_passed {
            return Err(ChangeWorkflowError::DeliveryNotReviewed);
        }
        let accepted_package = self
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT d.work_package_id
                     FROM delegations d
                     WHERE d.id=?1",
                    [&trusted_delivery.identity.delegation_id],
                    |row| row.get::<_, String>(0),
                )
                .map_err(|_| ())
            })
            .map_err(|_| ChangeWorkflowError::Storage)?
            .map_err(|_| ChangeWorkflowError::DeliveryNotReviewed)?;
        if accepted_package != package_id {
            return Err(ChangeWorkflowError::DeliveryScopeMismatch);
        }
        let artifacts = trusted_delivery
            .candidate_artifacts
            .iter()
            .map(|artifact| CandidateArtifact {
                relative_ref: artifact.relative_ref.clone(),
                evidence_refs: artifact
                    .evidence_ref
                    .as_ref()
                    .map(|reference| vec![reference.clone()])
                    .unwrap_or_default(),
            })
            .collect::<Vec<_>>();
        let evidence = trusted_delivery.evidence_refs.clone();
        self.db
            .with_conn_mut(|conn| {
                let tx = conn
                    .transaction()
                    .map_err(|_| ChangeWorkflowError::Storage)?;
                let candidate = WorkPackageRepository::replace_candidates_in_tx(
                    &tx,
                    scope,
                    package_id,
                    expected_candidate_version,
                    artifacts,
                )
                .map_err(ChangeWorkflowError::WorkPackage)?;
                let change = WorkPackageRepository::create_change_set_in_tx(
                    &tx,
                    scope,
                    package_id,
                    &candidate.id,
                    base_revision,
                    evidence,
                )
                .map_err(ChangeWorkflowError::WorkPackage)?;
                tx.commit().map_err(|_| ChangeWorkflowError::Storage)?;
                Ok(change)
            })
            .map_err(|_| ChangeWorkflowError::Storage)?
    }

    fn capture_artifact(
        &self,
        artifact: &ReviewArtifact,
    ) -> Result<ReviewArtifact, ChangeWorkflowError> {
        self.artifacts
            .capture(artifact)
            .map_err(ChangeWorkflowError::ReviewStore)
    }

    fn bind_artifact_change_set(
        &self,
        artifact_id: &str,
        change_set: &ChangeSet,
        now: i64,
    ) -> Result<ReviewArtifact, ChangeWorkflowError> {
        self.artifacts
            .bind_change_set(artifact_id, change_set, now)
            .map_err(ChangeWorkflowError::ReviewStore)
    }

    fn record_independent_review(
        &self,
        request: ReviewerAttemptRequest,
    ) -> Result<ReviewArtifact, ChangeWorkflowError> {
        self.reviewer
            .complete(request)
            .map_err(ChangeWorkflowError::Reviewer)
    }

    fn materialize<R, L>(
        &self,
        materializer: &Materializer<R, L>,
        scope: WorkPackageScope,
        confirmation_id: String,
        artifact_id: &str,
        observed_base_revision: String,
        now: i64,
    ) -> Result<MaterializationReceipt, ChangeWorkflowError>
    where
        R: super::workspace_isolation::GitCommandRunner + 'static,
        L: CanonicalWorkspaceLocator + 'static,
    {
        materializer
            .materialize_stored(
                &self.artifacts,
                scope,
                confirmation_id,
                artifact_id,
                observed_base_revision,
                now,
            )
            .map_err(ChangeWorkflowError::Materialization)
    }
}

/// One deep Main-Agent composition root for a reviewed Change delivery.  The
/// provider owns all VCS paths and validates its manifest at every boundary.
pub struct ChangePipeline {
    db: SharedDb,
    provider: Arc<GitWorktreeProvider>,
    workflow: ChangeWorkflow,
    reviews: ReviewCoordinator,
    handoffs: ChangeHandoffStore,
}

impl ChangePipeline {
    pub fn new(db: SharedDb, provider: Arc<GitWorktreeProvider>) -> Self {
        Self {
            workflow: ChangeWorkflow::new(db.clone()),
            reviews: ReviewCoordinator::new(db.clone()),
            handoffs: ChangeHandoffStore::new(db.clone()),
            db,
            provider,
        }
    }

    /// Startup only, before accepting new work. Never inspect or replay Git
    /// effects here: a process loss after intent persistence is indeterminate.
    /// A durably verified applied receipt may repair only its exact handoff.
    pub fn recover(&self, now: i64) -> Result<(), ChangePipelineError> {
        self.db.with_conn_mut(|conn| {
            let tx = conn.transaction().map_err(|_| ChangePipelineError::Storage)?;
            // Older builds committed the package decision before its handoff.
            // Link only an unambiguous persisted decision for this exact change.
            tx.execute("UPDATE delegation_change_handoffs AS handoff
                        SET status=CASE confirmation.status WHEN 'declined' THEN 'cancelled' ELSE 'confirmation_pending' END,
                            confirmation_id=confirmation.id,updated_at=?1
                        FROM work_package_confirmations confirmation
                        JOIN work_package_change_sets change ON change.id=confirmation.change_set_id
                        JOIN work_packages package ON package.id=change.work_package_id
                        WHERE handoff.confirmation_id IS NULL AND handoff.change_set_id=change.id
                          AND handoff.work_package_id=package.id AND confirmation.work_package_id=package.id
                          AND confirmation.scope_digest=change.scope_digest AND change.scope_digest=package.scope_digest
                          AND confirmation.candidate_hash=change.candidate_hash
                          AND confirmation.base_revision=change.base_revision AND change.base_revision=handoff.base_revision
                          AND confirmation.change_set_hash=change.change_set_hash
                          AND (SELECT COUNT(*) FROM work_package_confirmations decision WHERE decision.change_set_id=change.id)=1
                          AND ((confirmation.status='approved' AND package.status='accepted' AND handoff.status='ready')
                            OR (confirmation.status='declined' AND package.status='declined' AND handoff.status IN ('ready','cancelled')))", [now])
                .map_err(|_| ChangePipelineError::Storage)?;
            tx.execute("UPDATE delegation_materialization_receipts
                        SET status='unknown',error_class='application_interrupted',updated_at=?1
                        WHERE status='applying'", [now])
                .map_err(|_| ChangePipelineError::Storage)?;
            tx.execute("UPDATE delegation_change_handoffs AS handoff
                        SET status='materialized',updated_at=?1,
                            materialization_id=(SELECT receipt.id FROM delegation_materialization_receipts receipt
                                WHERE receipt.confirmation_id=handoff.confirmation_id AND receipt.status='applied'
                                  AND receipt.applied_at IS NOT NULL AND receipt.artifact_id=handoff.artifact_id
                                  AND receipt.change_set_id=handoff.change_set_id AND receipt.work_package_id=handoff.work_package_id)
                        WHERE handoff.status='confirmation_pending' AND EXISTS(
                            SELECT 1 FROM delegation_materialization_receipts receipt
                            WHERE receipt.confirmation_id=handoff.confirmation_id AND receipt.status='applied'
                              AND receipt.applied_at IS NOT NULL AND receipt.artifact_id=handoff.artifact_id
                              AND receipt.change_set_id=handoff.change_set_id AND receipt.work_package_id=handoff.work_package_id)", [now])
                .map_err(|_| ChangePipelineError::Storage)?;
            tx.commit().map_err(|_| ChangePipelineError::Storage)
        }).map_err(|_| ChangePipelineError::Storage)?
    }

    /// Recover the trusted parent scope from durable delivery ownership. This
    /// is used by the pump after a semantic reviewer passes; no scheduler or
    /// worker supplies session/message/run identifiers here.
    pub fn prepare_by_delivery(
        &self,
        delivery_id: &str,
        now: i64,
    ) -> Result<PreparedChange, ChangePipelineError> {
        let scope = self
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT g.session_id,g.message_id,g.parent_run_id
                     FROM delegation_deliveries d
                     JOIN delegations g ON g.id=d.delegation_id
                     WHERE d.id=?1 AND d.acceptance_status='submitted'
                       AND g.status='awaiting_summary'",
                    [delivery_id],
                    |row| {
                        Ok(DeliveryScope {
                            session_id: row.get(0)?,
                            message_id: row.get(1)?,
                            parent_run_id: row.get(2)?,
                        })
                    },
                )
                .map_err(|_| ())
            })
            .map_err(|_| ChangePipelineError::Storage)?
            .map_err(|_| ChangePipelineError::DeliveryUnavailable)?;
        self.prepare(&scope, delivery_id, now)
    }

    /// A preparation failure is made durable rather than retried against an
    /// already-mutated temporary worktree. The parent Agent receives this as a
    /// structured decision state and may explicitly request a fresh attempt.
    pub fn mark_needs_decision(&self, delivery_id: &str, now: i64) {
        let _ = self.handoffs.mark_needs_decision(delivery_id, now);
    }

    /// Terminal cleanup may discard a stopped candidate only after the
    /// runtime sealed the exact current attempt. Invalidate old approval in
    /// the same transaction as its handoff; retain uncertain apply journals.
    pub fn cancel_stopped_attempt(
        &self,
        attempt_id: &str,
        now: i64,
    ) -> Result<(), ChangePipelineError> {
        self.db.with_conn_mut(|conn| {
            let tx = conn.transaction().map_err(|_| ChangePipelineError::Storage)?;
            let package_id = tx.query_row(
                "SELECT d.work_package_id FROM delegations d
                 JOIN delegation_attempts a ON a.delegation_id=d.id
                 WHERE a.id=?1 AND a.status='sealed' AND d.status='cancelled'
                   AND NOT EXISTS(SELECT 1 FROM delegation_attempts newer
                       WHERE newer.delegation_id=d.id AND newer.attempt_number>a.attempt_number)",
                [attempt_id], |row| row.get::<_, Option<String>>(0),
            ).optional().map_err(|_| ChangePipelineError::Storage)?.flatten();
            let Some(package_id) = package_id else { return Ok(()); };
            let protected = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM delegation_materialization_receipts
                 WHERE work_package_id=?1 AND status IN ('applying','unknown','applied'))",
                [&package_id], |row| row.get::<_, bool>(0),
            ).map_err(|_| ChangePipelineError::Storage)?;
            if protected { return Err(ChangePipelineError::MaterializationUnavailable); }
            tx.execute("UPDATE work_package_confirmations SET status='invalidated',updated_at=?1
                        WHERE work_package_id=?2 AND status='approved'", params![now, package_id])
                .map_err(|_| ChangePipelineError::Storage)?;
            tx.execute("UPDATE work_packages SET status='cancelled',updated_at=?1
                        WHERE id=?2 AND status IN ('draft','active','frozen','accepted')", params![now, package_id])
                .map_err(|_| ChangePipelineError::Storage)?;
            tx.execute("UPDATE delegation_change_handoffs SET status='cancelled',updated_at=?1
                        WHERE implementation_attempt_id=?2 AND status IN ('preparing','ready','confirmation_pending','needs_decision')",
                params![now, attempt_id]).map_err(|_| ChangePipelineError::Storage)?;
            tx.commit().map_err(|_| ChangePipelineError::Storage)
        }).map_err(|_| ChangePipelineError::Storage)?
    }

    /// Record an explicit parent decline without touching the canonical
    /// workspace. The caller then performs the normal terminal cleanup.
    pub fn decline(
        &self,
        prepared: &PreparedChange,
        ttl_secs: i64,
        now: i64,
    ) -> Result<(), ChangePipelineError> {
        self.record_confirmation(prepared, false, ttl_secs, now)?;
        Ok(())
    }

    fn record_confirmation(
        &self,
        prepared: &PreparedChange,
        approve: bool,
        ttl_secs: i64,
        now: i64,
    ) -> Result<Confirmation, ChangePipelineError> {
        self.db
            .with_conn_mut(|conn| {
                let tx = conn
                    .transaction()
                    .map_err(|_| ChangePipelineError::Storage)?;
                let confirmation = WorkPackageRepository::confirm_in(
                    &tx,
                    &prepared.scope,
                    &prepared.change_set_id,
                    approve,
                    ttl_secs,
                    now,
                )
                .map_err(|_| ChangePipelineError::Workflow)?;
                if confirmation.status == ConfirmationStatus::Invalidated {
                    return Err(ChangePipelineError::Workflow);
                }
                ChangeHandoffStore::record_confirmation(
                    &tx,
                    &prepared.delivery_id,
                    &prepared.change_set_id,
                    &confirmation.id,
                    approve,
                    now,
                )
                .map_err(|_| ChangePipelineError::Storage)?;
                tx.commit().map_err(|_| ChangePipelineError::Storage)?;
                Ok(confirmation)
            })
            .map_err(|_| ChangePipelineError::Storage)?
    }

    /// Prepare a candidate after the independent semantic Reviewer passed.
    /// This does not write the canonical workspace and does not complete the
    /// delegation, so the temporary worktree remains available until the
    /// parent confirmation/materialization terminal path runs.
    pub fn prepare(
        &self,
        scope: &DeliveryScope,
        delivery_id: &str,
        now: i64,
    ) -> Result<PreparedChange, ChangePipelineError> {
        let delivery = self
            .db
            .with_conn(|conn| {
                DeliveryInbox::pending_from_connection(
                    conn,
                    scope,
                    &super::delegation_contract::ContractLimits::default(),
                )
                .map_err(|_| ())?
                .into_iter()
                .find(|row| row.delivery.delivery_id == delivery_id)
                .map(|row| row.delivery)
                .ok_or(())
            })
            .map_err(|_| ChangePipelineError::Storage)?
            .map_err(|_| ChangePipelineError::DeliveryUnavailable)?;

        let review = self
            .reviews
            .load_for_delivery(&delivery.delivery_id, i64::from(delivery.delivery_revision))
            .map_err(|_| ChangePipelineError::ReviewNotPassed)?;
        if review.status != super::review_store::ReviewJobStatus::Passed
            || review
                .outcome
                .as_ref()
                .is_none_or(|outcome| outcome.verdict != SemanticReviewVerdict::Passed)
        {
            return Err(ChangePipelineError::ReviewNotPassed);
        }
        let reviewer_attempt_id = review
            .reviewer_attempt_id
            .ok_or(ChangePipelineError::ReviewNotPassed)?;

        let package = self.load_change_package(scope, &delivery.identity.delegation_id)?;
        let handoff = self
            .handoffs
            .begin(
                &delivery.delivery_id,
                i64::from(delivery.delivery_revision),
                &delivery.identity.attempt_id,
                &package.id,
                &review.id,
                now,
            )
            .map_err(|_| ChangePipelineError::Storage)?;
        match handoff.status {
            ChangeHandoffStatus::Ready | ChangeHandoffStatus::ConfirmationPending => {
                return Ok(PreparedChange {
                    delivery_id: handoff.delivery_id,
                    attempt_id: handoff.implementation_attempt_id,
                    work_package_id: handoff.work_package_id,
                    scope: package.scope,
                    change_set_id: handoff.change_set_id.ok_or(ChangePipelineError::Storage)?,
                    artifact_id: handoff.artifact_id.ok_or(ChangePipelineError::Storage)?,
                    base_revision: handoff.base_revision.ok_or(ChangePipelineError::Storage)?,
                });
            }
            ChangeHandoffStatus::Preparing
            | ChangeHandoffStatus::NeedsDecision
            | ChangeHandoffStatus::Cancelled
            | ChangeHandoffStatus::Materialized => {}
        }
        if handoff.status != ChangeHandoffStatus::Preparing {
            return Err(ChangePipelineError::Workflow);
        }
        let worktree = self.worktree_identity(&delivery.identity.attempt_id)?;
        let verified = self
            .provider
            .resolve_manifest(&worktree)
            .map_err(|_| ChangePipelineError::WorktreeUnavailable)?
            .ok_or(ChangePipelineError::WorktreeUnavailable)?;
        let capability = WorktreeCapability {
            read_roots: vec![".".into()],
            write_roots: vec![".".into()],
            operation: WorktreeOperation::Write,
            lease_epoch: worktree.lease_epoch,
            collaboration_key: package.scope.workspace_key.clone(),
        };
        let access = self
            .provider
            .open_file_access(&worktree, capability)
            .map_err(|_| ChangePipelineError::WorktreeUnavailable)?;
        let artifact = self
            .provider
            .capture_verified(
                &verified,
                &access,
                &ReviewCaptureRequest {
                    change_set_id: None,
                    allowed_relative_paths: delivery
                        .candidate_artifacts
                        .iter()
                        .map(|artifact| artifact.relative_ref.clone())
                        .collect(),
                    scope_digest: package.scope_digest.clone(),
                    commit_message: format!("AngelBot delegated change {}", delivery.delivery_id),
                    created_at: now,
                },
            )
            .map_err(|_| ChangePipelineError::WorktreeUnavailable)?;
        let executor: String = self
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT executor FROM delegations WHERE id=?1",
                    [&delivery.identity.delegation_id],
                    |row| row.get(0),
                )
            })
            .map_err(|_| ChangePipelineError::Storage)?
            .map_err(|_| ChangePipelineError::Storage)?;
        if executor == "codex_cli"
            && !delivery.evidence_refs.iter().any(|reference| {
                reference.strip_prefix(super::workspace_isolation::CODEX_DIFF_REF)
                    == Some(artifact.diff_hash.as_str())
            })
        {
            return Err(ChangePipelineError::ReviewNotPassed);
        }
        let artifact = self
            .workflow
            .capture_artifact(&artifact)
            .map_err(|_| ChangePipelineError::Workflow)?;
        let change = self
            .workflow
            .reviewed_delivery_to_change_set(
                &package.scope,
                &package.id,
                &delivery,
                package.candidate_version,
                &artifact.base_revision,
            )
            .map_err(map_workflow_error)?;
        let artifact = self
            .workflow
            .bind_artifact_change_set(&artifact.id, &change, now)
            .map_err(|_| ChangePipelineError::Workflow)?;
        let evidence_refs = review
            .outcome
            .as_ref()
            .map(|outcome| outcome.evidence_refs.clone())
            .unwrap_or_default();
        self.workflow
            .record_independent_review(ReviewerAttemptRequest {
                artifact_id: artifact.id.clone(),
                implementation_attempt_id: delivery.identity.attempt_id.clone(),
                verifier_attempt_id: reviewer_attempt_id,
                scope_digest: package.scope_digest.clone(),
                read_only: true,
                reviewed_commit_sha: artifact.commit_sha.clone(),
                reviewed_diff_hash: artifact.diff_hash.clone(),
                verdict: ReviewVerdict::Passed,
                evidence_refs,
                reviewed_at: now,
                now,
            })
            .map_err(|_| ChangePipelineError::Workflow)?;
        self.handoffs
            .mark_ready(
                &delivery.delivery_id,
                &artifact.id,
                &change.id,
                &artifact.base_revision,
                now,
            )
            .map_err(|_| ChangePipelineError::Storage)?;
        Ok(PreparedChange {
            delivery_id: delivery.delivery_id,
            attempt_id: delivery.identity.attempt_id,
            work_package_id: package.id,
            scope: package.scope,
            change_set_id: change.id,
            artifact_id: artifact.id,
            base_revision: artifact.base_revision,
        })
    }

    fn load_change_package(
        &self,
        scope: &DeliveryScope,
        delegation_id: &str,
    ) -> Result<super::work_package::WorkPackage, ChangePipelineError> {
        self.db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT p.id,p.owner_profile_id,p.workspace_key,p.task_shape,p.worker_profile,
                            p.worker_policy_version,p.scope_digest,p.capability_scope_ref,
                            p.capability_expires_at,p.candidate_version,p.status
                     FROM delegations d JOIN work_packages p ON p.id=d.work_package_id
                     WHERE d.id=?1 AND d.session_id=?2 AND d.message_id=?3 AND d.parent_run_id=?4",
                    [
                        delegation_id,
                        &scope.session_id,
                        &scope.message_id,
                        &scope.parent_run_id,
                    ],
                    |row| {
                        let shape = row.get::<_, String>(3)?;
                        let profile = row.get::<_, String>(4)?;
                        let status = row.get::<_, String>(10)?;
                        Ok(super::work_package::WorkPackage {
                            id: row.get(0)?,
                            scope: WorkPackageScope {
                                session_id: scope.session_id.clone(),
                                owner_profile_id: row.get(1)?,
                                workspace_key: row.get(2)?,
                            },
                            task_shape: super::worker_policy::TaskShape::from_str(&shape)
                                .ok_or(rusqlite::Error::InvalidQuery)?,
                            worker_profile: super::worker_policy::WorkerProfile::from_str(&profile)
                                .ok_or(rusqlite::Error::InvalidQuery)?,
                            worker_policy_version: row.get(5)?,
                            scope_digest: row.get(6)?,
                            capability_scope_ref: row.get(7)?,
                            capability_expires_at: row.get(8)?,
                            candidate_version: row.get(9)?,
                            status: WorkPackageStatus::from_str(&status)
                                .ok_or(rusqlite::Error::InvalidQuery)?,
                        })
                    },
                )
                .map_err(|_| ())
            })
            .map_err(|_| ChangePipelineError::Storage)?
            .map_err(|_| ChangePipelineError::DeliveryUnavailable)
    }

    fn worktree_identity(
        &self,
        attempt_id: &str,
    ) -> Result<WorktreeManifestIdentity, ChangePipelineError> {
        let record = ResourceBindingRepository::new(self.db.clone())
            .load_for_attempt(attempt_id, ResourceKind::Worktree)
            .map_err(|_| ChangePipelineError::WorktreeUnavailable)?;
        WorktreeManifestIdentity::from_binding(&record)
            .map_err(|_| ChangePipelineError::WorktreeUnavailable)
    }

    /// A durable applied receipt can settle a lost parent acknowledgement
    /// without opening an already-cleaned worktree or writing again. Unknown
    /// and incomplete effects deliberately do not qualify.
    pub(crate) fn is_materialized(
        &self,
        delivery_id: &str,
        revision: i64,
        attempt_id: &str,
    ) -> Result<bool, ChangePipelineError> {
        self.db.with_conn(|conn| conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM delegation_change_handoffs handoff
             JOIN delegation_materialization_receipts receipt ON receipt.id=handoff.materialization_id
             WHERE handoff.delivery_id=?1 AND handoff.delivery_revision=?2
               AND handoff.implementation_attempt_id=?3 AND handoff.status='materialized'
               AND receipt.status='applied' AND receipt.applied_at IS NOT NULL
               AND receipt.confirmation_id=handoff.confirmation_id
               AND receipt.artifact_id=handoff.artifact_id
               AND receipt.change_set_id=handoff.change_set_id
               AND receipt.work_package_id=handoff.work_package_id)",
            rusqlite::params![delivery_id,revision,attempt_id], |row| row.get(0),
        )).map_err(|_|ChangePipelineError::Storage)?
          .map_err(|_|ChangePipelineError::Storage)
    }

    /// The only canonical write entry point. A parent-confirmed call creates
    /// the durable confirmation then materializes the same verified worktree
    /// artifact; callers must finalize/cleanup the attempt only after success
    /// or a durable terminal refusal.
    pub fn confirm_and_materialize(
        &self,
        prepared: &PreparedChange,
        ttl_secs: i64,
        now: i64,
    ) -> Result<MaterializationReceipt, ChangePipelineError> {
        let unresolved = self
            .db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM delegation_materialization_receipts
             WHERE work_package_id=?1 AND status IN ('applying','unknown'))",
                    [&prepared.work_package_id],
                    |row| row.get::<_, bool>(0),
                )
            })
            .map_err(|_| ChangePipelineError::Storage)?
            .map_err(|_| ChangePipelineError::Storage)?;
        if unresolved {
            return Err(ChangePipelineError::MaterializationIndeterminate);
        }
        let handoff = self
            .handoffs
            .load(&prepared.delivery_id)
            .map_err(|_| ChangePipelineError::Storage)?
            .ok_or(ChangePipelineError::Workflow)?;
        if handoff.work_package_id != prepared.work_package_id
            || handoff.implementation_attempt_id != prepared.attempt_id
            || handoff.change_set_id.as_deref() != Some(prepared.change_set_id.as_str())
            || handoff.artifact_id.as_deref() != Some(prepared.artifact_id.as_str())
            || handoff.base_revision.as_deref() != Some(prepared.base_revision.as_str())
        {
            return Err(ChangePipelineError::Workflow);
        }
        let confirmation_id = match handoff.status {
            ChangeHandoffStatus::Ready => {
                self.record_confirmation(prepared, true, ttl_secs, now)?.id
            }
            // An explicit new call may follow a busy/pre-write failure. Reuse
            // the exact approval; Materializer rechecks its original expiry and
            // bindings. Never issue another approval or replay unknown effects.
            ChangeHandoffStatus::ConfirmationPending => handoff
                .confirmation_id
                .ok_or(ChangePipelineError::Workflow)?,
            _ => return Err(ChangePipelineError::Workflow),
        };
        let identity = self.worktree_identity(&prepared.attempt_id)?;
        let locator = Arc::new(ManifestCanonicalWorkspaceLocator::new(
            self.provider.clone(),
            prepared.scope.clone(),
            identity,
        ));
        let materializer =
            Materializer::new(self.db.clone(), Arc::new(ProcessGitCommandRunner), locator);
        let receipt = self
            .workflow
            .materialize(
                &materializer,
                prepared.scope.clone(),
                confirmation_id,
                &prepared.artifact_id,
                prepared.base_revision.clone(),
                now,
            )
            .map_err(|error| match error {
                ChangeWorkflowError::Materialization(MaterializationError::Indeterminate) => {
                    ChangePipelineError::MaterializationIndeterminate
                }
                ChangeWorkflowError::Materialization(MaterializationError::WorkspaceBusy) => {
                    ChangePipelineError::WorkspaceBusy
                }
                ChangeWorkflowError::Materialization(
                    error @ (MaterializationError::WorkspaceDirty
                    | MaterializationError::WorkspaceDrift
                    | MaterializationError::GitFailed
                    | MaterializationError::AlreadyTerminal),
                ) => ChangePipelineError::MaterializationRefused(error),
                _ => ChangePipelineError::MaterializationUnavailable,
            })?;
        self.handoffs
            .mark_materialized(&prepared.delivery_id, &receipt.id, now)
            .map_err(|_| ChangePipelineError::Storage)?;
        Ok(receipt)
    }
}

fn map_workflow_error(error: ChangeWorkflowError) -> ChangePipelineError {
    match error {
        ChangeWorkflowError::DeliveryNotReviewed => ChangePipelineError::ReviewNotPassed,
        ChangeWorkflowError::Storage => ChangePipelineError::Storage,
        _ => ChangePipelineError::Workflow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{
        delegation::{DelegationRepository, NewAttempt, NewCapabilityLease, NewDelegation},
        delegation_contract::{
            CandidateArtifact, Confidence, DelegationBrief, DelegationDelivery, DelegationIdentity,
            DeliveryStatus, KeyFact, UsageFlags, VerificationRecord, VerificationStatus,
        },
        materializer::MaterializationStatus,
        resource_binding::{NewResourceBinding, ResourceBindingIdentity, ResourceKind},
        review_contract::{ReviewOutcome, ReviewSubject, SemanticReviewVerdict},
        workspace_isolation::{WorkspaceProvider, WorkspaceRequest},
    };
    use rusqlite::Connection;
    use std::{fs, path::Path, process::Command};
    use tempfile::tempdir;

    const NOW: i64 = 10;

    fn git(cwd: &Path, args: &[&str]) {
        let status = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .status()
            .expect("git must be available for the deterministic worktree test");
        assert!(status.success(), "git command failed: {args:?}");
    }

    fn db() -> SharedDb {
        let connection = Connection::open_in_memory().unwrap();
        crate::db::migrate(&connection).unwrap();
        SharedDb::new(connection)
    }

    fn scope() -> WorkPackageScope {
        WorkPackageScope {
            session_id: "session_change".into(),
            owner_profile_id: 1,
            workspace_key: "workspace_change".into(),
        }
    }

    fn delivery() -> DelegationDelivery {
        DelegationDelivery {
            file_read_evidence: vec![],
            schema_version: 1,
            delivery_id: "delivery_change".into(),
            delivery_revision: 1,
            identity: DelegationIdentity {
                session_id: "session_change".into(),
                message_id: "message_change".into(),
                parent_run_id: "run_change".into(),
                delegation_id: "delegation_change".into(),
                attempt_id: "attempt_change".into(),
            },
            status: DeliveryStatus::Completed,
            executive_summary: "Implemented the requested isolated change.".into(),
            key_facts: vec![KeyFact {
                statement: "The candidate only changes src/feature.txt.".into(),
                confidence: Confidence::High,
                evidence_refs: vec!["evidence://change/feature".into()],
            }],
            milestones: vec![],
            verifications: vec![VerificationRecord {
                item: "candidate content".into(),
                method: "deterministic fixture".into(),
                status: VerificationStatus::Passed,
                conclusion: "Candidate was written in the isolated worktree.".into(),
                evidence_ref: "evidence://change/feature".into(),
            }],
            candidate_artifacts: vec![CandidateArtifact {
                kind: "source".into(),
                relative_ref: "src/feature.txt".into(),
                description: "Updated feature text.".into(),
                evidence_ref: Some("evidence://change/feature".into()),
            }],
            open_questions: vec![],
            risks: vec![],
            evidence_refs: vec!["evidence://change/feature".into()],
            usage: UsageFlags {
                context_truncated: false,
                output_truncated: false,
                budget_exhausted: false,
            },
        }
    }

    fn brief() -> DelegationBrief {
        DelegationBrief {
            schema_version: 1,
            identity: delivery().identity,
            goal: "make a bounded change".into(),
            background: vec![],
            constraints: vec!["Only update src/feature.txt".into()],
            allowed_references: vec!["evidence://change/feature".into()],
            allowed_capabilities: vec![],
            completion_criteria: vec!["Candidate is ready for independent review".into()],
        }
    }

    fn seed_change_delivery(db: &SharedDb) {
        let package_scope = scope();
        db.with_conn_mut(|conn| {
            conn.execute(
                "INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('session_change','session',1,1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO messages(id,session_id,role,content,created_at) VALUES ('message_change','session_change','user','change',1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO task_runs(id,session_id,message_id,goal,status,plan,created_at,updated_at) VALUES ('run_change','session_change','message_change','change','running','[]',1,1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO work_packages(id,session_id,owner_profile_id,workspace_key,task_shape,worker_profile,worker_policy_version,scope_digest,capability_scope_ref,capability_expires_at,candidate_version,created_at,updated_at,status) VALUES ('package_change',?1,?2,?3,'change','implementer',1,'scope_change','approved',1000,0,1,1,'active')",
                rusqlite::params![package_scope.session_id, package_scope.owner_profile_id, package_scope.workspace_key],
            )?;
            DelegationRepository::create_queued(
                conn,
                &NewDelegation {
                    id: "delegation_change".into(),
                    session_id: "session_change".into(),
                    message_id: "message_change".into(),
                    parent_run_id: "run_change".into(),
                    work_package_id: Some("package_change".into()),
                    idempotency_key: Some("change-test".into()),
                    objective: "make a bounded change".into(),
                    brief_json: serde_json::to_string(&brief()).unwrap(),
                },
                &NewAttempt {
                    id: "attempt_change".into(),
                    attempt_number: 1,
                    sandbox_ref: "sandbox://attempt_change".into(),
                    outbox_id: "outbox_change".into(),
                    dispatch_payload_json: "opaque".into(),
                },
                &NewCapabilityLease {
                    id: "lease_change".into(),
                    read_roots_json: "[\".\"]".into(),
                    write_roots_json: "[\".\"]".into(),
                    tool_allowlist_json: "[]".into(),
                    network_hosts_json: "[]".into(),
                    budget_json: "{}".into(),
                    expires_at: 1000,
                },
                NOW,
            )
            .map_err(rusqlite::Error::InvalidParameterName)?;
            conn.execute(
                "UPDATE delegation_attempts SET status='running',started_at=?1 WHERE id='attempt_change'",
                [NOW],
            )?;
            conn.execute(
                "UPDATE delegations SET status='awaiting_summary',state_version=2,updated_at=?1 WHERE id='delegation_change'",
                [NOW],
            )?;
            let value = serde_json::to_string(&delivery()).unwrap();
            DelegationRepository::submit_delivery(
                conn,
                "delivery_change",
                "delegation_change",
                "attempt_change",
                1,
                1,
                &value,
                NOW,
            )
            .map_err(rusqlite::Error::InvalidParameterName)?;
            Ok::<(), rusqlite::Error>(())
        })
        .unwrap()
        .unwrap();
    }

    #[test]
    fn declined_change_records_terminal_handoff_without_materialization_authority() {
        let db = db();
        seed_change_delivery(&db);
        let storage = tempdir().unwrap();
        let provider = Arc::new(
            GitWorktreeProvider::new(storage.path(), storage.path().join("manifests")).unwrap(),
        );
        let pipeline = ChangePipeline::new(db.clone(), provider);
        let package_scope = scope();
        let candidate = db
            .with_conn_mut(|conn| {
                WorkPackageRepository::replace_candidates(
                    conn,
                    &package_scope,
                    "package_change",
                    0,
                    vec![crate::agent::work_package::CandidateArtifact {
                        relative_ref: "src/feature.txt".into(),
                        evidence_refs: vec!["evidence://change/feature".into()],
                    }],
                )
            })
            .unwrap()
            .unwrap();
        let change = db
            .with_conn_mut(|conn| {
                WorkPackageRepository::create_change_set(
                    conn,
                    &package_scope,
                    "package_change",
                    &candidate.id,
                    "base_change",
                    vec!["evidence://change/feature".into()],
                )
            })
            .unwrap()
            .unwrap();
        db.with_conn_mut(|conn| {
            conn.execute(
                "INSERT INTO delegation_review_jobs (id,implementation_attempt_id,delivery_id,delivery_revision,subject_json,status,outcome_json,created_at,updated_at,ended_at) VALUES ('review_change','attempt_change','delivery_change',1,'{}','passed','{}',?1,?1,?1)",
                [NOW],
            )
        })
        .unwrap()
        .unwrap();
        db.with_conn_mut(|conn| {
            conn.execute(
                "INSERT INTO delegation_review_artifacts (id,schema_version,work_package_id,change_set_id,implementation_attempt_id,scope_digest,base_revision,base_commit,branch,audit_ref,commit_sha,diff_hash,changed_paths_json,allowed_relative_paths_json,created_at,updated_at) VALUES ('artifact_change',1,'package_change',?1,'attempt_change','scope_change','base_change',?2,'candidate/change','audit://change',?2,'diff_change','[\"src/feature.txt\"]','[\"src/feature.txt\"]',?3,?3)",
                rusqlite::params![change.id, "a".repeat(40), NOW],
            )
        })
        .unwrap()
        .unwrap();
        let handoffs = ChangeHandoffStore::new(db.clone());
        handoffs
            .begin(
                "delivery_change",
                1,
                "attempt_change",
                "package_change",
                "review_change",
                NOW,
            )
            .unwrap();
        handoffs
            .mark_ready(
                "delivery_change",
                "artifact_change",
                &change.id,
                "base_change",
                NOW,
            )
            .unwrap();

        let prepared = PreparedChange {
            delivery_id: "delivery_change".into(),
            attempt_id: "attempt_change".into(),
            work_package_id: "package_change".into(),
            scope: package_scope,
            change_set_id: change.id,
            artifact_id: "artifact_change".into(),
            base_revision: "base_change".into(),
        };
        pipeline.decline(&prepared, 3600, NOW).unwrap();

        let confirmation = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT status FROM work_package_confirmations WHERE change_set_id=?1",
                    [&prepared.change_set_id],
                    |row| row.get::<_, String>(0),
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(confirmation, "declined");
        let package_status = db
            .with_conn(|conn| {
                conn.query_row(
                    "SELECT status FROM work_packages WHERE id='package_change'",
                    [],
                    |row| row.get::<_, String>(0),
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(package_status, "declined");
        assert_eq!(
            handoffs.load("delivery_change").unwrap().unwrap().status,
            ChangeHandoffStatus::Cancelled
        );
    }

    fn prepared_change_fixture(
        root: Option<&Path>,
    ) -> (
        tempfile::TempDir,
        tempfile::TempDir,
        ChangePipeline,
        PreparedChange,
    ) {
        let (canonical, storage, pipeline, prepared) = prepare_candidate_fixture(root, None);
        (canonical, storage, pipeline, prepared.unwrap())
    }

    // Some(true) changes the candidate after the independent reviewer saw it.
    fn prepare_candidate_fixture(
        root: Option<&Path>,
        codex_candidate_changed_after_review: Option<bool>,
    ) -> (
        tempfile::TempDir,
        tempfile::TempDir,
        ChangePipeline,
        Result<PreparedChange, ChangePipelineError>,
    ) {
        let canonical = root.map_or_else(tempdir, tempfile::tempdir_in).unwrap();
        fs::create_dir_all(canonical.path().join("src")).unwrap();
        fs::write(canonical.path().join("src/feature.txt"), "original\n").unwrap();
        git(canonical.path(), &["init"]);
        git(
            canonical.path(),
            &["config", "user.email", "angelbot-test@example.invalid"],
        );
        git(canonical.path(), &["config", "user.name", "AngelBot Test"]);
        git(canonical.path(), &["add", "."]);
        git(canonical.path(), &["commit", "-m", "base"]);

        let storage = root.map_or_else(tempdir, tempfile::tempdir_in).unwrap();
        let provider = Arc::new(
            GitWorktreeProvider::new(storage.path(), storage.path().join("manifests")).unwrap(),
        );
        let request = WorkspaceRequest {
            scope: scope(),
            work_package_id: "package_change".into(),
            attempt_id: "attempt_change".into(),
            canonical_workspace: canonical.path().into(),
            base_revision: "HEAD".into(),
            lease_epoch: 1,
        };
        let handle = provider.prepare(&request).unwrap();
        let identity = WorktreeManifestIdentity::for_handle(&handle, "scope_change").unwrap();
        provider.persist_manifest(&handle, &identity).unwrap();
        let access = provider
            .open_file_access(
                &identity,
                WorktreeCapability {
                    read_roots: vec![".".into()],
                    write_roots: vec![".".into()],
                    operation: WorktreeOperation::Write,
                    lease_epoch: 1,
                    collaboration_key: "workspace_change".into(),
                },
            )
            .unwrap();
        provider
            .write_candidate(&access, "src/feature.txt", b"updated\n", 1024)
            .unwrap();

        let db = root.map_or_else(db, |root| {
            let conn = Connection::open(root.join("data.db")).unwrap();
            crate::db::migrate(&conn).unwrap();
            SharedDb::new(conn)
        });
        seed_change_delivery(&db);
        let mut candidate_delivery = delivery();
        if codex_candidate_changed_after_review.is_some() {
            let capability = WorktreeCapability {
                read_roots: vec![".".into()],
                write_roots: vec![".".into()],
                operation: WorktreeOperation::Write,
                lease_epoch: 1,
                collaboration_key: "workspace_change".into(),
            };
            let (_, digest) = provider
                .inspect_executor_candidate(&identity, capability)
                .unwrap();
            assert!(provider
                .executor_review_patch(&identity, &digest)
                .unwrap()
                .contains("+updated"));
            let reference = format!(
                "{}{digest}",
                super::super::workspace_isolation::CODEX_DIFF_REF
            );
            candidate_delivery.evidence_refs.push(reference);
            db.with_conn(|conn| -> rusqlite::Result<()> {
                conn.execute(
                    "UPDATE delegations SET executor='codex_cli' WHERE id='delegation_change'",
                    [],
                )?;
                conn.execute(
                    "UPDATE delegation_deliveries SET payload_json=?1 WHERE id='delivery_change'",
                    [serde_json::to_string(&candidate_delivery).unwrap()],
                )?;
                Ok(())
            })
            .unwrap()
            .unwrap();
        }
        ResourceBindingRepository::new(db.clone())
            .create(&NewResourceBinding {
                identity: ResourceBindingIdentity {
                    id: "binding_change".into(),
                    delegation_id: "delegation_change".into(),
                    work_package_id: "package_change".into(),
                    attempt_id: "attempt_change".into(),
                    lease_id: "lease_change".into(),
                    resource_kind: ResourceKind::Worktree,
                    provider_kind: identity.provider_kind.clone(),
                    resource_ref: identity.handle_id.clone(),
                    manifest_locator: identity.manifest_locator.clone(),
                    manifest_version: 1,
                    manifest_nonce: identity.manifest_nonce.clone(),
                    manifest_digest: identity.manifest_digest.clone(),
                    scope_digest: identity.scope_digest.clone(),
                    lease_epoch: 1,
                    admission: None,
                },
                created_at: NOW,
            })
            .unwrap();

        let pipeline = ChangePipeline::new(db.clone(), provider);
        let parent_scope = DeliveryScope {
            session_id: "session_change".into(),
            message_id: "message_change".into(),
            parent_run_id: "run_change".into(),
        };
        db.with_conn(|conn| {
            let state: (String, String, i64, String) = conn.query_row(
                "SELECT g.status,d.acceptance_status,d.delivery_version,d.payload_json FROM delegation_deliveries d JOIN delegations g ON g.id=d.delegation_id WHERE d.id='delivery_change'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            assert_eq!(state.0, "awaiting_summary");
            assert_eq!(state.1, "submitted");
            assert_eq!(state.2, 1);
            assert!(state.3.contains("schema_version"), "payload={}", state.3);
            Ok::<(), rusqlite::Error>(())
        })
        .unwrap()
        .unwrap();
        let pending = db.with_conn(|conn| {
            DeliveryInbox::pending_from_connection(
                conn,
                &parent_scope,
                &super::super::delegation_contract::ContractLimits::default(),
            )
        });
        let pending = pending.unwrap().unwrap();
        assert_eq!(pending.len(), 1);
        let before_review = pipeline.prepare(&parent_scope, "delivery_change", NOW);
        assert!(
            matches!(before_review, Err(ChangePipelineError::ReviewNotPassed)),
            "unexpected pre-review pipeline result: {before_review:?}"
        );
        assert_eq!(
            fs::read_to_string(canonical.path().join("src/feature.txt")).unwrap(),
            "original\n"
        );

        let subject = ReviewSubject::from_delivery(
            &candidate_delivery,
            "make a bounded change",
            "change",
            "implementer",
        );
        // The independent Reviewer has an opaque review-job identity, not a
        // second producer attempt. The production graph never inserts it in
        // delegation_attempts, and no review artifact FK requires that row.
        let reviews = ReviewCoordinator::new(db.clone());
        reviews
            .enqueue(
                "review_change",
                "attempt_change",
                "delivery_change",
                1,
                &subject,
                NOW,
            )
            .unwrap();
        reviews
            .claim("review_change", "attempt_change", "reviewer_change", NOW)
            .unwrap();
        reviews
            .record_outcome(
                "review_change",
                "reviewer_change",
                &ReviewOutcome {
                    verdict: SemanticReviewVerdict::Passed,
                    summary: "Independent reviewer accepted the bounded change.".into(),
                    findings: vec![],
                    missing_evidence: vec![],
                    evidence_refs: vec!["evidence://review/change".into()],
                },
                NOW,
            )
            .unwrap();

        if codex_candidate_changed_after_review == Some(true) {
            pipeline
                .provider
                .write_candidate(&access, "src/feature.txt", b"replaced after review\n", 1024)
                .unwrap();
        }
        let prepared = pipeline.prepare(&parent_scope, "delivery_change", NOW);
        assert_eq!(
            fs::read_to_string(canonical.path().join("src/feature.txt")).unwrap(),
            "original\n",
            "preparing a reviewed candidate must not write the canonical workspace"
        );
        (canonical, storage, pipeline, prepared)
    }

    #[test]
    fn codex_review_receipt_binds_the_exact_patch_before_any_project_write() {
        for changed in [false, true] {
            let (_canonical, _storage, pipeline, prepared) =
                prepare_candidate_fixture(None, Some(changed));
            if changed {
                assert!(matches!(
                    prepared,
                    Err(ChangePipelineError::ReviewNotPassed)
                ));
                continue;
            }
            let prepared = prepared.unwrap();
            let receipt: (String, bool) = pipeline.db.with_conn(|conn| conn.query_row(
                "SELECT verifier_attempt_id, reviewed_diff_hash=diff_hash FROM delegation_review_artifacts WHERE id=?1 AND verdict='passed'",
                [&prepared.artifact_id], |row| Ok((row.get(0)?, row.get(1)?)),
            )).unwrap().unwrap();
            assert_eq!(receipt, ("reviewer_change".into(), true));
        }
    }

    #[test]
    fn reviewed_change_requires_parent_confirmation_before_exact_materialization() {
        let (canonical, _storage, pipeline, prepared) = prepared_change_fixture(None);
        let receipt = pipeline
            .confirm_and_materialize(&prepared, 3600, NOW)
            .expect("only a parent-confirmed reviewed artifact may materialize");
        assert_eq!(receipt.status, MaterializationStatus::Applied);
        assert_eq!(
            fs::read_to_string(canonical.path().join("src/feature.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "updated\n"
        );
    }

    #[test]
    fn failed_change_handoff_write_rolls_back_the_package_decision() {
        let (canonical, _storage, pipeline, prepared) = prepared_change_fixture(None);
        let canonical_file = canonical.path().join("src/feature.txt");
        let before = fs::read(&canonical_file).unwrap();
        pipeline.db.with_conn(|conn| conn.execute_batch(
            "CREATE TEMP TRIGGER reject_confirmation BEFORE UPDATE OF confirmation_id ON delegation_change_handoffs
             BEGIN SELECT RAISE(ABORT, 'synthetic handoff failure'); END;",
        )).unwrap().unwrap();
        for approve in [false, true] {
            assert!(matches!(
                pipeline.record_confirmation(&prepared, approve, 3600, NOW),
                Err(ChangePipelineError::Storage)
            ));
        }
        let (status, count): (String, i64) = pipeline.db.with_conn(|conn| conn.query_row(
            "SELECT status,(SELECT COUNT(*) FROM work_package_confirmations WHERE work_package_id=p.id)
             FROM work_packages p WHERE id=?1", [&prepared.work_package_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )).unwrap().unwrap();
        assert_eq!(status, "frozen");
        assert_eq!(count, 0);
        assert_eq!(fs::read(canonical_file).unwrap(), before);
        assert_eq!(
            pipeline
                .handoffs
                .load(&prepared.delivery_id)
                .unwrap()
                .unwrap()
                .status,
            ChangeHandoffStatus::Ready
        );
    }

    #[test]
    fn recovery_links_prior_approval_without_writing_and_dirty_refusal_stays_known() {
        let (canonical, _storage, pipeline, prepared) = prepared_change_fixture(None);
        let canonical_file = canonical.path().join("src/feature.txt");
        let before = fs::read(&canonical_file).unwrap();
        let approval = pipeline
            .db
            .with_conn_mut(|conn| {
                WorkPackageRepository::confirm(
                    conn,
                    &prepared.scope,
                    &prepared.change_set_id,
                    true,
                    3600,
                    NOW,
                )
            })
            .unwrap()
            .unwrap();
        pipeline.recover(NOW + 1).unwrap();
        let handoff = pipeline
            .handoffs
            .load(&prepared.delivery_id)
            .unwrap()
            .unwrap();
        assert_eq!(handoff.status, ChangeHandoffStatus::ConfirmationPending);
        assert_eq!(
            handoff.confirmation_id.as_deref(),
            Some(approval.id.as_str())
        );
        assert_eq!(fs::read(&canonical_file).unwrap(), before);

        let local_edit = canonical.path().join("local-notes.txt");
        fs::write(&local_edit, "keep my local editing session").unwrap();
        for now in [NOW + 2, NOW + 3] {
            assert!(matches!(
                pipeline.confirm_and_materialize(&prepared, 3600, now),
                Err(ChangePipelineError::MaterializationRefused(
                    MaterializationError::WorkspaceDirty
                ))
            ));
        }
        assert_eq!(
            fs::read_to_string(local_edit).unwrap(),
            "keep my local editing session"
        );
        assert_eq!(fs::read(canonical_file).unwrap(), before);
    }

    fn sibling_materialize_request(
        db: &SharedDb,
        original: &super::super::materializer::MaterializeRequest,
        scope: WorkPackageScope,
    ) -> super::super::materializer::MaterializeRequest {
        use super::super::{
            work_package::{CandidateArtifact, NewWorkPackage},
            worker_policy::{TaskShape, WorkerProfile},
        };
        let (package, change, confirmation) = db
            .with_conn_mut(|conn| {
                let package = WorkPackageRepository::create(
                    conn,
                    NewWorkPackage {
                        scope: scope.clone(),
                        task_shape: TaskShape::Change,
                        worker_profile: WorkerProfile::Implementer,
                        scope_digest: format!("scope_{}", uuid::Uuid::new_v4().simple()),
                        capability_scope_ref: "approved".into(),
                        capability_expires_at: 1000,
                    },
                )
                .unwrap();
                let candidate = WorkPackageRepository::replace_candidates(
                    conn,
                    &scope,
                    &package.id,
                    0,
                    vec![CandidateArtifact {
                        relative_ref: "src/feature.txt".into(),
                        evidence_refs: vec![],
                    }],
                )
                .unwrap();
                let change = WorkPackageRepository::create_change_set(
                    conn,
                    &scope,
                    &package.id,
                    &candidate.id,
                    &original.observed_base_revision,
                    vec![],
                )
                .unwrap();
                let confirmation =
                    WorkPackageRepository::confirm(conn, &scope, &change.id, true, 3600, NOW)
                        .unwrap();
                (package, change, confirmation)
            })
            .unwrap();
        let mut artifact = original.artifact.clone();
        artifact.id = format!("artifact_{}", package.id);
        artifact.work_package_id = package.id;
        artifact.scope_digest = package.scope_digest;
        artifact.change_set_id = None;
        super::super::materializer::MaterializeRequest {
            scope,
            confirmation_id: confirmation.id,
            artifact: artifact.bind_change_set(&change).unwrap(),
            observed_base_revision: original.observed_base_revision.clone(),
            now: NOW,
        }
    }

    #[test]
    fn canonical_materialization_reserves_workspace_before_git_without_blocking_other_projects() {
        use super::super::{
            materializer::MaterializeRequest,
            workspace_isolation::{GitCommandOutput, GitCommandRunner},
        };
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            mpsc, Mutex,
        };
        use std::time::Duration;

        struct GatedGit {
            entered: mpsc::Sender<()>,
            release: Mutex<mpsc::Receiver<()>>,
            gate: AtomicBool,
            calls: AtomicUsize,
            base: String,
        }
        impl GitCommandRunner for GatedGit {
            fn run(&self, _: &Path, args: &[String]) -> std::io::Result<GitCommandOutput> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                if args[0] == "rev-parse" && !self.gate.swap(true, Ordering::SeqCst) {
                    self.entered.send(()).unwrap();
                    self.release
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(10))
                        .unwrap();
                }
                Ok(GitCommandOutput {
                    status: Some(0),
                    stdout: if args[0] == "rev-parse" {
                        self.base.as_bytes().to_vec()
                    } else {
                        vec![]
                    },
                })
            }
        }
        let fixture = tempdir().unwrap();
        let (canonical, _storage, pipeline, prepared) =
            prepared_change_fixture(Some(fixture.path()));
        let confirmation = pipeline
            .record_confirmation(&prepared, true, 3600, NOW)
            .unwrap();
        let request = MaterializeRequest {
            scope: prepared.scope,
            confirmation_id: confirmation.id,
            artifact: pipeline
                .workflow
                .artifacts
                .load_ready(&prepared.artifact_id)
                .unwrap(),
            observed_base_revision: prepared.base_revision,
            now: NOW,
        };
        let sibling = sibling_materialize_request(&pipeline.db, &request, request.scope.clone());
        let other = sibling_materialize_request(
            &pipeline.db,
            &request,
            WorkPackageScope {
                workspace_key: "workspace_other".into(),
                ..request.scope.clone()
            },
        );
        let other_root = tempdir().unwrap();
        let root = canonical.path().to_path_buf();
        let independent_root = other_root.path().to_path_buf();
        let locator = Arc::new(move |scope: &WorkPackageScope| {
            Ok(if scope.workspace_key == "workspace_other" {
                independent_root.clone()
            } else {
                root.clone()
            })
        });
        let (entered, checkpoint) = mpsc::channel();
        let (release, resumed) = mpsc::channel();
        let git = Arc::new(GatedGit {
            entered,
            release: Mutex::new(resumed),
            gate: AtomicBool::new(false),
            calls: AtomicUsize::new(0),
            base: request.artifact.base_commit.clone(),
        });
        let first = Materializer::new(pipeline.db.clone(), git.clone(), locator.clone());
        let original_confirmation = request.confirmation_id.clone();
        let worker = std::thread::spawn(move || first.materialize(request));
        checkpoint.recv_timeout(Duration::from_secs(10)).unwrap();
        let reserved: i64 = pipeline.db.with_conn(|conn| conn.query_row(
            "SELECT count(*) FROM delegation_materialization_receipts WHERE confirmation_id=?1 AND status='applying'",
            [&original_confirmation], |row| row.get(0),
        )).unwrap().unwrap();
        let connection = Connection::open(fixture.path().join("data.db")).unwrap();
        connection.busy_timeout(Duration::from_secs(5)).unwrap();
        let second = Materializer::new(SharedDb::new(connection), git.clone(), locator);
        let before = git.calls.load(Ordering::SeqCst);
        let blocked = second.materialize(sibling.clone());
        let after = git.calls.load(Ordering::SeqCst);
        let independent = second.materialize(other);
        release.send(()).unwrap();
        let first_result = worker.join().unwrap();
        assert_eq!(reserved, 1, "reserve before checking a mutable checkout");
        assert_eq!(blocked, Err(MaterializationError::WorkspaceBusy));
        assert_eq!(
            before, after,
            "a busy workspace must perform no Git operation"
        );
        assert_eq!(independent.unwrap().status, MaterializationStatus::Applied);
        assert_eq!(first_result.unwrap().status, MaterializationStatus::Applied);
        let untouched: (i64, String) = pipeline.db.with_conn(|conn| conn.query_row(
            "SELECT (SELECT count(*) FROM delegation_materialization_receipts WHERE confirmation_id=?1),status FROM work_package_confirmations WHERE id=?1",
            [&sibling.confirmation_id], |row| Ok((row.get(0)?,row.get(1)?)),
        )).unwrap().unwrap();
        assert_eq!(
            untouched,
            (0, "approved".into()),
            "busy is not a failed or consumed approval"
        );
    }

    #[test]
    fn busy_handoff_reuses_exact_approval_only_after_workspace_is_resolved() {
        use super::super::materializer::MaterializeRequest;
        let (canonical, _storage, pipeline, prepared) = prepared_change_fixture(None);
        let template = MaterializeRequest {
            scope: prepared.scope.clone(),
            confirmation_id: "not-yet-confirmed".into(),
            artifact: pipeline
                .workflow
                .artifacts
                .load_ready(&prepared.artifact_id)
                .unwrap(),
            observed_base_revision: prepared.base_revision.clone(),
            now: NOW,
        };
        let blocker = sibling_materialize_request(&pipeline.db, &template, prepared.scope.clone());
        // A previously persisted, independently approved write in this project.
        pipeline.db.with_conn(|conn| conn.execute(
            "INSERT INTO delegation_materialization_receipts
             (id,confirmation_id,change_set_id,work_package_id,scope_digest,artifact_id,base_commit,
              reviewed_commit_sha,reviewed_diff_hash,changed_paths_json,status,created_at,updated_at)
             VALUES ('blocking-receipt',?1,?2,?3,?4,?5,?6,?7,?8,'[]','applying',?9,?9)",
            params![blocker.confirmation_id,blocker.artifact.change_set_id,blocker.artifact.work_package_id,
                blocker.artifact.scope_digest,blocker.artifact.id,blocker.artifact.base_commit,
                blocker.artifact.commit_sha,blocker.artifact.diff_hash,NOW],
        )).unwrap().unwrap();
        assert!(matches!(
            pipeline.confirm_and_materialize(&prepared, 3600, NOW),
            Err(ChangePipelineError::WorkspaceBusy)
        ));
        let waiting = pipeline
            .handoffs
            .load(&prepared.delivery_id)
            .unwrap()
            .unwrap();
        assert_eq!(waiting.status, ChangeHandoffStatus::ConfirmationPending);
        assert_eq!(
            fs::read_to_string(canonical.path().join("src/feature.txt")).unwrap(),
            "original\n"
        );
        pipeline.db.with_conn(|conn| conn.execute(
            "UPDATE delegation_materialization_receipts SET status='unknown' WHERE id='blocking-receipt'", [],
        )).unwrap().unwrap();
        assert!(matches!(
            pipeline.confirm_and_materialize(&prepared, 7200, NOW + 1),
            Err(ChangePipelineError::MaterializationIndeterminate)
        ));
        // Fixture-only resolution of a known non-executed write; production
        // never clears an unknown receipt or retries it automatically.
        pipeline.db.with_conn(|conn| conn.execute(
            "UPDATE delegation_materialization_receipts SET status='refused' WHERE id='blocking-receipt'", [],
        )).unwrap().unwrap();
        let receipt = pipeline
            .confirm_and_materialize(&prepared, 7200, NOW + 2)
            .unwrap();
        assert_eq!(receipt.status, MaterializationStatus::Applied);
        assert_eq!(Some(receipt.confirmation_id), waiting.confirmation_id);
        let approvals: (i64, i64) = pipeline.db.with_conn(|conn| conn.query_row(
            "SELECT count(*),max(expires_at) FROM work_package_confirmations WHERE work_package_id=?1",
            [&prepared.work_package_id], |row| Ok((row.get(0)?,row.get(1)?)),
        )).unwrap().unwrap();
        assert_eq!(
            approvals,
            (1, NOW + 3600),
            "waiting must not renew or duplicate authority"
        );
    }

    #[test]
    fn materialization_failures_keep_exact_receipts_and_never_replay() {
        use super::super::{
            materializer::MaterializeRequest,
            workspace_isolation::{GitCommandOutput, GitCommandRunner},
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct FaultGit {
            conflict: bool,
            picks: AtomicUsize,
            seal_before_readback: Option<SharedDb>,
        }
        impl GitCommandRunner for FaultGit {
            fn run(&self, cwd: &Path, args: &[String]) -> std::io::Result<GitCommandOutput> {
                if args.first().is_some_and(|arg| arg == "cherry-pick") {
                    if args.get(1).is_some_and(|arg| arg == "--abort") {
                        return Ok(GitCommandOutput {
                            status: Some(0),
                            stdout: vec![],
                        });
                    }
                    self.picks.fetch_add(1, Ordering::SeqCst);
                    if self.conflict {
                        return Ok(GitCommandOutput {
                            status: Some(1),
                            stdout: vec![],
                        });
                    }
                }
                // A real successful write whose subsequent readback becomes
                // unavailable must not be described as a safe pre-write failure.
                if self.picks.load(Ordering::SeqCst) > 0
                    && args.first().is_some_and(|arg| arg == "rev-parse")
                {
                    if let Some(db) = &self.seal_before_readback {
                        db.with_conn(|conn| conn.execute(
                            "UPDATE delegation_materialization_receipts SET status='unknown',error_class='synthetic_interruption' WHERE status='applying'", [],
                        )).unwrap().unwrap();
                        return ProcessGitCommandRunner.run(cwd, args);
                    }
                    return Err(std::io::Error::other("synthetic lost readback"));
                }
                ProcessGitCommandRunner.run(cwd, args)
            }
        }

        for (conflict, seal) in [(true, false), (false, false), (false, true)] {
            let (canonical, _storage, pipeline, prepared) = prepared_change_fixture(None);
            let confirmation = pipeline
                .record_confirmation(&prepared, true, 3600, NOW)
                .unwrap();
            let artifact = pipeline
                .workflow
                .artifacts
                .load_ready(&prepared.artifact_id)
                .unwrap();
            let runner = Arc::new(FaultGit {
                conflict,
                picks: AtomicUsize::new(0),
                seal_before_readback: seal.then(|| pipeline.db.clone()),
            });
            let root = canonical.path().to_path_buf();
            let locator = Arc::new(move |_: &WorkPackageScope| Ok(root.clone()));
            let materializer = Materializer::new(pipeline.db.clone(), runner.clone(), locator);
            let request = MaterializeRequest {
                scope: prepared.scope.clone(),
                confirmation_id: confirmation.id.clone(),
                artifact,
                observed_base_revision: prepared.base_revision.clone(),
                now: NOW,
            };
            let error = materializer.materialize(request.clone()).unwrap_err();
            assert_eq!(
                error,
                if conflict {
                    MaterializationError::GitFailed
                } else {
                    MaterializationError::Indeterminate
                }
            );
            let saved: (String, Option<String>) = pipeline.db.with_conn(|conn| conn.query_row(
                "SELECT status,error_class FROM delegation_materialization_receipts WHERE confirmation_id=?1",
                [&confirmation.id], |row| Ok((row.get(0)?, row.get(1)?)),
            )).unwrap().unwrap();
            assert_eq!(saved.0, if conflict { "refused" } else { "unknown" });
            assert_eq!(
                saved.1.as_deref(),
                Some(if conflict {
                    "cherry_pick_conflict"
                } else if seal {
                    "synthetic_interruption"
                } else {
                    "post_apply_head_unavailable"
                })
            );
            assert!(materializer.materialize(request.clone()).is_err());
            if !conflict {
                let sibling =
                    sibling_materialize_request(&pipeline.db, &request, request.scope.clone());
                assert_eq!(
                    materializer.materialize(sibling),
                    Err(MaterializationError::Indeterminate),
                    "a new work package cannot bypass an unknown write in the same project"
                );
            }
            assert_eq!(runner.picks.load(Ordering::SeqCst), 1);
            assert_eq!(
                fs::read_to_string(canonical.path().join("src/feature.txt"))
                    .unwrap()
                    .replace("\r\n", "\n"),
                if conflict { "original\n" } else { "updated\n" }
            );
        }
    }

    #[test]
    fn materialization_process_loss_preserves_effects_and_repairs_only_verified_receipts() {
        use super::super::{
            materializer::MaterializeRequest,
            workspace_isolation::{GitCommandOutput, GitCommandRunner},
        };
        use std::time::{Duration, Instant};
        const CHILD_ROOT: &str = "ANGELBOT_PRIVATE_MATERIALIZATION_ROOT";
        const CHILD_STAGE: &str = "ANGELBOT_PRIVATE_MATERIALIZATION_STAGE";
        fn head(root: &Path) -> Vec<u8> {
            let output = Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(root)
                .output()
                .unwrap();
            assert!(output.status.success());
            output.stdout
        }
        fn hold(root: &Path, canonical: &Path, storage: &Path) -> ! {
            let marker = serde_json::json!({"pid":std::process::id(),"canonical":canonical,"storage":storage});
            fs::write(root.join("checkpoint.tmp"), marker.to_string()).unwrap();
            fs::rename(root.join("checkpoint.tmp"), root.join("checkpoint.json")).unwrap();
            loop {
                std::thread::park_timeout(Duration::from_secs(1));
            }
        }
        struct CrashGit {
            root: std::path::PathBuf,
            storage: std::path::PathBuf,
            stage: String,
        }
        impl GitCommandRunner for CrashGit {
            fn run(&self, cwd: &Path, args: &[String]) -> std::io::Result<GitCommandOutput> {
                if args.first().is_some_and(|arg| arg == "cherry-pick") {
                    match self.stage.as_str() {
                        "before_write" => hold(&self.root, cwd, &self.storage),
                        "partial_write" => {
                            fs::write(cwd.join("src/feature.txt"), "partial\n")?;
                            hold(&self.root, cwd, &self.storage);
                        }
                        "after_write" => {
                            let output = ProcessGitCommandRunner.run(cwd, args)?;
                            assert_eq!(output.status, Some(0));
                            hold(&self.root, cwd, &self.storage);
                        }
                        "journaled" => {}
                        _ => panic!("unknown crash stage"),
                    }
                }
                ProcessGitCommandRunner.run(cwd, args)
            }
        }
        if let Some(root) = std::env::var_os(CHILD_ROOT) {
            let root = std::path::PathBuf::from(root);
            let (canonical, storage, pipeline, prepared) = prepared_change_fixture(Some(&root));
            let confirmation = pipeline
                .record_confirmation(&prepared, true, 3600, NOW)
                .unwrap();
            let runner = Arc::new(CrashGit {
                root: root.clone(),
                storage: storage.path().into(),
                stage: std::env::var(CHILD_STAGE).unwrap(),
            });
            let canonical_root = canonical.path().to_path_buf();
            let materializer = Materializer::new(
                pipeline.db.clone(),
                runner,
                Arc::new(move |_: &WorkPackageScope| Ok(canonical_root.clone())),
            );
            let receipt = pipeline
                .workflow
                .materialize(
                    &materializer,
                    prepared.scope,
                    confirmation.id,
                    &prepared.artifact_id,
                    prepared.base_revision,
                    NOW,
                )
                .unwrap();
            assert_eq!(receipt.status, MaterializationStatus::Applied);
            hold(&root, canonical.path(), storage.path());
        }

        struct KillChild(std::process::Child);
        impl Drop for KillChild {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        for stage in ["before_write", "partial_write", "after_write", "journaled"] {
            let root = tempdir().unwrap();
            let output = fs::File::create(root.path().join("child.log")).unwrap();
            let mut child = KillChild(Command::new(std::env::current_exe().unwrap())
                .args(["agent::change_pipeline::tests::materialization_process_loss_preserves_effects_and_repairs_only_verified_receipts", "--exact", "--nocapture", "--test-threads=1"])
                .env(CHILD_ROOT, root.path()).env(CHILD_STAGE, stage)
                .stdout(output.try_clone().unwrap()).stderr(output).spawn().unwrap());
            let deadline = Instant::now() + Duration::from_secs(30);
            while !root.path().join("checkpoint.json").exists() {
                assert!(
                    child.0.try_wait().unwrap().is_none(),
                    "child ended before {stage}: {}",
                    fs::read_to_string(root.path().join("child.log")).unwrap()
                );
                assert!(
                    Instant::now() < deadline,
                    "no durable crash checkpoint for {stage}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
            let marker: serde_json::Value =
                serde_json::from_slice(&fs::read(root.path().join("checkpoint.json")).unwrap())
                    .unwrap();
            assert_eq!(marker["pid"].as_u64().unwrap(), u64::from(child.0.id()));
            child.0.kill().unwrap();
            assert!(!child.0.wait().unwrap().success());
            let canonical = Path::new(marker["canonical"].as_str().unwrap());
            let storage = Path::new(marker["storage"].as_str().unwrap());
            let owned_root = root.path().canonicalize().unwrap();
            assert!(
                canonical.canonicalize().unwrap().starts_with(&owned_root)
                    && storage.canonicalize().unwrap().starts_with(&owned_root)
            );
            let original_head = head(canonical);
            let bytes = fs::read(canonical.join("src/feature.txt")).unwrap();
            assert_eq!(
                String::from_utf8(bytes.clone())
                    .unwrap()
                    .replace("\r\n", "\n"),
                match stage {
                    "before_write" => "original\n",
                    "partial_write" => "partial\n",
                    _ => "updated\n",
                }
            );
            let db = SharedDb::new(Connection::open(root.path().join("data.db")).unwrap());
            let provider =
                Arc::new(GitWorktreeProvider::new(storage, storage.join("manifests")).unwrap());
            let pipeline = ChangePipeline::new(db.clone(), provider);
            let before: String = db
                .with_conn(|conn| {
                    conn.query_row(
                        "SELECT status FROM delegation_materialization_receipts",
                        [],
                        |row| row.get(0),
                    )
                })
                .unwrap()
                .unwrap();
            assert_eq!(
                before,
                if stage == "journaled" {
                    "applied"
                } else {
                    "applying"
                },
                "the child must die before normal shutdown or receipt completion"
            );
            pipeline.recover(NOW + 1).unwrap();
            pipeline.recover(NOW + 2).unwrap();
            assert_eq!(head(canonical), original_head);
            assert_eq!(
                fs::read(canonical.join("src/feature.txt")).unwrap(),
                bytes,
                "recovery must never abort, overwrite or replay {stage}"
            );
            let saved: (String, Option<String>, String, String, i64) = db.with_conn(|conn| conn.query_row(
                "SELECT status,error_class,confirmation_id,artifact_id,updated_at FROM delegation_materialization_receipts", [],
                |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)),
            )).unwrap().unwrap();
            assert_eq!(
                saved.0,
                if stage == "journaled" {
                    "applied"
                } else {
                    "unknown"
                }
            );
            assert_eq!(
                saved.1.as_deref(),
                if stage == "journaled" {
                    None
                } else {
                    Some("application_interrupted")
                }
            );
            assert_eq!(saved.4, if stage == "journaled" { NOW } else { NOW + 1 });
            assert_eq!(
                pipeline
                    .is_materialized("delivery_change", 1, "attempt_change")
                    .unwrap(),
                stage == "journaled"
            );
            if stage != "journaled" {
                let prepared = pipeline
                    .prepare(
                        &DeliveryScope {
                            session_id: "session_change".into(),
                            message_id: "message_change".into(),
                            parent_run_id: "run_change".into(),
                        },
                        "delivery_change",
                        NOW + 2,
                    )
                    .unwrap();
                assert!(matches!(
                    pipeline.confirm_and_materialize(&prepared, 3600, NOW + 2),
                    Err(ChangePipelineError::MaterializationIndeterminate)
                ));
                let count: i64 = db
                    .with_conn(|conn| {
                        conn.query_row(
                            "SELECT count(*) FROM work_package_confirmations",
                            [],
                            |row| row.get(0),
                        )
                    })
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    count, 1,
                    "a new approval must not bypass an unknown previous write"
                );
            }
            let canonical_root = canonical.to_path_buf();
            let materializer = Materializer::new(
                db,
                Arc::new(ProcessGitCommandRunner),
                Arc::new(move |_: &WorkPackageScope| Ok(canonical_root.clone())),
            );
            let artifact = pipeline.workflow.artifacts.load_ready(&saved.3).unwrap();
            let result = materializer.materialize(MaterializeRequest {
                scope: scope(),
                confirmation_id: saved.2,
                observed_base_revision: artifact.base_revision.clone(),
                artifact,
                now: NOW + 2,
            });
            if stage == "journaled" {
                assert_eq!(result.unwrap().status, MaterializationStatus::Applied);
            } else {
                assert_eq!(result, Err(MaterializationError::Indeterminate));
            }
            assert_eq!(
                head(canonical),
                original_head,
                "repeating the exact request must not create a second commit"
            );
            assert_eq!(fs::read(canonical.join("src/feature.txt")).unwrap(), bytes);
        }
    }
}
