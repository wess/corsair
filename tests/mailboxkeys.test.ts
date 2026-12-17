import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { administeredDomain } from "../src/access/index.ts"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { createApiKey, type Permission } from "../src/apikeys/index.ts"
import { db } from "../src/db/index.ts"
import type { Domain } from "../src/schema/index.ts"

/**
 * Mailbox keys against a real database.
 *
 * A mailbox_access key runs one domain's mailboxes for a control plane. The
 * boundaries are the point: it reaches its own domain and no other, it cannot
 * send or forward, it never touches an agent mailbox or the owner's own
 * password, and no other key reaches the mailbox routes.
 *
 * Needs `bun run db:up && bun run migrate`.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `mbk-${suffix}.invalid`
const otherZone = `mbk2-${suffix}.invalid`
const strangerZone = `mbkx-${suffix}.invalid`
const app = buildFetch(null)

let userId = ""
let domain: Domain
let other: Domain
let stranger: Domain
let strangerId = ""
let otherMailboxId = ""
let agentId = ""
const keys: Record<string, string> = {}

const makeUser = async (label: string): Promise<string> =>
  (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Mailbox keys', $2) RETURNING id`,
    values: [`${label}-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id

const makeDomain = async (owner: string, name: string): Promise<Domain> =>
  (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=mbk', 'active') RETURNING *`,
    values: [owner, name],
  }))!

const key = async (permission: Permission, domainId: string | null = null) =>
  (await createApiKey({ userId, name: permission, permission, domainId })).token

// Paced under the account's per-second limit, which every key here shares.
const call = async (path: string, token: string | null, init: RequestInit = {}) => {
  await Bun.sleep(110)
  return app(
    new Request(`http://corsair.test${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }),
  )
}

const post = (path: string, token: string, body: unknown) =>
  call(path, token, { method: "POST", body: JSON.stringify(body) })

beforeAll(async () => {
  userId = await makeUser("mbk")
  // A plan of its own with no address cap, so a seeded trial plan's limit is
  // not what these tests measure.
  const plan = (await db().one<{ id: string }>({
    text: `INSERT INTO plans (key, name, storage_bytes, daily_in, daily_out)
           VALUES ($1, 'Mailbox keys', 1000000000, 0, 0) RETURNING id`,
    values: [`mbk-${suffix}`],
  }))!
  await db().execute({
    text: `INSERT INTO subscriptions (user_id, plan_id, status, current_period_end)
           VALUES ($1, $2, 'active', now() + interval '1 year')`,
    values: [userId, plan.id],
  })
  domain = await makeDomain(userId, zone)
  other = await makeDomain(userId, otherZone)
  otherMailboxId = (
    await createAddress({
      domainId: other.id,
      localPart: "kin",
      type: "standard",
      password: "correct horse battery staple",
    })
  ).address.id
  agentId = (await db().one<{ id: string }>({
    text: `INSERT INTO addresses (domain_id, local_part, type) VALUES ($1, 'bot', 'agent') RETURNING id`,
    values: [domain.id],
  }))!.id

  // someone else's domain on the same server, which this account administers
  // as a system admin but does not own
  strangerId = await makeUser("mbkx")
  stranger = await makeDomain(strangerId, strangerZone)
  await db().execute({ text: "UPDATE users SET is_admin = true WHERE id = $1", values: [userId] })

  keys.mailbox = await key("mailbox_access", domain.id)
  keys.owned = await key("mailbox_access")
  keys.forwarding = await key("forwarding_access", domain.id)
  keys.sending = await key("sending_access", domain.id)
  keys.full = await key("full_access")
})

afterAll(async () => {
  for (const id of [userId, strangerId]) {
    await db().execute({ text: "DELETE FROM users WHERE id = $1", values: [id] })
  }
  await db().execute({ text: "DELETE FROM plans WHERE key = $1", values: [`mbk-${suffix}`] })
})

describe("a mailbox key", () => {
  test("says which domains it runs", async () => {
    const one = await (await call("/api/mailbox-key", keys.mailbox!)).json()
    expect(one).toEqual({
      object: "mailbox_key",
      all_owned: false,
      domains: [{ id: domain.id, name: zone, status: "active" }],
    })
    const all = await (await call("/api/mailbox-key", keys.owned!)).json()
    expect(all.all_owned).toBe(true)
    expect(all.domains.map((d: { name: string }) => d.name)).toEqual([zone, otherZone].sort())
    expect((await call("/api/mailbox-key", keys.sending!)).status).toBe(401)
  })

  test("with no domain, runs every domain the account owns and no other", async () => {
    // the account administers the stranger's domain, so a session could reach it
    expect((await administeredDomain(userId, stranger.id)).id).toBe(stranger.id)
    expect((await call(`/api/domains/${other.id}/addresses`, keys.owned!)).status).toBe(200)
    expect((await call(`/api/addresses/${otherMailboxId}`, keys.owned!)).status).toBe(200)
    expect((await call(`/api/domains/${stranger.id}/addresses`, keys.owned!)).status).toBe(404)
    const made = await post(`/api/domains/${stranger.id}/addresses`, keys.owned!, {
      local_part: "nope",
      type: "alias",
      destinations: [`hello@${zone}`],
    })
    expect(made.status).toBe(404)
    expect((await call(`/api/addresses/${agentId}`, keys.owned!)).status).toBe(404)
  })

  test("runs its own domain's mailboxes", async () => {
    const made = await post(`/api/domains/${domain.id}/addresses`, keys.mailbox!, {
      local_part: "hello",
      type: "standard",
      password: "correct horse battery staple",
    })
    expect(made.status).toBe(201)
    const id = (await made.json()).id as string

    const listed = await call(`/api/domains/${domain.id}/addresses`, keys.mailbox!)
    expect(listed.status).toBe(200)
    const names = (await listed.json()).data.map((a: { local_part: string }) => a.local_part)
    expect(names).toContain("hello")
    // The agent mailbox is listed, as it is for the owner; it just cannot be changed.
    expect(names).toContain("bot")

    const alias = await post(`/api/domains/${domain.id}/addresses`, keys.mailbox!, {
      local_part: "info",
      type: "alias",
      destinations: [`hello@${zone}`],
    })
    expect(alias.status).toBe(201)

    const off = await call(`/api/addresses/${id}`, keys.mailbox!, {
      method: "PATCH",
      body: JSON.stringify({ disabled: true }),
    })
    expect(off.status).toBe(200)
    expect((await call(`/api/addresses/${id}`, keys.mailbox!, { method: "DELETE" })).status).toBe(
      200,
    )
  })

  test("reaches no other domain, even the same account's", async () => {
    expect((await call(`/api/domains/${other.id}/addresses`, keys.mailbox!)).status).toBe(404)
    expect((await call(`/api/addresses/${otherMailboxId}`, keys.mailbox!)).status).toBe(404)
    const made = await post(`/api/domains/${other.id}/addresses`, keys.mailbox!, {
      local_part: "nope",
      type: "alias",
      destinations: [`hello@${zone}`],
    })
    expect(made.status).toBe(404)
  })

  test("never touches an agent mailbox or the owner's password", async () => {
    expect((await call(`/api/addresses/${agentId}`, keys.mailbox!)).status).toBe(404)
    expect(
      (await call(`/api/addresses/${agentId}`, keys.mailbox!, { method: "DELETE" })).status,
    ).toBe(404)
    const linked = await post(`/api/domains/${domain.id}/addresses`, keys.mailbox!, {
      local_part: "mine",
      type: "standard",
      use_account_password: true,
    })
    expect(linked.status).toBe(400)
  })

  test("cannot send, forward or reach the rest of the panel", async () => {
    const sent = await post("/api/emails", keys.mailbox!, {
      from: `hello@${zone}`,
      to: "x@far.invalid",
      subject: "s",
      text: "t",
    })
    expect(sent.status).toBe(401)
    expect((await call(`/api/forwarding/${otherMailboxId}`, keys.mailbox!)).status).toBe(401)
    expect((await call(`/api/domains/${domain.id}`, keys.mailbox!)).status).toBe(401)
    expect((await call("/api/api-keys", keys.mailbox!)).status).toBe(401)
  })

  test("is the only key the mailbox routes take", async () => {
    for (const other of [keys.forwarding!, keys.sending!, keys.full!]) {
      const res = await call(`/api/domains/${domain.id}/addresses`, other)
      expect(res.status).toBe(401)
      expect((await res.json()).name).toBe("restricted_api_key")
    }
    expect((await call(`/api/domains/${domain.id}/addresses`, "cs_wrong")).status).toBe(403)
  })
})
