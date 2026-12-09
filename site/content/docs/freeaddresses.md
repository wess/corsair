---
title: Free addresses
description: Letting anyone claim an address on a domain you run, each its own account, without one of them costing everyone else their mail.
section: using
order: 12
short: Free addresses
eyebrow: Using Corsair
---

# Free addresses

Corsair can offer free mailboxes on a domain you own, `name@yourdomain`. Anyone
can pick a name at `/app/join` and gets an address with webmail, IMAP, SMTP and
calendars, all opened by one password. More space is a paid plan.

Each address is **its own account**, not a mailbox under yours. It has its own
plan, storage, daily sending limit, sending hold and delivery figures, and its
own webhooks. You still own the domain and can remove any mailbox on it.

:::warning
A free address is a stranger sending mail from your IP. Read
[Bad senders](deliverability.html#bad-senders) and set up a second sending
address before you open a domain.
:::

## Opening a domain

Only the instance owner or a system administrator can open a domain. Doing so
runs a free mail service on this server's reputation. Open the domain in the
panel, go to **User self service**, and tick **Open for sign-ups**. The domain
must be verified first.

Over the API:

```sh
curl -X PATCH https://mail.example.com/api/domains/$DOMAIN_ID \
  -H 'content-type: application/json' --cookie "$SESSION" \
  -d '{"open_signup": true}'
```

Once a domain is open, the sign-in screen shows **Get a free address**.

## The free plan

An account on a shared domain that has not subscribed is on the plan whose key
is `FREE_PLAN` (`free` by default). Make one before opening a domain. Without
one, these accounts fall back to the trial plan, and a trial ends.

```sql
INSERT INTO plans (key, name, storage_bytes, daily_in, daily_out,
                   max_domains, max_addresses, visible, position)
VALUES ('free', 'Free', 1073741824, 500, 25, 0, 1, false, -1);
```

| Column | Suggested | Why |
| --- | --- | --- |
| `storage_bytes` | 1 GB | Mail is mostly small, and the bodies are in S3. A gigabyte costs cents a month. |
| `daily_out` | 25 | A person writes a handful of messages a day. A spammer needs thousands. |
| `max_domains` | 0 | Bringing your own domain is what the paid plans are for. |
| `visible` | false | So it is not offered on the Plans page as something to buy. |

Upgrading is the ordinary [plans and billing](plans-billing.html) flow. A paid
plan's `storage_bytes` replaces the free plan's.

## What keeps it from being a spam source

These apply in order:

- **The free plan's sending cap**, and below it the
  [new-account ramp](configuration.html#outbound-abuse).
- **Automatic sending holds.** These accounts are held on their own bounce,
  refusal and complaint figures, never exempt the way your own account is.
- **The isolated sending address.** With `SENDER_ISOLATE_POOL` set, a
  shared-domain account always sends from that pool, not only in its first
  week. Pin an account to the main address from the Senders page if you trust it.
- **Its own address only.** A free mailbox sends as itself. The rule that lets
  you send as your other addresses would otherwise let it send as yours.
- **Signup limits.** At most `MAILBOX_SIGNUPS_PER_IP` (3) claims a day from one
  client address, and `MAILBOX_SIGNUPS_DAILY` (200) from everyone.
- **Names.** A name has 3 to 32 characters. Role and service names such as
  `postmaster`, `abuse`, `admin`, `support` and `noreply` are reserved.

There is no captcha. A form field hidden from people catches simple bots, and
the limits above bound the rest. If signups are abused anyway, close the domain.
That stops new claims and leaves existing addresses working.

## Recovery

The sign-up form asks for an optional recovery address. Password resets and
account notices go there. Without one, a person who forgets their password
needs you to reset it.
