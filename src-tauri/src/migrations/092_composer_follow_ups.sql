CREATE TABLE IF NOT EXISTS composer_follow_ups (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (unconfirmed IN (0, 1))
);
CREATE INDEX IF NOT EXISTS composer_follow_ups_order ON composer_follow_ups(session_id, position);

-- The user message uses the queue item's client ID. Its durable receipt and
-- removal from the queue must commit (or roll back) together.
CREATE TRIGGER IF NOT EXISTS consume_composer_follow_up
AFTER INSERT ON messages WHEN NEW.role = 'user'
BEGIN
    DELETE FROM composer_follow_ups WHERE id = NEW.id AND session_id = NEW.session_id;
END;
