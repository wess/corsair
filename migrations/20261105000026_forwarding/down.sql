-- The old constraints cannot hold while a forwarding key exists, and such a key
-- means nothing to code that predates it.
DELETE FROM api_keys WHERE permission = 'forwarding_access';
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_permission_chk;
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_scope_chk;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_permission_chk
  CHECK (permission IN ('full_access', 'sending_access'));
ALTER TABLE api_keys ADD CONSTRAINT api_keys_scope_chk
  CHECK (domain_id IS NULL OR permission = 'sending_access');
