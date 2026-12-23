-- Optional reconciliation before deploying account-scoped sales.
-- Run only after reviewing the exact number of eligible accounts.
-- Lock users, persons and distributors in the same transaction before executing.
WITH candidates AS (
  SELECT u.id AS account_id, d.id AS distributor_id,
         count(*) OVER (PARTITION BY u.id) AS profiles,
         count(*) OVER (PARTITION BY d.id) AS accounts
  FROM users u
  JOIN persons p ON p.id = u.person_id AND p.email = u.email
  JOIN distributors d ON d.dni = p.dni AND d.email = u.email
  WHERE u.is_active AND u.is_verified AND u.email_verified
    AND 'DISTRIBUTOR' = ANY(u.roles)
    AND d.user_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM distributors linked WHERE linked.user_id = u.id)
), eligible AS (
  SELECT * FROM candidates WHERE profiles = 1 AND accounts = 1
), linked AS (
  UPDATE distributors d SET user_id = e.account_id
  FROM eligible e
  WHERE d.id = e.distributor_id AND d.user_id IS NULL
    AND (SELECT count(*) FROM eligible) =
        nullif(current_setting('garrsys.approved_distributor_count', true), '')::int
  RETURNING 1
)
SELECT (SELECT count(*)::int FROM eligible) AS eligible, count(*)::int AS linked FROM linked;
