import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { MAX_MAILBOX_BYTES, purgeTombstones, TOMBSTONE_DAYS } from "../src/calendars/index.ts"
import {
  CALDAV,
  CS,
  child,
  children,
  DAV,
  ICAL,
  parseXml,
  type XmlNode,
} from "../src/dav/xml/index.ts"
import { db } from "../src/db/index.ts"

/**
 * CalDAV, end to end through `buildFetch` — the path a phone's request takes,
 * so `checkOrigin`, the dispatch ahead of the router, and the Basic-auth funnel
 * are all in the loop.
 *
 * The request bodies are written out by hand, with the prefixes real clients
 * use, rather than built with this codebase's serialiser: a body the server's
 * own writer produced can only ever contain what the server's own reader
 * expects.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `cal-${suffix}.invalid`
const password = "correct horse battery staple"
const otherPassword = "another horse battery staple"
const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`
const app = buildFetch(null)

let userId = ""
let addressId = ""
let otherId = ""
const me = `box@${zone}`
const them = `other@${zone}`

const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`

const dav = (
  method: string,
  path: string,
  init: { body?: string; headers?: Record<string, string>; as?: [string, string] | null } = {},
) => {
  const [user, pass] = init.as === undefined ? [me, password] : (init.as ?? ["", ""])
  const req = new Request(`http://corsair.test${path}`, {
    method,
    body: init.body,
    headers: {
      ...(init.as === null ? {} : { authorization: basic(user, pass) }),
      ...(init.body && !init.headers?.["content-type"]
        ? { "content-type": "application/xml; charset=utf-8" }
        : {}),
      ...init.headers,
    },
  })
  ;(req as { peerIp?: string }).peerIp = ip
  return app(req)
}

const xmlOf = async (res: Response): Promise<XmlNode> => parseXml(await res.text())
const responses = (doc: XmlNode) => children(doc, DAV, "response")
const hrefOf = (response: XmlNode) => child(response, DAV, "href")?.text ?? ""

/** The value of a property that came back 200, or undefined. */
const prop = (response: XmlNode, ns: string, name: string): XmlNode | undefined => {
  for (const ps of children(response, DAV, "propstat")) {
    if (!child(ps, DAV, "status")?.text.includes(" 200 ")) continue
    const found = child(child(ps, DAV, "prop"), ns, name)
    if (found) return found
  }
  return undefined
}

const home = () => `/dav/calendars/${addressId}/`
const cal = (slug = "default") => `${home()}${slug}/`

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`

const eventIcs = (uid: string, ...lines: string[]) =>
  ics(
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example Corp.//CalDAV Client//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261101T000000Z",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
  )

const putIcs = (path: string, body: string, headers: Record<string, string> = {}) =>
  dav("PUT", path, {
    body,
    headers: { "content-type": "text/calendar; charset=utf-8", ...headers },
  })

const timeRange = (
  start: string,
  end: string,
  kind = "VEVENT",
  extra = "",
) => `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="${kind}">
        ${start ? `<C:time-range start="${start}" end="${end}"/>` : ""}
        ${extra}
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`

const names = async (res: Response) =>
  responses(await xmlOf(res))
    .map((r) => decodeURIComponent(hrefOf(r).split("/").pop() ?? ""))
    .sort()

beforeAll(async () => {
  userId = (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Cal', $2) RETURNING id`,
    values: [`cal-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id
  const domain = (await db().one<{ id: string }>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=cal', 'active') RETURNING id`,
    values: [userId, zone],
  }))!
  addressId = (
    await createAddress({ domainId: domain.id, localPart: "box", type: "standard", password })
  ).address.id
  otherId = (
    await createAddress({
      domainId: domain.id,
      localPart: "other",
      type: "standard",
      password: otherPassword,
    })
  ).address.id
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [userId] })
  await db().execute({ text: "DELETE FROM auth_failures WHERE ip = $1", values: [ip] })
  await db().execute({ text: "DELETE FROM bans WHERE ip = $1", values: [ip] })
})

describe("discovery", () => {
  test("OPTIONS advertises calendar-access without credentials", async () => {
    const res = await dav("OPTIONS", "/dav/", { as: null })
    expect(res.status).toBe(200)
    expect(res.headers.get("dav")).toContain("calendar-access")
    expect(res.headers.get("dav")).toContain("addressbook")
    expect(res.headers.get("allow")).toContain("MKCALENDAR")
  })

  test("the iOS / macOS chain: well-known → principal → home → calendar", async () => {
    const wellKnown = await dav("PROPFIND", "/.well-known/caldav", { as: null })
    expect(wellKnown.status).toBe(301)
    expect(wellKnown.headers.get("location")).toBe("/dav/")

    const root = await dav("PROPFIND", "/dav/", {
      headers: { depth: "0" },
      body: `<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-principal/><A:principal-URL/></A:prop></A:propfind>`,
    })
    expect(root.status).toBe(207)
    const principal = child(
      prop(responses(await xmlOf(root))[0]!, DAV, "current-user-principal"),
      DAV,
      "href",
    )?.text
    expect(principal).toBe(`/dav/principals/${addressId}/`)

    const who = await dav("PROPFIND", principal!, {
      headers: { depth: "0" },
      body: `<A:propfind xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav" xmlns:C="http://calendarserver.org/ns/">
        <A:prop><B:calendar-home-set/><B:calendar-user-address-set/><C:email-address-set/><B:schedule-inbox-URL/></A:prop>
      </A:propfind>`,
    })
    const whoDoc = responses(await xmlOf(who))[0]!
    expect(child(prop(whoDoc, CALDAV, "calendar-home-set"), DAV, "href")?.text).toBe(home())
    expect(child(prop(whoDoc, CALDAV, "calendar-user-address-set"), DAV, "href")?.text).toBe(
      `mailto:${me}`,
    )
    // no scheduling here, and saying so is what makes a client mail its own invitations
    expect(prop(whoDoc, CALDAV, "schedule-inbox-URL")).toBeUndefined()

    const listing = await dav("PROPFIND", home(), {
      headers: { depth: "1" },
      body: `<A:propfind xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav" xmlns:D="http://apple.com/ns/ical/" xmlns:C="http://calendarserver.org/ns/">
        <A:prop><A:resourcetype/><A:displayname/><B:supported-calendar-component-set/><D:calendar-color/><C:getctag/><A:sync-token/><A:current-user-privilege-set/></A:prop>
      </A:propfind>`,
    })
    const found = responses(await xmlOf(listing))
    expect(found.map(hrefOf)).toEqual([home(), cal()])
    const calendar = found[1]!
    expect(child(prop(calendar, DAV, "resourcetype"), CALDAV, "calendar")).toBeDefined()
    expect(prop(calendar, DAV, "displayname")?.text).toBe("Calendar")
    expect(
      children(prop(calendar, CALDAV, "supported-calendar-component-set"), CALDAV, "comp").map(
        (c) => c.attrs.name,
      ),
    ).toEqual(["VEVENT", "VTODO"])
    expect(prop(calendar, CS, "getctag")?.text).toMatch(/^urn:corsair:sync:/)
  })

  test("a PROPFIND at the server root finds the principal too", async () => {
    const res = await dav("PROPFIND", "/", {
      headers: { depth: "0" },
      body: `<propfind xmlns="DAV:"><prop><current-user-principal/></prop></propfind>`,
    })
    expect(res.status).toBe(207)
  })

  test("credentials are required, and another mailbox's tree is not found", async () => {
    expect((await dav("PROPFIND", home(), { as: null })).status).toBe(401)
    expect((await dav("PROPFIND", home(), { as: [me, "wrong"] })).status).toBe(401)
    expect((await dav("PROPFIND", `/dav/calendars/${otherId}/`)).status).toBe(404)
    expect((await dav("PROPFIND", `/dav/calendars/${otherId}/default/`)).status).toBe(404)
    expect(
      (
        await putIcs(
          `/dav/calendars/${otherId}/default/x.ics`,
          eventIcs("x", "DTSTART:20261123T090000Z"),
        )
      ).status,
    ).toBe(404)
  })

  test("a cross-site browser write is refused before it reaches DAV", async () => {
    const res = await dav("PUT", `${cal()}csrf.ics`, {
      body: eventIcs("csrf", "DTSTART:20261123T090000Z"),
      headers: { "content-type": "text/calendar", origin: "https://evil.example" },
    })
    expect(res.status).toBe(403)
    expect((await dav("GET", `${cal()}csrf.ics`)).status).toBe(404)
  })
})

describe("calendars", () => {
  test("MKCALENDAR makes one with the properties it names", async () => {
    const res = await dav("MKCALENDAR", cal("work"), {
      body: `<?xml version="1.0" encoding="utf-8" ?>
      <C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/">
        <D:set><D:prop>
          <D:displayname>Work &amp; travel</D:displayname>
          <C:calendar-description>Day job</C:calendar-description>
          <I:calendar-color>#FF2968FF</I:calendar-color>
          <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
        </D:prop></D:set>
      </C:mkcalendar>`,
    })
    expect(res.status).toBe(201)

    const listing = await dav("PROPFIND", cal("work"), {
      headers: { depth: "0" },
      body: `<propfind xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/"><prop><displayname/><C:calendar-description/><I:calendar-color/><C:supported-calendar-component-set/></prop></propfind>`,
    })
    const calendar = responses(await xmlOf(listing))[0]!
    expect(prop(calendar, DAV, "displayname")?.text).toBe("Work & travel")
    expect(prop(calendar, CALDAV, "calendar-description")?.text).toBe("Day job")
    expect(prop(calendar, ICAL, "calendar-color")?.text).toBe("#FF2968FF")
    expect(
      children(prop(calendar, CALDAV, "supported-calendar-component-set"), CALDAV, "comp").map(
        (c) => c.attrs.name,
      ),
    ).toEqual(["VEVENT"])

    // the same name again is not a second calendar
    expect((await dav("MKCALENDAR", cal("work"))).status).toBe(405)
    // and a calendar cannot hold another one
    expect((await dav("MKCALENDAR", `${cal("work")}nested/`)).status).toBe(403)
  })

  test("the extended MKCOL some clients send works, and only for a calendar", async () => {
    const body = (type: string) =>
      `<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:resourcetype><D:collection/>${type}</D:resourcetype><D:displayname>Tasks</D:displayname></D:prop></D:set></D:mkcol>`
    expect((await dav("MKCOL", cal("plain"), { body: body("") })).status).toBe(403)
    expect((await dav("MKCOL", cal("tasks"), { body: body("<C:calendar/>") })).status).toBe(201)
    expect((await dav("MKCOL", `/dav/addressbooks/${addressId}/second/`)).status).toBe(403)
  })

  test("a calendar that only takes events refuses a task", async () => {
    const todo = ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTODO",
      "UID:todo-1",
      "SUMMARY:Buy milk",
      "END:VTODO",
      "END:VCALENDAR",
    )
    const refused = await putIcs(`${cal("work")}todo-1.ics`, todo)
    expect(refused.status).toBe(403)
    expect(await refused.text()).toContain("supported-calendar-component")
    expect((await putIcs(`${cal("tasks")}todo-1.ics`, todo)).status).toBe(201)
  })

  test("PROPPATCH renames and recolours, all or nothing", async () => {
    const patch = (inner: string) =>
      dav("PROPPATCH", cal("work"), {
        body: `<D:propertyupdate xmlns:D="DAV:" xmlns:I="http://apple.com/ns/ical/" xmlns:X="urn:x-unknown"><D:set><D:prop>${inner}</D:prop></D:set></D:propertyupdate>`,
      })
    const ok = await patch(
      `<D:displayname>Office</D:displayname><I:calendar-color>#00AA00</I:calendar-color><I:calendar-order>3</I:calendar-order>`,
    )
    expect(ok.status).toBe(207)
    expect(await ok.text()).toContain(" 200 ")

    const mixed = await patch(`<D:displayname>Nope</D:displayname><X:mystery>1</X:mystery>`)
    const text = await mixed.text()
    expect(text).toContain(" 403 ")
    expect(text).toContain(" 424 ")

    const after = await dav("PROPFIND", cal("work"), {
      headers: { depth: "0" },
      body: `<propfind xmlns="DAV:" xmlns:I="http://apple.com/ns/ical/"><prop><displayname/><I:calendar-color/><I:calendar-order/></prop></propfind>`,
    })
    const calendar = responses(await xmlOf(after))[0]!
    expect(prop(calendar, DAV, "displayname")?.text).toBe("Office")
    expect(prop(calendar, ICAL, "calendar-color")?.text).toBe("#00AA00")
    expect(prop(calendar, ICAL, "calendar-order")?.text).toBe("3")
  })

  test("DELETE removes a calendar and everything in it", async () => {
    expect((await dav("MKCALENDAR", cal("scratch"))).status).toBe(201)
    expect(
      (await putIcs(`${cal("scratch")}a.ics`, eventIcs("scratch-a", "DTSTART:20261123T090000Z")))
        .status,
    ).toBe(201)
    expect((await dav("DELETE", cal("scratch"))).status).toBe(204)
    expect((await dav("PROPFIND", cal("scratch"))).status).toBe(404)
    expect((await dav("GET", `${cal("scratch")}a.ics`)).status).toBe(404)
  })
})

describe("objects", () => {
  const body = eventIcs(
    "meeting-1",
    "DTSTART;TZID=America/New_York:20261123T090000",
    "DTEND;TZID=America/New_York:20261123T100000",
    "SUMMARY:Planning für Q1",
    "X-VENDOR-THING;X-PARAM=keep:exactly as written",
  )

  test("what was PUT is what GET returns, byte for byte", async () => {
    const created = await putIcs(`${cal()}meeting-1.ics`, body, { "if-none-match": "*" })
    expect(created.status).toBe(201)
    const etag = created.headers.get("etag")!
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/)

    const got = await dav("GET", `${cal()}meeting-1.ics`)
    expect(got.status).toBe(200)
    expect(got.headers.get("content-type")).toContain("text/calendar")
    expect(got.headers.get("content-type")).toContain("component=VEVENT")
    expect(got.headers.get("etag")).toBe(etag)
    expect(await got.text()).toBe(body)

    expect(
      (await dav("GET", `${cal()}meeting-1.ics`, { headers: { "if-none-match": etag } })).status,
    ).toBe(304)
    expect((await dav("HEAD", `${cal()}meeting-1.ics`)).status).toBe(200)
  })

  test("preconditions are honoured", async () => {
    expect((await putIcs(`${cal()}meeting-1.ics`, body, { "if-none-match": "*" })).status).toBe(412)
    expect((await putIcs(`${cal()}meeting-1.ics`, body, { "if-match": '"stale"' })).status).toBe(
      412,
    )
    const current = (await dav("HEAD", `${cal()}meeting-1.ics`)).headers.get("etag")!
    const changed = body.replace("Planning für Q1", "Planning für Q2")
    const updated = await putIcs(`${cal()}meeting-1.ics`, changed, { "if-match": current })
    expect(updated.status).toBe(204)
    expect(updated.headers.get("etag")).not.toBe(current)
    expect(
      (await dav("DELETE", `${cal()}meeting-1.ics`, { headers: { "if-match": current } })).status,
    ).toBe(412)
  })

  test("what is not one calendar object is refused, by name", async () => {
    const refused = async (text: string, headers: Record<string, string> = {}) => {
      const res = await putIcs(`${cal()}bad.ics`, text, headers)
      return `${res.status} ${(await res.text()).match(/<cal:([a-z-]+)/)?.[1] ?? ""}`
    }
    expect(await refused("hello")).toBe("403 valid-calendar-data")
    expect(await refused(eventIcs("no-start", "SUMMARY:nothing"))).toBe("403 valid-calendar-data")
    expect(
      await refused(
        ics(
          "BEGIN:VCALENDAR",
          "BEGIN:VEVENT",
          "UID:a",
          "DTSTART:20261123T090000Z",
          "END:VEVENT",
          "BEGIN:VEVENT",
          "UID:b",
          "DTSTART:20261123T090000Z",
          "END:VEVENT",
          "END:VCALENDAR",
        ),
      ),
    ).toBe("403 valid-calendar-data")
    expect(
      await refused(
        eventIcs("big", "DTSTART:20261123T090000Z", `X-PAD:${"a".repeat(1024 * 1024)}`),
      ),
    ).toBe("403 max-resource-size")
    expect(await refused(body, { "content-type": "text/vcard" })).toBe(
      "403 supported-calendar-data",
    )
    expect((await dav("GET", `${cal()}bad.ics`)).status).toBe(404)
  })

  test("a UID already in the calendar under another name is a conflict that names it", async () => {
    const res = await putIcs(`${cal()}copy.ics`, body)
    expect(res.status).toBe(403)
    const text = await res.text()
    expect(text).toContain("no-uid-conflict")
    expect(text).toContain("meeting-1.ics")
    // the same UID in a different calendar is fine: the rule is per calendar
    expect((await putIcs(`${cal("work")}meeting-1.ics`, body)).status).toBe(201)
  })

  test("a client's resource name survives, colon and all", async () => {
    const name = "20261123T120000Z-ABC:DEF.ics"
    const path = `${cal()}${encodeURIComponent(name)}`
    expect((await putIcs(path, eventIcs("odd-name", "DTSTART:20261123T120000Z"))).status).toBe(201)
    const listing = await dav("PROPFIND", cal(), {
      headers: { depth: "1" },
      body: `<propfind xmlns="DAV:"><prop><getetag/></prop></propfind>`,
    })
    expect(await names(listing)).toContain(name)
    expect((await dav("DELETE", path)).status).toBe(204)
  })
})

describe("calendar-query", () => {
  beforeAll(async () => {
    await putIcs(
      `${cal()}weekly.ics`,
      eventIcs(
        "weekly",
        "DTSTART;TZID=Europe/London:20200106T100000",
        "DTEND;TZID=Europe/London:20200106T110000",
        "RRULE:FREQ=WEEKLY",
        "SUMMARY:Weekly sync",
      ),
    )
    await putIcs(
      `${cal()}ended.ics`,
      eventIcs(
        "ended",
        "DTSTART:20200101T090000Z",
        "RRULE:FREQ=DAILY;COUNT=10",
        "SUMMARY:Old series",
      ),
    )
    await putIcs(
      `${cal()}december.ics`,
      eventIcs(
        "december",
        "DTSTART;VALUE=DATE:20261224",
        "DTEND;VALUE=DATE:20261227",
        "SUMMARY:Holiday",
      ),
    )
    await putIcs(
      `${cal()}alarmed.ics`,
      eventIcs(
        "alarmed",
        "DTSTART:20270301T090000Z",
        "SUMMARY:Dentist",
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT15M",
        "END:VALARM",
      ),
    )
    await putIcs(
      `${cal()}todo.ics`,
      ics(
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VTODO",
        "UID:todo",
        "SUMMARY:File taxes",
        "END:VTODO",
        "END:VCALENDAR",
      ),
    )
  })

  test("a time range finds a recurring event that started years ago, and nothing that ended", async () => {
    const res = await dav("REPORT", cal(), {
      headers: { depth: "1" },
      body: timeRange("20261201T000000Z", "20270101T000000Z"),
    })
    expect(res.status).toBe(207)
    const doc = await xmlOf(res)
    expect(
      responses(doc)
        .map((r) => hrefOf(r).split("/").pop())
        .sort(),
    ).toEqual(["december.ics", "weekly.ics"])
    const data = prop(responses(doc)[0]!, CALDAV, "calendar-data")?.text ?? ""
    expect(data.startsWith("BEGIN:VCALENDAR")).toBe(true)
  })

  test("a range that falls between two occurrences is empty", async () => {
    // 2026-12-08 is a Tuesday; the series is on Mondays
    const res = await dav("REPORT", cal(), {
      headers: { depth: "1" },
      body: timeRange("20261208T000000Z", "20261209T000000Z"),
    })
    expect(await names(res)).toEqual([])
  })

  test("a kind filter separates events from tasks", async () => {
    const events = await dav("REPORT", cal(), { headers: { depth: "1" }, body: timeRange("", "") })
    expect(await names(events)).toEqual([
      "alarmed.ics",
      "december.ics",
      "ended.ics",
      "meeting-1.ics",
      "weekly.ics",
    ])
    const todos = await dav("REPORT", cal(), {
      headers: { depth: "1" },
      body: timeRange("", "", "VTODO"),
    })
    expect(await names(todos)).toEqual(["todo.ics"])
  })

  test("property and nested-component filters", async () => {
    const by = async (extra: string) =>
      names(
        await dav("REPORT", cal(), {
          headers: { depth: "1" },
          body: timeRange("", "", "VEVENT", extra),
        }),
      )
    expect(
      await by(
        `<C:prop-filter name="SUMMARY"><C:text-match>dentist</C:text-match></C:prop-filter>`,
      ),
    ).toEqual(["alarmed.ics"])
    expect(
      await by(
        `<C:prop-filter name="UID"><C:text-match collation="i;octet" match-type="equals">weekly</C:text-match></C:prop-filter>`,
      ),
    ).toEqual(["weekly.ics"])
    expect(await by(`<C:prop-filter name="RRULE"><C:is-not-defined/></C:prop-filter>`)).toEqual([
      "alarmed.ics",
      "december.ics",
      "meeting-1.ics",
    ])
    expect(await by(`<C:comp-filter name="VALARM"/>`)).toEqual(["alarmed.ics"])
  })

  test("a filter this server cannot evaluate is refused, not guessed at", async () => {
    const res = await dav("REPORT", cal(), {
      headers: { depth: "1" },
      body: timeRange(
        "",
        "",
        "VEVENT",
        `<C:prop-filter name="ATTENDEE"><C:param-filter name="PARTSTAT"><C:text-match>NEEDS-ACTION</C:text-match></C:param-filter></C:prop-filter>`,
      ),
    })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain("supported-filter")
  })

  test("multiget returns what is there and a 404 for what is not", async () => {
    const res = await dav("REPORT", cal(), {
      headers: { depth: "1" },
      body: `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
        <D:prop><D:getetag/><C:calendar-data/></D:prop>
        <D:href>${cal()}weekly.ics</D:href>
        <D:href>http://corsair.test${cal()}todo.ics</D:href>
        <D:href>${cal()}gone.ics</D:href>
        <D:href>/dav/calendars/${otherId}/default/weekly.ics</D:href>
      </C:calendar-multiget>`,
    })
    const found = responses(await xmlOf(res))
    expect(found.length).toBe(4)
    expect(prop(found[0]!, CALDAV, "calendar-data")?.text).toContain("UID:weekly")
    expect(prop(found[1]!, CALDAV, "calendar-data")?.text).toContain("UID:todo")
    expect(child(found[2]!, DAV, "status")?.text).toContain("404")
    expect(child(found[3]!, DAV, "status")?.text).toContain("404")
  })
})

describe("sync-collection", () => {
  const sync = (token: string) =>
    dav("REPORT", cal("work"), {
      headers: { depth: "1" },
      body: `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
    })

  test("an initial sync lists everything; a later one only what changed, deletions included", async () => {
    const first = await xmlOf(await sync(""))
    const token = child(first, DAV, "sync-token")!.text
    expect(responses(first).map((r) => hrefOf(r).split("/").pop())).toEqual(["meeting-1.ics"])

    expect(
      (await putIcs(`${cal("work")}new.ics`, eventIcs("new", "DTSTART:20261130T090000Z"))).status,
    ).toBe(201)
    expect((await dav("DELETE", `${cal("work")}meeting-1.ics`)).status).toBe(204)

    const second = await xmlOf(await sync(token))
    const changes = responses(second).map((r) => [
      hrefOf(r).split("/").pop(),
      child(r, DAV, "status")?.text.includes("404") ? "gone" : "changed",
    ])
    expect(changes.sort()).toEqual([
      ["meeting-1.ics", "gone"],
      ["new.ics", "changed"],
    ])

    const next = child(second, DAV, "sync-token")!.text
    expect(next).not.toBe(token)
    expect(responses(await xmlOf(await sync(next)))).toEqual([])
  })

  test("the ctag moves with every write", async () => {
    const ctag = async () =>
      prop(
        responses(
          await xmlOf(
            await dav("PROPFIND", cal("work"), {
              headers: { depth: "0" },
              body: `<propfind xmlns="DAV:" xmlns:C="http://calendarserver.org/ns/"><prop><C:getctag/></prop></propfind>`,
            }),
          ),
        )[0]!,
        CS,
        "getctag",
      )?.text
    const before = await ctag()
    await putIcs(`${cal("work")}new.ics`, eventIcs("new", "DTSTART:20261130T100000Z"))
    expect(await ctag()).not.toBe(before)
  })

  test("a token that is not this calendar's is refused", async () => {
    for (const token of ["garbage", "urn:corsair:sync:00000000-0000-0000-0000-000000000000:1"]) {
      const res = await sync(token)
      expect(res.status).toBe(403)
      expect(await res.text()).toContain("valid-sync-token")
    }
  })

  test("a deleted name can be written again", async () => {
    expect(
      (
        await putIcs(
          `${cal("work")}meeting-1.ics`,
          eventIcs("meeting-1", "DTSTART:20261123T090000Z"),
        )
      ).status,
    ).toBe(201)
  })
})

describe("the other mailbox", () => {
  test("has its own calendars and sees none of these", async () => {
    const listing = await dav("PROPFIND", `/dav/calendars/${otherId}/`, {
      headers: { depth: "1" },
      as: [them, otherPassword],
      body: `<propfind xmlns="DAV:"><prop><displayname/></prop></propfind>`,
    })
    expect(responses(await xmlOf(listing)).map(hrefOf)).toEqual([
      `/dav/calendars/${otherId}/`,
      `/dav/calendars/${otherId}/default/`,
    ])
    expect((await dav("GET", `${cal()}weekly.ics`, { as: [them, otherPassword] })).status).toBe(404)
  })
})

describe("limits on what one request may cost", () => {
  const multigetOf = (hrefs: string[], data = true) =>
    dav("REPORT", cal(), {
      body: `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
        <D:prop><D:getetag/>${data ? "<C:calendar-data/>" : ""}</D:prop>
        ${hrefs.map((href) => `<D:href>${href}</D:href>`).join("")}
      </C:calendar-multiget>`,
    })

  test("a resource named many times in a multiget is answered once", async () => {
    const uid = `once-${suffix}`
    expect(
      (await putIcs(`${cal()}once.ics`, eventIcs(uid, "DTSTART:20270301T100000Z", "SUMMARY:Once")))
        .status,
    ).toBe(201)
    const res = await multigetOf(Array.from({ length: 500 }, () => `${cal()}once.ics`))
    expect(res.status).toBe(207)
    const text = await res.text()
    expect(text.split("SUMMARY:Once").length - 1).toBe(1)
    expect(responses(parseXml(text))).toHaveLength(1)
  })

  test("a time range left open at one end is answered, not an error", async () => {
    const open = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:time-range start="20270101T000000Z"/>
  </C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`
    const res = await dav("REPORT", cal(), { body: open })
    expect(res.status).toBe(207)
    expect(await names(res)).toContain("once.ics")
    const before = open.replace('start="20270101T000000Z"', 'end="20270101T000000Z"')
    const earlier = await dav("REPORT", cal(), { body: before })
    expect(earlier.status).toBe(207)
    expect(await names(earlier)).not.toContain("once.ics")
  })

  test("a query with more filters than a client has any use for is refused", async () => {
    const filters = Array.from(
      { length: 60 },
      (_, i) => `<C:prop-filter name="X-P${i}"><C:text-match>x</C:text-match></C:prop-filter>`,
    ).join("")
    const res = await dav("REPORT", cal(), { body: timeRange("", "", "VEVENT", filters) })
    expect(res.status).toBe(403)
    expect(await res.text()).toContain("supported-filter")
  })

  test("a tag that is a megabyte of spaces is refused at once", async () => {
    const started = performance.now()
    const res = await dav("PROPFIND", cal(), { body: `<a${" ".repeat(900_000)}b/>` })
    expect(res.status).toBe(400)
    // ten minutes, before the attribute pattern stopped searching ahead
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  test("a calendar's size is kept in step with what is in it", async () => {
    const totals = async () => {
      const row = await db().one<{ bytes: string; held: string }>({
        text: `SELECT c.bytes::text AS bytes,
                      (SELECT coalesce(sum(size), 0) FROM calendar_objects o
                        WHERE o.calendar_id = c.id AND o.deleted_at IS NULL)::text AS held
                 FROM calendars c WHERE c.address_id = $1 AND c.slug = 'default'`,
        values: [addressId],
      })
      return [Number(row!.bytes), Number(row!.held)] as [number, number]
    }
    let [bytes, held] = await totals()
    expect(bytes).toBe(held)
    const path = `${cal()}sized.ics`
    await putIcs(path, eventIcs(`sized-${suffix}`, "DTSTART:20270302T100000Z", "SUMMARY:Small"))
    await putIcs(
      path,
      eventIcs(`sized-${suffix}`, "DTSTART:20270302T100000Z", `SUMMARY:${"Larger ".repeat(200)}`),
    )
    ;[bytes, held] = await totals()
    expect(bytes).toBe(held)
    expect(bytes).toBeGreaterThan(1400)
    const before = bytes
    expect((await dav("DELETE", path)).status).toBe(204)
    ;[bytes, held] = await totals()
    expect(bytes).toBe(held)
    expect(bytes).toBeLessThan(before)
  })

  test("a mailbox that is full takes nothing larger, and can still be trimmed", async () => {
    const path = `${cal()}full.ics`
    const small = eventIcs(`full-${suffix}`, "DTSTART:20270303T100000Z", "SUMMARY:Fits")
    expect((await putIcs(path, small)).status).toBe(201)
    const real = (await db().one<{ bytes: string }>({
      text: "SELECT bytes::text AS bytes FROM calendars WHERE address_id = $1 AND slug = 'default'",
      values: [addressId],
    }))!.bytes
    // as if the mailbox's calendars already held all they may
    await db().execute({
      text: "UPDATE calendars SET bytes = $2 WHERE address_id = $1 AND slug = 'default'",
      values: [addressId, MAX_MAILBOX_BYTES],
    })
    try {
      const more = await putIcs(
        `${cal()}more.ics`,
        eventIcs(`more-${suffix}`, "DTSTART:20270304T100000Z", "SUMMARY:One too many"),
      )
      expect(more.status).toBe(507)
      const grown = eventIcs(
        `full-${suffix}`,
        "DTSTART:20270303T100000Z",
        `SUMMARY:${"x".repeat(500)}`,
      )
      expect((await putIcs(path, grown)).status).toBe(507)
      // the same size or smaller is not growth, and deleting never is
      expect((await putIcs(path, small)).status).toBe(204)
      expect((await dav("DELETE", path)).status).toBe(204)
    } finally {
      await db().execute({
        text: `UPDATE calendars c SET bytes = (
                 SELECT coalesce(sum(size), 0) FROM calendar_objects o
                  WHERE o.calendar_id = c.id AND o.deleted_at IS NULL)
               WHERE c.address_id = $1`,
        values: [addressId],
      })
    }
    expect(Number(real)).toBeGreaterThan(0)
  })

  test("a deletion too old to be remembered sends the client back to the start", async () => {
    const syncOf = (token: string) =>
      dav("REPORT", cal(), {
        body: `<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
      })
    const tokenIn = async (res: Response) => child(await xmlOf(res), DAV, "sync-token")?.text ?? ""

    const path = `${cal()}forgotten.ics`
    await putIcs(
      path,
      eventIcs(`forgotten-${suffix}`, "DTSTART:20270305T100000Z", "SUMMARY:Forgotten"),
    )
    const old = await tokenIn(await syncOf(""))
    expect((await dav("DELETE", path)).status).toBe(204)
    const recent = await tokenIn(await syncOf(old))

    // while the tombstone is kept, the old token is told what went
    const told = await syncOf(old)
    expect(told.status).toBe(207)
    expect(await told.text()).toContain("forgotten.ics")

    // ninety-one days on, the sweep drops it
    const later = new Date(Date.now() + (TOMBSTONE_DAYS + 1) * 86_400_000)
    expect(await purgeTombstones(later)).toBeGreaterThan(0)
    const refused = await syncOf(old)
    expect(refused.status).toBe(403)
    expect(await refused.text()).toContain("valid-sync-token")
    // a client that had already heard is not disturbed
    expect((await syncOf(recent)).status).toBe(207)
    // and starting again works
    const fresh = await syncOf("")
    expect(fresh.status).toBe(207)
    expect(await fresh.text()).not.toContain("forgotten.ics")
  })
})
