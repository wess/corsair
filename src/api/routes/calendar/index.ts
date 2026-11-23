import { randomUUID } from "node:crypto"
import { delR, getR, json, patchR, postR, type Route } from "@wess/atlas/server"
import { z } from "zod"
import type { MailIdentity } from "../../../auth/index.ts"
import {
  FETCH_COOLDOWN_MS,
  feedUrl,
  mayFetchNow,
  refreshFeed,
  subscribe,
} from "../../../calendars/feed/index.ts"
import { draftOf, type EventForm } from "../../../calendars/form/index.ts"
import {
  calendarOf,
  calendarsAllowed,
  calendarsOf,
  createCalendar,
  defaultCalendar,
  deleteCalendar,
  deleteObject,
  headsBetween,
  isSubscription,
  MAX_CALENDARS,
  ownedCalendar,
  ownedObject,
  putObject,
  updateCalendar,
  validColor,
  withText,
} from "../../../calendars/index.ts"
import {
  conflict,
  forbidden,
  invalidIdempotencyKey,
  invalidParameter,
  notFound,
  rateLimitExceeded,
} from "../../../errors/index.ts"
import {
  buildEvent,
  type CalEvent,
  type CalObject,
  cancelInstance,
  findInstance,
  objectOf,
  occurrences,
  reviseEvent,
} from "../../../ical/event/index.ts"
import { first, isIcalError, parseIcal } from "../../../ical/index.ts"
import { withIdempotency } from "../../../idempotency/index.ts"
import { type Announcement, type Answer, announce, answerInvite } from "../../../invites/index.ts"
import type { Calendar, CalendarObject } from "../../../schema/index.ts"
import { calendarObject, eventObject, occurrenceObject } from "../../../serialize/index.ts"
import { calendared, identityOf } from "../../pipes/index.ts"

/**
 * The calendar API: the same rows CalDAV serves, so an event made here is on
 * the phone at its next sync and one made on the phone is here on reload.
 *
 * It has two callers, and `calendared` in `../../pipes` tells them apart: the
 * webmail with its session, and a program with an app password that carries
 * the `calendar` scope. Both are the mailbox and nothing wider.
 *
 * Every query is scoped by `address_id` in SQL. A calendar or event id from
 * another mailbox is a 404, the same as one that does not exist.
 *
 * An event is written through the same `putObject` a CalDAV client's PUT goes
 * through, conditional on the etag the caller read, so an edit here cannot
 * silently overwrite one a phone made in the meantime.
 */

const DAY = 86_400_000

/** The widest window one request may ask for: a year's view and its edges. */
const MAX_WINDOW_MS = 400 * DAY

/** Occurrences one request returns. Past this the client is told it is not seeing everything. */
const MAX_OCCURRENCES = 5_000

/** Guests on one event. Each is a recipient of the invitation, so this is also a bound on mail. */
const MAX_ATTENDEES = 100

/** Stored entries one listing looks at: every one of a full calendar. */
const MAX_CANDIDATES = 20_000

/** How long one listing may spend reading and expanding before it answers with what it has. */
const LISTING_BUDGET_MS = 2_000

const fetchingTooFast = () => rateLimitExceeded(Math.ceil(FETCH_COOLDOWN_MS / 1000), 1)

const allowed = (identity: MailIdentity): MailIdentity => {
  if (!calendarsAllowed(identity.address)) throw forbidden("This mailbox has no calendar.")
  return identity
}

const instantOfQuery = (value: string | undefined, name: string): number => {
  const ms = value && /^\d{4}-\d{2}-\d{2}/.test(value) ? new Date(value).getTime() : Number.NaN
  if (Number.isNaN(ms)) throw invalidParameter(`\`${name}\` must be an ISO 8601 date.`)
  return ms
}

const calendarFor = async (identity: MailIdentity, id: string): Promise<Calendar> => {
  const calendar = await ownedCalendar(identity.address.id, id)
  if (!calendar) throw notFound("Calendar not found.")
  return calendar
}

type Loaded = { stored: CalendarObject; calendar: Calendar; object: CalObject }

const eventFor = async (identity: MailIdentity, id: string): Promise<Loaded> => {
  const stored = await ownedObject(identity.address.id, id)
  const calendar = stored && (await calendarOf(stored))
  if (!stored || !calendar) throw notFound("Event not found.")
  try {
    const object = objectOf(parseIcal(stored.ical))
    if (object.kind !== "VEVENT") throw notFound("Event not found.")
    return { stored, calendar, object }
  } catch (error) {
    if (isIcalError(error)) throw notFound("Event not found.")
    throw error
  }
}

const mainOf = (object: CalObject): CalEvent => (object.master ?? object.overrides[0]) as CalEvent

/** Refuses a change to something that is not this mailbox's to change. */
const editable = (loaded: Loaded, me: string): void => {
  if (isSubscription(loaded.calendar)) {
    throw forbidden("This calendar is a subscription; it changes where it is published.")
  }
  const organizer = mainOf(loaded.object).organizer
  if (organizer && organizer.email !== me) {
    throw forbidden("Only the organizer can change this event.")
  }
}

const view = (
  identity: MailIdentity,
  loaded: Loaded,
  viewerZone: string | null,
  instanceId: string | null,
) => {
  const found = instanceId ? findInstance(loaded.object, instanceId) : null
  if (instanceId && !found) throw notFound("That occurrence does not exist.")
  return eventObject(loaded.stored, loaded.object, found?.event ?? mainOf(loaded.object), {
    me: identity.email.toLowerCase(),
    readOnly: isSubscription(loaded.calendar),
    viewerZone,
    instance: found && instanceId ? { id: instanceId, start: found.start, end: found.end } : null,
  })
}

const reloaded = (calendar: Calendar, stored: CalendarObject): Loaded => ({
  stored,
  calendar,
  object: objectOf(parseIcal(stored.ical)),
})

/**
 * Every body is a strict object: a field this does not know is refused, not
 * dropped. `attendee` for `attendees` would otherwise make an event with no
 * guests and say it worked.
 */
const recurrence = z
  .union([
    z.literal("keep"),
    z.strictObject({
      freq: z.enum(["daily", "weekly", "monthly", "yearly"]),
      interval: z.number().int().min(1).max(99).default(1),
      by_day: z
        .array(z.enum(["SU", "MO", "TU", "WE", "TH", "FR", "SA"]))
        .max(7)
        .optional(),
      count: z.number().int().min(1).max(999).nullable().optional(),
      until: z.string().max(10).nullable().optional(),
    }),
  ])
  .nullable()

const fields = {
  summary: z.string().max(500),
  location: z.string().max(1000),
  description: z.string().max(10_000),
  all_day: z.boolean(),
  start: z.string().max(25),
  end: z.string().max(25),
  timezone: z.string().max(100).nullable(),
  recurrence,
  attendees: z
    .array(
      z.strictObject({
        email: z.string().email().max(320),
        name: z.string().max(200).nullable().optional(),
      }),
    )
    .max(MAX_ATTENDEES),
  alarm: z.number().int().min(0).max(40_320).nullable(),
}

/** An etag as this API hands them out; it goes into a precondition, so nothing else is let near one. */
const etag = z.string().regex(/^[0-9a-f]{32}$/, "must be an `etag` this API returned")

/** False saves the change and mails nobody about it. */
const notify = z.boolean().default(true)

/** A new event: everything but when it is has a default. */
const created = z.strictObject({
  summary: fields.summary.default(""),
  location: fields.location.default(""),
  description: fields.description.default(""),
  all_day: fields.all_day.default(false),
  start: fields.start,
  end: fields.end,
  timezone: fields.timezone.default(null),
  recurrence: fields.recurrence.default(null),
  attendees: fields.attendees.default([]),
  alarm: fields.alarm.default(null),
  calendar_id: z.string().uuid().optional(),
  notify,
})

/** A change: only what is sent. See the route for what leaving a field out means. */
const changed = z.strictObject({
  summary: fields.summary.optional(),
  location: fields.location.optional(),
  description: fields.description.optional(),
  all_day: fields.all_day.optional(),
  start: fields.start.optional(),
  end: fields.end.optional(),
  timezone: fields.timezone.optional(),
  recurrence: fields.recurrence.optional(),
  attendees: fields.attendees.optional(),
  alarm: fields.alarm.optional(),
  calendar_id: z.string().uuid().optional(),
  scope: z.enum(["all", "one"]).default("all"),
  recurrence_id: z.string().max(20).nullable().optional(),
  etag: etag.optional(),
  notify,
})

const eventParams = z.object({ event_id: z.string().uuid() })
const calendarParams = z.object({ calendar_id: z.string().uuid() })
const queryOf = (c: { query?: unknown }) => (c.query ?? {}) as Record<string, string>

const etagOfQuery = (value: string | undefined): string | null => {
  if (value === undefined) return null
  const parsed = etag.safeParse(value)
  if (!parsed.success) throw invalidParameter("`etag` must be one this API returned.")
  return parsed.data
}

const color = z
  .string()
  .refine(validColor, "must be a colour such as #2f6fed")
  .nullable()
  .optional()

/** `draftOf`, with a malformed rule reported as the caller's mistake it is. */
const draftFrom = (input: EventForm, kept: string | null, shown: EventForm | null = null) => {
  try {
    return draftOf(input, kept, shown)
  } catch (error) {
    if (isIcalError(error)) throw invalidParameter("`recurrence` is not a rule this can repeat on.")
    throw error
  }
}

const SILENT: Announcement = { sent: 0, error: null }

/**
 * `putObject`, with "this is not something a calendar can hold" answered as
 * the caller's problem. An edit can push an event another client wrote past the
 * size a stored object may be, and that is a 400, not a fault.
 */
const store = async (input: Parameters<typeof putObject>[0]) => {
  try {
    return await putObject(input)
  } catch (error) {
    if (isIcalError(error)) throw invalidParameter("That is more than one event can hold.")
    throw error
  }
}

/**
 * `Idempotency-Key` on a create, so a caller that timed out can ask again
 * without making the event twice and inviting everyone twice.
 *
 * The table is keyed by account, and one account's domains hold many
 * mailboxes, so the mailbox goes into the key: a replay answers with the first
 * response, and that must never be another mailbox's event.
 */
const idempotent = async <T>(
  identity: MailIdentity,
  header: string | null,
  body: unknown,
  work: () => Promise<T>,
): Promise<T> => {
  // Shorter than the store's own limit, to leave room for the mailbox in front.
  if (header !== null && (header.length < 1 || header.length > 200)) {
    throw invalidIdempotencyKey("`Idempotency-Key` must be between 1 and 200 characters.")
  }
  const key = header === null ? null : `calendar:${identity.address.id}:${header}`
  return (await withIdempotency(identity.domain.user_id, key, body, work)).body as T
}

const writeContext = (identity: MailIdentity) => ({
  organizer: { email: identity.email.toLowerCase(), name: identity.address.name || null },
  now: new Date(),
})

export const calendarRoutes: Route[] = [
  getR("/api/mail/calendars", { before: calendared, assigns: {} as never }, async (c) => {
    const identity = allowed(identityOf(c))
    const rows = await calendarsOf(identity.address.id)
    return json(c, 200, { object: "list", data: rows.map(calendarObject) })
  }),

  /**
   * A new calendar, or with `url` a subscription to one published elsewhere.
   * A subscription is fetched once before this answers, so a wrong address is
   * a message on the screen rather than an empty calendar an hour later.
   */
  postR(
    "/api/mail/calendars",
    {
      body: z.object({
        name: z.string().trim().max(200).default(""),
        color,
        url: z.string().max(2000).optional(),
      }),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const url = c.body.url === undefined ? null : feedUrl(c.body.url)
      if (c.body.url !== undefined && !url) {
        throw invalidParameter("`url` must be the http(s) or webcal address of a calendar feed.")
      }
      if (!url && !c.body.name) throw invalidParameter("`name` is required.")
      if (url && !mayFetchNow(identity.address.id)) throw fetchingTooFast()

      const result = url
        ? await subscribe(identity.address.id, {
            name: c.body.name || "Calendar",
            color: c.body.color,
            url,
          })
        : await createCalendar(identity.address.id, {
            slug: randomUUID(),
            name: c.body.name,
            color: c.body.color ?? null,
          })
      if (!result.ok) {
        throw conflict(
          result.reason === "limit"
            ? `A mailbox can have ${MAX_CALENDARS} calendars.`
            : "A calendar by that name already exists.",
        )
      }
      if (url) {
        // An address that does not work is refused now, with its reason, rather
        // than kept as an empty calendar that fails again every hour.
        const first = await refreshFeed(result.calendar)
        if (first.error) {
          await deleteCalendar(result.calendar)
          throw invalidParameter(first.error)
        }
      }
      const calendar = await calendarFor(identity, result.calendar.id)
      return json(c, 201, calendarObject(calendar))
    },
  ),

  postR(
    "/api/mail/calendars/:calendar_id/refresh",
    { params: calendarParams, before: calendared, assigns: {} as never },
    async (c) => {
      const identity = allowed(identityOf(c))
      const calendar = await calendarFor(identity, c.params.calendar_id)
      if (!isSubscription(calendar)) throw invalidParameter("Only a subscription can be refreshed.")
      if (!mayFetchNow(identity.address.id)) throw fetchingTooFast()
      await refreshFeed(calendar)
      return json(c, 200, calendarObject(await calendarFor(identity, calendar.id)))
    },
  ),

  patchR(
    "/api/mail/calendars/:calendar_id",
    {
      params: calendarParams,
      body: z.object({ name: z.string().trim().min(1).max(200).optional(), color }),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const calendar = await calendarFor(identity, c.params.calendar_id)
      const updated = await updateCalendar(calendar, {
        ...(c.body.name !== undefined ? { name: c.body.name } : {}),
        ...(c.body.color !== undefined ? { color: c.body.color } : {}),
      })
      return json(c, 200, calendarObject(updated))
    },
  ),

  delR(
    "/api/mail/calendars/:calendar_id",
    { params: calendarParams, before: calendared, assigns: {} as never },
    async (c) => {
      const identity = allowed(identityOf(c))
      const calendar = await calendarFor(identity, c.params.calendar_id)
      if (!isSubscription(calendar)) {
        const others = (await calendarsOf(identity.address.id)).filter(
          (other) => other.id !== calendar.id && !isSubscription(other),
        )
        // Without one there is nowhere to put a new event or an accepted invitation.
        if (!others.length) throw conflict("This is the only calendar that can hold events.")
      }
      await deleteCalendar(calendar)
      return json(c, 200, { object: "calendar", id: calendar.id, deleted: true })
    },
  ),

  /** Everything that happens in a window, across the mailbox's calendars. */
  getR(
    "/api/mail/calendar/events",
    {
      query: z.record(z.string(), z.string()).optional(),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const query = queryOf(c)
      const from = instantOfQuery(query.start, "start")
      const to = instantOfQuery(query.end, "end")
      if (to <= from) throw invalidParameter("`end` must be after `start`.")
      if (to - from > MAX_WINDOW_MS) throw invalidParameter("That is more than a year at once.")

      const every = await calendarsOf(identity.address.id)
      const only = query.calendar_id
      // Not one of this mailbox's, whatever else it is: an id that is not a
      // UUID at all gets the same answer as somebody else's calendar.
      if (only !== undefined && !every.some((calendar) => calendar.id === only)) {
        throw notFound("Calendar not found.")
      }
      const calendars = new Map(
        every
          .filter((calendar) => only === undefined || calendar.id === only)
          .map((calendar) => [calendar.id, calendar]),
      )
      const me = identity.email.toLowerCase()
      const data: ReturnType<typeof occurrenceObject>[] = []
      let truncated = false

      const deadline = Date.now() + LISTING_BUDGET_MS
      // Across every calendar of the mailbox this could be a million rows, so
      // the candidates are bounded before any of them is read.
      const found = await headsBetween(
        [...calendars.keys()],
        from,
        to,
        ["VEVENT"],
        MAX_CANDIDATES + 1,
      )
      if (found.length > MAX_CANDIDATES) truncated = true
      const heads = found.slice(0, MAX_CANDIDATES)
      for await (const stored of withText(heads)) {
        // One entry this cannot read or place is one entry left out. Outside
        // the try, a single stored event with a time no date can hold made
        // every listing of the mailbox a 500 until someone deleted it by id.
        try {
          const object = objectOf(parseIcal(stored.ical))
          const readOnly = isSubscription(calendars.get(stored.calendar_id) as Calendar)
          for (const occurrence of occurrences(object, from, to, 1_000)) {
            data.push(occurrenceObject(stored, occurrence, { me, readOnly }))
          }
        } catch {
          continue
        }
        // Expanding is work per stored entry whether or not anything comes of
        // it, so the time is bounded as well as the count.
        if (data.length >= MAX_OCCURRENCES || Date.now() > deadline) {
          truncated = true
          break
        }
      }
      data.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
      return json(c, 200, { object: "list", data: data.slice(0, MAX_OCCURRENCES), truncated })
    },
  ),

  /**
   * Makes an event, and mails its guests unless `notify` is false.
   *
   * With an `Idempotency-Key` a repeat of the same request answers with the
   * event the first one made. Without one a retry is a second event and a
   * second invitation to everybody on it.
   */
  postR(
    "/api/mail/calendar/events",
    { body: created, before: calendared, assigns: {} as never },
    async (c) => {
      const identity = allowed(identityOf(c))
      const { calendar_id: calendarId, notify: telling, ...input } = c.body
      const body = await idempotent(
        identity,
        c.headers.get("idempotency-key"),
        c.body,
        async () => {
          const calendar = calendarId
            ? await calendarFor(identity, calendarId)
            : await defaultCalendar(identity.address.id)
          if (isSubscription(calendar)) {
            throw forbidden("This calendar is a subscription; it changes where it is published.")
          }

          const uid = randomUUID()
          const text = buildEvent(draftFrom(input, null), {
            ...writeContext(identity),
            uid: `${uid}@${identity.domain.name}`,
          })
          const result = await store({
            calendar,
            href: `${uid}.ics`,
            ical: text,
            precondition: { ifNoneMatch: "*" },
          })
          if (!result.ok) {
            throw conflict(
              result.reason === "full"
                ? "This calendar is full."
                : "The event could not be added. Try again.",
            )
          }
          const invitations = telling
            ? await announce(identity, { before: null, after: text, significant: true })
            : SILENT
          return {
            ...view(identity, reloaded(calendar, result.object), input.timezone, null),
            invitations,
          }
        },
      )
      return json(c, 201, body)
    },
  ),

  /**
   * Answers an invitation that is already on the calendar. Registered ahead of
   * the `:event_id` routes below it only for the reader: the methods differ.
   */
  postR(
    "/api/mail/calendar/events/:event_id/respond",
    {
      params: eventParams,
      body: z.object({ status: z.enum(["accept", "tentative", "decline"]) }),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const loaded = await eventFor(identity, c.params.event_id)
      if (isSubscription(loaded.calendar)) {
        throw forbidden("This calendar is a subscription; it changes where it is published.")
      }
      // What can refuse this is a refusal already written for the caller: not
      // invited, a domain that cannot send, the day's limit. Anything else is
      // a fault and is answered as one, without its text.
      const stored = await answerInvite(identity, loaded.stored.ical, c.body.status as Answer)
      return json(c, 200, view(identity, reloaded(loaded.calendar, stored), null, null))
    },
  ),

  getR(
    "/api/mail/calendar/events/:event_id",
    {
      params: eventParams,
      query: z.record(z.string(), z.string()).optional(),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const query = queryOf(c)
      const loaded = await eventFor(identity, c.params.event_id)
      return json(
        c,
        200,
        view(identity, loaded, query.tz?.slice(0, 100) ?? null, query.recurrence_id ?? null),
      )
    },
  ),

  /**
   * Changes an event. `scope: "one"` with a `recurrence_id` changes that
   * occurrence alone; otherwise the whole event, series included.
   *
   * A field that is not sent is not changed. That is the whole reason this is
   * a PATCH: a caller that sends a new title must not find it has also removed
   * every guest and mailed them a cancellation. `attendees`, when sent, is the
   * new list. When an event *is* comes as a set, `start` and `end` with
   * `timezone`, because a clock reading means nothing without its zone and the
   * one the caller has in mind need not be the one the event was written in.
   */
  patchR(
    "/api/mail/calendar/events/:event_id",
    { params: eventParams, body: changed, before: calendared, assigns: {} as never },
    async (c) => {
      const identity = allowed(identityOf(c))
      const me = identity.email.toLowerCase()
      const loaded = await eventFor(identity, c.params.event_id)
      editable(loaded, me)

      const {
        calendar_id: calendarId,
        scope,
        recurrence_id: recurrenceId,
        etag: expected,
        notify: telling,
        ...sent
      } = c.body
      const instance = scope === "one" ? (recurrenceId ?? null) : null
      if (scope === "one" && !instance) {
        throw invalidParameter("`recurrence_id` says which occurrence to change.")
      }
      const master = loaded.object.master
      const kept = master ? (first(master.component, "RRULE")?.value ?? null) : null

      // What this event reads as, in the zone the caller is working in: the
      // same thing a GET with that `tz` returned. The edit is laid over it.
      const shown = view(identity, loaded, sent.timezone ?? null, instance).form
      const retimed =
        sent.all_day !== undefined ||
        sent.start !== undefined ||
        sent.end !== undefined ||
        sent.timezone !== undefined
      const allDay = sent.all_day ?? shown.all_day
      if (retimed && (!sent.start || !sent.end || (!allDay && !sent.timezone))) {
        throw invalidParameter(
          "To change when an event is, send `start` and `end` together, with `timezone` unless it is all-day.",
        )
      }
      const merged: EventForm = {
        ...shown,
        ...Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined)),
        // Left out, the rule stays as it is written, whatever the menu makes of it.
        recurrence: sent.recurrence === undefined ? "keep" : sent.recurrence,
      }

      let revision: ReturnType<typeof reviseEvent>
      try {
        revision = reviseEvent(
          loaded.stored.ical,
          draftFrom(merged, kept, shown),
          writeContext(identity),
          instance,
        )
      } catch (error) {
        if (isIcalError(error)) throw notFound("That occurrence does not exist.")
        throw error
      }

      const target =
        calendarId && calendarId !== loaded.calendar.id && !instance
          ? await calendarFor(identity, calendarId)
          : loaded.calendar
      if (isSubscription(target)) throw forbidden("A subscription cannot be written to.")
      const moving = target.id !== loaded.calendar.id
      const held = `"${expected ?? loaded.stored.etag}"`

      const result = await store({
        calendar: target,
        href: loaded.stored.href,
        ical: revision.text,
        precondition: moving ? { ifNoneMatch: "*" } : { ifMatch: held },
      })
      if (!result.ok) {
        throw conflict(
          result.reason === "precondition" || result.reason === "uid_conflict"
            ? "This event changed elsewhere. Reload and try again."
            : result.reason === "full"
              ? "That calendar is full."
              : "The event could not be saved.",
        )
      }
      if (moving) {
        // Written to the new calendar first, so a failure leaves it where it
        // was. The old copy goes only if it is still the one that was read: if
        // a phone changed it in the meantime, the move is undone and refused
        // rather than the phone's change lost with the copy that carried it.
        const removed = await deleteObject({
          calendar: loaded.calendar,
          href: loaded.stored.href,
          precondition: { ifMatch: held },
        })
        if (!removed.ok) {
          await deleteObject({ calendar: target, href: result.object.href })
          throw conflict("This event changed elsewhere. Reload and try again.")
        }
      }

      const invitations = telling
        ? await announce(identity, {
            before: loaded.stored.ical,
            after: revision.text,
            significant: revision.significant,
          })
        : SILENT
      return json(c, 200, {
        ...view(identity, reloaded(target, result.object), sent.timezone ?? null, null),
        invitations,
      })
    },
  ),

  /**
   * Removes an event, or with `scope=one` a single occurrence of a series.
   *
   * Anyone may take an event off their own calendar. Attendees are told only
   * when it is the organizer doing it — removing a copy of someone else's
   * meeting says nothing to anyone; declining is what does that.
   */
  delR(
    "/api/mail/calendar/events/:event_id",
    {
      params: eventParams,
      query: z.record(z.string(), z.string()).optional(),
      before: calendared,
      assigns: {} as never,
    },
    async (c) => {
      const identity = allowed(identityOf(c))
      const query = queryOf(c)
      const loaded = await eventFor(identity, c.params.event_id)
      if (isSubscription(loaded.calendar)) {
        throw forbidden("This calendar is a subscription; it changes where it is published.")
      }

      if (query.scope !== undefined && query.scope !== "one" && query.scope !== "all") {
        throw invalidParameter("`scope` is `all` or `one`.")
      }
      if (query.notify !== undefined && query.notify !== "true" && query.notify !== "false") {
        throw invalidParameter("`notify` is `true` or `false`.")
      }
      const telling = query.notify !== "false"
      // Always the copy that was read here; with `etag`, the copy the caller read.
      const held = { ifMatch: `"${etagOfQuery(query.etag) ?? loaded.stored.etag}"` }
      const elsewhere = () => conflict("This event changed elsewhere. Reload and try again.")

      let after: string | null = null
      if (query.scope === "one") {
        if (!query.recurrence_id) {
          throw invalidParameter("`recurrence_id` says which occurrence to remove.")
        }
        try {
          after = cancelInstance(loaded.stored.ical, query.recurrence_id.slice(0, 20), new Date())
        } catch (error) {
          if (isIcalError(error)) throw notFound("That occurrence does not exist.")
          throw error
        }
        const result = await store({
          calendar: loaded.calendar,
          href: loaded.stored.href,
          ical: after,
          precondition: held,
        })
        if (!result.ok) throw elsewhere()
      } else {
        const result = await deleteObject({
          calendar: loaded.calendar,
          href: loaded.stored.href,
          precondition: held,
        })
        if (!result.ok)
          throw result.reason === "not_found" ? notFound("Event not found.") : elsewhere()
      }
      const invitations = telling
        ? await announce(identity, { before: loaded.stored.ical, after, significant: true })
        : SILENT
      return json(c, 200, { object: "event", id: loaded.stored.id, deleted: true, invitations })
    },
  ),
]
