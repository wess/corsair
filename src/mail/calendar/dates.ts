/**
 * Dates for the calendar views, all in the browser's own time zone.
 *
 * The server hands over instants for timed events and bare dates for all-day
 * ones, and that distinction is kept here: an all-day event on the 23rd is on
 * the 23rd wherever the browser is, so its date is read as a local midnight and
 * never as a UTC one that could land on the 22nd.
 */

export type View = "month" | "week" | "list"

export type Occurrence = {
  id: string
  calendar_id: string
  uid: string
  summary: string
  location: string
  start: string
  end: string
  all_day: boolean
  recurrence_id: string | null
  recurring: boolean
  exception: boolean
  status: "confirmed" | "tentative" | "cancelled"
  my_status: string | null
  organizer: { email: string; name: string | null; me: boolean } | null
  attendee_count: number
  editable: boolean
}

/** An occurrence with its times as local Dates; `to` is exclusive. */
export type Placed = Occurrence & { from: Date; to: Date }

export const DAY = 86_400_000

const pad = (n: number): string => String(n).padStart(2, "0")

export const ymd = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

export const hm = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** `YYYY-MM-DD` (or `YYYY-MM`) as a local midnight. Null for anything else. */
export const parseYmd = (value: string | undefined): Date | null => {
  const m = value?.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/)
  if (!m) return null
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3] ?? 1))
  return date.getMonth() === Number(m[2]) - 1 ? date : null
}

export const startOfDay = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate())

/** Calendar days, not 24-hour steps: the day the clocks change is 23 or 25 hours long. */
export const addDays = (d: Date, days: number): Date =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, d.getHours(), d.getMinutes())

export const addMonths = (d: Date, months: number): Date =>
  new Date(d.getFullYear(), d.getMonth() + months, 1)

export const sameDay = (a: Date, b: Date): boolean => ymd(a) === ymd(b)

/**
 * The first day of the week where the browser is: Sunday in the US, Monday in
 * most of the world, Saturday in some of it.
 */
export const weekStart = (): number => {
  try {
    const locale = new Intl.Locale(navigator.language) as Intl.Locale & {
      weekInfo?: { firstDay: number }
      getWeekInfo?: () => { firstDay: number }
    }
    const first = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay
    if (first) return first % 7
  } catch {
    // an engine without week data falls through to the guess below
  }
  return /^en-(US|CA)|^(ja|he|pt-BR)/.test(navigator.language) ? 0 : 1
}

export const startOfWeek = (d: Date, first: number): Date =>
  addDays(startOfDay(d), -((d.getDay() - first + 7) % 7))

/** The six weeks a month's grid shows. */
export const monthGrid = (month: Date, first: number): Date[] => {
  const start = startOfWeek(new Date(month.getFullYear(), month.getMonth(), 1), first)
  return Array.from({ length: 42 }, (_, i) => addDays(start, i))
}

export const place = (occurrence: Occurrence): Placed => ({
  ...occurrence,
  from: occurrence.all_day ? (parseYmd(occurrence.start) as Date) : new Date(occurrence.start),
  to: occurrence.all_day ? (parseYmd(occurrence.end) as Date) : new Date(occurrence.end),
})

/** Whether an event touches a day. An event with no length belongs to the day it starts in. */
export const onDay = (event: Placed, day: Date): boolean => {
  const next = addDays(day, 1)
  return event.from < next && (event.to > day || (+event.to === +event.from && event.from >= day))
}

/** All-day first, then by start: the order a day's events are listed in. */
export const byTime = (a: Placed, b: Placed): number =>
  Number(b.all_day) - Number(a.all_day) || +a.from - +b.from || a.summary.localeCompare(b.summary)

const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, options)

const MONTH = format({ month: "long", year: "numeric" })
const SHORT_DAY = format({ weekday: "short" })
const LONG_DAY = format({ weekday: "long", month: "long", day: "numeric" })
const FULL_DAY = format({ weekday: "long", month: "long", day: "numeric", year: "numeric" })
const MONTH_DAY = format({ month: "short", day: "numeric" })
const TIME = format({ hour: "numeric", minute: "2-digit" })
const HOUR = format({ hour: "numeric" })

export const monthTitle = (d: Date): string => MONTH.format(d)
export const weekdayName = (d: Date): string => SHORT_DAY.format(d)
export const dayTitle = (d: Date): string => LONG_DAY.format(d)
export const fullDay = (d: Date): string => FULL_DAY.format(d)
export const monthDay = (d: Date): string => MONTH_DAY.format(d)
export const timeLabel = (d: Date): string => TIME.format(d)
export const hourLabel = (hour: number): string => HOUR.format(new Date(2000, 0, 1, hour))

export const weekTitle = (start: Date): string => {
  const end = addDays(start, 6)
  return start.getMonth() === end.getMonth()
    ? MONTH.format(start)
    : `${MONTH_DAY.format(start)} to ${MONTH_DAY.format(end)}, ${end.getFullYear()}`
}

/** When an event is, as one line, in the browser's zone. */
export const whenLabel = (event: Pick<Placed, "from" | "to" | "all_day">): string => {
  if (event.all_day) {
    const last = addDays(event.to, -1)
    return last > event.from
      ? `${fullDay(event.from)} to ${fullDay(last)}`
      : `${fullDay(event.from)}, all day`
  }
  if (sameDay(event.from, event.to) || +event.from === +event.to) {
    return +event.from === +event.to
      ? `${fullDay(event.from)}, ${timeLabel(event.from)}`
      : `${fullDay(event.from)}, ${timeLabel(event.from)} to ${timeLabel(event.to)}`
  }
  return `${fullDay(event.from)}, ${timeLabel(event.from)} to ${fullDay(event.to)}, ${timeLabel(event.to)}`
}

export const browserZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

export const zones = (): string[] => {
  try {
    return (Intl as unknown as { supportedValuesOf: (key: string) => string[] }).supportedValuesOf(
      "timeZone",
    )
  } catch {
    return []
  }
}
