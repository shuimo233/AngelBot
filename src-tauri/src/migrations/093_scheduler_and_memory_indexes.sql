-- Recovery and admission only inspect live runs. Keep finished receipts out of their index.
CREATE INDEX IF NOT EXISTS idx_automation_runs_running ON automation_runs(automation_id, started_at)
    WHERE status = 'running';

-- Frequency, permissions and lifecycle metadata are read from memories at query time.
-- Only changes to the FTS document need to rewrite the full-text index.
-- Migration 004 indexed subsequent writes only. Backfill pre-existing documents
-- before metadata updates stop rewriting them, preserving current FTS rowids.
INSERT INTO memories_fts(id, content)
    SELECT id, content FROM memories
    WHERE id IS NOT NULL AND id NOT IN (SELECT id FROM memories_fts WHERE id IS NOT NULL);

DROP TRIGGER IF EXISTS memories_fts_au;
CREATE TRIGGER memories_fts_au AFTER UPDATE OF id, content ON memories
WHEN old.id IS NOT new.id OR old.content IS NOT new.content BEGIN
    DELETE FROM memories_fts WHERE id = old.id;
    INSERT INTO memories_fts(id, content) VALUES (new.id, new.content);
END;
