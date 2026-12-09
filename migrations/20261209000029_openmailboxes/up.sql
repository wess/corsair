-- Mailboxes anyone can claim on a shared domain (a free address at the
-- operator's own domain), each its own account.
--
-- The mailbox is linked to its account through `addresses.user_id` exactly as
-- an owner's own mailbox is, and that is also what makes it the account that
-- pays: storage, daily limits, sending holds and delivery stats follow the
-- mailbox's account where one is set, and the domain's owner otherwise. Before
-- this migration a linked mailbox's account was always the domain's owner, so
-- that rule changes nothing for any existing row.

-- Only the instance owner or a system admin may set this. See src/mailboxes.
ALTER TABLE domains ADD COLUMN open_signup BOOLEAN NOT NULL DEFAULT false;

-- The shared domain an account's mailbox is on. NULL for every account that
-- brought its own domain.
ALTER TABLE users ADD COLUMN shared_domain_id UUID REFERENCES domains(id) ON DELETE SET NULL;
-- Where a mailbox signup came from, for the per-address daily cap.
ALTER TABLE users ADD COLUMN signup_ip TEXT;
CREATE INDEX users_signup_ip_idx ON users (signup_ip, created_at) WHERE signup_ip IS NOT NULL;
CREATE INDEX users_shared_domain_idx ON users (shared_domain_id) WHERE shared_domain_id IS NOT NULL;
