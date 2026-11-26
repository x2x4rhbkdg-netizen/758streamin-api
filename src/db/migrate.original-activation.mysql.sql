-- Apply before deploying original activation tracking. No historical dates are guessed.
-- Idempotent on MySQL/MariaDB without ADD COLUMN IF NOT EXISTS.
SET @activation_sql = IF(
  EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
    AND table_name='devices' AND column_name='original_activated_at'),
  'SELECT 1',
  'ALTER TABLE devices ADD COLUMN original_activated_at DATETIME NULL'
);
PREPARE activation_statement FROM @activation_sql;
EXECUTE activation_statement;
DEALLOCATE PREPARE activation_statement;
