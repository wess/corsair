import { createDbRateLimit } from "@wess/atlas/security"
import { ipOf } from "../api/pipes/index.ts"
import {
  authenticateAddress,
  isBanned,
  type MailIdentity,
  recordAuthFailure,
} from "../auth/index.ts"
import { calendarHomePath, handleCalendars } from "../caldav/index.ts"
import { bookHomePath, handleBooks } from "../carddav/index.ts"
import { contactsAllowed } from "../contacts/index.ts"
import { db } from "../db/index.ts"
import {
  conditionFailed,
  hrefEl,
  multistatus,
  principalPath,
  privileges,
  propRequestOf,
  propsFor,
  READ_ONLY,
  ROOT,
  readXml,
  reply,
  responseFor,
  segmentsOf,
  xmlReply,
} from "./webdav/index.ts"
import { CALDAV, CARDDAV, CS, DAV, el, is } from "./xml/index.ts"

/**
 * The `/dav/` tree: contacts (CardDAV, `src/carddav`) and calendars (CalDAV,
 * `src/caldav`) for one mailbox, behind one sign-in.
 *
 *   /dav/                              context path (RFC 6764)
 *   /dav/principals/<address id>/      the principal: who you are, where your things live
 *   /dav/addressbooks/<address id>/…   CardDAV
 *   /dav/calendars/<address id>/…      CalDAV
 *
 * Handled ahead of the Atlas router, because the router knows nothing of
 * PROPFIND or REPORT and would hand an XML body to a JSON parser. It still runs
 * inside `buildFetch`, so the security headers and `checkOrigin` apply: a DAV
 * client sends no Origin and passes; a browser on another site trying a PUT or
 * DELETE does send one and is refused.
 *
 * Authentication is HTTP Basic, through `authenticateAddress` like every other
 * mail protocol — the failure ban, the verify gate, app passwords, and the
 * agent and linked-account rules all come with it. Never a cookie: a cookie
 * would make every DAV write a cross-site request forgery away from happening.
 */

const REALM = 'Basic realm="Corsair", charset="UTF-8"'

/**
 * Requests a second one mailbox may make of this tree. A phone catching up on a
 * large calendar sends a few dozen in a burst; this is well above that, and
 * well below what a script holding a valid password could otherwise ask for.
 */
const DAV_RATE = 60
const limiter = createDbRateLimit({ db: db() })
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL"

const unauthorized = () => reply(401, "Authentication required.\n", { "www-authenticate": REALM })

const authenticate = async (req: Request): Promise<MailIdentity | Response> => {
  const header = req.headers.get("authorization")
  const basic = header?.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i)?.[1]
  if (!basic) return unauthorized()

  const decoded = Buffer.from(basic, "base64").toString("utf8")
  const colon = decoded.indexOf(":")
  if (colon === -1) return unauthorized()

  const ip = ipOf({ request: req } as never)
  if (await isBanned(ip, "dav")) return unauthorized()

  const username = decoded.slice(0, colon)
  let identity: MailIdentity | null
  try {
    identity = await authenticateAddress(username, decoded.slice(colon + 1), ip, "dav")
  } catch (error) {
    // The verify gate is full. That is load, not a wrong password.
    if ((error as { statusCode?: number }).statusCode === 429) {
      return reply(503, "Busy; try again shortly.\n", { "retry-after": "5" })
    }
    throw error
  }
  if (!identity) {
    await recordAuthFailure(ip, "dav", username).catch(() => {})
    return unauthorized()
  }
  // One rule for both halves of the tree: `calendarsAllowed` is this same test.
  if (!contactsAllowed(identity.address)) {
    return reply(403, "This mailbox has no address book or calendar.\n")
  }
  return identity
}

/**
 * The two resources neither protocol owns. A client is given a hostname, finds
 * the root, is told who it is, and asks the principal where each kind of
 * collection lives — so both home sets are named on both.
 */
const shared = (identity: MailIdentity, kind: "root" | "principal") => {
  const own = identity.address.id
  const { props, set } = propsFor()
  set(DAV, "current-user-principal", hrefEl(principalPath(own)))
  set(DAV, "principal-collection-set", hrefEl("/dav/principals/"))
  set(CARDDAV, "addressbook-home-set", hrefEl(bookHomePath(own)))
  set(CALDAV, "calendar-home-set", hrefEl(calendarHomePath(own)))
  set(DAV, "current-user-privilege-set", ...privileges(...READ_ONLY))
  if (kind === "root") {
    set(DAV, "resourcetype", el(DAV, "collection"))
    return props
  }
  set(DAV, "resourcetype", el(DAV, "principal"))
  set(DAV, "displayname", identity.address.name || identity.email)
  set(DAV, "principal-URL", hrefEl(principalPath(own)))
  set(CS, "email-address-set", el(CS, "email-address", identity.email))
  // Who this principal is in an ORGANIZER or ATTENDEE line.
  set(CALDAV, "calendar-user-address-set", hrefEl(`mailto:${identity.email}`))
  return props
}

const sharedResource = async (
  req: Request,
  identity: MailIdentity,
  kind: "root" | "principal",
  path: string,
): Promise<Response> => {
  switch (req.method.toUpperCase()) {
    case "PROPFIND": {
      const body = await readXml(req)
      if (body instanceof Response) return body
      if (body && !is(body, DAV, "propfind")) return reply(400, "Expected a DAV:propfind body.\n")
      return xmlReply(
        207,
        multistatus(responseFor(path, shared(identity, kind), propRequestOf(body))),
      )
    }
    case "REPORT":
      return conditionFailed(403, el(DAV, "supported-report"))
    case "MKCOL":
    case "MKCALENDAR":
    case "PROPPATCH":
    case "DELETE":
      return reply(403, "Nothing can be changed here.\n")
    default:
      return reply(405, "Method not allowed.\n", { allow: ALLOW })
  }
}

const isDavPath = (pathname: string) => pathname === "/dav" || pathname.startsWith("/dav/")

/**
 * The DAV entry point. Returns null for any request that is not DAV's, so the
 * caller falls through to the router.
 */
export const handleDav = async (req: Request): Promise<Response | null> => {
  const pathname = new URL(req.url).pathname

  // RFC 6764 6: a client given only a hostname starts here.
  if (/^\/\.well-known\/(carddav|caldav)\/?$/.test(pathname)) {
    return reply(301, null, { location: ROOT })
  }
  // Some clients skip the well-known step and ask the server root directly.
  // Only PROPFIND is taken, so the docs site at "/" is untouched.
  const atRoot = pathname === "/" && req.method === "PROPFIND"
  if (!isDavPath(pathname) && !atRoot) return null

  const method = req.method.toUpperCase()
  if (method === "OPTIONS") {
    // Unauthenticated, as DAV clients probe with it before sending credentials.
    // There are no CORS headers on it, so a browser preflight for a cross-site
    // DAV write still fails.
    return reply(200, null, { dav: "1, 3, addressbook, calendar-access", allow: ALLOW })
  }

  const identity = await authenticate(req)
  if (identity instanceof Response) return identity

  const turn = await limiter.check(`dav:${identity.address.id}`, DAV_RATE, 1)
  if (!turn.ok) {
    return reply(429, "Too many requests.\n", {
      "retry-after": String(turn.retryAfterSeconds ?? 1),
    })
  }

  const segments = segmentsOf(pathname)
  if (!segments) return reply(404, "Not found.\n")
  if (segments.length === 0) return sharedResource(req, identity, "root", "/")
  const [, area, id, ...rest] = segments
  if (!area) return sharedResource(req, identity, "root", ROOT)

  // Another mailbox's id is "not found" exactly as a nonexistent one is:
  // nothing here confirms that an address id exists unless it is yours.
  const own = identity.address.id
  if (id !== own) return reply(404, "Not found.\n")

  const ctx = { req, identity, method, rest }
  switch (area) {
    case "principals":
      return rest.length
        ? reply(404, "Not found.\n")
        : sharedResource(req, identity, "principal", principalPath(own))
    case "addressbooks":
      return handleBooks(ctx)
    case "calendars":
      return handleCalendars(ctx)
    default:
      return reply(404, "Not found.\n")
  }
}
