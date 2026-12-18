BEGIN;
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS password_reset_token_hash varchar(255),
  ADD COLUMN IF NOT EXISTS password_reset_expires_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_password_reset_token_hash_unique
  ON users (password_reset_token_hash);
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS family_id uuid;
CREATE INDEX IF NOT EXISTS refresh_tokens_family_id_index ON refresh_tokens (family_id);
COMMIT;
