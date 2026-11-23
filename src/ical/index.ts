/**
 * iCalendar (RFC 5545) as a tree of components and content lines.
 *
 * Everything else about calendars is built on this: the store keeps the text a
 * client wrote, CalDAV serves it back byte for byte, and the webmail, the
 * invitation reader and the feed importer all read it through `parseIcal`.
 *
 * A property keeps the line it was written as. Editing an event replaces the
 * properties the editor knows and writes every other one back untouched, so a
 * conference link, a colour, or a vendor's `X-` property some other client put
 * there survives a change of title made here.
 *
 * All of it is attacker-supplied — a PUT from a client, a subscribed feed, an
 * invitation in the mail — so the parser is bounded in size, lines, depth and
 * component count, and `prop` refuses to let a value carry a line break into
 * the output. That last one is the header-injection bug in calendar form: a
 * summary of "Lunch\r\nATTENDEE:mailto:everyone@…" must stay a summary.
 */

/** A calendar object with a few inline attachments; the cap most servers use. */
export const MAX_ICAL_BYTES = 1024 * 1024

const MAX_LINES = 20_000
const MAX_DEPTH = 6
const MAX_COMPONENTS = 2_000
const MAX_PARAMS = 64
const MAX_PARAM_VALUES = 1_000

export type Property = {
  name: string
  params: Record<string, string[]>
  /** As written, still escaped: how to unescape depends on the property's type. */
  value: string
  /** The unfolded content line, written back as is. */
  line: string
}

export type Component = {
  name: string
  properties: Property[]
  components: Component[]
}

const invalid = (message: string): never => {
  throw Object.assign(new Error(`invalid iCalendar: ${message}`), { ical: true })
}

export const isIcalError = (error: unknown): boolean =>
  Boolean((error as { ical?: boolean } | null)?.ical)

// content lines

/** Splits on `sep` outside double quotes: a parameter value may hold `:` `;` or `,`. */
const splitUnquoted = (input: string, sep: string): string[] => {
  const out: string[] = []
  let quoted = false
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '"') quoted = !quoted
    else if (ch === sep && !quoted) {
      out.push(input.slice(start, i))
      start = i + 1
    }
  }
  out.push(input.slice(start))
  return out
}

/** RFC 6868: the only way a parameter value can carry a quote or a newline. */
const decodeParam = (value: string): string =>
  value
    .replace(/^"|"$/g, "")
    .replace(/\^([n'^])/g, (_, c: string) => (c === "n" ? "\n" : c === "'" ? '"' : "^"))

const encodeParam = (value: string): string => {
  const safe = value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
    .replace(/\^/g, "^^")
    .replace(/\r?\n/g, "^n")
    .replace(/"/g, "^'")
  return /[:;,]/.test(safe) ? `"${safe}"` : safe
}

const parseLine = (line: string): Property => {
  let quoted = false
  let colon = -1
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted
    else if (line[i] === ":" && !quoted) {
      colon = i
      break
    }
  }
  if (colon <= 0) invalid(`not a content line: ${line.slice(0, 40)}`)

  const [head = "", ...rawParams] = splitUnquoted(line.slice(0, colon), ";")
  const name = head.toUpperCase()
  if (!/^[A-Z0-9-]+$/.test(name)) invalid(`bad property name: ${name.slice(0, 40)}`)

  // No real property carries more than a handful. Unbounded, a line of a
  // hundred thousand `;A=1` is a megabyte that takes minutes to read.
  if (rawParams.length > MAX_PARAMS) invalid("too many parameters on one line")
  const params: Record<string, string[]> = {}
  for (const raw of rawParams) {
    const eq = raw.indexOf("=")
    const key = (eq === -1 ? raw : raw.slice(0, eq)).toUpperCase()
    if (!key) continue
    const values = eq === -1 ? [] : splitUnquoted(raw.slice(eq + 1), ",").map(decodeParam)
    // appended in place: rebuilding the list per repeat is quadratic in the repeats
    const list = params[key]
    if (list) list.push(...values.slice(0, MAX_PARAM_VALUES))
    else params[key] = values.slice(0, MAX_PARAM_VALUES)
  }
  return { name, params, value: line.slice(colon + 1), line }
}

/**
 * Every VCALENDAR in the text. A feed may hold several; a calendar object
 * resource holds exactly one, which is what `parseIcal` insists on.
 */
export const parseCalendars = (text: string): Component[] => {
  if (text.length > MAX_ICAL_BYTES * 8) invalid("too large")
  const lines = text
    .replace(/^﻿/, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n")
  if (lines.length > MAX_LINES * 8) invalid("too many lines")

  const roots: Component[] = []
  const stack: Component[] = []
  let count = 0

  for (const line of lines) {
    if (line.length === 0) continue
    const upper = line.length < 64 ? line.toUpperCase() : ""
    if (upper.startsWith("BEGIN:")) {
      const name = upper.slice(6).trim()
      if (!/^[A-Z0-9-]+$/.test(name)) invalid("bad component name")
      if (stack.length === 0 && name !== "VCALENDAR") invalid("does not start with BEGIN:VCALENDAR")
      if (stack.length >= MAX_DEPTH) invalid("nested too deeply")
      if (++count > MAX_COMPONENTS * 8) invalid("too many components")
      const component: Component = { name, properties: [], components: [] }
      const parent = stack[stack.length - 1]
      if (parent) parent.components.push(component)
      else roots.push(component)
      stack.push(component)
      continue
    }
    if (upper.startsWith("END:")) {
      const open = stack.pop()
      if (!open || open.name !== upper.slice(4).trim()) invalid("END does not match BEGIN")
      continue
    }
    const current = stack[stack.length - 1]
    if (!current) invalid("content outside VCALENDAR")
    ;(current as Component).properties.push(parseLine(line))
  }
  if (stack.length) invalid("unterminated component")
  if (!roots.length) invalid("no VCALENDAR")
  return roots
}

const countOf = (component: Component): number =>
  1 + component.components.reduce((n, c) => n + countOf(c), 0)

const linesOf = (component: Component): number =>
  component.properties.length + component.components.reduce((n, c) => n + linesOf(c), 2)

/** Exactly one VCALENDAR, within the limits a stored object is held to. */
export const parseIcal = (text: string): Component => {
  if (Buffer.byteLength(text, "utf8") > MAX_ICAL_BYTES) invalid("too large")
  const roots = parseCalendars(text)
  if (roots.length !== 1) invalid("more than one VCALENDAR")
  const root = roots[0] as Component
  if (countOf(root) > MAX_COMPONENTS) invalid("too many components")
  if (linesOf(root) > MAX_LINES) invalid("too many lines")
  return root
}

/**
 * 75 octets a line (RFC 5545 3.1), counted in UTF-8 and never splitting a
 * character: a client that unfolds half a code point shows mojibake.
 */
const fold = (line: string): string => {
  // as many bytes as characters means all ASCII, and then length is the octet count
  if (line.length <= 75 && Buffer.byteLength(line, "utf8") === line.length) return line
  const out: string[] = []
  let current = ""
  let bytes = 0
  let limit = 75
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8")
    if (bytes + size > limit) {
      out.push(current)
      current = ""
      bytes = 0
      // the leading space of a continuation line counts toward its 75
      limit = 74
    }
    current += ch
    bytes += size
  }
  out.push(current)
  return out.join("\r\n ")
}

const emit = (component: Component): string[] => [
  `BEGIN:${component.name}`,
  ...component.properties.map((p) => fold(p.line)),
  ...component.components.flatMap(emit),
  `END:${component.name}`,
]

export const serializeIcal = (root: Component): string => `${emit(root).join("\r\n")}\r\n`

// building

/**
 * A new property. No control character survives into the line — a CR or LF in
 * a value here would end the property and start whatever follows it.
 */
export const prop = (
  name: string,
  value: string,
  params: Record<string, string | string[]> = {},
): Property => {
  const cleanName = name.toUpperCase().replace(/[^A-Z0-9-]/g, "")
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
  const cleanValue = value.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, "")
  const list: Record<string, string[]> = {}
  let head = cleanName
  for (const [rawKey, rawValue] of Object.entries(params)) {
    const key = rawKey.toUpperCase().replace(/[^A-Z0-9-]/g, "")
    const values = (Array.isArray(rawValue) ? rawValue : [rawValue]).filter((v) => v !== "")
    if (!key || !values.length) continue
    list[key] = values
    head += `;${key}=${values.map(encodeParam).join(",")}`
  }
  return { name: cleanName, params: list, value: cleanValue, line: `${head}:${cleanValue}` }
}

/** RFC 5545 3.3.11 TEXT escaping. */
export const escapeText = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")

export const unescapeText = (value: string): string =>
  value.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c))

/** A TEXT property: the value is escaped here, so callers pass what a person typed. */
export const textProp = (
  name: string,
  value: string,
  params: Record<string, string | string[]> = {},
): Property => prop(name, escapeText(value), params)

// reading

export const first = (component: Component, name: string): Property | undefined =>
  component.properties.find((p) => p.name === name)

export const all = (component: Component, name: string): Property[] =>
  component.properties.filter((p) => p.name === name)

export const param = (property: Property | undefined, name: string): string | null =>
  property?.params[name]?.[0] ?? null

export const textOf = (component: Component, name: string): string | null => {
  const found = first(component, name)
  return found ? unescapeText(found.value) : null
}

/** Replaces every property called `name` with `next` (or removes them all). */
export const setProp = (component: Component, name: string, ...next: Property[]): void => {
  const at = component.properties.findIndex((p) => p.name === name)
  const kept = component.properties.filter((p) => p.name !== name)
  kept.splice(at === -1 ? kept.length : Math.min(at, kept.length), 0, ...next)
  component.properties = kept
}

export const cloneComponent = (component: Component): Component => ({
  name: component.name,
  properties: component.properties.map((p) => ({ ...p, params: { ...p.params } })),
  components: component.components.map(cloneComponent),
})

// values

const DAY = 86_400_000

/**
 * A DATE or DATE-TIME as written.
 *
 * `wall` is the clock reading as if it were UTC. Recurrence is arithmetic on
 * what the clock says — "every Monday at nine" stays at nine across a DST
 * change — so it is done on wall times and converted to an instant at the end.
 */
export type ICalTime = {
  wall: number
  /** A VALUE=DATE: an all-day value with no time of day. */
  date: boolean
  /** Written with a trailing Z. */
  utc: boolean
  /** The TZID parameter. Null with `utc` false is floating time. */
  tzid: string | null
}

export const parseTimeValue = (value: string, tzid: string | null = null): ICalTime | null => {
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/)
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const isDate = m[4] === undefined
  const [hour, minute, second] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)]
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 60) return null
  const wall = Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59))
  // Date.UTC rolls an impossible day (Feb 30) over into the next month
  if (new Date(wall).getUTCDate() !== day) return null
  const utc = m[7] === "Z"
  return { wall, date: isDate, utc, tzid: isDate || utc ? null : tzid }
}

export const parseTime = (property: Property | undefined): ICalTime | null =>
  property ? parseTimeValue(property.value, param(property, "TZID")) : null

/** A property that may list several values (EXDATE, RDATE). Periods are skipped. */
export const parseTimes = (property: Property): ICalTime[] =>
  property.value
    .split(",")
    .map((v) => parseTimeValue(v.split("/")[0] ?? "", param(property, "TZID")))
    .filter((t): t is ICalTime => t !== null)

const pad = (n: number, width = 2): string => String(n).padStart(width, "0")

export const formatDate = (wall: number): string => {
  const d = new Date(wall)
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
}

export const formatDateTime = (wall: number, utc = false): string => {
  const d = new Date(wall)
  return `${formatDate(wall)}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${utc ? "Z" : ""}`
}

export const formatTime = (time: Pick<ICalTime, "wall" | "date" | "utc">): string =>
  time.date ? formatDate(time.wall) : formatDateTime(time.wall, time.utc)

/** DTSTART, DTEND, RECURRENCE-ID and friends, with the parameters their form needs. */
export const timeProp = (name: string, time: ICalTime): Property =>
  prop(
    name,
    formatTime(time),
    time.date ? { VALUE: "DATE" } : time.tzid && !time.utc ? { TZID: time.tzid } : {},
  )

/**
 * A DURATION in milliseconds. Days and weeks are nominal — 24 hours on the
 * wall clock — which is what adding them to a wall time wants.
 */
export const parseDuration = (value: string): number | null => {
  const m = value
    .trim()
    .match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i)
  if (!m || value.trim().length < 3) return null
  const total =
    Number(m[2] ?? 0) * 7 * DAY +
    Number(m[3] ?? 0) * DAY +
    Number(m[4] ?? 0) * 3_600_000 +
    Number(m[5] ?? 0) * 60_000 +
    Number(m[6] ?? 0) * 1000
  if (!Number.isFinite(total)) return null
  return m[1] === "-" ? -total : total
}

export const formatDuration = (ms: number): string => {
  const sign = ms < 0 ? "-" : ""
  let rest = Math.abs(Math.round(ms / 1000))
  const days = Math.floor(rest / 86_400)
  rest -= days * 86_400
  const hours = Math.floor(rest / 3600)
  rest -= hours * 3600
  const minutes = Math.floor(rest / 60)
  const seconds = rest - minutes * 60
  const time = `${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${seconds ? `${seconds}S` : ""}`
  if (!days && !time) return "PT0S"
  return `${sign}P${days ? `${days}D` : ""}${time ? `T${time}` : ""}`
}

/** A calendar address (`mailto:someone@example.com`) as a bare, lowercased email. */
export const emailOf = (value: string): string | null => {
  const address = value
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase()
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(address) && address.length <= 320 ? address : null
}
