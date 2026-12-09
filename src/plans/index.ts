import { from } from "@wess/atlas/db/query"
import { config } from "../config/index.ts"
import { db, num } from "../db/index.ts"
import { planRequired, quotaExceeded } from "../errors/index.ts"
import {
  type Plan,
  type PlanFeatures,
  plans,
  type Subscription,
  subscriptions,
  users,
} from "../schema/index.ts"

export type Entitlement = {
  plan: Plan
  subscription: Subscription | null
  storageBytes: number
  dailyIn: number
  dailyOut: number
  features: PlanFeatures
}

const LIVE = ["trialing", "active", "past_due"]

/**
 * What an account is allowed to do right now.
 *
 * An account with no subscription falls back to the trial plan rather than to
 * nothing: a self-hosted instance that never configures billing should still
 * work, and "no row" is exactly the state a fresh install is in.
 */
/**
 * The account that owns this instance is not a customer of it.
 *
 * Whoever installed Corsair is paying for the server; metering them against a
 * plan and asking them to upgrade their own machine is nonsense. The owner gets
 * the most capable plan configured, every feature on, and no billing — resolved
 * here rather than by writing a subscription row, so it cannot drift out of
 * sync and there is no invoice to cancel.
 *
 * `users.is_owner` is claimed inside the signup INSERT and guarded by a partial
 * unique index, so exactly one account can ever hold it.
 */
const ownerEntitlement = async (): Promise<Entitlement | null> => {
  // The best plan on offer, so an operator who has customised the plan table
  // gets their own top tier rather than something hardcoded.
  const best = await db().one<Plan>(
    from(plans)
      .where((q) => q("is_trial").equals(false))
      .orderBy("position", "DESC"),
  )
  if (!best) return null

  return {
    plan: {
      ...best,
      name: `${best.name} (owner)`,
      monthly_cents: 0,
      yearly_cents: 0,
      // Read directly off `entitlement.plan` by the domain and address routes;
      // null is "no cap" in both.
      max_domains: null,
      max_addresses: null,
      storage_bytes: BigInt(Number.MAX_SAFE_INTEGER),
      daily_in: 0,
      daily_out: 0,
    },
    subscription: null,
    // Limits come off entirely: null is "no cap" everywhere this is read, and
    // 0 is "unmetered" for the daily counters.
    storageBytes: Number.MAX_SAFE_INTEGER,
    dailyIn: 0,
    dailyOut: 0,
    features: {
      fallback_domains: true,
      self_service: true,
      custom_filters: true,
      transfers: true,
      ...best.features,
    },
  }
}

export const entitlementOf = async (userId: string): Promise<Entitlement> => {
  const user = await db().one<{ is_owner: boolean; shared_domain_id: string | null }>(
    from(users)
      .select("is_owner", "shared_domain_id")
      .where((q) => q("id").equals(userId)),
  )
  if (user?.is_owner) {
    const owner = await ownerEntitlement()
    if (owner) return owner
  }

  const subscription = await db().one<Subscription>(
    from(subscriptions).where((q) => [q("user_id").equals(userId), q("status").inList(LIVE)]),
  )

  // A free mailbox on a shared domain is on the free plan until it pays, not
  // on a trial that would end. The trial is the fallback when no plan carries
  // that key, so an operator who never made one still gets limits.
  const free =
    !subscription && user?.shared_domain_id
      ? await db().one<Plan>(from(plans).where((q) => q("key").equals(config.mailboxes.freePlan)))
      : null

  const plan = subscription
    ? await db().one<Plan>(from(plans).where((q) => q("id").equals(subscription.plan_id)))
    : (free ??
      (await db().one<Plan>(
        from(plans)
          .where((q) => q("is_trial").equals(true))
          .orderBy("position", "ASC"),
      )))

  if (!plan) {
    // No plans configured at all — an unmetered instance. Everything on, no
    // caps. This is a legitimate way to run a private server.
    const unlimited: Plan = {
      id: "00000000-0000-0000-0000-000000000000",
      key: "unlimited",
      name: "Unlimited",
      storage_bytes: BigInt(Number.MAX_SAFE_INTEGER),
      daily_in: 0,
      daily_out: 0,
      monthly_cents: 0,
      yearly_cents: 0,
      monthly_price_ref: null,
      yearly_price_ref: null,
      max_domains: null,
      max_addresses: null,
      features: {
        fallback_domains: true,
        self_service: true,
        custom_filters: true,
        transfers: true,
      },
      is_trial: false,
      visible: false,
      position: 0,
      created_at: new Date(),
    }
    return {
      plan: unlimited,
      subscription: null,
      storageBytes: Number.MAX_SAFE_INTEGER,
      dailyIn: 0,
      dailyOut: 0,
      features: unlimited.features,
    }
  }

  return {
    plan,
    subscription,
    storageBytes: num(plan.storage_bytes),
    dailyIn: plan.daily_in,
    dailyOut: plan.daily_out,
    features: plan.features ?? {},
  }
}

/** Throws a 402 the panel renders as an upgrade prompt. */
export const requireFeature = (
  entitlement: Entitlement,
  feature: keyof PlanFeatures,
  label: string,
): void => {
  if (!entitlement.features[feature]) throw planRequired(label)
}

// usage

/**
 * The account an address row (`a`, joined to its domain `d`) is charged to:
 * its own account when it has one, the domain's owner otherwise. The SQL twin
 * of `accountOf` in src/addresses.
 */
const ACCOUNT = "coalesce(a.user_id, d.user_id)"

export type Usage = {
  bytesUsed: number
  storageBytes: number
  domains: number
  addresses: number
  sentToday: number
  receivedToday: number
}

/**
 * A single round trip for everything the Overview screen and the delivery
 * limits both need. Written as one statement because the alternative is six,
 * and this runs on every inbound message.
 */
export const usageOf = async (userId: string): Promise<Usage> => {
  const entitlement = await entitlementOf(userId)
  const row = await db().one<{
    bytes_used: string
    domain_count: string
    address_count: string
    sent_today: string
    received_today: string
  }>({
    text: `
      SELECT
        coalesce((SELECT sum(a.bytes_used) FROM addresses a
                  JOIN domains d ON d.id = a.domain_id
                  WHERE ${ACCOUNT} = $1), 0)::text AS bytes_used,
        (SELECT count(*) FROM domains WHERE user_id = $1)::text AS domain_count,
        coalesce((SELECT count(*) FROM addresses a
                  JOIN domains d ON d.id = a.domain_id
                  WHERE ${ACCOUNT} = $1), 0)::text AS address_count,
        (SELECT count(*) FROM mail_log
          WHERE user_id = $1 AND direction = 'outbound'
            AND created_at > now() - interval '1 day')::text AS sent_today,
        (SELECT count(*) FROM mail_log
          WHERE user_id = $1 AND direction = 'inbound' AND status = 'accepted'
            AND created_at > now() - interval '1 day')::text AS received_today
    `,
    values: [userId],
  })

  return {
    bytesUsed: Number(row?.bytes_used ?? 0),
    storageBytes: entitlement.storageBytes,
    domains: Number(row?.domain_count ?? 0),
    addresses: Number(row?.address_count ?? 0),
    sentToday: Number(row?.sent_today ?? 0),
    receivedToday: Number(row?.received_today ?? 0),
  }
}

export const assertStorageAvailable = async (userId: string, incoming: number): Promise<void> => {
  const entitlement = await entitlementOf(userId)
  const row = await db().one<{ bytes_used: string }>({
    text: `SELECT coalesce(sum(a.bytes_used), 0)::text AS bytes_used
             FROM addresses a JOIN domains d ON d.id = a.domain_id
            WHERE ${ACCOUNT} = $1`,
    values: [userId],
  })
  const bytesUsed = Number(row?.bytes_used ?? 0)
  if (bytesUsed + incoming <= entitlement.storageBytes) return
  throw quotaExceeded(
    `This account has used ${formatBytes(bytesUsed)} of its ${formatBytes(entitlement.storageBytes)} of storage.`,
  )
}

/**
 * Daily send and receive caps. A limit of zero means unmetered — that is how
 * the "unlimited" fallback plan above is expressed, and it keeps the check a
 * single comparison rather than a null dance.
 */
export const withinDailyLimit = async (
  userId: string,
  direction: "inbound" | "outbound",
  addressOverride?: number | null,
): Promise<{ ok: boolean; limit: number; used: number }> => {
  const entitlement = await entitlementOf(userId)
  const limit =
    addressOverride ?? (direction === "outbound" ? entitlement.dailyOut : entitlement.dailyIn)
  if (!limit) return { ok: true, limit: 0, used: 0 }

  const row = await db().one<{ count: string }>({
    text: `SELECT count(*)::text AS count FROM mail_log
           WHERE user_id = $1 AND direction = $2 AND created_at > now() - interval '1 day'`,
    values: [userId, direction],
  })
  const used = Number(row?.count ?? 0)
  return { ok: used < limit, limit, used }
}

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}
