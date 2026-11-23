---
title: FAQ
description: Common questions about running Corsair.
---

# Frequently asked questions

## Do I need port 25?

To deliver mail directly to recipients, yes — and most cloud providers block it
outbound by default. DigitalOcean and Hetzner unblock it on request;
AWS requires a form.

If you cannot get it unblocked, set `DELIVERY_TRANSPORT=relay` and point
`SMTP_RELAY_HOST` at a smarthost. Corsair still receives mail on 25 inbound
(which is never blocked) and still signs everything with DKIM; it just hands
outbound delivery to somebody with a clean IP.

## Will my mail land in spam?

That depends almost entirely on things outside the software:

- A **PTR record** on your sending IP that matches `CORSAIR_HOSTNAME`. Without
  it, the large providers reject on connect.
- **SPF, DKIM, and DMARC** published for every sending domain. Corsair generates
  all three and refuses to send from a domain that has not finished DNS setup —
  precisely so this cannot go wrong quietly.
- **A clean IP.** A fresh address from a cheap VPS range may already be listed.
  Check it against the common blocklists before you commit to it.

## Can I read mail in a browser?

Corsair ships its own webmail at `/webmail`. Sign in with the mailbox address
and its password — not your control-panel credentials, which are a separate
identity on purpose.

Message bodies are sanitised on the server before the browser sees them, and
remote images are withheld until you ask for them, because a remote image in an
email reports when you opened it and from where.

If you would rather run something else, the IMAP and JMAP servers are standard.
Roundcube and SnappyMail work against IMAP unchanged; any JMAP client can use
the session resource at `/.well-known/jmap`.

## Does it do calendars and contacts?

Yes. Every mailbox has calendars and an address book, synced over CalDAV and
CardDAV from the same hostname as the mail, so a phone needs one account for all
three. The webmail shows the same calendars, and a meeting request is answered
from the message it arrived in.

A calendar kept with another provider is added by its iCalendar address and
shows up beside yours, read-only. There is no sign-in to the other provider: a
two-way connection would need an OAuth client that whoever runs the server
registers and keeps approved, and a stored credential that can change things.

Nothing that merely arrives is put on your calendar. Mail changes an event only
when the event is already there and the sender is authenticated as its organizer
or one of its guests. See [Calendars](docs/calendar.html).

## Does it support JMAP?

Yes — RFC 8620 and RFC 8621. Session discovery, batched method calls with
back-references, `Mailbox`, `Email`, `Thread`, `Identity`, `EmailSubmission`,
and blob upload and download. Authenticate with Basic credentials using the
mailbox address and password.

Not implemented: `SearchSnippet`, `VacationResponse`, and push channels. They
are absent from the advertised capabilities rather than stubbed, so a client can
discover what is missing rather than failing at the call.

## What happens if the object store goes down?

Message metadata is in Postgres and stays queryable — folder lists, counts,
subjects, and search all keep working. Fetching a body returns nothing until the
bucket is back. Incoming mail still gets a row but its body write fails, so the
delivery is retried by the sender rather than silently lost.

## Does it support catch-all addresses?

One per domain. It receives anything that does not match a real address, after
sub-addressing has been tried. Be aware that a catch-all on a domain that has
ever leaked will collect a great deal of spam.

## What about aliases that forward off-server?

Supported, and SRS-rewritten. Forwarding without SRS is the most common reason
an alias "randomly stops working": the envelope sender still names the original
domain, whose SPF record does not list your server, so the next hop sees a
forgery. Corsair rewrites the sender into the forwarding domain and can still
route bounces home.

## Can two accounts host the same domain?

No. A domain is unique across the instance — two accounts claiming it would make
routing ambiguous.

## How do I back it up?

Two things: the Postgres database and the object bucket. `pg_dump` covers
everything except message bodies; the bucket covers the bodies. Restoring one
without the other leaves you with mailboxes whose messages have no content, or
objects nothing references.

## Is there an API?

The control panel talks to the same JSON API you can. It authenticates with a
session cookie, so anything the panel does is scriptable with `curl` after a
`POST /api/auth/login`.

Applications that only need to send mail use the [sending API](docs/sending.html)
and a key instead, which is a separate credential with a much smaller reach.

A script that only needs a calendar uses the
[calendar API](docs/calendar.html#calendar-api) with an app password scoped to
it. That credential reads no mail, is never the mailbox password, and is revoked
by deleting it.

## Can an application send mail without a mailbox?

Yes. Create a key in the control panel and POST to `/api/emails`. The API uses the
paths, request bodies, and error names that transactional-email SDKs already
expect, so an existing client works against your server with only the base URL
changed.

A key sends as any domain its account owns that has finished DNS setup. It
cannot open the panel, read a mailbox, or create other keys. Sends are signed
with the same DKIM key as mailbox mail and ride the same queue, so a domain that
already receives mail here needs no new DNS records to send through it.

Deliberately absent: templates, audiences, broadcasts, and open or click
tracking. This is transactional sending — bulk mail from the address your
mailboxes use puts their deliverability at risk.
