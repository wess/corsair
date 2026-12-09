import { from } from "@wess/atlas/db/query"
import { createAddress, ROLE_ACCOUNTS } from "../addresses/index.ts"
import { hashPassword } from "../auth/index.ts"
import { config } from "../config/index.ts"
import { db } from "../db/index.ts"
import { conflict, invalidParameter, notFound, rateLimitExceeded } from "../errors/index.ts"
import { referralCode } from "../ids/index.ts"
import { type Address, type Domain, domains, type Plan, plans, type User } from "../schema/index.ts"

/**
 * Free mailboxes on a shared domain: anyone may claim `name@<domain>` on a
 * domain whose `open_signup` is on, and each claim is its own account.
 *
 * The mailbox is linked to that account (`addresses.user_id`) like an owner's
 * own mailbox, so one password opens the panel, the webmail and every
 * protocol. What makes it work on a domain somebody else owns is that the
 * mailbox's account, not the domain's, is the one that pays: storage, daily
 * limits, sending holds, delivery stats, the mail log and webhooks all follow
 * `accountOf` in src/addresses. The domain's owner keeps the domain and can
 * remove a mailbox; it does not see the mailbox's mail in its own usage.
 *
 * What stops this being a spam cannon, in order:
 * - the free plan (`FREE_PLAN`), which sets storage and a small daily send cap;
 * - the new-account ramp and automatic holds in src/senders, which apply to
 *   these accounts like any other;
 * - the isolation pool, which a shared-domain account sends from for good;
 * - `mayUseSender`, which holds a shared mailbox to its own address;
 * - signups per client address and per day, below.
 */

/**
 * Names nobody may claim. Role addresses receivers and RFCs expect to reach
 * the operator, the addresses this server itself sends from, and names that
 * would read as the service speaking.
 */
export const RESERVED: ReadonlySet<string> = new Set([
  ...ROLE_ACCOUNTS,
  "admin",
  "administrator",
  "billing",
  "bounce",
  "bounces",
  "dmarc",
  "dmarc-reports",
  "fbl",
  "help",
  "hostmaster",
  "info",
  "legal",
  "mailer-daemon",
  "mta-sts",
  "no-reply",
  "noreply",
  "noreply-reports",
  "official",
  "owner",
  "privacy",
  "root",
  "security",
  "staff",
  "support",
  "system",
  "team",
  "tlsrpt",
  "webmaster",
  "www",
])

// Three to thirty-two characters, starting and ending with a letter or digit.
// Narrower than what a domain owner may create: no `+` (subaddressing is the
// holder's, not part of the name), and no names short enough to be worth
// squatting in bulk.
const CLAIMABLE = /^[a-z0-9](?:[a-z0-9._-]{1,30})[a-z0-9]$/

/** The local part a claim would get, or the reason it cannot have it. */
export const checkLocalPart = (
  input: string,
): { ok: true; localPart: string } | { ok: false; reason: string } => {
  const localPart = input.trim().toLowerCase()
  if (!CLAIMABLE.test(localPart) || /[._-]{2}/.test(localPart)) {
    return {
      ok: false,
      reason:
        "Use 3 to 32 letters, numbers, dots, dashes or underscores, starting and ending with a letter or number.",
    }
  }
  if (RESERVED.has(localPart)) return { ok: false, reason: "That name is reserved." }
  return { ok: true, localPart }
}

/** The plan a new address is on, or null when no plan has the FREE_PLAN key. */
export const freePlan = (): Promise<Plan | null> =>
  db().one<Plan>(from(plans).where((q) => q("key").equals(config.mailboxes.freePlan)))

/** Domains open for signup, by name. */
export const openDomains = (): Promise<Pick<Domain, "id" | "name">[]> =>
  db().all<Pick<Domain, "id" | "name">>({
    text: `SELECT id, name FROM domains WHERE open_signup AND status = 'active' ORDER BY name`,
    values: [],
  })

const openDomain = async (name: string): Promise<Domain> => {
  const domain = await db().one<Domain>(
    from(domains).where((q) => [
      q("name").equals(name.trim().toLowerCase()),
      q("open_signup").equals(true),
      q("status").equals("active"),
    ]),
  )
  if (!domain) throw notFound("Addresses are not offered on that domain.")
  return domain
}

/**
 * Whether `local@domain` could be claimed right now. Says no for a name an
 * account already signs in with, as well as for a mailbox, since the claim
 * would collide with either.
 */
export const availability = async (
  local: string,
  domainName: string,
): Promise<{ available: boolean; reason?: string }> => {
  const domain = await openDomain(domainName)
  const checked = checkLocalPart(local)
  if (!checked.ok) return { available: false, reason: checked.reason }
  const taken = await db().one<{ id: string }>({
    text: `SELECT id FROM addresses WHERE domain_id = $1 AND local_part = $2
           UNION ALL
           SELECT id FROM users WHERE email = $3
           LIMIT 1`,
    values: [domain.id, checked.localPart, `${checked.localPart}@${domain.name}`],
  })
  return taken ? { available: false, reason: "That address is taken." } : { available: true }
}

/**
 * Refuses a signup past either daily cap. Counted from `users`, so it holds
 * across restarts and across processes; a race between two signups at the cap
 * lets one extra through, which is not worth a lock.
 */
const assertWithinSignupLimits = async (ip: string): Promise<void> => {
  const counts = await db().one<{ ip: string; total: string }>({
    text: `SELECT count(*) FILTER (WHERE signup_ip = $1)::text AS ip,
                  count(*)::text AS total
             FROM users
            WHERE shared_domain_id IS NOT NULL AND created_at > now() - interval '1 day'`,
    values: [ip],
  })
  const { perIpDaily, daily } = config.mailboxes
  if (perIpDaily && Number(counts?.ip ?? 0) >= perIpDaily) {
    throw rateLimitExceeded(3600, perIpDaily)
  }
  if (daily && Number(counts?.total ?? 0) >= daily) {
    throw rateLimitExceeded(3600, daily)
  }
}

export type ClaimInput = {
  localPart: string
  domain: string
  password: string
  name?: string | null
  /** Somewhere else to be told things, and to receive a password reset. */
  recoveryEmail?: string | null
  ip: string
}

/**
 * Creates the account and its mailbox. The account row is written first,
 * because the mailbox is linked to it; if the mailbox then cannot be made (a
 * concurrent claim won the name), the account is removed again rather than
 * left as a login with no mail.
 */
export const claimMailbox = async (
  input: ClaimInput,
): Promise<{ user: User; address: Address }> => {
  const domain = await openDomain(input.domain)
  const checked = checkLocalPart(input.localPart)
  if (!checked.ok) throw invalidParameter(checked.reason)
  const email = `${checked.localPart}@${domain.name}`

  const recovery = input.recoveryEmail?.trim().toLowerCase() || null
  if (recovery && recovery === email) {
    throw invalidParameter("The recovery address must be somewhere other than the new mailbox.")
  }

  const { available, reason } = await availability(checked.localPart, domain.name)
  if (!available) throw conflict(reason ?? "That address is taken.")
  await assertWithinSignupLimits(input.ip)

  const user = await db()
    .one<User>({
      text: `INSERT INTO users (email, password_hash, name, notifications_email, referral_code,
                                shared_domain_id, signup_ip)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
      values: [
        email,
        await hashPassword(input.password),
        input.name?.trim() || null,
        recovery,
        referralCode(),
        domain.id,
        input.ip,
      ],
    })
    .catch((e: { errno?: string; code?: string }) => {
      if ((e.errno ?? e.code) === "23505") throw conflict("That address is taken.")
      throw e
    })
  if (!user) throw conflict("That address is taken.")

  try {
    const { address } = await createAddress({
      domainId: domain.id,
      localPart: checked.localPart,
      type: "standard",
      name: user.name,
      useAccountPassword: true,
      ownerId: user.id,
    })
    if (recovery) {
      await db().execute({
        text: "UPDATE addresses SET recovery_address = $2 WHERE id = $1",
        values: [address.id, recovery],
      })
    }
    return { user, address }
  } catch (e) {
    await db()
      .execute({ text: "DELETE FROM users WHERE id = $1", values: [user.id] })
      .catch(() => {})
    throw e
  }
}

/** The mailbox a shared-domain account holds, or null for any other account. */
export const mailboxOf = async (
  userId: string,
): Promise<{ address: Address; domain: Domain } | null> => {
  const address = await db().one<Address>({
    text: `SELECT a.* FROM users u
             JOIN addresses a ON a.user_id = u.id AND a.domain_id = u.shared_domain_id
            WHERE u.id = $1
            LIMIT 1`,
    values: [userId],
  })
  if (!address) return null
  const domain = await db().one<Domain>(
    from(domains).where((q) => q("id").equals(address.domain_id)),
  )
  return domain ? { address, domain } : null
}
