import { getR, json, type PipeFn, postR, type Route } from "@wess/atlas/server"
import { z } from "zod"
import { isSystemAdmin } from "../../../access/index.ts"
import { db } from "../../../db/index.ts"
import { forbidden, invalidParameter, notFound } from "../../../errors/index.ts"
import { releaseInline } from "../../../outbound/index.ts"
import type { User } from "../../../schema/index.ts"
import {
  DELIVERY_ACCOUNT,
  hold,
  holdOf,
  poolNameFor,
  poolNames,
  purgeHeld,
  rampLimit,
  release,
  type SenderStats,
  senderStats,
  setPool,
} from "../../../senders/index.ts"
import { afterFailed } from "../../../sending/index.ts"
import { authed, principalOf } from "../../pipes/index.ts"

/**
 * The operator's view of who is sending what. See `src/senders`.
 *
 * Owner and system administrators only: it reads across every account and can
 * stop any of them sending. Nobody may hold the instance owner, because nobody
 * would be left who could release it.
 */

const systemOnly: PipeFn = async (conn) => {
  if (!(await isSystemAdmin(principalOf(conn).userId))) {
    throw forbidden("Only a server administrator can do that.")
  }
  return conn
}

const guarded = [...authed, systemOnly]

const userParam = z.object({ user_id: z.string().uuid() })

const WINDOWS = { "24h": 86_400_000, "7d": 7 * 86_400_000 } as const

const empty: SenderStats = {
  finished: 0,
  sent: 0,
  bounced: 0,
  refused: 0,
  complaints: 0,
  deferred: 0,
}

const rate = (n: number, of: number) => (of ? Number((n / of).toFixed(4)) : 0)

const senderObject = (user: User, stats: SenderStats, heldCount: number) => {
  const h = holdOf(user)
  return {
    object: "sender" as const,
    user_id: user.id,
    email: user.email,
    status: user.status,
    is_owner: user.is_owner,
    created_at: user.created_at.toISOString(),
    ramp_daily_limit: rampLimit(user),
    // `pool` is the operator's choice (null: automatic); `sending_from` is
    // where mail leaves now, null meaning the main address.
    pool: user.send_pool,
    sending_from: poolNameFor(user),
    hold: h ? { reason: h.reason, detail: h.detail, held_at: h.at.toISOString() } : null,
    held_messages: heldCount,
    stats: {
      ...stats,
      bounce_rate: rate(stats.bounced, stats.finished),
      refusal_rate: rate(stats.refused, stats.finished),
      complaint_rate: rate(stats.complaints, stats.finished),
    },
  }
}

const heldCounts = async (): Promise<Map<string, number>> => {
  const rows = await db().all<{ user_id: string; count: string }>({
    text: `SELECT ${DELIVERY_ACCOUNT} AS user_id, count(*)::text AS count
             FROM deliveries q JOIN domains d ON d.id = q.domain_id
            WHERE q.status = 'held'
            GROUP BY 1`,
    values: [],
  })
  return new Map(rows.map((r) => [r.user_id, Number(r.count)]))
}

const accountOf = async (userId: string): Promise<User> => {
  const user = await db().one<User>({ text: "SELECT * FROM users WHERE id = $1", values: [userId] })
  if (!user) throw notFound("Account not found.")
  return user
}

export const senderRoutes: Route[] = [
  /**
   * Every account that sent in the window, or is held, worst first: held
   * accounts, then by the highest of the three rates.
   */
  getR(
    "/api/senders",
    {
      query: z.object({ window: z.enum(["24h", "7d"]).default("24h") }),
      before: guarded,
      assigns: {} as never,
    },
    async (c) => {
      const since = new Date(Date.now() - WINDOWS[c.query.window])
      const stats = await senderStats(since)
      const held = await heldCounts()

      const ids = [
        ...new Set([
          ...stats.keys(),
          ...held.keys(),
          ...(
            await db().all<{ id: string }>({
              text: "SELECT id FROM users WHERE send_held_at IS NOT NULL",
              values: [],
            })
          ).map((r) => r.id),
        ]),
      ]
      if (!ids.length)
        return json(c, 200, {
          object: "list",
          window: c.query.window,
          pools: poolNames(),
          data: [],
        })

      const accounts = await db().all<User>({
        text: "SELECT * FROM users WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)::uuid)",
        values: [ids],
      })

      const data = accounts
        .map((u) => senderObject(u, stats.get(u.id) ?? empty, held.get(u.id) ?? 0))
        .sort((a, b) => {
          if (Boolean(a.hold) !== Boolean(b.hold)) return a.hold ? -1 : 1
          const worst = (s: (typeof a)["stats"]) =>
            Math.max(s.bounce_rate, s.refusal_rate, s.complaint_rate * 10)
          return worst(b.stats) - worst(a.stats) || b.stats.finished - a.stats.finished
        })

      return json(c, 200, { object: "list", window: c.query.window, pools: poolNames(), data })
    },
  ),

  /** One account, with its most recent permanent failures verbatim. */
  getR(
    "/api/senders/:user_id",
    { params: userParam, before: guarded, assigns: {} as never },
    async (c) => {
      const user = await accountOf(c.params.user_id)
      const stats = (await senderStats(new Date(Date.now() - WINDOWS["24h"]), user.id)).get(user.id)
      const held = (await heldCounts()).get(user.id) ?? 0
      const failures = await db().all<{
        rcpt_to: string
        mail_from: string
        last_code: number | null
        last_error: string | null
        updated_at: Date
      }>({
        text: `SELECT q.rcpt_to, q.mail_from, q.last_code, left(q.last_error, 500) AS last_error, q.updated_at
               FROM deliveries q JOIN domains d ON d.id = q.domain_id
              WHERE ${DELIVERY_ACCOUNT} = $1 AND q.status = 'failed' AND q.mail_from <> ''
              ORDER BY q.updated_at DESC
              LIMIT 25`,
        values: [user.id],
      })
      return json(c, 200, {
        ...senderObject(user, stats ?? empty, held),
        pools: poolNames(),
        recent_failures: failures.map((f) => ({
          recipient: f.rcpt_to,
          sender: f.mail_from,
          code: f.last_code,
          reply: f.last_error,
          at: f.updated_at.toISOString(),
        })),
      })
    },
  ),

  postR(
    "/api/senders/:user_id/hold",
    {
      params: userParam,
      body: z.object({ detail: z.string().trim().max(500).optional() }),
      before: guarded,
      assigns: {} as never,
    },
    async (c) => {
      const user = await accountOf(c.params.user_id)
      if (user.is_owner) throw invalidParameter("The server owner's sending cannot be paused.")
      if (user.id === principalOf(c).userId)
        throw invalidParameter("You cannot pause your own sending.")
      const changed = await hold(user.id, "manual", c.body.detail || null)
      console.log(`[corsair] sending held for ${user.id} by ${principalOf(c).userId}`)
      return json(c, 200, { object: "sender_hold", user_id: user.id, changed })
    },
  ),

  postR(
    "/api/senders/:user_id/release",
    { params: userParam, before: guarded, assigns: {} as never },
    async (c) => {
      const user = await accountOf(c.params.user_id)
      const result = await release(user.id)
      console.log(`[corsair] sending released for ${user.id} by ${principalOf(c).userId}`)
      return json(c, 200, {
        object: "sender_release",
        user_id: user.id,
        changed: result.released,
        requeued: result.requeued,
      })
    },
  ),

  /**
   * Discards what a hold is keeping, without bounces. Refused unless held, so
   * it cannot be used to throw away a healthy account's queue.
   */
  postR(
    "/api/senders/:user_id/purge",
    { params: userParam, before: guarded, assigns: {} as never },
    async (c) => {
      const user = await accountOf(c.params.user_id)
      if (!user.send_held_at)
        throw invalidParameter("Only a paused account's mail can be discarded.")
      const rows = await purgeHeld(user.id)
      for (const row of rows) {
        if (row.email_id) {
          await afterFailed(row, 550, row.last_error ?? "Discarded.", { local: true }).catch(
            () => {},
          )
        }
      }
      for (const key of new Set(rows.map((r) => r.storage_key))) await releaseInline(key)
      console.log(
        `[corsair] ${rows.length} held messages discarded for ${user.id} by ${principalOf(c).userId}`,
      )
      return json(c, 200, { object: "sender_purge", user_id: user.id, discarded: rows.length })
    },
  ),

  /**
   * Chooses the address an account sends from. Null hands the choice back to
   * the automatic rule; "default" pins it to the main address even while new.
   */
  postR(
    "/api/senders/:user_id/pool",
    {
      params: userParam,
      body: z.object({ pool: z.string().max(40).nullable() }),
      before: guarded,
      assigns: {} as never,
    },
    async (c) => {
      const user = await accountOf(c.params.user_id)
      if (c.body.pool !== null && !poolNames().includes(c.body.pool)) {
        throw invalidParameter(`Unknown pool. Configured: ${poolNames().join(", ")}.`)
      }
      await setPool(user.id, c.body.pool)
      const updated = await accountOf(user.id)
      return json(c, 200, {
        object: "sender_pool",
        user_id: user.id,
        pool: updated.send_pool,
        sending_from: poolNameFor(updated),
      })
    },
  ),
]
