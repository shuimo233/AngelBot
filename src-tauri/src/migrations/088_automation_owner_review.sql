ALTER TABLE automation_runs ADD COLUMN owner_reviewed_at INTEGER
    CHECK (owner_reviewed_at IS NULL OR status = 'attention_required');
