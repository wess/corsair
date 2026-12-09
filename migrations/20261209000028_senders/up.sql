-- Pausing an account's outbound mail.
--
-- A hold is a column on the account rather than `status = 'suspended'`: the
-- account keeps its panel, its mailboxes and its incoming mail, and loses only
-- the ability to send, which is the part that costs every other customer on
-- this IP their reputation. Queued rows move to `held` so the claim's partial
-- index never sees them, and come back as `queued` on release.
ALTER TABLE users ADD COLUMN send_held_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN send_hold_reason TEXT;
ALTER TABLE users ADD COLUMN send_hold_detail TEXT;
ALTER TABLE users ADD COLUMN send_released_at TIMESTAMPTZ;
-- An operator's choice of sending address for the account; NULL is automatic.
ALTER TABLE users ADD COLUMN send_pool TEXT;
ALTER TABLE users ADD CONSTRAINT users_send_hold_reason_chk
  CHECK (send_hold_reason IS NULL OR send_hold_reason IN ('bounces', 'complaints', 'refusals', 'manual'));
CREATE INDEX users_send_held_idx ON users (id) WHERE send_held_at IS NOT NULL;
CREATE INDEX deliveries_held_idx ON deliveries (domain_id) WHERE status = 'held';

-- Every spam complaint about mail this server sent, from either source: a
-- feedback report at an API send's bounce address, or one from a mailbox
-- provider's feedback loop at FBL_ADDRESS. Counted by the sender checks.
-- `suppressions` cannot be the count: it holds one row per address for ever,
-- so a second complaint from the same person, or one a year ago, reads wrong.
CREATE TABLE complaints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain_id UUID REFERENCES domains(id) ON DELETE SET NULL,
  recipient TEXT,
  message_id TEXT,
  feedback_type TEXT NOT NULL DEFAULT 'abuse',
  source TEXT NOT NULL,
  reported_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT complaints_source_chk CHECK (source IN ('api', 'fbl'))
);
-- One report per message and recipient. Both sources can describe the same
-- API send, and a provider may resend a report.
CREATE UNIQUE INDEX complaints_once_idx
  ON complaints (user_id, coalesce(message_id, ''), coalesce(recipient, ''));
CREATE INDEX complaints_user_time_idx ON complaints (user_id, created_at);
CREATE INDEX deliveries_message_id_idx ON deliveries (message_id) WHERE message_id IS NOT NULL;
