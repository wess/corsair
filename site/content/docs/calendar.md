---
title: Calendars (CalDAV)
description: Calendars hosted with the mailbox, synced to phones and desktop clients over CalDAV, shown in the webmail, wired to the invitations that arrive and leave by mail, and open to scripts through an API with its own credential.
section: reference
order: 6.6
short: Calendars (CalDAV)
eyebrow: Reference
---

# Calendars (CalDAV)

Every mailbox has calendars. Phones and desktop clients sync them over CalDAV
([RFC 4791](https://datatracker.ietf.org/doc/html/rfc4791)), the webmail shows
the same rows, and invitations are handled where they actually travel: in the
mail. An event made on your phone is in the webmail on reload, and a meeting
request you accept in the webmail is on your phone at its next sync.

There are four parts, and they are useful separately:

- **Hosted calendars.** As many as fifty per mailbox, each a CalDAV collection.
- **Subscriptions.** A read-only copy of a calendar kept somewhere else, by its
  iCalendar address. This is how a calendar at another provider shows up beside
  yours.
- **Invitations.** A meeting request in your inbox can be answered from the
  message, and an event you create with guests mails them one.
- **An API.** The same calendars over JSON for a script, with a credential that
  opens nothing else. See [Calendar API](#calendar-api).

CalDAV runs on the same HTTPS address as the panel and the webmail, under the
same `/dav/` path as [contacts](contacts.html). There is no extra port.

| Setting | Value |
| --- | --- |
| Server | the panel's hostname, e.g. `mail.example.com` |
| Path | `/dav/` (clients that follow `/.well-known/caldav` find it alone) |
| Username | the full email address |
| Password | the mailbox password, or an app password with the **Contacts and calendars** scope (`dav`) |

## Setting up a client

The webmail shows these values for the signed-in mailbox under **Calendar →
Sync a phone or computer**.

### iPhone and iPad

**Settings → Calendar → Accounts → Add Account → Other → Add CalDAV Account.**

- **Server**: `mail.example.com`
- **User Name**: you@example.com
- **Password**: your mailbox password

iOS finds the calendars through `/.well-known/caldav`. If it reports it cannot
connect, open **Advanced Settings** and confirm **Use SSL** is on and the port is
443.

### macOS Calendar

**Calendar → Settings → Accounts → +** (or **System Settings → Internet
Accounts → Add Other Account**) **→ CalDAV account**. Choose **Manual** as the
account type and enter the same three values as on iOS.

### Thunderbird

**Calendar → New Calendar → On the Network**. Enter your email address as the
username and `https://mail.example.com/dav/` as the location. Thunderbird lists
the calendars it finds and asks for the mailbox password.

### Android (DAVx⁵)

One DAVx⁵ account syncs contacts and calendars both. **+ → Login with URL and
user name**:

- **Base URL**: `https://mail.example.com/dav/`
- **User name**: you@example.com
- **Password**: your mailbox password

## Subscribing to a calendar kept elsewhere

In the webmail: **Calendar → Add a calendar → Subscribe to one**, and paste the
calendar's iCalendar address. Every large calendar host publishes one per
calendar, usually labelled a private or secret address in iCal format, under the
calendar's sharing settings. A `webcal://` link works as it is.

A subscription is a calendar like any other for reading: it is in the webmail,
and it syncs to every CalDAV client the mailbox has, so adding it once reaches
your phone as well. It is read-only everywhere. Events in it change where the
calendar is published, and the copy here follows about once an hour.

:::note Why subscriptions, and not a sign-in to the other provider.
Reading a published feed needs no account with the other host, no OAuth client
for whoever runs this server to register and keep approved, and no credential
that could change anything. A two-way connection needs all three. For a
self-hosted server that trade is a poor one, so it is not offered.
:::

**The address is a credential.** Whoever has it can read the calendar, so it is
encrypted at rest, never returned by any API, and erased when you unsubscribe.
The webmail shows the host it came from and nothing more.

**A refresh that changes nothing writes nothing.** Some hosts stamp every export
with the time it was produced. Those stamps are pinned before comparing, so your
phone does not re-download the whole calendar every hour.

A feed that fails keeps its last good copy, and the reason is shown on the
calendar in the webmail. A feed may be up to 5 MB and 20,000 entries. Each
entry is stored with the time zone definitions it uses, so a feed that would
come to more than 30 MB that way is refused rather than copied.

Private and loopback addresses are refused unless the operator sets
`CALENDAR_FEED_ALLOW_PRIVATE=true`; redirects are followed, each hop checked the
same way, and never from HTTPS down to HTTP.

## Invitations

An invitation is a message with a calendar part
([RFC 6047](https://datatracker.ietf.org/doc/html/rfc6047)). The webmail reads
that part and shows what it says on the message, with the actions that apply.

**Answering one.** Accept, Maybe or Decline does two things: your answer is
mailed to the organizer, and the event goes on your default calendar with that
answer recorded. The answer is sent first, so the calendar never says "accepted"
about a reply that could not go. A declined event stays on the calendar, marked
declined, so you can change your mind.

**Nothing that merely arrives is added to a calendar.** That is how calendar
spam works wherever it is allowed. Mail may change a calendar with nobody at the
keyboard in exactly three cases, each about an event that is already there and
each requiring the sender to pass SPF or DKIM aligned with the From address:

| Message | Requires | Effect |
| --- | --- | --- |
| A reply | The sender is an attendee of an event you organize | That attendee's own answer is recorded |
| A cancellation | The sender is the event's organizer, and you are among those it tells | The event is marked cancelled |
| An updated request | The sender is the event's organizer, it still names them as organizer, and it still invites you | The event is replaced; a new time asks for your answer again |

A message in Junk is ignored for all three, and so is one about an older
version of the event than the calendar holds. A signature proves who wrote a
message, not who sent it on: a cancellation addressed to somebody else, or the
original request replayed after the event was cancelled, is as authentic as the
day it was signed and changes nothing here.

**The buttons on a message obey the same rule.** When the event is already on
your calendar, a message is offered as a way to change or remove it only if it
comes from that event's organizer and is at least as new. A message that merely
names the UID of an event you organize offers nothing.

**Inviting people.** An event created with guests, in the webmail or through
the [API](#calendar-api), mails each one a request, signed with the domain's
DKIM key and counted against the mailbox's daily sending limit like any other
mail. Changing the time, the place or the
recurrence sends an update and resets their answers; changing only the title or
the notes does not. Removing a guest sends them a cancellation, and deleting the
event sends one to everybody.

:::note Invitations from a phone.
Corsair is not a scheduling server in the sense of
[RFC 6638](https://datatracker.ietf.org/doc/html/rfc6638): there is no schedule
inbox, and it does not send mail on behalf of an event a CalDAV client saves.
A client that invites someone sends the invitation itself, through your mail
account, which is what clients do against any server without that extension.
:::

## What is supported

- **Discovery**: `/.well-known/caldav` redirects to `/dav/`;
  `current-user-principal`, `calendar-home-set` and
  `calendar-user-address-set` are answered so a client that only knows a
  hostname gets the rest of the way.
- **MKCALENDAR**, and the extended `MKCOL` some clients send instead, with a
  name, description, colour, order, default time zone and component set.
  **PROPPATCH** changes those afterwards, and **DELETE** removes a calendar and
  everything in it.
- **PROPFIND** at depth 0 and 1 on the principal, the home set, each calendar
  and each entry, including `getctag` and `sync-token`.
- **REPORT**: `calendar-query` with a time range, text matches on any property,
  and tests for a nested component; `calendar-multiget`; and `sync-collection`
  ([RFC 6578](https://datatracker.ietf.org/doc/html/rfc6578)), which reports
  deletions as well as changes.
- **GET, PUT, DELETE** with ETags. `If-Match` and `If-None-Match: *` are
  honoured, so a client editing a stale copy gets a 412 rather than overwriting
  a newer one.
- **Events, tasks and journal entries** (`VEVENT`, `VTODO`, `VJOURNAL`), up to
  **1 MB** each, one UID per entry and unique within its calendar. Entries are
  stored and served back byte for byte. A mailbox's calendars hold **256 MB**
  between them; past that a write that would add to it is a 507.
- **Recurring events**, including overridden and excluded instances. A time
  range is answered by expanding the rule, so a weekly meeting that started
  years ago is found in next week's window.
- **Time zones** by IANA name, by Windows name (what Exchange writes), and from
  the `VTIMEZONE` an entry carries when its zone has no other definition.

Some answers are bounded, and a client is told when it has reached one rather
than given a short answer that looks complete:

| | |
| --- | --- |
| Requests | 60 a second per mailbox across `/dav/`. Past it, 429 with `Retry-After` |
| One response | 32 MB of entries' own text. A `calendar-query`, `sync-collection` or `PROPFIND` that asks for more is a 507 with `number-of-matches-within-limits`; in a `calendar-multiget` the entries that did not fit are each a 507, to be asked for again |
| `calendar-multiget` | 5,000 names, each answered once however often it is named |
| `calendar-query` | 5 seconds of matching, then the same 507. 40 filter tests |
| Deleted entries | Remembered for 90 days, and the 5,000 most recent per calendar. A `sync-token` older than that gets `valid-sync-token` (403) and the client syncs from the start |
| Recurrence rules | 1,500 times of day. A rule that names more, or one that costs more to expand than a thousand years of a daily rule, is read as ending there |

Clients that sync by etag and fetch what changed, which is all of the ones
above, never meet the 32 MB limit.

## What is not

- **No scheduling extension.** See the note above. Free-busy queries are not
  answered either.
- **No sharing** between mailboxes, and no delegation. Another mailbox's
  calendars are a 404, exactly like ones that do not exist.
- **No two-way connection** to a calendar hosted elsewhere. Subscriptions are
  read-only.
- **Reminders are the client's.** An alarm on an event is stored and synced, and
  each device fires its own. The server sends no reminder mail.
- **A time range on tasks matches every task.** The rules for placing a task in
  time turn on four optional properties; a client is handed all of them rather
  than risk hiding one.
- **A range on one instance of a series is not split.** "This and following"
  edits written by a client are stored and served, but the webmail offers "this
  occurrence" and "the whole series".
- **Alias, group, and agent addresses have no calendars**, for the same reasons
  they have no address book.
- **Not over JMAP.** `urn:ietf:params:jmap:calendars` is not advertised.

## Calendar API

The same calendars over JSON, for a script or an integration. The webmail is
built on these routes, so everything it can do with a calendar a program can do
too, and an event made here is on the phone at its next sync.

```sh
curl https://mail.example.com/api/mail/calendar/events \
  -u you@example.com:abcd-efgh-jkmn-pqrs-tuvw \
  -H 'content-type: application/json' \
  -H 'idempotency-key: planning-2026-12-01' \
  -d '{
    "summary": "Planning",
    "start": "2026-12-01T10:00",
    "end": "2026-12-01T10:30",
    "timezone": "Europe/Berlin",
    "attendees": [{ "email": "sam@example.net" }]
  }'
```

### The credential

HTTP Basic, with the full address as the username and an
[app password](client-setup.html#app-passwords) that has the **Calendar API**
scope (`calendar`) as the password. Make one in the webmail's settings or on the
address's App passwords tab in the panel.

- **Never the mailbox password.** It is refused here for every mailbox, with no
  setting to allow it. A script keeps its credential in a file, and for a
  mailbox that shares its owner's account password that would be the password
  to the panel.
- **The scope is asked for by name.** An app password made without choosing
  opens the mail protocols and not this API, and app passwords that existed
  before the scope did not gain it.
- **It opens the routes in the table below and nothing else.** Not mail, not
  contacts, not CalDAV, and not the route that makes more app passwords.
- **It can send mail as the mailbox**, because inviting people is mail. That is
  the reason the scope is separate. Invitations are DKIM-signed and count
  against the mailbox's daily sending limit like anything else it sends.
- **Deleting the app password stops it at once**, and so does disabling the
  mailbox. Changing the mailbox password does not.

Failed attempts count towards the same per-IP ban as the mail protocols, and an
unknown address costs the same time to refuse as a wrong secret. A request that
carries an `Authorization` header is judged on that header alone: it never falls
back to a browser session that happens to be signed in. A browser on another
site that tries to change anything is refused before authentication, and no
response from this API may be cached.

The webmail's own session cookie is the other way in, and is what the webmail
uses. A 401 carries a `WWW-Authenticate` challenge only when credentials were
sent.

### Limits

| | |
| --- | --- |
| Requests | 30 a second per mailbox, shared with the webmail. A 429 carries `retry-after` |
| Calendars | 50 per mailbox, subscriptions included |
| Entries | 20,000 per calendar, 1 MB each, 256 MB per mailbox |
| Guests | 100 per event |
| One listing | 400 days, 20,000 stored entries, 5,000 occurrences, and two seconds of work; past any of the last three `truncated` is true |
| Subscription fetches | One every 5 seconds per mailbox |
| `Idempotency-Key` | 1 to 200 characters, remembered for 24 hours |

### Endpoints

| Method | Path | Does |
| --- | --- | --- |
| GET | `/api/mail/calendars` | List the mailbox's calendars |
| POST | `/api/mail/calendars` | Create one (`name`, `color`), or subscribe (`url`, optional `name`, `color`). 201 |
| PATCH | `/api/mail/calendars/:calendar_id` | Rename or recolour |
| DELETE | `/api/mail/calendars/:calendar_id` | Delete with everything in it, or unsubscribe |
| POST | `/api/mail/calendars/:calendar_id/refresh` | Fetch a subscription now |
| GET | `/api/mail/calendar/events` | Everything between `start` and `end`, recurrences expanded. `calendar_id` narrows it to one calendar |
| POST | `/api/mail/calendar/events` | Create an event. 201 |
| GET | `/api/mail/calendar/events/:event_id` | One event. `recurrence_id` picks an occurrence; `tz` is the zone to show it in when its own has no name |
| PATCH | `/api/mail/calendar/events/:event_id` | Change it. `scope: "one"` with `recurrence_id` changes a single occurrence |
| DELETE | `/api/mail/calendar/events/:event_id` | Remove it, or with `scope=one&recurrence_id=` one occurrence |
| POST | `/api/mail/calendar/events/:event_id/respond` | Answer an invitation already on the calendar: `status` is `accept`, `tentative` or `decline` |

Every id is scoped to the mailbox in the query itself. Another mailbox's
calendar or event is a 404, exactly like one that does not exist, on every
route and as a `calendar_id` in a body or a filter. Alias, group and agent
addresses have no calendar and get a 403.

Errors use [the API's one shape](api.html#errors). A body with a field these
routes do not know is a 422 rather than a field quietly ignored, so `attendee`
for `attendees` cannot make an event with no guests and report success.

### Calendars

```json
{
  "object": "calendar",
  "id": "0c0e3a52-6d1b-4f6a-9d7e-2b9c1c2f7a10",
  "name": "Work",
  "color": "#2f6fed",
  "description": null,
  "default": false,
  "read_only": false,
  "subscription": null,
  "path": "/dav/calendars/<address id>/<name>/"
}
```

`color` is `#RRGGBB` or `#RRGGBBAA`. `path` is where a CalDAV client finds the
same calendar. A subscription has `read_only: true` and
`subscription: { host, checked_at, error }`: the host the feed came from, never
its address. The last calendar that can hold events cannot be deleted (409).

Subscribing fetches the feed once before answering. An address that does not
work is a 400 with the reason, and no calendar is left behind.

### Listing events

`start` and `end` are ISO 8601 instants or dates, at most 400 days apart. Each
entry in `data` is one occurrence, sorted by start:

```json
{
  "object": "event",
  "id": "5f0f8f0e-8d43-4d0b-a1b2-6a4f6a0f8d11",
  "calendar_id": "0c0e3a52-6d1b-4f6a-9d7e-2b9c1c2f7a10",
  "uid": "7b1c...@example.com",
  "summary": "Planning",
  "location": "",
  "status": "confirmed",
  "my_status": null,
  "organizer": { "email": "you@example.com", "name": "You", "me": true },
  "attendee_count": 1,
  "editable": true,
  "start": "2026-12-01T09:00:00.000Z",
  "end": "2026-12-01T09:30:00.000Z",
  "all_day": false,
  "recurrence_id": null,
  "recurring": false,
  "exception": false
}
```

`start` and `end` are instants for a timed event, `YYYY-MM-DD` for an all-day
one (with `end` exclusive), and a clock reading with no offset for an event
that names no zone. `recurrence_id` identifies one occurrence of a series: pass
it back to read, change or remove that occurrence alone. `my_status` is this
mailbox's own answer when it is a guest. `editable` is false for a subscription
and for somebody else's meeting, which can be answered or removed but not
changed.

### One event

Reading one adds `etag`, `description`, `attendees` (each with `email`, `name`
and `status`), `repeats` (the rule in words), `custom_recurrence`, and `form`:
the event as the fields below, ready to edit and send back.

### Creating and changing

| Field | |
| --- | --- |
| `summary`, `location`, `description` | Text. 500, 1,000 and 10,000 characters |
| `all_day` | Default false |
| `start`, `end` | `YYYY-MM-DDTHH:MM` on the clock in `timezone`, or `YYYY-MM-DD` when all-day. `end` is exclusive |
| `timezone` | An IANA name such as `Europe/Berlin`. Required unless all-day |
| `recurrence` | `null`, or `{ freq, interval, by_day, count, until }` |
| `attendees` | Up to 100 of `{ email, name }` |
| `alarm` | Minutes before the start, or `null` |
| `calendar_id` | Which calendar. The default one when left out of a create; on a change, moves the event |
| `notify` | Default true. False saves the change and mails nobody about it |

`recurrence.freq` is `daily`, `weekly`, `monthly` or `yearly`; `by_day` is for
weekly (`"MO"`, `"TU"`, …); `count` and `until` (`YYYY-MM-DD`, inclusive) end it,
and a rule with neither runs on. An event that repeats in a way those fields
cannot say, because another client wrote its rule, reports
`custom_recurrence: true` and `"keep"` in place of the object. Sending `"keep"`,
or leaving `recurrence` out, leaves the rule exactly as it was written.

**A create needs only `start`, `end` and `timezone`.** The mailbox is the
organizer as soon as there is a guest.

**A change leaves alone whatever it does not send.** `{ "summary": "New title" }`
changes the title and nothing else. A field that is sent is the new value:
`attendees` is the whole new list, and `[]` is nobody. When an event *is* comes
as a set: `start` and `end` together, with `timezone` unless it is all-day. Sent
apart they are a 400, because a clock reading means nothing without its zone.

What a client other than this API wrote is kept as written. Times that come
back unchanged are not restated, so renaming a series whose start another
client wrote in UTC does not move it, and properties these fields have no word
for are written back untouched.

**Send the `etag` you read.** With it, a change made on a phone in the meantime
is a 409 instead of a silent overwrite. `PATCH` takes `etag` in the body and
`DELETE` as a query parameter. Without it the check is against the copy the
server read while handling the request, which protects nothing the caller saw.

**Send an `Idempotency-Key` with a create.** A caller that times out does not
know whether the event was made. With the header, repeating the request answers
with the event the first one made; without it a retry is a second event and a
second invitation to every guest. The same key with a different body is a 409
(`invalid_idempotent_request`), and one still in progress is a 409
(`concurrent_idempotent_requests`). Keys belong to the mailbox that used them.

Create, change and delete answers include `invitations: { sent, error }`. The
event is saved even when its guests could not be mailed, and `error` says why:
an unverified domain, or the day's sending limit. Which changes mail whom is
under [Invitations](#invitations).

### Status codes

| Status | `name` | When |
| --- | --- | --- |
| 400 | `invalid_parameter` | A date, zone, colour, feed address or rule that is not one; times sent apart; an edit that would make an event larger than 1 MB; an answer to an invitation that is not addressed to this mailbox |
| 400 | `invalid_idempotency_key` | An `Idempotency-Key` that is empty or over 200 characters |
| 401 | `unauthorized` | No credential, a wrong one, the mailbox password, an app password without the scope, or a banned address |
| 403 | `forbidden` | A write to a subscription; a change to an event somebody else organizes; a mailbox with no calendar |
| 404 | `not_found` | No such calendar, event or occurrence, or not this mailbox's |
| 409 | `conflict` | A stale `etag`; the last calendar; a full calendar or mailbox; the calendar limit |
| 409 | `invalid_idempotent_request`, `concurrent_idempotent_requests` | See above |
| 422 | `validation_error` | A body that is not the shape above, including a field that is not in it |
| 429 | `rate_limit_exceeded` | Too many requests, or a subscription fetched too soon after the last |

### Invitations on a message

The webmail has one more route, and it takes the webmail's session only: an app
password with the calendar scope cannot read mail, so it cannot reach an
invitation that is still in a message.

| Method | Path | Does |
| --- | --- | --- |
| POST | `/api/mail/messages/:message_id/invitation` | Act on the invitation a message carries: `action` is `accept`, `tentative`, `decline`, `add` or `remove` |

`GET /api/mail/messages/:message_id` carries an `invitation` object when the
message has a calendar part, with the event, whether this mailbox is invited,
the copy on its calendar, and the `actions` that apply. Once an invitation is on
the calendar, `respond` above answers it with either credential.

## Authentication for CalDAV

The same as [contacts](contacts.html): HTTP Basic through the code every mail
protocol uses, so failed attempts count towards the same per-IP ban and app
passwords work with the `dav` scope, which opens contacts and calendars both.
The `calendar` scope is for the JSON API above and does not open CalDAV. A
browser session cookie is never accepted on `/dav/`, and a browser on another
site that tries a PUT or DELETE is refused before authentication.

## DNS for discovery from the address alone

Clients that start from `you@example.com` look for the CalDAV server under
`example.com` ([RFC 6764](https://datatracker.ietf.org/doc/html/rfc6764)). If
`example.com` is not served by Corsair, publish an SRV record pointing at it:

```
_caldavs._tcp.example.com.  3600  IN  SRV  0 1 443 mail.example.com.
_caldavs._tcp.example.com.  3600  IN  TXT  "path=/dav/"
```
