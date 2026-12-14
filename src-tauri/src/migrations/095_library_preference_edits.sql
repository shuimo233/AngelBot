-- Owner edits keep the original observation and its evidence intact.
ALTER TABLE adaptive_constraints ADD COLUMN user_value TEXT;
