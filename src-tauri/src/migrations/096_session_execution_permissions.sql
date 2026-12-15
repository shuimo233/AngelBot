-- The absence of an override means "inherit the current global grant",
-- including its expiry. Never copy the global value into a session.
-- Authority is local to the installation, not portable conversation data.
CREATE TABLE IF NOT EXISTS session_execution_permissions (
    session_id TEXT NOT NULL PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (permission IN ('ask', 'workspace_auto', 'full_access'))
);
