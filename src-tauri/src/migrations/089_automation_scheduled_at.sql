-- Preserve the planned occurrence separately from the receipt's recording time.
ALTER TABLE automation_runs ADD COLUMN scheduled_at INTEGER;
