-- A third kind of API key: forwarding_access sets which external addresses a
-- mailbox's incoming mail is copied to (`/api/forwarding`), and nothing else.
-- It cannot send, and a sending key cannot change forwarding.
--
-- Like sending_access it may be narrowed to one domain. A key that can only
-- touch forwarding on one domain is usefully narrower than one that can touch
-- every domain the account owns; full_access stays account-wide.
ALTER TABLE api_keys DROP CONSTRAINT api_keys_permission_chk;
ALTER TABLE api_keys DROP CONSTRAINT api_keys_scope_chk;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_permission_chk
  CHECK (permission IN ('full_access', 'sending_access', 'forwarding_access'));
ALTER TABLE api_keys ADD CONSTRAINT api_keys_scope_chk
  CHECK (domain_id IS NULL OR permission IN ('sending_access', 'forwarding_access'));
