import { type Component, first, parseTime, parseTimes, prop } from "../index.ts"
import { occurrencesOf, parseRule } from "../recur/index.ts"

/**
 * Time zones: turning what a clock said somewhere into an instant, and back.
 *
 * A TZID is a label the writing client chose. Three kinds turn up, and they are
 * tried in this order:
 *
 *   1. An IANA name (`Europe/Berlin`), possibly behind a vendor prefix
 *      (`/freeassociation.sourceforge.net/Europe/Berlin`). The runtime's own
 *      zone data answers those.
 *   2. A Windows name (`W. Europe Standard Time`), which is what Outlook and
 *      Exchange write. Mapped to IANA with the CLDR table below.
 *   3. Anything else (`Customized Time Zone`) — read from the VTIMEZONE that
 *      came with it, which is the only definition there is.
 *
 * The IANA answer is preferred even when a VTIMEZONE is present: an embedded
 * definition is a snapshot of the rules on the day it was written, and a
 * recurring event outlives changes to them.
 */

const DAY = 86_400_000

export type Zone = {
  id: string
  /** Milliseconds east of UTC at this instant. */
  offsetAt: (utc: number) => number
}

export const UTC: Zone = { id: "UTC", offsetAt: () => 0 }

// iana

const formatters = new Map<string, Intl.DateTimeFormat | null>()

const formatterFor = (name: string): Intl.DateTimeFormat | null => {
  let cached = formatters.get(name)
  if (cached === undefined) {
    try {
      cached = new Intl.DateTimeFormat("en-US", {
        timeZone: name,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      })
    } catch {
      cached = null
    }
    // an attacker picks TZIDs, so the cache of rejected names is bounded too
    if (formatters.size > 2_000) formatters.clear()
    formatters.set(name, cached)
  }
  return cached
}

const ianaZone = (name: string): Zone | null => {
  const format = formatterFor(name)
  if (!format) return null
  return {
    id: format.resolvedOptions().timeZone,
    offsetAt: (utc) => {
      const fields: Record<string, number> = {}
      for (const part of format.formatToParts(utc)) {
        if (part.type !== "literal") fields[part.type] = Number(part.value)
      }
      const wall = Date.UTC(
        fields.year ?? 1970,
        (fields.month ?? 1) - 1,
        fields.day ?? 1,
        fields.hour ?? 0,
        fields.minute ?? 0,
        fields.second ?? 0,
      )
      // whole seconds only; the instant's own milliseconds are not in `wall`
      return wall - Math.floor(utc / 1000) * 1000
    },
  }
}

/** Whether the runtime knows this as a zone name. */
export const isIanaZone = (name: string): boolean =>
  /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(name) && formatterFor(name) !== null

// windows

/** CLDR `windowsZones`, the territory-neutral ("001") row of each. */
const WINDOWS: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Aleutian Standard Time": "America/Adak",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Marquesas Standard Time": "Pacific/Marquesas",
  "Alaskan Standard Time": "America/Anchorage",
  "UTC-09": "Etc/GMT+9",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "UTC-08": "Etc/GMT+8",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time (Mexico)": "America/Mazatlan",
  "Mountain Standard Time": "America/Denver",
  "Yukon Standard Time": "America/Whitehorse",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Easter Island Standard Time": "Pacific/Easter",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time (Mexico)": "America/Cancun",
  "Eastern Standard Time": "America/New_York",
  "Haiti Standard Time": "America/Port-au-Prince",
  "Cuba Standard Time": "America/Havana",
  "US Eastern Standard Time": "America/Indiana/Indianapolis",
  "Turks And Caicos Standard Time": "America/Grand_Turk",
  "Paraguay Standard Time": "America/Asuncion",
  "Atlantic Standard Time": "America/Halifax",
  "Venezuela Standard Time": "America/Caracas",
  "Central Brazilian Standard Time": "America/Cuiaba",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "Tocantins Standard Time": "America/Araguaina",
  "E. South America Standard Time": "America/Sao_Paulo",
  "SA Eastern Standard Time": "America/Cayenne",
  "Argentina Standard Time": "America/Argentina/Buenos_Aires",
  "Greenland Standard Time": "America/Nuuk",
  "Montevideo Standard Time": "America/Montevideo",
  "Magallanes Standard Time": "America/Punta_Arenas",
  "Saint Pierre Standard Time": "America/Miquelon",
  "Bahia Standard Time": "America/Bahia",
  "UTC-02": "Etc/GMT+2",
  "Mid-Atlantic Standard Time": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  UTC: "Etc/UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Sao Tome Standard Time": "Africa/Sao_Tome",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "Jordan Standard Time": "Asia/Amman",
  "GTB Standard Time": "Europe/Bucharest",
  "Middle East Standard Time": "Asia/Beirut",
  "Egypt Standard Time": "Africa/Cairo",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Syria Standard Time": "Asia/Damascus",
  "West Bank Standard Time": "Asia/Hebron",
  "South Africa Standard Time": "Africa/Johannesburg",
  "FLE Standard Time": "Europe/Kyiv",
  "Israel Standard Time": "Asia/Jerusalem",
  "South Sudan Standard Time": "Africa/Juba",
  "Kaliningrad Standard Time": "Europe/Kaliningrad",
  "Sudan Standard Time": "Africa/Khartoum",
  "Libya Standard Time": "Africa/Tripoli",
  "Namibia Standard Time": "Africa/Windhoek",
  "Arabic Standard Time": "Asia/Baghdad",
  "Turkey Standard Time": "Europe/Istanbul",
  "Arab Standard Time": "Asia/Riyadh",
  "Belarus Standard Time": "Europe/Minsk",
  "Russian Standard Time": "Europe/Moscow",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Volgograd Standard Time": "Europe/Volgograd",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Astrakhan Standard Time": "Europe/Astrakhan",
  "Azerbaijan Standard Time": "Asia/Baku",
  "Russia Time Zone 3": "Europe/Samara",
  "Mauritius Standard Time": "Indian/Mauritius",
  "Saratov Standard Time": "Europe/Saratov",
  "Georgian Standard Time": "Asia/Tbilisi",
  "Caucasus Standard Time": "Asia/Yerevan",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Ekaterinburg Standard Time": "Asia/Yekaterinburg",
  "Pakistan Standard Time": "Asia/Karachi",
  "Qyzylorda Standard Time": "Asia/Qyzylorda",
  "India Standard Time": "Asia/Kolkata",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu",
  "Central Asia Standard Time": "Asia/Almaty",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Omsk Standard Time": "Asia/Omsk",
  "Myanmar Standard Time": "Asia/Yangon",
  "SE Asia Standard Time": "Asia/Bangkok",
  "Altai Standard Time": "Asia/Barnaul",
  "W. Mongolia Standard Time": "Asia/Hovd",
  "North Asia Standard Time": "Asia/Krasnoyarsk",
  "N. Central Asia Standard Time": "Asia/Novosibirsk",
  "Tomsk Standard Time": "Asia/Tomsk",
  "China Standard Time": "Asia/Shanghai",
  "North Asia East Standard Time": "Asia/Irkutsk",
  "Singapore Standard Time": "Asia/Singapore",
  "W. Australia Standard Time": "Australia/Perth",
  "Taipei Standard Time": "Asia/Taipei",
  "Ulaanbaatar Standard Time": "Asia/Ulaanbaatar",
  "Aus Central W. Standard Time": "Australia/Eucla",
  "Transbaikal Standard Time": "Asia/Chita",
  "Tokyo Standard Time": "Asia/Tokyo",
  "North Korea Standard Time": "Asia/Pyongyang",
  "Korea Standard Time": "Asia/Seoul",
  "Yakutsk Standard Time": "Asia/Yakutsk",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Tasmania Standard Time": "Australia/Hobart",
  "Vladivostok Standard Time": "Asia/Vladivostok",
  "Lord Howe Standard Time": "Australia/Lord_Howe",
  "Bougainville Standard Time": "Pacific/Bougainville",
  "Russia Time Zone 10": "Asia/Srednekolymsk",
  "Magadan Standard Time": "Asia/Magadan",
  "Norfolk Standard Time": "Pacific/Norfolk",
  "Sakhalin Standard Time": "Asia/Sakhalin",
  "Central Pacific Standard Time": "Pacific/Guadalcanal",
  "Russia Time Zone 11": "Asia/Kamchatka",
  "New Zealand Standard Time": "Pacific/Auckland",
  "UTC+12": "Etc/GMT-12",
  "Fiji Standard Time": "Pacific/Fiji",
  "Kamchatka Standard Time": "Asia/Kamchatka",
  "Chatham Islands Standard Time": "Pacific/Chatham",
  "UTC+13": "Etc/GMT-13",
  "Tonga Standard Time": "Pacific/Tongatapu",
  "Samoa Standard Time": "Pacific/Apia",
  "Line Islands Standard Time": "Pacific/Kiritimati",
}

export const WINDOWS_ZONES: Readonly<Record<string, string>> = WINDOWS

// vtimezone

/** `+0530`, `-0800`, `+013045` as milliseconds east of UTC. */
const parseOffset = (value: string | undefined): number | null => {
  const m = value?.trim().match(/^([+-])(\d{2})(\d{2})(\d{2})?$/)
  if (!m) return null
  const ms = (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000
  return m[1] === "-" ? -ms : ms
}

type Observance = {
  /** Wall time of the first onset, read with `from`. */
  start: number
  from: number
  to: number
  rule: ReturnType<typeof parseRule> | null
  extra: number[]
}

/**
 * Whether a rule is the kind a time zone has: once a year, on a day.
 *
 * "The last Sunday of October", "the second Sunday of March", "the first
 * Sunday on or after the 8th". Every zone ever published is one of those. A
 * VTIMEZONE arrives in mail from strangers and its rule is walked for every
 * time read in that zone, so a rule that names every second of every day is
 * hours of work in a few hundred bytes. Anything else is not a zone rule and is
 * not walked; the observance then starts when it says and never recurs.
 */
const isZoneRule = (rule: NonNullable<Observance["rule"]>): boolean =>
  rule.freq === "YEARLY" &&
  rule.interval === 1 &&
  // A zone's rule ends at a date. One that ends after a count has to be walked
  // from its first year every time, which is the same bill by another route.
  rule.count === null &&
  rule.byMonth.length <= 1 &&
  rule.byDay.length <= 1 &&
  rule.byMonthDay.length <= 7 &&
  rule.byHour.length === 0 &&
  rule.byMinute.length === 0 &&
  rule.bySecond.length === 0 &&
  rule.bySetPos.length === 0 &&
  rule.byYearDay.length === 0 &&
  rule.byWeekNo.length === 0

/** Onsets one observance may list by date. Historical zones list a few dozen. */
const MAX_ONSETS = 500

const observancesOf = (vtimezone: Component): Observance[] => {
  const out: Observance[] = []
  for (const part of vtimezone.components) {
    if (part.name !== "STANDARD" && part.name !== "DAYLIGHT") continue
    const start = parseTime(first(part, "DTSTART"))
    const from = parseOffset(first(part, "TZOFFSETFROM")?.value)
    const to = parseOffset(first(part, "TZOFFSETTO")?.value)
    if (!start || from === null || to === null) continue
    let rule: Observance["rule"] = null
    try {
      const raw = first(part, "RRULE")?.value
      rule = raw ? parseRule(raw) : null
    } catch {
      rule = null
    }
    if (rule && !isZoneRule(rule)) rule = null
    const extra = part.properties
      .filter((p) => p.name === "RDATE")
      .slice(0, MAX_ONSETS)
      .flatMap(parseTimes)
      .slice(0, MAX_ONSETS)
      .map((t) => t.wall)
    out.push({ start: start.wall, from, to, rule, extra })
    if (out.length >= 64) break
  }
  return out
}

/** The latest onset of one observance at or before `utc`, as an instant. */
const lastOnset = (o: Observance, utc: number): number | null => {
  // onsets are written in the wall time of the offset being left
  const wall = utc + o.from
  let best: number | null = o.start <= wall ? o.start : null
  for (const extra of o.extra) {
    if (extra <= wall && (best === null || extra > best)) best = extra
  }
  if (o.rule && o.start <= wall) {
    // a yearly rule; anything in the last 400 days is the one in force
    let seen = 0
    for (const at of occurrencesOf(o.rule, o.start, { from: wall - 400 * DAY })) {
      if (at > wall || ++seen > 64) break
      if (best === null || at > best) best = at
    }
  }
  return best === null ? null : best - o.from
}

/**
 * A zone is built once for the VTIMEZONE that defines it, however many times
 * are read in it. An invitation may hold thousands of components naming one
 * zone, and without this each of them parsed the definition again and asked it
 * the same questions.
 */
const defined = new WeakMap<Component, Zone | null>()

const definedZone = (id: string, vtimezone: Component): Zone | null => {
  const known = defined.get(vtimezone)
  if (known !== undefined) return known

  const observances = observancesOf(vtimezone)
  if (!observances.length) {
    defined.set(vtimezone, null)
    return null
  }
  const earliest = observances.reduce((a, b) => (b.start < a.start ? b : a))
  // Offsets asked for again and again: a series asks about the same few
  // instants for every occurrence. Bounded, so a long series cannot grow it.
  const answers = new Map<number, number>()
  const zone: Zone = {
    id,
    offsetAt: (utc) => {
      const cached = answers.get(utc)
      if (cached !== undefined) return cached
      let chosen: Observance | null = null
      let chosenAt = Number.NEGATIVE_INFINITY
      for (const o of observances) {
        const at = lastOnset(o, utc)
        if (at !== null && at > chosenAt) {
          chosen = o
          chosenAt = at
        }
      }
      // before the first rule there is only what it says it replaced
      const offset = chosen ? chosen.to : earliest.from
      if (answers.size >= 4_096) answers.clear()
      answers.set(utc, offset)
      return offset
    },
  }
  defined.set(vtimezone, zone)
  return zone
}

// resolving

const fromName = (tzid: string): Zone | null => {
  const name = tzid.trim().replace(/^"|"$/g, "")
  if (!name) return null
  if (/^(utc|gmt|z|etc\/utc|etc\/gmt)$/i.test(name)) return UTC

  const mapped = WINDOWS[name]
  if (mapped) return ianaZone(mapped)
  if (isIanaZone(name)) return ianaZone(name)

  // a vendor prefix in front of an IANA name: take the longest tail that is one
  const parts = name.split("/").filter(Boolean)
  for (let i = 1; i < parts.length; i++) {
    const tail = parts.slice(i).join("/")
    if (tail.includes("/") && isIanaZone(tail)) return ianaZone(tail)
  }
  return null
}

/**
 * The zone a TZID names, or null when nothing can say. `calendar` is the
 * VCALENDAR the TZID was found in, for the VTIMEZONE that may define it.
 */
export const zoneFor = (tzid: string | null, calendar?: Component): Zone | null => {
  if (!tzid) return null
  const named = fromName(tzid)
  if (named) return named
  const definition = calendar?.components.find(
    (c) => c.name === "VTIMEZONE" && first(c, "TZID")?.value.trim() === tzid.trim(),
  )
  return definition ? definedZone(tzid, definition) : null
}

/**
 * The instant a wall-clock reading names in `zone`.
 *
 * Twice a year the answer is not one instant. A reading in the hour a clock
 * skips does not occur, and RFC 5545 3.3.5 says to read it with the offset from
 * before the gap; a reading in the hour a clock repeats occurs twice, and the
 * first is meant.
 */
export const wallToUtc = (wall: number, zone: Zone): number => {
  const before = zone.offsetAt(wall - DAY)
  const after = zone.offsetAt(wall + DAY)
  if (before === after) return wall - before
  const a = wall - before
  const b = wall - after
  const validA = zone.offsetAt(a) === before
  const validB = zone.offsetAt(b) === after
  if (validA && validB) return Math.min(a, b)
  if (validB && !validA) return b
  return a
}

export const utcToWall = (utc: number, zone: Zone): number => utc + zone.offsetAt(utc)

// writing

const offsetText = (ms: number): string => {
  const sign = ms < 0 ? "-" : "+"
  const total = Math.abs(Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const two = (n: number) => String(n).padStart(2, "0")
  return `${sign}${two(hours)}${two(minutes)}${seconds ? two(seconds) : ""}`
}

/** Every change of offset in [from, to), found by bisection on the hour. */
const transitions = (
  zone: Zone,
  from: number,
  to: number,
): { at: number; from: number; to: number }[] => {
  const out: { at: number; from: number; to: number }[] = []
  let cursor = from
  let offset = zone.offsetAt(cursor)
  while (cursor < to) {
    const next = Math.min(cursor + 20 * DAY, to)
    const nextOffset = zone.offsetAt(next)
    if (nextOffset !== offset) {
      let low = cursor
      let high = next
      while (high - low > 1000) {
        const mid = low + Math.floor((high - low) / 2000) * 1000
        if (zone.offsetAt(mid) === offset) low = mid
        else high = mid
      }
      out.push({ at: high, from: offset, to: nextOffset })
      offset = nextOffset
    }
    cursor = next
  }
  return out
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

/** "Second Sunday in March" as a BYDAY ordinal: 1..4 from the front, or -1 for last. */
const ordinalOf = (wall: number): number => {
  const d = new Date(wall)
  const day = d.getUTCDate()
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  return day + 7 > last ? -1 : Math.ceil(day / 7)
}

const stamp = (wall: number): string => {
  const d = new Date(wall)
  const two = (n: number) => String(n).padStart(2, "0")
  return `${String(d.getUTCFullYear()).padStart(4, "0")}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}T${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`
}

/**
 * A VTIMEZONE for an IANA zone, as it stands around `near`.
 *
 * RFC 5545 requires one for every TZID an object uses, and Outlook refuses an
 * invitation without it. The rules are read off the runtime's zone data: the
 * year's transitions become yearly rules when next year's fall on the same
 * weekday of the same month, and plain dated onsets when they do not.
 */
export const vtimezoneFor = (tzid: string, near: number): Component | null => {
  const zone = fromName(tzid)
  if (!zone || zone === UTC) return null

  const year = new Date(near).getUTCFullYear()
  const start = Date.UTC(year, 0, 1)
  const thisYear = transitions(zone, start, Date.UTC(year + 1, 0, 1))
  const nextYear = transitions(zone, Date.UTC(year + 1, 0, 1), Date.UTC(year + 2, 0, 1))

  const zoneComponent: Component = {
    name: "VTIMEZONE",
    properties: [prop("TZID", tzid)],
    components: [],
  }

  if (!thisYear.length) {
    const offset = zone.offsetAt(near)
    zoneComponent.components.push({
      name: "STANDARD",
      properties: [
        prop("DTSTART", "19700101T000000"),
        prop("TZOFFSETFROM", offsetText(offset)),
        prop("TZOFFSETTO", offsetText(offset)),
      ],
      components: [],
    })
    return zoneComponent
  }

  thisYear.forEach((change, index) => {
    // the onset in the wall time of the offset being left, as the spec asks
    const wall = change.at + change.from
    const again = nextYear[index]
    const againWall = again ? again.at + again.from : null
    const date = new Date(wall)
    const repeats =
      againWall !== null &&
      thisYear.length === nextYear.length &&
      new Date(againWall).getUTCMonth() === date.getUTCMonth() &&
      new Date(againWall).getUTCDay() === date.getUTCDay() &&
      ordinalOf(againWall) === ordinalOf(wall) &&
      againWall % DAY === wall % DAY

    const properties = [
      prop("DTSTART", stamp(wall)),
      prop("TZOFFSETFROM", offsetText(change.from)),
      prop("TZOFFSETTO", offsetText(change.to)),
    ]
    if (repeats) {
      properties.push(
        prop(
          "RRULE",
          `FREQ=YEARLY;BYMONTH=${date.getUTCMonth() + 1};BYDAY=${ordinalOf(wall)}${WEEKDAYS[date.getUTCDay()]}`,
        ),
      )
    } else if (againWall !== null) {
      properties.push(prop("RDATE", stamp(againWall)))
    }
    zoneComponent.components.push({
      // more east after the change than before is the daylight half
      name: change.to > change.from ? "DAYLIGHT" : "STANDARD",
      properties,
      components: [],
    })
  })
  return zoneComponent
}
