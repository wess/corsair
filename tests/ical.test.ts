import { describe, expect, test } from "bun:test"
import {
  boundsOf,
  buildEvent,
  cancelInstance,
  type EventDraft,
  occurrences,
  readObject,
  repeatText,
  reviseEvent,
  setParticipation,
  splitByUid,
} from "../src/ical/event/index.ts"
import {
  all,
  first,
  formatDuration,
  isIcalError,
  parseCalendars,
  parseDuration,
  parseIcal,
  parseTimeValue,
  prop,
  serializeIcal,
  textProp,
  unescapeText,
} from "../src/ical/index.ts"
import {
  UTC,
  utcToWall,
  vtimezoneFor,
  WINDOWS_ZONES,
  wallToUtc,
  zoneFor,
} from "../src/ical/zone/index.ts"

/**
 * The iCalendar core with no database: the parser, time zones, and what an
 * event's occurrences are. Everything calendar-shaped in the server reads
 * through these, so a mistake here is a meeting at the wrong hour everywhere.
 */

const utc = (text: string): number => new Date(`${text}Z`).getTime()
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16)

const ics = (...lines: string[]): string => `${lines.join("\r\n")}\r\n`

const event = (...lines: string[]): string =>
  ics(
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    "UID:one@test",
    "DTSTAMP:20261101T000000Z",
    ...lines,
    "END:VEVENT",
    "END:VCALENDAR",
  )

describe("parser", () => {
  test("unfolds lines and reads parameters, quoted and not", () => {
    const root = parseIcal(
      event(
        'ATTENDEE;CN="Lovelace, Ada";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:ada@ex',
        " ample.com",
        "DTSTART;TZID=Europe/London:20261123T090000",
        "SUMMARY:Planning\\, part 2\\nbring notes",
      ),
    )
    const vevent = root.components[0]!
    const attendee = first(vevent, "ATTENDEE")!
    expect(attendee.params.CN).toEqual(["Lovelace, Ada"])
    expect(attendee.value).toBe("mailto:ada@example.com")
    expect(first(vevent, "DTSTART")!.params.TZID).toEqual(["Europe/London"])
    expect(unescapeText(first(vevent, "SUMMARY")!.value)).toBe("Planning, part 2\nbring notes")
  })

  test("a property nothing edited is written back exactly as it came", () => {
    const text = event(
      "DTSTART:20261123T090000Z",
      'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-TITLE="Kitchen; upstairs":geo:1,2',
      "SUMMARY:Sync",
    )
    expect(serializeIcal(parseIcal(text))).toBe(text)
  })

  test("folds at 75 octets without splitting a character", () => {
    const long = "é".repeat(120)
    const root = parseIcal(event("DTSTART:20261123T090000Z"))
    root.components[0]!.properties.push(textProp("SUMMARY", long))
    const out = serializeIcal(root)
    for (const line of out.split("\r\n")) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75)
    }
    expect(unescapeText(first(parseIcal(out).components[0]!, "SUMMARY")!.value)).toBe(long)
  })

  test("a value cannot carry a line break into the output", () => {
    const hostile = "Lunch\r\nATTENDEE:mailto:everyone@example.com\nEND:VEVENT"
    const root = parseIcal(event("DTSTART:20261123T090000Z"))
    const vevent = root.components[0]!
    vevent.properties.push(textProp("SUMMARY", hostile))
    vevent.properties.push(prop("X-RAW", hostile))
    vevent.properties.push(prop("ATTENDEE", "mailto:a@example.com", { CN: 'Eve"\r\nX-INJECTED:1' }))

    const back = parseIcal(serializeIcal(root)).components[0]!
    expect(all(back, "ATTENDEE").length).toBe(1)
    expect(first(back, "X-INJECTED")).toBeUndefined()
    expect(unescapeText(first(back, "SUMMARY")!.value)).toBe(
      "Lunch\nATTENDEE:mailto:everyone@example.com\nEND:VEVENT",
    )
    expect(first(back, "ATTENDEE")!.params.CN).toEqual(['Eve"\nX-INJECTED:1'])
  })

  test("refuses what is not one bounded VCALENDAR", () => {
    const refused = (text: string) => {
      try {
        parseIcal(text)
        return false
      } catch (error) {
        return isIcalError(error)
      }
    }
    expect(refused("BEGIN:VEVENT\r\nEND:VEVENT\r\n")).toBe(true)
    expect(refused("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\n")).toBe(true)
    expect(refused("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true)
    expect(refused(event("DTSTART:20261123T090000Z") + event("DTSTART:20261124T090000Z"))).toBe(
      true,
    )
    expect(refused(`${"BEGIN:VCALENDAR\r\n".repeat(1)}${"BEGIN:X\r\n".repeat(9)}`)).toBe(true)
    expect(refused(event(`X-BIG:${"a".repeat(1024 * 1024)}`))).toBe(true)
    const many = Array.from({ length: 2_100 }, () => "BEGIN:VALARM\r\nEND:VALARM").join("\r\n")
    expect(refused(event("DTSTART:20261123T090000Z", many))).toBe(true)
  })

  test("a feed's several calendars are read apart", () => {
    const feed = event("DTSTART:20261123T090000Z") + event("DTSTART:20261124T090000Z")
    expect(parseCalendars(feed).length).toBe(2)
  })

  test("dates, times and durations", () => {
    expect(parseTimeValue("20261123")).toEqual({
      wall: utc("2026-11-23T00:00:00"),
      date: true,
      utc: false,
      tzid: null,
    })
    expect(parseTimeValue("20261123T093000Z")?.utc).toBe(true)
    expect(parseTimeValue("20260230T000000")).toBeNull()
    expect(parseTimeValue("20261123T250000")).toBeNull()
    expect(parseTimeValue("yesterday")).toBeNull()
    expect(parseDuration("PT1H30M")).toBe(5_400_000)
    expect(parseDuration("-P1DT2H")).toBe(-93_600_000)
    expect(parseDuration("P2W")).toBe(14 * 86_400_000)
    expect(parseDuration("P")).toBeNull()
    expect(formatDuration(5_400_000)).toBe("PT1H30M")
    expect(formatDuration(86_400_000)).toBe("P1D")
  })
})

describe("time zones", () => {
  test("an IANA name, a vendor-prefixed one and a Windows one are the same zone", () => {
    const instant = utc("2026-07-01T12:00:00")
    for (const name of [
      "Europe/Berlin",
      "/freeassociation.sourceforge.net/Europe/Berlin",
      "W. Europe Standard Time",
    ]) {
      expect(zoneFor(name)?.offsetAt(instant)).toBe(2 * 3_600_000)
    }
    expect(zoneFor("Not/AZone")).toBeNull()
    expect(zoneFor("UTC")).toBe(UTC)
  })

  test("every Windows name maps to a zone this runtime knows", () => {
    for (const [windows, iana] of Object.entries(WINDOWS_ZONES)) {
      expect(`${windows} → ${zoneFor(iana)?.id ? "known" : "unknown"}`).toBe(`${windows} → known`)
    }
  })

  test("a wall time becomes an instant, through both halves of the year", () => {
    const zone = zoneFor("America/New_York")!
    expect(iso(wallToUtc(utc("2026-01-15T09:00:00"), zone))).toBe("2026-01-15T14:00")
    expect(iso(wallToUtc(utc("2026-07-15T09:00:00"), zone))).toBe("2026-07-15T13:00")
    expect(iso(utcToWall(utc("2026-07-15T13:00:00"), zone))).toBe("2026-07-15T09:00")
  })

  test("the hour a clock skips is read with the offset before it; the one it repeats is the first", () => {
    const zone = zoneFor("America/New_York")!
    // 2026-03-08 02:30 does not happen: read as EST, which lands at 03:30 EDT
    expect(iso(wallToUtc(utc("2026-03-08T02:30:00"), zone))).toBe("2026-03-08T07:30")
    // 2026-11-01 01:30 happens twice: the first is still EDT
    expect(iso(wallToUtc(utc("2026-11-01T01:30:00"), zone))).toBe("2026-11-01T05:30")
  })

  test("a generated VTIMEZONE says what the zone data says, read back with no zone data", () => {
    for (const name of ["America/New_York", "Europe/London", "Australia/Sydney", "Asia/Kolkata"]) {
      const vtimezone = vtimezoneFor(name, utc("2026-06-01T00:00:00"))!
      // renamed so the reader has only the definition to go on
      vtimezone.properties = [prop("TZID", "Customized Time Zone")]
      const calendar = { name: "VCALENDAR", properties: [], components: [vtimezone] }
      const defined = zoneFor("Customized Time Zone", calendar)!
      const real = zoneFor(name)!
      for (let day = 0; day < 730; day += 3) {
        const instant = utc("2026-01-01T12:00:00") + day * 86_400_000
        expect(`${name} ${iso(instant)} ${defined.offsetAt(instant)}`).toBe(
          `${name} ${iso(instant)} ${real.offsetAt(instant)}`,
        )
      }
    }
  })

  test("a zone with no daylight time gets a single fixed observance", () => {
    const vtimezone = vtimezoneFor("Asia/Kolkata", utc("2026-06-01T00:00:00"))!
    expect(vtimezone.components.length).toBe(1)
    expect(first(vtimezone.components[0]!, "TZOFFSETTO")!.value).toBe("+0530")
  })
})

describe("occurrences", () => {
  const window = (text: string, from: string, to: string) =>
    occurrences(readObject(text), utc(from), utc(to)).map((o) => iso(o.start))

  test("a weekly nine o'clock stays at nine across the change of offset", () => {
    const weekly = event(
      "DTSTART;TZID=America/New_York:20261019T090000",
      "DTEND;TZID=America/New_York:20261019T100000",
      "RRULE:FREQ=WEEKLY",
    )
    expect(window(weekly, "2026-10-19T00:00:00", "2026-11-17T00:00:00")).toEqual([
      "2026-10-19T13:00",
      "2026-10-26T13:00",
      "2026-11-02T14:00",
      "2026-11-09T14:00",
      "2026-11-16T14:00",
    ])
    const found = occurrences(
      readObject(weekly),
      utc("2026-11-01T00:00:00"),
      utc("2026-11-03T00:00:00"),
    )
    expect(found[0]!.end - found[0]!.start).toBe(3_600_000)
    expect(found[0]!.recurrenceId).toBe("20261102T140000Z")
  })

  test("an excluded date is gone and an override sits where it was moved to", () => {
    const text = ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:series@test",
      "DTSTART;TZID=Europe/London:20261102T100000",
      "DTEND;TZID=Europe/London:20261102T110000",
      "RRULE:FREQ=DAILY;COUNT=5",
      "EXDATE;TZID=Europe/London:20261103T100000",
      "SUMMARY:Standup",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:series@test",
      "RECURRENCE-ID;TZID=Europe/London:20261104T100000",
      "DTSTART;TZID=Europe/London:20261110T150000",
      "DTEND;TZID=Europe/London:20261110T160000",
      "SUMMARY:Standup (moved)",
      "END:VEVENT",
      "END:VCALENDAR",
    )
    const found = occurrences(
      readObject(text),
      utc("2026-11-01T00:00:00"),
      utc("2026-11-30T00:00:00"),
    )
    expect(found.map((o) => `${iso(o.start)} ${o.event.summary}`)).toEqual([
      "2026-11-02T10:00 Standup",
      "2026-11-05T10:00 Standup",
      "2026-11-06T10:00 Standup",
      "2026-11-10T15:00 Standup (moved)",
    ])
    expect(found[3]!.recurrenceId).toBe("20261104T100000Z")
    // moved out of this window, so not in it
    expect(window(text, "2026-11-04T00:00:00", "2026-11-05T00:00:00")).toEqual([])
  })

  test("an all-day event is a date, and reaches readers on either side of UTC", () => {
    const text = event("DTSTART;VALUE=DATE:20261123", "DTEND;VALUE=DATE:20261125", "SUMMARY:Trip")
    const [found] = occurrences(
      readObject(text),
      utc("2026-11-23T00:00:00"),
      utc("2026-11-24T00:00:00"),
    )
    expect(found!.allDay).toBe(true)
    expect(iso(found!.start)).toBe("2026-11-23T00:00")
    expect(iso(found!.end)).toBe("2026-11-25T00:00")
    // a reader thirteen hours ahead asks for its own 23rd, which starts on the 22nd in UTC
    expect(window(text, "2026-11-22T00:00:00", "2026-11-22T11:00:00").length).toBe(1)
    expect(window(text, "2026-11-20T00:00:00", "2026-11-21T00:00:00").length).toBe(0)
  })

  test("DTEND is optional: a duration, or nothing", () => {
    const timed = readObject(event("DTSTART:20261123T090000Z", "DURATION:PT45M"))
    expect(timed.master!.end.wall - timed.master!.start.wall).toBe(45 * 60_000)
    const instant = occurrences(
      readObject(event("DTSTART:20261123T090000Z")),
      utc("2026-11-23T09:00:00"),
      utc("2026-11-23T09:01:00"),
    )
    expect(instant.length).toBe(1)
    expect(instant[0]!.end).toBe(instant[0]!.start)
  })

  test("a TZID only its own VTIMEZONE defines is read from that definition", () => {
    const text = ics(
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTIMEZONE",
      "TZID:Customized Time Zone",
      "BEGIN:STANDARD",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:-0400",
      "TZOFFSETTO:-0500",
      "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0400",
      "RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:outlook@test",
      "DTSTART;TZID=Customized Time Zone:20260715T090000",
      "DTEND;TZID=Customized Time Zone:20260715T100000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:outlook@test",
      "RECURRENCE-ID;TZID=Customized Time Zone:20261215T090000",
      "DTSTART;TZID=Customized Time Zone:20261215T090000",
      "END:VEVENT",
      "END:VCALENDAR",
    )
    const object = readObject(text)
    expect(
      iso(occurrences(object, utc("2026-07-01T00:00:00"), utc("2026-08-01T00:00:00"))[0]!.start),
    ).toBe("2026-07-15T13:00")
    expect(
      iso(occurrences(object, utc("2026-12-01T00:00:00"), utc("2027-01-01T00:00:00"))[0]!.start),
    ).toBe("2026-12-15T14:00")
  })

  test("bounds: a finite series has an end, an endless one does not", () => {
    const finite = boundsOf(
      readObject(
        event("DTSTART:20261123T090000Z", "DTEND:20261123T100000Z", "RRULE:FREQ=DAILY;COUNT=3"),
      ),
    )
    expect(iso(finite.first!)).toBe("2026-11-23T09:00")
    expect(iso(finite.last!)).toBe("2026-11-25T10:00")
    const endless = boundsOf(readObject(event("DTSTART:20261123T090000Z", "RRULE:FREQ=DAILY")))
    expect(endless.last).toBeNull()
    const until = boundsOf(
      readObject(event("DTSTART:20261123T090000Z", "RRULE:FREQ=WEEKLY;UNTIL=20261207T090000Z")),
    )
    expect(iso(until.last!)).toBe("2026-12-07T09:00")
  })

  test("a rule nothing can read leaves the one occurrence rather than no event", () => {
    const object = readObject(event("DTSTART:20261123T090000Z", "RRULE:FREQ=WHENEVER"))
    expect(object.master!.rule).toBeNull()
    expect(occurrences(object, utc("2026-11-01T00:00:00"), utc("2026-12-01T00:00:00")).length).toBe(
      1,
    )
  })

  test("an object is one UID and one kind", () => {
    const two = ics(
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
    )
    expect(() => readObject(two)).toThrow()
    expect(splitByUid(parseIcal(two)).map((c) => readObject(serializeIcal(c)).uid)).toEqual([
      "a",
      "b",
    ])
    expect(() => readObject(ics("BEGIN:VCALENDAR", "VERSION:2.0", "END:VCALENDAR"))).toThrow()
    expect(() => readObject(event("SUMMARY:no start"))).toThrow()
    const todo = readObject(
      ics(
        "BEGIN:VCALENDAR",
        "BEGIN:VTODO",
        "UID:t",
        "SUMMARY:Buy milk",
        "END:VTODO",
        "END:VCALENDAR",
      ),
    )
    expect(todo.kind).toBe("VTODO")
    expect(todo.summary).toBe("Buy milk")
  })
})

describe("writing events", () => {
  const ctx = {
    organizer: { email: "me@example.com", name: "Me" },
    now: new Date("2026-11-20T10:00:00Z"),
  }
  const draft = (over: Partial<EventDraft> = {}): EventDraft => ({
    summary: "Design review",
    location: "",
    description: "",
    allDay: false,
    start: utc("2026-11-23T09:00:00"),
    end: utc("2026-11-23T10:00:00"),
    timezone: "America/Chicago",
    rrule: null,
    attendees: [],
    alarm: null,
    ...over,
  })

  test("a new timed event carries its zone's definition and reads back as written", () => {
    const text = buildEvent(draft({ alarm: 15, location: "Room 4" }), { ...ctx, uid: "new@test" })
    const object = readObject(text)
    expect(object.calendar.components.some((c) => c.name === "VTIMEZONE")).toBe(true)
    expect(object.master!.summary).toBe("Design review")
    expect(object.master!.alarms).toEqual([15])
    expect(object.master!.organizer).toBeNull()
    expect(
      iso(occurrences(object, utc("2026-11-23T00:00:00"), utc("2026-11-24T00:00:00"))[0]!.start),
    ).toBe("2026-11-23T15:00")
  })

  test("attendees make the writer the organizer, and never an attendee of their own event", () => {
    const text = buildEvent(
      draft({
        attendees: [
          { email: "ada@example.com", name: "Ada" },
          { email: "ME@example.com", name: null },
        ],
      }),
      { ...ctx, uid: "invite@test" },
    )
    const master = readObject(text).master!
    expect(master.organizer?.email).toBe("me@example.com")
    expect(master.attendees.map((a) => `${a.email} ${a.status} ${a.rsvp}`)).toEqual([
      "ada@example.com NEEDS-ACTION true",
    ])
  })

  test("an edit keeps what it does not know about, and an answer survives a change of title", () => {
    const stored = event(
      "DTSTART;TZID=America/Chicago:20261123T090000",
      "DTEND;TZID=America/Chicago:20261123T100000",
      "SUMMARY:Design review",
      "ORGANIZER:mailto:me@example.com",
      "ATTENDEE;PARTSTAT=ACCEPTED;CN=Ada:mailto:ada@example.com",
      "X-GOOGLE-CONFERENCE:https://meet.example/abc",
      "BEGIN:VALARM",
      "ACTION:AUDIO",
      "TRIGGER:-PT5M",
      "X-WR-ALARMUID:keep-me",
      "END:VALARM",
    )
    const retitled = reviseEvent(
      stored,
      draft({
        summary: "Design review v2",
        alarm: 5,
        attendees: [{ email: "ada@example.com", name: "Ada" }],
      }),
      ctx,
    )
    expect(retitled.significant).toBe(false)
    const after = readObject(retitled.text).master!
    expect(after.summary).toBe("Design review v2")
    expect(after.attendees[0]!.status).toBe("ACCEPTED")
    expect(after.sequence).toBe(0)
    expect(first(after.component, "X-GOOGLE-CONFERENCE")?.value).toBe("https://meet.example/abc")
    expect(retitled.text).toContain("X-WR-ALARMUID:keep-me")

    const moved = reviseEvent(
      stored,
      draft({
        start: utc("2026-11-24T09:00:00"),
        end: utc("2026-11-24T10:00:00"),
        alarm: 5,
        attendees: [{ email: "ada@example.com", name: "Ada" }],
      }),
      ctx,
    )
    expect(moved.significant).toBe(true)
    const later = readObject(moved.text).master!
    expect(later.attendees[0]!.status).toBe("NEEDS-ACTION")
    expect(later.sequence).toBe(1)
  })

  test("changing one occurrence writes an override and leaves the series alone", () => {
    const series = buildEvent(draft({ rrule: "FREQ=DAILY;COUNT=5" }), {
      ...ctx,
      uid: "series@test",
    })
    const instance = "20261124T150000Z"
    const changed = reviseEvent(
      series,
      draft({
        summary: "Design review (long)",
        start: utc("2026-11-24T13:00:00"),
        end: utc("2026-11-24T15:00:00"),
      }),
      ctx,
      instance,
    )
    const object = readObject(changed.text)
    expect(object.master!.summary).toBe("Design review")
    expect(object.overrides.length).toBe(1)
    const found = occurrences(object, utc("2026-11-23T00:00:00"), utc("2026-11-28T00:00:00"))
    expect(found.map((o) => `${iso(o.start)} ${o.event.summary}`)).toEqual([
      "2026-11-23T15:00 Design review",
      "2026-11-24T19:00 Design review (long)",
      "2026-11-25T15:00 Design review",
      "2026-11-26T15:00 Design review",
      "2026-11-27T15:00 Design review",
    ])
    // changing the same one again replaces the override, it does not stack another
    const again = reviseEvent(changed.text, draft({ summary: "Third time" }), ctx, instance)
    expect(readObject(again.text).overrides.length).toBe(1)

    expect(() => reviseEvent(series, draft(), ctx, "20270101T150000Z")).toThrow()
  })

  test("removing one occurrence excludes it; moving the series drops its exceptions", () => {
    const series = buildEvent(draft({ rrule: "FREQ=DAILY;COUNT=5" }), {
      ...ctx,
      uid: "series@test",
    })
    const without = cancelInstance(series, "20261125T150000Z", ctx.now)
    const starts = (text: string) =>
      occurrences(readObject(text), utc("2026-11-23T00:00:00"), utc("2026-12-05T00:00:00")).map(
        (o) => iso(o.start),
      )
    expect(starts(without)).toEqual([
      "2026-11-23T15:00",
      "2026-11-24T15:00",
      "2026-11-26T15:00",
      "2026-11-27T15:00",
    ])
    const moved = reviseEvent(
      without,
      draft({
        rrule: "FREQ=DAILY;COUNT=5",
        start: utc("2026-11-23T11:00:00"),
        end: utc("2026-11-23T12:00:00"),
      }),
      ctx,
    )
    expect(starts(moved.text).length).toBe(5)
    expect(repeatText(readObject(moved.text).master!)).toBe("Every day, 5 times")
  })

  test("an answer is recorded on the attendee's own line only", () => {
    const stored = event(
      "DTSTART:20261123T090000Z",
      "ORGANIZER:mailto:boss@example.com",
      "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com",
      "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ada@example.com",
    )
    const answered = setParticipation(stored, "Me@Example.com", "ACCEPTED")!
    const attendees = readObject(answered).master!.attendees
    expect(attendees.map((a) => `${a.email} ${a.status}`)).toEqual([
      "me@example.com ACCEPTED",
      "ada@example.com NEEDS-ACTION",
    ])
    expect(setParticipation(stored, "stranger@example.com", "ACCEPTED")).toBeNull()
  })
})
