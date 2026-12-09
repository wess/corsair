import { randomUUID } from "node:crypto"
import { from } from "@wess/atlas/db/query"
import { accountOf } from "../../addresses/index.ts"
import { recordTls } from "../../authreports/outbound/index.ts"
import { config } from "../../config/index.ts"
import { db } from "../../db/index.ts"
import { emit } from "../../events/index.ts"
import { deferralReason, deliveryAttempts, deliveryDeferrals } from "../../metrics/index.ts"
import { inlineBody, releaseInline } from "../../outbound/index.ts"
import { type Delivery, deliveries } from "../../schema/index.ts"
import { DELIVERY_ACCOUNT, sourcesFor } from "../../senders/index.ts"
import { afterDeferred, afterDelivered, afterFailed, beforeAttempt } from "../../sending/index.ts"
import { getRaw } from "../../storage/index.ts"
import { headersOf, sendBounce } from "../bounce/index.ts"
import { deliverToDomain, type OutboundSource } from "../client/index.ts"

const WORKER_ID = `${process.pid}-${randomUUID().slice(0, 8)}`

/**
 * Retry schedule, in minutes. Roughly Postfix's shape: a few quick attempts for
 * a server that is briefly down, then widening gaps out to about five days.
 * Giving up sooner than that loses mail to maintenance windows; giving up later
 * means a recipient who has actually gone away sits in the queue forever.
 */
const BACKOFF_MINUTES = [1, 5, 15, 30, 60, 120, 240, 480, 960, 1440, 2880, 4320]

const backoffFor = (attempt: number): Date => {
  const minutes = BACKOFF_MINUTES[Math.min(attempt, BACKOFF_MINUTES.length - 1)] ?? 4320
  // Jitter keeps a burst of deferrals from the same outage retrying in lockstep.
  const jitter = 1 + (Math.random() * 0.2 - 0.1)
  return new Date(Date.now() + minutes * 60_000 * jitter)
}

/**
 * The stored body for a row, shared by every row in the batch that points at the
 * same object.
 *
 * A message to fifty recipients is one stored body and fifty rows, but each row
 * used to load its own copy — eight rows claimed together was eight 25 MB strings
 * in memory at once for one message. Loading is cached by key for the duration of
 * one batch, as a promise so rows that arrive while the first is still reading
 * wait for it rather than starting another, and the cache is dropped with the
 * batch.
 */
const bodyOf = (
  row: Delivery,
  loaded: Map<string, Promise<string | null>>,
): Promise<string | null> => {
  if (row.storage_key?.startsWith("inline:")) return Promise.resolve(inlineBody(row.storage_key))
  const key = row.storage_key
  if (!key) return getRaw({ storageKey: null })
  let body = loaded.get(key)
  if (!body) {
    body = getRaw({ storageKey: key })
    loaded.set(key, body)
  }
  return body
}

/**
 * Claims a batch of due rows.
 *
 * `FOR UPDATE SKIP LOCKED` is what makes several workers safe against each
 * other: each takes rows nobody else holds, with no coordination and no chance
 * of two workers delivering the same message twice.
 */
const claim = async (limit: number): Promise<Delivery[]> =>
  db().all<Delivery>({
    text: `UPDATE deliveries SET status = 'sending', locked_at = now(), locked_by = $1,
                                 attempts = attempts + 1, updated_at = now()
            WHERE id IN (
              SELECT id FROM deliveries
               WHERE status IN ('queued', 'deferred') AND run_at <= now()
                 -- A paused account's mail waits, including rows that reached
                 -- the queue after the hold by a path with no gate of its own.
                 -- The periodic check moves those to 'held'; this keeps them
                 -- from leaving in the minutes before it does.
                 AND NOT EXISTS (
                   SELECT 1 FROM deliveries q JOIN domains d ON d.id = q.domain_id
                     JOIN users u ON u.id = ${DELIVERY_ACCOUNT}
                    WHERE q.id = deliveries.id AND u.send_held_at IS NOT NULL
                      AND q.mail_from <> ''
                 )
               ORDER BY run_at
               LIMIT $2
               FOR UPDATE SKIP LOCKED
            )
        RETURNING *`,
    values: [WORKER_ID, limit],
  })

export type DrainResult = { attempted: number; sent: number; deferred: number; failed: number }

export const drain = async (limit = config.worker.concurrency): Promise<DrainResult> => {
  const rows = await claim(limit)
  const result: DrainResult = { attempted: rows.length, sent: 0, deferred: 0, failed: 0 }
  if (!rows.length) return result

  const loaded = new Map<string, Promise<string | null>>()
  // Which address each row leaves from. A failure here sends from the main
  // address rather than holding the batch: the pool is about reputation, and a
  // delivery is worth more than where it came from.
  const sources = await sourcesFor(rows).catch(logged(new Map<string, OutboundSource>()))
  const outcomes = await Promise.allSettled(
    rows.map(async (row) => {
      // A canceled or suppressed API send is settled without an attempt. It is
      // neither sent nor failed, so it counts toward neither.
      if (row.email_id && !(await beforeAttempt(row).catch(logged(true)))) return

      let raw: string | null
      try {
        raw = await bodyOf(row, loaded)
      } catch {
        await db().execute(
          from(deliveries)
            .where((q) => q("id").equals(row.id))
            .update({
              status: "deferred",
              attempts: Math.max(0, row.attempts - 1),
              run_at: backoffFor(1),
              last_code: 451,
              last_error: "Message storage is temporarily unavailable.",
              locked_at: null,
              locked_by: null,
              updated_at: new Date(),
            }),
        )
        deliveryAttempts.inc({ outcome: "deferred" })
        deliveryDeferrals.inc({ reason: "other" })
        result.deferred++
        return
      }
      if (!raw) {
        const reason = "The queued message body is no longer available."
        await fail(row, 550, reason)
        deliveryAttempts.inc({ outcome: "bounced" })
        if (row.email_id) {
          await afterFailed(row, 550, reason, { local: true }).catch(logged())
        } else {
          await sendBounce({
            recipient: row.rcpt_to,
            returnPath: row.mail_from,
            code: 550,
            status: "5.1.1",
            reason,
            originalMessageId: row.message_id,
          }).catch(() => {})
        }
        result.failed++
        return
      }

      const at = row.rcpt_to.lastIndexOf("@")
      const domain = at === -1 ? "" : row.rcpt_to.slice(at + 1)
      const outcome = await deliverToDomain({
        domain,
        mailFrom: row.mail_from,
        rcptTo: row.rcpt_to,
        raw,
        source: sources.get(row.id),
      })
      // A relay's TLS is between us and the relay, which is not what a
      // recipient domain's TLS report is about.
      if (outcome.sessions?.length && config.delivery.transport !== "relay")
        void recordTls(domain, outcome.sessions)

      if (outcome.ok) {
        await db().execute(
          from(deliveries)
            .where((q) => q("id").equals(row.id))
            .update({
              status: "sent",
              sent_at: new Date(),
              last_code: outcome.code,
              last_error: null,
              next_hop: outcome.host,
              locked_at: null,
              locked_by: null,
              updated_at: new Date(),
            }),
        )
        await releaseInline(row.storage_key)
        if (row.email_id) {
          await afterDelivered(row, { code: outcome.code, host: outcome.host }).catch(logged())
        } else {
          void notify(row, "message.delivered", { code: outcome.code, host: outcome.host })
        }
        deliveryAttempts.inc({ outcome: "delivered" })
        result.sent++
        return
      }

      if (outcome.retryable && row.attempts < row.max_attempts) {
        await db().execute(
          from(deliveries)
            .where((q) => q("id").equals(row.id))
            .update({
              status: "deferred",
              run_at: backoffFor(row.attempts),
              last_code: outcome.code,
              last_error: outcome.message.slice(0, 2000),
              next_hop: outcome.host,
              locked_at: null,
              locked_by: null,
              updated_at: new Date(),
            }),
        )
        const deferral = {
          code: outcome.code,
          reason: outcome.message.slice(0, 500),
          attempt: row.attempts,
        }
        if (row.email_id) await afterDeferred(row, deferral).catch(logged())
        else void notify(row, "message.deferred", deferral)
        deliveryAttempts.inc({ outcome: "deferred" })
        deliveryDeferrals.inc({ reason: deferralReason(outcome.code, outcome.message) })
        result.deferred++
        return
      }

      await fail(row, outcome.code, outcome.message)
      deliveryAttempts.inc({ outcome: "bounced" })

      /**
       * Tell the sender. Without this a message fails permanently and the only
       * trace is a row in the database and a webhook nobody is necessarily
       * consuming — the person who pressed send is never told, which is the one
       * outcome a mail server must not produce.
       *
       * Built before `releaseInline`, because that deletes the body this quotes
       * from. `sendBounce` refuses an empty return path, which is what stops a
       * bounce bouncing.
       */
      if (row.email_id) {
        // An API send's return path is our own bounce address, so a DSN would
        // only come straight back here. The application hears through its
        // events instead; see `afterFailed`.
        await afterFailed(row, outcome.code, outcome.message).catch(logged())
      } else {
        await sendBounce({
          recipient: row.rcpt_to,
          returnPath: row.mail_from,
          code: outcome.code,
          status: outcome.code >= 500 ? "5.1.1" : "4.4.1",
          reason: outcome.message,
          originalHeaders: headersOf(raw),
          originalMessageId: row.message_id,
        }).catch((e) => {
          console.error("[corsair] could not send a bounce:", (e as Error).message)
        })
      }

      await releaseInline(row.storage_key)
      if (!row.email_id) {
        void notify(row, "message.bounced", {
          code: outcome.code,
          reason: outcome.message.slice(0, 500),
        })
      }
      result.failed++
    }),
  )

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason
  }
  return result
}

/**
 * Emits a delivery-state event for the account that sent it: the mailbox's own
 * account on a shared domain, the domain's owner otherwise.
 *
 * Resolved per event rather than carried on the row: a delivery may outlive the
 * address it was sent from, and then the domain's owner is who is told.
 */
const notify = async (
  row: Delivery,
  type: "message.delivered" | "message.deferred" | "message.bounced",
  data: Record<string, unknown>,
): Promise<void> => {
  if (!row.domain_id) return
  const domainId = row.domain_id
  const owner = await db()
    .one<{ user_id: string | null }>({
      text: "SELECT user_id FROM addresses WHERE id = $1",
      values: [row.address_id],
    })
    .then((address) => accountOf(address, domainId))
    .catch(() => null)
  if (!owner) return
  await emit({
    userId: owner,
    domainId: row.domain_id,
    type,
    data: { recipient: row.rcpt_to, sender: row.mail_from, message_id: row.message_id, ...data },
  })
}

/**
 * Logs a failure to record a sending-API outcome and carries on. The delivery
 * already happened, or already failed; losing the event for it must not undo
 * that or wedge the row. `fallback` is what a failed pre-attempt check answers,
 * and it answers "attempt it": a message accepted for delivery is delivered.
 */
const logged =
  <T = void>(fallback?: T) =>
  (e: unknown): T => {
    console.error("[corsair] sending event failed:", (e as Error).message)
    return fallback as T
  }

const fail = async (row: Delivery, code: number, message: string): Promise<void> => {
  await db().execute(
    from(deliveries)
      .where((q) => q("id").equals(row.id))
      .update({
        status: "failed",
        last_code: code,
        last_error: message.slice(0, 2000),
        locked_at: null,
        locked_by: null,
        updated_at: new Date(),
      }),
  )
}

/** Rows a worker took and then died holding, returned to the queue. */
export const releaseStale = async (olderThanMinutes = 15): Promise<number> => {
  const rows = await db().all<{ id: string }>({
    text: `UPDATE deliveries SET status = 'deferred', locked_at = NULL, locked_by = NULL
            WHERE status = 'sending' AND locked_at < now() - ($1 || ' minutes')::interval
        RETURNING id`,
    values: [String(olderThanMinutes)],
  })
  return rows.length
}
