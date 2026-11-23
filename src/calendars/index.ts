import { createHash } from "node:crypto"
import { contactsAllowed } from "../contacts/index.ts"
import { allColumns, type Connection, db, num } from "../db/index.ts"
import { boundsOf, FLOATING_SLACK, type ObjectKind, readObject } from "../ical/event/index.ts"
import {
  type Address,
  type Calendar,
  type CalendarObject,
  calendarObjects,
  calendars,
} from "../schema/index.ts"

/**
 * Calendars: the store behind CalDAV (`src/caldav`), the webmail's calendar, the
 * invitation reader (`src/invites`), and subscribed feeds (`./feed`).
 *
 * It is the contacts store over again, on purpose — the same sync token that is
 * also the row lock, the same tombstones, the same rule that what a client wrote
 * is served back byte for byte. What differs is that a mailbox has several
 * calendars rather than one book, and that an object has a place in time, which
 * is extracted on write so a question about one week does not parse ten years.
 */

/** Calendars one mailbox may have, subscriptions included. */
export const MAX_CALENDARS = 50

/** Objects one calendar may hold. A feed larger than this is refused, not truncated. */
export const MAX_OBJECTS = 20_000

/**
 * What one mailbox's calendars may hold between them, in bytes of iCalendar.
 *
 * Without it the only bound was fifty calendars of twenty thousand objects of a
 * megabyte each, which is a terabyte in the database for one sign-in. A decade
 * of a busy calendar is a few megabytes; this is room for inline attachments
 * and a great many subscriptions, and no more.
 */
export const MAX_MAILBOX_BYTES = 256 * 1024 * 1024

/**
 * Tombstones one calendar keeps. Past this the oldest are dropped and the
 * calendar's `sync_floor` rises to cover them, so a client that had not yet
 * heard of those deletions is told to start again rather than left believing
 * it is up to date. Deleting is otherwise a way to add rows for ever.
 */
export const MAX_TOMBSTONES = 5_000

/** How long a tombstone is kept when nothing is crowding it out. */
export const TOMBSTONE_DAYS = 90

export const DEFAULT_CALENDAR = "default"

/**
 * Who has calendars: whoever has an address book, for the same reasons. An
 * alias is a routing entry, and an agent's mailbox reads mail — a calendar it
 * could write is a place for a prompt injection to book a person's afternoon.
 */
export const calendarsAllowed = (address: Address): boolean => contactsAllowed(address)

export const isSubscription = (calendar: Calendar): boolean => calendar.feed_url_enc !== null

export const etagOf = (ical: string): string =>
  createHash("sha256").update(ical).digest("hex").slice(0, 32)

// calendars

const COLUMNS = allColumns(calendars).join(", ")
const OBJECT_COLUMNS = allColumns(calendarObjects).join(", ")

/**
 * The mailbox's first calendar, created on first use.
 *
 * Lazily, so existing mailboxes need no backfill and one that never opens a
 * calendar never has a row. The unique constraint makes two concurrent first
 * requests agree on one.
 */
export const defaultCalendar = async (addressId: string): Promise<Calendar> => {
  await db().execute({
    text: `INSERT INTO calendars (address_id, slug, name) VALUES ($1, $2, 'Calendar')
           ON CONFLICT (address_id, slug) DO NOTHING`,
    values: [addressId, DEFAULT_CALENDAR],
  })
  const row = await db().one<Calendar>({
    text: `SELECT ${COLUMNS} FROM calendars WHERE address_id = $1 AND slug = $2`,
    values: [addressId, DEFAULT_CALENDAR],
  })
  if (!row) throw new Error(`calendar for ${addressId} vanished`)
  return row
}

/** Every calendar of a mailbox. There is always at least one: deleting the last brings the default back. */
export const calendarsOf = async (addressId: string): Promise<Calendar[]> => {
  const list = () =>
    db().all<Calendar>({
      text: `SELECT ${COLUMNS} FROM calendars WHERE address_id = $1
              ORDER BY position, created_at, id`,
      values: [addressId],
    })
  const rows = await list()
  if (rows.length) return rows
  await defaultCalendar(addressId)
  return list()
}

export const calendarBySlug = (addressId: string, slug: string): Promise<Calendar | null> =>
  db().one<Calendar>({
    text: `SELECT ${COLUMNS} FROM calendars WHERE address_id = $1 AND slug = $2`,
    values: [addressId, slug],
  })

export const ownedCalendar = (addressId: string, id: string): Promise<Calendar | null> =>
  db().one<Calendar>({
    text: `SELECT ${COLUMNS} FROM calendars WHERE id = $1 AND address_id = $2`,
    values: [id, addressId],
  })

/**
 * A collection name a client may choose. Most send a UUID; it is echoed in
 * every path, so anything that would change the path's meaning is refused.
 */
export const validSlug = (slug: string): boolean =>
  slug.length > 0 &&
  slug.length <= 100 &&
  !slug.startsWith(".") &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  !/[\u0000-\u001f\u007f/\\?#%]/.test(slug)

/** `#RRGGBB` or `#RRGGBBAA`, which is what every client sends for a calendar colour. */
export const validColor = (color: string): boolean =>
  /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(color)

const KINDS: readonly ObjectKind[] = ["VEVENT", "VTODO", "VJOURNAL"]

export type CalendarInput = {
  slug: string
  name: string
  color?: string | null
  description?: string | null
  timezone?: string | null
  components?: string[]
  feed?: { urlEnc: string; host: string } | null
}

export type CalendarResult =
  | { ok: true; calendar: Calendar }
  | { ok: false; reason: "exists" | "limit" }

export const createCalendar = async (
  addressId: string,
  input: CalendarInput,
): Promise<CalendarResult> => {
  const components = (input.components ?? ["VEVENT", "VTODO"]).filter((c) =>
    KINDS.includes(c as ObjectKind),
  )
  return db().transaction(async (conn) => {
    // The mailbox row is the lock: two creations racing past the limit would
    // otherwise both count forty-nine.
    await conn.one({
      text: "SELECT id FROM addresses WHERE id = $1 FOR UPDATE",
      values: [addressId],
    })
    const count = await conn.one<{ count: string }>({
      text: "SELECT count(*)::text AS count FROM calendars WHERE address_id = $1",
      values: [addressId],
    })
    if (Number(count?.count ?? 0) >= MAX_CALENDARS)
      return { ok: false as const, reason: "limit" as const }

    const row = await conn.one<Calendar>({
      text: `INSERT INTO calendars
               (address_id, slug, name, color, description, timezone, components, position,
                feed_url_enc, feed_host)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb,
                     (SELECT coalesce(max(position), 0) + 1 FROM calendars WHERE address_id = $1),
                     $8, $9)
             ON CONFLICT (address_id, slug) DO NOTHING
             RETURNING ${COLUMNS}`,
      values: [
        addressId,
        input.slug,
        input.name.trim().slice(0, 200) || "Calendar",
        input.color ?? null,
        input.description?.slice(0, 2000) ?? null,
        input.timezone ?? null,
        components.length ? components : ["VEVENT", "VTODO"],
        input.feed?.urlEnc ?? null,
        input.feed?.host ?? null,
      ],
    })
    return row
      ? { ok: true as const, calendar: row }
      : { ok: false as const, reason: "exists" as const }
  })
}

export type CalendarPatch = {
  name?: string
  color?: string | null
  description?: string | null
  timezone?: string | null
  position?: number
}

export const updateCalendar = async (
  calendar: Calendar,
  patch: CalendarPatch,
): Promise<Calendar> => {
  const next = {
    name:
      patch.name !== undefined ? patch.name.trim().slice(0, 200) || calendar.name : calendar.name,
    color: patch.color !== undefined ? patch.color : calendar.color,
    description:
      patch.description !== undefined
        ? (patch.description?.slice(0, 2000) ?? null)
        : calendar.description,
    timezone: patch.timezone !== undefined ? patch.timezone : calendar.timezone,
    position: patch.position !== undefined ? patch.position : calendar.position,
  }
  const row = await db().one<Calendar>({
    text: `UPDATE calendars SET name = $2, color = $3, description = $4, timezone = $5, position = $6
            WHERE id = $1 RETURNING ${COLUMNS}`,
    values: [calendar.id, next.name, next.color, next.description, next.timezone, next.position],
  })
  return row ?? calendar
}

/**
 * Removes a calendar and everything in it. No tombstone: a sync client learns a
 * collection is gone by its absence from the home set, and for a subscription
 * this is also what erases the feed's address.
 */
export const deleteCalendar = async (calendar: Calendar): Promise<void> => {
  await db().execute({ text: "DELETE FROM calendars WHERE id = $1", values: [calendar.id] })
}

export const calendarToken = async (calendarId: string): Promise<number> => {
  const row = await db().one<{ sync_token: bigint }>({
    text: "SELECT sync_token FROM calendars WHERE id = $1",
    values: [calendarId],
  })
  return num(row?.sync_token)
}

/**
 * The oldest token a client may still sync from. Read *after* the changes it
 * guards: a purge that commits in between is then seen here, and the client is
 * sent back to the start instead of being handed a list with a hole in it.
 */
export const calendarFloor = async (calendarId: string): Promise<number> => {
  const row = await db().one<{ sync_floor: bigint }>({
    text: "SELECT sync_floor FROM calendars WHERE id = $1",
    values: [calendarId],
  })
  return num(row?.sync_floor)
}

/**
 * Deletes the tombstones `%s` selects and raises each calendar's floor past the
 * newest one it lost, in one statement so the two cannot be seen apart.
 */
const DROP_TOMBSTONES = `
  WITH gone AS (
    DELETE FROM calendar_objects WHERE id IN (%s) RETURNING calendar_id, modseq
  ), raised AS (
    UPDATE calendars c SET sync_floor = GREATEST(c.sync_floor, g.top)
      FROM (SELECT calendar_id, max(modseq) AS top FROM gone GROUP BY calendar_id) g
     WHERE c.id = g.calendar_id
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone)::text AS count`

/**
 * Drops tombstones older than `TOMBSTONE_DAYS`, a batch at a time. The worker's
 * sweep calls this; `deleteObject` drops them sooner when a calendar has too many.
 */
export const purgeTombstones = async (now: Date = new Date(), batch = 5_000): Promise<number> => {
  const before = new Date(now.getTime() - TOMBSTONE_DAYS * 86_400_000)
  const row = await db().one<{ count: string }>({
    text: DROP_TOMBSTONES.replace(
      "%s",
      `SELECT id FROM calendar_objects
        WHERE deleted_at IS NOT NULL AND deleted_at < $1
        ORDER BY deleted_at LIMIT $2`,
    ),
    values: [before, batch],
  })
  return Number(row?.count ?? 0)
}

// objects

/** What Postgres and the driver both hold: years 1 through 9999. */
const EARLIEST = -62_135_596_800_000
const LATEST = 253_402_300_799_000

/** A stored object without its text, for listings that never look inside one. */
export type ObjectHead = Omit<CalendarObject, "ical">

const HEAD_COLUMNS = allColumns(calendarObjects)
  .filter((c) => c !== "ical")
  .join(", ")

export const objectHeads = (calendarId: string): Promise<ObjectHead[]> =>
  db().all<ObjectHead>({
    text: `SELECT ${HEAD_COLUMNS} FROM calendar_objects
            WHERE calendar_id = $1 AND deleted_at IS NULL ORDER BY href`,
    values: [calendarId],
  })

export const objectByHref = (calendarId: string, href: string): Promise<CalendarObject | null> =>
  db().one<CalendarObject>({
    text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
            WHERE calendar_id = $1 AND href = $2 AND deleted_at IS NULL`,
    values: [calendarId, href],
  })

/** Several objects at once, text included. The caller keeps the list short. */
export const objectsById = (ids: string[]): Promise<CalendarObject[]> =>
  ids.length
    ? db().all<CalendarObject>({
        text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
                WHERE id = ANY(SELECT jsonb_array_elements_text($1::jsonb)::uuid)
                  AND deleted_at IS NULL`,
        values: [ids],
      })
    : Promise.resolve([])

/** Everything that changed after `since`, tombstones included. */
export const changesSince = (calendarId: string, since: number): Promise<ObjectHead[]> =>
  db().all<ObjectHead>({
    text: `SELECT ${HEAD_COLUMNS} FROM calendar_objects
            WHERE calendar_id = $1 AND modseq > $2 ORDER BY modseq`,
    values: [calendarId, since],
  })

/** Several objects by resource name, text included: what a multiget asks for. */
export const objectsByHref = (calendarId: string, hrefs: string[]): Promise<CalendarObject[]> =>
  hrefs.length
    ? db().all<CalendarObject>({
        text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
                WHERE calendar_id = $1 AND deleted_at IS NULL
                  AND href = ANY(SELECT jsonb_array_elements_text($2::jsonb))`,
        values: [calendarId, hrefs],
      })
    : Promise.resolve([])

/**
 * One end of a window as a timestamp, or null for "no bound". A range left
 * open is asked for as the largest number a date can hold, and widening that
 * is not a date any more; nor is anything outside the years a row can store.
 */
const bound = (ms: number | null, slack: number): Date | null => {
  if (ms === null) return null
  const at = ms + slack
  return at > EARLIEST && at < LATEST ? new Date(at) : null
}

/**
 * Objects that may have something in [from, to), without their text.
 *
 * A superset: the bounds are the whole series' span and a floating time is read
 * as UTC, so the window is widened and the caller expands what comes back to
 * find the occurrences that are really in it. Anything that is not an event has
 * no bounds and always matches.
 *
 * `limit` is one calendar's worth by default, which is all of one calendar. A
 * caller reading across a mailbox's fifty asks for one more than it will use,
 * so it can tell "that is everything" from "there was more".
 */
export const headsBetween = (
  calendarIds: string[],
  from: number | null,
  to: number | null,
  kinds: readonly string[] = KINDS,
  limit: number = MAX_OBJECTS,
): Promise<ObjectHead[]> =>
  calendarIds.length
    ? db().all<ObjectHead>({
        text: `SELECT ${HEAD_COLUMNS} FROM calendar_objects
                WHERE calendar_id = ANY(SELECT jsonb_array_elements_text($1::jsonb)::uuid)
                  AND deleted_at IS NULL
                  AND component = ANY(SELECT jsonb_array_elements_text($2::jsonb))
                  AND (first_start IS NULL OR $3::timestamptz IS NULL OR first_start < $3)
                  AND (last_end IS NULL OR $4::timestamptz IS NULL OR last_end > $4)
                ORDER BY first_start NULLS FIRST, id
                LIMIT $5`,
        values: [
          calendarIds,
          [...kinds],
          bound(to, FLOATING_SLACK),
          bound(from, -FLOATING_SLACK),
          limit,
        ],
      })
    : Promise.resolve([])

/** What one read of object text may bring into memory at once. */
const CHUNK_BYTES = 4 * 1024 * 1024

/**
 * The text of a list of objects, in the list's order, a batch at a time. A
 * batch is at most `chunk` objects and about four megabytes of text, whichever
 * comes first: a calendar can hold twenty thousand objects of up to a megabyte
 * each, and two hundred of those in one query was two hundred megabytes for one
 * request to hold.
 */
export async function* withText(heads: ObjectHead[], chunk = 200): AsyncGenerator<CalendarObject> {
  let i = 0
  while (i < heads.length) {
    const slice: ObjectHead[] = []
    let bytes = 0
    while (i < heads.length && slice.length < chunk) {
      const head = heads[i] as ObjectHead
      if (slice.length && bytes + head.size > CHUNK_BYTES) break
      slice.push(head)
      bytes += head.size
      i++
    }
    const loaded = new Map((await objectsById(slice.map((h) => h.id))).map((o) => [o.id, o]))
    for (const head of slice) {
      const object = loaded.get(head.id)
      // gone between the two reads: deleted meanwhile, which the next sync reports
      if (object) yield object
    }
  }
}

export const ownedObject = (addressId: string, id: string): Promise<CalendarObject | null> =>
  db().one<CalendarObject>({
    text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
            WHERE id = $1 AND address_id = $2 AND deleted_at IS NULL`,
    values: [id, addressId],
  })

/**
 * The mailbox's own copies of an event, by UID. Subscribed calendars are left
 * out: they are somebody else's record, and nothing that arrives in the mail
 * may rewrite one.
 */
export const objectsByUid = (addressId: string, uid: string): Promise<CalendarObject[]> =>
  db().all<CalendarObject>({
    text: `SELECT ${allColumns(calendarObjects)
      .map((c) => `o.${c}`)
      .join(", ")}
             FROM calendar_objects o JOIN calendars c ON c.id = o.calendar_id
            WHERE o.address_id = $1 AND o.uid = $2 AND o.deleted_at IS NULL
              AND c.feed_url_enc IS NULL
            ORDER BY o.created_at`,
    values: [addressId, uid],
  })

export const calendarOf = (object: Pick<CalendarObject, "calendar_id">): Promise<Calendar | null> =>
  db().one<Calendar>({
    text: `SELECT ${COLUMNS} FROM calendars WHERE id = $1`,
    values: [object.calendar_id],
  })

/**
 * A resource name a client may choose. Clients pick their own (a UUID plus
 * `.ics` from most), and it is echoed back in every listing, so anything
 * printable is accepted except what would change the path's meaning.
 */
export const validHref = (href: string): boolean =>
  href.length > 0 &&
  href.length <= 255 &&
  !href.startsWith(".") &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  !/[\u0000-\u001f\u007f/\\?#%]/.test(href)

/**
 * A resource name for an object this server files itself, from its UID where
 * that is usable.
 *
 * Two UIDs never share a name. One that had to be altered to make a name, or
 * cut short, carries a digest of the whole of it: otherwise `a/b` and `a-b`
 * are one resource, and two events of a feed overwrite each other on every
 * refresh, each time as a change every client is told about.
 */
export const hrefFor = (uid: string): string => {
  const safe = uid.replace(/[^A-Za-z0-9._@-]/g, "-").slice(0, 150)
  if (!/^[A-Za-z0-9]/.test(safe)) return `${etagOf(uid)}.ics`
  const base = safe === uid ? `${safe}.ics` : `${safe.slice(0, 110)}-${etagOf(uid)}.ics`
  return validHref(base) ? base : `${etagOf(uid)}.ics`
}

export type Precondition = {
  /** `*` means "must exist"; a value means "must currently have this etag". */
  ifMatch?: string | null
  /** `*` means "must not exist". */
  ifNoneMatch?: string | null
}

export type WriteResult =
  | { ok: true; object: CalendarObject; created: boolean }
  | {
      ok: false
      reason: "precondition" | "uid_conflict" | "not_found" | "component" | "full"
      href?: string
    }

const matches = (header: string, etag: string): boolean =>
  header
    .split(",")
    .map((v) => v.trim().replace(/^W\//, ""))
    .some((v) => v === "*" || v === `"${etag}"`)

const checkPrecondition = (existing: CalendarObject | null, pre: Precondition): boolean => {
  if (pre.ifNoneMatch) {
    if (existing && (pre.ifNoneMatch.trim() === "*" || matches(pre.ifNoneMatch, existing.etag)))
      return false
  }
  if (pre.ifMatch) {
    if (!existing || !matches(pre.ifMatch, existing.etag)) return false
  }
  return true
}

/** Advances the calendar's token and takes its row lock for the rest of the transaction. */
const nextToken = async (conn: Connection, calendarId: string): Promise<bigint> => {
  const row = await conn.one<{ sync_token: string }>({
    text: `UPDATE calendars SET sync_token = sync_token + 1 WHERE id = $1
        RETURNING sync_token::text AS sync_token`,
    values: [calendarId],
  })
  if (!row) throw new Error(`calendar ${calendarId} does not exist`)
  return BigInt(row.sync_token)
}

const refuse = (reason: Exclude<WriteResult, { ok: true }>["reason"], href?: string): never => {
  throw Object.assign(new Error(reason), { write: { ok: false, reason, href } })
}

/**
 * Creates or replaces one object. Throws an iCalendar error if the text is not
 * one calendar object; everything else that can refuse is a `WriteResult`.
 *
 * The precondition is evaluated under the calendar's row lock, so two clients
 * both holding the same etag cannot both win.
 */
export const putObject = async (input: {
  calendar: Calendar
  href: string
  ical: string
  precondition?: Precondition
}): Promise<WriteResult> => {
  const object = readObject(input.ical)
  if (!(input.calendar.components ?? []).includes(object.kind)) {
    return { ok: false, reason: "component" }
  }
  const bounds = boundsOf(object)
  const first = bounds.first === null ? null : Math.max(bounds.first, EARLIEST)
  const last = bounds.last === null || bounds.last > LATEST ? null : Math.max(bounds.last, EARLIEST)
  const etag = etagOf(input.ical)
  const size = Buffer.byteLength(input.ical, "utf8")

  return db()
    .transaction(async (conn) => {
      const modseq = await nextToken(conn, input.calendar.id)
      const existing = await conn.one<CalendarObject>({
        text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
                WHERE calendar_id = $1 AND href = $2 AND deleted_at IS NULL`,
        values: [input.calendar.id, input.href],
      })
      if (!checkPrecondition(existing, input.precondition ?? {})) refuse("precondition")

      const clash = await conn.one<{ href: string }>({
        text: `SELECT href FROM calendar_objects
                WHERE calendar_id = $1 AND uid = $2 AND href <> $3 AND deleted_at IS NULL`,
        values: [input.calendar.id, object.uid, input.href],
      })
      if (clash) refuse("uid_conflict", clash.href)

      if (!existing) {
        const count = await conn.one<{ count: string }>({
          text: `SELECT count(*)::text AS count FROM calendar_objects
                  WHERE calendar_id = $1 AND deleted_at IS NULL`,
          values: [input.calendar.id],
        })
        if (Number(count?.count ?? 0) >= MAX_OBJECTS) refuse("full")
      }

      // Only a write that makes the mailbox bigger is weighed, so one that is
      // already over (a limit lowered since) can still be trimmed and deleted.
      const grows = size - (existing?.size ?? 0)
      if (grows > 0) {
        const held = await conn.one<{ bytes: string }>({
          text: "SELECT coalesce(sum(bytes), 0)::text AS bytes FROM calendars WHERE address_id = $1",
          values: [input.calendar.address_id],
        })
        if (Number(held?.bytes ?? 0) + grows > MAX_MAILBOX_BYTES) refuse("full")
      }

      const row = await conn.one<CalendarObject>({
        text: `INSERT INTO calendar_objects
                 (calendar_id, address_id, href, uid, etag, ical, size, component, summary,
                  first_start, last_end, modseq)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               ON CONFLICT (calendar_id, href) DO UPDATE SET
                 uid = EXCLUDED.uid, etag = EXCLUDED.etag, ical = EXCLUDED.ical,
                 size = EXCLUDED.size, component = EXCLUDED.component,
                 summary = EXCLUDED.summary, first_start = EXCLUDED.first_start,
                 last_end = EXCLUDED.last_end, modseq = EXCLUDED.modseq,
                 updated_at = now(), deleted_at = NULL
               RETURNING ${OBJECT_COLUMNS}`,
        values: [
          input.calendar.id,
          input.calendar.address_id,
          input.href,
          object.uid,
          etag,
          input.ical,
          size,
          object.kind,
          object.summary || null,
          first === null ? null : new Date(first),
          last === null ? null : new Date(last),
          modseq,
        ],
      })
      if (grows !== 0) {
        await conn.execute({
          text: "UPDATE calendars SET bytes = GREATEST(bytes + $2, 0) WHERE id = $1",
          values: [input.calendar.id, grows],
        })
      }
      return { ok: true as const, object: row as CalendarObject, created: !existing }
    })
    .catch((error: { write?: WriteResult }) => {
      if (error?.write) return error.write
      throw error
    })
}

/** Leaves a tombstone so sync-collection can report the deletion. */
export const deleteObject = async (input: {
  calendar: Calendar
  href: string
  precondition?: Precondition
}): Promise<WriteResult> =>
  db()
    .transaction(async (conn) => {
      const modseq = await nextToken(conn, input.calendar.id)
      const existing = await conn.one<CalendarObject>({
        text: `SELECT ${OBJECT_COLUMNS} FROM calendar_objects
                WHERE calendar_id = $1 AND href = $2 AND deleted_at IS NULL`,
        values: [input.calendar.id, input.href],
      })
      if (!existing) return refuse("not_found")
      if (!checkPrecondition(existing, input.precondition ?? {})) refuse("precondition")

      const row = await conn.one<CalendarObject>({
        text: `UPDATE calendar_objects
                  SET ical = '', size = 0, summary = NULL, first_start = NULL, last_end = NULL,
                      modseq = $2, updated_at = now(), deleted_at = now()
                WHERE id = $1
            RETURNING ${OBJECT_COLUMNS}`,
        values: [existing.id, modseq],
      })
      await conn.execute({
        text: "UPDATE calendars SET bytes = GREATEST(bytes - $2, 0) WHERE id = $1",
        values: [input.calendar.id, existing.size],
      })

      // Still under the calendar's lock: when the tombstones have piled up, the
      // oldest fifth go and the floor rises past them.
      const dead = await conn.one<{ count: string }>({
        text: `SELECT count(*)::text AS count FROM calendar_objects
                WHERE calendar_id = $1 AND deleted_at IS NOT NULL`,
        values: [input.calendar.id],
      })
      if (Number(dead?.count ?? 0) > MAX_TOMBSTONES) {
        await conn.one({
          text: DROP_TOMBSTONES.replace(
            "%s",
            `SELECT id FROM calendar_objects
              WHERE calendar_id = $1 AND deleted_at IS NOT NULL
              ORDER BY modseq LIMIT $2`,
          ),
          values: [input.calendar.id, Math.ceil(MAX_TOMBSTONES / 5)],
        })
      }
      return { ok: true as const, object: row as CalendarObject, created: false }
    })
    .catch((error: { write?: WriteResult }) => {
      if (error?.write) return error.write
      throw error
    })
