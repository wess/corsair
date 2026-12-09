DROP INDEX IF EXISTS users_shared_domain_idx;
DROP INDEX IF EXISTS users_signup_ip_idx;
ALTER TABLE users DROP COLUMN IF EXISTS signup_ip;
ALTER TABLE users DROP COLUMN IF EXISTS shared_domain_id;
ALTER TABLE domains DROP COLUMN IF EXISTS open_signup;
