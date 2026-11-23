import {
  all,
  type Component,
  cloneComponent,
  emailOf,
  first,
  formatDateTime,
  formatTime,
  type ICalTime,
  param,
  parseDuration,
  parseIcal,
  parseTime,
  parseTimes,
  parseTimeValue,
  prop,
  serializeIcal,
  setProp,
  textOf,
  textProp,
  timeProp,
} from "../index.ts"
import { describeRule, occurrencesOf, parseRule, type Rule } from "../recur/index.ts"
import { UTC, utcToWall, vtimezoneFor, wallToUtc, type Zone, zoneFor } from "../zone/index.ts"

/**
 * Calendar objects: what one stored `.ics` means.
 *
 * A calendar object resource (RFC 4791 4.1) is a VCALENDAR holding one event —
 * the master component plus any overrides of single instances, all sharing a
 * UID. This reads that into something the rest of the server can ask questions
 * of: when does it happen, between when and when, who is invited.
 *
 * Reading is lenient where clients differ and strict where the store depends on
 * it. Writing changes only what was asked for; see `reviseEvent`.
 */

const HOUR = 3_600_000
const DAY = 86_400_000

/**
 * How far a date with no zone can be from the same date somewhere else. An
 * all-day or floating event is read as UTC here, so anything asking "what is in
 * this window" widens the window by this much and lets the reader's own clock
 * decide.
 */
export const FLOATING_SLACK = 14 * HOUR

/** Instances looked at for one object in one question. */
const MAX_SCAN = 20_000

export const PRODID = "-//Corsair//Calendar//EN"

const invalid = (message: string): never => {
  throw Object.assign(new Error(`invalid iCalendar: ${message}`), { ical: true })
}

export type Attendee = {
  email: string
  name: string | null
  /** PARTSTAT: NEEDS-ACTION, ACCEPTED, DECLINED, TENTATIVE, DELEGATED. */
  status: string
  role: string
  rsvp: boolean
}

export type CalEvent = {
  component: Component
  uid: string
  recurrenceId: ICalTime | null
  start: ICalTime
  /** Exclusive, and in the same form as `start` unless the event crosses zones. */
  end: ICalTime
  /** Null for all-day and floating times, and for a TZID nothing can resolve. */
  zone: Zone | null
  endZone: Zone | null
  summary: string
  location: string
  description: string
  status: string
  transparent: boolean
  sequence: number
  organizer: { email: string; name: string | null } | null
  attendees: Attendee[]
  rule: Rule | null
  rdates: ICalTime[]
  exdates: ICalTime[]
  /** Minutes before the start, for alarms written that way. */
  alarms: number[]
  /**
   * The component gave no DTSTART. Only a scheduling message may do that — an
   * answer names its event by UID and need not repeat when it is — and such an
   * event is never stored; `start` and `end` are placeholders.
   */
  timeless: boolean
}

export type ObjectKind = "VEVENT" | "VTODO" | "VJOURNAL"

export type CalObject = {
  calendar: Component
  kind: ObjectKind
  uid: string
  summary: string
  method: string | null
  /** Absent when the object holds only overrides: an invitation to one instance. */
  master: CalEvent | null
  overrides: CalEvent[]
}

const KINDS: readonly string[] = ["VEVENT", "VTODO", "VJOURNAL"]

// reading

const zoneOf = (time: ICalTime, calendar: Component): Zone | null =>
  time.date ? null : time.utc ? UTC : zoneFor(time.tzid, calendar)

/** The instant a time names. With no zone it is read as UTC; see `FLOATING_SLACK`. */
export const instantOf = (time: ICalTime, zone: Zone | null): number =>
  time.date || time.utc || !zone ? time.wall : wallToUtc(time.wall, zone)

const attendeeOf = (property: { value: string; params: Record<string, string[]> }) => {
  const email = emailOf(property.value)
  if (!email) return null
  return {
    email,
    name: property.params.CN?.[0]?.trim() || null,
    status: (property.params.PARTSTAT?.[0] ?? "NEEDS-ACTION").toUpperCase(),
    role: (property.params.ROLE?.[0] ?? "REQ-PARTICIPANT").toUpperCase(),
    rsvp: (property.params.RSVP?.[0] ?? "").toUpperCase() === "TRUE",
  }
}

const alarmsOf = (component: Component): number[] =>
  component.components
    .filter((c) => c.name === "VALARM")
    .map((alarm) => {
      const trigger = first(alarm, "TRIGGER")
      if (!trigger || (param(trigger, "RELATED") ?? "START").toUpperCase() !== "START") return null
      const ms = parseDuration(trigger.value)
      return ms === null || ms > 0 ? null : Math.round(-ms / 60_000)
    })
    .filter((m): m is number => m !== null)
    .slice(0, 10)

const NO_TIME: ICalTime = { wall: 0, date: true, utc: false, tzid: null }

/** The last moment of the year 9999: as far as a date is written, stored or shown. */
const LAST_WALL = 253_402_300_799_000

const eventOf = (
  component: Component,
  calendar: Component,
  uid: string,
  scheduling: boolean,
): CalEvent => {
  const begins = parseTime(first(component, "DTSTART"))
  if (!begins && !scheduling) invalid("an event needs a DTSTART")
  const start = begins ?? NO_TIME
  const startZone = zoneOf(start, calendar)

  let end: ICalTime = start.date ? { ...start, wall: start.wall + DAY } : start
  const written = parseTime(first(component, "DTEND"))
  const duration = parseDuration(first(component, "DURATION")?.value ?? "")
  if (written && written.date === start.date) end = written
  // A duration is a number somebody wrote, and added to a start it has to still
  // be a date. One that is not is no duration at all, rather than an end that
  // every later reader of this event fails on.
  else if (duration !== null && duration > 0 && start.wall + duration <= LAST_WALL)
    end = { ...start, wall: start.wall + duration }
  let endZone = zoneOf(end, calendar)
  if (instantOf(end, endZone) < instantOf(start, startZone)) {
    end = start
    endZone = startZone
  }

  let rule: Rule | null = null
  const rawRule = first(component, "RRULE")?.value
  if (rawRule) {
    try {
      rule = parseRule(rawRule)
    } catch {
      // a rule nothing can read leaves one occurrence, which is better than no event
      rule = null
    }
  }

  const organizerProp = first(component, "ORGANIZER")
  const organizerEmail = organizerProp ? emailOf(organizerProp.value) : null

  return {
    component,
    uid,
    recurrenceId: parseTime(first(component, "RECURRENCE-ID")),
    start,
    end,
    zone: startZone,
    endZone,
    summary: (textOf(component, "SUMMARY") ?? "").slice(0, 1000),
    location: (textOf(component, "LOCATION") ?? "").slice(0, 2000),
    description: (textOf(component, "DESCRIPTION") ?? "").slice(0, 20_000),
    status: (first(component, "STATUS")?.value ?? "").trim().toUpperCase(),
    transparent: (first(component, "TRANSP")?.value ?? "").trim().toUpperCase() === "TRANSPARENT",
    sequence: Number.parseInt(first(component, "SEQUENCE")?.value ?? "0", 10) || 0,
    organizer: organizerEmail
      ? { email: organizerEmail, name: organizerProp?.params.CN?.[0]?.trim() || null }
      : null,
    attendees: all(component, "ATTENDEE")
      .map(attendeeOf)
      .filter((a): a is Attendee => a !== null)
      .slice(0, 500),
    rule,
    rdates: all(component, "RDATE").flatMap(parseTimes).slice(0, 2_000),
    exdates: all(component, "EXDATE").flatMap(parseTimes).slice(0, 5_000),
    alarms: alarmsOf(component),
    timeless: !begins,
  }
}

/**
 * Reads a VCALENDAR that is already parsed.
 *
 * `scheduling` is for a message, not for anything stored: RFC 5546 lets a REPLY
 * or a CANCEL leave out DTSTART, and a reader that insists on one silently
 * drops answers from every client that takes the RFC at its word.
 */
export const objectOf = (calendar: Component, scheduling = false): CalObject => {
  const main = calendar.components.filter((c) => KINDS.includes(c.name))
  if (!main.length) invalid("no event, task or journal entry")
  const kind = (main[0] as Component).name as ObjectKind
  if (main.some((c) => c.name !== kind)) invalid("more than one kind of component")

  const uids = new Set(main.map((c) => first(c, "UID")?.value.trim() ?? ""))
  if (uids.has("")) invalid("a component has no UID")
  if (uids.size !== 1) invalid("more than one UID")
  const uid = [...uids][0] as string
  if (uid.length > 1000) invalid("UID too long")

  const method = first(calendar, "METHOD")?.value.trim().toUpperCase() || null
  if (kind !== "VEVENT") {
    return {
      calendar,
      kind,
      uid,
      summary: (textOf(main[0] as Component, "SUMMARY") ?? "").slice(0, 1000),
      method,
      master: null,
      overrides: [],
    }
  }

  const events = main.map((c) => eventOf(c, calendar, uid, scheduling))
  const master = events.find((e) => !e.recurrenceId) ?? null
  const overrides = events.filter((e) => e.recurrenceId)
  return {
    calendar,
    kind,
    uid,
    summary: (master ?? (overrides[0] as CalEvent)).summary,
    method,
    master,
    overrides,
  }
}

/** Parses and reads one calendar object resource. Throws an iCalendar error if it is not one. */
export const readObject = (text: string): CalObject => objectOf(parseIcal(text))

/**
 * One VCALENDAR per UID. A feed, and an invitation carrying several events,
 * puts many in one; the store keeps one object per resource.
 */
export const splitByUid = (calendar: Component): Component[] => {
  const groups = new Map<string, Component[]>()
  for (const component of calendar.components) {
    if (!KINDS.includes(component.name)) continue
    const uid = first(component, "UID")?.value.trim()
    if (!uid) continue
    groups.set(uid, [...(groups.get(uid) ?? []), component])
  }
  const zones = calendar.components.filter((c) => c.name === "VTIMEZONE")
  const head = calendar.properties.filter((p) => p.name !== "METHOD")
  return [...groups.values()].map((components) => {
    const used = new Set(
      components.flatMap((c) =>
        c.properties.map((p) => param(p, "TZID")).filter((t): t is string => t !== null),
      ),
    )
    return {
      name: "VCALENDAR",
      properties: head,
      components: [
        ...zones.filter((z) => used.has(first(z, "TZID")?.value.trim() ?? "")),
        ...components,
      ],
    }
  })
}

// occurrences

export type Occurrence = {
  event: CalEvent
  /** Instants. All-day and floating times are read as UTC. */
  start: number
  end: number
  allDay: boolean
  floating: boolean
  /** Which instance of a series this is, or null for an event that happens once. */
  recurrenceId: string | null
}

const untilWall = (event: CalEvent): number | null => {
  const until = event.rule?.until
  if (!until) return null
  if (until.date) return until.wall + DAY - 1
  return until.utc && event.zone ? utcToWall(until.wall, event.zone) : until.wall
}

/**
 * A wall time in the event's own zone for a time written in any form.
 * `calendar` is where `time` was written, for the VTIMEZONE its TZID may need;
 * that is not always the event's own calendar, as when a message names an
 * occurrence of a series that is stored here.
 */
export const wallIn = (time: ICalTime, event: CalEvent, calendar: Component): number => {
  if (time.date || (!time.utc && time.tzid === event.start.tzid)) return time.wall
  const at = instantOf(time, zoneOf(time, calendar))
  return event.zone ? utcToWall(at, event.zone) : at
}

/** The series' own starts, ascending, as wall times in the master's zone. */
function* startsOf(event: CalEvent, calendar: Component, from?: number): Generator<number> {
  const extra = [...new Set(event.rdates.map((t) => wallIn(t, event, calendar)))].sort(
    (a, b) => a - b,
  )
  const ruled = event.rule
    ? occurrencesOf(event.rule, event.start.wall, { from, until: untilWall(event) })
    : [event.start.wall]

  // Two ascending runs merged into one, with a start named by both given once.
  let next = 0
  let last = Number.NEGATIVE_INFINITY
  for (const at of ruled) {
    while (next < extra.length && (extra[next] as number) < at) {
      const value = extra[next++] as number
      if (value > last) {
        last = value
        yield value
      }
    }
    if (at > last) {
      last = at
      yield at
    }
  }
  while (next < extra.length) {
    const value = extra[next++] as number
    if (value > last) {
      last = value
      yield value
    }
  }
}

/** The identity of an instance: its original start, in a form that survives a round trip. */
export const instanceId = (event: CalEvent, wall: number): string =>
  event.start.date
    ? formatTime({ wall, date: true, utc: false })
    : event.zone
      ? formatDateTime(wallToUtc(wall, event.zone), true)
      : formatDateTime(wall, false)

const endOf = (event: CalEvent, wall: number): number => {
  const sameClock = event.end.date === event.start.date && event.end.tzid === event.start.tzid
  if (sameClock && event.end.utc === event.start.utc) {
    // the length on the clock: a 9-to-10 stays 9-to-10 the week the offset changes
    const endWall = wall + (event.end.wall - event.start.wall)
    return instantOf({ ...event.end, wall: endWall }, event.endZone)
  }
  const length = instantOf(event.end, event.endZone) - instantOf(event.start, event.zone)
  return instantOf({ ...event.start, wall }, event.zone) + length
}

const within = (start: number, end: number, from: number, to: number): boolean =>
  start < to && (end > from || (end === start && start >= from))

const asOccurrence = (event: CalEvent, wall: number, recurrenceId: string | null): Occurrence => ({
  event,
  start: instantOf({ ...event.start, wall }, event.zone),
  end: endOf(event, wall),
  allDay: event.start.date,
  floating: !event.start.date && !event.zone,
  recurrenceId,
})

const isSeries = (event: CalEvent | null): boolean =>
  Boolean(event && (event.rule || event.rdates.length))

/**
 * What happens in [from, to), in order.
 *
 * Overrides are placed by their own times, not their original ones: an
 * instance moved into the window is in it, and one moved out is not.
 */
export const occurrences = (
  object: CalObject,
  from: number,
  to: number,
  limit = 2_000,
): Occurrence[] => {
  const out: Occurrence[] = []
  const calendar = object.calendar
  const master = object.master

  const replaced = new Set<number>()
  for (const override of object.overrides) {
    const id = override.recurrenceId as ICalTime
    const basis = master ?? override
    const wall = wallIn(id, basis, calendar)
    replaced.add(instantOf({ ...basis.start, wall }, basis.zone))
    const slack = override.start.date || !override.zone ? FLOATING_SLACK : 0
    const occurrence = asOccurrence(override, override.start.wall, instanceId(basis, wall))
    if (within(occurrence.start, occurrence.end, from - slack, to + slack)) out.push(occurrence)
  }

  if (master) {
    const slack = master.start.date || !master.zone ? FLOATING_SLACK : 0
    const lower = from - slack
    const upper = to + slack
    const series = isSeries(master)
    const excluded = new Set(
      master.exdates.map((t) =>
        instantOf({ ...master.start, wall: wallIn(t, master, calendar) }, master.zone),
      ),
    )
    const length = Math.max(0, master.end.wall - master.start.wall)
    let scanned = 0
    for (const wall of startsOf(master, calendar, lower - length - 2 * DAY)) {
      if (++scanned > MAX_SCAN || out.length >= limit) break
      const occurrence = asOccurrence(master, wall, series ? instanceId(master, wall) : null)
      if (occurrence.start >= upper) break
      if (!within(occurrence.start, occurrence.end, lower, upper)) continue
      if (excluded.has(occurrence.start) || replaced.has(occurrence.start)) continue
      out.push(occurrence)
    }
  }

  return out.sort((a, b) => a.start - b.start || a.end - b.end).slice(0, limit)
}

/**
 * The span the whole object covers, for the index a time-range query starts
 * from. `last` is null for a series with no end, and for one too long to walk.
 */
export const boundsOf = (object: CalObject): { first: number | null; last: number | null } => {
  if (object.kind !== "VEVENT") return { first: null, last: null }
  let firstStart = Number.POSITIVE_INFINITY
  let lastEnd: number | null = Number.NEGATIVE_INFINITY
  const note = (start: number, end: number) => {
    firstStart = Math.min(firstStart, start)
    if (lastEnd !== null) lastEnd = Math.max(lastEnd, end)
  }

  for (const override of object.overrides) {
    const occurrence = asOccurrence(override, override.start.wall, null)
    note(occurrence.start, occurrence.end)
  }
  const master = object.master
  if (master) {
    const endless = master.rule && master.rule.count === null && untilWall(master) === null
    if (endless) {
      note(instantOf(master.start, master.zone), endOf(master, master.start.wall))
      lastEnd = null
    } else {
      let scanned = 0
      for (const wall of startsOf(master, object.calendar)) {
        if (++scanned > MAX_SCAN) {
          lastEnd = null
          break
        }
        note(instantOf({ ...master.start, wall }, master.zone), endOf(master, wall))
      }
    }
  }
  return {
    first: Number.isFinite(firstStart) ? firstStart : null,
    last: lastEnd === null || !Number.isFinite(lastEnd) ? null : lastEnd,
  }
}

/** The master's rule in words, or null for an event that happens once. */
export const repeatText = (event: CalEvent): string | null =>
  event.rule ? describeRule(event.rule) : event.rdates.length ? "Repeats" : null

// writing

export type EventDraft = {
  summary: string
  location: string
  description: string
  allDay: boolean
  /** Wall-clock start and exclusive end; midnights for an all-day event. */
  start: number
  end: number
  /** The IANA zone the wall times are in. Null for all-day, and for floating time. */
  timezone: string | null
  /** An RRULE value, already validated, or null. */
  rrule: string | null
  attendees: { email: string; name: string | null }[]
  /** Minutes before the start, or null for no reminder. */
  alarm: number | null
  /**
   * The times are what the editor was shown, unchanged, so the stored lines
   * stay as they were written.
   *
   * The form cannot say everything a start can be. A time written in UTC, or in
   * a zone only its own VTIMEZONE defines, is shown in some other zone, and
   * writing that back is a different DTSTART for the same moment. Read as a
   * move, renaming such a series would reset every answer and drop its
   * exceptions. `start`, `end` and `timezone` are ignored on a revision when
   * this is set.
   */
  keepTimes?: boolean
}

export type WriteContext = {
  /** Who is writing: becomes ORGANIZER once the event has attendees. */
  organizer: { email: string; name: string | null }
  now: Date
}

const stampOf = (now: Date): string => formatDateTime(Math.floor(now.getTime() / 1000) * 1000, true)

const timesOf = (draft: EventDraft): { start: ICalTime; end: ICalTime } => {
  const form = { date: draft.allDay, utc: false, tzid: draft.allDay ? null : draft.timezone }
  const minimum = draft.allDay ? draft.start + DAY : draft.start
  return {
    start: { wall: draft.start, ...form },
    end: { wall: Math.max(draft.end, minimum), ...form },
  }
}

const alarmOf = (minutes: number): Component => ({
  name: "VALARM",
  properties: [
    prop("ACTION", "DISPLAY"),
    prop("DESCRIPTION", "Reminder"),
    prop("TRIGGER", `-PT${Math.max(0, Math.round(minutes))}M`),
  ],
  components: [],
})

const attendeeProp = (attendee: { email: string; name: string | null }, status = "NEEDS-ACTION") =>
  prop("ATTENDEE", `mailto:${attendee.email}`, {
    ...(attendee.name ? { CN: attendee.name } : {}),
    ROLE: "REQ-PARTICIPANT",
    PARTSTAT: status,
    ...(status === "NEEDS-ACTION" ? { RSVP: "TRUE" } : {}),
  })

const organizerProp = (organizer: WriteContext["organizer"]) =>
  prop("ORGANIZER", `mailto:${organizer.email}`, organizer.name ? { CN: organizer.name } : {})

/** Adds the VTIMEZONE a TZID needs, unless the calendar already defines it. */
const ensureZone = (calendar: Component, tzid: string | null, near: number): void => {
  if (!tzid) return
  const has = calendar.components.some(
    (c) => c.name === "VTIMEZONE" && first(c, "TZID")?.value.trim() === tzid,
  )
  if (has) return
  const zone = vtimezoneFor(tzid, near)
  if (zone) calendar.components.unshift(zone)
}

/**
 * Sets what a draft describes on one VEVENT, leaving every other property
 * alone. `withTimes` is false when the times are being kept as written.
 */
const apply = (
  component: Component,
  draft: EventDraft,
  withRule: boolean,
  withTimes = true,
): void => {
  setProp(component, "SUMMARY", textProp("SUMMARY", draft.summary.slice(0, 1000)))
  if (withTimes) {
    const { start, end } = timesOf(draft)
    setProp(component, "DTSTART", timeProp("DTSTART", start))
    setProp(component, "DURATION")
    setProp(component, "DTEND", timeProp("DTEND", end))
  }
  setProp(
    component,
    "LOCATION",
    ...(draft.location ? [textProp("LOCATION", draft.location.slice(0, 2000))] : []),
  )
  setProp(
    component,
    "DESCRIPTION",
    ...(draft.description ? [textProp("DESCRIPTION", draft.description.slice(0, 20_000))] : []),
  )
  if (withRule) setProp(component, "RRULE", ...(draft.rrule ? [prop("RRULE", draft.rrule)] : []))
}

const setAlarm = (component: Component, minutes: number | null): void => {
  const current = alarmsOf(component)[0] ?? null
  if (current === minutes) return
  component.components = [
    ...component.components.filter((c) => c.name !== "VALARM"),
    ...(minutes === null ? [] : [alarmOf(minutes)]),
  ]
}

/**
 * Brings the attendee lines in step with the draft. Someone already invited
 * keeps their line — and so their answer — unless `reset` says the event
 * changed enough that the answer no longer stands.
 */
const setAttendees = (
  component: Component,
  draft: EventDraft,
  ctx: WriteContext,
  reset: boolean,
): void => {
  const wanted = new Map(draft.attendees.map((a) => [a.email.toLowerCase(), a]))
  wanted.delete(ctx.organizer.email.toLowerCase())
  const kept = all(component, "ATTENDEE").filter((p) => {
    const email = emailOf(p.value)
    if (!email || !wanted.has(email)) return false
    wanted.delete(email)
    return true
  })
  const lines = [
    ...kept.map((p) =>
      reset
        ? prop("ATTENDEE", p.value, { ...p.params, PARTSTAT: "NEEDS-ACTION", RSVP: "TRUE" })
        : p,
    ),
    ...[...wanted.values()].map((a) => attendeeProp(a)),
  ]
  setProp(component, "ATTENDEE", ...lines)
  if (lines.length && !first(component, "ORGANIZER")) {
    component.properties.push(organizerProp(ctx.organizer))
  }
  if (!lines.length) setProp(component, "ORGANIZER")
}

const touch = (component: Component, now: Date, bump: boolean): void => {
  const stamp = stampOf(now)
  setProp(component, "DTSTAMP", prop("DTSTAMP", stamp))
  setProp(component, "LAST-MODIFIED", prop("LAST-MODIFIED", stamp))
  if (bump) {
    const sequence = Number.parseInt(first(component, "SEQUENCE")?.value ?? "0", 10) || 0
    setProp(component, "SEQUENCE", prop("SEQUENCE", String(sequence + 1)))
  }
}

/** A new event as a calendar object. */
export const buildEvent = (draft: EventDraft, ctx: WriteContext & { uid: string }): string => {
  const stamp = stampOf(ctx.now)
  const event: Component = {
    name: "VEVENT",
    properties: [
      prop("UID", ctx.uid),
      prop("DTSTAMP", stamp),
      prop("CREATED", stamp),
      prop("LAST-MODIFIED", stamp),
      prop("SEQUENCE", "0"),
    ],
    components: [],
  }
  apply(event, draft, true)
  setAttendees(event, draft, ctx, false)
  setAlarm(event, draft.alarm)

  const calendar: Component = {
    name: "VCALENDAR",
    properties: [prop("VERSION", "2.0"), prop("PRODID", PRODID), prop("CALSCALE", "GREGORIAN")],
    components: [event],
  }
  ensureZone(calendar, draft.allDay ? null : draft.timezone, draft.start)
  return serializeIcal(calendar)
}

const sameTime = (a: ICalTime, b: ICalTime): boolean =>
  a.wall === b.wall && a.date === b.date && a.utc === b.utc && a.tzid === b.tzid

/** An instance id back into a time in the master's own form, for RECURRENCE-ID and EXDATE. */
export const instanceTime = (master: CalEvent, id: string): ICalTime | null => {
  const parsed = parseTimeValue(id)
  if (!parsed) return null
  if (master.start.date) return parsed.date ? parsed : null
  if (parsed.date) return null
  if (!master.zone) return { ...master.start, wall: parsed.wall }
  if (!parsed.utc) return null
  return { ...master.start, wall: utcToWall(parsed.wall, master.zone) }
}

/** Whether the series really has an instance with this id. */
const hasInstance = (object: CalObject, time: ICalTime): boolean => {
  const master = object.master
  if (!master) return false
  let scanned = 0
  for (const wall of startsOf(master, object.calendar, time.wall - 2 * DAY)) {
    if (wall === time.wall) return true
    if (wall > time.wall || ++scanned > MAX_SCAN) return false
  }
  return false
}

/**
 * One occurrence of a series by its id: the component that describes it (an
 * override if it has one, else the master) and its times on the wall. Null for
 * an id the series does not have, or has excluded.
 */
export const findInstance = (
  object: CalObject,
  id: string,
): { event: CalEvent; start: number; end: number } | null => {
  const master = object.master
  for (const override of object.overrides) {
    const basis = master ?? override
    const wall = wallIn(override.recurrenceId as ICalTime, basis, object.calendar)
    if (instanceId(basis, wall) === id) {
      return { event: override, start: override.start.wall, end: override.end.wall }
    }
  }
  if (!master) return null
  const time = instanceTime(master, id)
  if (!time || !hasInstance(object, time)) return null
  if (master.exdates.some((t) => wallIn(t, master, object.calendar) === time.wall)) return null
  return {
    event: master,
    start: time.wall,
    end: time.wall + (master.end.wall - master.start.wall),
  }
}

const dropOverride = (calendar: Component, object: CalObject, time: ICalTime): void => {
  const master = object.master as CalEvent
  const stale = new Set(
    object.overrides
      .filter((o) => wallIn(o.recurrenceId as ICalTime, master, calendar) === time.wall)
      .map((o) => o.component),
  )
  calendar.components = calendar.components.filter((c) => !stale.has(c))
}

export type Revision = {
  text: string
  /** The time, the rule or the place changed: attendees need telling, and asking again. */
  significant: boolean
}

/**
 * Applies an edit made in the webmail to a stored object.
 *
 * With no `instance` the whole event changes. With one, only that occurrence
 * does: the master is left alone and an override carrying RECURRENCE-ID is
 * written beside it, which is how every client expresses "just this one".
 *
 * Moving a series or changing its rule drops its exceptions. They were pinned
 * to instances of the old rule, and keeping them would leave overrides of
 * occurrences that no longer exist.
 */
export const reviseEvent = (
  text: string,
  draft: EventDraft,
  ctx: WriteContext,
  instance: string | null = null,
): Revision => {
  const calendar = parseIcal(text)
  const object = objectOf(calendar)
  const master = object.master
  if (object.kind !== "VEVENT") invalid("not an event")
  const { start } = timesOf(draft)
  const keep = draft.keepTimes === true

  if (instance !== null) {
    if (!master) return invalid("this event has no series to change one occurrence of")
    const time = instanceTime(master, instance) ?? invalid("no such occurrence")
    if (!hasInstance(object, time)) invalid("no such occurrence")

    const existing = object.overrides.find(
      (o) => wallIn(o.recurrenceId as ICalTime, master, calendar) === time.wall,
    )
    const override = cloneComponent(existing?.component ?? master.component)
    for (const name of ["RRULE", "RDATE", "EXDATE", "EXRULE"]) setProp(override, name)
    setProp(override, "RECURRENCE-ID", timeProp("RECURRENCE-ID", time))
    const significant =
      (!keep && !sameTime(existing?.start ?? time, start)) ||
      (existing ?? master).location !== draft.location
    apply(override, draft, false, !keep)
    // A first exception to an occurrence that stays where the rule put it: the
    // copy of the master still says when the series began, not when this is.
    if (keep && !existing) {
      setProp(override, "DTSTART", timeProp("DTSTART", time))
      if (first(override, "DTEND")) {
        const shifted = { ...master.end, wall: master.end.wall + (time.wall - master.start.wall) }
        setProp(override, "DTEND", timeProp("DTEND", shifted))
      }
    }
    setAttendees(override, draft, ctx, significant)
    setAlarm(override, draft.alarm)
    touch(override, ctx.now, significant)

    dropOverride(calendar, object, time)
    calendar.components.push(override)
    if (!keep) ensureZone(calendar, draft.allDay ? null : draft.timezone, draft.start)
    return { text: serializeIcal(calendar), significant }
  }

  const target = master ?? (object.overrides[0] as CalEvent)
  const component = target.component
  const moved = !keep && !sameTime(target.start, start)
  const ruleChanged = (first(component, "RRULE")?.value ?? null) !== draft.rrule
  const significant = moved || ruleChanged || target.location !== draft.location

  apply(component, draft, true, !keep)
  if (master && (moved || ruleChanged)) {
    for (const name of ["RDATE", "EXDATE", "EXRULE"]) setProp(component, name)
    const overrides = new Set(object.overrides.map((o) => o.component))
    calendar.components = calendar.components.filter((c) => !overrides.has(c))
  }
  setAttendees(component, draft, ctx, significant)
  setAlarm(component, draft.alarm)
  touch(component, ctx.now, significant)
  if (!keep) ensureZone(calendar, draft.allDay ? null : draft.timezone, draft.start)
  return { text: serializeIcal(calendar), significant }
}

/** Removes one occurrence of a series by excluding it. */
export const cancelInstance = (text: string, instance: string, now: Date): string => {
  const calendar = parseIcal(text)
  const object = objectOf(calendar)
  const master = object.master ?? invalid("this event has no series to remove one occurrence of")
  const time = instanceTime(master, instance) ?? invalid("no such occurrence")
  if (!hasInstance(object, time)) invalid("no such occurrence")

  dropOverride(calendar, object, time)
  master.component.properties.push(timeProp("EXDATE", time))
  touch(master.component, now, true)
  return serializeIcal(calendar)
}

/**
 * Records one attendee's answer on every component of the object.
 * Returns null when that address is not invited at all.
 */
export const setParticipation = (text: string, email: string, status: string): string | null => {
  const calendar = parseIcal(text)
  const wanted = email.toLowerCase()
  let found = false
  for (const component of calendar.components) {
    if (component.name !== "VEVENT") continue
    component.properties = component.properties.map((p) => {
      if (p.name !== "ATTENDEE" || emailOf(p.value) !== wanted) return p
      found = true
      const { RSVP: _rsvp, ...rest } = p.params
      return prop("ATTENDEE", p.value, { ...rest, PARTSTAT: status })
    })
  }
  return found ? serializeIcal(calendar) : null
}

/**
 * Marks the whole event cancelled without removing it, so its owner sees that
 * it was. `sequence` is the cancellation's own: recorded, so that an older
 * request for the same event arriving afterwards is older, and stays refused.
 */
export const markCancelled = (text: string, now: Date, sequence = 0): string => {
  const calendar = parseIcal(text)
  for (const component of calendar.components) {
    if (component.name !== "VEVENT") continue
    const held = Number.parseInt(first(component, "SEQUENCE")?.value ?? "0", 10) || 0
    if (sequence > held) setProp(component, "SEQUENCE", prop("SEQUENCE", String(sequence)))
    setProp(component, "STATUS", prop("STATUS", "CANCELLED"))
    setProp(component, "LAST-MODIFIED", prop("LAST-MODIFIED", stampOf(now)))
  }
  return serializeIcal(calendar)
}

/** The stored form of something that arrived as a scheduling message. */
export const withoutMethod = (calendar: Component): Component => ({
  ...calendar,
  properties: calendar.properties.filter((p) => p.name !== "METHOD"),
})
