import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { createAgent } from "../src/agents/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { createAppPassword, deleteAppPassword } from "../src/apppasswords/index.ts"
import { db } from "../src/db/index.ts"
import type { Address, Domain } from "../src/schema/index.ts"

/**
 * The calendar API as a program calls it: an app password over HTTP Basic.
 *
 * Most of what is here is a refusal. The credential must open the calendar and
 * nothing else, and nothing else must open the calendar: not the mailbox
 * password, not an app password made for a phone, not an agent's token, not a
 * cookie riding along with a bad header. After that, what a caller sends must
 * do what it says and no more, which is where a PATCH that quietly emptied the
 * guest list would have been.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `calkey-${suffix}.invalid`
const password = "correct horse battery staple"
const otherPassword = "another horse battery staple"
const app = buildFetch(null)
const me = `box@${zone}`
const them = `other@${zone}`
const octet = () => Math.floor(Math.random() * 200) + 20
const ip = `203.0.113.${octet()}`
const hostile = `198.18.${octet()}.${octet()}`

let userId = ""
let domain: Domain
let box: Address
let other: Address
let cookie = ""
/** `[address, app password]` with the calendar scope, for each mailbox. */
let key: [string, string] = ["", ""]
let otherKey: [string, string] = ["", ""]

type As = [string, string] | { cookie: string } | { header: string } | null

const send = (
  path: string,
  init: {
    method?: string
    body?: unknown
    as?: As
    headers?: Record<string, string>
    from?: string
    raw?: string
  } = {},
): Promise<Response> => {
  const as = init.as === undefined ? key : init.as
  const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body))
  const req = new Request(`http://corsair.test${path}`, {
    method: init.method ?? (body === undefined ? "GET" : "POST"),
    body,
    headers: {
      ...(init.raw === undefined ? { "content-type": "application/json" } : {}),
      ...(Array.isArray(as)
        ? { authorization: `Basic ${Buffer.from(`${as[0]}:${as[1]}`).toString("base64")}` }
        : as && "cookie" in as
          ? { cookie: as.cookie }
          : as
            ? { authorization: as.header }
            : {}),
      ...init.headers,
    },
  })
  ;(req as { peerIp?: string }).peerIp = init.from ?? ip
  return app(req)
}

const call = async (
  path: string,
  init: Parameters<typeof send>[1] = {},
): Promise<{ status: number; body: any; headers: Headers }> => {
  const res = await send(path, init)
  // The per-mailbox rate limit is real, and this file asks faster than a person does.
  if (res.status === 429) {
    await Bun.sleep(400)
    return call(path, init)
  }
  return { status: res.status, body: (await res.json()) as any, headers: res.headers }
}

const event = (over: Record<string, unknown> = {}) => ({
  summary: "Design review",
  start: "2026-11-23T09:00",
  end: "2026-11-23T10:00",
  timezone: "America/Chicago",
  notify: false,
  ...over,
})

const failures = async (from: string, username?: string): Promise<number> =>
  Number(
    (
      await db().one<{ count: string }>({
        text: `SELECT count(*)::text AS count FROM auth_failures
                WHERE ip = $1 AND protocol = 'calendar' AND ($2::text IS NULL OR username = $2)`,
        values: [from, username ?? null],
      })
    )?.count ?? 0,
  )

const forget = async (from: string) => {
  await db().execute({ text: "DELETE FROM auth_failures WHERE ip = $1", values: [from] })
  await db().execute({ text: "DELETE FROM bans WHERE ip = $1", values: [from] })
}

beforeAll(async () => {
  userId = (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'CalKey', $2) RETURNING id`,
    values: [`calkey-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id
  domain = (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=calkey', 'active') RETURNING *`,
    values: [userId, zone],
  }))!
  box = (await createAddress({ domainId: domain.id, localPart: "box", type: "standard", password }))
    .address
  other = (
    await createAddress({
      domainId: domain.id,
      localPart: "other",
      type: "standard",
      password: otherPassword,
    })
  ).address
  key = [
    me,
    (await createAppPassword({ address: box, name: "Booking script", scopes: ["calendar"] }))
      .password,
  ]
  otherKey = [
    them,
    (await createAppPassword({ address: other, name: "Theirs", scopes: ["calendar"] })).password,
  ]
  const res = await send("/api/mail/login", { body: { email: me, password }, as: null })
  expect(res.status).toBe(200)
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM deliveries WHERE address_id = $1", values: [box.id] })
  await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [userId] })
  await forget(ip)
  await forget(hostile)
})

describe("the credential", () => {
  test("an app password with the calendar scope opens the calendar", async () => {
    const { status, body } = await call("/api/mail/calendars")
    expect(status).toBe(200)
    expect(body.data.map((c: any) => c.name)).toEqual(["Calendar"])
  })

  test("so does the webmail's session, as before", async () => {
    expect((await call("/api/mail/calendars", { as: { cookie } })).status).toBe(200)
  })

  test("nothing at all is a 401 with no challenge, so a browser never asks for a password", async () => {
    const res = await send("/api/mail/calendars", { as: null })
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toBeNull()
    expect(((await res.json()) as any).name).toBe("unauthorized")
  })

  test("the mailbox password is refused, challenged, and counted against the caller", async () => {
    await forget(ip)
    const res = await send("/api/mail/calendars", { as: [me, password] })
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic realm=/)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await failures(ip, me)).toBe(1)
    await forget(ip)
  })

  test("an app password made for a phone is refused", async () => {
    const phone = await createAppPassword({ address: box, name: "Phone" })
    const reader = await createAppPassword({
      address: box,
      name: "Reader",
      scopes: ["imap", "dav"],
    })
    expect((await send("/api/mail/calendars", { as: [me, phone.password] })).status).toBe(401)
    expect((await send("/api/mail/calendars", { as: [me, reader.password] })).status).toBe(401)
    await forget(ip)
  })

  test("it opens nothing but the calendar", async () => {
    // the webmail's own routes take its session and nothing else
    for (const path of ["/api/mail/me", "/api/mail/folders", "/api/mail/messages"]) {
      expect((await send(path)).status).toBe(401)
    }
    expect((await send("/api/mail/app-passwords")).status).toBe(401)
    expect(
      (await send("/api/mail/app-passwords", { body: { name: "More", current_password: key[1] } }))
        .status,
    ).toBe(401)
    // and it is not a credential for the mail protocols that speak HTTP
    expect((await send("/dav/", { method: "PROPFIND" })).status).toBe(401)
    expect((await send("/.well-known/jmap")).status).toBe(401)
    await forget(ip)
  })

  test("a bad header is not rescued by a cookie that is signed in", async () => {
    const res = await send("/api/mail/calendars", {
      as: [me, "abcd-efgh-jkmn-pqrs-tuvw"],
      headers: { cookie },
    })
    expect(res.status).toBe(401)
    await forget(ip)
  })

  test("one mailbox's app password does not open another's calendar", async () => {
    expect((await send("/api/mail/calendars", { as: [them, key[1]] })).status).toBe(401)
    await forget(ip)
  })

  test("a revoked one stops at once", async () => {
    const made = await createAppPassword({ address: box, name: "Short", scopes: ["calendar"] })
    expect((await send("/api/mail/calendars", { as: [me, made.password] })).status).toBe(200)
    expect(await deleteAppPassword(box.id, made.appPassword.id)).toBe(true)
    expect((await send("/api/mail/calendars", { as: [me, made.password] })).status).toBe(401)
    await forget(ip)
  })

  test("a disabled mailbox's does too", async () => {
    await db().execute({
      text: "UPDATE addresses SET disabled = true WHERE id = $1",
      values: [other.id],
    })
    try {
      expect((await send("/api/mail/calendars", { as: otherKey })).status).toBe(401)
    } finally {
      await db().execute({
        text: "UPDATE addresses SET disabled = false WHERE id = $1",
        values: [other.id],
      })
      await forget(ip)
    }
    expect((await send("/api/mail/calendars", { as: otherKey })).status).toBe(200)
  })

  test("an agent's token is a mailbox credential and still has no calendar", async () => {
    const agent = await createAgent({ userId, domain, name: "Agent" })
    const res = await send("/api/mail/calendars", {
      as: [`${agent.address.local_part}@${zone}`, agent.token],
    })
    expect(res.status).toBe(403)
  })

  test("a header that is not Basic, or not well formed, is a 401 and never a server error", async () => {
    const headers = [
      "Bearer abcdef",
      "Basic",
      "Basic !!!not-base64!!!",
      `Basic ${Buffer.from("no colon here").toString("base64")}`,
      `Basic ${Buffer.from(`:${key[1]}`).toString("base64")}`,
      `Basic ${Buffer.from(`${me}:${"x".repeat(5000)}`).toString("base64")}`,
      `Basic ${Buffer.from(`${"a".repeat(400)}@${zone}:secret`).toString("base64")}`,
      "",
    ]
    for (const header of headers) {
      const res = await send("/api/mail/calendars", { as: { header } })
      expect(res.status).toBe(401)
    }
    await forget(ip)
  })

  test("ten failures ban the address, and a ban answers exactly like a wrong password", async () => {
    await forget(hostile)
    for (let i = 0; i < 10; i++) {
      const res = await send("/api/mail/calendars", { as: [me, `wrong-${i}`], from: hostile })
      expect(res.status).toBe(401)
    }
    // the right credential, from the banned address
    const banned = await send("/api/mail/calendars", { from: hostile })
    expect(banned.status).toBe(401)
    expect(banned.headers.get("www-authenticate")).toMatch(/^Basic realm=/)
    // and it is not counted again while banned
    expect(await failures(hostile)).toBe(10)
    // everyone else is unaffected
    expect((await send("/api/mail/calendars")).status).toBe(200)
    await forget(hostile)
  })
})

describe("one mailbox", () => {
  let theirs = ""
  let theirCalendar = ""

  beforeAll(async () => {
    const made = await call("/api/mail/calendar/events", { body: event(), as: otherKey })
    expect(made.status).toBe(201)
    theirs = made.body.id
    theirCalendar = made.body.calendar_id
  })

  test("another mailbox's event is not found by any route", async () => {
    const path = `/api/mail/calendar/events/${theirs}`
    expect((await call(path)).status).toBe(404)
    expect((await call(path, { method: "PATCH", body: { summary: "Mine now" } })).status).toBe(404)
    expect((await call(path, { method: "DELETE" })).status).toBe(404)
    expect((await call(`${path}/respond`, { body: { status: "accept" } })).status).toBe(404)
    // and it is still theirs, untouched
    expect((await call(path, { as: otherKey })).body.summary).toBe("Design review")
  })

  test("nor is their calendar, as a target or as a filter", async () => {
    const path = `/api/mail/calendars/${theirCalendar}`
    expect((await call(path, { method: "PATCH", body: { name: "Mine now" } })).status).toBe(404)
    expect((await call(path, { method: "DELETE" })).status).toBe(404)
    expect((await call(`${path}/refresh`, { method: "POST" })).status).toBe(404)
    expect(
      (await call("/api/mail/calendar/events", { body: event({ calendar_id: theirCalendar }) }))
        .status,
    ).toBe(404)
    const window = "start=2026-11-01&end=2026-12-01"
    expect(
      (await call(`/api/mail/calendar/events?${window}&calendar_id=${theirCalendar}`)).status,
    ).toBe(404)
    expect((await call(`/api/mail/calendar/events?${window}&calendar_id=nonsense`)).status).toBe(
      404,
    )
    // an event of mine cannot be moved into it either
    const mine = await call("/api/mail/calendar/events", { body: event() })
    expect(
      (
        await call(`/api/mail/calendar/events/${mine.body.id}`, {
          method: "PATCH",
          body: { calendar_id: theirCalendar },
        })
      ).status,
    ).toBe(404)
    expect(
      (await call(`/api/mail/calendar/events/${mine.body.id}`, { method: "DELETE" })).status,
    ).toBe(200)
  })

  test("a listing holds only this mailbox's events", async () => {
    const mine = await call("/api/mail/calendar/events", { body: event({ summary: "Only mine" }) })
    const listed = await call("/api/mail/calendar/events?start=2026-11-01&end=2026-12-01")
    expect(listed.status).toBe(200)
    expect(listed.body.data.map((e: any) => e.summary)).toEqual(["Only mine"])
    await call(`/api/mail/calendar/events/${mine.body.id}`, { method: "DELETE" })
  })
})

describe("what a request says is what happens", () => {
  test("a create needs only when it is, and refuses a field it does not know", async () => {
    const made = await call("/api/mail/calendar/events", {
      body: { start: "2026-12-01T10:00", end: "2026-12-01T10:30", timezone: "Europe/Berlin" },
    })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({
      summary: "(no title)",
      all_day: false,
      start: "2026-12-01T09:00:00.000Z",
      invitations: { sent: 0, error: null },
    })
    await call(`/api/mail/calendar/events/${made.body.id}`, { method: "DELETE" })

    // one letter off `attendees`: without the refusal this is an event with no guests
    const typo = await call("/api/mail/calendar/events", {
      body: event({ attendee: [{ email: "sam@elsewhere.example" }] }),
    })
    expect(typo.status).toBe(422)
    const nested = await call("/api/mail/calendar/events", {
      body: event({ attendees: [{ email: "sam@elsewhere.example", role: "chair" }] }),
    })
    expect(nested.status).toBe(422)
    expect(
      (await call("/api/mail/calendar/events?start=2026-11-30&end=2026-12-03")).body.data,
    ).toEqual([])
  })

  test("a change leaves alone whatever it does not send", async () => {
    const made = await call("/api/mail/calendar/events", {
      body: event({
        location: "Room 4",
        description: "Bring the drawings.",
        recurrence: { freq: "weekly", interval: 1, by_day: ["MO"], count: 6 },
        attendees: [{ email: "sam@elsewhere.example", name: "Sam" }],
        alarm: 15,
      }),
    })
    expect(made.status).toBe(201)
    const path = `/api/mail/calendar/events/${made.body.id}`

    const renamed = await call(path, {
      method: "PATCH",
      body: { summary: "Design review, weekly" },
    })
    expect(renamed.status).toBe(200)
    // a new title is nothing the guests need mail about
    expect(renamed.body.invitations).toEqual({ sent: 0, error: null })
    expect(renamed.body).toMatchObject({
      summary: "Design review, weekly",
      location: "Room 4",
      description: "Bring the drawings.",
      recurring: true,
      attendees: [{ email: "sam@elsewhere.example", name: "Sam", status: "needs-action" }],
      form: {
        start: "2026-11-23T09:00",
        end: "2026-11-23T10:00",
        timezone: "America/Chicago",
        recurrence: { freq: "weekly", interval: 1, by_day: ["MO"], count: 6 },
        alarm: 15,
      },
    })

    // sent, a field is the new value: an empty list is nobody, null is no rule
    const emptied = await call(path, {
      method: "PATCH",
      body: { attendees: [], recurrence: null, alarm: null, notify: false },
    })
    expect(emptied.body).toMatchObject({
      summary: "Design review, weekly",
      attendees: [],
      recurring: false,
      organizer: null,
      form: { alarm: null, recurrence: null },
    })
    await call(path, { method: "DELETE" })
  })

  test("when an event is comes as a set, or not at all", async () => {
    const made = await call("/api/mail/calendar/events", { body: event() })
    const path = `/api/mail/calendar/events/${made.body.id}`
    for (const body of [
      { start: "2026-11-24T09:00" },
      { end: "2026-11-24T10:00" },
      { timezone: "Europe/Berlin" },
      { start: "2026-11-24T09:00", end: "2026-11-24T10:00" },
      { all_day: true },
    ]) {
      const res = await call(path, { method: "PATCH", body })
      expect(res.status).toBe(400)
      expect(res.body.name).toBe("invalid_parameter")
    }
    const moved = await call(path, {
      method: "PATCH",
      body: { start: "2026-11-24T15:00", end: "2026-11-24T16:00", timezone: "Europe/Berlin" },
    })
    expect(moved.status).toBe(200)
    expect(moved.body.start).toBe("2026-11-24T14:00:00.000Z")
    const allDay = await call(path, {
      method: "PATCH",
      body: { all_day: true, start: "2026-11-25", end: "2026-11-26" },
    })
    expect(allDay.body).toMatchObject({ all_day: true, start: "2026-11-25", end: "2026-11-26" })
    // an end before its start, a date that is not one, a zone that is not one
    for (const body of [
      { start: "2026-11-24T15:00", end: "2026-11-24T14:00", timezone: "Europe/Berlin" },
      { start: "2026-02-30T15:00", end: "2026-02-30T16:00", timezone: "Europe/Berlin" },
      { start: "2026-11-24T15:00", end: "2026-11-24T16:00", timezone: "Mars/Olympus" },
      { all_day: false, start: "tomorrow", end: "later", timezone: "Europe/Berlin" },
    ]) {
      expect((await call(path, { method: "PATCH", body })).status).toBe(400)
    }
    await call(path, { method: "DELETE" })
  })

  test("a stale etag is a conflict, on a change and on a delete", async () => {
    const made = await call("/api/mail/calendar/events", { body: event() })
    const path = `/api/mail/calendar/events/${made.body.id}`
    const first = made.body.etag as string
    const second = (await call(path, { method: "PATCH", body: { summary: "Second", etag: first } }))
      .body.etag as string
    expect(second).not.toBe(first)

    const stale = await call(path, { method: "PATCH", body: { summary: "Third", etag: first } })
    expect(stale.status).toBe(409)
    expect(stale.body.name).toBe("conflict")
    expect((await call(`${path}?etag=${first}`, { method: "DELETE" })).status).toBe(409)
    expect((await call(path)).body.summary).toBe("Second")

    // an etag goes into a precondition, so only an etag is let near one
    const wild = await call(path, { method: "PATCH", body: { summary: "X", etag: 'x", *, "y' } })
    expect(wild.status).toBe(422)
    expect((await call(`${path}?etag=*`, { method: "DELETE" })).status).toBe(400)
    expect((await call(path)).body.summary).toBe("Second")

    expect((await call(`${path}?etag=${second}`, { method: "DELETE" })).status).toBe(200)
    expect((await call(path)).status).toBe(404)
  })

  test("the same Idempotency-Key makes one event, and is the mailbox's own", async () => {
    const headers = { "idempotency-key": `retry-${suffix}` }
    const body = event({ summary: "Booked once" })
    const first = await call("/api/mail/calendar/events", { body, headers })
    const again = await call("/api/mail/calendar/events", { body, headers })
    expect(first.status).toBe(201)
    expect(again.status).toBe(201)
    expect(again.body.id).toBe(first.body.id)
    const listed = await call("/api/mail/calendar/events?start=2026-11-01&end=2026-12-01")
    expect(listed.body.data.filter((e: any) => e.summary === "Booked once")).toHaveLength(1)

    // the key again with something else is a mistake the caller hears about
    const different = await call("/api/mail/calendar/events", {
      body: event({ summary: "Something else" }),
      headers,
    })
    expect(different.status).toBe(409)
    expect(different.body.name).toBe("invalid_idempotent_request")

    // another mailbox on the same account using the same key gets its own event
    const theirs = await call("/api/mail/calendar/events", { body, headers, as: otherKey })
    expect(theirs.status).toBe(201)
    expect(theirs.body.id).not.toBe(first.body.id)

    const long = await call("/api/mail/calendar/events", {
      body,
      headers: { "idempotency-key": "k".repeat(201) },
    })
    expect(long.status).toBe(400)
    expect(long.body.name).toBe("invalid_idempotency_key")

    await call(`/api/mail/calendar/events/${first.body.id}`, { method: "DELETE" })
    await call(`/api/mail/calendar/events/${theirs.body.id}`, { method: "DELETE", as: otherKey })
  })

  test("guests are mailed unless the caller says not to", async () => {
    const queued = async () =>
      Number(
        (
          await db().one<{ count: string }>({
            text: `SELECT count(*)::text AS count FROM deliveries
                    WHERE rcpt_to = 'sam@elsewhere.example' AND address_id = $1`,
            values: [box.id],
          })
        )?.count ?? 0,
      )
    const before = await queued()
    const quiet = await call("/api/mail/calendar/events", {
      body: event({ attendees: [{ email: "sam@elsewhere.example" }], notify: false }),
    })
    expect(quiet.body.invitations).toEqual({ sent: 0, error: null })
    expect(await queued()).toBe(before)

    const loud = await call("/api/mail/calendar/events", {
      body: event({ attendees: [{ email: "sam@elsewhere.example" }], notify: true }),
    })
    expect(loud.body.invitations).toEqual({ sent: 1, error: null })
    expect(await queued()).toBe(before + 1)

    // taken off the calendar quietly, and then with a word to the guest
    const gone = await call(`/api/mail/calendar/events/${quiet.body.id}?notify=false`, {
      method: "DELETE",
    })
    expect(gone.body.invitations).toEqual({ sent: 0, error: null })
    expect(await queued()).toBe(before + 1)
    const told = await call(`/api/mail/calendar/events/${loud.body.id}`, { method: "DELETE" })
    expect(told.body.invitations).toEqual({ sent: 1, error: null })
    expect(await queued()).toBe(before + 2)
    expect(
      (await call(`/api/mail/calendar/events/${loud.body.id}?notify=maybe`, { method: "DELETE" }))
        .status,
    ).toBeGreaterThanOrEqual(400)
  })

  test("an event moves between calendars, and can be listed by calendar", async () => {
    const work = (await call("/api/mail/calendars", { body: { name: "Work" } })).body.id as string
    const made = await call("/api/mail/calendar/events", { body: event({ summary: "Moves" }) })
    const moved = await call(`/api/mail/calendar/events/${made.body.id}`, {
      method: "PATCH",
      body: { calendar_id: work, etag: made.body.etag },
    })
    expect(moved.status).toBe(200)
    expect(moved.body.calendar_id).toBe(work)
    const window = "start=2026-11-01&end=2026-12-01"
    const inWork = await call(`/api/mail/calendar/events?${window}&calendar_id=${work}`)
    expect(inWork.body.data.map((e: any) => e.summary)).toEqual(["Moves"])
    const everywhere = await call(`/api/mail/calendar/events?${window}`)
    expect(everywhere.body.data.filter((e: any) => e.summary === "Moves")).toHaveLength(1)
    // the id it had is gone with the copy it named
    expect((await call(`/api/mail/calendar/events/${made.body.id}`)).status).toBe(404)
    await call(`/api/mail/calendar/events/${moved.body.id}`, { method: "DELETE" })
    await call(`/api/mail/calendars/${work}`, { method: "DELETE" })
  })
})

describe("an event another client wrote", () => {
  const davPut = (name: string, ics: string) =>
    send(`/dav/calendars/${box.id}/default/${name}`, {
      method: "PUT",
      raw: ics,
      as: [me, password],
      headers: { "content-type": "text/calendar; charset=utf-8" },
    })
  const davGet = async (name: string) =>
    (await send(`/dav/calendars/${box.id}/default/${name}`, { as: [me, password] })).text()

  const series = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example Corp.//CalDAV Client//EN",
    "BEGIN:VEVENT",
    `UID:utc-series-${suffix}`,
    "DTSTAMP:20261101T000000Z",
    "DTSTART:20261201T150000Z",
    "DTEND:20261201T160000Z",
    "RRULE:FREQ=WEEKLY;WKST=SU;BYDAY=TU",
    "EXDATE:20261208T150000Z",
    "SUMMARY:Standup",
    "X-CLIENT-PRIVATE:kept",
    "END:VEVENT",
    "BEGIN:VEVENT",
    `UID:utc-series-${suffix}`,
    "DTSTAMP:20261101T000000Z",
    "RECURRENCE-ID:20261215T150000Z",
    "DTSTART:20261215T170000Z",
    "DTEND:20261215T180000Z",
    "SUMMARY:Standup, late",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n")

  const idOf = async (summary: string): Promise<string> => {
    const listed = await call("/api/mail/calendar/events?start=2026-12-01&end=2026-12-02")
    return listed.body.data.find((e: any) => e.summary === summary).id
  }

  const intact = (text: string) => {
    expect(text).toContain("DTSTART:20261201T150000Z")
    expect(text).toContain("DTEND:20261201T160000Z")
    expect(text).toContain("RRULE:FREQ=WEEKLY;WKST=SU;BYDAY=TU")
    expect(text).toContain("EXDATE:20261208T150000Z")
    expect(text).toContain("RECURRENCE-ID:20261215T150000Z")
    expect(text).toContain("SUMMARY:Standup, late")
    expect(text).toContain("X-CLIENT-PRIVATE:kept")
  }

  test("renaming a series written in UTC keeps its times, its rule and its exceptions", async () => {
    expect((await davPut("utc.ics", series)).status).toBe(201)
    const id = await idOf("Standup")
    const renamed = await call(`/api/mail/calendar/events/${id}`, {
      method: "PATCH",
      body: { summary: "Standup, renamed" },
    })
    expect(renamed.status).toBe(200)
    const text = await davGet("utc.ics")
    expect(text).toContain("SUMMARY:Standup\\, renamed")
    intact(text)
  })

  test("and so does saving the whole form back the way the webmail's editor does", async () => {
    const id = await idOf("Standup, renamed")
    const read = await call(`/api/mail/calendar/events/${id}?tz=America/Chicago`, {
      as: { cookie },
    })
    expect(read.body.form.recurrence).toEqual({
      freq: "weekly",
      interval: 1,
      by_day: ["TU"],
      count: null,
      until: null,
    })
    const saved = await call(`/api/mail/calendar/events/${id}`, {
      method: "PATCH",
      as: { cookie },
      body: {
        ...read.body.form,
        description: "Notes added in the editor.",
        scope: "all",
        recurrence_id: null,
        etag: read.body.etag,
      },
    })
    expect(saved.status).toBe(200)
    const text = await davGet("utc.ics")
    expect(text).toContain("DESCRIPTION:Notes added in the editor.")
    intact(text)
  })

  test("moving it is still a move: the rule's exceptions go with the old times", async () => {
    const id = await idOf("Standup, renamed")
    const moved = await call(`/api/mail/calendar/events/${id}`, {
      method: "PATCH",
      body: { start: "2026-12-01T10:00", end: "2026-12-01T11:00", timezone: "America/Chicago" },
    })
    expect(moved.status).toBe(200)
    const text = await davGet("utc.ics")
    expect(text).toContain("DTSTART;TZID=America/Chicago:20261201T100000")
    expect(text).not.toContain("EXDATE")
    expect(text).not.toContain("RECURRENCE-ID")
    expect(text).toContain("X-CLIENT-PRIVATE:kept")
  })

  test("an edit that would make an event too large to store is refused, not a fault", async () => {
    // just under the megabyte a stored object may be, in properties this API has no word for
    const pad = Array.from({ length: 14_250 }, (_, i) => `X-PAD-${i}:${"p".repeat(60)}`)
    const big = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      `UID:big-${suffix}`,
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261203T150000Z",
      "DTEND:20261203T160000Z",
      "SUMMARY:Heavy",
      ...pad,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n")
    expect(big.length).toBeGreaterThan(1_030_000)
    expect(big.length).toBeLessThan(1_048_000)
    expect((await davPut("big.ics", big)).status).toBe(201)
    const listed = await call("/api/mail/calendar/events?start=2026-12-03&end=2026-12-04")
    const id = listed.body.data.find((e: any) => e.summary === "Heavy").id
    const grown = await call(`/api/mail/calendar/events/${id}`, {
      method: "PATCH",
      body: { description: "d".repeat(10_000), location: "l".repeat(1_000) },
    })
    expect(grown.status).toBe(400)
    expect(grown.body.name).toBe("invalid_parameter")
    // and it is as it was
    expect((await call(`/api/mail/calendar/events/${id}`)).body.description).toBe("")
    expect(
      (await call(`/api/mail/calendar/events/${id}?notify=false`, { method: "DELETE" })).status,
    ).toBe(200)
  })

  test("one occurrence renamed stays where the rule put it", async () => {
    const id = await idOf("Standup, renamed")
    const listed = await call("/api/mail/calendar/events?start=2026-12-08&end=2026-12-09")
    const occurrence = listed.body.data.find((e: any) => e.id === id)
    const changed = await call(`/api/mail/calendar/events/${id}`, {
      method: "PATCH",
      body: {
        scope: "one",
        recurrence_id: occurrence.recurrence_id,
        summary: "Standup, in person",
      },
    })
    expect(changed.status).toBe(200)
    const again = await call("/api/mail/calendar/events?start=2026-12-08&end=2026-12-09")
    expect(again.body.data.filter((e: any) => e.id === id)).toMatchObject([
      { summary: "Standup, in person", start: occurrence.start, end: occurrence.end },
    ])
    // the rest of the series is as it was
    const next = await call("/api/mail/calendar/events?start=2026-12-15&end=2026-12-16")
    expect(next.body.data.find((e: any) => e.id === id).summary).toBe("Standup, renamed")
  })
})
