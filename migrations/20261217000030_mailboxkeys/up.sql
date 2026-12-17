-- A fourth kind of API key: mailbox_access manages mailboxes and aliases
-- (`/api/domains/:id/addresses` and `/api/addresses/:id`) for a control plane
-- that runs a client's mail without a panel session. Narrowed to one domain, or
-- with no domain reaching every domain the account owns. It cannot send,
-- forward, read mail, touch DNS or billing, or reach a domain the account only
-- administers.
ALTER TABLE api_keys DROP CONSTRAINT api_keys_permission_chk;
ALTER TABLE api_keys DROP CONSTRAINT api_keys_scope_chk;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_permission_chk
  CHECK (permission IN ('full_access', 'sending_access', 'forwarding_access', 'mailbox_access'));
ALTER TABLE api_keys ADD CONSTRAINT api_keys_scope_chk
  CHECK (domain_id IS NULL OR permission IN ('sending_access', 'forwarding_access', 'mailbox_access'));
