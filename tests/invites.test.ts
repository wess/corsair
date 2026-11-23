import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress, folderBySpecialUse } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { objectsByUid } from "../src/calendars/index.ts"
import { db } from "../src/db/index.ts"
import { readObject } from "../src/ical/event/index.ts"
import { receiveScheduling } from "../src/invites/index.ts"
import * as mime from "../src/mime/index.ts"
import type { Address } from "../src/schema/index.ts"
import { getRaw } from "../src/storage/index.ts"
import { deliver } from "../src/store/index.ts"

/**
 * Invitations by mail, both directions, through the webmail API and the
 * delivery hook.
 *
 * The rules that matter are the refusals. Mail is the one way a stranger
 * reaches a calendar, so each thing mail may change on its own has a forged
 * twin here that must change nothing: an answer from someone who is not the
 * attendee it names, a cancellation from someone who is not the organizer, and
 * anything at all from a sender nothing authenticates.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `inv-${suffix}.invalid`
const password = "correct horse battery staple"
const app = buildFetch(null)
const me = `box@${zone}`
const boss = "boss@elsewhere.example"

let userId = ""
let address: Address
let cookie = ""

const call = async (
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> => {
  const res = await app(
    new Request(`http://corsair.test${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { "content-type": "application/json", cookie },
    }),
  )
  // The per-mailbox rate limit is real, and this file asks faster than a person does.
  if (res.status === 429) {
    await Bun.sleep(400)
    return call(path, init)
  }
  return { status: res.status, body: (await res.json()) as any }
}

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`

const request = (uid: string, over: { sequence?: number; start?: string; extra?: string[] } = {}) =>
  ics(
    "BEGIN:VCALENDAR",
    "PRODID:-//Example Corp.//Calendar 70.9054//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `DTSTART:${over.start ?? "20261201T150000Z"}`,
    `DTEND:${(over.start ?? "20261201T150000Z").replace("T15", "T16").replace("T17", "T18")}`,
    "DTSTAMP:20261120T101500Z",
    `ORGANIZER;CN=The Boss:mailto:${boss}`,
    `UID:${uid}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Box:mailto:${me}`,
    "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Ada:mailto:ada@elsewhere.example",
    `SEQUENCE:${over.sequence ?? 0}`,
    "STATUS:CONFIRMED",
    "SUMMARY:Quarterly review",
    "LOCATION:Room 4",
    ...(over.extra ?? []),
    "END:VEVENT",
    "END:VCALENDAR",
  )

/** A message the way a large calendar host sends one: the typed alternative, and the same thing attached. */
const invitationMail = (calendar: string, method: string, from = boss, subject = "Invitation") => {
  const outer = "000000000000a1b2c3"
  const inner = "000000000000d4e5f6"
  return [
    `From: The Boss <${from}>`,
    `To: ${me}`,
    `Subject: ${subject}`,
    "Date: Fri, 20 Nov 2026 10:15:00 +0000",
    `Message-ID: <${Math.random().toString(36).slice(2)}@elsewhere.example>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${outer}"`,
    "",
    `--${outer}`,
    `Content-Type: multipart/alternative; boundary="${inner}"`,
    "",
    `--${inner}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    "You have been invited to an event.",
    `--${inner}`,
    `Content-Type: text/calendar; charset="UTF-8"; method=${method}`,
    "Content-Transfer-Encoding: 7bit",
    "",
    calendar.trimEnd(),
    `--${inner}--`,
    `--${outer}`,
    'Content-Type: application/ics; name="invite.ics"',
    'Content-Disposition: attachment; filename="invite.ics"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(calendar).toString("base64"),
    `--${outer}--`,
    "",
  ].join("\r\n")
}

const inbox = async (raw: string): Promise<string> => {
  const folder = await folderBySpecialUse(address.id, "inbox")
  return (await deliver({ addressId: address.id, folderId: folder!.id, raw, flags: [] })).id
}

/** What the mailbox most recently sent, as the calendar part it carried. */
const lastSent = async () => {
  const folder = await folderBySpecialUse(address.id, "sent")
  const row = await db().one<{ id: string; storage_key: string | null }>({
    text: `SELECT id, storage_key FROM messages WHERE folder_id = $1
            ORDER BY internal_date DESC, uid DESC LIMIT 1`,
    values: [folder!.id],
  })
  const raw = (await getRaw({ storageKey: row!.storage_key, messageId: row!.id }))!
  const parsed = mime.parseMessage(raw)
  let calendar = ""
  let method = ""
  mime.walk(parsed.root, (part) => {
    if (part.type === "text" && part.subtype === "calendar") {
      calendar = mime.partText(raw, part)
      method = part.params.method ?? ""
    }
  })
  return {
    raw,
    to: mime.headerValue(parsed.headers, "to") ?? "",
    subject: mime.decodeWords(mime.headerValue(parsed.headers, "subject") ?? ""),
    headers: parsed.headers.map((h) => h.name.toLowerCase()),
    method,
    calendar,
  }
}

const queuedTo = async (since: Date): Promise<string[]> =>
  (
    await db().all<{ rcpt_to: string }>({
      text: "SELECT rcpt_to FROM deliveries WHERE address_id = $1 AND created_at >= $2 ORDER BY rcpt_to",
      values: [address.id, since],
    })
  ).map((r) => r.rcpt_to)

const stored = async (uid: string) => {
  const rows = await objectsByUid(address.id, uid)
  return rows[0] ? readObject(rows[0].ical) : null
}

const mineIn = async (uid: string) =>
  (await stored(uid))?.master?.attendees.find((a) => a.email === me)?.status

const arrive = (calendar: string, method: string, sender: string | null, from = sender ?? boss) => {
  const raw = mime.normalizeEol(invitationMail(calendar, method, from))
  return receiveScheduling({
    address,
    email: me,
    raw,
    parsed: mime.parseMessage(raw),
    sender,
  })
}

beforeAll(async () => {
  userId = (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Inv', $2) RETURNING id`,
    values: [`inv-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id
  const domain = (await db().one<{ id: string }>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=inv', 'active') RETURNING id`,
    values: [userId, zone],
  }))!
  address = (
    await createAddress({ domainId: domain.id, localPart: "box", type: "standard", password })
  ).address
  const res = await app(
    new Request("http://corsair.test/api/mail/login", {
      method: "POST",
      body: JSON.stringify({ email: me, password }),
      headers: { "content-type": "application/json" },
    }),
  )
  expect(res.status).toBe(200)
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM deliveries WHERE address_id = $1", values: [address.id] })
  await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [userId] })
})

describe("an invitation that arrives", () => {
  const uid = `review-${suffix}@elsewhere.example`
  let messageId = ""

  test("is shown on the message, and is not on the calendar", async () => {
    messageId = await inbox(invitationMail(request(uid), "REQUEST"))
    const { status, body } = await call(`/api/mail/messages/${messageId}`)
    expect(status).toBe(200)
    expect(body.invitation).toMatchObject({
      method: "REQUEST",
      summary: "Quarterly review",
      location: "Room 4",
      start: "2026-12-01T15:00:00.000Z",
      end: "2026-12-01T16:00:00.000Z",
      invited: true,
      stored: null,
      actions: ["accept", "tentative", "decline"],
    })
    expect(body.invitation.organizer.email).toBe(boss)
    expect(body.invitation.when).toContain("Dec 1, 2026")
    // delivering it also ran nothing: an unanswered invitation is only mail
    await arrive(request(uid), "REQUEST", boss)
    expect(await stored(uid)).toBeNull()
  })

  test("accepting files it and mails the organizer an answer that says only that", async () => {
    const since = new Date()
    const { status, body } = await call(`/api/mail/messages/${messageId}/invitation`, {
      body: { action: "accept" },
    })
    expect(status).toBe(200)
    expect(body.stored.status).toBe("ACCEPTED")
    expect(await mineIn(uid)).toBe("ACCEPTED")
    expect(await queuedTo(since)).toEqual([boss])

    const sent = await lastSent()
    expect(sent.to).toContain(boss)
    expect(sent.subject).toBe("Accepted: Quarterly review")
    expect(sent.method.toUpperCase()).toBe("REPLY")
    expect(sent.calendar).toContain("METHOD:REPLY")
    expect(sent.calendar).toContain(`UID:${uid}`)
    expect(sent.calendar).toMatch(
      new RegExp(`ATTENDEE;[^\\r\\n]*PARTSTAT=ACCEPTED[^\\r\\n]*:mailto:${me}`),
    )
    // nobody else's line rides along in an answer
    expect(sent.calendar).not.toContain("ada@elsewhere.example")
    expect(sent.raw).toContain('filename="invite.ics"')

    const events = await call(
      "/api/mail/calendar/events?start=2026-12-01T00:00:00Z&end=2026-12-02T00:00:00Z",
    )
    expect(events.body.data.map((e: any) => [e.summary, e.my_status, e.editable])).toEqual([
      ["Quarterly review", "accepted", false],
    ])
  })

  test("a change of mind is a second answer, not a second event", async () => {
    const { body } = await call(`/api/mail/messages/${messageId}/invitation`, {
      body: { action: "decline" },
    })
    expect(body.stored.status).toBe("DECLINED")
    expect((await objectsByUid(address.id, uid)).length).toBe(1)
    expect((await lastSent()).subject).toBe("Declined: Quarterly review")
  })

  test("the organizer's update replaces it and asks again; the same version keeps the answer", async () => {
    await arrive(request(uid, { extra: ["DESCRIPTION:Agenda attached"] }), "REQUEST", boss)
    expect((await stored(uid))?.master?.description).toBe("Agenda attached")
    expect(await mineIn(uid)).toBe("DECLINED")

    await arrive(request(uid, { sequence: 1, start: "20261201T170000Z" }), "REQUEST", boss)
    const moved = await stored(uid)
    expect(moved?.master?.sequence).toBe(1)
    expect(new Date(moved!.master!.start.wall).toISOString()).toBe("2026-12-01T17:00:00.000Z")
    expect(await mineIn(uid)).toBe("NEEDS-ACTION")

    // an older version arriving late changes nothing
    await arrive(request(uid, { sequence: 0 }), "REQUEST", boss)
    expect((await stored(uid))?.master?.sequence).toBe(1)
  })

  test("an update or a cancellation from anyone but the organizer changes nothing", async () => {
    const before = (await objectsByUid(address.id, uid))[0]!.etag
    const hostile = request(uid, { sequence: 9, start: "20270101T150000Z" })
    const cancel = hostile.replace("METHOD:REQUEST", "METHOD:CANCEL")
    // authenticated, but as somebody else — who put the real organizer in the calendar part
    await arrive(hostile, "REQUEST", "mallory@evil.example")
    await arrive(cancel, "CANCEL", "mallory@evil.example")
    // the organizer's address in From, which nothing vouches for
    await arrive(hostile, "REQUEST", null, boss)
    await arrive(cancel, "CANCEL", null, boss)
    expect((await objectsByUid(address.id, uid))[0]!.etag).toBe(before)
  })

  test("the organizer's cancellation marks it cancelled and the message offers to remove it", async () => {
    const cancel = request(uid, { sequence: 2, start: "20261201T170000Z" }).replace(
      "METHOD:REQUEST",
      "METHOD:CANCEL",
    )
    await arrive(cancel, "CANCEL", boss)
    expect((await stored(uid))?.master?.status).toBe("CANCELLED")

    const cancelId = await inbox(invitationMail(cancel, "CANCEL"))
    const shown = await call(`/api/mail/messages/${cancelId}`)
    expect(shown.body.invitation.actions).toEqual(["remove"])
    expect(shown.body.invitation.stored.cancelled).toBe(true)
    const removed = await call(`/api/mail/messages/${cancelId}/invitation`, {
      body: { action: "remove" },
    })
    expect(removed.body.stored).toBeNull()
    expect(await stored(uid)).toBeNull()
  })

  test("an action the invitation does not offer is refused", async () => {
    const { status } = await call(`/api/mail/messages/${messageId}/invitation`, {
      body: { action: "remove" },
    })
    expect(status).toBe(400)
  })
})

describe("an event that is not an invitation to this mailbox", () => {
  test("can be added, and adding it mails nobody", async () => {
    const uid = `launch-${suffix}@elsewhere.example`
    const published = ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:PUBLISH",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      "DTSTAMP:20261120T101500Z",
      "DTSTART;VALUE=DATE:20261215",
      "SUMMARY:Launch day",
      "END:VEVENT",
      "END:VCALENDAR",
    )
    const id = await inbox(invitationMail(published, "PUBLISH"))
    const shown = await call(`/api/mail/messages/${id}`)
    expect(shown.body.invitation).toMatchObject({
      all_day: true,
      start: "2026-12-15",
      invited: false,
    })
    expect(shown.body.invitation.actions).toEqual(["add"])

    const since = new Date()
    const added = await call(`/api/mail/messages/${id}/invitation`, { body: { action: "add" } })
    expect(added.body.stored).not.toBeNull()
    expect(await queuedTo(since)).toEqual([])
    expect((await stored(uid))?.method).toBeNull()
  })

  test("a message with no calendar part has no invitation", async () => {
    const id = await inbox(
      mime.buildMessage({
        from: { name: null, address: boss },
        to: [{ name: null, address: me }],
        subject: "Lunch?",
        text: "No calendar here.",
        messageId: `<plain-${suffix}@elsewhere.example>`,
      }),
    )
    expect((await call(`/api/mail/messages/${id}`)).body.invitation).toBeNull()
  })

  test("a title cannot write a header into the answer", async () => {
    const uid = `inject-${suffix}@elsewhere.example`
    const hostile = request(uid).replace(
      "SUMMARY:Quarterly review",
      "SUMMARY:Lunch\\nBcc: victim@evil.example\\nX-Injected: 1",
    )
    const id = await inbox(invitationMail(hostile, "REQUEST"))
    const answered = await call(`/api/mail/messages/${id}/invitation`, {
      body: { action: "accept" },
    })
    expect(answered.status).toBe(200)
    const sent = await lastSent()
    expect(sent.headers).not.toContain("bcc")
    expect(sent.headers).not.toContain("x-injected")
    expect(readObject(sent.calendar.replace("METHOD:REPLY\r\n", "")).master?.attendees.length).toBe(
      1,
    )
  })
})

describe("an event organized here", () => {
  let eventId = ""
  let uid = ""
  const ada = "ada@elsewhere.example"
  const grace = "grace@elsewhere.example"

  const form = (over: Record<string, unknown> = {}) => ({
    summary: "Planning",
    location: "",
    description: "",
    all_day: false,
    start: "2026-12-07T10:00",
    end: "2026-12-07T11:00",
    timezone: "America/New_York",
    recurrence: null,
    attendees: [{ email: ada, name: "Ada" }, { email: grace }],
    alarm: 10,
    ...over,
  })

  const replyFrom = (attendee: string, status: string, sequence = 0) =>
    ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REPLY",
      "BEGIN:VEVENT",
      `UID:${uid}`,
      "DTSTAMP:20261121T090000Z",
      `ORGANIZER:mailto:${me}`,
      `ATTENDEE;PARTSTAT=${status}:mailto:${attendee}`,
      `SEQUENCE:${sequence}`,
      "END:VEVENT",
      "END:VCALENDAR",
    )

  const answers = async () =>
    Object.fromEntries((await stored(uid))!.master!.attendees.map((a) => [a.email, a.status]))

  test("creating it invites the attendees, without the organizer's reminder", async () => {
    const since = new Date()
    const { status, body } = await call("/api/mail/calendar/events", { body: form() })
    expect(status).toBe(201)
    expect(body.invitations).toEqual({ sent: 2, error: null })
    expect(body.organizer.me).toBe(true)
    eventId = body.id
    uid = body.uid
    expect(await queuedTo(since)).toEqual([ada, grace])

    const sent = await lastSent()
    expect(sent.subject).toBe("Invitation: Planning")
    expect(sent.method.toUpperCase()).toBe("REQUEST")
    expect(sent.calendar).toContain("METHOD:REQUEST")
    expect(sent.calendar).toContain("BEGIN:VTIMEZONE")
    expect(sent.calendar).not.toContain("BEGIN:VALARM")
    expect(sent.calendar).toContain("ORGANIZER:mailto:")
    // the stored copy keeps the reminder the invitation left out
    expect((await stored(uid))?.master?.alarms).toEqual([10])
  })

  test("an attendee's answer is recorded on their line", async () => {
    await arrive(replyFrom(ada, "ACCEPTED"), "REPLY", ada)
    expect(await answers()).toEqual({ [ada]: "ACCEPTED", [grace]: "NEEDS-ACTION" })
  })

  test("an answer is only ever the sender's own, and only from someone invited", async () => {
    // authenticated as ada, answering for grace
    await arrive(replyFrom(grace, "DECLINED"), "REPLY", ada)
    // not invited at all
    await arrive(replyFrom("mallory@evil.example", "ACCEPTED"), "REPLY", "mallory@evil.example")
    // grace's address in From, which nothing vouches for
    await arrive(replyFrom(grace, "DECLINED"), "REPLY", null, grace)
    // a status that is not one
    await arrive(replyFrom(grace, "OWNED"), "REPLY", grace)
    expect(await answers()).toEqual({ [ada]: "ACCEPTED", [grace]: "NEEDS-ACTION" })
  })

  test("renaming it tells nobody and keeps the answers; moving it asks everyone again", async () => {
    let since = new Date()
    const renamed = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: form({ summary: "Planning (Q1)" }),
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.invitations.sent).toBe(0)
    expect(await queuedTo(since)).toEqual([])
    expect((await answers())[ada]).toBe("ACCEPTED")

    since = new Date()
    const moved = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: form({ summary: "Planning (Q1)", start: "2026-12-08T10:00", end: "2026-12-08T11:00" }),
    })
    expect(moved.body.invitations.sent).toBe(2)
    expect(await queuedTo(since)).toEqual([ada, grace])
    expect((await lastSent()).subject).toBe("Updated invitation: Planning (Q1)")
    expect(await answers()).toEqual({ [ada]: "NEEDS-ACTION", [grace]: "NEEDS-ACTION" })

    // an answer to the version that no longer exists is not recorded against the new one
    await arrive(replyFrom(ada, "ACCEPTED", 0), "REPLY", ada)
    expect((await answers())[ada]).toBe("NEEDS-ACTION")
    await arrive(replyFrom(ada, "ACCEPTED", 1), "REPLY", ada)
    expect((await answers())[ada]).toBe("ACCEPTED")
  })

  test("taking someone off cancels it for them alone; deleting it cancels the rest", async () => {
    let since = new Date()
    const trimmed = await call(`/api/mail/calendar/events/${eventId}`, {
      method: "PATCH",
      body: form({
        summary: "Planning (Q1)",
        start: "2026-12-08T10:00",
        end: "2026-12-08T11:00",
        attendees: [{ email: ada, name: "Ada" }],
      }),
    })
    expect(trimmed.status).toBe(200)
    expect(await queuedTo(since)).toEqual([grace])
    let sent = await lastSent()
    expect(sent.subject).toBe("Cancelled: Planning (Q1)")
    expect(sent.calendar).toContain("METHOD:CANCEL")
    expect(sent.calendar).toContain("STATUS:CANCELLED")
    expect(sent.calendar).not.toContain(ada)

    since = new Date()
    const removed = await call(`/api/mail/calendar/events/${eventId}`, { method: "DELETE" })
    expect(removed.body.invitations.sent).toBe(1)
    expect(await queuedTo(since)).toEqual([ada])
    sent = await lastSent()
    expect(sent.calendar).toContain("METHOD:CANCEL")
    expect(await stored(uid)).toBeNull()
  })
})

describe("mail that is authentic and still not entitled", () => {
  const uid = `standing-${suffix}@elsewhere.example`
  const etagOf = async (which = uid) => (await objectsByUid(address.id, which))[0]?.etag
  const accept = async (calendar: string) => {
    const id = await inbox(invitationMail(calendar, "REQUEST"))
    return call(`/api/mail/messages/${id}/invitation`, { body: { action: "accept" } })
  }

  test("a cancellation that tells somebody else is not this mailbox's", async () => {
    expect((await accept(request(uid, { sequence: 3 }))).status).toBe(200)
    const before = await etagOf()
    // the organizer took Ada off; Ada sends the signed message on to everyone else
    const removal = request(uid, { sequence: 4 })
      .replace("METHOD:REQUEST", "METHOD:CANCEL")
      .split("\r\n")
      .filter((line) => !line.includes(`mailto:${me}`))
      .join("\r\n")
    expect(removal).toContain("ada@elsewhere.example")
    await arrive(removal, "CANCEL", boss)
    expect(await etagOf()).toBe(before)
    expect((await stored(uid))?.master?.status).not.toBe("CANCELLED")
  })

  test("nor is one about a version older than the one held", async () => {
    const before = await etagOf()
    const old = request(uid, { sequence: 2 }).replace("METHOD:REQUEST", "METHOD:CANCEL")
    await arrive(old, "CANCEL", boss)
    expect(await etagOf()).toBe(before)
  })

  test("an update cannot hand the event to a new organizer", async () => {
    const before = await etagOf()
    // the stored organizer, authenticated, naming this mailbox as the organizer
    // and three strangers as its guests
    const planted = request(uid, {
      sequence: 5,
      extra: [
        "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:stranger1@victims.example",
        "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:stranger2@victims.example",
      ],
    }).replace(`ORGANIZER;CN=The Boss:mailto:${boss}`, `ORGANIZER;CN=Box:mailto:${me}`)
    await arrive(planted, "REQUEST", boss)
    expect(await etagOf()).toBe(before)
    const dropped = request(uid, { sequence: 5 })
      .split("\r\n")
      .filter((line) => !line.startsWith("ORGANIZER"))
      .join("\r\n")
    await arrive(dropped, "REQUEST", boss)
    expect(await etagOf()).toBe(before)
    expect((await stored(uid))?.master?.organizer?.email).toBe(boss)
  })

  test("an update that no longer invites this mailbox does not replace its copy", async () => {
    const before = await etagOf()
    const others = request(uid, { sequence: 6 })
      .split("\r\n")
      .filter((line) => !line.includes(`mailto:${me}`))
      .join("\r\n")
    await arrive(others, "REQUEST", boss)
    expect(await etagOf()).toBe(before)
  })

  test("a cancelled event does not come back by the request it superseded", async () => {
    const cancel = request(uid, { sequence: 7 }).replace("METHOD:REQUEST", "METHOD:CANCEL")
    await arrive(cancel, "CANCEL", boss)
    const cancelled = await stored(uid)
    expect(cancelled?.master?.status).toBe("CANCELLED")
    // the cancellation's own sequence is on the copy now
    expect(cancelled?.master?.sequence).toBe(7)
    const before = await etagOf()
    // the original request, replayed, and one claiming the cancellation's own number
    await arrive(request(uid, { sequence: 3 }), "REQUEST", boss)
    await arrive(request(uid, { sequence: 7 }), "REQUEST", boss)
    expect(await etagOf()).toBe(before)
    // a newer one is the organizer changing their mind
    await arrive(request(uid, { sequence: 8 }), "REQUEST", boss)
    expect((await stored(uid))?.master?.status).toBe("CONFIRMED")
  })

  test("an older invitation cannot be accepted over the copy on the calendar", async () => {
    const since = new Date()
    const before = await etagOf()
    const stale = await accept(request(uid, { sequence: 1, start: "20270101T150000Z" }))
    expect(stale.status).toBe(400)
    expect(await etagOf()).toBe(before)
    // and no answer went to anyone about it
    expect(await queuedTo(since)).toEqual([])
    const id = await inbox(invitationMail(request(uid, { sequence: 1 }), "REQUEST"))
    expect((await call(`/api/mail/messages/${id}`)).body.invitation.actions).toEqual([])
  })

  test("a message that only knows a UID cannot replace or remove an event organized here", async () => {
    const made = await call("/api/mail/calendar/events", {
      body: {
        summary: "Mine",
        start: "2026-12-09T10:00",
        end: "2026-12-09T11:00",
        timezone: "America/New_York",
        attendees: [{ email: "ada@elsewhere.example" }],
        notify: false,
      },
    })
    expect(made.status).toBe(201)
    const own = made.body.uid as string
    const before = await etagOf(own)

    // a guest knows the UID; so does anyone the invitation was forwarded to
    const forged = request(own, { sequence: 99 })
    const cancel = forged.replace("METHOD:REQUEST", "METHOD:CANCEL")
    await arrive(forged, "REQUEST", boss)
    await arrive(cancel, "CANCEL", boss)
    expect(await etagOf(own)).toBe(before)

    for (const [calendar, method] of [
      [forged, "REQUEST"],
      [cancel, "CANCEL"],
    ] as const) {
      const id = await inbox(invitationMail(calendar, method))
      const shown = await call(`/api/mail/messages/${id}`)
      expect(shown.body.invitation.actions).toEqual([])
      for (const action of ["accept", "add", "remove"]) {
        const res = await call(`/api/mail/messages/${id}/invitation`, { body: { action } })
        expect(res.status).toBe(400)
      }
    }
    expect(await etagOf(own)).toBe(before)
    await call(`/api/mail/calendar/events/${made.body.id}?notify=false`, { method: "DELETE" })
  })

  test("an invitation the calendar could not hold is refused before it is answered", async () => {
    const since = new Date()
    const bad = `unfileable-${suffix}@elsewhere.example`
    // a message may leave a start out of one component; nothing stored may
    const calendar = request(bad).replace(
      "END:VEVENT",
      [
        "END:VEVENT",
        "BEGIN:VEVENT",
        `UID:${bad}`,
        "DTSTAMP:20261120T101500Z",
        "RECURRENCE-ID:20261208T150000Z",
        `ORGANIZER;CN=The Boss:mailto:${boss}`,
        `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${me}`,
        "SUMMARY:No start at all",
        "END:VEVENT",
      ].join("\r\n"),
    )
    const res = await accept(calendar)
    expect(res.status).toBe(400)
    expect(await stored(bad)).toBeNull()
    expect(await queuedTo(since)).toEqual([])
  })
})

describe("a calendar part written to hurt", () => {
  const opened = async (calendar: string) => {
    const id = await inbox(invitationMail(calendar, "REQUEST"))
    const started = performance.now()
    const res = await call(`/api/mail/messages/${id}`)
    return { ...res, ms: performance.now() - started }
  }
  const nums = (n: number) => Array.from({ length: n }, (_, i) => i).join(",")
  const everySecond = `FREQ=YEARLY;BYDAY=SU,MO,TU,WE,TH,FR,SA;BYHOUR=${nums(24)};BYMINUTE=${nums(60)};BYSECOND=${nums(60)}`

  test("a duration no date survives does not stop the message opening", async () => {
    const uid = `forever-${suffix}@elsewhere.example`
    const calendar = request(uid)
      .split("\r\n")
      .filter((line) => !line.startsWith("DTEND"))
      .join("\r\n")
      .replace("STATUS:CONFIRMED", "STATUS:CONFIRMED\r\nDURATION:P99999999999W")
    const res = await opened(calendar)
    expect(res.status).toBe(200)
    expect(res.body.invitation).toMatchObject({
      start: "2026-12-01T15:00:00.000Z",
      end: "2026-12-01T15:00:00.000Z",
    })
    // and filed, it does not poison every later listing of the calendar
    const id = await inbox(invitationMail(calendar, "REQUEST"))
    const accepted = await call(`/api/mail/messages/${id}/invitation`, {
      body: { action: "accept" },
    })
    expect(accepted.status).toBe(200)
    const listed = await call("/api/mail/calendar/events?start=2026-11-01&end=2027-11-01")
    expect(listed.status).toBe(200)
    expect(listed.body.data.some((e: any) => e.uid === uid)).toBe(true)
  })

  test("a time zone defined to be expensive is not walked", async () => {
    const uid = `zone-${suffix}@elsewhere.example`
    const blocks = Array.from({ length: 64 }, () =>
      [
        "BEGIN:STANDARD",
        "DTSTART:19700101T000000",
        "TZOFFSETFROM:+0000",
        "TZOFFSETTO:+0100",
        `RRULE:${everySecond}`,
        "END:STANDARD",
      ].join("\r\n"),
    ).join("\r\n")
    const overrides = Array.from({ length: 1500 }, (_, i) =>
      [
        "BEGIN:VEVENT",
        `UID:${uid}`,
        "DTSTAMP:20261120T101500Z",
        `RECURRENCE-ID;TZID=X-Custom:2027${String((i % 12) + 1).padStart(2, "0")}${String((i % 28) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}0000`,
        `DTSTART;TZID=X-Custom:20270101T${String(i % 24).padStart(2, "0")}0000`,
        `ORGANIZER:mailto:${boss}`,
        `ATTENDEE:mailto:${me}`,
        "END:VEVENT",
      ].join("\r\n"),
    ).join("\r\n")
    const calendar = request(uid)
      .replace(
        "BEGIN:VEVENT",
        `BEGIN:VTIMEZONE\r\nTZID:X-Custom\r\n${blocks}\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT`,
      )
      .replace("DTSTART:20261201T150000Z", "DTSTART;TZID=X-Custom:20261201T150000")
      .replace("DTEND:20261201T160000Z", "DTEND;TZID=X-Custom:20261201T160000")
      .replace("END:VCALENDAR", `${overrides}\r\nEND:VCALENDAR`)
    const res = await opened(calendar)
    expect(res.status).toBe(200)
    // measured in hours before the rule's shape was checked
    expect(res.ms).toBeLessThan(3_000)
    const started = performance.now()
    await arrive(calendar, "REQUEST", boss)
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  test("a line of a hundred thousand parameters is not read at all", async () => {
    const uid = `params-${suffix}@elsewhere.example`
    const calendar = request(uid, { extra: [`X-PAD${";A=1".repeat(100_000)}:v`] })
    const res = await opened(calendar)
    expect(res.status).toBe(200)
    expect(res.body.invitation).toBeNull()
    expect(res.ms).toBeLessThan(3_000)
  })

  test("a rule that names every second of every day is one occurrence", async () => {
    const uid = `rule-${suffix}@elsewhere.example`
    const calendar = request(uid, { extra: [`RRULE:${everySecond};COUNT=10000000;BYSETPOS=1`] })
    const res = await opened(calendar)
    expect(res.status).toBe(200)
    expect(res.ms).toBeLessThan(3_000)
    const id = await inbox(invitationMail(calendar, "REQUEST"))
    const started = performance.now()
    const accepted = await call(`/api/mail/messages/${id}/invitation`, {
      body: { action: "accept" },
    })
    expect(accepted.status).toBe(200)
    const listed = await call("/api/mail/calendar/events?start=2026-11-01&end=2027-11-01")
    expect(performance.now() - started).toBeLessThan(3_000)
    expect(listed.body.data.filter((e: any) => e.uid === uid)).toHaveLength(1)
  })
})
