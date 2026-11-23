import type { MailIdentity } from "../auth/index.ts"
import {
  calendarBySlug,
  calendarFloor,
  calendarsOf,
  calendarToken,
  changesSince,
  createCalendar,
  deleteCalendar,
  deleteObject,
  headsBetween,
  isSubscription,
  type ObjectHead,
  objectByHref,
  objectHeads,
  objectsByHref,
  putObject,
  updateCalendar,
  validColor,
  validHref,
  validSlug,
  type WriteResult,
  withText,
} from "../calendars/index.ts"
import {
  conditionFailed,
  DATA_BUDGET,
  type DavContext,
  depthOf,
  encodeSegment,
  heavy,
  hrefEl,
  httpDate,
  isUniqueViolation,
  memberName,
  multistatus,
  notFoundResponse,
  notModified,
  overBudget,
  type PropRequest,
  type Props,
  preconditionOf,
  principalPath,
  privileges,
  propRequestOf,
  propsFor,
  propstat,
  READ_ONLY,
  readCapped,
  readXml,
  reply,
  report,
  reportPropRequest,
  responseFor,
  textMatches,
  tooLargeResponse,
  tooMuch,
  tooMuchOf,
  type Unsupported,
  unsupportedOf,
  wants,
  xmlReply,
} from "../dav/webdav/index.ts"
import {
  CALDAV,
  CS,
  child,
  children,
  DAV,
  el,
  ICAL,
  is,
  type XmlNode,
  type XmlOut,
} from "../dav/xml/index.ts"
import { num } from "../db/index.ts"
import { type CalObject, objectOf, occurrences } from "../ical/event/index.ts"
import {
  type Component,
  isIcalError,
  MAX_ICAL_BYTES,
  parseIcal,
  parseTimeValue,
  unescapeText,
} from "../ical/index.ts"
import type { Calendar, CalendarObject } from "../schema/index.ts"

/**
 * CalDAV — RFC 4791 over WebDAV (RFC 4918), with RFC 6578 sync.
 *
 * Several calendars per mailbox, under the tree `src/dav` dispatches:
 *
 *   /dav/calendars/<address id>/                  calendar-home-set
 *   /dav/calendars/<address id>/<slug>/           a calendar
 *   /dav/calendars/<address id>/<slug>/<name>.ics
 *
 * What it is: calendar-access. A client can discover calendars, make and remove
 * them, read and write objects, ask what falls in a span of time, and sync.
 *
 * What it is not: a scheduling server (RFC 6638). There is no schedule inbox or
 * outbox and `calendar-auto-schedule` is not advertised, so a client that
 * invites someone sends the invitation itself, by mail, as clients do against
 * any server without it. Invitations that arrive by mail are `src/invites`'.
 *
 * A subscribed calendar is served like any other and can be read by every
 * client the mailbox has, but it is a copy of somebody else's feed: nothing
 * here writes to it, and its address is never among its properties.
 */

const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL"

/** A VTIMEZONE a client sets as the calendar's default; small, and kept as written. */
const MAX_TIMEZONE_BYTES = 64 * 1024

/** Resources one multiget may name. Clients ask for fifty to a few hundred at a time. */
const MAX_MULTIGET = 5_000

/** Filters and the tests inside them that one calendar-query may carry. */
const MAX_FILTER_TESTS = 40

/** How long one calendar-query may spend matching before it says there is too much to match. */
const QUERY_BUDGET_MS = 5_000

export const calendarHomePath = (id: string): string => `/dav/calendars/${id}/`
const calendarPath = (calendar: Calendar) =>
  `${calendarHomePath(calendar.address_id)}${encodeSegment(calendar.slug)}/`
const objectPath = (calendar: Calendar, href: string) =>
  `${calendarPath(calendar)}${encodeSegment(href)}`

const tokenOf = (calendar: Calendar, value: number) => `urn:corsair:sync:${calendar.id}:${value}`

// resources

type Resource =
  | { kind: "home"; path: string }
  | { kind: "calendar"; path: string; calendar: Calendar }
  | {
      kind: "object"
      path: string
      calendar: Calendar
      object: CalendarObject | null
      href: string
    }
  /** A name under the home that nothing has yet: where MKCALENDAR is aimed. */
  | { kind: "vacant"; slug: string }

type Target = Resource | { kind: "missing" }

/** Something that is really there, which is all any method but MKCALENDAR acts on. */
type Existing = Exclude<Resource, { kind: "vacant" }>

const resolve = async (identity: MailIdentity, rest: string[]): Promise<Target> => {
  const own = identity.address.id
  const [slug, name, ...extra] = rest
  if (extra.length) return { kind: "missing" }
  if (slug === undefined) return { kind: "home", path: calendarHomePath(own) }
  if (!validSlug(slug)) return { kind: "missing" }

  const calendar = await calendarBySlug(own, slug)
  if (!calendar) return name === undefined ? { kind: "vacant", slug } : { kind: "missing" }
  if (name === undefined) return { kind: "calendar", path: calendarPath(calendar), calendar }
  if (!validHref(name)) return { kind: "missing" }
  return {
    kind: "object",
    path: objectPath(calendar, name),
    calendar,
    object: await objectByHref(calendar.id, name),
    href: name,
  }
}

// properties

const comp = (name: string): XmlOut => ({ ns: CALDAV, name: "comp", attrs: { name } })

const WRITABLE = [
  "read",
  "write",
  "write-properties",
  "write-content",
  "bind",
  "unbind",
  "read-current-user-privilege-set",
]

const homeProps = (identity: MailIdentity): Props => {
  const own = identity.address.id
  const { props, set } = propsFor()
  set(DAV, "current-user-principal", hrefEl(principalPath(own)))
  set(DAV, "resourcetype", el(DAV, "collection"))
  set(DAV, "displayname", "Calendars")
  set(DAV, "owner", hrefEl(principalPath(own)))
  set(
    DAV,
    "current-user-privilege-set",
    ...privileges("read", "bind", "unbind", ...READ_ONLY.slice(1)),
  )
  return props
}

const calendarProps = (identity: MailIdentity, calendar: Calendar): Props => {
  const own = identity.address.id
  const { props, set } = propsFor()
  const token = tokenOf(calendar, num(calendar.sync_token))
  set(DAV, "current-user-principal", hrefEl(principalPath(own)))
  set(DAV, "resourcetype", el(DAV, "collection"), el(CALDAV, "calendar"))
  set(DAV, "displayname", calendar.name)
  set(DAV, "owner", hrefEl(principalPath(own)))
  set(DAV, "sync-token", token)
  set(CS, "getctag", token)
  set(
    DAV,
    "supported-report-set",
    report(CALDAV, "calendar-multiget"),
    report(CALDAV, "calendar-query"),
    report(DAV, "sync-collection"),
  )
  set(CALDAV, "supported-calendar-component-set", ...(calendar.components ?? []).map(comp))
  set(CALDAV, "supported-calendar-data", {
    ns: CALDAV,
    name: "calendar-data",
    attrs: { "content-type": "text/calendar", version: "2.0" },
  })
  set(CALDAV, "max-resource-size", String(MAX_ICAL_BYTES))
  set(ICAL, "calendar-order", String(calendar.position))
  if (calendar.color) set(ICAL, "calendar-color", calendar.color)
  if (calendar.description) set(CALDAV, "calendar-description", calendar.description)
  if (calendar.timezone) set(CALDAV, "calendar-timezone", calendar.timezone)
  set(
    DAV,
    "current-user-privilege-set",
    // The collection itself can still be renamed, recoloured and removed —
    // that is unsubscribing — but nothing can be put into a subscription.
    ...privileges(
      ...(isSubscription(calendar)
        ? ["read", "write-properties", "unbind", "read-current-user-privilege-set"]
        : WRITABLE),
    ),
  )
  return props
}

const objectProps = (
  identity: MailIdentity,
  calendar: Calendar,
  object: ObjectHead,
  data: string | null,
): Props => {
  const { props, set } = propsFor()
  set(DAV, "current-user-principal", hrefEl(principalPath(identity.address.id)))
  set(DAV, "resourcetype")
  set(DAV, "getetag", `"${object.etag}"`)
  set(DAV, "getcontenttype", `text/calendar; charset=utf-8; component=${object.component}`)
  set(DAV, "getcontentlength", String(object.size))
  set(DAV, "getlastmodified", httpDate(object.updated_at))
  set(
    DAV,
    "current-user-privilege-set",
    ...privileges(
      ...(isSubscription(calendar)
        ? READ_ONLY
        : ["read", "write", "write-content", "read-current-user-privilege-set"]),
    ),
  )
  if (data !== null) set(CALDAV, "calendar-data", data)
  return props
}

/**
 * One response per object, loading the text only when the request names
 * calendar-data. Listing a calendar is the common case, and it never does.
 */
const objectResponses = async (
  identity: MailIdentity,
  calendar: Calendar,
  heads: ObjectHead[],
  request: PropRequest,
): Promise<XmlOut[]> => {
  const out: XmlOut[] = []
  const one = (head: ObjectHead, data: string | null) =>
    responseFor(
      objectPath(calendar, head.href),
      objectProps(identity, calendar, head, data),
      request,
    )
  if (!wants(request, CALDAV, "calendar-data")) return heads.map((head) => one(head, null))
  // Decided from the sizes on the rows, before any text is read.
  if (heads.reduce((total, head) => total + head.size, 0) > DATA_BUDGET) overBudget()
  for await (const object of withText(heads)) out.push(one(object, object.ical))
  return out
}

// methods

const propfind = async (req: Request, identity: MailIdentity, resource: Existing) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (body && !is(body, DAV, "propfind")) return reply(400, "Expected a DAV:propfind body.\n")
  if (resource.kind === "object" && !resource.object) return reply(404, "Not found.\n")

  const request = propRequestOf(body)
  const deep = depthOf(req, "1") === "1"
  if (deep && resource.kind === "calendar" && wants(request, CALDAV, "calendar-data")) {
    return heavy(() => answered(() => propfindOf(identity, resource, request, deep)))
  }
  return answered(() => propfindOf(identity, resource, request, deep))
}

/** Runs a handler and turns "more than one answer may hold" into the response that says so. */
const answered = async (work: () => Promise<Response>): Promise<Response> => {
  try {
    return await work()
  } catch (error) {
    if (tooMuchOf(error)) return tooMuch()
    throw error
  }
}

const propfindOf = async (
  identity: MailIdentity,
  resource: Existing,
  request: PropRequest,
  deep: boolean,
): Promise<Response> => {
  const responses: XmlOut[] = []

  if (resource.kind === "home") {
    responses.push(responseFor(resource.path, homeProps(identity), request))
    if (deep) {
      for (const calendar of await calendarsOf(identity.address.id)) {
        responses.push(
          responseFor(calendarPath(calendar), calendarProps(identity, calendar), request),
        )
      }
    }
  } else if (resource.kind === "calendar") {
    responses.push(responseFor(resource.path, calendarProps(identity, resource.calendar), request))
    if (deep) {
      const heads = await objectHeads(resource.calendar.id)
      responses.push(...(await objectResponses(identity, resource.calendar, heads, request)))
    }
  } else {
    const object = resource.object as CalendarObject
    const data = wants(request, CALDAV, "calendar-data") ? object.ical : null
    responses.push(
      responseFor(resource.path, objectProps(identity, resource.calendar, object, data), request),
    )
  }
  return xmlReply(207, multistatus(...responses))
}

/** A calendar-timezone value worth keeping: one VCALENDAR that defines a zone. */
const timezoneOf = (text: string): string | null => {
  if (Buffer.byteLength(text, "utf8") > MAX_TIMEZONE_BYTES) return null
  try {
    return parseIcal(text).components.some((c) => c.name === "VTIMEZONE") ? text : null
  } catch {
    return null
  }
}

/** The calendar properties a client may set, read from a `prop` element. */
type Settings = {
  name?: string
  color?: string | null
  description?: string | null
  timezone?: string | null
  position?: number
  components?: string[]
}

/** Applies one property to `settings`; false when it is not one a client may write. */
const settle = (settings: Settings, prop: XmlNode, remove: boolean): boolean => {
  const text = prop.text.trim()
  if (is(prop, DAV, "displayname")) {
    if (remove || !text) return false
    settings.name = text
    return true
  }
  if (is(prop, CALDAV, "calendar-description")) {
    settings.description = remove ? null : text || null
    return true
  }
  if (is(prop, ICAL, "calendar-color")) {
    if (!remove && !validColor(text)) return false
    settings.color = remove ? null : text
    return true
  }
  if (is(prop, ICAL, "calendar-order")) {
    if (remove || !/^-?\d{1,6}$/.test(text)) return false
    settings.position = Number(text)
    return true
  }
  if (is(prop, CALDAV, "calendar-timezone")) {
    const zone = remove ? null : timezoneOf(prop.text)
    if (!remove && !zone) return false
    settings.timezone = zone
    return true
  }
  return false
}

const proppatch = async (req: Request, resource: Existing) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (!body || !is(body, DAV, "propertyupdate"))
    return reply(400, "Expected a DAV:propertyupdate body.\n")

  // RFC 4918 makes PROPPATCH atomic: one refused property fails the rest with
  // 424 and nothing is changed.
  const settings: Settings = {}
  const ok: XmlNode[] = []
  const refused: XmlNode[] = []
  for (const op of body.children) {
    if (op.ns !== DAV || (op.name !== "set" && op.name !== "remove")) continue
    for (const prop of child(op, DAV, "prop")?.children ?? []) {
      const accepted = resource.kind === "calendar" && settle(settings, prop, op.name === "remove")
      ;(accepted ? ok : refused).push(prop)
    }
  }
  if (!refused.length && resource.kind === "calendar") {
    await updateCalendar(resource.calendar, settings)
  }

  const names = (list: XmlNode[]) => list.map((p) => el(p.ns, p.name))
  return xmlReply(
    207,
    multistatus(
      el(
        DAV,
        "response",
        hrefEl(resource.path),
        refused.length > 0 && propstat(names(refused), 403, "Forbidden"),
        ok.length > 0 &&
          (refused.length > 0
            ? propstat(names(ok), 424, "Failed Dependency")
            : propstat(names(ok), 200, "OK")),
      ),
    ),
  )
}

/**
 * MKCALENDAR (RFC 4791 5.3.1), and the extended MKCOL (RFC 5689) some clients
 * send instead. The client picks the collection's name, almost always a UUID.
 */
const mkcalendar = async (req: Request, identity: MailIdentity, target: Target, method: string) => {
  if (target.kind !== "vacant") {
    // RFC 4918 9.3.1: a name already in use is 405, anywhere else is forbidden.
    return target.kind === "calendar"
      ? reply(405, "A calendar with that name already exists.\n", { allow: ALLOW })
      : reply(403, "A calendar can only be created directly under the calendar home.\n")
  }
  const body = await readXml(req)
  if (body instanceof Response) return body

  const settings: Settings = {}
  const prop = child(child(body ?? undefined, DAV, "set"), DAV, "prop")
  if (method === "MKCOL") {
    const type = child(prop, DAV, "resourcetype")
    if (!child(type, CALDAV, "calendar")) {
      return reply(403, "Only a calendar can be created here.\n")
    }
  }
  for (const node of prop?.children ?? []) {
    if (is(node, CALDAV, "supported-calendar-component-set")) {
      settings.components = children(node, CALDAV, "comp").map((c) =>
        (c.attrs.name ?? "").toUpperCase(),
      )
      continue
    }
    // An unknown or malformed property is dropped rather than failing the whole
    // creation: the client asked for a calendar and should get one.
    settle(settings, node, false)
  }

  const result = await createCalendar(identity.address.id, {
    slug: target.slug,
    name: settings.name ?? "Calendar",
    color: settings.color,
    description: settings.description,
    timezone: settings.timezone,
    components: settings.components,
  })
  if (result.ok) return reply(201, null, { location: calendarPath(result.calendar) })
  return result.reason === "exists"
    ? reply(405, "A calendar with that name already exists.\n", { allow: ALLOW })
    : reply(507, "This mailbox has as many calendars as it can hold.\n")
}

// reports

const multiget = async (
  req: Request,
  identity: MailIdentity,
  calendar: Calendar,
  body: XmlNode,
) => {
  const request = reportPropRequest(body)
  const prefix = calendarPath(calendar)
  // Each resource once, however many times it is named. Answering every
  // repeat with the full text turned one stored megabyte into as many as the
  // request cared to ask for.
  const seen = new Set<string>()
  const asked: { raw: string; name: string | null }[] = []
  for (const node of children(body, DAV, "href").slice(0, MAX_MULTIGET)) {
    const raw = node.text.trim()
    const member = memberName(raw, req.url, prefix)
    const name = member && validHref(member) ? member : null
    const key = name ?? `?${raw}`
    if (seen.has(key)) continue
    seen.add(key)
    asked.push({ raw, name })
  }

  const data = wants(request, CALDAV, "calendar-data")
  const names = asked.map((a) => a.name).filter((n): n is string => n !== null)
  const responses = new Map<string, XmlOut>()
  let spent = 0
  for (let i = 0; i < names.length; i += 100) {
    for (const object of await objectsByHref(calendar.id, names.slice(i, i + 100))) {
      // Past the budget a member is answered 507 and the client asks again.
      if (data) spent += object.size
      const fits = spent <= DATA_BUDGET
      responses.set(
        object.href,
        fits
          ? responseFor(
              objectPath(calendar, object.href),
              objectProps(identity, calendar, object, data ? object.ical : null),
              request,
            )
          : tooLargeResponse(objectPath(calendar, object.href)),
      )
    }
  }
  return xmlReply(
    207,
    multistatus(
      ...asked.map(({ raw, name }) => (name && responses.get(name)) || notFoundResponse(raw)),
    ),
  )
}

const unsupported = (): never => {
  throw { unsupported: el(CALDAV, "supported-filter") } satisfies Unsupported
}

/** `start` and `end` of a time-range, either of which may be left open. */
const rangeOf = (node: XmlNode | undefined): { from: number; to: number } | null => {
  if (!node) return null
  const read = (value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback
    const time = parseTimeValue(value)
    // RFC 4791 9.9: both ends are UTC date-times
    return time?.utc ? time.wall : unsupported()
  }
  return {
    from: read(node.attrs.start, -8.64e15),
    to: read(node.attrs.end, 8.64e15),
  }
}

const propFilterMatches = (component: Component, filter: XmlNode): boolean => {
  const name = (filter.attrs.name ?? "").toUpperCase()
  const values = component.properties
    .filter((p) => p.name === name)
    .map((p) => unescapeText(p.value))
  if (child(filter, CALDAV, "is-not-defined")) return values.length === 0
  if (children(filter, CALDAV, "param-filter").length || child(filter, CALDAV, "time-range")) {
    unsupported()
  }
  const match = child(filter, CALDAV, "text-match")
  return match ? textMatches(values, match, CALDAV) : values.length > 0
}

/**
 * Whether one object satisfies the comp-filter for its kind.
 *
 * A time range is answered by expanding the event — the only way a recurring
 * one can be answered at all. For tasks the RFC's rules turn on four optional
 * properties in eight combinations; a range on a task matches every task, which
 * hands a client a superset it filters itself, where the opposite mistake would
 * hide someone's to-do.
 */
const kindMatches = (object: CalObject, filter: XmlNode): boolean => {
  const main = object.calendar.components.filter((c) => c.name === object.kind)
  const range = rangeOf(child(filter, CALDAV, "time-range"))
  if (range && object.kind === "VEVENT" && !occurrences(object, range.from, range.to, 1).length) {
    return false
  }
  const propFilters = children(filter, CALDAV, "prop-filter")
  const nested = children(filter, CALDAV, "comp-filter")
  return main.some(
    (component) =>
      propFilters.every((f) => propFilterMatches(component, f)) &&
      nested.every((f) => {
        const name = (f.attrs.name ?? "").toUpperCase()
        const has = component.components.some((c) => c.name === name)
        return child(f, CALDAV, "is-not-defined") ? !has : has
      }),
  )
}

/**
 * calendar-query (RFC 4791 7.8).
 *
 * The index narrows it first: a time range becomes a question about each
 * object's stored span, so a week's view of a ten-year calendar reads a week's
 * worth of text. Only what survives that is parsed.
 */
const query = async (identity: MailIdentity, calendar: Calendar, body: XmlNode) => {
  const request = reportPropRequest(body)
  const top = child(child(body, CALDAV, "filter"), CALDAV, "comp-filter")
  if (!top || (top.attrs.name ?? "").toUpperCase() !== "VCALENDAR") {
    return conditionFailed(403, el(CALDAV, "valid-filter"))
  }
  const filters = children(top, CALDAV, "comp-filter")
  const rootFilters = children(top, CALDAV, "prop-filter")
  // Every filter is tried against every property of every object, so how many
  // there may be is part of what a query costs.
  const tests = [...filters, ...rootFilters].reduce(
    (count, filter) => count + 1 + filter.children.length,
    0,
  )
  if (tests > MAX_FILTER_TESTS) return conditionFailed(403, el(CALDAV, "supported-filter"))
  const deadline = Date.now() + QUERY_BUDGET_MS

  try {
    // Which kinds can match at all, and the widest span any filter asks about.
    const wanted = new Set<string>()
    let from: number | null = null
    let to: number | null = null
    let needsText = rootFilters.length > 0
    for (const filter of filters) {
      const name = (filter.attrs.name ?? "").toUpperCase()
      if (child(filter, CALDAV, "is-not-defined")) return unsupported()
      wanted.add(name)
      const range = rangeOf(child(filter, CALDAV, "time-range"))
      if (range && name === "VEVENT") {
        from = range.from
        to = range.to
      }
      if (range || filter.children.some((c) => !is(c, CALDAV, "time-range"))) needsText = true
    }
    // More than one kind named means "an object that is all of them": none is.
    if (wanted.size > 1) return xmlReply(207, multistatus())
    const kinds = wanted.size ? [...wanted] : (calendar.components ?? [])
    const heads = await headsBetween([calendar.id], from, to, kinds)

    if (!needsText) {
      return xmlReply(
        207,
        multistatus(...(await objectResponses(identity, calendar, heads, request))),
      )
    }

    const data = wants(request, CALDAV, "calendar-data")
    const responses: XmlOut[] = []
    let spent = 0
    for await (const stored of withText(heads)) {
      // Matching is parsing and expanding, object by object. A calendar built
      // to make that slow is answered "too many to say" rather than served.
      if (Date.now() > deadline) return tooMuch()
      let object: CalObject
      try {
        const root = parseIcal(stored.ical)
        if (!rootFilters.every((f) => propFilterMatches(root, f))) continue
        object = objectOf(root)
      } catch (error) {
        if (unsupportedOf(error)) throw error
        continue
      }
      if (!filters.every((f) => kindMatches(object, f))) continue
      if (data) spent += stored.size
      if (spent > DATA_BUDGET) return tooMuch()
      responses.push(
        responseFor(
          objectPath(calendar, stored.href),
          objectProps(identity, calendar, stored, data ? stored.ical : null),
          request,
        ),
      )
    }
    return xmlReply(207, multistatus(...responses))
  } catch (error) {
    const condition = unsupportedOf(error)
    if (condition) return conditionFailed(403, condition)
    throw error
  }
}

/**
 * RFC 6578 sync-collection.
 *
 * The calendar's token is read before its changes. A write that commits between
 * the two then shows up in this answer *and* the next one, which a client
 * handles; reading them the other way round could hand out a token that
 * silently skips it.
 */
const syncCollection = async (identity: MailIdentity, calendar: Calendar, body: XmlNode) => {
  const request = reportPropRequest(body)
  const given = child(body, DAV, "sync-token")?.text.trim() ?? ""
  const current = await calendarToken(calendar.id)

  let since = 0
  if (given) {
    const match = given.match(/^urn:corsair:sync:([0-9a-f-]{36}):(\d{1,18})$/)
    const value = match ? Number(match[2]) : Number.NaN
    if (!match || match[1] !== calendar.id || value > current) {
      return conditionFailed(403, el(DAV, "valid-sync-token"))
    }
    since = value
  }

  const changed = given ? await changesSince(calendar.id, since) : await objectHeads(calendar.id)
  // Tombstones older than the floor are gone, so a token older than it cannot
  // be answered in full. Read after the changes: see `calendarFloor`.
  if (given && since < (await calendarFloor(calendar.id))) {
    return conditionFailed(403, el(DAV, "valid-sync-token"))
  }
  const live = await objectResponses(
    identity,
    calendar,
    changed.filter((o) => !o.deleted_at),
    request,
  )
  const gone = changed
    .filter((o) => o.deleted_at)
    .map((o) => notFoundResponse(objectPath(calendar, o.href)))
  return xmlReply(
    207,
    el(DAV, "multistatus", ...live, ...gone, el(DAV, "sync-token", tokenOf(calendar, current))),
  )
}

const reportMethod = async (req: Request, identity: MailIdentity, resource: Existing) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (!body) return reply(400, "REPORT needs a body.\n")
  if (resource.kind !== "calendar") return conditionFailed(403, el(DAV, "supported-report"))

  const calendar = resource.calendar
  const run = (): Promise<Response> => {
    if (is(body, CALDAV, "calendar-multiget")) return multiget(req, identity, calendar, body)
    if (is(body, CALDAV, "calendar-query")) return query(identity, calendar, body)
    if (is(body, DAV, "sync-collection")) return syncCollection(identity, calendar, body)
    return Promise.resolve(conditionFailed(403, el(DAV, "supported-report")))
  }
  // A report that asks for the objects themselves holds their text while it is
  // built; those take turns. One that asks for etags does not wait for them.
  return wants(reportPropRequest(body), CALDAV, "calendar-data")
    ? heavy(() => answered(run))
    : answered(run)
}

// objects

const READ_ONLY_REPLY = "This calendar is a subscription; it changes where it is published.\n"

const writeFailed = (result: Exclude<WriteResult, { ok: true }>) => {
  switch (result.reason) {
    case "precondition":
      return reply(412, "Precondition failed.\n")
    case "not_found":
      return reply(404, "Not found.\n")
    case "component":
      return conditionFailed(403, el(CALDAV, "supported-calendar-component"))
    case "full":
      return reply(507, "This calendar has as many entries as it can hold.\n")
    default:
      return conditionFailed(403, el(CALDAV, "no-uid-conflict", hrefEl(result.href ?? "")))
  }
}

const CALENDAR_TYPES = new Set(["text/calendar", "application/ics", "text/x-vcalendar"])

const put = async (req: Request, resource: Existing) => {
  if (resource.kind !== "object")
    return reply(405, "Only a calendar entry can be written.\n", { allow: ALLOW })
  if (isSubscription(resource.calendar)) return reply(403, READ_ONLY_REPLY)

  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
  if (type && !CALENDAR_TYPES.has(type))
    return conditionFailed(403, el(CALDAV, "supported-calendar-data"))

  let ical: string | null
  try {
    ical = await readCapped(req, MAX_ICAL_BYTES)
  } catch {
    return conditionFailed(403, el(CALDAV, "valid-calendar-data"))
  }
  if (ical === null) return conditionFailed(403, el(CALDAV, "max-resource-size"))

  let result: WriteResult
  try {
    result = await putObject({
      calendar: resource.calendar,
      href: resource.href,
      ical,
      precondition: preconditionOf(req),
    })
  } catch (error) {
    if (isIcalError(error)) return conditionFailed(403, el(CALDAV, "valid-calendar-data"))
    // Two PUTs racing on one UID both pass the in-transaction check only if the
    // index is what catches the second; it is still a UID conflict.
    if (isUniqueViolation(error)) return conditionFailed(403, el(CALDAV, "no-uid-conflict"))
    throw error
  }
  if (!result.ok) return writeFailed(result)
  return reply(result.created ? 201 : 204, null, { etag: `"${result.object.etag}"` })
}

const getObject = (req: Request, resource: Existing, head: boolean) => {
  if (resource.kind !== "object") return reply(405, "Not a calendar entry.\n", { allow: ALLOW })
  const object = resource.object
  if (!object) return reply(404, "Not found.\n")
  const etag = `"${object.etag}"`
  const headers = {
    etag,
    "content-type": `text/calendar; charset=utf-8; component=${object.component}`,
    "last-modified": httpDate(object.updated_at),
  }
  if (notModified(req, etag)) return reply(304, null, headers)
  return new Response(head ? null : object.ical, {
    status: 200,
    headers: { "cache-control": "no-store", ...headers },
  })
}

const remove = async (req: Request, resource: Existing) => {
  if (resource.kind === "calendar") {
    await deleteCalendar(resource.calendar)
    return reply(204)
  }
  if (resource.kind !== "object") return reply(403, "Only a calendar or an entry can be deleted.\n")
  if (isSubscription(resource.calendar)) return reply(403, READ_ONLY_REPLY)
  const result = await deleteObject({
    calendar: resource.calendar,
    href: resource.href,
    precondition: preconditionOf(req),
  })
  return result.ok ? reply(204) : writeFailed(result)
}

/** Everything under `/dav/calendars/<own id>/`. */
export const handleCalendars = async (ctx: DavContext): Promise<Response> => {
  const { req, identity, method } = ctx
  const target = await resolve(identity, ctx.rest)
  if (target.kind === "missing") return reply(404, "Not found.\n")
  if (method === "MKCALENDAR" || method === "MKCOL") {
    return mkcalendar(req, identity, target, method)
  }
  if (target.kind === "vacant") return reply(404, "Not found.\n")

  switch (method) {
    case "PROPFIND":
      return propfind(req, identity, target)
    case "PROPPATCH":
      return proppatch(req, target)
    case "REPORT":
      return reportMethod(req, identity, target)
    case "GET":
      return getObject(req, target, false)
    case "HEAD":
      return getObject(req, target, true)
    case "PUT":
      return put(req, target)
    case "DELETE":
      return remove(req, target)
    default:
      return reply(405, "Method not allowed.\n", { allow: ALLOW })
  }
}
