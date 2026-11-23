import { invalidParameter } from "../../errors/index.ts"
import { type CalEvent, type EventDraft, instantOf } from "../../ical/event/index.ts"
import { formatDate, formatDateTime } from "../../ical/index.ts"
import { parseRule } from "../../ical/recur/index.ts"
import { isIanaZone, utcToWall, wallToUtc, zoneFor } from "../../ical/zone/index.ts"

/**
 * The event editor's form: what the webmail sends when someone saves an event,
 * and what it is given to edit one.
 *
 * The form is deliberately smaller than iCalendar. It has the repeats a person
 * picks from a menu — every day, some weekdays, each month, each year — and no
 * way to say "the second-to-last weekday". An event whose rule the form cannot
 * express is not flattened into one it can: the form reports it as custom and
 * sends back `"keep"`, and the rule some other client wrote stays as written.
 */

const DAY = 86_400_000
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const

export type RecurrenceForm = {
  freq: "daily" | "weekly" | "monthly" | "yearly"
  interval: number
  by_day?: string[]
  count?: number | null
  /** The last day it may happen on, inclusive. */
  until?: string | null
}

export type EventForm = {
  summary: string
  location: string
  description: string
  all_day: boolean
  /** `YYYY-MM-DD` for an all-day event, `YYYY-MM-DDTHH:MM` on the wall otherwise. */
  start: string
  /** Exclusive, in the same form: an all-day event on the 3rd ends on the 4th. */
  end: string
  timezone: string | null
  recurrence: RecurrenceForm | "keep" | null
  attendees: { email: string; name?: string | null }[]
  alarm: number | null
}

const wallOf = (value: string, allDay: boolean, field: string): number => {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2})?)?$/)
  const timed = m?.[4] !== undefined
  if (!m || timed === allDay) {
    throw invalidParameter(
      `\`${field}\` must be ${allDay ? "a date (YYYY-MM-DD)" : "a date and time (YYYY-MM-DDTHH:MM)"}.`,
    )
  }
  const wall = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
  )
  const check = new Date(wall)
  if (
    check.getUTCDate() !== Number(m[3]) ||
    Number(m[4] ?? 0) > 23 ||
    Number(m[5] ?? 0) > 59 ||
    Number(m[1]) < 1900 ||
    Number(m[1]) > 2200
  ) {
    throw invalidParameter(`\`${field}\` is not a real date.`)
  }
  return wall
}

const ruleOf = (form: RecurrenceForm, start: number, allDay: boolean, timezone: string | null) => {
  const parts = [`FREQ=${form.freq.toUpperCase()}`]
  if (form.interval > 1) parts.push(`INTERVAL=${form.interval}`)
  if (form.freq === "weekly" && form.by_day?.length) {
    const days = DAYS.filter((d) => form.by_day?.includes(d))
    if (days.length) parts.push(`BYDAY=${days.join(",")}`)
  }
  if (form.count) parts.push(`COUNT=${form.count}`)
  else if (form.until) {
    const last = wallOf(form.until, true, "recurrence.until")
    if (last < Math.floor(start / DAY) * DAY) {
      throw invalidParameter("An event cannot stop repeating before it starts.")
    }
    // The whole of that day, in the event's own zone. RFC 5545 wants UNTIL in
    // UTC whenever the start names a zone, and as a date when the start is one.
    const zone = zoneFor(timezone)
    const end = last + DAY - 1000
    parts.push(
      `UNTIL=${allDay ? formatDate(last) : zone ? formatDateTime(wallToUtc(end, zone), true) : formatDateTime(end)}`,
    )
  }
  return parts.join(";")
}

const sameRecurrence = (a: EventForm["recurrence"], b: EventForm["recurrence"]): boolean => {
  if (a === null || b === null || a === "keep" || b === "keep") return false
  const days = (form: RecurrenceForm) => DAYS.filter((d) => form.by_day?.includes(d)).join(",")
  return (
    a.freq === b.freq &&
    a.interval === b.interval &&
    days(a) === days(b) &&
    (a.count ?? null) === (b.count ?? null) &&
    (a.until ?? null) === (b.until ?? null)
  )
}

/**
 * Turns a submitted form into a draft. `kept` is the stored event's own RRULE,
 * used when the form says `"keep"`. `shown` is the form this event was read as,
 * when it is an edit: times that come back exactly as shown were not changed,
 * and the draft says so (`keepTimes`) rather than restate them.
 */
export const draftOf = (
  form: EventForm,
  kept: string | null = null,
  shown: EventForm | null = null,
): EventDraft => {
  const allDay = form.all_day
  const timezone = allDay ? null : form.timezone
  if (!allDay && (!timezone || !isIanaZone(timezone))) {
    throw invalidParameter("`timezone` must be an IANA time zone, such as Europe/Berlin.")
  }
  const start = wallOf(form.start, allDay, "start")
  const end = wallOf(form.end, allDay, "end")
  if (end < start) throw invalidParameter("An event cannot end before it starts.")

  const sameTimes =
    shown !== null &&
    shown.all_day === allDay &&
    (allDay || shown.timezone === timezone) &&
    wallOf(shown.start, allDay, "start") === start &&
    wallOf(shown.end, allDay, "end") === end

  // The menu's choice coming back as it was shown is the stored rule, as
  // written. Rebuilding it from the menu would drop whatever the menu has no
  // word for (a week start, say) and read as a change of rule.
  const sameRule = shown !== null && sameRecurrence(shown.recurrence, form.recurrence)
  const rrule =
    form.recurrence === "keep" || sameRule
      ? kept
      : form.recurrence
        ? ruleOf(form.recurrence, start, allDay, timezone)
        : null
  if (rrule) parseRule(rrule)
  // A rule built here states its end in the form's zone, so the start has to be
  // restated in it too; one that is kept or removed leaves the start alone.
  const keepTimes = sameTimes && (rrule === null || rrule === kept)

  const seen = new Set<string>()
  return {
    summary: form.summary.trim() || "(no title)",
    location: form.location.trim(),
    description: form.description,
    allDay,
    start,
    end: allDay ? Math.max(end, start + DAY) : end,
    timezone,
    rrule,
    attendees: form.attendees
      .map((a) => ({ email: a.email.trim().toLowerCase(), name: a.name?.trim() || null }))
      .filter((a) => !seen.has(a.email) && Boolean(seen.add(a.email))),
    alarm: form.alarm,
    keepTimes,
  }
}

/** The rule as the form's menu, or null when the menu cannot say it. */
export const recurrenceOf = (event: CalEvent): RecurrenceForm | null => {
  const rule = event.rule
  if (!rule) return null
  const freq = { DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly", YEARLY: "yearly" }[
    rule.freq as "DAILY"
  ] as RecurrenceForm["freq"] | undefined
  const start = new Date(event.start.wall)
  const plain =
    freq &&
    !rule.byYearDay.length &&
    !rule.byWeekNo.length &&
    !rule.bySetPos.length &&
    !rule.byHour.length &&
    !rule.byMinute.length &&
    !rule.bySecond.length &&
    // "the 15th of each month" written out is the same as not writing it
    (rule.byMonthDay.length === 0 ||
      (freq !== "weekly" &&
        rule.byMonthDay.length === 1 &&
        rule.byMonthDay[0] === start.getUTCDate())) &&
    (rule.byMonth.length === 0 ||
      (freq === "yearly" &&
        rule.byMonth.length === 1 &&
        rule.byMonth[0] === start.getUTCMonth() + 1)) &&
    (rule.byDay.length === 0 || (freq === "weekly" && rule.byDay.every((d) => d.nth === 0)))
  if (!freq || !plain || rule.interval > 99 || (rule.count ?? 0) > 999) return null

  let until: string | null = null
  if (rule.until) {
    const wall =
      rule.until.utc && event.zone ? utcToWall(rule.until.wall, event.zone) : rule.until.wall
    until = new Date(wall).toISOString().slice(0, 10)
  }
  return {
    freq,
    interval: rule.interval,
    ...(freq === "weekly" && rule.byDay.length
      ? { by_day: rule.byDay.map((d) => DAYS[d.day] as string) }
      : {}),
    count: rule.count,
    until,
  }
}

const wallText = (wall: number, allDay: boolean): string =>
  new Date(wall).toISOString().slice(0, allDay ? 10 : 16)

/**
 * An event as the form shows it.
 *
 * Times are given on the wall in the event's own zone when that zone has an
 * IANA name. One that does not — a zone defined only by the VTIMEZONE it came
 * with, or no zone at all — is shown in the viewer's, since the form has no way
 * to name the original and saving would have to pick one anyway.
 */
export const formOf = (
  event: CalEvent,
  viewerZone: string | null,
  at: { start: number; end: number } | null = null,
): EventForm => {
  const startWall = at?.start ?? event.start.wall
  const length = event.end.wall - event.start.wall
  const base = {
    summary: event.summary,
    location: event.location,
    description: event.description,
    attendees: event.attendees.map((a) => ({ email: a.email, name: a.name })),
    alarm: event.alarms[0] ?? null,
  }
  if (event.start.date) {
    return {
      ...base,
      all_day: true,
      start: wallText(startWall, true),
      end: wallText(at?.end ?? startWall + length, true),
      timezone: null,
      recurrence: null,
    }
  }

  const own = event.zone && isIanaZone(event.zone.id) ? event.zone : null
  const viewer = viewerZone && isIanaZone(viewerZone) ? zoneFor(viewerZone) : null
  const shown = own ?? (event.zone ? viewer : null)
  if (!shown) {
    // floating: the clock reading is all there is, and it is shown as it stands
    return {
      ...base,
      all_day: false,
      start: wallText(startWall, false),
      end: wallText(at?.end ?? startWall + length, false),
      timezone: viewer?.id ?? "UTC",
      recurrence: null,
    }
  }
  const startInstant = instantOf({ ...event.start, wall: startWall }, event.zone)
  const endInstant =
    at !== null
      ? instantOf({ ...event.start, wall: at.end }, event.zone)
      : startInstant + (instantOf(event.end, event.endZone) - instantOf(event.start, event.zone))
  return {
    ...base,
    all_day: false,
    start: wallText(utcToWall(startInstant, shown), false),
    end: wallText(utcToWall(endInstant, shown), false),
    timezone: shown.id,
    recurrence: null,
  }
}
