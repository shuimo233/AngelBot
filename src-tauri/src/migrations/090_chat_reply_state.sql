-- The latest completed interactive reply in each Main. Branch pruning removes
-- the marker with its message, and retaining a read marker prevents reclaims.
CREATE TABLE IF NOT EXISTS chat_reply_state (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    notification_claimed INTEGER NOT NULL DEFAULT 0 CHECK (notification_claimed IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_chat_reply_state_message ON chat_reply_state(message_id);
