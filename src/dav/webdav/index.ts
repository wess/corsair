import type { MailIdentity } from "../../auth/index.ts"
import {
  CS,
  child,
  DAV,
  el,
  isXmlError,
  parseXml,
  serializeXml,
  type XmlNode,
  type XmlOut,
} from "../xml/index.ts"

/**
 * The WebDAV (RFC 4918) machinery CardDAV and CalDAV both stand on: replies,
 * bounded request bodies, and turning a set of property values into the
 * `propstat` answer a PROPFIND or REPORT asked for.
 *
 * Nothing here knows what a contact or an event is. A protocol module resolves
 * a path to its own kind of resource, says what that resource's properties are,
 * and hands the values to `responseFor`.
 */

/** What a protocol module is handed once the request is authenticated. */
export type DavContext = {
  req: Request
  identity: MailIdentity
  method: string
  /** Decoded path segments after `/dav/<area>/<address id>/`. */
  rest: string[]
}

export const ROOT = "/dav/"
export const MAX_XML_BYTES = 1024 * 1024

export const principalPath = (id: string): string => `/dav/principals/${id}/`

/** Percent-encodes everything that is not a path character (RFC 3986 `pchar`). */
export const encodeSegment = (segment: string): string =>
  Array.from(new TextEncoder().encode(segment))
    .map((byte) => {
      const ch = String.fromCharCode(byte)
      return /[A-Za-z0-9\-._~!$&'()*+,;=:@]/.test(ch) && byte < 0x80
        ? ch
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
    })
    .join("")

export const segmentsOf = (pathname: string): string[] | null => {
  try {
    return pathname
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
  } catch {
    return null
  }
}

// responses

const XML_TYPE = "application/xml; charset=utf-8"

export const reply = (
  status: number,
  body: string | null = null,
  headers: Record<string, string> = {},
): Response =>
  new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      ...(body !== null ? { "content-type": "text/plain; charset=utf-8" } : {}),
      ...headers,
    },
  })

export const xmlReply = (
  status: number,
  root: XmlOut,
  headers: Record<string, string> = {},
): Response => reply(status, serializeXml(root), { "content-type": XML_TYPE, ...headers })

/** A failed precondition named in the body, which is how WebDAV says *which* one. */
export const conditionFailed = (status: number, ...condition: XmlOut[]): Response =>
  xmlReply(status, el(DAV, "error", ...condition))

export const multistatus = (...responses: (XmlOut | null | false)[]): XmlOut =>
  el(DAV, "multistatus", ...responses)

export const statusLine = (code: number, text: string): XmlOut =>
  el(DAV, "status", `HTTP/1.1 ${code} ${text}`)

export const propstat = (props: XmlOut[], code: number, text: string): XmlOut =>
  el(DAV, "propstat", el(DAV, "prop", ...props), statusLine(code, text))

export const hrefEl = (path: string): XmlOut => el(DAV, "href", path)

export const notFoundResponse = (href: string): XmlOut =>
  el(DAV, "response", hrefEl(href), statusLine(404, "Not Found"))

/**
 * What one response may carry of stored objects' own text.
 *
 * A multistatus is built whole before it is sent, so everything in it is in
 * memory at once, and a REPORT that names `calendar-data` for a full calendar
 * is the whole calendar. Past this the client is told the answer is too big,
 * which is the standard way to make it ask in pieces: every syncing client
 * already does, by etag first and then a multiget of what changed.
 */
export const DATA_BUDGET = 32 * 1024 * 1024

/** Thrown where a response is being assembled; `tooMuchOf` and `tooMuch` are how a handler answers it. */
export const overBudget = (): never => {
  throw { tooMuch: true }
}

export const tooMuchOf = (error: unknown): boolean =>
  Boolean((error as { tooMuch?: boolean } | null)?.tooMuch)

/** RFC 4791 7.8 and RFC 6578 3.6: more matched than one answer may hold. */
export const tooMuch = (): Response =>
  conditionFailed(507, el(DAV, "number-of-matches-within-limits"))

/** One member of a multiget that did not fit; the client asks for it again. */
export const tooLargeResponse = (href: string): XmlOut =>
  el(DAV, "response", hrefEl(href), statusLine(507, "Insufficient Storage"))

const HEAVY_SLOTS = 4
const HEAVY_WAITERS = 64
let heavyRunning = 0
const heavyWaiting: (() => void)[] = []

/**
 * Runs a request that will hold objects' text in memory, a few at a time across
 * the whole process.
 *
 * The budget above bounds one response; this bounds how many are being built at
 * once, which is what bounds the process. Listings by etag never come through
 * here, so a thousand phones checking for changes at the top of the hour do not
 * queue behind each other.
 */
export const heavy = async (work: () => Promise<Response>): Promise<Response> => {
  if (heavyRunning >= HEAVY_SLOTS) {
    if (heavyWaiting.length >= HEAVY_WAITERS) {
      return reply(503, "Busy; try again shortly.\n", { "retry-after": "5" })
    }
    // woken by a finishing request, which hands its slot straight over
    await new Promise<void>((resolve) => heavyWaiting.push(resolve))
  } else heavyRunning++
  try {
    return await work()
  } finally {
    const next = heavyWaiting.shift()
    if (next) next()
    else heavyRunning--
  }
}

export const privileges = (...names: string[]): XmlOut[] =>
  names.map((name) => el(DAV, "privilege", el(DAV, name)))

export const READ_ONLY = ["read", "read-current-user-privilege-set"] as const

export const report = (ns: string, name: string): XmlOut =>
  el(DAV, "supported-report", el(DAV, "report", el(ns, name)))

export const httpDate = (value: Date): string => value.toUTCString()

// properties

export type PropName = { ns: string; name: string }

/**
 * Property values for one resource, keyed `ns|name`. A property absent from the
 * map comes back under a 404 propstat, which is how a client learns it is not
 * supported here.
 */
export type Props = Map<string, (XmlOut | string)[]>

export const propKey = (p: PropName): string => `${p.ns}|${p.name}`

/** A fresh property map with a `set` that reads like the property it writes. */
export const propsFor = (): {
  props: Props
  set: (ns: string, name: string, ...value: (XmlOut | string)[]) => void
} => {
  const props: Props = new Map()
  return { props, set: (ns, name, ...value) => void props.set(`${ns}|${name}`, value) }
}

export type PropRequest =
  | { mode: "prop"; props: PropName[] }
  | { mode: "allprop" }
  | { mode: "propname" }

export const propRequestOf = (root: XmlNode | null): PropRequest => {
  if (!root) return { mode: "allprop" }
  if (child(root, DAV, "propname")) return { mode: "propname" }
  const prop = child(root, DAV, "prop")
  if (prop) return { mode: "prop", props: prop.children.map((c) => ({ ns: c.ns, name: c.name })) }
  return { mode: "allprop" }
}

/** A REPORT names its properties the same way, minus the wrapping element. */
export const reportPropRequest = (body: XmlNode): PropRequest => {
  if (child(body, DAV, "allprop")) return { mode: "allprop" }
  if (child(body, DAV, "propname")) return { mode: "propname" }
  const prop = child(body, DAV, "prop")
  return { mode: "prop", props: prop?.children.map((c) => ({ ns: c.ns, name: c.name })) ?? [] }
}

/** Whether the request names this property outright — how a client asks for the expensive ones. */
export const wants = (request: PropRequest, ns: string, name: string): boolean =>
  request.mode === "prop" && request.props.some((p) => p.ns === ns && p.name === name)

/** What `allprop` returns: the cheap, standard properties, never a resource's data. */
const ALLPROP: PropName[] = [
  { ns: DAV, name: "resourcetype" },
  { ns: DAV, name: "displayname" },
  { ns: DAV, name: "getetag" },
  { ns: DAV, name: "getcontenttype" },
  { ns: DAV, name: "getcontentlength" },
  { ns: DAV, name: "getlastmodified" },
  { ns: DAV, name: "sync-token" },
  { ns: CS, name: "getctag" },
]

export const responseFor = (path: string, values: Props, request: PropRequest): XmlOut => {
  if (request.mode === "propname") {
    const names = [...values.keys()].map((k) => {
      const [ns = "", name = ""] = k.split("|")
      return el(ns, name)
    })
    return el(DAV, "response", hrefEl(path), propstat(names, 200, "OK"))
  }

  const wanted =
    request.mode === "allprop" ? ALLPROP.filter((p) => values.has(propKey(p))) : request.props
  const found: XmlOut[] = []
  const missing: XmlOut[] = []
  for (const p of wanted) {
    const value = values.get(propKey(p))
    if (value) found.push(el(p.ns, p.name, ...value))
    else missing.push(el(p.ns, p.name))
  }
  return el(
    DAV,
    "response",
    hrefEl(path),
    found.length > 0 && propstat(found, 200, "OK"),
    missing.length > 0 && propstat(missing, 404, "Not Found"),
  )
}

// request bodies

/**
 * Reads at most `limit` bytes, and refuses anything larger without buffering it.
 * The server's own body limit is sized for 25 MB messages; no DAV body here is
 * anywhere near that.
 */
export const readCapped = async (req: Request, limit: number): Promise<string | null> => {
  const declared = Number(req.headers.get("content-length") ?? "0")
  if (declared > limit) return null
  if (!req.body) return ""
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
}

export const readXml = async (req: Request): Promise<XmlNode | null | Response> => {
  let body: string | null
  try {
    body = await readCapped(req, MAX_XML_BYTES)
  } catch {
    return reply(400, "Request body is not UTF-8.\n")
  }
  if (body === null) return reply(413, "Request body too large.\n")
  if (!body.trim()) return null
  try {
    return parseXml(body)
  } catch (error) {
    if (isXmlError(error)) return reply(400, `${(error as Error).message}\n`)
    throw error
  }
}

export const depthOf = (req: Request, fallback: "0" | "1"): "0" | "1" => {
  const depth = req.headers.get("depth")?.trim().toLowerCase()
  if (depth === "0") return "0"
  // "infinity" is answered as 1: nothing here nests deeper than a collection.
  if (depth === "1" || depth === "infinity") return "1"
  return fallback
}

export const preconditionOf = (
  req: Request,
): { ifMatch: string | null; ifNoneMatch: string | null } => ({
  ifMatch: req.headers.get("if-match"),
  ifNoneMatch: req.headers.get("if-none-match"),
})

/** Whether an If-None-Match header already names this etag: the 304 case of a GET. */
export const notModified = (req: Request, etag: string): boolean =>
  Boolean(
    req.headers
      .get("if-none-match")
      ?.split(",")
      .some((v) => v.trim().replace(/^W\//, "") === etag || v.trim() === "*"),
  )

/**
 * The resource name an `href` in a REPORT body points at, if it is directly
 * inside `prefix`. Clients send absolute URLs and bare paths both.
 */
export const memberName = (raw: string, base: string, prefix: string): string | undefined => {
  let path = ""
  try {
    path = new URL(raw, base).pathname
  } catch {
    return undefined
  }
  return path.startsWith(prefix) ? segmentsOf(path.slice(prefix.length))?.[0] : undefined
}

/** A violated 23505: the unique index caught what an in-transaction check raced past. */
export const isUniqueViolation = (error: unknown): boolean =>
  (error as { errno?: string; code?: string } | null)?.errno === "23505" ||
  (error as { code?: string } | null)?.code === "23505"

// text matching, shared by addressbook-query and calendar-query

const COLLATIONS = new Set(["i;unicode-casemap", "i;ascii-casemap", "i;octet"])

/** Thrown out of a filter the server cannot evaluate; carries the precondition to answer with. */
export type Unsupported = { unsupported: XmlOut }

export const unsupportedOf = (error: unknown): XmlOut | null =>
  (error as Partial<Unsupported> | null)?.unsupported ?? null

/**
 * One `text-match` element against a property's values. `ns` is the protocol's
 * namespace, for the precondition named when the collation or match type is not
 * one this server has.
 */
export const textMatches = (values: string[], match: XmlNode, ns: string): boolean => {
  const collation = match.attrs.collation ?? "i;unicode-casemap"
  if (!COLLATIONS.has(collation))
    throw { unsupported: el(ns, "supported-collation") } satisfies Unsupported
  const fold = collation === "i;octet" ? (s: string) => s : (s: string) => s.toLowerCase()
  const needle = fold(match.text)
  const type = match.attrs["match-type"] ?? "contains"
  const test = (value: string) => {
    const hay = fold(value)
    switch (type) {
      case "equals":
        return hay === needle
      case "starts-with":
        return hay.startsWith(needle)
      case "ends-with":
        return hay.endsWith(needle)
      case "contains":
        return hay.includes(needle)
      default:
        throw { unsupported: el(ns, "supported-filter") } satisfies Unsupported
    }
  }
  const hit = values.some(test)
  return match.attrs["negate-condition"] === "yes" ? !hit : hit
}
