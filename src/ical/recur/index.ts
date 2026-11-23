/**
 * Recurrence rules (RFC 5545 3.3.10): parsing an RRULE and walking what it
 * generates.
 *
 * All of it is arithmetic on wall-clock time — the reading on the clock as if
 * it were UTC. "Every weekday at nine" means nine on the wall whatever the
 * offset is that week, so the walk never looks at a time zone; the caller turns
 * each result into an instant afterwards.
 *
 * A rule is attacker-supplied and can be written to never match
 * (`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`) or to match every second for ever.
 * The walk is a generator the caller can stop, it gives up after a run of empty
 * periods, and it has a hard ceiling on the periods it will visit at all.
 */

const SECOND = 1000
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEK = 7 * DAY

/** Times of day one rule may name: more than every minute of one. */
const MAX_TIMES_OF_DAY = 1_500

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

export type Freq = "SECONDLY" | "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY"

const FREQS: readonly Freq[] = [
  "SECONDLY",
  "MINUTELY",
  "HOURLY",
  "DAILY",
  "WEEKLY",
  "MONTHLY",
  "YEARLY",
]

export type Rule = {
  freq: Freq
  interval: number
  count: number | null
  /** As written. A DATE-TIME here is UTC unless the event's own start floats. */
  until: { wall: number; date: boolean; utc: boolean } | null
  /** `nth` is 0 for "every", else the ordinal within the month or year. */
  byDay: { day: number; nth: number }[]
  byMonthDay: number[]
  byMonth: number[]
  byYearDay: number[]
  byWeekNo: number[]
  byHour: number[]
  byMinute: number[]
  bySecond: number[]
  bySetPos: number[]
  wkst: number
}

const invalid = (message: string): never => {
  throw Object.assign(new Error(`invalid RRULE: ${message}`), { ical: true })
}

const numbers = (value: string, min: number, max: number, signed: boolean): number[] => {
  const out = value.split(",").map((raw) => {
    const n = Number(raw.trim())
    const magnitude = Math.abs(n)
    if (!Number.isInteger(n) || magnitude < min || magnitude > max || (n < 0 && !signed))
      invalid(`${raw.slice(0, 20)} is out of range`)
    return n
  })
  if (out.length > 400) invalid("too many values")
  return out
}

const parseUntil = (value: string): Rule["until"] => {
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/)
  if (!m) return invalid("UNTIL is not a date")
  return {
    wall: Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4] ?? 0),
      Number(m[5] ?? 0),
      Number(m[6] ?? 0),
    ),
    date: m[4] === undefined,
    utc: m[7] === "Z",
  }
}

export const parseRule = (value: string): Rule => {
  const rule: Rule = {
    freq: "DAILY",
    interval: 1,
    count: null,
    until: null,
    byDay: [],
    byMonthDay: [],
    byMonth: [],
    byYearDay: [],
    byWeekNo: [],
    byHour: [],
    byMinute: [],
    bySecond: [],
    bySetPos: [],
    wkst: 1,
  }
  let sawFreq = false

  for (const part of value.trim().split(";")) {
    const eq = part.indexOf("=")
    if (eq === -1) continue
    const key = part.slice(0, eq).trim().toUpperCase()
    const raw = part.slice(eq + 1).trim()
    switch (key) {
      case "FREQ": {
        const freq = raw.toUpperCase() as Freq
        if (!FREQS.includes(freq)) invalid("unknown FREQ")
        rule.freq = freq
        sawFreq = true
        break
      }
      case "INTERVAL":
        rule.interval = numbers(raw, 1, 100_000, false)[0] as number
        break
      case "COUNT":
        rule.count = numbers(raw, 1, 10_000_000, false)[0] as number
        break
      case "UNTIL":
        rule.until = parseUntil(raw)
        break
      case "BYDAY":
        rule.byDay = raw.split(",").map((item) => {
          const m = item
            .trim()
            .toUpperCase()
            .match(/^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/)
          if (!m) return invalid("bad BYDAY")
          const nth = m[1] ? Number(m[1]) : 0
          if (m[1] && (nth === 0 || Math.abs(nth) > 53)) invalid("bad BYDAY ordinal")
          return { day: WEEKDAYS.indexOf(m[2] as string), nth }
        })
        if (rule.byDay.length > 400) invalid("too many values")
        break
      case "BYMONTHDAY":
        rule.byMonthDay = numbers(raw, 1, 31, true)
        break
      case "BYMONTH":
        rule.byMonth = numbers(raw, 1, 12, false)
        break
      case "BYYEARDAY":
        rule.byYearDay = numbers(raw, 1, 366, true)
        break
      case "BYWEEKNO":
        rule.byWeekNo = numbers(raw, 1, 53, true)
        break
      case "BYHOUR":
        rule.byHour = numbers(raw, 0, 23, false)
        break
      case "BYMINUTE":
        rule.byMinute = numbers(raw, 0, 59, false)
        break
      case "BYSECOND":
        rule.bySecond = numbers(raw, 0, 60, false).map((s) => Math.min(s, 59))
        break
      case "BYSETPOS":
        rule.bySetPos = numbers(raw, 1, 366, true)
        break
      case "WKST": {
        const day = WEEKDAYS.indexOf(raw.toUpperCase())
        if (day === -1) invalid("bad WKST")
        rule.wkst = day
        break
      }
      default:
      // RSCALE, SKIP and vendor parts: not understood, and not a reason to refuse
    }
  }
  if (!sawFreq) invalid("FREQ is required")

  // Hours, minutes and seconds multiply: sixty of each is every second of the
  // day, on every day the rule names. No calendar has asked for more than a
  // few dozen times a day, and each one is a candidate built per day walked.
  rule.byHour = [...new Set(rule.byHour)]
  rule.byMinute = [...new Set(rule.byMinute)]
  rule.bySecond = [...new Set(rule.bySecond)]
  const times =
    (rule.byHour.length || 1) * (rule.byMinute.length || 1) * (rule.bySecond.length || 1)
  if (times > MAX_TIMES_OF_DAY) invalid("too many times of day")
  return rule
}

// calendar arithmetic, all on wall time

const dayStart = (wall: number): number => Math.floor(wall / DAY) * DAY
const weekdayOf = (day: number): number => new Date(day).getUTCDay()
const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
const yearStart = (year: number): number => Date.UTC(year, 0, 1)
const yearLength = (year: number): number =>
  Math.round((yearStart(year + 1) - yearStart(year)) / DAY)

/** When week 1 of `year` starts: the first week with at least four days in it. */
const firstWeekStart = (year: number, wkst: number): number => {
  const jan1 = yearStart(year)
  const into = (weekdayOf(jan1) - wkst + 7) % 7
  return 7 - into >= 4 ? jan1 - into * DAY : jan1 + (7 - into) * DAY
}

/** The week number of a day, and how many weeks its week-year has. */
const weekOf = (day: number, wkst: number): { no: number; total: number } => {
  const year = new Date(day).getUTCFullYear()
  const start = firstWeekStart(year, wkst)
  const next = firstWeekStart(year + 1, wkst)
  if (day >= next) {
    const after = firstWeekStart(year + 2, wkst)
    return { no: 1, total: Math.round((after - next) / WEEK) }
  }
  if (day < start) {
    const total = Math.round((start - firstWeekStart(year - 1, wkst)) / WEEK)
    return { no: total, total }
  }
  return { no: Math.floor((day - start) / WEEK) + 1, total: Math.round((next - start) / WEEK) }
}

const EMPTY_LIMIT: Record<Freq, number> = {
  YEARLY: 100,
  MONTHLY: 600,
  WEEKLY: 3_000,
  DAILY: 20_000,
  HOURLY: 100_000,
  MINUTELY: 100_000,
  SECONDLY: 100_000,
}

const MAX_PERIODS = 200_000
const LAST_YEAR = 9999

/**
 * What one walk may cost, counted in days tested and candidates built.
 *
 * The other limits count what comes out. A rule can be written to do a great
 * deal and yield almost nothing: every weekday of every year, with BYSETPOS
 * keeping the first, tests 365 days to produce one date. This bounds the work
 * itself, and a rule that reaches it simply ends there. It is a thousand years
 * of a daily rule.
 */
const MAX_WORK = 400_000

/**
 * Every occurrence the rule generates from `start`, ascending, as wall times.
 *
 * `start` is always the first one: RFC 5545 counts DTSTART as an occurrence
 * whether or not the rule would have produced it.
 *
 * `from` is a hint that nothing earlier is wanted. Without a COUNT the walk
 * jumps straight there; with one it cannot, because the count has to be spent
 * in order.
 */
export function* occurrencesOf(
  rule: Rule,
  start: number,
  options: { from?: number; until?: number | null } = {},
): Generator<number> {
  const until =
    options.until !== undefined
      ? options.until
      : rule.until
        ? rule.until.wall + (rule.until.date ? DAY - 1 : 0)
        : null
  const limit = rule.count ?? Number.POSITIVE_INFINITY

  yield start
  let emitted = 1
  if (emitted >= limit || (until !== null && start > until)) return

  const startDate = new Date(start)
  const startDay = dayStart(start)
  const startYear = startDate.getUTCFullYear()
  const startMonth = startDate.getUTCMonth()

  // What DTSTART implies when the rule names no day of its own.
  let byMonth = rule.byMonth
  let byMonthDay = rule.byMonthDay
  let byDay = rule.byDay
  const namesDay =
    rule.byWeekNo.length || rule.byYearDay.length || rule.byMonthDay.length || rule.byDay.length
  if (!namesDay) {
    if (rule.freq === "YEARLY") {
      if (!byMonth.length) byMonth = [startMonth + 1]
      byMonthDay = [startDate.getUTCDate()]
    } else if (rule.freq === "MONTHLY") byMonthDay = [startDate.getUTCDate()]
    else if (rule.freq === "WEEKLY") byDay = [{ day: startDate.getUTCDay(), nth: 0 }]
  }

  // An ordinal ("the second Tuesday") counts within the month when the rule is
  // monthly or names months, and within the year otherwise.
  const ordinalInMonth = rule.freq === "MONTHLY" || (rule.freq === "YEARLY" && byMonth.length > 0)
  const ordinals = rule.freq === "MONTHLY" || rule.freq === "YEARLY"

  const passes = (day: number): boolean => {
    const date = new Date(day)
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth()
    const monthDay = date.getUTCDate()
    if (byMonth.length && !byMonth.includes(month + 1)) return false
    if (rule.byWeekNo.length) {
      const week = weekOf(day, rule.wkst)
      if (!rule.byWeekNo.includes(week.no) && !rule.byWeekNo.includes(week.no - week.total - 1))
        return false
    }
    if (rule.byYearDay.length) {
      const yearDay = Math.round((day - yearStart(year)) / DAY) + 1
      const length = yearLength(year)
      if (!rule.byYearDay.includes(yearDay) && !rule.byYearDay.includes(yearDay - length - 1))
        return false
    }
    if (byMonthDay.length) {
      const length = daysInMonth(year, month)
      if (!byMonthDay.includes(monthDay) && !byMonthDay.includes(monthDay - length - 1))
        return false
    }
    if (byDay.length) {
      const weekday = date.getUTCDay()
      const index = ordinalInMonth ? monthDay - 1 : Math.round((day - yearStart(year)) / DAY)
      const length = ordinalInMonth ? daysInMonth(year, month) : yearLength(year)
      const fromFront = Math.floor(index / 7) + 1
      const fromBack = -(Math.floor((length - 1 - index) / 7) + 1)
      const hit = byDay.some(
        (entry) =>
          entry.day === weekday &&
          (entry.nth === 0 || !ordinals || entry.nth === fromFront || entry.nth === fromBack),
      )
      if (!hit) return false
    }
    return true
  }

  const sorted = (list: number[], fallback: number): number[] =>
    list.length ? [...new Set(list)].sort((a, b) => a - b) : [fallback]

  const hours = sorted(rule.byHour, startDate.getUTCHours())
  const minutes = sorted(rule.byMinute, startDate.getUTCMinutes())
  const seconds = sorted(rule.bySecond, startDate.getUTCSeconds())
  // times of day for the daily-and-coarser frequencies; `parseRule` bounds the product
  const times: number[] = []
  for (const h of hours)
    for (const m of minutes) for (const s of seconds) times.push(h * HOUR + m * MINUTE + s * SECOND)

  let work = 0

  const onDays = (days: number[]): number[] => {
    const out: number[] = []
    for (const day of days) {
      if (!passes(day)) continue
      for (const time of times) out.push(day + time)
    }
    work += days.length + out.length
    return out
  }

  const range = (from: number, count: number): number[] =>
    Array.from({ length: count }, (_, i) => from + i * DAY)

  const weekBase = startDay - ((startDate.getUTCDay() - rule.wkst + 7) % 7) * DAY
  const unit =
    rule.freq === "HOURLY"
      ? HOUR
      : rule.freq === "MINUTELY"
        ? MINUTE
        : rule.freq === "SECONDLY"
          ? SECOND
          : rule.freq === "WEEKLY"
            ? WEEK
            : DAY
  const fineBase = Math.floor(start / unit) * unit

  /** The candidates of period `k`, and for the fine frequencies how far to skip. */
  const period = (k: number): { at: number[]; skipTo?: number; beyond?: boolean } => {
    switch (rule.freq) {
      case "YEARLY": {
        const year = startYear + k * rule.interval
        if (year > LAST_YEAR) return { at: [], beyond: true }
        return { at: onDays(range(yearStart(year), yearLength(year))) }
      }
      case "MONTHLY": {
        const index = startYear * 12 + startMonth + k * rule.interval
        const year = Math.floor(index / 12)
        if (year > LAST_YEAR) return { at: [], beyond: true }
        const month = index % 12
        return { at: onDays(range(Date.UTC(year, month, 1), daysInMonth(year, month))) }
      }
      case "WEEKLY":
        return { at: onDays(range(weekBase + k * rule.interval * WEEK, 7)) }
      case "DAILY":
        return { at: onDays([startDay + k * rule.interval * DAY]) }
      default: {
        const at = fineBase + k * rule.interval * unit
        const day = dayStart(at)
        work += 1 + minutes.length * seconds.length
        // a whole day that cannot match is stepped over, not visited a second at a time
        if (!passes(day)) return { at: [], skipTo: day + DAY }
        const date = new Date(at)
        if (rule.byHour.length && !rule.byHour.includes(date.getUTCHours())) return { at: [] }
        if (rule.freq === "HOURLY") {
          const out: number[] = []
          for (const m of minutes) for (const s of seconds) out.push(at + m * MINUTE + s * SECOND)
          return { at: out }
        }
        if (rule.byMinute.length && !rule.byMinute.includes(date.getUTCMinutes())) return { at: [] }
        if (rule.freq === "MINUTELY") return { at: seconds.map((s) => at + s * SECOND) }
        if (rule.bySecond.length && !rule.bySecond.includes(date.getUTCSeconds())) return { at: [] }
        return { at: [at] }
      }
    }
  }

  let k = 0
  if (rule.count === null && options.from !== undefined && options.from > start) {
    const from = options.from
    if (rule.freq === "YEARLY") {
      k = Math.floor((new Date(from).getUTCFullYear() - startYear) / rule.interval) - 1
    } else if (rule.freq === "MONTHLY") {
      const target = new Date(from)
      const months = (target.getUTCFullYear() - startYear) * 12 + target.getUTCMonth() - startMonth
      k = Math.floor(months / rule.interval) - 1
    } else {
      const base = rule.freq === "WEEKLY" ? weekBase : rule.freq === "DAILY" ? startDay : fineBase
      k = Math.floor((from - base) / (rule.interval * unit)) - 1
    }
    k = Math.max(0, k)
  }

  let empty = 0
  for (let visited = 0; visited < MAX_PERIODS; visited++) {
    if (work > MAX_WORK) return
    const result = period(k)
    if (result.beyond) return

    let candidates = result.at
    if (rule.bySetPos.length && candidates.length) {
      const picked = new Set<number>()
      for (const pos of rule.bySetPos) {
        const value = candidates[pos > 0 ? pos - 1 : candidates.length + pos]
        if (value !== undefined) picked.add(value)
      }
      candidates = [...picked].sort((a, b) => a - b)
    }

    if (candidates.length) empty = 0
    else if (++empty > EMPTY_LIMIT[rule.freq]) return

    for (const at of candidates) {
      if (at <= start) continue
      if (until !== null && at > until) return
      emitted++
      yield at
      if (emitted >= limit) return
    }

    if (result.skipTo !== undefined) {
      const current = fineBase + k * rule.interval * unit
      k += Math.max(1, Math.ceil((result.skipTo - current) / (rule.interval * unit)))
    } else k++
  }
}

// describing

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const ORDINALS: Record<number, string> = {
  1: "first",
  2: "second",
  3: "third",
  4: "fourth",
  5: "fifth",
  [-1]: "last",
  [-2]: "second-to-last",
}

const joined = (items: string[]): string =>
  items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`

/**
 * A rule in words, for the invitation card and the event view. Covers what the
 * editors people use can produce and falls back to "Repeats" for the rest:
 * wrong words about when a meeting happens are worse than fewer of them.
 */
export const describeRule = (rule: Rule): string => {
  const unit = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[
    rule.freq as "DAILY"
  ]
  const exotic =
    !unit ||
    rule.byYearDay.length ||
    rule.byWeekNo.length ||
    rule.bySetPos.length ||
    rule.byHour.length ||
    rule.byMinute.length ||
    rule.bySecond.length
  if (exotic) return "Repeats"

  let text = rule.interval === 1 ? `Every ${unit}` : `Every ${rule.interval} ${unit}s`
  if (rule.freq === "DAILY" && rule.interval === 1) text = "Every day"

  const days = rule.byDay.map((d) =>
    d.nth ? `the ${ORDINALS[d.nth] ?? `${d.nth}th`} ${DAY_NAMES[d.day]}` : DAY_NAMES[d.day],
  ) as string[]
  const weekdays = rule.byDay.map((d) => d.day).sort()
  if (rule.freq === "WEEKLY" && weekdays.join() === "1,2,3,4,5" && rule.interval === 1) {
    text = "Every weekday"
  } else if (days.length) text += ` on ${joined(days)}`

  if (rule.byMonthDay.length && rule.freq !== "WEEKLY") {
    text += ` on day ${joined(rule.byMonthDay.map((d) => (d < 0 ? `${-d} from the end` : String(d))))}`
  }

  if (rule.count) text += `, ${rule.count} times`
  else if (rule.until) {
    text += `, until ${new Date(rule.until.wall).toLocaleDateString("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "short",
      day: "numeric",
    })}`
  }
  return text
}
