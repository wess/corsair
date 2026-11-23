import { randomUUID } from "node:crypto"
import { config } from "../../config/index.ts"
import { allColumns, db } from "../../db/index.ts"
import { isIcalError, MAX_ICAL_BYTES } from "../../ical/index.ts"
import { safeFetch } from "../../safefetch/index.ts"
import { type Calendar, calendars } from "../../schema/index.ts"
import { decryptSecret, encryptSecret } from "../../secrets/index.ts"
import {
  type CalendarResult,
  createCalendar,
  deleteObject,
  etagOf,
  hrefFor,
  MAX_OBJECTS,
  objectHeads,
  putObject,
  validColor,
} from "../index.ts"

/**
 * Subscribed calendars: a read-only copy of a feed published somewhere else.
 *
 * This is how a calendar kept at another provider shows up beside the ones
 * hosted here. Every one of them will publish a calendar as an iCalendar file
 * at a secret address, and reading that needs no account with them, no OAuth
 * client for the operator to register, and no credential that can change
 * anything. The copy is served over CalDAV like any calendar, so a subscription
 * added once in the webmail reaches every device the mailbox syncs.
 *
 * Three things about it are deliberate:
 *
 * **The address is a credential and is treated as one.** Whoever has it can
 * read the calendar. It is encrypted under its own key, decrypted only here,
 * never returned by any API — only its host is kept in the clear, so a person
 * can tell their subscriptions apart — and erased with the calendar.
 *
 * **The fetch goes through `safeFetch`, every hop of it.** A mailbox user types
 * the address and this server requests it on a timer, which is a request
 * forgery primitive with a schedule. Redirects are followed by hand so each
 * target is judged like the first.
 *
 * **A refresh that changes nothing writes nothing.** Some publishers stamp
 * every export with the time it was made. Stored as written, each refresh would
 * rewrite every event and every phone would download the whole calendar hourly,
 * so the stamp is pinned before comparing; see `steady`.
 */

/** A decade of a busy calendar is one to three megabytes. */
export const MAX_FEED_BYTES = 5 * 1024 * 1024

/** How often a feed is asked again. Publishers regenerate theirs no faster. */
export const FEED_INTERVAL_MS = 60 * 60 * 1000

/** For the whole of one feed, redirects and body included. */
const FETCH_TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 3

/**
 * What a feed may come to once it is split into one object per event. Each
 * object carries the time zone definitions it uses, so a feed with one large
 * definition and many small events grows by the product of the two: a quarter
 * of a megabyte was measured at a hundred and seventy once split.
 */
const MAX_SPLIT_BYTES = 6 * MAX_FEED_BYTES

/** A definition larger than this is not a time zone, whatever it is called. */
const MAX_ZONE_BYTES = 64 * 1024

/** Feeds refreshed side by side, so one that is slow holds up three others at most. */
const FEED_CONCURRENCY = 4

/**
 * How often one mailbox may make this server fetch on demand. Subscribing, or
 * pressing refresh, turns a small request into a download of up to five
 * megabytes from an address the caller chose; the ordinary API rate limit is
 * far too generous for that trade.
 */
export const FETCH_COOLDOWN_MS = 5_000
const lastFetch = new Map<string, number>()

/** Claims the mailbox's turn to fetch, or says it has not come round yet. */
export const mayFetchNow = (addressId: string, now: number = Date.now()): boolean => {
  if (now - (lastFetch.get(addressId) ?? 0) < FETCH_COOLDOWN_MS) return false
  if (lastFetch.size > 10_000) lastFetch.clear()
  lastFetch.set(addressId, now)
  return true
}

const COLUMNS = allColumns(calendars).join(", ")

/**
 * The address to fetch, or null when it is not one. `webcal:` is how these
 * links are handed out; it means "this, over HTTPS".
 */
export const feedUrl = (input: string): URL | null => {
  const text = input.trim().replace(/^webcals?:\/\//i, "https://")
  if (text.length > 2000) return null
  try {
    const url = new URL(text)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    if (url.username || url.password) return null
    url.hash = ""
    return url
  } catch {
    return null
  }
}

export const subscribe = async (
  addressId: string,
  input: { name: string; color?: string | null; url: URL },
): Promise<CalendarResult> =>
  createCalendar(addressId, {
    slug: randomUUID(),
    name: input.name,
    color: input.color && validColor(input.color) ? input.color : null,
    // a feed is whatever its publisher put in it
    components: ["VEVENT", "VTODO", "VJOURNAL"],
    feed: { urlEnc: encryptSecret(input.url.href, "feed"), host: input.url.hostname },
  })

// fetching

type Fetched =
  | { kind: "unchanged" }
  | { kind: "body"; text: string; etag: string | null }
  | { kind: "error"; message: string }

const readBody = async (res: Response): Promise<string | null> => {
  if (!res.body) return ""
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_FEED_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks))
}

const fetchFeed = async (
  start: URL,
  etag: string | null,
  allowPrivate: boolean,
): Promise<Fetched> => {
  let url = start
  // One clock for the whole feed. A fresh allowance per hop let a server that
  // answers slowly and redirects three times hold a worker for four of them.
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await safeFetch(
      url.href,
      {
        headers: {
          accept: "text/calendar, text/plain;q=0.5, */*;q=0.1",
          // as it is stored: the size limit is then a limit on what is sent
          "accept-encoding": "identity",
          "user-agent": "Corsair calendar subscription",
          ...(etag && hop === 0 ? { "if-none-match": etag } : {}),
        },
        signal,
      },
      allowPrivate,
    )
    if (res.status === 304) return { kind: "unchanged" }
    if (res.status >= 300 && res.status < 400) {
      const next = feedUrl(new URL(res.headers.get("location") ?? "", url).href)
      await res.body?.cancel().catch(() => {})
      // never from HTTPS down to cleartext: the address is the credential
      if (!next || (url.protocol === "https:" && next.protocol !== "https:")) {
        return { kind: "error", message: "The feed redirects somewhere that cannot be followed." }
      }
      url = next
      continue
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      return { kind: "error", message: `The feed's server answered ${res.status}.` }
    }
    const text = await readBody(res)
    if (text === null) return { kind: "error", message: "The feed is larger than 5 MB." }
    return { kind: "body", text, etag: res.headers.get("etag") }
  }
  return { kind: "error", message: "The feed redirects too many times." }
}

// reading

type FeedObject = { uid: string; ical: string }

/**
 * Pins DTSTAMP. In a published calendar it means "when this copy was made",
 * and a publisher that regenerates its feed on request sets it to now every
 * time. LAST-MODIFIED says when the event itself changed, so that is used where
 * there is one, and a constant where there is not.
 */
const steady = (block: string): string => {
  const modified = block.match(/^LAST-MODIFIED[^:\r\n]*:([0-9TZ]+)/im)?.[1]
  return block.replace(/^DTSTAMP[^\r\n]*/gim, `DTSTAMP:${modified ?? "19700101T000000Z"}`)
}

const KINDS = new Set(["VEVENT", "VTODO", "VJOURNAL"])

/**
 * Splits a feed into one calendar object per UID, working on its lines rather
 * than a parsed tree: a five-megabyte feed is a few hundred thousand properties,
 * and each object is parsed properly, one at a time, when it is stored.
 */
export const splitFeed = (
  text: string,
): { objects: FeedObject[]; name: string | null; skipped: number; tooLarge: boolean } => {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/)
  const zones = new Map<string, string>()
  const groups = new Map<string, string[]>()
  let prodid: string | null = null
  let name: string | null = null
  let depth = 0
  let block: string[] = []
  let blockName = ""
  let skipped = 0
  let tooLarge = false

  const unfold = (value: string) => value.replace(/\r\n[ \t]/g, "")

  const finish = () => {
    const raw = block.join("\r\n")
    if (blockName === "VTIMEZONE") {
      const tzid = unfold(raw)
        .match(/^TZID[^:\r\n]*:([^\r\n]+)/im)?.[1]
        ?.trim()
      if (tzid && zones.size < 500 && raw.length <= MAX_ZONE_BYTES) zones.set(tzid, raw)
      return
    }
    if (!KINDS.has(blockName)) return
    const uid = unfold(raw)
      .match(/^UID[^:\r\n]*:([^\r\n]+)/im)?.[1]
      ?.trim()
    if (!uid) {
      skipped++
      return
    }
    const group = groups.get(uid)
    if (group) group.push(steady(raw))
    // one past the limit is enough to know the feed is over it
    else if (groups.size <= MAX_OBJECTS) groups.set(uid, [steady(raw)])
    else tooLarge = true
  }

  for (const line of lines) {
    const upper = line.length < 40 ? line.toUpperCase() : ""
    if (upper.startsWith("BEGIN:")) {
      depth++
      if (depth === 2) {
        blockName = upper.slice(6).trim()
        block = [line]
      } else if (depth > 2) block.push(line)
      continue
    }
    if (upper.startsWith("END:")) {
      if (depth >= 2) block.push(line)
      if (depth === 2) finish()
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth >= 2) block.push(line)
    else if (depth === 1) {
      if (!prodid && /^PRODID[:;]/i.test(line)) prodid = line
      if (!name) {
        const title = line.match(/^X-WR-CALNAME[^:]*:(.+)$/i)?.[1]
        if (title)
          name =
            title
              .replace(/\\([\\;,])/g, "$1")
              .trim()
              .slice(0, 200) || null
      }
    }
  }

  const objects: FeedObject[] = []
  let total = 0
  for (const [uid, blocks] of groups) {
    if (tooLarge) break
    const body = blocks.join("\r\n")
    const used = new Set(
      [...unfold(body).matchAll(/;TZID=("?)([^":;\r\n]+)\1/gi)].map((m) => m[2] as string),
    )
    const ical = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      prodid ?? "PRODID:-//Corsair//Calendar//EN",
      ...[...used].map((tzid) => zones.get(tzid)).filter((z): z is string => Boolean(z)),
      body,
      "END:VCALENDAR",
      "",
    ].join("\r\n")
    const size = Buffer.byteLength(ical, "utf8")
    if (size > MAX_ICAL_BYTES) {
      skipped++
      continue
    }
    total += size
    if (total > MAX_SPLIT_BYTES) tooLarge = true
    else objects.push({ uid, ical })
  }
  return { objects: tooLarge ? [] : objects, name, skipped, tooLarge }
}

// refreshing

export type Refresh = { changed: number; removed: number; skipped: number; error: string | null }

const mark = async (
  calendar: Calendar,
  fields: { etag?: string | null; error: string | null; name?: string | null },
): Promise<void> => {
  await db().execute({
    text: `UPDATE calendars
              SET feed_checked_at = now(), feed_error = $2,
                  feed_etag = CASE WHEN $3 THEN $4 ELSE feed_etag END,
                  name = coalesce($5, name)
            WHERE id = $1`,
    values: [
      calendar.id,
      fields.error?.slice(0, 500) ?? null,
      fields.etag !== undefined,
      fields.etag ?? null,
      fields.name ?? null,
    ],
  })
}

/**
 * Brings a subscribed calendar in step with its feed: what is new or changed is
 * written, what the feed no longer has is removed, and what is the same is left
 * alone — so the sync token moves only when something did.
 *
 * Does not throw. A feed that cannot be read leaves the last good copy in place
 * and its reason on the calendar, where the webmail shows it.
 *
 * `allowPrivate` is the operator's setting everywhere but the tests, which
 * serve a feed from loopback and say so.
 */
export const refreshFeed = async (
  calendar: Calendar,
  allowPrivate: boolean = config.calendarFeedAllowPrivate,
): Promise<Refresh> => {
  const failed = async (message: string): Promise<Refresh> => {
    await mark(calendar, { error: message }).catch(() => {})
    return { changed: 0, removed: 0, skipped: 0, error: message }
  }
  if (!calendar.feed_url_enc) return { changed: 0, removed: 0, skipped: 0, error: null }

  let fetched: Fetched
  try {
    const url = feedUrl(decryptSecret(calendar.feed_url_enc, "feed"))
    if (!url) return failed("The feed's address can no longer be read.")
    fetched = await fetchFeed(url, calendar.feed_etag, allowPrivate)
  } catch (error) {
    const reason = (error as Error).name === "TimeoutError" ? "timed out" : (error as Error).message
    // the address itself must not end up in an error a client can read
    return failed(
      `The feed could not be fetched: ${reason.replace(/https?:\/\/\S+/g, "(address)")}`,
    )
  }
  if (fetched.kind === "error") return failed(fetched.message)
  if (fetched.kind === "unchanged") {
    await mark(calendar, { error: null })
    return { changed: 0, removed: 0, skipped: 0, error: null }
  }
  if (!fetched.text.includes("BEGIN:VCALENDAR")) return failed("That address is not a calendar.")

  const feed = splitFeed(fetched.text)
  if (feed.tooLarge || feed.objects.length > MAX_OBJECTS) {
    return failed(
      `The feed is too large: more than ${MAX_OBJECTS.toLocaleString("en-US")} entries, or more than this can hold once each is stored with its time zones.`,
    )
  }

  try {
    const existing = new Map((await objectHeads(calendar.id)).map((o) => [o.uid, o]))
    let changed = 0
    let skipped = feed.skipped
    let full = false
    for (const { uid, ical } of feed.objects) {
      const current = existing.get(uid)
      existing.delete(uid)
      if (current?.etag === etagOf(ical)) continue
      try {
        const result = await putObject({ calendar, href: current?.href ?? hrefFor(uid), ical })
        if (result.ok) changed++
        else {
          skipped++
          // the mailbox's own limit: every later entry would be refused the same way
          if (result.reason === "full") {
            full = true
            break
          }
        }
      } catch (error) {
        // One entry nothing can store, whatever the reason, is one entry
        // skipped. The rest of the feed is still somebody's calendar.
        if (!isIcalError(error)) {
          console.error("[corsair] a feed entry could not be stored:", (error as Error).message)
        }
        skipped++
      }
    }
    let removed = 0
    // Not when the copy is incomplete: what was not reached is not "gone".
    if (!full) {
      for (const gone of existing.values()) {
        const result = await deleteObject({ calendar, href: gone.href })
        if (result.ok) removed++
      }
    }

    // Named after the feed only while it still has the placeholder it was created with.
    const rename = calendar.name === "Calendar" ? feed.name : null
    await mark(calendar, {
      // without the etag a partial copy is fetched again rather than taken as current
      etag: full ? null : fetched.etag,
      error: full ? "This mailbox's calendars are full; the feed is only partly copied." : null,
      name: rename,
    })
    return { changed, removed, skipped, error: null }
  } catch (error) {
    // The calendar deleted while it was being refreshed, or the database
    // unavailable. This does not throw: one feed must not end the batch it is in.
    console.error("[corsair] a feed could not be stored:", (error as Error).message)
    return failed("The feed could not be stored.")
  }
}

/**
 * Refreshes the subscriptions that are due, oldest first.
 *
 * The claim is the timestamp itself, taken with SKIP LOCKED, so two workers
 * never fetch the same feed and one that died mid-fetch simply leaves it to be
 * picked up an interval later.
 */
export const refreshDueFeeds = async (limit = 20): Promise<number> => {
  const due = await db().all<Calendar>({
    text: `UPDATE calendars SET feed_checked_at = now()
            WHERE id IN (
              SELECT id FROM calendars
               WHERE feed_url_enc IS NOT NULL
                 AND (feed_checked_at IS NULL OR feed_checked_at < $1)
               ORDER BY feed_checked_at NULLS FIRST
               LIMIT $2
               FOR UPDATE SKIP LOCKED
            )
        RETURNING ${COLUMNS}`,
    values: [new Date(Date.now() - FEED_INTERVAL_MS), limit],
  })
  // A few at a time. One after another, twenty servers that each take the
  // whole timeout are ten minutes in which no other job is polled for.
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < due.length) {
      const calendar = due[next++] as Calendar
      await refreshFeed(calendar).catch(() => {})
    }
  }
  await Promise.all(Array.from({ length: Math.min(FEED_CONCURRENCY, due.length) }, lane))
  return due.length
}
