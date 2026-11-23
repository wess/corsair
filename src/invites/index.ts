import { randomUUID } from "node:crypto"
import { isHttpError } from "@wess/atlas/server"
import type { MailIdentity } from "../auth/index.ts"
import {
  calendarOf,
  calendarsAllowed,
  defaultCalendar,
  deleteObject,
  hrefFor,
  objectsByUid,
  putObject,
} from "../calendars/index.ts"
import { conflict, invalidParameter } from "../errors/index.ts"
import {
  type CalEvent,
  type CalObject,
  cancelInstance,
  instanceId,
  instantOf,
  markCancelled,
  objectOf,
  PRODID,
  readObject,
  repeatText,
  setParticipation,
  splitByUid,
  wallIn,
  withoutMethod,
} from "../ical/event/index.ts"
import {
  type Component,
  cloneComponent,
  emailOf,
  first,
  formatDateTime,
  type ICalTime,
  MAX_ICAL_BYTES,
  param,
  parseIcal,
  parseTime,
  prop,
  serializeIcal,
  setProp,
} from "../ical/index.ts"
import { UTC, utcToWall, wallToUtc, zoneFor } from "../ical/zone/index.ts"
import { sendFromMailbox } from "../mailsend/index.ts"
import * as mime from "../mime/index.ts"
import type { Address, CalendarObject } from "../schema/index.ts"

/**
 * Invitations by mail (iMIP, RFC 6047): the half of calendaring a mail server
 * is the right place for.
 *
 * An invitation is a message with a `text/calendar` part whose METHOD says what
 * it is — a REQUEST to attend, a REPLY with someone's answer, a CANCEL. This
 * reads the ones that arrive, files the ones a person answers, mails the
 * answer, and sends invitations for events made here.
 *
 * Everything in such a part is written by whoever sent the message, and a
 * calendar is a place people trust. So nothing that merely *arrives* is ever
 * added to one — that is how calendar spam works everywhere it is allowed. The
 * three things mail may change without a person acting are each tied to an
 * event already on the calendar and to a sender that SPF or DKIM vouches for:
 *
 *   REPLY    the sender is an attendee of that event, and only their own
 *            answer changes
 *   CANCEL   the sender is that event's organizer
 *   REQUEST  the sender is that event's organizer, updating it
 *
 * `receiveScheduling` holds those three rules; `tests/invites.test.ts` has the
 * forged case for each.
 */

const STATUSES = ["ACCEPTED", "DECLINED", "TENTATIVE", "NEEDS-ACTION", "DELEGATED"]

const ANSWERS = { accept: "ACCEPTED", tentative: "TENTATIVE", decline: "DECLINED" } as const
export type Answer = keyof typeof ANSWERS

// reading

/**
 * The scheduling object in a message, as text, or null. The typed alternative
 * is preferred over an attachment that merely ends in `.ics`.
 */
export const calendarPartOf = (raw: string, parsed: mime.ParsedMessage): string | null => {
  const found: { part: mime.Part; rank: number }[] = []
  mime.walk(parsed.root, (part) => {
    if (part.type === "multipart" || part.child) return
    const name = (part.disposition?.params.filename ?? part.params.name ?? "").toLowerCase()
    const typed = part.type === "text" && part.subtype === "calendar"
    const attached = part.type === "application" && part.subtype === "ics"
    if (typed || attached || name.endsWith(".ics")) {
      found.push({ part, rank: typed ? (part.params.method ? 0 : 1) : 2 })
    }
  })
  for (const { part } of found.sort((a, b) => a.rank - b.rank)) {
    // base64 is the largest encoding at four bytes for three
    if (part.size > MAX_ICAL_BYTES * 1.4) continue
    const text = mime.partText(raw, part)
    if (text.includes("BEGIN:VCALENDAR")) return text
  }
  return null
}

type Scheduling = { method: string | null; object: CalObject; event: CalEvent }

/**
 * The first event of a scheduling message. Null when it is not one this can
 * read, whatever the reason: this runs on mail from strangers, during delivery
 * and again whenever the message is opened, and neither may fail over it.
 *
 * It is held to the limits of a stored object before anything is built from
 * it. A message is the one place a stranger gets to hand this parser a
 * megabyte, so the size is checked first and the component count with it.
 */
const read = (text: string): Scheduling | null => {
  try {
    const root = parseIcal(text)
    const method = first(root, "METHOD")?.value.trim().toUpperCase() || null
    const group = splitByUid(root).find((c) => c.components.some((x) => x.name === "VEVENT"))
    if (!group) return null
    // leniently: an answer or a cancellation may name its event by UID alone
    const object = objectOf(group, true)
    const event = object.master ?? object.overrides[0]
    return event ? { method, object, event } : null
  } catch {
    return null
  }
}

/**
 * Whether a message may speak for the copy of its event already on the
 * calendar: the same organizer, who is not this mailbox, and a version at least
 * as new. A UID is not a secret. Anyone an event was ever sent to knows it, and
 * a message that only knows the UID must not replace or remove what is stored
 * under it. An event this mailbox organizes is never a message's to change.
 */
const speaksFor = (event: CalEvent, stored: CalEvent, me: string): boolean =>
  (event.organizer?.email ?? null) === (stored.organizer?.email ?? null) &&
  stored.organizer?.email !== me &&
  event.sequence >= stored.sequence

/** An occurrence a message names, as the instance id it has in the stored series. */
const instanceOf = (time: ICalTime, message: Component, master: CalEvent): string =>
  instanceId(master, wallIn(time, master, message))

const dateText = (wall: number, withTime: boolean): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(wall)

const timeText = (wall: number): string =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).format(
    wall,
  )

/** When an event is, as a sentence, in the zone it was written in. */
export const whenText = (event: CalEvent): string => {
  if (event.start.date) {
    const last = event.end.wall - 86_400_000
    return last > event.start.wall
      ? `${dateText(event.start.wall, false)} – ${dateText(last, false)}`
      : dateText(event.start.wall, false)
  }
  const start = event.start.wall
  const endInstant = instantOf(event.end, event.endZone)
  const end = event.zone ? utcToWall(endInstant, event.zone) : event.end.wall
  const sameDay = Math.floor(start / 86_400_000) === Math.floor(end / 86_400_000)
  const zone = event.start.utc ? "UTC" : event.start.tzid
  const span = sameDay
    ? `${dateText(start, true)} – ${timeText(end)}`
    : `${dateText(start, true)} – ${dateText(end, true)}`
  return zone ? `${span} (${zone})` : span
}

const isoOf = (event: CalEvent, wall: number, zone: CalEvent["zone"]): string =>
  event.start.date
    ? new Date(wall).toISOString().slice(0, 10)
    : new Date(instantOf({ ...event.start, wall }, zone)).toISOString()

const partyOf = (event: CalEvent, email: string) =>
  event.attendees.find((a) => a.email === email.toLowerCase()) ?? null

export type InviteView = {
  object: "invitation"
  method: string
  uid: string
  summary: string
  location: string
  description: string
  /** Empty, with `start` and `end` null, for an answer that does not repeat when the event is. */
  when: string
  start: string | null
  end: string | null
  all_day: boolean
  repeats: string | null
  /** The occurrence this concerns, when it is not the whole series. */
  recurrence_id: string | null
  organizer: { email: string; name: string | null } | null
  attendees: { email: string; name: string | null; status: string }[]
  attendee_count: number
  /** This mailbox's own answer as the message states it, when it is invited. */
  invited: boolean
  /** The copy on this mailbox's calendar, and the answer recorded there. */
  stored: { id: string; status: string | null; cancelled: boolean } | null
  /** For a REPLY: who answered, and how. */
  reply: { email: string; name: string | null; status: string } | null
  actions: ("accept" | "tentative" | "decline" | "add" | "remove")[]
}

const storedFor = async (addressId: string, uid: string): Promise<CalendarObject | null> =>
  (await objectsByUid(addressId, uid))[0] ?? null

const sameSeries = (stored: CalendarObject): CalObject | null => {
  try {
    return objectOf(parseIcal(stored.ical))
  } catch {
    return null
  }
}

const storedEvent = (stored: CalendarObject): CalEvent | null => {
  try {
    const object = objectOf(parseIcal(stored.ical))
    return object.master ?? object.overrides[0] ?? null
  } catch {
    return null
  }
}

/** What an invitation in a message says, and what this mailbox can do about it. */
export const describeInvite = async (
  identity: MailIdentity,
  text: string,
): Promise<InviteView | null> => {
  if (!calendarsAllowed(identity.address)) return null
  const scheduling = read(text)
  if (!scheduling) return null
  const { object, event } = scheduling
  const method = scheduling.method ?? "PUBLISH"
  const me = identity.email.toLowerCase()

  const stored = await storedFor(identity.address.id, object.uid)
  const mine = stored ? storedEvent(stored) : null
  const invited = partyOf(event, me) !== null
  const organizing = event.organizer?.email === me
  // With a copy on the calendar, the message has to have standing over it
  // before it is offered as a way to change or remove that copy.
  const standing = !stored || (mine !== null && speaksFor(event, mine, me))

  const actions: InviteView["actions"] = []
  if (event.timeless || !standing) {
    // nothing to put on a calendar, or nothing this message may do to the one there
  } else if (method === "REQUEST" && invited && event.organizer && !organizing) {
    actions.push("accept", "tentative", "decline")
  } else if ((method === "REQUEST" || method === "PUBLISH") && !organizing && !stored) {
    actions.push("add")
  }
  if (
    stored &&
    standing &&
    (method === "CANCEL" || (!invited && !organizing && method !== "REPLY"))
  ) {
    actions.push("remove")
  }

  const answerer = method === "REPLY" ? event.attendees[0] : null
  return {
    object: "invitation",
    method,
    uid: object.uid,
    summary: event.summary || "(no title)",
    location: event.location,
    description: event.description.slice(0, 4000),
    when: event.timeless ? "" : whenText(event),
    start: event.timeless ? null : isoOf(event, event.start.wall, event.zone),
    end: event.timeless
      ? null
      : event.start.date
        ? new Date(event.end.wall).toISOString().slice(0, 10)
        : new Date(instantOf(event.end, event.endZone)).toISOString(),
    all_day: event.start.date,
    repeats: object.master ? repeatText(object.master) : null,
    recurrence_id: event.recurrenceId
      ? instanceOf(event.recurrenceId, object.calendar, object.master ?? event)
      : null,
    organizer: event.organizer,
    attendees: event.attendees.slice(0, 50).map((a) => ({
      email: a.email,
      name: a.name,
      status: STATUSES.includes(a.status) ? a.status : "NEEDS-ACTION",
    })),
    attendee_count: event.attendees.length,
    invited,
    stored: stored
      ? {
          id: stored.id,
          status: mine ? (partyOf(mine, me)?.status ?? null) : null,
          cancelled: mine?.status === "CANCELLED",
        }
      : null,
    reply: answerer
      ? {
          email: answerer.email,
          name: answerer.name,
          status: STATUSES.includes(answerer.status) ? answerer.status : "NEEDS-ACTION",
        }
      : null,
    actions,
  }
}

// filing

/**
 * Folds an invitation to single occurrences into the series already on the
 * calendar. An occurrence is matched by the moment it names, not by how the
 * line is written: the same instance in UTC and in the series' own zone is one
 * instance, and matching the text would keep both.
 */
const mergeOverrides = (storedText: string, incoming: Component): string => {
  const calendar = parseIcal(storedText)
  const idOf = (c: Component, within: Component): string => {
    const time = parseTime(first(c, "RECURRENCE-ID"))
    if (!time) return ""
    if (time.date) return `d${time.wall}`
    const zone = time.utc ? UTC : zoneFor(time.tzid, within)
    return zone ? `i${wallToUtc(time.wall, zone)}` : `f${time.wall}`
  }
  const replaced = new Set(
    incoming.components.filter((c) => c.name === "VEVENT").map((c) => idOf(c, incoming)),
  )
  calendar.components = [
    ...calendar.components.filter((c) => c.name !== "VEVENT" || !replaced.has(idOf(c, calendar))),
    ...incoming.components.filter((c) => c.name === "VEVENT"),
  ]
  const zones = new Set(
    calendar.components
      .filter((c) => c.name === "VTIMEZONE")
      .map((c) => first(c, "TZID")?.value.trim()),
  )
  for (const zone of incoming.components) {
    if (zone.name === "VTIMEZONE" && !zones.has(first(zone, "TZID")?.value.trim())) {
      calendar.components.unshift(zone)
    }
  }
  return serializeIcal(calendar)
}

const notFileable = () => invalidParameter("This invitation cannot be put on a calendar.")

type Filing = { text: string; existing: CalendarObject | null }

/**
 * Works out what filing a scheduling object would write, and refuses now if it
 * could not be written. `adjust` is applied to the final text, which is how the
 * mailbox's own answer gets recorded on it.
 *
 * Separate from the write so an answer can be checked before it is mailed. A
 * message is read leniently and the store is strict, and finding that out after
 * the reply had gone meant the organizer was told "accepted" again on every
 * retry while the calendar never showed it.
 */
const planFiling = async (
  identity: MailIdentity,
  found: Scheduling,
  adjust: (text: string) => string = (text) => text,
): Promise<Filing> => {
  const incoming = withoutMethod(found.object.calendar)
  const existing = await storedFor(identity.address.id, found.object.uid)
  let text = serializeIcal(incoming)

  if (existing) {
    const kept = sameSeries(existing)
    const mine = kept?.master ?? kept?.overrides[0]
    if (!kept || !mine || !speaksFor(found.event, mine, identity.email.toLowerCase())) {
      throw invalidParameter(
        "This is not the organizer's current version of the event on your calendar.",
      )
    }
    if (!found.object.master && kept.master) text = mergeOverrides(existing.ical, incoming)
  }

  text = adjust(text)
  try {
    readObject(text)
  } catch {
    throw notFileable()
  }
  return { text, existing }
}

/** Writes what `planFiling` worked out: over the copy already there, or into the default calendar. */
const commitFiling = async (
  identity: MailIdentity,
  uid: string,
  filing: Filing,
): Promise<CalendarObject> => {
  if (filing.existing) {
    const calendar = await calendarOf(filing.existing)
    if (!calendar) throw notFileable()
    const result = await putObject({
      calendar,
      href: filing.existing.href,
      ical: filing.text,
      // the copy the plan was made against, so a write in between is not lost
      precondition: { ifMatch: `"${filing.existing.etag}"` },
    })
    if (!result.ok) {
      throw result.reason === "precondition"
        ? conflict("This event changed elsewhere. Reload and try again.")
        : notFileable()
    }
    return result.object
  }

  const calendar = await defaultCalendar(identity.address.id)
  // The resource is named after the UID; a name already taken by something
  // else gets a random one instead of overwriting it.
  for (const href of [hrefFor(uid), `${randomUUID()}.ics`]) {
    const result = await putObject({
      calendar,
      href,
      ical: filing.text,
      precondition: { ifNoneMatch: "*" },
    })
    if (result.ok) return result.object
    if (result.reason === "full") throw conflict("This calendar is full.")
    if (result.reason !== "precondition") throw notFileable()
  }
  throw notFileable()
}

// sending

const stampNow = (now: Date): string =>
  formatDateTime(Math.floor(now.getTime() / 1000) * 1000, true)

/** A VCALENDAR to put in the mail: the given events, their zones, and the method. */
const scheduling = (source: Component, method: string, events: Component[]): string => {
  const used = new Set(
    events.flatMap((e) =>
      e.properties.map((p) => param(p, "TZID")).filter((t): t is string => t !== null),
    ),
  )
  return serializeIcal({
    name: "VCALENDAR",
    properties: [
      prop("VERSION", "2.0"),
      prop("PRODID", PRODID),
      prop("CALSCALE", "GREGORIAN"),
      prop("METHOD", method),
    ],
    components: [
      ...source.components.filter(
        (c) => c.name === "VTIMEZONE" && used.has(first(c, "TZID")?.value.trim() ?? ""),
      ),
      ...events,
    ],
  })
}

const REPLY_KEEPS = [
  "UID",
  "RECURRENCE-ID",
  "DTSTART",
  "DTEND",
  "DURATION",
  "SUMMARY",
  "SEQUENCE",
  "ORGANIZER",
]

const replyText = (
  object: CalObject,
  event: CalEvent,
  identity: MailIdentity,
  status: string,
  now: Date,
): string => {
  const mine = event.component.properties.find(
    (p) => p.name === "ATTENDEE" && emailOf(p.value) === identity.email.toLowerCase(),
  )
  const answer: Component = {
    name: "VEVENT",
    properties: [
      ...event.component.properties.filter((p) => REPLY_KEEPS.includes(p.name)),
      prop("DTSTAMP", stampNow(now)),
      prop("ATTENDEE", mine?.value ?? `mailto:${identity.email}`, {
        ...(identity.address.name ? { CN: identity.address.name } : {}),
        PARTSTAT: status,
      }),
    ],
    components: [],
  }
  return scheduling(object.calendar, "REPLY", [answer])
}

const ANSWER_WORDS: Record<string, [subject: string, verb: string]> = {
  ACCEPTED: ["Accepted", "has accepted"],
  TENTATIVE: ["Tentative", "has tentatively accepted"],
  DECLINED: ["Declined", "has declined"],
}

/**
 * Answers an invitation: mails the organizer, then records the answer on the
 * calendar. In that order — if the mail cannot go (an unverified domain, a
 * spent daily limit) the calendar must not say "accepted" about an answer the
 * organizer never received.
 *
 * A declined event stays on the calendar, marked declined, so the message still
 * shows what was answered and a change of mind has something to change.
 */
export const answerInvite = async (
  identity: MailIdentity,
  text: string,
  answer: Answer,
  now: Date = new Date(),
): Promise<CalendarObject> => {
  const found = read(text)
  if (!found) throw invalidParameter("This message does not carry an invitation.")
  const { object, event } = found
  const me = identity.email.toLowerCase()
  if (event.timeless || !event.organizer || event.organizer.email === me || !partyOf(event, me)) {
    throw invalidParameter("This invitation is not addressed to this mailbox.")
  }

  const status = ANSWERS[answer]
  const [subject, verb] = ANSWER_WORDS[status] as [string, string]
  const who = identity.address.name || identity.email
  // Everything that could refuse the filing is settled before a word is sent.
  const filing = await planFiling(
    identity,
    found,
    (ical) => setParticipation(ical, me, status) ?? ical,
  )
  await sendFromMailbox({
    address: identity.address,
    domain: identity.domain,
    to: [event.organizer.email],
    subject: `${subject}: ${event.summary || "(no title)"}`,
    text: `${who} ${verb} the invitation to "${event.summary || "(no title)"}".\n\n${whenText(event)}\n`,
    calendar: { method: "REPLY", content: replyText(object, event, identity, status, now) },
  })
  return commitFiling(identity, object.uid, filing)
}

/** Adds what a message carries to the calendar without answering anyone. */
export const keepInvite = async (identity: MailIdentity, text: string): Promise<CalendarObject> => {
  const found = read(text)
  if (!found || found.event.timeless) {
    throw invalidParameter("This message does not carry an event.")
  }
  return commitFiling(identity, found.object.uid, await planFiling(identity, found))
}

/**
 * Takes the event a message is about off the calendar.
 *
 * Only a copy the message has standing over. A message that merely names the
 * UID of an event this mailbox organizes, or of somebody else's meeting, is
 * not a way to delete it.
 */
export const dropInvite = async (identity: MailIdentity, text: string): Promise<void> => {
  const found = read(text)
  if (!found) return
  const me = identity.email.toLowerCase()
  for (const stored of await objectsByUid(identity.address.id, found.object.uid)) {
    const mine = storedEvent(stored)
    if (!mine || !speaksFor(found.event, mine, me)) continue
    const calendar = await calendarOf(stored)
    if (calendar) await deleteObject({ calendar, href: stored.href })
  }
}

const eventsOf = (calendar: Component): Component[] =>
  calendar.components.filter((c) => c.name === "VEVENT")

/** An event as it goes to attendees: without the organizer's own reminders. */
const forAttendees = (event: Component): Component => ({
  ...cloneComponent(event),
  components: [],
})

const cancellation = (event: Component, recipients: Set<string>, now: Date): Component => {
  const copy = forAttendees(event)
  copy.properties = copy.properties.filter(
    (p) => p.name !== "ATTENDEE" || recipients.has(emailOf(p.value) ?? ""),
  )
  const sequence = Number.parseInt(first(copy, "SEQUENCE")?.value ?? "0", 10) || 0
  setProp(copy, "SEQUENCE", prop("SEQUENCE", String(sequence + 1)))
  setProp(copy, "STATUS", prop("STATUS", "CANCELLED"))
  setProp(copy, "DTSTAMP", prop("DTSTAMP", stampNow(now)))
  return copy
}

const invitationBody = (event: CalEvent, heading: string): string =>
  [
    heading,
    "",
    event.summary || "(no title)",
    whenText(event),
    ...(event.location ? [`Where: ${event.location}`] : []),
    ...(event.organizer ? [`Organizer: ${event.organizer.name ?? event.organizer.email}`] : []),
    ...(event.description ? ["", event.description] : []),
    "",
  ].join("\n")

export type Announcement = { sent: number; error: string | null }

/**
 * Tells attendees about a change the organizer made here: an invitation for a
 * new or changed event, a cancellation for a deleted one or for someone taken
 * off the list.
 *
 * Only for events this mailbox organizes. A copy of somebody else's meeting can
 * be removed or annotated locally without a word going to anyone — speaking for
 * an event is the organizer's part.
 *
 * Never throws: the event is already saved by the time this runs, and the
 * caller reports a failed send beside the saved event rather than instead of it.
 */
export const announce = async (
  identity: MailIdentity,
  change: { before: string | null; after: string | null; significant: boolean },
  now: Date = new Date(),
): Promise<Announcement> => {
  const me = identity.email.toLowerCase()
  const parse = (text: string | null): CalObject | null => {
    if (!text) return null
    try {
      return objectOf(parseIcal(text))
    } catch {
      return null
    }
  }
  const before = parse(change.before)
  const after = parse(change.after)
  const mainOf = (o: CalObject | null) => o?.master ?? o?.overrides[0] ?? null
  const organized = (o: CalObject | null) => mainOf(o)?.organizer?.email === me
  const invitees = (o: CalObject | null): Set<string> =>
    new Set(
      organized(o)
        ? [...(o?.master ? [o.master] : []), ...(o?.overrides ?? [])]
            .flatMap((e) => e.attendees.map((a) => a.email))
            .filter((email) => email !== me)
        : [],
    )

  const was = invitees(before)
  const invited = invitees(after)
  const added = [...invited].filter((email) => !was.has(email))
  const removed = new Set([...was].filter((email) => !invited.has(email)))
  const invite = change.significant || !before ? [...invited] : added

  let sent = 0
  try {
    if (after && invite.length) {
      const event = mainOf(after) as CalEvent
      await sendFromMailbox({
        address: identity.address,
        domain: identity.domain,
        to: invite.slice(0, 100),
        subject: `${before ? "Updated invitation" : "Invitation"}: ${event.summary || "(no title)"}`,
        text: invitationBody(
          event,
          before ? "This event has changed." : "You are invited to an event.",
        ),
        calendar: {
          method: "REQUEST",
          content: scheduling(
            after.calendar,
            "REQUEST",
            eventsOf(after.calendar).map(forAttendees),
          ),
        },
      })
      sent += Math.min(invite.length, 100)
    }
    if (before && removed.size) {
      const event = mainOf(before) as CalEvent
      await sendFromMailbox({
        address: identity.address,
        domain: identity.domain,
        to: [...removed].slice(0, 100),
        subject: `Cancelled: ${event.summary || "(no title)"}`,
        text: invitationBody(event, "This event has been cancelled."),
        calendar: {
          method: "CANCEL",
          content: scheduling(
            before.calendar,
            "CANCEL",
            eventsOf(before.calendar).map((e) => cancellation(e, removed, now)),
          ),
        },
      })
      sent += Math.min(removed.size, 100)
    }
    return { sent, error: null }
  } catch (error) {
    // A refusal from the sending path is written for the person sending: an
    // unverified domain, the day's limit. Anything else is a fault, and its
    // text is the server's business.
    if (isHttpError(error)) return { sent, error: error.message }
    console.error("[corsair] could not send invitations:", (error as Error).message)
    return { sent, error: "The invitations could not be sent." }
  }
}

// receiving

const rewrite = async (stored: CalendarObject, text: string): Promise<void> => {
  const calendar = await calendarOf(stored)
  if (!calendar || text === stored.ical) return
  // Conditional on what was read: a client that wrote in between keeps its write.
  await putObject({
    calendar,
    href: stored.href,
    ical: text,
    precondition: { ifMatch: `"${stored.etag}"` },
  })
}

/**
 * What mail may do to a calendar with nobody at the keyboard. See the header:
 * each case needs an event already there and an authenticated sender who has
 * standing over it. `sender` is `authenticatedFrom`'s answer — null for a From
 * that neither SPF nor DKIM vouches for, and null means nothing happens.
 *
 * Called from delivery, where failing to update a calendar must never fail the
 * mail it rode in on. It does not throw.
 */
export const receiveScheduling = async (input: {
  address: Address
  email: string
  raw: string
  parsed: mime.ParsedMessage
  sender: string | null
  now?: Date
}): Promise<void> => {
  try {
    const sender = input.sender?.toLowerCase()
    if (!sender || !calendarsAllowed(input.address)) return
    const text = calendarPartOf(input.raw, input.parsed)
    const found = text ? read(text) : null
    if (!found?.method) return
    const { method, object, event } = found
    const me = input.email.toLowerCase()
    const now = input.now ?? new Date()

    for (const stored of await objectsByUid(input.address.id, object.uid)) {
      const kept = sameSeries(stored)
      const mine = kept?.master ?? kept?.overrides[0]
      if (!kept || !mine) continue

      if (method === "REPLY") {
        const answer = event.attendees[0]
        // Their own line, on an event of ours, about the version we still hold.
        if (mine.organizer?.email !== me || event.attendees.length !== 1) continue
        if (!answer || answer.email !== sender || !STATUSES.includes(answer.status)) continue
        if (event.sequence < mine.sequence || event.recurrenceId) continue
        const next = setParticipation(stored.ical, sender, answer.status)
        if (next) await rewrite(stored, next)
        continue
      }

      // From here on the message speaks for the event, so it must be from whoever does.
      if (!mine.organizer || mine.organizer.email !== sender || mine.organizer.email === me)
        continue
      // And about a version at least as new as the one held. A signed message
      // stays signed when somebody else sends it on, so an old one, or one that
      // was never addressed here, arrives looking exactly as authentic.
      if (event.sequence < mine.sequence) continue

      if (method === "CANCEL") {
        // A cancellation lists who is being told. One that lists people and
        // not this mailbox is someone else's removal, passed along.
        if (event.attendees.length > 0 && !partyOf(event, me)) continue
        if (!event.recurrenceId || !kept.master) {
          await rewrite(stored, markCancelled(stored.ical, now, event.sequence))
          continue
        }
        let next = stored.ical
        for (const cancelled of object.overrides) {
          if (!cancelled.recurrenceId) continue
          try {
            const instance = instanceOf(cancelled.recurrenceId, object.calendar, kept.master)
            next = cancelInstance(next, instance, now)
          } catch {
            // an occurrence the series does not have: nothing to cancel
          }
        }
        await rewrite(stored, next)
        continue
      }

      if (method === "REQUEST" && !event.timeless) {
        const all = [...(object.master ? [object.master] : []), ...object.overrides]
        // Still the same organizer's event, and still one this mailbox is
        // invited to. An update that names a new organizer would make the copy
        // here somebody else's, or this mailbox's own to mail guests about.
        if (all.some((e) => e.organizer?.email !== mine.organizer?.email)) continue
        if (!partyOf(event, me)) continue
        // A cancelled event comes back only by a newer request, never by the
        // one that was already superseded when it was cancelled.
        if (mine.status === "CANCELLED" && event.sequence <= mine.sequence) continue
        // An unchanged version keeps the answer already given; a new one asks again.
        const answered = event.sequence === mine.sequence ? partyOf(mine, me)?.status : null
        const incoming = withoutMethod(object.calendar)
        const base =
          !object.master && kept.master
            ? mergeOverrides(stored.ical, incoming)
            : serializeIcal(incoming)
        const next = answered ? (setParticipation(base, me, answered) ?? base) : base
        // What a message is read as is looser than what is stored; an update
        // the store would refuse leaves the copy here as it is.
        try {
          readObject(next)
        } catch {
          continue
        }
        await rewrite(stored, next)
      }
    }
  } catch (error) {
    console.error("[corsair] could not apply a scheduling message:", (error as Error).message)
  }
}
