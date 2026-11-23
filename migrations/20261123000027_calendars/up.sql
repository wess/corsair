-- Calendars, served over CalDAV (RFC 4791), shown in the webmail, and written
-- by the invitation reader.
--
-- The shape is the contacts one on purpose. A calendar's sync_token is its
-- modseq: each object write advances it in the same transaction and stamps the
-- object with the new value, so "what changed since token N" is `modseq > N`.
-- Deleted objects stay as tombstones (deleted_at set, ical emptied) so
-- sync-collection can report them.
CREATE TABLE calendars (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address_id UUID NOT NULL REFERENCES addresses(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT,
  description TEXT,
  -- The calendar-timezone property: a VTIMEZONE exactly as the client wrote it.
  timezone TEXT,
  components JSONB NOT NULL DEFAULT '["VEVENT","VTODO"]'::jsonb,
  position INTEGER NOT NULL DEFAULT 0,
  sync_token BIGINT NOT NULL DEFAULT 1,
  -- Tombstones are not kept for ever. This is the modseq of the newest one
  -- that has been dropped: a client whose token is older than it can no longer
  -- be told everything that was deleted, and is told to start again instead.
  sync_floor BIGINT NOT NULL DEFAULT 0,
  -- The size of what the calendar holds, kept in step by the same transaction
  -- as every write, so the mailbox's total is fifty rows to add up and never a
  -- scan of every object it has.
  bytes BIGINT NOT NULL DEFAULT 0,
  -- Set on a subscribed calendar: a read-only copy of a feed kept somewhere
  -- else. The address is a bearer credential for that calendar, so it is
  -- encrypted, and nothing but the refresh job ever decrypts it.
  feed_url_enc TEXT,
  feed_host TEXT,
  feed_etag TEXT,
  feed_checked_at TIMESTAMPTZ,
  feed_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The default calendar is created lazily on first use; two clients
  -- discovering at once must both land on the same row.
  CONSTRAINT calendars_slug_key UNIQUE (address_id, slug)
);
CREATE INDEX calendars_feed_idx ON calendars (feed_checked_at NULLS FIRST)
  WHERE feed_url_enc IS NOT NULL;

CREATE TABLE calendar_objects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_id UUID NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  address_id UUID NOT NULL REFERENCES addresses(id) ON DELETE CASCADE,
  href TEXT NOT NULL,
  uid TEXT NOT NULL,
  etag TEXT NOT NULL,
  ical TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- VEVENT, VTODO or VJOURNAL: one kind per object (RFC 4791 4.1).
  component TEXT NOT NULL,
  summary TEXT,
  -- The span every occurrence falls inside, for time-range queries. Both are
  -- NULL for anything that is not an event; last_end alone is NULL for a series
  -- with no end.
  first_start TIMESTAMPTZ,
  last_end TIMESTAMPTZ,
  modseq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  -- A tombstone keeps its href, and a later PUT to the same name revives it.
  CONSTRAINT calendar_objects_href_key UNIQUE (calendar_id, href)
);
-- RFC 4791 5.3.2: a UID is unique within a calendar. Tombstones do not count.
CREATE UNIQUE INDEX calendar_objects_uid_idx ON calendar_objects (calendar_id, uid)
  WHERE deleted_at IS NULL;
CREATE INDEX calendar_objects_sync_idx ON calendar_objects (calendar_id, modseq);
-- Counting a calendar's tombstones, and finding its oldest, without its live rows.
CREATE INDEX calendar_objects_tombstone_idx ON calendar_objects (calendar_id, modseq)
  WHERE deleted_at IS NOT NULL;
CREATE INDEX calendar_objects_range_idx ON calendar_objects (calendar_id, first_start)
  WHERE deleted_at IS NULL;
-- An invitation's reply names an event by UID alone, across the mailbox's calendars.
CREATE INDEX calendar_objects_address_uid_idx ON calendar_objects (address_id, uid)
  WHERE deleted_at IS NULL;
