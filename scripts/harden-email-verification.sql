BEGIN;
-- Existing accounts were not necessarily created with verification enabled.
ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_pending boolean NOT NULL DEFAULT false;
ALTER TABLE email_verifications ADD COLUMN IF NOT EXISTS user_id uuid;
ALTER TABLE email_verifications ALTER COLUMN token TYPE varchar(255);

-- Keep links issued before the upgrade usable only for their original account.
UPDATE email_verifications AS ev
SET user_id = u.id
FROM users AS u
WHERE ev.user_id IS NULL AND ev.email = u.email AND ev.created_at >= u.created_at
  AND ev.token ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$';

UPDATE email_verifications
SET token = encode(sha256(convert_to(token, 'UTF8')), 'hex')
WHERE token ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$';

CREATE INDEX IF NOT EXISTS email_verifications_token_index ON email_verifications (token);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'email_verifications'::regclass
      AND conname = 'email_verifications_user_id_foreign'
  ) THEN
    ALTER TABLE email_verifications ADD CONSTRAINT email_verifications_user_id_foreign
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
  END IF;
END $$;
COMMIT;
