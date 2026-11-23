import type { MailIdentity } from "../auth/index.ts"
import {
  bookToken,
  changesSince,
  contactByHref,
  DEFAULT_BOOK,
  defaultBook,
  deleteContact,
  isVcardError,
  liveContacts,
  MAX_VCARD_BYTES,
  parseVcard,
  putContact,
  unescapeValue,
  type Vcard,
  validHref,
  type WriteResult,
} from "../contacts/index.ts"
import {
  conditionFailed,
  type DavContext,
  depthOf,
  encodeSegment,
  hrefEl,
  httpDate,
  isUniqueViolation,
  memberName,
  multistatus,
  notFoundResponse,
  notModified,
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
  statusLine,
  textMatches,
  type Unsupported,
  unsupportedOf,
  wants,
  xmlReply,
} from "../dav/webdav/index.ts"
import { CARDDAV, CS, child, children, DAV, el, is, type XmlNode } from "../dav/xml/index.ts"
import { db, num } from "../db/index.ts"
import type { AddressBook, Contact } from "../schema/index.ts"

/**
 * CardDAV — RFC 6352 over WebDAV (RFC 4918), with RFC 6578 sync.
 *
 * One address book per mailbox, under the tree `src/dav` dispatches:
 *
 *   /dav/addressbooks/<address id>/            addressbook-home-set
 *   /dav/addressbooks/<address id>/default/    the book
 *   /dav/addressbooks/<address id>/default/<name>.vcf
 *
 * Authentication, the origin check and the shared root and principal resources
 * are `src/dav`'s; this module only ever sees a request that has passed them.
 */

const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT"

export const bookHomePath = (id: string): string => `/dav/addressbooks/${id}/`
const bookPath = (book: AddressBook) => `/dav/addressbooks/${book.address_id}/${book.slug}/`

const contactPath = (book: AddressBook, contact: Contact) =>
  `${bookPath(book)}${encodeSegment(contact.href)}`

const tokenOf = (book: AddressBook, value: number) => `urn:corsair:sync:${book.id}:${value}`

// resources

type Resource =
  | { kind: "home"; path: string }
  | { kind: "book"; path: string; book: AddressBook }
  | { kind: "contact"; path: string; book: AddressBook; contact: Contact | null; href: string }

type Target = Resource | { kind: "missing" }

const resolve = async (identity: MailIdentity, rest: string[]): Promise<Target> => {
  const own = identity.address.id
  const [slug, name, ...extra] = rest
  if (extra.length) return { kind: "missing" }
  if (slug === undefined) return { kind: "home", path: bookHomePath(own) }
  if (slug !== DEFAULT_BOOK) return { kind: "missing" }

  const book = await defaultBook(own)
  if (name === undefined) return { kind: "book", path: bookPath(book), book }
  if (!validHref(name)) return { kind: "missing" }
  const contact = await contactByHref(book.id, name)
  return {
    kind: "contact",
    path: `${bookPath(book)}${encodeSegment(name)}`,
    book,
    contact,
    href: name,
  }
}

// properties

const propertiesOf = (identity: MailIdentity, resource: Resource, addressData: boolean): Props => {
  const own = identity.address.id
  const { props, set } = propsFor()

  set(DAV, "current-user-principal", hrefEl(principalPath(own)))

  switch (resource.kind) {
    case "home":
      set(DAV, "resourcetype", el(DAV, "collection"))
      set(DAV, "displayname", "Address books")
      set(DAV, "owner", hrefEl(principalPath(own)))
      set(DAV, "current-user-privilege-set", ...privileges(...READ_ONLY))
      break
    case "book": {
      const token = tokenOf(resource.book, num(resource.book.sync_token))
      set(DAV, "resourcetype", el(DAV, "collection"), el(CARDDAV, "addressbook"))
      set(DAV, "displayname", resource.book.name)
      set(DAV, "owner", hrefEl(principalPath(own)))
      set(DAV, "sync-token", token)
      set(CS, "getctag", token)
      set(
        DAV,
        "supported-report-set",
        report(CARDDAV, "addressbook-multiget"),
        report(CARDDAV, "addressbook-query"),
        report(DAV, "sync-collection"),
      )
      set(
        CARDDAV,
        "supported-address-data",
        {
          ns: CARDDAV,
          name: "address-data-type",
          attrs: { "content-type": "text/vcard", version: "3.0" },
        },
        {
          ns: CARDDAV,
          name: "address-data-type",
          attrs: { "content-type": "text/vcard", version: "4.0" },
        },
      )
      set(CARDDAV, "max-resource-size", String(MAX_VCARD_BYTES))
      set(
        DAV,
        "current-user-privilege-set",
        ...privileges(
          "read",
          "write",
          "write-properties",
          "write-content",
          "bind",
          "unbind",
          "read-current-user-privilege-set",
        ),
      )
      break
    }
    case "contact": {
      const contact = resource.contact as Contact
      set(DAV, "resourcetype")
      set(DAV, "getetag", `"${contact.etag}"`)
      set(DAV, "getcontenttype", "text/vcard; charset=utf-8")
      set(DAV, "getcontentlength", String(contact.size))
      set(DAV, "getlastmodified", httpDate(contact.updated_at))
      set(
        DAV,
        "current-user-privilege-set",
        ...privileges("read", "write", "write-content", "read-current-user-privilege-set"),
      )
      if (addressData) set(CARDDAV, "address-data", contact.vcard)
      break
    }
  }
  return props
}

const render = (identity: MailIdentity, resource: Resource, request: PropRequest) =>
  responseFor(
    resource.path,
    propertiesOf(identity, resource, wants(request, CARDDAV, "address-data")),
    request,
  )

const contactResponse = (
  identity: MailIdentity,
  book: AddressBook,
  contact: Contact,
  request: PropRequest,
) =>
  render(
    identity,
    { kind: "contact", path: contactPath(book, contact), book, contact, href: contact.href },
    request,
  )

// methods

const propfind = async (req: Request, identity: MailIdentity, resource: Resource) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (body && !is(body, DAV, "propfind")) return reply(400, "Expected a DAV:propfind body.\n")
  if (resource.kind === "contact" && !resource.contact) return reply(404, "Not found.\n")

  const request = propRequestOf(body)
  const responses = [render(identity, resource, request)]

  if (depthOf(req, "1") === "1") {
    if (resource.kind === "home") {
      const book = await defaultBook(identity.address.id)
      responses.push(render(identity, { kind: "book", path: bookPath(book), book }, request))
    }
    if (resource.kind === "book") {
      for (const contact of await liveContacts(resource.book.id)) {
        responses.push(contactResponse(identity, resource.book, contact, request))
      }
    }
  }
  return xmlReply(207, multistatus(...responses))
}

const proppatch = async (req: Request, resource: Resource) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (!body || !is(body, DAV, "propertyupdate"))
    return reply(400, "Expected a DAV:propertyupdate body.\n")

  // Only a book's display name is writable. RFC 4918 makes PROPPATCH atomic, so
  // one refused property fails the rest with 424 and nothing is changed.
  const updates: { prop: XmlNode; remove: boolean }[] = []
  for (const op of body.children) {
    if (op.ns !== DAV || (op.name !== "set" && op.name !== "remove")) continue
    for (const prop of child(op, DAV, "prop")?.children ?? []) {
      updates.push({ prop, remove: op.name === "remove" })
    }
  }
  const allowed = (u: { prop: XmlNode; remove: boolean }) =>
    resource.kind === "book" &&
    !u.remove &&
    is(u.prop, DAV, "displayname") &&
    u.prop.text.trim().length > 0
  const refused = updates.filter((u) => !allowed(u))

  if (refused.length === 0 && resource.kind === "book") {
    for (const u of updates) {
      await db().execute({
        text: "UPDATE address_books SET name = $2 WHERE id = $1",
        values: [resource.book.id, u.prop.text.trim().slice(0, 200)],
      })
    }
  }
  const names = (list: typeof updates) => list.map((u) => el(u.prop.ns, u.prop.name))
  const ok = updates.filter(allowed)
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

/** Cards one multiget may name. Each is a query and up to a quarter megabyte of answer. */
const MAX_MULTIGET = 1_000

const multiget = async (req: Request, identity: MailIdentity, book: AddressBook, body: XmlNode) => {
  const request = reportPropRequest(body)
  const responses = []
  const prefix = bookPath(book)
  // Each card once, however many times it is named, and no more than a client
  // has any reason to ask for at a time.
  const seen = new Set<string>()
  for (const node of children(body, DAV, "href").slice(0, MAX_MULTIGET)) {
    const raw = node.text.trim()
    if (seen.has(raw)) continue
    seen.add(raw)
    const name = memberName(raw, req.url, prefix)
    const contact = name && validHref(name) ? await contactByHref(book.id, name) : null
    responses.push(
      contact ? contactResponse(identity, book, contact, request) : notFoundResponse(raw),
    )
  }
  return xmlReply(207, multistatus(...responses))
}

const propFilterMatches = (card: Vcard, filter: XmlNode): boolean => {
  const name = (filter.attrs.name ?? "").toUpperCase()
  const values = card.properties.filter((p) => p.name === name).map((p) => unescapeValue(p.value))
  if (child(filter, CARDDAV, "is-not-defined")) return values.length === 0
  if (children(filter, CARDDAV, "param-filter").length) {
    throw { unsupported: el(CARDDAV, "supported-filter") } satisfies Unsupported
  }
  const tests = children(filter, CARDDAV, "text-match")
  if (!tests.length) return values.length > 0
  const results = tests.map((tm) => textMatches(values, tm, CARDDAV))
  return filter.attrs.test === "allof" ? results.every(Boolean) : results.some(Boolean)
}

/**
 * addressbook-query, evaluated over the parsed cards rather than in SQL. A book
 * is one person's contacts; parsing a few thousand short cards is cheaper than
 * a query language that has to agree with the vCard escaping rules.
 */
const query = async (identity: MailIdentity, book: AddressBook, body: XmlNode) => {
  const request = reportPropRequest(body)
  const filter = child(body, CARDDAV, "filter")
  const propFilters = children(filter, CARDDAV, "prop-filter")
  const allOf = filter?.attrs.test === "allof"
  const limitText = child(child(body, CARDDAV, "limit"), CARDDAV, "nresults")?.text.trim()
  const limit = limitText && /^\d+$/.test(limitText) ? Number(limitText) : Number.POSITIVE_INFINITY

  const matched: Contact[] = []
  let truncated = false
  try {
    for (const contact of await liveContacts(book.id)) {
      if (propFilters.length) {
        let card: Vcard
        try {
          card = parseVcard(contact.vcard)
        } catch {
          continue
        }
        const results = propFilters.map((f) => propFilterMatches(card, f))
        if (!(allOf ? results.every(Boolean) : results.some(Boolean))) continue
      }
      if (matched.length >= limit) {
        truncated = true
        break
      }
      matched.push(contact)
    }
  } catch (error) {
    const unsupported = unsupportedOf(error)
    if (unsupported) return conditionFailed(403, unsupported)
    throw error
  }

  return xmlReply(
    207,
    multistatus(
      ...matched.map((c) => contactResponse(identity, book, c, request)),
      // RFC 6352 8.6.1: a truncated result says so with a 507 for the collection.
      truncated &&
        el(DAV, "response", hrefEl(bookPath(book)), statusLine(507, "Insufficient Storage")),
    ),
  )
}

/**
 * RFC 6578 sync-collection.
 *
 * The book's token is read before its changes. A write that commits between the
 * two then shows up in this answer *and* the next one, which a client handles;
 * reading them the other way round could hand out a token that silently skips it.
 */
const syncCollection = async (identity: MailIdentity, book: AddressBook, body: XmlNode) => {
  const request = reportPropRequest(body)
  const given = child(body, DAV, "sync-token")?.text.trim() ?? ""
  const current = await bookToken(book.id)

  let since = 0
  if (given) {
    const match = given.match(/^urn:corsair:sync:([0-9a-f-]{36}):(\d{1,18})$/)
    const value = match ? Number(match[2]) : Number.NaN
    if (!match || match[1] !== book.id || value > current) {
      return conditionFailed(403, el(DAV, "valid-sync-token"))
    }
    since = value
  }

  const changed = given ? await changesSince(book.id, since) : await liveContacts(book.id)
  const responses = changed.map((contact) =>
    contact.deleted_at
      ? notFoundResponse(contactPath(book, contact))
      : contactResponse(identity, book, contact, request),
  )
  return xmlReply(
    207,
    el(DAV, "multistatus", ...responses, el(DAV, "sync-token", tokenOf(book, current))),
  )
}

const reportMethod = async (req: Request, identity: MailIdentity, resource: Resource) => {
  const body = await readXml(req)
  if (body instanceof Response) return body
  if (!body) return reply(400, "REPORT needs a body.\n")
  if (resource.kind !== "book") return conditionFailed(403, el(DAV, "supported-report"))

  const book = resource.book
  if (is(body, CARDDAV, "addressbook-multiget")) return multiget(req, identity, book, body)
  if (is(body, CARDDAV, "addressbook-query")) return query(identity, book, body)
  if (is(body, DAV, "sync-collection")) return syncCollection(identity, book, body)
  return conditionFailed(403, el(DAV, "supported-report"))
}

const writeFailed = (result: Exclude<WriteResult, { ok: true }>) => {
  if (result.reason === "precondition") return reply(412, "Precondition failed.\n")
  if (result.reason === "not_found") return reply(404, "Not found.\n")
  return conditionFailed(403, el(CARDDAV, "no-uid-conflict", hrefEl(result.href ?? "")))
}

const VCARD_TYPES = new Set(["text/vcard", "text/x-vcard", "text/directory"])

const put = async (req: Request, resource: Resource) => {
  if (resource.kind !== "contact")
    return reply(405, "Only a contact can be written.\n", { allow: ALLOW })

  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
  if (type && !VCARD_TYPES.has(type))
    return conditionFailed(403, el(CARDDAV, "supported-address-data"))

  let vcard: string | null
  try {
    vcard = await readCapped(req, MAX_VCARD_BYTES)
  } catch {
    return conditionFailed(403, el(CARDDAV, "valid-address-data"))
  }
  if (vcard === null) return conditionFailed(403, el(CARDDAV, "max-resource-size"))

  let result: WriteResult
  try {
    result = await putContact({
      book: resource.book,
      href: resource.href,
      vcard,
      precondition: preconditionOf(req),
    })
  } catch (error) {
    if (isVcardError(error)) return conditionFailed(403, el(CARDDAV, "valid-address-data"))
    // Two PUTs racing on one UID both pass the in-transaction check only if the
    // index is what catches the second; it is still a UID conflict.
    if (isUniqueViolation(error)) return conditionFailed(403, el(CARDDAV, "no-uid-conflict"))
    throw error
  }
  if (!result.ok) return writeFailed(result)
  return reply(result.created ? 201 : 204, null, { etag: `"${result.contact.etag}"` })
}

const getContact = (req: Request, resource: Resource, head: boolean) => {
  if (resource.kind !== "contact") return reply(405, "Not a contact.\n", { allow: ALLOW })
  const contact = resource.contact
  if (!contact) return reply(404, "Not found.\n")
  const etag = `"${contact.etag}"`
  const headers = {
    etag,
    "content-type": "text/vcard; charset=utf-8",
    "last-modified": httpDate(contact.updated_at),
  }
  if (notModified(req, etag)) return reply(304, null, headers)
  return new Response(head ? null : contact.vcard, {
    status: 200,
    headers: { "cache-control": "no-store", ...headers },
  })
}

const remove = async (req: Request, resource: Resource) => {
  if (resource.kind !== "contact") return reply(403, "Only a contact can be deleted.\n")
  const result = await deleteContact({
    book: resource.book,
    href: resource.href,
    precondition: preconditionOf(req),
  })
  return result.ok ? reply(204) : writeFailed(result)
}

/** Everything under `/dav/addressbooks/<own id>/`. */
export const handleBooks = async (ctx: DavContext): Promise<Response> => {
  const { req, identity, method } = ctx

  // One book per mailbox. A client that offers "new address book" is told no
  // rather than given a collection nothing else here knows about.
  if (method === "MKCOL") return reply(403, "Each mailbox has one address book.\n")

  const target = await resolve(identity, ctx.rest)
  if (target.kind === "missing") return reply(404, "Not found.\n")

  switch (method) {
    case "PROPFIND":
      return propfind(req, identity, target)
    case "PROPPATCH":
      return proppatch(req, target)
    case "REPORT":
      return reportMethod(req, identity, target)
    case "GET":
      return getContact(req, target, false)
    case "HEAD":
      return getContact(req, target, true)
    case "PUT":
      return put(req, target)
    case "DELETE":
      return remove(req, target)
    default:
      return reply(405, "Method not allowed.\n", { allow: ALLOW })
  }
}
