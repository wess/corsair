import { networkInterfaces } from "node:os"
import { from } from "@wess/atlas/db/query"
import { config } from "../config/index.ts"
import { db } from "../db/index.ts"
import { noticeAddress, sendNotification } from "../notify/index.ts"
import { entitlementOf, withinDailyLimit } from "../plans/index.ts"
import { isRecipientGone, parseReport } from "../reports/index.ts"
import { type Delivery, type User, users } from "../schema/index.ts"
import type { OutboundSource } from "../smtp/client/index.ts"
import { normalizeRecipient, suppress } from "../suppressions/index.ts"

/**
 * Keeping one customer's bad mail from costing everyone else theirs.
 *
 * Every account on this server sends from the same IP, so a receiver's opinion
 * of that IP is shared. One account mailing a bought list (bounces), mail people
 * report (complaints), or mail receivers refuse as spam (refusals) gets the IP
 * listed, and from then on every customer's mail defers.
 *
 * Three controls:
 *
 * - **A hold** pauses an account's outbound mail. Not suspension: the panel,
 *   the mailboxes and incoming mail all keep working, because the only thing
 *   that damages anyone else is sending. Queued rows move to `held` and wait,
 *   so a release delivers them and a purge discards them; neither loses mail by
 *   accident.
 * - **Automatic holds** from the last day's numbers, checked every few minutes.
 *   Only activity after the last release counts, so a release is not undone by
 *   the same numbers that caused the hold.
 * - **A ramp** for accounts younger than `SENDER_RAMP_DAYS`: the daily cap is
 *   at most `SENDER_RAMP_DAILY`, whatever the plan says. A signup made to spam
 *   spends its first week at a volume that cannot list the IP.
 *
 * The instance owner and system administrators are exempt from the automatic
 * hold and the ramp. A server whose operator can be locked out of sending by a
 * bad bounce day has nobody left to release it.
 */

export type HoldReason = "bounces" | "complaints" | "refusals" | "manual"

export type Hold = { reason: HoldReason; detail: string | null; at: Date }

/** What the senders' figures are made of, for one account over one window. */
export type SenderStats = {
  /** Deliveries that reached an outcome: sent or failed. Deferrals still pending are not counted. */
  finished: number
  sent: number
  /** Permanent failures because the recipient does not exist. */
  bounced: number
  /** Permanent failures that read as a spam, policy or reputation refusal. */
  refused: number
  /** Recipients who reported the mail, from the sending API's feedback reports. */
  complaints: number
  deferred: number
}

const SPAM_REFUSAL =
  /\b(spam|junk|unsolicited|bulk mail|content|policy|reputation|phish\w*|malware|virus|blocked|abuse|UBE|TSS\d+|URIBL|DBL)\b/i

/**
 * A refusal of this server's *IP* rather than of one account's mail: every
 * account's mail would be refused alike, so it says nothing about the account
 * that happened to be sending. Counting it would pause whoever was busiest the
 * hour the IP was listed. Microsoft's 5.7.511/5.7.606 are its IP bans.
 */
const IP_REFUSAL =
  /\b(5\.7\.511|5\.7\.606|S3140|S3150|spamhaus\s+(zen|sbl|xbl|pbl)|zen\.spamhaus|sbl\.spamhaus|barracudacentral|spamcop|sorbs|(sending|client|your|connecting)\s+(ip|host|address)|ip\s+(address\s+)?(is\s+)?(blocked|listed|banned|reputation))\b/i

/**
 * A permanent refusal that is about the mail rather than the address. Gone
 * recipients are counted separately; everything else that is 5xx and says why
 * in these words is a receiver telling us it did not want the content.
 */
export const isRefusal = (code: number | null, detail: string | null): boolean => {
  if (!code || code < 500) return false
  if (isRecipientGone({ code, detail })) return false
  if (IP_REFUSAL.test(detail ?? "")) return false
  return SPAM_REFUSAL.test(detail ?? "")
}

export const holdOf = (
  user: Pick<User, "send_held_at" | "send_hold_reason" | "send_hold_detail">,
): Hold | null =>
  user.send_held_at
    ? {
        reason: (user.send_hold_reason ?? "manual") as HoldReason,
        detail: user.send_hold_detail,
        at: user.send_held_at,
      }
    : null

const userById = (userId: string) =>
  db().one<User>(from(users).where((q) => q("id").equals(userId)))

const exempt = (user: Pick<User, "is_owner" | "is_admin">): boolean =>
  user.is_owner || user.is_admin

/** Sentence a sender sees when a held account tries to send. */
export const holdMessage = (hold: Hold): string => {
  const why: Record<HoldReason, string> = {
    bounces: "too many messages went to addresses that do not exist",
    complaints: "recipients reported its mail as spam",
    refusals: "receiving servers refused its mail as spam",
    manual: "the server operator paused it",
  }
  return `Sending is paused for this account because ${why[hold.reason]}. Contact the server operator.`
}

export type SendRefusal =
  | { kind: "held"; message: string }
  | { kind: "limit"; limit: number; message: string }

/**
 * Whether this account may start a send now. Every path a message leaves by
 * calls this before it queues anything: SMTP submission, the webmail and agents
 * (`sendFromMailbox`), JMAP `EmailSubmission`, and the sending API. A new path
 * that skips it is a way around the hold.
 *
 * Folds in the daily cap, so the ramp applies wherever the cap did.
 */
export const sendRefusal = async (
  userId: string,
  addressOverride?: number | null,
): Promise<SendRefusal | null> => {
  const user = await userById(userId)
  if (!user) return null

  const hold = holdOf(user)
  if (hold) return { kind: "held", message: holdMessage(hold) }

  let override = addressOverride ?? null
  const ramp = rampLimit(user)
  if (ramp !== null) {
    const planned = override ?? (await entitlementOf(userId)).dailyOut
    // Zero is unmetered, so it is the ramp that applies.
    override = planned && planned < ramp ? planned : ramp
  }

  const limit = await withinDailyLimit(userId, "outbound", override)
  if (limit.ok) return null
  return {
    kind: "limit",
    limit: limit.limit,
    message: `Daily sending limit of ${limit.limit} messages reached. Try again tomorrow.`,
  }
}

/** The ramp's daily cap for this account today, or null when it does not apply. */
export const rampLimit = (
  user: Pick<User, "created_at" | "is_owner" | "is_admin">,
  now = new Date(),
): number | null => {
  const days = config.senders.rampDays
  if (!days || exempt(user)) return null
  const age = now.getTime() - user.created_at.getTime()
  return age < days * 86_400_000 ? config.senders.rampDaily : null
}

// ------------------------------------------------------------------ stats --

/**
 * The account a delivery row (`q`, joined to its domain `d`) belongs to: the
 * sending mailbox's own account when it has one, the domain's owner otherwise.
 * They differ only for a mailbox claimed on a shared domain, and there the
 * mailbox's holder is who sent it. Charging the domain's owner would put every
 * free mailbox's bounces on the instance owner, who is exempt from holds.
 */
export const DELIVERY_ACCOUNT =
  "coalesce((SELECT sa.user_id FROM addresses sa WHERE sa.id = q.address_id), d.user_id)"

type StatsRow = {
  user_id: string
  sent: string
  failed: string
  deferred: string
}

/**
 * Per-account figures since `since`, for every account that sent anything.
 *
 * Read from `deliveries`, which keeps finished rows for a fortnight. Rows with
 * the null sender are DSNs, and rows with no domain are this server's own
 * notices; neither is the customer's mail.
 */
export const senderStats = async (
  since: Date,
  userId?: string,
): Promise<Map<string, SenderStats>> => {
  const scope = userId ? `AND ${DELIVERY_ACCOUNT} = $2` : ""
  const values: unknown[] = userId ? [since, userId] : [since]

  const counts = await db().all<StatsRow>({
    text: `SELECT ${DELIVERY_ACCOUNT} AS user_id,
                  count(*) FILTER (WHERE q.status = 'sent')::text AS sent,
                  count(*) FILTER (WHERE q.status = 'failed')::text AS failed,
                  count(*) FILTER (WHERE q.status = 'deferred')::text AS deferred
             FROM deliveries q JOIN domains d ON d.id = q.domain_id
            WHERE q.updated_at >= $1 AND q.mail_from <> '' ${scope}
            GROUP BY 1`,
    values,
  })

  const out = new Map<string, SenderStats>()
  for (const row of counts) {
    const sent = Number(row.sent)
    const failed = Number(row.failed)
    out.set(row.user_id, {
      finished: sent + failed,
      sent,
      bounced: 0,
      refused: 0,
      complaints: 0,
      deferred: Number(row.deferred),
    })
  }
  if (!out.size) return out

  // Classifying a failure is `isRecipientGone`, which is JavaScript. Kept in one
  // place rather than mirrored as SQL, where the copy would drift. Capped: an
  // account past this many failures in a day is decided long before the end.
  const failures = await db().all<{
    user_id: string
    last_code: number | null
    last_error: string | null
  }>({
    text: `SELECT ${DELIVERY_ACCOUNT} AS user_id, q.last_code, left(q.last_error, 500) AS last_error
             FROM deliveries q JOIN domains d ON d.id = q.domain_id
            WHERE q.updated_at >= $1 AND q.mail_from <> '' AND q.status = 'failed' ${scope}
            LIMIT 50000`,
    values,
  })
  for (const f of failures) {
    const stats = out.get(f.user_id)
    if (!stats) continue
    if (isRecipientGone({ code: f.last_code, detail: f.last_error })) stats.bounced++
    else if (isRefusal(f.last_code, f.last_error)) stats.refused++
  }

  const complaints = await db().all<{ user_id: string; count: string }>({
    text: `SELECT user_id, count(*)::text AS count FROM complaints
            WHERE feedback_type <> 'not-spam' AND created_at >= $1 ${userId ? "AND user_id = $2" : ""}
            GROUP BY user_id`,
    values,
  })
  for (const c of complaints) {
    const stats = out.get(c.user_id)
    if (stats) stats.complaints = Number(c.count)
  }

  return out
}

/**
 * Which threshold, if any, these figures cross. Pure, so the thresholds are
 * tested without a database.
 */
export const verdict = (stats: SenderStats): { reason: HoldReason; detail: string } | null => {
  const s = config.senders
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`

  // Complaints first: they are the signal receivers weigh most, and they count
  // even below the volume floor once there are enough of them to mean something.
  if (stats.complaints >= s.complaints) {
    const rate = stats.complaints / Math.max(stats.finished, 1)
    if (rate >= s.complaintRate) {
      return {
        reason: "complaints",
        detail: `${stats.complaints} spam complaints against ${stats.finished} deliveries (${pct(rate)}) in the last day.`,
      }
    }
  }

  if (stats.finished < s.minVolume) return null

  const bounceRate = stats.bounced / stats.finished
  if (bounceRate >= s.bounceRate) {
    return {
      reason: "bounces",
      detail: `${stats.bounced} of ${stats.finished} deliveries (${pct(bounceRate)}) went to addresses that do not exist in the last day.`,
    }
  }

  const refusalRate = stats.refused / stats.finished
  if (refusalRate >= s.refusalRate) {
    return {
      reason: "refusals",
      detail: `${stats.refused} of ${stats.finished} deliveries (${pct(refusalRate)}) were refused as spam in the last day.`,
    }
  }

  return null
}

// ------------------------------------------------------------ hold/release --

/**
 * Pauses an account's sending. The claim is the conditional UPDATE: of two
 * concurrent holds only one sees the row unheld, so the account is told once.
 * Returns false if it was already held.
 */
export const hold = async (
  userId: string,
  reason: HoldReason,
  detail: string | null,
): Promise<boolean> => {
  const claimed = await db().all<{ id: string }>({
    text: `UPDATE users SET send_held_at = now(), send_hold_reason = $2, send_hold_detail = $3,
                            updated_at = now()
            WHERE id = $1 AND send_held_at IS NULL
        RETURNING id`,
    values: [userId, reason, detail],
  })
  if (!claimed.length) return false
  await parkQueued(userId)
  return true
}

/**
 * Moves the account's waiting rows out of the queue. Also run by the periodic
 * check, for rows that arrived after the hold by a path with no gate of its own
 * (a forward, a Sieve redirect); the claim refuses those in the meantime.
 */
export const parkQueued = async (userId: string): Promise<number> => {
  const rows = await db().all<{ id: string }>({
    text: `UPDATE deliveries q SET status = 'held', updated_at = now()
             FROM domains d
            WHERE d.id = q.domain_id AND ${DELIVERY_ACCOUNT} = $1
              AND q.status IN ('queued', 'deferred') AND q.mail_from <> ''
        RETURNING q.id`,
    values: [userId],
  })
  return rows.length
}

/** Lifts a hold and puts what it held back in the queue, due now. */
export const release = async (userId: string): Promise<{ released: boolean; requeued: number }> => {
  const lifted = await db().all<{ id: string }>({
    text: `UPDATE users SET send_held_at = NULL, send_hold_reason = NULL, send_hold_detail = NULL,
                            send_released_at = now(), updated_at = now()
            WHERE id = $1 AND send_held_at IS NOT NULL
        RETURNING id`,
    values: [userId],
  })
  const rows = await db().all<{ id: string }>({
    text: `UPDATE deliveries q SET status = 'queued', run_at = now(), updated_at = now()
             FROM domains d
            WHERE d.id = q.domain_id AND ${DELIVERY_ACCOUNT} = $1 AND q.status = 'held'
        RETURNING q.id`,
    values: [userId],
  })
  return { released: lifted.length > 0, requeued: rows.length }
}

/**
 * Discards what a hold is keeping. No bounce goes out: held mail is usually the
 * spam the hold was for, and a DSN for each would be one more message from this
 * IP to a forged or bought address. The caller releases the bodies and tells
 * the sending API about its rows; both live in modules that import this one.
 */
export const purgeHeld = async (userId: string): Promise<Delivery[]> =>
  db().all<Delivery>({
    text: `UPDATE deliveries q SET status = 'failed', last_code = 550,
                                   last_error = 'Discarded by the server operator while sending was paused.',
                                   updated_at = now()
             FROM domains d
            WHERE d.id = q.domain_id AND ${DELIVERY_ACCOUNT} = $1 AND q.status = 'held'
        RETURNING q.*`,
    values: [userId],
  })

// --------------------------------------------------------------- the check --

const DAY_MS = 86_400_000

/**
 * The periodic check: holds every account whose last day crosses a threshold,
 * and parks anything a held account queued by an ungated path. Returns the ids
 * it held.
 */
export const checkSenders = async (now = new Date()): Promise<string[]> => {
  const held = await db().all<{ id: string }>({
    text: "SELECT id FROM users WHERE send_held_at IS NOT NULL",
    values: [],
  })
  for (const { id } of held) await parkQueued(id)

  if (config.senders.hold === "off") return []

  const since = new Date(now.getTime() - DAY_MS)
  const stats = await senderStats(since)
  const out: string[] = []

  for (const [userId, all] of stats) {
    const user = await userById(userId)
    if (!user || holdOf(user) || exempt(user) || user.status !== "active") continue

    // Only what happened after the last release. Reading the whole day again
    // would re-hold the account on the numbers the operator just looked at.
    const fresh =
      user.send_released_at && user.send_released_at > since
        ? (await senderStats(user.send_released_at, userId)).get(userId)
        : all
    if (!fresh) continue

    const found = verdict(fresh)
    if (!found) continue
    if (await hold(userId, found.reason, found.detail)) {
      out.push(userId)
      await tell(user, found.reason, found.detail).catch((e) =>
        console.error("[corsair] could not send a hold notice:", (e as Error).message),
      )
    }
  }
  return out
}

/** Tells the account, and the instance owner, that sending was paused. */
const tell = async (user: User, reason: HoldReason, detail: string): Promise<void> => {
  const hold: Hold = { reason, detail, at: new Date() }
  await sendNotification({
    to: noticeAddress(user),
    kind: "sending_held",
    subject: "Sending is paused on your account",
    body: [
      holdMessage(hold),
      "",
      detail,
      "",
      "Incoming mail is not affected. Messages you already sent are kept, not",
      "discarded, and go out if sending is resumed.",
      "",
      `${config.publicUrl}/app/account`,
    ].join("\n"),
  })

  const owner = await db().one<User>(
    from(users).where((q) => [q("is_owner").equals(true), q("status").equals("active")]),
  )
  if (!owner || owner.id === user.id) return
  await sendNotification({
    to: noticeAddress(owner),
    kind: "sending_held",
    subject: `Sending paused for ${user.email}`,
    body: [
      `Sending was paused automatically for ${user.email}.`,
      "",
      detail,
      "",
      "Review it, release it, or discard what it queued:",
      `${config.publicUrl}/app/senders`,
    ].join("\n"),
  })
}

// ------------------------------------------------------------- complaints --

/**
 * Records one complaint. Idempotent per message and recipient, because a send
 * over the API can be reported both at its bounce address and through a
 * provider's feedback loop, and providers resend. Returns false for a repeat.
 */
export const recordComplaint = async (input: {
  userId: string
  domainId: string | null
  recipient: string | null
  messageId: string | null
  feedbackType: string
  source: "api" | "fbl"
  reportedBy?: string | null
}): Promise<boolean> => {
  const rows = await db().all<{ id: string }>({
    text: `INSERT INTO complaints (user_id, domain_id, recipient, message_id, feedback_type, source, reported_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT DO NOTHING
           RETURNING id`,
    values: [
      input.userId,
      input.domainId,
      input.recipient ? normalizeRecipient(input.recipient) : null,
      input.messageId ? bareMessageId(input.messageId) : null,
      input.feedbackType.slice(0, 40),
      input.source,
      input.reportedBy?.slice(0, 200) ?? null,
    ],
  })
  return rows.length > 0
}

/** `<abc@host>` and `abc@host` are one Message-ID. */
export const bareMessageId = (value: string): string =>
  value.trim().replace(/^<|>$/g, "").slice(0, 998)

/**
 * The address mailbox providers' feedback loops report to: Microsoft's JMRP,
 * Yahoo's CFL and others are each told this address when the operator signs
 * up. Empty means `fbl@<CORSAIR_HOSTNAME>`.
 */
export const fblAddress = (): string =>
  (config.senders.fblAddress || `fbl@${config.hostname}`).toLowerCase()

export const isFblAddress = (address: string): boolean =>
  normalizeRecipient(address) === fblAddress()

/**
 * Applies a feedback-loop report: finds the message it is about among what
 * this server sent, and charges the complaint to the account that sent it.
 *
 * The report must arrive authenticated (SPF or DKIM passing, the rule
 * `mayBounceTo` applies) or anyone could mail this address and pause an
 * account. It must also name a Message-ID this server queued, to a recipient
 * it was queued for when the report says which: a provider's report of a
 * message we never sent is not about us. Gmail sends no ARF at all; its
 * complaint rate is in Postmaster Tools only.
 */
export const applyFeedback = async (
  raw: string,
  authenticated: boolean,
): Promise<{ applied: boolean; detail: string }> => {
  if (!authenticated) return { applied: false, detail: "Unauthenticated feedback report; ignored." }
  const report = parseReport(raw)
  if (report?.kind !== "arf") return { applied: false, detail: "Not a feedback report; ignored." }
  if (!report.originalMessageId)
    return { applied: false, detail: "Feedback report names no message." }

  const sent = await db().all<{ user_id: string; domain_id: string; rcpt_to: string }>({
    text: `SELECT ${DELIVERY_ACCOUNT} AS user_id, q.domain_id, q.rcpt_to
             FROM deliveries q JOIN domains d ON d.id = q.domain_id
            WHERE q.message_id IN ($1, '<' || $1 || '>') AND q.mail_from <> ''`,
    values: [bareMessageId(report.originalMessageId)],
  })
  if (!sent.length)
    return { applied: false, detail: "Feedback report about a message this server did not send." }

  const named = report.originalRecipient ? normalizeRecipient(report.originalRecipient) : null
  // Providers often redact the recipient. Without one, a message sent to a
  // single address is still about that address; otherwise the complaint is
  // charged to the account and suppresses nobody.
  const row = named ? sent.find((s) => normalizeRecipient(s.rcpt_to) === named) : sent[0]
  if (!row)
    return {
      applied: false,
      detail: "Feedback report names a recipient the message was not sent to.",
    }
  const recipient = named ?? (sent.length === 1 ? normalizeRecipient(row.rcpt_to) : null)

  const counted = await recordComplaint({
    userId: row.user_id,
    domainId: row.domain_id,
    recipient,
    messageId: report.originalMessageId,
    feedbackType: report.feedbackType,
    source: "fbl",
    reportedBy: report.reportedBy,
  })
  if (recipient && report.feedbackType !== "not-spam") {
    await suppress({
      userId: row.user_id,
      address: recipient,
      reason: "complaint",
      detail: `feedback-type ${report.feedbackType}`,
    })
  }
  return {
    applied: counted,
    detail: counted ? "Complaint recorded." : "Complaint already recorded.",
  }
}

// ------------------------------------------------------------------ pools --

/**
 * Sending addresses beyond the main one. A pool exists so that mail whose
 * reputation is unknown (a week-old account, one just released from a hold,
 * the free tier) leaves from an IP that is not the one every established
 * customer depends on. Delivery stays here either way, so bounces and refusals
 * still come back to `senderStats`: a relay would answer 250 and decide the
 * rest out of sight.
 */
export const parsePools = (spec: string): Map<string, OutboundSource> => {
  const out = new Map<string, OutboundSource>()
  for (const entry of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const match = entry.match(/^([a-z0-9_-]+)=([^@\s]+)@([a-z0-9.-]+)$/i)
    if (!match) throw new Error(`OUTBOUND_POOLS entry is not name=address@ehlo-name: ${entry}`)
    const [, name, address, helo] = match
    if (name === "default") throw new Error("OUTBOUND_POOLS cannot redefine the default pool.")
    out.set(name!.toLowerCase(), { address: address!, helo: helo!.toLowerCase() })
  }
  return out
}

let pools: Map<string, OutboundSource> | null = null
export const configuredPools = (): Map<string, OutboundSource> => {
  pools ??= parsePools(config.senders.pools)
  return pools
}

/** Pool names an operator may assign, "default" first. */
export const poolNames = (): string[] => ["default", ...configuredPools().keys()]

/**
 * Startup check: a pool whose address is not on any interface would fail every
 * delivery it is given, as a deferral, for days before anyone looked. Returns
 * the problems rather than throwing, so a typo costs the pool and not the
 * server.
 */
export const checkPools = (): string[] => {
  const problems: string[] = []
  let parsed: Map<string, OutboundSource>
  try {
    parsed = configuredPools()
  } catch (e) {
    pools = new Map()
    return [(e as Error).message]
  }
  const local = new Set(
    Object.values(networkInterfaces())
      .flat()
      .map((i) => i?.address)
      .filter(Boolean),
  )
  for (const [name, source] of parsed) {
    if (!local.has(source.address)) {
      problems.push(
        `pool ${name}: ${source.address} is not an address on this host; it will not be used`,
      )
      parsed.delete(name)
    }
  }
  const isolate = config.senders.isolatePool
  if (isolate && !parsed.has(isolate.toLowerCase())) {
    problems.push(`SENDER_ISOLATE_POOL names ${isolate}, which is not a usable pool`)
  }
  return problems
}

const WEEK_MS = 7 * 86_400_000

/**
 * The pool an account's mail leaves from: the operator's choice when made,
 * otherwise the isolation pool for an account with no track record yet, one
 * released from a hold this week, or a mailbox on a shared domain, which is
 * the free tier and stays there for good. Null is the main address.
 */
export const poolNameFor = (
  user: Pick<
    User,
    "send_pool" | "created_at" | "is_owner" | "is_admin" | "send_released_at" | "shared_domain_id"
  >,
  now = new Date(),
): string | null => {
  const known = configuredPools()
  if (user.send_pool) return known.has(user.send_pool) ? user.send_pool : null
  const isolate = config.senders.isolatePool.toLowerCase()
  if (!isolate || !known.has(isolate)) return null
  if (user.shared_domain_id) return isolate
  if (rampLimit(user, now) !== null) return isolate
  if (user.send_released_at && now.getTime() - user.send_released_at.getTime() < WEEK_MS)
    return isolate
  return null
}

/**
 * The source for each delivery, by row id, decided by the account that sent
 * it and looked up once per batch. Rows with no domain are this server's own
 * notices and DSNs, and go from the main address.
 */
export const sourcesFor = async (
  rows: Pick<Delivery, "id" | "domain_id">[],
): Promise<Map<string, OutboundSource>> => {
  const out = new Map<string, OutboundSource>()
  const ids = rows.filter((r) => r.domain_id).map((r) => r.id)
  if (!configuredPools().size || !ids.length) return out
  const accounts = await db().all<User & { delivery_id: string }>({
    text: `SELECT u.*, q.id AS delivery_id
             FROM deliveries q JOIN domains d ON d.id = q.domain_id
             JOIN users u ON u.id = ${DELIVERY_ACCOUNT}
            WHERE q.id IN (SELECT jsonb_array_elements_text($1::jsonb)::uuid)`,
    values: [ids],
  })
  for (const row of accounts) {
    const name = poolNameFor(row)
    const source = name ? configuredPools().get(name) : undefined
    if (source) out.set(row.delivery_id, source)
  }
  return out
}

/** Sets an account's pool; null returns it to automatic. */
export const setPool = async (userId: string, pool: string | null): Promise<void> => {
  if (pool !== null && !poolNames().includes(pool)) throw new Error(`Unknown pool: ${pool}`)
  await db().execute({
    text: "UPDATE users SET send_pool = $2, updated_at = now() WHERE id = $1",
    values: [userId, pool],
  })
}
