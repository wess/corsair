---
title: Security model
description: What Corsair defends against, what it deliberately does not store, and where the responsibility is yours.
section: operate
order: 11
short: Security
eyebrow: Install and operate
---

# Security model

What Corsair protects, how, and where the boundary is. Read the last section
too — the parts that are your responsibility are not small.

## Two identities, one password where they are one person

- A **user** is a control-panel login. It owns domains, plans, and billing.
- An **address** is a mailbox. It owns messages.

What they own never merges. The **password** does, in exactly one case: a
mailbox that is its own owner's account. The address stores no hash of its own
and every protocol verifies against the account's, so there is one credential
rather than two for the same person.

**A mailbox is linked to an account only when that account already owns the
domain.** This is the whole security of the arrangement. Without it, anyone
could register a control-panel account as `ceo@some-company.com` before that
company added its domain, and the mailbox would authenticate against the
squatter's password the moment it was created. The condition means the only
account that can ever be linked is one that could read the mail anyway.

A mailbox with no linked account keeps its own password and has **no panel login
at all**. That is most mailboxes on a family or team domain, and merging them
into the owner's account would hand each of them the domains.

A terminated account cannot authenticate anywhere, including to a mailbox linked
to it.

:::warning What a shared password costs you
A mailbox password is transmitted on every IMAP poll and stored in phones,
laptops, and printers. Where it is also the account password, whoever recovers it
from a lost device has the panel too.

**Put two-factor authentication in front of the panel.** Mail protocols cannot
present a second factor, so a stolen mailbox password on its own stops at the
mailbox — which is the outcome you want. This is the mitigation that makes a
shared credential a reasonable trade rather than a bad one.

**Then require app passwords on that mailbox.** Two-factor protects the panel,
but IMAP and SMTP still accept the shared password with no second step. With
[app passwords](#app-passwords) required, devices hold only per-client secrets
and the account password opens nothing but the browser sign-ins.
:::

## App passwords

An app password is a per-client mailbox credential: a 100-bit random value the
server chose, shown once and stored only as a SHA-256 hash.

- **Accepted in exactly one place**, the function every mail protocol funnels
  through, so IMAP, POP3, SMTP submission, JMAP, and anything added later get it
  without each implementing it. The webmail is told to refuse them: a stolen app
  password reads mail through a client and does not also open a browser session.
- **Checked before the password hash.** The compare is SHA-256 in constant time
  against each of the mailbox's own app passwords, with no early exit. A random
  100-bit secret needs no slow hash; offline, 2¹⁰⁰ guesses is out of reach.
- **No new enumeration signal.** When a mailbox requires app passwords, refusing
  its real password still spends a full password verify, so the speed of the
  answer does not reveal that the mailbox exists or has the requirement on.
- **Scoped.** Each names the protocols it opens. A caller that names no protocol
  is only satisfied by an app password that opens all of them, so a protocol
  added later fails closed.
- **One scope is never a default.** `calendar` opens the
  [calendar's HTTP API](calendar.html#calendar-api), which can mail invitations
  as the mailbox. It is included only when asked for by name, so a password
  made for a phone does not carry it, and none that existed before it gained it.
  That API in turn takes nothing but an app password with the scope: the
  mailbox password is refused there on every mailbox, whatever its settings.
- **Revocation is a delete.** It stops on every protocol at once. Changing the
  mailbox or account password deliberately leaves app passwords alone; disabling
  the mailbox or terminating the account stops them.
- **Not for agents, aliases, or groups.** An agent's API key is already a
  revocable token, and forwarding addresses have no mailbox.
- **Minting one from the webmail requires the current password**, because an app
  password outlives a password change; an unattended session must not be able to
  leave one behind.

## Passwords and tokens

- Passwords are hashed, never stored or logged in the clear.
- Reset and recovery tokens are stored **only as SHA-256 hashes**.
- A token is redeemed with `used_at IS NULL` **inside the UPDATE**. Checking it in
  a separate read lets two concurrent requests both redeem the same link.
- Sessions are rows, not just JWTs — the panel's *and* the webmail's. The
  signature alone is not enough: a token must name a live session, so a revoked
  one stops working immediately, logging out really logs out, and a token signed
  with `JWT_SECRET` but naming no session is worthless.

Two-factor is TOTP. Turn it on for the owner account; it controls every domain.

## Never stored

Three credentials pass through this server and are deliberately not persisted.
Do not "fix" any of them by adding a column.

**DNS API tokens.** Used for one publish, then discarded. One can usually rewrite
every record on every domain in the account — holding it to save a paste is a bad
trade.

**Card details.** They never touch the server. The customer enters them on the
provider's hosted page; a brand, four digits, and an opaque reference come back.
There is no code path here that could accept a card number.

**Transfer source passwords.** Encrypted at rest and erased the moment the
transfer reaches a terminal state, success or failure. They are someone else's
credential.

## Transport

Corsair refuses SMTP `AUTH` and IMAP `LOGIN` on an unencrypted connection when a
certificate is configured — it advertises `LOGINDISABLED` so the client fails at
connect rather than after sending the password.

Port 25 is the deliberate exception: STARTTLS is offered but never required,
because a sending server that does not support it still has legitimate mail, and
refusing means losing that mail.

## Enumeration

Several endpoints are deliberately unhelpful:

- `/api/auth/password/forgot` and `/api/recover/request` answer identically
  whether or not the address exists.
- Login gives **one** reply for both an unknown address and a wrong password.

Making any of them more informative turns it into a way to enumerate accounts.
There are smoke tests asserting the replies are byte-identical — they are not
decoration.

## Server-side request forgery

A webhook URL is attacker-supplied and this server fetches it. That is an SSRF
primitive, so endpoints on private, loopback, and link-local addresses are
refused at creation and delivery. Delivery connects to the checked IP address, preserves the original HTTP Host and TLS hostname, and does not follow redirects. A changed DNS answer cannot redirect that connection inside the network.

`WEBHOOK_ALLOW_PRIVATE=true` exists for an operator whose consumers are on the
same private network. It is off by default because the safe case is the rarer
one. Turning it on means a customer can point a webhook at your metadata service.

Mailbox transfer sources use the same address checks, with a separate `TRANSFER_ALLOW_PRIVATE` switch that defaults to `false`. Transfers require verified TLS before credentials are sent. An authenticated SMTP relay also requires verified TLS; unauthenticated delivery to recipient MX servers retains opportunistic TLS for compatibility.

## Calendars

Calendars are reached four ways, and each is closed off separately.

**By mail.** A meeting request is attacker-supplied like any other message.
Nothing that merely arrives is put on a calendar. Mail changes one unattended
in three cases only, each about an event already stored and each requiring the
sender to pass SPF or DKIM aligned with the From address: an attendee's reply
changes that attendee's own line, and a cancellation or an updated request is
taken only from the event's stored organizer. A message in Junk is ignored.
Each case has a forged twin in the test suite that must change nothing.

**By CalDAV.** HTTP Basic through the same function as every mail protocol,
never a cookie, so a DAV write cannot be made by cross-site request forgery.
Another mailbox's path answers exactly as a missing one does. The XML parser
refuses any DOCTYPE, so there are no entities to expand.

**By the HTTP API.** A session cookie from the webmail, or an app password with
the `calendar` scope over Basic, and never the mailbox password. A request that
sends an `Authorization` header is judged on it alone. Every query is scoped to
the mailbox in SQL, a field the API does not know is refused, and a change is
conditional on the `etag` the caller read. See
[Calendar API](calendar.html#calendar-api).

**By a subscription.** The server fetches an address a user supplies, which is
the request-forgery case above again. Each hop of a redirect goes through the
same address checks, never from HTTPS down to HTTP, and
`CALENDAR_FEED_ALLOW_PRIVATE` is off by default. The address is a credential
for somebody else's calendar: it is encrypted at rest under its own key, is in
no API response, and is kept out of error text.

Text bound for an iCalendar property has its control characters stripped where
the property is built, for the same reason header values are: a line break in a
title would otherwise end the property and begin an injected one.

**What it costs to read one is bounded too.** A calendar object is small and
can be written to be expensive: a recurrence rule naming every second of every
day, a time zone whose own rule does, a line with a hundred thousand
parameters. Each was measured in seconds to hours of a single-threaded server
before it was bounded, and the first arrives by mail from anyone. A rule is
held to a budget of work rather than of results, a time zone's rule has to be
the shape time zones have, and a message's calendar part is held to the limits
of a stored object before anything is built from it. The same goes for
storage: a mailbox's calendars have a byte limit, deletion records are not kept
for ever, and one response holds a bounded amount. The limits are listed under
[What is supported](calendar.html#what-is-supported).

## Browser sessions and resource limits

Browser mutations require the page's own origin. Sibling custom webmail domains cannot submit changes using another host's session cookie. API and JMAP responses carry `Cache-Control: no-store`, including message downloads and errors.

Login failures share the IP ban across HTTP and mail protocols. Password hashing and verification share four work slots and a bounded waiting queue. Backup codes are consumed atomically, so concurrent logins cannot redeem one twice. Rotating an agent key revokes its webmail sessions.

MIME parsing stops expanding after 32 nested levels or 1,000 parts, preserving the raw message. HTTP bodies and queued protocol input are bounded. Socket producers stop retaining queued mail when a client disconnects. Session activity timestamps are updated at most once a minute to avoid a database write on every request.

## Content sanitisation

**Rendered mail is sanitised on the server**, never in the client
(`src/sanitize`). Every message a mail server accepts is attacker-supplied by
definition.

The policy is an **allow-list** — unknown tags and attributes are dropped rather
than inspected — because a deny-list has to stay complete as browsers change.
Scripts, event handlers, and `javascript:` URLs are removed before the browser is
handed anything.

Remote images are withheld by default. A remote image in an email is a tracking
pixel; the reader asks for them or does not get them.

## Browser headers

Sanitisation is the first layer. The Content Security Policy is the second, and
it exists because the first one will eventually be wrong about something.

Every response — the JSON API, the panel, and the webmail — carries:

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | `default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'` |
| `X-Frame-Options` | `DENY` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Permissions-Policy` | camera, microphone, geolocation and cohort tracking all denied |
| `Strict-Transport-Security` | one year, including subdomains |
| `X-Content-Type-Options` | `nosniff` |

`script-src 'self'` is an honest claim rather than an aspiration: the panel and
the webmail are bundled with no inline script and no `eval`, and there is a test
asserting it stays that way. A policy with `'unsafe-inline'` in it protects
nothing.

`frame-ancestors 'none'` is what stops the webmail being framed by a page that
overlays its own buttons on yours.

:::note Serving Corsair yourself
These come from the application, not from your reverse proxy, so they survive a
proxy misconfiguration. If you add your own, do not weaken these — a second
`Content-Security-Policy` header does not replace the first, but a proxy that
strips and rewrites one does.
:::

## Header injection

A bare CR or LF in a subject, display name, or custom header injects a header.
`stripControls` runs on every value this codebase emits, and there are regression
tests for it.

If you are extending Corsair, anything you write into a header goes through it.

## Rate limiting and bans

- **10 requests/second** per principal by default (`RATE_LIMIT_PER_SECOND`).
- **5/second per IP** on sign-in and sign-up, where there is no principal yet.
- Authentication failures are recorded, and repeated failures produce a ban.

`TRUSTED_PROXIES` must be set when anything sits in front of the HTTP port.
Without it every request appears to come from the proxy: the limiter sees one
client, and a ban bans your own proxy.

## Outbound abuse

Submission proves the From address belongs to the caller before signing anything.
An authenticated user cannot send as a domain they do not own — which is the
difference between a mail server and an open relay.

Forwarded mail is SRS-rewritten. The HMAC in the rewritten address is not
optional: without it, the rewritten address is an open relay for anyone who can
construct one.

Daily send limits come from the plan and are counted from `mail_log`.

## Multi-tenancy

Every query for a user's resources carries the user id in the `WHERE` clause; a
row that does not belong to the caller is a 404, not a 403 — the distinction
leaks existence.

Plan gating raises a **402** so the panel can render an upgrade prompt. Validation
runs before the quota check: a malformed input is invalid regardless of the plan.

## Instance ownership

The first account created owns the instance. The claim is made inside the INSERT
with `NOT EXISTS (SELECT 1 FROM users)` and guarded by a partial unique index, so
two simultaneous signups cannot both win. Signup catches the duplicate-key error
on *that constraint specifically* and retries as a non-owner.

Set `SIGNUPS=closed` on a personal server so only the first account can ever be
created.

## What is yours

Corsair cannot help with any of this:

**The host.** SSH keys only, a firewall allowing just the mail ports and 443, and
patches applied. A compromised host means compromised mail regardless of anything
in the application.

**`.env`.** It holds `JWT_SECRET`, the database password, and the storage keys.
Mode 600, owned by the service user, never committed.

**Database backups.** They contain DKIM private keys, password hashes, and
encrypted transfer credentials. Encrypt them, and never put one in a bucket whose
default is public.

**The bucket.** Objects are written with no ACL and inherit the bucket default.
Verify that default is private, especially on a bucket you already use.

**`JWT_SECRET`.** It signs sessions, keys the SRS address rewriting that keeps
forwarding from being an open relay, and encrypts stored transfer credentials, so
keep it secret. A session also needs a live server-side row, so the secret alone
cannot mint one. Generate it randomly; changing it invalidates every session,
which is also how you revoke everything at once.

**Physical access to mail at rest.** Message bodies are not encrypted at rest by
Corsair. Use encrypted volumes and an encrypted bucket if your threat model needs
it — and understand that a server which can serve IMAP can necessarily read the
mail.

## What Corsair does not claim

**Not end-to-end encrypted.** The server reads message content — it has to, to
index, filter, and search. Use PGP or S/MIME in the client if you need content
the server cannot read.

**Not a spam-filtering product.** The scorer is heuristic and deliberately
conservative: a false positive on real mail is far worse than a false negative.
For aggressive filtering, put a dedicated filter in front. [Spam
filtering](./spam.html) describes what it does check.

**Not hardened against a hostile operator.** An operator can read every mailbox on
the instance. That is inherent to running a mail server, and it is why you should
run your own rather than trusting someone else's.

## Reporting a vulnerability

Do not open a public issue. Corsair serves a `security.txt` at
`/.well-known/security.txt` with the current contact. Include what you did, what
happened, and what you expected.
