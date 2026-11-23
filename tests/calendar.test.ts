import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { db } from "../src/db/index.ts"

/**
 * The webmail's calendar API, end to end through `buildFetch`, alongside CalDAV
 * on the same rows: an event made in one is read back through the other.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `calapi-${suffix}.invalid`
const password = "correct horse battery staple"
const otherPassword = "another horse battery staple"
const app = buildFetch(null)
const me = `box@${zone}`
const them = `other@${zone}`

let userId = ""
let addressId = ""
let cookie = ""
let otherCookie = ""

const login = async (email: string, pass: string): Promise<string> => {
  const res = await app(
    new Request("http://corsair.test/api/mail/login", {
      method: "POST",
      body: JSON.stringify({ email, password: pass }),
      headers: { "content-type": "application/json" },
    }),
  )
  expect(res.status).toBe(200)
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!
}

const call = async (
  path: string,
  init: { method?: string; body?: unknown; as?: string } = {},
): Promise<{ status: number; body: any }> => {
  const res = await app(
    new Request(`http://corsair.test${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json", cookie: init.as ?? cookie },
    }),
  )
  // The per-mailbox rate limit is real, and this file asks faster than a person does.
  if (res.status === 429) {
    await Bun.sleep(400)
    return call(path, init)
  }
  return { status: res.status, body: (await res.json()) as any }
}

const dav = (method: string, path: string, body?: string) =>
  app(
    new Request(`http://corsair.test${path}`, {
      method,
      body,
      headers: {
        authorization: `Basic ${Buffer.from(`${me}:${password}`).toString("base64")}`,
        ...(body ? { "content-type": "text/calendar; charset=utf-8" } : {}),
      },
    }),
  )

const form = (over: Record<string, unknown> = {}) => ({
  summary: "Design review",
  location: "",
  description: "",
  all_day: false,
  start: "2026-11-23T09:00",
  end: "2026-11-23T10:00",
  timezone: "America/Chicago",
  recurrence: null,
  attendees: [],
  alarm: null,
  ...over,
})

const between = async (start: string, end: string, as?: string) =>
  (await call(`/api/mail/calendar/events?start=${start}&end=${end}`, { as })).body.data as any[]

beforeAll(async () => {
  userId = (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'CalApi', $2) RETURNING id`,
    values: [`calapi-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id
  const domain = (await db().one<{ id: string }>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=calapi', 'active') RETURNING id`,
    values: [userId, zone],
  }))!
  addressId = (
    await createAddress({ domainId: domain.id, localPart: "box", type: "standard", password })
  ).address.id
  await createAddress({
    domainId: domain.id,
    localPart: "other",
    type: "standard",
    password: otherPassword,
  })
  cookie = await login(me, password)
  await Bun.sleep(300)
  otherCookie = await login(them, otherPassword)
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [userId] })
})

describe("calendars", () => {
  let workId = ""

  test("a mailbox starts with one, and is told it has a calendar at all", async () => {
    expect((await call("/api/mail/me")).body.calendar).toBe(true)
    const { status, body } = await call("/api/mail/calendars")
    expect(status).toBe(200)
    expect(body.data.map((c: any) => [c.name, c.default, c.read_only, c.subscription])).toEqual([
      ["Calendar", true, false, null],
    ])
    expect(body.data[0].path).toBe(`/dav/calendars/${addressId}/default/`)
  })

  test("more can be made, renamed and recoloured", async () => {
    const made = await call("/api/mail/calendars", { body: { name: "Work", color: "#2f6fed" } })
    expect(made.status).toBe(201)
    workId = made.body.id
    const changed = await call(`/api/mail/calendars/${workId}`, {
      method: "PATCH",
      body: { name: "Office", color: "#0a8f5b" },
    })
    expect(changed.body).toMatchObject({ name: "Office", color: "#0a8f5b" })

    expect(
      (await call("/api/mail/calendars", { body: { name: "X", color: "red" } })).status,
    ).toBeGreaterThanOrEqual(400)
    expect((await call("/api/mail/calendars", { body: { name: "" } })).status).toBe(400)
    expect((await call("/api/mail/calendars", { body: { url: "ftp://x/y.ics" } })).status).toBe(400)
  })

  test("another mailbox's calendar is not found, and theirs are their own", async () => {
    expect(
      (
        await call(`/api/mail/calendars/${workId}`, {
          method: "PATCH",
          body: { name: "Mine now" },
          as: otherCookie,
        })
      ).status,
    ).toBe(404)
    expect(
      (await call(`/api/mail/calendars/${workId}`, { method: "DELETE", as: otherCookie })).status,
    ).toBe(404)
    const theirs = await call("/api/mail/calendars", { as: otherCookie })
    expect(theirs.body.data.length).toBe(1)
    expect(theirs.body.data[0].id).not.toBe(workId)
  })

  test("the last calendar that can hold events cannot be deleted", async () => {
    expect((await call(`/api/mail/calendars/${workId}`, { method: "DELETE" })).status).toBe(200)
    const only = (await call("/api/mail/calendars")).body.data[0]
    const refused = await call(`/api/mail/calendars/${only.id}`, { method: "DELETE" })
    expect(refused.status).toBe(409)
  })
})

describe("events", () => {
  let eventId = ""
  let etag = ""

  test("a timed event lands at the instant its zone says", async () => {
    const made = await call("/api/mail/calendar/events", { body: form({ alarm: 15 }) })
    expect(made.status).toBe(201)
    eventId = made.body.id
    etag = made.body.etag
    expect(made.body.form).toMatchObject({
      start: "2026-11-23T09:00",
      end: "2026-11-23T10:00",
      timezone: "America/Chicago",
      alarm: 15,
      recurrence: null,
    })
    expect(made.body.invitations).toEqual({ sent: 0, error: null })

    const day = await between("2026-11-23T00:00:00Z", "2026-11-24T00:00:00Z")
    expect(day.map((e) => [e.summary, e.start, e.end, e.all_day, e.recurring, e.editable])).toEqual(
      [
        [
          "Design review",
          "2026-11-23T15:00:00.000Z",
          "2026-11-23T16:00:00.000Z",
          false,
          false,
          true,
        ],
      ],
    )
    expect(await between("2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z")).toEqual([])
  })

  test("it is the same row CalDAV serves, in both directions", async () => {
    const listing = await dav("PROPFIND", `/dav/calendars/${addressId}/default/`)
    const href = (await listing.text()).match(/<d:href>([^<]+\.ics)<\/d:href>/)?.[1]
    expect(href).toBeDefined()
    const stored = await (await dav("GET", href!)).text()
    expect(stored).toContain("SUMMARY:Design review")
    expect(stored).toContain("DTSTART;TZID=America/Chicago:20261123T090000")
    expect(stored).toContain("BEGIN:VTIMEZONE")
    expect(stored).toContain("TRIGGER:-PT15M")

    const put = await dav(
      "PUT",
      `/dav/calendars/${addressId}/default/phone.ics`,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:from-the-phone",
        "DTSTAMP:20261120T000000Z",
        "DTSTART;VALUE=DATE:20261123",
        "DTEND;VALUE=DATE:20261125",
        "SUMMARY:Conference",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    )
    expect(put.status).toBe(201)
    const day = await between("2026-11-23T06:00:00Z", "2026-11-24T06:00:00Z")
    expect(day.find((e) => e.summary === "Conference")).toMatchObject({
      start: "2026-11-23",
      end: "2026-11-25",
      all_day: true,
    })
  })

  test("an edit is conditional on what the editor read", async () => {
    const stale = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: { ...form({ summary: "Stale" }), etag: "0".repeat(32) },
    })
    expect(stale.status).toBe(409)

    const saved = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: { ...form({ summary: "Design review v2", location: "Room 4" }), etag },
    })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ summary: "Design review v2", location: "Room 4" })
    expect(saved.body.etag).not.toBe(etag)
  })

  test("what cannot be an event is refused with a reason", async () => {
    const refused = async (over: Record<string, unknown>) =>
      (await call("/api/mail/calendar/events", { body: form(over) })).status
    expect(await refused({ timezone: "Mars/Olympus_Mons" })).toBe(400)
    expect(await refused({ timezone: null })).toBe(400)
    expect(await refused({ end: "2026-11-23T08:00" })).toBe(400)
    expect(await refused({ start: "2026-02-30T09:00" })).toBe(400)
    expect(await refused({ all_day: true })).toBe(400)
    expect(
      await refused({ recurrence: { freq: "weekly", interval: 1, until: "2026-11-01" } }),
    ).toBe(400)
    expect(
      (await call("/api/mail/calendar/events?start=2026-01-01T00:00:00Z&end=2028-01-01T00:00:00Z"))
        .status,
    ).toBe(400)
    expect((await call("/api/mail/calendar/events?start=soon&end=later")).status).toBe(400)
  })

  test("another mailbox cannot read, change or remove it", async () => {
    expect((await call(`/api/mail/calendar/events/${eventId}`, { as: otherCookie })).status).toBe(
      404,
    )
    expect(
      (
        await call(`/api/mail/calendar/events/${eventId}`, {
          method: "PATCH",
          body: form(),
          as: otherCookie,
        })
      ).status,
    ).toBe(404)
    expect(
      (await call(`/api/mail/calendar/events/${eventId}`, { method: "DELETE", as: otherCookie }))
        .status,
    ).toBe(404)
    expect(await between("2026-11-23T00:00:00Z", "2026-11-24T00:00:00Z", otherCookie)).toEqual([])
  })

  test("it can move to another calendar and be removed", async () => {
    const other = (await call("/api/mail/calendars", { body: { name: "Side" } })).body
    const moved = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: { ...form({ summary: "Design review v2", location: "Room 4" }), calendar_id: other.id },
    })
    expect(moved.status).toBe(200)
    expect(moved.body.calendar_id).toBe(other.id)
    const day = await between("2026-11-23T00:00:00Z", "2026-11-24T00:00:00Z")
    expect(day.filter((e) => e.summary === "Design review v2").length).toBe(1)

    expect(
      (await call(`/api/mail/calendar/events/${moved.body.id}`, { method: "DELETE" })).status,
    ).toBe(200)
    expect((await call(`/api/mail/calendar/events/${moved.body.id}`)).status).toBe(404)
  })
})

describe("a series", () => {
  let seriesId = ""
  const starts = async () =>
    (await between("2026-11-30T00:00:00Z", "2026-12-21T00:00:00Z"))
      .filter((e) => e.uid.includes(zone) && e.recurring)
      .map((e) => `${e.start.slice(0, 16)} ${e.summary}${e.exception ? " *" : ""}`)

  test("repeats on the days chosen, until the day chosen, inclusive", async () => {
    const made = await call("/api/mail/calendar/events", {
      body: form({
        summary: "Standup",
        start: "2026-11-30T09:30",
        end: "2026-11-30T09:45",
        timezone: "Europe/Berlin",
        recurrence: { freq: "weekly", interval: 1, by_day: ["MO", "WE"], until: "2026-12-16" },
      }),
    })
    expect(made.status).toBe(201)
    seriesId = made.body.id
    expect(made.body.repeats).toBe("Every week on Monday and Wednesday, until Dec 16, 2026")
    expect(made.body.form.recurrence).toEqual({
      freq: "weekly",
      interval: 1,
      by_day: ["MO", "WE"],
      count: null,
      until: "2026-12-16",
    })
    expect(await starts()).toEqual([
      "2026-11-30T08:30 Standup",
      "2026-12-02T08:30 Standup",
      "2026-12-07T08:30 Standup",
      "2026-12-09T08:30 Standup",
      "2026-12-14T08:30 Standup",
      "2026-12-16T08:30 Standup",
    ])
  })

  test("one occurrence can be opened, changed and removed without touching the rest", async () => {
    const id = "20261207T083000Z"
    const opened = await call(`/api/mail/calendar/events/${seriesId}?recurrence_id=${id}`)
    expect(opened.body.form).toMatchObject({
      start: "2026-12-07T09:30",
      end: "2026-12-07T09:45",
      recurrence: null,
    })
    expect(opened.body.recurrence_id).toBe(id)

    const changed = await call(`/api/mail/calendar/events/${seriesId}`, {
      method: "PATCH",
      body: {
        ...form({
          summary: "Standup (long)",
          start: "2026-12-07T14:00",
          end: "2026-12-07T15:00",
          timezone: "Europe/Berlin",
        }),
        scope: "one",
        recurrence_id: id,
      },
    })
    expect(changed.status).toBe(200)

    const removed = await call(
      `/api/mail/calendar/events/${seriesId}?scope=one&recurrence_id=20261209T083000Z`,
      { method: "DELETE" },
    )
    expect(removed.status).toBe(200)

    expect(await starts()).toEqual([
      "2026-11-30T08:30 Standup",
      "2026-12-02T08:30 Standup",
      "2026-12-07T13:00 Standup (long) *",
      "2026-12-14T08:30 Standup",
      "2026-12-16T08:30 Standup",
    ])
    // the changed one opens as itself, and the removed one is gone
    const again = await call(`/api/mail/calendar/events/${seriesId}?recurrence_id=${id}`)
    expect(again.body.form.start).toBe("2026-12-07T14:00")
    expect(
      (await call(`/api/mail/calendar/events/${seriesId}?recurrence_id=20261209T083000Z`)).status,
    ).toBe(404)
    expect(
      (await call(`/api/mail/calendar/events/${seriesId}?recurrence_id=20270101T083000Z`)).status,
    ).toBe(404)
    expect(
      (
        await call(`/api/mail/calendar/events/${seriesId}`, {
          method: "PATCH",
          body: { ...form(), scope: "one" },
        })
      ).status,
    ).toBe(400)
  })

  test("a rule the editor's menu cannot say is kept exactly as another client wrote it", async () => {
    const rule = "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2"
    const put = await dav(
      "PUT",
      `/dav/calendars/${addressId}/default/payday.ics`,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:payday",
        "DTSTAMP:20261120T000000Z",
        "DTSTART;TZID=Europe/Berlin:20261127T090000",
        "DTEND;TZID=Europe/Berlin:20261127T093000",
        `RRULE:${rule}`,
        "SUMMARY:Payroll",
        "X-VENDOR-COLOR:tangerine",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    )
    expect(put.status).toBe(201)
    const listed = (await between("2026-11-27T00:00:00Z", "2026-11-28T00:00:00Z")).find(
      (e) => e.summary === "Payroll",
    )
    const opened = await call(`/api/mail/calendar/events/${listed.id}`)
    expect(opened.body).toMatchObject({ custom_recurrence: true, repeats: "Repeats" })
    expect(opened.body.form.recurrence).toBe("keep")

    const saved = await call(`/api/mail/calendar/events/${listed.id}`, {
      method: "PATCH",
      body: { ...opened.body.form, summary: "Payroll run" },
    })
    expect(saved.status).toBe(200)
    const stored = await (await dav("GET", `/dav/calendars/${addressId}/default/payday.ics`)).text()
    expect(stored).toContain(`RRULE:${rule}`)
    expect(stored).toContain("X-VENDOR-COLOR:tangerine")
    expect(stored).toContain("SUMMARY:Payroll run")
  })
})
