# Corsair — working notes

Self-hostable email hosting. Bun workspace, Atlas, PostgreSQL, S3. Read this
before changing anything.

## Conventions

Inherited from Atlas — see `../atlas/SOUL.md` if it is checked out beside this
repo. The layout matches `../stohr` and `../devpipe`, which is the house
pattern: a flat `src/<feature>/index.ts`, no workspaces, public Atlas library
imports, and `src/server.ts` assembling the router.

- Filenames are lowercase, no dashes or underscores. Hierarchy comes from
  directories: `src/<feature>/<part>/index.ts`.
- Features import each other by relative path (`../auth/index.ts`). There is no
  barrel — a module exports what it owns and callers name it.
- Functional only. No `class`. Transforms return new objects.
- Bun APIs over `node:*` when both exist (`Bun.serve`, `Bun.listen`,
  `Bun.connect`). `node:crypto` and `node:dns/promises` have no Bun equivalent
  and are used directly.
- Imports come from `@wess/atlas/<pkg>` — Atlas libraries use versioned GitHub release assets, not a
  workspace member or source alias.

## Things that will bite you

**Everything on the wire is latin1.** `core/mime`, the SMTP session, the IMAP
session, and the storage layer all handle messages as latin1 strings, so one
character is exactly one byte. IMAP literals and `RFC822.SIZE` are octet counts;
decoding to UTF-8 anywhere in that path silently changes every offset. Decode to
real Unicode only at the point something displays text.

**Bun's Postgres driver does not bind a JS array to a Postgres array.** Pass the
array itself and expand it with `jsonb_array_elements_text`. Do **not**
`JSON.stringify` it first — that produces a jsonb *scalar* and Postgres answers
`cannot extract elements from a scalar`. See `expunge()` in `core/store`.

**`@wess/atlas/db` has no `RETURNING *`.** `returning()` is typed over the schema's
column keys and emits nothing when given none. Use `...allColumns(schema)` from
`src/db`.

**`WhereBuilder` has no `.and()`.** Return an array of predicates from the
callback and they are ANDed. `.or()` and `.raw()` exist. Delete is `.del()`,
not `.delete()`.

**Postgres BIGINT arrives as a JS bigint**, which `JSON.stringify` refuses.
Every byte count, UID, and modseq in this schema is one. `num()` in
`src/db` converts on the way out.

**IMAP UID allocation must stay atomic.** `claimUid` does
`UPDATE folders SET uid_next = uid_next + 1 ... RETURNING`, which takes a row
lock. Two deliveries that both read `uid_next` before either writes would get
the same UID, and a duplicate UID is the one thing an IMAP client never
recovers from. There is a concurrency test for this — keep it.

**EXPUNGE is emitted highest sequence first.** IMAP renumbers after every single
EXPUNGE, so ascending order makes a client delete the wrong messages. A session
that has enabled QRESYNC gets one `VANISHED <uids>` line instead.

**A modseq bump and the write it describes commit together.** `storeFlags`
bumps `folders.highest_modseq` and writes the message's `modseq` in one
transaction, holding the folder row lock until commit, exactly as `claimUid`
does. As two statements, a CONDSTORE client resyncing between them recorded the
new HIGHESTMODSEQ while the message still carried its old one, and never asked
about that change again. Every flag change in every protocol goes through
`storeFlags`/`setFlags`; a path that writes `messages.flags` directly is a change
no IMAP client will ever hear about. Tombstones older than the retention sweep
are gone, so `folders.vanished_floor` records how far it reached and QRESYNC
reports every non-live UID for a client older than that — not a short list.
`tests/condstore.test.ts` pins both.

**Header values must be sanitised.** A bare CR or LF in a subject, display name,
or custom header injects a header. `stripControls` in `core/mime` runs on every
value this codebase emits. There are regression tests — keep them.

**`Bun.serve({ routes })` is matched before `fetch`, so anything registered
there skips every wrapper around `fetch`.** The panel and the webmail used to be
`routes` entries, which meant the two documents that execute JavaScript and
render attacker-supplied mail were the only two responses served without a CSP
or `frame-ancestors`, while the JSON API had both. They are bundled in
`src/bundle` and served through `fetch` now. `dev.ts` passes `hmr: true` to get
the `routes` path back for hot reload — opt *in* from the development
entrypoint, so `bun src/start.ts` with no NODE_ENV set is still hardened.

**STARTTLS capability is probed, never assumed.** `src/starttls` opens a
loopback listener at startup and tries the upgrade, because there is no flag to
test: `socket.upgradeTLS` is a function on every build and throws only at call
time on an accepted socket. A previous version tested for
`Bun.upgradeDuplexToTLS` — a name that appears in Bun's error message but exists
on no build — which would have kept STARTTLS off forever. Autoconfig,
autodiscover, and the MTA-STS mode are all derived from the probe's answer, and
`tests/headers.test.ts` asserts the three agree.

**Do not reuse the listener's handler object for the upgraded socket.** Bun runs
`open` on the TLS socket, and every listener's `open` builds fresh state, starts
a new session, and writes a greeting — so passing `handlers` straight through
silently replaced the connection with an unauthenticated one that still
advertised STARTTLS and no longer advertised AUTH. Pass
`{ ...handlers, open: (s) => (s.data = state) }`.

**Bun cannot change a running listener's certificate.** `listener.reload({ tls })`
and `server.reload({ tls })` are both accepted on 1.4 and both keep serving the
old certificate — checked with a handshake, not the types. So the built-in ACME
client (`src/acme`, opt-in, `ACME=on`) installs a renewal by `replaceTls` in
`src/tls`: STARTTLS reads `currentTls()` at each upgrade, and the implicit-TLS
ports run under `serveImplicitTls`, which stops the old listener with
`stop(false)` (open sessions survive) and binds a new one on the same port. A
listener that captures the material once at startup will silently serve the
expired certificate until a restart. With ACME and no certificate yet, 465/993/995
are not listening at all until the first issue, and the STARTTLS probe is re-run
then — it answered no at startup because there was nothing to upgrade to.

**Bun delivers the post-upgrade stream to BOTH sockets** (oven-sh/bun#26297), so
each listener's `data` drops anything arriving on the cleartext socket once
`state.tlsSocket` is set. Without that gate the session parses a TLS ClientHello
as a command and every subsequent command arrives twice. The same bug bit the
outbound client in `src/smtp/client`.

**A browser bundle needs `process.env.NODE_ENV` defined explicitly.** Nothing
infers it from the server's own environment. Without the `define` in
`src/bundle`, React ships its development build: 488 KB instead of 257 KB, prop
validation on every render, and a double render under StrictMode.

**`MAIL FROM:<>` is legal and mandatory.** RFC 5321 requires the null
reverse-path on every delivery status notification, so the empty string is a
valid sender and cannot double as "no transaction yet". `Envelope.hasSender`
answers that question; `envelope.mailFrom` answers a different one. Conflating
them made the server answer `MAIL FROM:<>` with 250 and then reject the
following RCPT with "503 Send MAIL FROM first", which meant Corsair could not
receive a bounce from anyone — including from its own queue.

**Forwarding without SRS breaks.** An alias that forwards keeps the original
envelope sender, whose SPF does not list us, and the next hop sees a forgery.
`packages/smtp/srs` rewrites it. The HMAC is not optional — without it the
rewritten address is an open relay.

**The DKIM-Signature header is hashed without its trailing CRLF** (RFC 6376
§3.7). `canonSignatureHeader` in `src/dkim` exists only to enforce that. The
signer and the verifier here both included it once, which meant they agreed with
each other and with nobody else: the round-trip test passed while every receiver
recorded `dkim=fail` on our mail and every correctly-signed message arriving
failed here. Nothing logs an error in that state — the signature is well-formed
and the key resolves. `tests/dkimwire.test.ts` rebuilds the signed input by hand
from the spec and verifies with `node:crypto` rather than with this codebase,
because a test that uses our own verifier cannot see this class of bug at all.

**ARC reuses the DKIM canonicalisation, and its bug.** `src/arc` imports
`canonHeader`, `canonSelected`, `canonSignatureHeader` and the body hashes from
`src/dkim` rather than having its own. The ARC-Seal signs every set from i=1 up,
in the order AAR, AMS, AS, and the seal being made is the last thing hashed:
`b=` emptied and no trailing CRLF. `tests/arcwire.test.ts` rebuilds that input by
hand and checks it with `node:crypto`, for the same reason `dkimwire` exists.
Forwarded mail (alias, group, Sieve `redirect`) is sealed with the forwarding
domain's DKIM key in `sealForRelay`. A new relay path that skips it relays mail
that fails DMARC downstream and gives no sign of it. The DMARC override for a
passing chain needs the sealer to be in `ARC_TRUSTED_SEALERS`, because anyone can
seal. It cancels the DMARC score penalty and nothing else. Do not widen it to
any passing chain. That would turn "I sealed it" into a free DMARC pass for
anyone who can run a mail server.

**One DKIM keypair per selector host, shared by every domain.**
`MAIL_DKIM_HOSTS` is installation-wide and each domain publishes
`corsair-N._domainkey` as a CNAME to it, so that one name holds one TXT record.
A keypair minted per domain cannot be expressed in that: the second domain's
public key has nowhere to go and its mail fails while looking correct on the way
out. `createDomain` adopts the pair already in use for the host. The private key
being shared changes no blast radius — one server holds all of them either way.

**DKIM rotation never moves signing to a key it has not seen resolve.**
`src/dkimrotate` alternates between the selector hosts customers already CNAME to,
so no customer edits DNS; the operator publishes the TXT at the host, because
Corsair holds no credentials for that zone. Phase is per *host* (`dkim_hosts`),
while `dkim_keys.active` says which host each domain signs with. Two gates, both
checked against live DNS: the host's TXT must match before it leaves `staged` and
again after the 48 h soak, and each domain flips only when its *own*
`corsair-N._domainkey.<domain>` resolves to the new key through its own CNAME. A
domain that never published the next selector keeps the old key, and the old host
is not revoked while any domain signs with it. The manual `activate` endpoint uses
the same `keyResolves`. New domains take the active host, and the required DKIM
CNAME is the signing selector, not position 0. `DKIM_ROTATE_DAYS` defaults to 0 so
no install starts a cycle by surprise. `tests/dkimrotate.test.ts` uses a stub
resolver; keep the refusal cases.

**Corsair holds ports 25 and 587 itself; `engine/` is a fallback.** Bun 1.3
could not upgrade an accepted socket, so from 0.1.x until 0.4.0 a Rust STARTTLS
terminator held 25 and 587 and relayed to Corsair on 127.0.0.1:2525 and :2587.
Bun 1.4.4 passes the `src/starttls` probe, and production listens directly since
2026-10-28. The engine stays in the tree for a runtime where the probe fails.
Taking the ports back meant taking back what the terminator enforced. Each
session (SMTP, IMAP, POP3, ManageSieve) now refuses bytes pipelined behind
STARTTLS (CVE-2011-0411): the upgrade waits for the end of the chunk, and anything
still buffered closes the connection. `tests/starttlsinjection.test.ts` covers all
three of the original listeners. The SMTP listener also caps itself at 512
connections, as the engine did.

Behind the terminator, the client's address arrives as a *claim* (`XCLIENT`)
rather than as a socket fact, and two rules keep that honest. XCLIENT is refused
unless the peer is in `SMTP_TRUSTED_PROXIES`, decided from the socket and never
from the wire. And the loopback shortcut that skips SPF for "this is us" requires
the listener to confirm the session arrived directly — `spfExempt` needs both
halves, because behind a terminator *every* message arrives from 127.0.0.1 and
the address alone would hand a free SPF pass to the internet.
`tests/proxy.test.ts` pins both; `bun run test:mxfront` drives a real handshake
through the front into a recording backend and checks the body survives it. Keep
both while the engine is a supported deployment.

**A blocklisted sending IP defers; it does not bounce.** RFC 5321 says 5xx is
permanent, and for the recipient it is. A `554 ... blocked using
zen.spamhaus.org` is not about the recipient: it is a permanent-shaped answer
to a condition the operator clears with a form, so bouncing destroys mail that
would deliver an hour later and tells the sender their message failed. The rule
in `src/smtp/client` is narrow in two directions on purpose — it applies only
*before a recipient is named*, so "no such user" can never reach it, and only
when the text names a blocklist. `tests/reputation.test.ts` pins both halves;
dropping either makes two of them fail. `corsair-check` asks zen.spamhaus.org
about this server's own outbound address directly, because the resolver a
droplet is handed is one Spamhaus refuses — it answers `127.255.255.254` rather
than an error, and reading that as a listing raises an alarm that can never
clear. It reads dig's status rather than `+short`, because an empty `+short` is
either "not listed" or "never got an answer" and a monitor that cannot tell
those apart reports health for a server it failed to ask.

**DANE trusts a resolver's AD bit, and nothing else.** `node:dns` cannot report
DNSSEC status, so `src/dnswire` speaks the wire format to `DANE_RESOLVER` and
`src/dane` reads AD from the reply. That is sound only over a path nobody can
tamper with, so a non-loopback resolver is refused unless
`DANE_TRUST_REMOTE_RESOLVER=true`, and `DANE=auto` turns on only after the
startup probe sees AD on the root and *no* answer for `dnssec-failed.org` — a
forwarder that sets AD blindly passes the first check and fails the second. Every
DANE failure (mismatch, STARTTLS missing, SERVFAIL on TLSA) is a 4.7.5 deferral;
falling back to cleartext there is exactly the downgrade DANE prevents. Bun's
native `getPeerCertificate` inverts Node's argument: `(false)` returns the chain
with `issuerCertificate` links, `(true)` the leaf alone. DANE-TA needs the chain,
and the 2 0 1 delivery test in `tests/dane.test.ts` fails if `peerChain` flips it.

**The same refusal bites inbound blocklists.** `src/smtp/dnsbl` reads every
`127.255.255.x` answer (and DBL's `127.0.1.255`, and another list's `127.0.0.1`)
as "no answer", and ignores anything outside the documented `127.0.0.x`/`127.0.1.x`
codes — an NXDOMAIN-rewriting resolver answers with a public address. Treating
"it resolved" as "it is listed" files every message in Junk. Only the connecting
IP is checked, never `Received:` hops, which is what keeps PBL off mail relayed
from a home connection; behind the terminator that IP is the XCLIENT one.

**A sending hold pauses an account's outbound mail and nothing else.**
`src/senders` owns it. Every send path calls `sendRefusal` (submission,
`sendFromMailbox`, JMAP `EmailSubmission`, the sending API). It folds in the
daily cap and the new-account ramp, so a new path that calls
`withinDailyLimit` directly skips both the hold and the ramp. Held rows move to
`deliveries.status = 'held'`, outside the claim's partial index. The claim
also refuses rows from a held account's domains, which covers forwards and
Sieve redirects queued after the hold. `releaseInline` counts `held` as live:
drop that, and purging one recipient deletes the body its held siblings still
need. The automatic check reads only activity after `send_released_at`, or a
release is undone five minutes later. The owner and system admins are exempt
from both auto-holds and the ramp, because nobody else could release them.
Complaints are counted from `complaints`, written both by the sending API's
reports and by feedback-loop reports at `FBL_ADDRESS` (`applyFeedback`). Do not
count `suppressions`: it keeps one row per address forever. A feedback report is
applied only if it is authenticated and names a Message-ID this server queued,
which is why `enqueue` records the Message-ID from the headers when the caller
gives none. Refusals that name the IP (blocklists, Microsoft's IP bans) are
excluded from an account's refusal rate, or the busiest account gets paused
for a listing it did not cause. `OUTBOUND_POOLS` binds the source address per
row, with `sourcesFor` choosing it in the queue. Delivery stays in this process
on purpose: a relay would answer 250 and keep the bounces out of the stats. A
pool address that is not on the host is dropped at startup, not used.
`tests/senders.test.ts` pins each of these.

**A mailbox's account pays for it, not the domain's owner.** `src/mailboxes`
lets anyone claim `name@<domain>` on a domain with `open_signup` (set only by
the instance owner or a system admin), and each claim is its own account
linked through `addresses.user_id`. Everything charged to "the account" uses
`accountOf` in `src/addresses` (`coalesce(a.user_id, d.user_id)` in SQL,
`DELIVERY_ACCOUNT` in `src/senders` for queue rows): storage, daily limits,
`sendRefusal`, sender stats, holds, pools, the mail log and webhooks. Before
this a linked mailbox's account was always the domain owner, so the rule
changes nothing for existing rows, and a new path that reaches for
`ownerOfDomain` instead charges a stranger's mail to the operator, who is
exempt from holds. `mayUseSender` refuses anything but its own address to a
mailbox whose account is not the domain's owner; the "your other addresses"
rule would otherwise hand it every mailbox the owner hosts. A shared account
with no subscription is on the `FREE_PLAN` plan, and sends from
`SENDER_ISOLATE_POOL` for good. `tests/mailboxes.test.ts` pins each of these.

**A trusted correspondent needs authentication, not just an address.**
`authenticatedFrom` in `src/smtp/inbound` returns the From address only when SPF
or DKIM passes aligned with its domain, and the −5 and the greylist skip key on
that. Keying on the bare header hands a forged From of a known contact a free
pass. `tests/spam.test.ts` has the forged case. Every path a person sends through
calls `recordCorrespondents` (submission, `sendFromMailbox`, JMAP
`EmailSubmission`); agents deliberately do not record.

## One store, four protocols

SMTP, IMAP, JMAP, POP3, and the webmail all read and write the same `messages`
and `folders` rows. There is no per-protocol copy and no synchronisation step,
which is why a message delivered over SMTP is instantly visible over all of
them — and why a change to `core/store` affects every one at once.

**A move must preserve the row id.** `moveTo` in `core/store` updates
`folder_id` and allocates a fresh UID in the target while writing a tombstone in
the source. Do not implement a move as `copyTo` + `expunge`: that mints a new
id, and JMAP requires an Email's id to survive a change of mailbox. IMAP is
satisfied either way, so the bug is invisible until a JMAP client fetches the id
it just moved.

**Rendered mail is sanitised server-side** (`core/sanitize`), never in the
client. The policy is an allow-list — unknown tags and attributes are dropped
rather than inspected — because a deny-list has to stay complete as browsers
change. Remote images are withheld by default; they are tracking pixels.

## ManageSieve

`src/managesieve` (port 4190, STARTTLS only — the protocol defines no implicit-TLS
port) edits the `filters` table that the panel and `/api/filters` already own.
There is no second copy, and a mailbox's *active* script is its `addresses.filter_id`.

**Only a mailbox that is its owner's own account may use it** (`addresses.user_id`
set). Filters belong to the account, so letting a family member's or an agent's
mailbox in would hand it the owner's scripts. Authentication still goes through
`authenticateAddress`, so the ban and argon2 gating apply; the refusal comes
*after* a correct password and is not recorded as a failure.

**Limits match the API on purpose**: 64,000 bytes a script (`POST /api/filters`
caps the same), 8 KB for anything before login, enforced from the literal header
so an oversized one is never buffered. A larger cap here would store scripts the
panel then refuses to save again. `PUTSCRIPT` and `RENAMESCRIPT` call
`requireFeature("custom_filters")` like the routes do; `CHECKSCRIPT` stays open on
every plan like `/api/filters/validate`. Bytes pipelined behind `STARTTLS` close
the connection rather than upgrade.

## Contacts (CardDAV)

`src/carddav` serves the address-book half of `/dav/`; `src/contacts` is the
store the webmail's autocomplete reads too. The tree itself, the sign-in, and
`/.well-known/carddav` are `src/dav`'s, shared with CalDAV (next section).

**DAV is dispatched in `buildFetch` ahead of the Atlas router**, which knows
no PROPFIND or REPORT and would hand an XML body to a JSON parser. It stays
inside `fetch`, so `checkOrigin` still refuses a cross-site browser PUT (DAV
clients send no Origin). **Basic auth only, never a cookie** — a cookie would
make every DAV write a CSRF away.

**The XML parser refuses any DOCTYPE.** No internal subset means no entity
expansion; only the five predefined entities and numeric references decode.
Match elements on `{ ns, name }`, never on the prefix.

**The book's `sync_token` is its modseq**, advanced by the UPDATE that also takes
the row lock serialising writes in that book; If-Match is checked *after* taking
it, inside the same transaction. sync-collection reads the token *before* the
changes, so a racing write is reported twice rather than never. Deletes leave a
tombstone row; do not hard-delete a contact or sync clients never learn it went.

**Cards are stored verbatim.** Clients compare what they read back to what they
wrote; normalising a card makes every client see a conflict on its next sync.

## Calendars (CalDAV, invitations, subscriptions)

`src/dav` owns the `/dav/` tree: the well-known redirects, the Basic sign-in, the
root and the principal. `src/carddav` and `src/caldav` are the two halves under
it and share `src/dav/webdav`. `src/calendars` is the store, `src/ical` the
iCalendar core, `src/invites` mail invitations, `src/calendars/feed`
subscriptions. Everything in the contacts section about dispatch, cookies, the
XML parser, sync tokens and verbatim storage holds here unchanged.

**Recurrence is arithmetic on the wall clock, never on instants.** `src/ical/recur`
walks a rule in "what the clock says, as if UTC" and the caller converts each
result with the event's zone. Converting first makes a weekly nine o'clock drift
an hour twice a year. `tests/icalrecur.test.ts` is the worked examples of
RFC 5545 3.8.5.3 with the expected dates copied from the RFC, not produced by
this code; keep it that way.

**A time range is answered by expanding the rule.** `first_start` and `last_end`
on `calendar_objects` only narrow the candidates; `last_end` is NULL for a series
with no end. A query that trusts the columns alone loses every recurring event
that started before the window.

**This is not a scheduling server, and must not claim to be.** `calendar-auto-schedule`
is not in the `DAV` header and there is no schedule inbox. A client that sees it
stops mailing its own invitations and expects the server to; advertising it
without implementing RFC 6638 means invitations silently never go.

**Nothing that merely arrives is put on a calendar.** That is calendar spam.
`receiveScheduling` in `src/invites` is the only thing mail does unattended, and
it has three cases, each about an event already stored and each needing
`authenticatedFrom` to be non-null: a REPLY from an attendee changes that
attendee's own line; a CANCEL or an updated REQUEST must come from the stored
organizer. `tests/invites.test.ts` has a forged twin for each. Do not add a
fourth case that creates an event.

**Authentic is not entitled.** A DKIM signature survives being sent on by
somebody else, so "from the organizer" is not enough by itself. A CANCEL that
lists attendees must list this mailbox (a removed guest forwarding their own
removal cancelled it for everyone still invited). A REQUEST must still name
the stored organizer on every component and still invite this mailbox (an
update naming the *recipient* as organizer made the copy theirs to mail
strangers about). Neither may be older than the copy held, a CANCEL's
SEQUENCE is written onto the copy, and a cancelled event comes back only by a
strictly newer REQUEST. The buttons on a message go through `speaksFor`, which
is the same rule: a UID is known to everyone an event was ever sent to, and a
message that only knows the UID must not replace or remove what is stored
under it.

**What a calendar object costs to read is bounded by work, not by output.**
These were all measured, in seconds to hours of a single-threaded server, and
the first arrives by mail from anyone: a VTIMEZONE whose own RRULE names every
second (`isZoneRule` in `src/ical/zone` only walks the shape zones have, and
the zone is built once per definition); a rule that tests 365 days to yield one
date (`MAX_WORK` in `src/ical/recur` counts days tested and candidates built,
where the older limits counted results); a content line of a hundred thousand
parameters (`MAX_PARAMS`, and the list is appended in place); an XML tag that
is a megabyte of spaces (the attribute pattern in `src/dav/xml` is sticky).
`read()` in `src/invites` uses `parseIcal`, so a message is held to a stored
object's limits *before* anything is built from it. The tests assert a time
bound on each; a limit that counts output will pass every functional test and
still be one of these.

**A stored object must never be able to fail a listing.** `eventOf` ignores a
DURATION that puts the end past year 9999, and the listing in
`src/api/routes/calendar` builds each entry inside the try. One accepted update
with `DURATION:P99999999999W` made every listing of that mailbox a 500 until
the row was deleted by id.

**A scheduling message may omit DTSTART.** RFC 5546 allows it on REPLY and
CANCEL. `objectOf(calendar, true)` is the lenient read for messages; the strict
one is for anything stored. Insisting on a start in both dropped every answer
from clients that take the RFC at its word, with no error anywhere.

**An answer is mailed before it is filed, and checked before it is mailed.**
`answerInvite` sends the REPLY and only then writes the event, so the calendar
never says "accepted" about an answer that could not be sent (unverified
domain, spent daily limit). `planFiling` runs first and settles everything
that could refuse the write: a message is read leniently and the store is
strict, and finding that out after the REPLY had gone told the organizer
"accepted" again on every retry while the calendar never showed it.

**`prop()` in `src/ical` strips control characters from every value it builds.**
A CR or LF in a title would otherwise end the property and start an injected
one: the header-injection bug in calendar form. There is a test; keep it.

**A subscription's address is a stored credential.** It is the one exception to
the list below, because a recurring fetch cannot work without it. It is
encrypted under its own key (`keyFor("feed")`), decrypted only in
`src/calendars/feed`, absent from `calendarObject`, and kept out of error text.
Each hop of a redirect goes through `safeFetch`, and never from HTTPS to HTTP.

**`steady()` pins DTSTAMP before a feed is compared.** Some publishers stamp
every export with the time it was made. Without the pin every refresh rewrites
every object, the sync token moves, and every phone re-downloads the whole
calendar hourly. `tests/calendarfeed.test.ts` asserts the token does not move.

**A feed is split with a budget.** Each object carries the VTIMEZONEs it uses,
so one large definition and many small events multiply: a quarter megabyte
came to a hundred and seventy once split. `splitFeed` stops at one group past
`MAX_OBJECTS` and at `MAX_SPLIT_BYTES` of output. `hrefFor` never gives two
UIDs one name, or two events of a feed overwrite each other on every refresh.
`refreshFeed` really does not throw now, and the batch runs four at a time
under one deadline per feed.

**`objectsByUid` leaves subscribed calendars out.** They are somebody else's
record, and a message naming a UID from one must not be able to rewrite it.

**The webmail edits what it knows and keeps the rest.** `reviseEvent` replaces
the properties the editor has fields for and writes every other line back as it
came. A rule the editor's menu cannot express arrives as `"keep"` and is sent
back as `"keep"`; flattening it into a menu choice rewrites another client's
recurrence.

**Times and rules that come back as they were shown were not changed.**
`draftOf` is given the form the event was read as, and sets `keepTimes` when
the times match it and reuses the stored RRULE when the menu's choice does. The
form cannot say everything a start can be: one written in UTC, or in a zone
only its VTIMEZONE defines, is shown in another zone, and writing that back is
a different DTSTART for the same moment. Read as a move, *renaming* such a
series reset every answer and dropped its exceptions. The same went for a rule
with a `WKST` the menu has no word for.

**`PATCH` changes what it was sent.** Left out, a field keeps its value; the
body is laid over the form the event reads as. The first version filled
omitted fields with defaults, so a new title also emptied the guest list and
mailed everyone a cancellation. `start`, `end` and `timezone` come together or
are refused, because the zone a caller has in mind need not be the event's.
Bodies are strict objects for the same reason: `attendee` for `attendees` is a
422, not an event with no guests.

**The calendar API has two callers, and the program one never holds a
password.** `calendared` in `src/api/pipes` takes the webmail's session, or
Basic with an app password carrying the `calendar` scope. `appPasswordOnly` in
`src/apppasswords` makes `authenticateResolved` refuse the mailbox's own
password for that protocol on every mailbox: for a linked mailbox it is the
panel's. The scope is opt-in (`DEFAULT_APP_PASSWORD_SCOPES` leaves it out,
and so does the panel's checkbox), because it is the one that can mail
invitations over HTTP. An `Authorization` header never falls through to the
cookie, and the `WWW-Authenticate` challenge is sent only in answer to
credentials: the webmail calls these routes, and a challenge on its expired
session would raise the browser's own password box.

**Calendar storage is counted, and deletions are not kept for ever.**
`calendars.bytes` moves in the same transaction as every write, so the
mailbox's total (`MAX_MAILBOX_BYTES`) is fifty rows to add up. Tombstones go
after ninety days or past five thousand a calendar, and `sync_floor` rises
with them; sync-collection reads the floor *after* the changes it guards and
answers an older token with `valid-sync-token`. Everything writes through
`putObject` and `deleteObject`. A path that does not will drift the count.

**One response holds a bounded amount.** A multistatus is built whole, so a
REPORT that names `calendar-data` for a full calendar is the full calendar in
memory. `DATA_BUDGET` in `src/dav/webdav` is decided from the `size` column
before any text is read, a multiget answers each name once, and `heavy` lets
four such responses be built at a time across the process. Listings by etag
do not go through it.

**The calendar has real paths** (`/webmail/calendar/week/2026-11-23`, plus
`/event/<id>` for an open one), through `usePath` in `src/mail/app.tsx`. The mail
view stays mounted and `hidden` behind it so returning keeps its state.

**`autoFocus` inside `Dialog` is lost.** The dialog calls `showModal()` in an
effect, after the child has mounted and tried to focus while still closed. Focus
from a ref in an effect of the component that renders the `Dialog`; a parent's
effect runs after its child's.

## Route ordering

`@wess/atlas/server`'s router matches in registration order and does not rank
static segments above dynamic ones. `/api/filters/validate` must be registered
before `/api/filters/:filter_id`, and `addressRoutes` is registered before
`domainRoutes` so `/api/domains/:domain_id/addresses` is not swallowed.
`packages/api/index.ts` documents the intended order.

## Error handling

Route handlers are wrapped by `wrap()` in `packages/api/pipes`, which renders
thrown `HttpError`s into the `{ statusCode, name, message }` envelope. Postgres
constraint violations are translated there too — a unique violation is a 409,
not a 500.

## Auth

Two identities. They stay distinct — what is shared is at most the credential.

- A **user** is a control-panel login (session cookie). It owns domains.
- An **address** is a mailbox credential (SMTP/IMAP/POP3). It owns messages.

**A mailbox that *is* its owner's own account shares one password.**
`addresses.user_id` links them; the address stores no `password_hash` and every
protocol verifies against the account's via `mailboxHash` in `src/auth`. One
person held two credentials for the same address and that was the most common
way a first client setup went wrong.

**The link is only made when the account already owns the domain.** This is
load-bearing, not a formality: without it anyone could register a panel account
as `ceo@some-company.com` before that company added its domain, and the mailbox
would silently authenticate against the squatter's password the moment it was
created. `tests/credentials.test.ts` asserts exactly that, and three of its
tests fail if the condition is relaxed. Do not relax it.

An unlinked mailbox keeps its own hash and has **no panel login at all** — the
other people on a family or team domain. Merging those into the owner's account
would hand them the panel. `setPassword` refuses on a linked mailbox rather than
writing a second hash, which would silently re-split the credential.

Alias and group addresses have no password at all — they are routing entries.

**App passwords are accepted in `authenticateResolved` and nowhere else**
(`src/apppasswords`). Every caller of `authenticateAddress` passes `via`, its
protocol name: it decides the scope check and whether `require_app_passwords`
applies. `webmail` refuses app passwords and ignores the requirement; a caller
that passes *nothing* gets the requirement and only an all-scope app password,
so a new listener that forgets fails closed. A new protocol needs a scope in
`APP_PASSWORD_SCOPES` (and the column default) or its clients can only use
unrestricted ones. `calendar` is the exception to "and the column default":
it is asked for by name and never included otherwise, and the HTTP API it opens
takes nothing else. See the calendars section. Refusing the real password under the requirement still calls
`spendVerifyTime` — `tests/apppasswords.test.ts` fails if it does not. Changing
a password does not revoke them; disabling the mailbox does.

## Instance ownership

The first account created owns the instance (`users.is_owner`). The claim is
made inside the INSERT with `NOT EXISTS (SELECT 1 FROM users)` and guarded by the
partial unique index `users_single_owner_idx`. Signup catches a `23505` on *that
constraint specifically* and retries as a non-owner. Do not widen that catch — it
would swallow the duplicate-email violation.

## Secrets that are deliberately not stored

Three credentials pass through this server and are never persisted, each for a
stated reason. Do not "fix" any of them by adding a column:

- **DNS API tokens** (`core/dnsprovider`) — used for one publish and discarded.
  One can usually rewrite every record on every domain in the account.
- **Card details** — never touch the server at all. The customer enters them on
  the provider's hosted page; only a brand, four digits, and an opaque
  reference come back.
- **Transfer source passwords** — encrypted at rest and erased the moment the
  transfer reaches a terminal state. They are someone else's credential.

One credential of this kind *is* kept, because the feature is a fetch that
repeats: a subscribed calendar's address. See the calendars section for how it
is held. It is not a precedent for the three above.

Reset and recovery tokens are stored only as SHA-256 hashes, and redeemed with
the `used_at IS NULL` predicate *inside* the UPDATE — checking it in a separate
read lets two concurrent requests both redeem the same link.

## Enumeration

`/api/auth/password/forgot` and `/api/recover/request` always answer the same
way, whatever the truth is, and the login endpoint gives one reply for both an
unknown address and a wrong password. Making any of them more helpful turns it
into a way to enumerate accounts. There are smoke-test cases asserting the
replies are identical — keep them.

## Event hooks

Outbound webhooks are signed with the **Standard Webhooks** scheme (`whsec_`
secret, `webhook-id` / `webhook-timestamp` / `webhook-signature`, HMAC-SHA256
over `id.timestamp.body`), the same as outbox. The `svix-*` aliases go out
alongside so an off-the-shelf verifier works unchanged. Do not invent a
different scheme here.

`emit()` in `src/events` **never throws** and never blocks. It is called from
the SMTP path, where a failure to record a notification must not fail the
delivery that triggered it — the mail is the product, the hook is a courtesy.
Delivery is the worker's job.

**A webhook URL is attacker-supplied and this server fetches it.** That is a
server-side request forgery primitive, so `assertDeliverable` refuses private,
loopback, and link-local addresses. `WEBHOOK_ALLOW_PRIVATE` exists for an
operator whose consumers are on the same private network; it is off by default
because the safe case is the rarer one.

## Plan gating

A feature the plan does not include raises a **402**, not a 403, so the panel can
render an upgrade prompt rather than an error. `requireFeature()` in
`core/plans`. Validation runs before the quota check: a malformed input is
invalid regardless of the plan.

## Sending API

`/api/emails` is the transactional-email API shape (the one SDKs already speak)
over the submission path, without a mailbox. Do not name a vendor in docs, UI,
or comments — the shape is the contract.
`src/sending` owns it. The queue and the MX path each call into it, and those
seams are where it bites.

**An API send is a delivery row with an `email_id`.** Everything that treats it
differently branches on that column: `beforeAttempt` settles canceled and
suppressed rows without an attempt, a permanent failure records an event instead
of generating a DSN, and every outcome emits `email.*` rather than `message.*`.
A DSN would be addressed to our own VERP return path and come straight back in
on port 25.

**The bounce address is checked before routing, at RCPT and at DATA.**
`bounces+<uuid>@<domain>` matches only when the uuid is an email sent from that
domain; `bounces+newsletter@` and a customer's real `bounces@` route normally.
Moving the check after `resolveRecipient` hands reports to a catch-all, which
files them as mail and suppresses nothing.

**A report may only speak about the email's own recipients.** The return path
is in the headers every recipient receives, so `applyReport` drops any verdict
naming someone else. Without that, one recipient can forge a DSN and suppress
arbitrary addresses on the sending account. `tests/sending.test.ts` has the case.

**Only a gone address is suppressed.** `isRecipientGone` in `src/reports` takes
`5.1.x`, `5.2.1`, and a status-less 550/551/553 that says the user does not
exist. Widening it to "any 5xx" suppresses people over a content-policy refusal
or a full mailbox, and they silently stop getting their password resets.
`tests/reports.test.ts` pins both directions.

**No attachments by `path`.** Fetching a caller's URL and mailing the response
back out is a full-read request forgery, and the hostname check the webhooks use
does not stop a public name that resolves to a private address. Refused, not
guarded.

**Keys are hashes, cannot mint keys, and belong to the domain's owner.** A
domain administrator manages mailboxes; sending as the domain is not delegated.
`api_keys_scope_chk` keeps a domain-scoped key sending-, forwarding- or
mailbox-only.

**`mailbox_access` is the one key the panel's own routes take**, and only the
mailbox ones in `src/api/routes/addresses` (`managing` in `src/api/pipes`). It
becomes a `Principal` carrying `mailboxKey`, so every check those routes already
make still runs, as the account. `withinKey` then holds it to its one domain, or
with no domain to the domains the account *owns*, through `domainFor` and
`addressFor`. Owns, not administers: the instance owner administers every domain
on the server, and `administeredDomain` alone would make an account-wide key a
key to strangers' mail. A route that goes back to `administeredDomain` or
`ownedAddress` directly loses that limit. It never reaches an
agent mailbox and never shares the owner's password (`use_account_password`,
`link`), because the holder is a tool, not the owner. Any other key on those
routes is refused, and this key is refused everywhere else.
`tests/mailboxkeys.test.ts` pins each of those.

**`forwarding_access` is a separate key, and the pipes allow-list both ways.**
`sending` admits only `full_access`/`sending_access`; `forwarding` admits only
`forwarding_access` — not full access, because copying a domain's incoming mail
outward is reading every mailbox by another route. `src/forwarding` stores the
targets nowhere but the generated Sieve script (`forward-<address id>`, owned by
the domain owner), refuses any target on a hosted domain, never redirects mail
whose `X-Spam-Status` is `Yes`, and answers 409 rather than replace a filter the
owner chose. `tests/forwarding.test.ts` pins each of those.

**JMAP `Email/set` create takes one plain-text body and checks the From.**
`EmailSubmission` only sends a message already in the mailbox, so this is how an
app password composes. The From is checked at creation as well as the envelope at
submission, because the DKIM signature covers the header.
`tests/jmapcompose.test.ts` pins both.

## DMARC and TLS reports

`src/authreports` owns both directions. Received reports land at the
well-known `dmarc-reports@` / `tlsrpt@` on a hosted domain, checked per
recipient ahead of `resolveRecipient` like the bounce address, and are parsed
*in addition to* normal routing — a real mailbox by that name still gets the
message. `src/archive` unpacks them and `src/xml` reads the XML.

**A report may only describe the domain it was mailed to** (or a subdomain).
`coversDomain` is what stops one customer filling another's tables, and a TLS
report's entries about other domains are dropped one by one.
`tests/authreports.test.ts` has the case.

**Every inflate is capped while it runs.** `maxOutputLength` on node:zlib,
because `Bun.gunzipSync` has no bound; a zip's declared size is checked *and*
the inflate is capped again, since the declared size is the attacker's.

**The XML parser refuses a DOCTYPE outright.** It is the only way to declare an
entity, and declared entities are XXE and billion-laughs. Do not "support" it.

**An external `rua` needs its TXT authorisation** (RFC 7489 §7.1,
`destinationAllowed`). "Same domain" means the policy domain or under it — not
a guessed organisational domain, which would call `a.co.uk` and `b.co.uk` one
organisation. Without the check, anyone can have this server mail a stranger
daily.

Outcomes are counted into day-bucketed rows (`dmarc_evaluations`,
`tls_outcomes`) and the `reports.send` job turns finished days into reports. The
`report_sends` row is the claim, taken before anything is built, so a report is
never sent twice.

## Agent email

An agent mailbox is an `addresses` row of type `agent` plus a row in `agents`
holding the token hash (`ca_` prefix). `src/agents` owns it.

**The token is not an `api_keys` row, deliberately.** A `cs_` key sends as a
domain and a `ca_` token reads one inbox; keeping them in separate tables with
separate prefixes and separate pipes (`agentOnly` vs `sending`) means neither can
be accepted where the other belongs. `tests/agents.test.ts` checks both
directions.

**The API key is the mailbox password, on every protocol.** An agent address has
no `password_hash`; `authenticateResolved` sends `agent` addresses to
`authenticateAgent`, which compares the SHA-256 of the presented `ca_…` secret to
`agents.token_hash` in constant time. IMAP, POP3, SMTP submission, the webmail,
JMAP Basic and the HTTP API's Basic auth all reach it through that one funnel, so
a rotated or deleted key stops working everywhere at once. `createAddress` skips
account-linking for it, so an owner who happens to
share an agent's local part cannot end up with the mailbox bound to their
password. The ordinary address route's `type` enum excludes `agent` so every one
is made through `POST /api/agents`, which does the plan-limit check and mints the
token.

**Reads are scoped by `address_id` in the query, not checked after.** A message id
belonging to another agent is a 404, the same as one that does not exist.

**Sending is opt-in and capped on the mailbox.** `agents.can_send` defaults to
false so a prompt injection in mail the agent reads cannot make it a spam
source. The 50-recipients-a-UTC-day cap is `agents.sent_count`, advanced by the one
atomic UPDATE in `reserveSends` — not a count of `mail_log` read before sending,
which two concurrent requests both pass. It is deliberately not
`daily_out_limit`: `withinDailyLimit` counts the whole account's usage against
whatever override it is given, which would let one agent's override throttle
every other mailbox. **Every send path must call `reserveSends`** (the agent API
and webmail via `sendFromMailbox`, SMTP at RCPT, JMAP `EmailSubmission`); a new
path that skips it is a path around the only defence against a prompt-injected
agent mailing strangers. An agent may also only use its *own* address as sender —
`mayUseSender` and JMAP both enforce it, where a person may send as the owner's
other addresses. Webmail and agents both
send through `sendFromMailbox` in `src/mailsend`, so signing and the Bcc rule
live in one place.

**Attachments are always downloads.** `partResponse` in `src/parts` serves
anything but an inline image as `application/octet-stream` with a sandbox CSP;
the agent route passes `inlineImages: false`. The declared type is the sender's.

**`wait` only counts mail that arrives after the call** unless given `since`.
Dropping that default hands an agent last week's verification code.

## Hardening from the 2026-10 audit

A security and stability audit found these; each has a test, and each is the
kind of thing that regresses quietly.

- **A handler must return a `Conn`, never a `Response`.** The router reads only
  `status`, `respHeaders` and `body` off the result, so a `Response` is served
  with every header dropped. Attachment downloads went out with no
  `Content-Disposition`, no `nosniff` and no sandbox CSP that way. `responseConn`
  in `src/parts` adapts one; a body has to be a stream or a string, because the
  router `JSON.stringify`s any other object.
- **Any URL a user supplies goes through `safeFetch`** (`src/safefetch`). It
  resolves the host, judges every address (IPv4-mapped IPv6, NAT64, CGNAT and the
  cloud metadata address included), and does not follow redirects. Webhook
  response bodies are not stored or returned: they were a way to read internal
  services. It does not pin the connection to the checked address, so DNS
  rebinding is a residual risk. The suite runs with `WEBHOOK_ALLOW_PRIVATE=true`
  so webhook tests can use a local server; tests of the check pass `false`.
- **`enqueue` rejects any address with a control character, space, `<`, `>` or
  quote.** The SMTP client writes them into `MAIL FROM:<…>` verbatim, so one with a
  CRLF is a command injected into a remote server's session. This covers every
  caller — JMAP, Sieve `redirect`, forwarding, the sending API.
- **JMAP `EmailSubmission` applies the same sender, daily-limit and agent rules as
  SMTP submission**, using the same `mayUseSender`. It was the one way in that
  checked nothing. Submission also requires the *From header* to pass
  `mayUseSender`, not only the envelope.
- **Every login path is behind the same gate**: failures are recorded and banned
  by IP (JMAP Basic included), argon2 verifies queue behind a limit of four in
  flight (`gated` in `src/auth`), and an unknown address spends the same time as a
  wrong password (`spendVerifyTime`).
- **The server will not start with a default or short `JWT_SECRET`** (`src/secrets`),
  because it signs sessions, keys SRS, and encrypts transfer credentials.
- **Mail loops are cut at 30 `Received:` headers** (554 5.4.6), and an alias cannot
  forward to itself. Both caps exist because each hop costs a queue row and a body.
- **Listeners have idle timeouts and the IMAP buffer is bounded.** Unauthenticated
  IMAP may buffer 8 KB per command (line plus literals); chained LITERAL+ once held
  550 MB on one socket. IMAP `data` chunks are chained per socket, because Bun
  runs an async handler for the next chunk while the last is still awaiting, and
  pipelined commands were being concatenated. The Rust front checks that the
  backend answered XCLIENT with 220, refuses bytes pipelined after STARTTLS, and
  caps idle time, handshake time and connections.
- **`MAX_MESSAGE_BYTES` defaults to 25 MB**: the pipeline holds several copies of a
  message and one 50 MB message peaked near 900 MB on a 1 GB box.
- **Never call `socket.write(string)` directly.** Bun encodes a string as UTF-8, so
  the pipeline's latin1 strings went out double-encoded (`c3 a9` became
  `c3 83 c2 a9`) and every IMAP literal was longer than its `{n}`; and it writes only
  what the kernel will take *now*, returning the count and **dropping the rest** (a
  60 MB write to a slow reader delivered 327 KB). Large FETCH, POP3 RETR and
  outbound DATA bodies were all affected. Every listener and the outbound client
  write through `createWriter` (`src/socketio`): latin1, queued, written on `drain`,
  `settled()` for backpressure, `afterFlush()` before `end()`. Session-level tests
  cannot see any of this — `tests/wire.test.ts` and `tests/wireimap.test.ts` use
  real sockets with a slow reader, and that is the only kind of test that will.
- **IMAP FETCH streams, SEARCH works in slices.** FETCH renders one message at a
  time through the `stream` hook and waits for the client to keep up (without the
  hook — tests — it still returns one string). SEARCH tests 200 messages at a time,
  fetching `search_text` and headers only for those, with at most 4 bodies loading at
  once. `messagesIn` no longer returns `search_text` (up to 100 KB a row); use
  `searchTextFor`.
- **The message path avoids copies.** `normalizeEol` returns the same string when
  there is nothing to fix (it used to copy 25 MB three times); the snippet and
  search extract decode only the head of a body; the DKIM body hash streams a line
  at a time (`bodyHash`, checked against `canonBody` on random input); the outbound
  client dot-stuffs only when it must and the queue loads a stored body once per
  batch for all its rows. A 25 MB message now peaks about +57 MB (attachment) to
  +113 MB (text) through `handleMessage`, down from +113 and +362.
- **Webmail sessions are rows** (`mail_sessions`), like the panel's. The token names
  the row; logout revokes it; changing a mailbox's password, its account link, its
  `disabled` flag, or its owner's account password ends sessions
  (`revokeMailSessions`, and inside `revokeAllSessions` for linked mailboxes).
  Tokens with no session id are refused, so every webmail user signed in again once
  when this shipped.
- **Billing trusts the provider, not the browser.** With `STRIPE_SECRET_KEY` set,
  `POST /api/subscription` for a paid plan and `POST /api/billing/payment-methods`
  are refused: a paid plan starts at hosted checkout and only the signed webhook
  activates it. They used to accept a client-posted "payment method" — a fabricated
  row bought every plan and recorded a `paid` transaction nobody paid. The panel
  sends users to checkout when a provider is configured. Provider config is
  process-wide, so `tests/billingstripe.test.ts` runs twice (`bun run test` does
  both).
- **A bounce is only sent where the evidence supports it** (`mayBounceTo`): the
  sender's SPF passed or a DKIM signature verified. A post-DATA failure for one of
  several recipients cannot go in the reply to DATA, and bouncing it to a forged
  `MAIL FROM` is backscatter that costs this IP its reputation.
- **A bounce for forwarded mail is routed home.** `resolveRecipient` reverses
  `SRS0=` addresses (signature and age checked) into a forward to the original
  sender; a bad or expired one is an unknown address, which is what keeps the
  rewritten form from being an open relay. No mailbox can shadow it: `=` is not
  allowed in a local part.
- **`JWT_SECRET` is a root, not a key.** `keyFor(purpose)` in `src/secrets` derives
  an independent key per purpose with HKDF — panel sessions, webmail sessions, SRS,
  stored transfer credentials — so a token cannot be replayed across purposes and
  none of them is the raw secret. Transfer credentials still accept the
  pre-derivation scheme so nothing in flight breaks (they erase themselves when a
  transfer finishes). SRS addresses did too until 2026-11-03, when the last one
  could have expired; that path is gone. Tokens are not carried over: everyone signs in again once.
- **Known and not yet done:** SRS1 (an address already rewritten by another
  forwarder) is rewritten under our domain but cannot be reversed here, since it was
  signed with their key; mail between two mailboxes on this box arrives from
  `127.0.0.1` and softfails SPF (DMARC still passes on DKIM) because the loopback
  exemption deliberately requires a *direct* connection.

## Metrics

`GET /metrics` (`src/metrics`) is answered inside `buildFetch`, ahead of the router,
and only when `METRICS_TOKEN` is set: unset is a 404, a wrong token a 401. Do not
add a loopback exemption. Behind a proxy every request is loopback, and the SMTP
front's `spfExempt` lesson applies here too.

**Label values must come from a closed set.** Never an address, domain, IP or
free-form command name: `commandName` folds anything unknown into `other`, and the
reason classes (`smtpReason`, `deferralReason`) are the only way text from a
remote server becomes a label. The registry caps a metric at 500 series as a
backstop, not as permission. Queue depth and bans are read at scrape time (cached
5 s, 2 s deadline), not sampled, so a stopped worker still reports its backlog.

## Adding an endpoint

1. Schema in `src/schema/index.ts`, plus SQL in a new migration
   under `migrations/`. Hand-write the SQL — `migrate.diff` emits no indexes,
   foreign keys, or unique constraints.
2. Add it to `allSchemas` at the bottom of `src/schema/index.ts`. That list is
   explicit on purpose: a table missing from it is a table `diff` will not
   notice has drifted.
3. Confirm it matches: `bun run migrate && bun run migrate:diff` should report
   "schema in sync".
4. Serialiser in `src/serialize/index.ts`, so the response shape lives in one
   place and no secret ever gains a field.
5. Route in `src/api/routes/<area>`, registered in `src/api/index.ts`.
6. A case in `tests/smoke.ts`.

## The docs site

`site/content/**.md` → `site/public/**.html`, rendered by `site/build.ts`. It is
served two ways: by this server for any non-API path, and by GitHub Pages via
`.github/workflows/pages.yml`. Run `bun run site:check` after touching either —
it builds and then fails on a broken internal link or a dead anchor.

**Every emitted link is relative to the page carrying it.** That is what makes
one build work at a domain root, under a `/corsair/` project-page prefix, and off
a local disk. Do not introduce a root-absolute `href` in the layout or in
content; `SITE_MODE=pages` exists for the one place that needed to differ (the
`/app` link, which does not exist behind a static host).

`site:check` also asserts every built page has a markdown source **that git is
tracking**. An unanchored `.gitignore` pattern matches every path segment, and
on a case-insensitive filesystem a root-level `SECURITY.md` rule swallowed
`site/content/docs/security.md`. The committed HTML kept answering 200 while CI
built the site from a checkout without the source, so the page vanished from
every sidebar and became reachable only by typing its URL. Anchor repo-root
ignores with a leading slash.

**There are three copies of the docs and they update separately.** The mail
server serves the committed `site/public` (app mode); GitHub Pages rebuilds from
`site/content` in CI; and `corsair.wess.dev` is a static copy on gohan that only
changes when it is rsynced. Deploying the server updates the first two and does
nothing to the third:

```sh
SITE_MODE=pages SITE_URL=https://corsair.wess.dev bun site/build.ts
bun site/check.ts
rsync -az --delete site/public/ gohan:/srv/corsair.wess.dev/
bun run site:build   # back to app mode before committing
```

That last line matters: `site/public` is committed and the server serves it, so
leaving a pages-mode build in the tree swaps the panel link for a docs link on
the running instance.

**`llms.txt` and the agent tools are built, not written.** `site/build.ts`
emits `llms.txt` (an index grouped like the sidebar) and `llms-full.txt` (every
page as markdown), and copies `plugin/skills/agent-email/SKILL.md` and
`plugin/mcp/server.mjs` to `public/agent/`. The plugin is the source of truth, so
the copy a model fetches cannot drift from the one the plugin installs. `llms.txt`
links are **absolute** (following `SITE_URL`) — the one exception to the
relative-links rule, because a model fetches it with no page to resolve against.
`site/check.ts` fails on a dead link in it.

The Claude Code plugin lives in `plugin/` with its marketplace at
`.claude-plugin/marketplace.json`; `claude plugin validate .` checks both. The MCP
server is one dependency-free `.mjs` that must keep running under Node and Bun,
and `tests/mcp.test.ts` drives it over stdio against a stub (no database).

A docs page's place in the sidebar comes from its front matter — `section` (one
of the keys in `SECTIONS`) and `order`. A page with no `section` renders without
a sidebar entry and drops out of the previous/next chain, which is the failure
mode to check for when a new page seems to vanish.

The markdown subset is deliberate, not aspirational. It has nested lists, tables,
`:::note` / `tip` / `warning` / `danger` callouts, `- [ ]` checklists, and a
`raw` fence that emits verbatim HTML for the two pages that need a widget. Adding
a dependency to get more is the wrong trade for a mail server.

## Tests

- `bun test` — unit and integration, from `tests/`. Needs Postgres
  (`bun run db:up`). Run with `--concurrency=1`; the integration suites share a
  database.
- `bun run test:smoke` — API contract. Needs a running server; backs off on 429
  because the rate limiter is real.
- `bun run test:resend` — a third-party SDK (the `resend` package) against a running server,
  with only the base URL changed. The sending API's compatibility claim, checked.
- `bun run site:check` — the docs site builds and every internal link resolves.
- `bun run test:starttls` — the *outbound* client's STARTTLS, against a real
  handshake.
- `bun run test:starttls:server` — the *inbound* side on all three listeners.
  Prints SKIPPED on a runtime that cannot upgrade an accepted socket, which is
  not a failure; it is the case the probe exists to detect.

## Local setup

```sh
bun install
bun run db:up && bun run migrate && bun run seed
bun run dev
```

Postgres runs in Docker on port 55433 to stay clear of a system install and of
outbox's 55432.

## Security follow-up (2026-10)

- Browser mutations pass `checkOrigin` before routing, including custom webmail hosts. API and JMAP responses use `no-store`.
- Transfer and authenticated relay credentials require verified TLS. Bun can report a successful handshake with an authorization error: check `socket.authorized`, the authorization error, and the peer certificate hostname explicitly, even with `rejectUnauthorized` enabled. `tests/transfersecurity.test.ts` and `tests/relaysecurity.test.ts` use real certificates and sockets.
- `safeFetch` connects to its checked IP with the original Host and TLS server name. Transfer sources use the same resolver; the private-network override is separate from the webhook override.
- A storage read outage is a deferral, never evidence that a queued body was deleted. Only a 404 means missing. Downloads have an abort deadline through the body; queue retries retain the object and do not spend a delivery attempt.
- Protocol input goes through `createReader` to serialize and bound pending packets. Its copy owns Bun's callback bytes across awaits. Close both reader and writer when the active socket closes; ignore the obsolete cleartext socket after a TLS upgrade.
- Remote-image permission belongs to one message. Keep the webmail reader keyed by message id so enabling images cannot carry into the next message.
