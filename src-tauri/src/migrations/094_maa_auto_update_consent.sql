ALTER TABLE maa_automation_options
    ADD COLUMN allow_auto_update INTEGER NOT NULL DEFAULT 0 CHECK (allow_auto_update IN (0, 1));
