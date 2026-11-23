import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import {
  feedUrl,
  mayFetchNow,
  refreshDueFeeds,
  refreshFeed,
  splitFeed,
  subscribe,
} from "../src/calendars/feed/index.ts"
import { calendarToken, hrefFor, objectHeads, ownedCalendar } from "../src/calendars/index.ts"
import { db } from "../src/db/index.ts"
import { readObject } from "../src/ical/event/index.ts"
import type { Calendar } from "../src/schema/index.ts"

/**
 * Subscribed calendars, against a feed served from this process.
 *
 * What is pinned: a refresh that changes nothing writes nothing (a publisher
 * that restamps every export must not make every phone re-download the
 * calendar hourly), the copy cannot be written to, and the feed's address — the
 * credential — never comes back out of the server.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `feed-${suffix}.invalid`
const password = "correct horse battery staple"
const app = buildFetch(null)
const me = `box@${zone}`
const secret = `secret-token-${suffix}`

let userId = ""
let addressId = ""
let feed = ""
let etag: string | null = null
let hits = 0
let server: ReturnType<typeof Bun.serve>

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`

const vevent = (uid: string, summary: string, start: string, stamp: string) => [
  "BEGIN:VEVENT",
  `UID:${uid}`,
  `DTSTAMP:${stamp}`,
  "LAST-MODIFIED:20261101T000000Z",
  `DTSTART;TZID=Europe/Paris:${start}`,
  `SUMMARY:${summary}`,
  "END:VEVENT",
]

const feedOf = (events: string[][]) =>
  ics(
    "BEGIN:VCALENDAR",
    "PRODID:-//Example Corp.//Hosted Calendar//EN",
    "VERSION:2.0",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Family",
    "BEGIN:VTIMEZONE",
    "TZID:Europe/Paris",
    "BEGIN:STANDARD",
    "DTSTART:19701025T030000",
    "TZOFFSETFROM:+0200",
    "TZOFFSETTO:+0100",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VTIMEZONE",
    "TZID:Asia/Tokyo",
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0900",
    "TZOFFSETTO:+0900",
    "END:STANDARD",
    "END:VTIMEZONE",
    ...events.flat(),
    "END:VCALENDAR",
  )

const basic = `Basic ${Buffer.from(`${me}:${password}`).toString("base64")}`
const dav = (method: string, path: string, body?: string) =>
  app(
    new Request(`http://corsair.test${path}`, {
      method,
      body,
      headers: { authorization: basic, ...(body ? { "content-type": "text/calendar" } : {}) },
    }),
  )

const subscribed = async (path: string, name = "Calendar"): Promise<Calendar> => {
  const result = await subscribe(addressId, {
    name,
    url: feedUrl(`http://127.0.0.1:${server.port}${path}`)!,
  })
  if (!result.ok) throw new Error(result.reason)
  return result.calendar
}

const reload = async (calendar: Calendar) => (await ownedCalendar(addressId, calendar.id))!

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url)
      hits++
      if (url.pathname === "/moved") {
        return new Response(null, { status: 302, headers: { location: `/${secret}/basic.ics` } })
      }
      if (url.pathname === "/away") {
        return new Response(null, {
          status: 302,
          headers: { location: "ftp://elsewhere.example/x" },
        })
      }
      if (url.pathname === "/huge.ics")
        return new Response("BEGIN:VCALENDAR\r\n".padEnd(6 * 1024 * 1024, "x"))
      if (url.pathname === "/page.html") return new Response("<html>Sign in</html>")
      if (url.pathname === "/gone.ics") return new Response("nope", { status: 404 })
      if (url.pathname !== `/${secret}/basic.ics`) return new Response("not found", { status: 404 })
      if (etag && req.headers.get("if-none-match") === etag)
        return new Response(null, { status: 304 })
      return new Response(feed, {
        headers: { "content-type": "text/calendar; charset=utf-8", ...(etag ? { etag } : {}) },
      })
    },
  })

  userId = (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Feed', $2) RETURNING id`,
    values: [`feed-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id
  const domain = (await db().one<{ id: string }>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=feed', 'active') RETURNING id`,
    values: [userId, zone],
  }))!
  addressId = (
    await createAddress({ domainId: domain.id, localPart: "box", type: "standard", password })
  ).address.id
})

afterAll(async () => {
  server.stop(true)
  await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [userId] })
})

describe("reading a feed", () => {
  test("one object per UID, with only the zones it uses and a pinned stamp", () => {
    const text = feedOf([
      vevent("a@feed", "Dinner", "20261124T190000", "20261123T101500Z"),
      vevent("b@feed", "School play", "20261126T180000", "20261123T101500Z"),
      [
        ...vevent("a@feed", "Dinner (moved)", "20261125T190000", "20261123T101500Z").slice(0, 2),
        "RECURRENCE-ID;TZID=Europe/Paris:20261124T190000",
        ...vevent("a@feed", "Dinner (moved)", "20261125T190000", "20261123T101500Z").slice(2),
      ],
    ])
    const { objects, name, skipped } = splitFeed(text)
    expect(name).toBe("Family")
    expect(skipped).toBe(0)
    expect(objects.map((o) => o.uid)).toEqual(["a@feed", "b@feed"])

    const first = objects[0]!.ical
    expect(first).toContain("TZID:Europe/Paris")
    expect(first).not.toContain("Asia/Tokyo")
    expect(first).not.toContain("METHOD")
    expect(first).not.toContain("20261123T101500Z")
    expect(first).toContain("DTSTAMP:20261101T000000Z")
    const object = readObject(first)
    expect(object.master?.summary).toBe("Dinner")
    expect(object.overrides.length).toBe(1)

    // the same feed exported a minute later is the same objects, byte for byte
    const later = splitFeed(text.replaceAll("20261123T101500Z", "20261123T101600Z"))
    expect(later.objects.map((o) => o.ical)).toEqual(objects.map((o) => o.ical))
  })

  test("an address is http(s) or webcal, and carries no credentials", () => {
    expect(feedUrl("webcal://cal.example.com/a/basic.ics")?.href).toBe(
      "https://cal.example.com/a/basic.ics",
    )
    expect(feedUrl(" https://cal.example.com/a.ics#frag ")?.href).toBe(
      "https://cal.example.com/a.ics",
    )
    for (const bad of [
      "ftp://x/y.ics",
      "https://user:pw@cal.example.com/a.ics",
      "javascript:alert(1)",
      "not a url",
      "",
    ]) {
      expect(feedUrl(bad)).toBeNull()
    }
  })
})

describe("a feed written to be expensive", () => {
  const event = (uid: string, tzid: string) => [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261101T000000Z",
    `DTSTART;TZID=${tzid}:20261124T190000`,
    "SUMMARY:x",
    "END:VEVENT",
  ]
  const zone = (tzid: string, padding: number) => [
    "BEGIN:VTIMEZONE",
    `TZID:${tzid}`,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0000",
    "TZOFFSETTO:+0100",
    ...Array.from({ length: padding }, (_, i) => `X-PAD-${i}:${"p".repeat(60)}`),
    "END:STANDARD",
    "END:VTIMEZONE",
  ]
  const feed = (...blocks: string[][]) =>
    ["BEGIN:VCALENDAR", "VERSION:2.0", ...blocks.flat(), "END:VCALENDAR", ""].join("\r\n")

  test("a time zone definition copied into every entry does not multiply the feed", () => {
    // about 50 KB of zone, used by 2,000 events: 100 MB if each got its own copy
    const text = feed(
      zone("Big/Zone", 700),
      ...Array.from({ length: 2_000 }, (_, i) => event(`e${i}@feed`, "Big/Zone")),
    )
    expect(text.length).toBeLessThan(400_000)
    const started = performance.now()
    const split = splitFeed(text)
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(split.tooLarge).toBe(true)
    expect(split.objects).toEqual([])
  })

  test("a definition too large to be one is left out, and the events are kept", () => {
    const text = feed(zone("Huge/Zone", 1_200), event("a@feed", "Huge/Zone"))
    const split = splitFeed(text)
    expect(split.tooLarge).toBe(false)
    expect(split.objects).toHaveLength(1)
    expect(split.objects[0]!.ical).not.toContain("BEGIN:VTIMEZONE")
    expect(readObject(split.objects[0]!.ical).master?.summary).toBe("x")
  })

  test("more entries than a calendar holds is known without building them all", () => {
    const text = feed(...Array.from({ length: 20_050 }, (_, i) => event(`n${i}@feed`, "UTC")))
    const split = splitFeed(text)
    expect(split.tooLarge).toBe(true)
    expect(split.objects).toEqual([])
  })

  test("two entries never share a resource name", () => {
    const long = "u".repeat(200)
    const names = [
      "a/b@feed",
      "a-b@feed",
      "a b@feed",
      `${long}1`,
      `${long}2`,
      "plain@feed",
      "/leading",
      "-leading",
    ].map(hrefFor)
    expect(new Set(names).size).toBe(names.length)
    // one that needs no changing is still just its UID
    expect(hrefFor("plain@feed")).toBe("plain@feed.ics")
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(255)
      expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._@-]*\.ics$/)
    }
  })
})

describe("a subscription", () => {
  let calendar: Calendar

  test("is imported, named after the feed, and readable over CalDAV", async () => {
    feed = feedOf([
      vevent("a@feed", "Dinner", "20261124T190000", "20261123T101500Z"),
      vevent("b@feed", "School play", "20261126T180000", "20261123T101500Z"),
    ])
    calendar = await subscribed(`/${secret}/basic.ics`)
    const result = await refreshFeed(calendar, true)
    expect(result).toEqual({ changed: 2, removed: 0, skipped: 0, error: null })

    calendar = await reload(calendar)
    expect(calendar.name).toBe("Family")
    expect(calendar.feed_host).toBe("127.0.0.1")
    expect(calendar.feed_error).toBeNull()

    const path = `/dav/calendars/${addressId}/${calendar.slug}/`
    const listing = await dav("PROPFIND", path)
    const text = await listing.text()
    expect(listing.status).toBe(207)
    expect(text).toContain("a@feed.ics")
    expect(text).toContain("b@feed.ics")
  })

  test("cannot be written to, by CalDAV or by the webmail", async () => {
    const path = `/dav/calendars/${addressId}/${calendar.slug}/`
    const body = ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:mine",
      "DTSTART:20261123T090000Z",
      "END:VEVENT",
      "END:VCALENDAR",
    )
    expect((await dav("PUT", `${path}mine.ics`, body)).status).toBe(403)
    expect((await dav("DELETE", `${path}a%40feed.ics`)).status).toBe(403)
    expect((await objectHeads(calendar.id)).length).toBe(2)
  })

  test("the feed's address never comes back out", async () => {
    const stored = await db().one<{ feed_url_enc: string }>({
      text: "SELECT feed_url_enc FROM calendars WHERE id = $1",
      values: [calendar.id],
    })
    expect(stored!.feed_url_enc).not.toContain(secret)

    const login = await app(
      new Request("http://corsair.test/api/mail/login", {
        method: "POST",
        body: JSON.stringify({ email: me, password }),
        headers: { "content-type": "application/json" },
      }),
    )
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!
    const listed = await app(
      new Request("http://corsair.test/api/mail/calendars", { headers: { cookie } }),
    )
    const text = await listed.text()
    expect(text).toContain('"host":"127.0.0.1"')
    expect(text).not.toContain(secret)
    expect(text).not.toContain("feed_url")

    const props = await dav("PROPFIND", `/dav/calendars/${addressId}/${calendar.slug}/`)
    expect(await props.text()).not.toContain(secret)
  })

  test("a refresh that changes nothing writes nothing, however the feed is stamped", async () => {
    const before = await calendarToken(calendar.id)
    feed = feed.replaceAll("20261123T101500Z", "20261123T111500Z")
    expect(await refreshFeed(await reload(calendar), true)).toEqual({
      changed: 0,
      removed: 0,
      skipped: 0,
      error: null,
    })
    expect(await calendarToken(calendar.id)).toBe(before)
  })

  test("what changed is rewritten and what left is removed", async () => {
    const before = await calendarToken(calendar.id)
    feed = feedOf([
      vevent("a@feed", "Dinner at eight", "20261124T200000", "20261123T121500Z"),
      vevent("c@feed", "Dentist", "20261127T090000", "20261123T121500Z"),
    ])
    expect(await refreshFeed(await reload(calendar), true)).toEqual({
      changed: 2,
      removed: 1,
      skipped: 0,
      error: null,
    })
    expect(await calendarToken(calendar.id)).toBeGreaterThan(before)
    expect((await objectHeads(calendar.id)).map((o) => o.summary).sort()).toEqual([
      "Dentist",
      "Dinner at eight",
    ])
  })

  test("a conditional request that says 'unchanged' is not a download", async () => {
    etag = '"v1"'
    await refreshFeed(await reload(calendar), true)
    const token = await calendarToken(calendar.id)
    const seen = hits
    expect(await refreshFeed(await reload(calendar), true)).toEqual({
      changed: 0,
      removed: 0,
      skipped: 0,
      error: null,
    })
    expect(hits).toBe(seen + 1)
    expect(await calendarToken(calendar.id)).toBe(token)
    etag = null
  })

  test("a feed that breaks keeps the last good copy and says why, without the address", async () => {
    const good = feed
    feed = "<html>Sign in to continue</html>"
    const result = await refreshFeed(await reload(calendar), true)
    expect(result.error).toBe("That address is not a calendar.")
    expect((await objectHeads(calendar.id)).length).toBe(2)
    expect((await reload(calendar)).feed_error).toBe("That address is not a calendar.")
    feed = good
    expect((await refreshFeed(await reload(calendar), true)).error).toBeNull()
    expect((await reload(calendar)).feed_error).toBeNull()
  })
})

describe("addresses that are refused", () => {
  const failure = async (path: string, allowPrivate = true) => {
    const calendar = await subscribed(path, `Bad ${path}`)
    const result = await refreshFeed(calendar, allowPrivate)
    expect((await objectHeads(calendar.id)).length).toBe(0)
    return result.error ?? ""
  }

  test("a private address, unless the operator allowed them", async () => {
    const error = await failure(`/${secret}/basic.ics`, false)
    expect(error).toContain("could not be fetched")
    expect(error).not.toContain(secret)
  })

  test("a redirect is followed when its target is acceptable, and not otherwise", async () => {
    const calendar = await subscribed("/moved", "Moved")
    expect((await refreshFeed(calendar, true)).error).toBeNull()
    expect((await objectHeads(calendar.id)).length).toBe(2)
    expect(await failure("/away")).toContain("redirects")
  })

  test("something that is not a calendar, is missing, or is too large", async () => {
    expect(await failure("/page.html")).toBe("That address is not a calendar.")
    expect(await failure("/gone.ics")).toBe("The feed's server answered 404.")
    expect(await failure("/huge.ics")).toBe("The feed is larger than 5 MB.")
  })
})

describe("fetching on a timer and on demand", () => {
  test("the sweep takes each due feed once, with the operator's setting and not a test's", async () => {
    const calendar = await subscribed(`/${secret}/basic.ics`, "Sweep")
    const seen = hits
    expect(await refreshDueFeeds(50)).toBe(1)
    // loopback is refused by default, so nothing was fetched and the calendar says why
    const after = await reload(calendar)
    expect(hits).toBe(seen)
    expect(after.feed_checked_at).not.toBeNull()
    expect(after.feed_error).toContain("could not be fetched")
    // claimed a moment ago: not due again for an hour
    expect(await refreshDueFeeds(50)).toBe(0)
  })

  test("one mailbox cannot make the server fetch in a tight loop", () => {
    const now = Date.now()
    expect(mayFetchNow("mailbox-a", now)).toBe(true)
    expect(mayFetchNow("mailbox-a", now + 1_000)).toBe(false)
    expect(mayFetchNow("mailbox-b", now + 1_000)).toBe(true)
    expect(mayFetchNow("mailbox-a", now + 6_000)).toBe(true)
  })
})
