import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { authenticateAddress, issueSession, SESSION_COOKIE } from "../src/auth/index.ts"
import { config } from "../src/config/index.ts"
import { db } from "../src/db/index.ts"
import { checkLocalPart, claimMailbox } from "../src/mailboxes/index.ts"
import { sendFromMailbox } from "../src/mailsend/index.ts"
import { enqueue } from "../src/outbound/index.ts"
import { entitlementOf, usageOf } from "../src/plans/index.ts"
import type { Address, Domain } from "../src/schema/index.ts"
import { hold, release, senderStats, sendRefusal } from "../src/senders/index.ts"
import { mayUseSender } from "../src/smtp/submission/index.ts"

/**
 * Free mailboxes on a shared domain.
 *
 * The properties that matter, each of which fails quietly if lost:
 *
 * - only the operator can open a domain, and a claim on a closed one fails;
 * - the mailbox is its own account: one password, the free plan, its own
 *   storage, its own sending hold, its own delivery figures. Charging any of
 *   it to the domain's owner would hand a stranger the owner's quota and the
 *   owner's exemption from holds;
 * - a shared mailbox sends as itself and nothing else, not as the owner's
 *   other addresses;
 * - reserved names, taken names and over-limit signups are refused.
 *
 * Needs `bun run db:up && bun run migrate`.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const app = buildFetch(null)
const PASSWORD = "correct horse battery staple"
const freeKey = config.mailboxes.freePlan
let madePlan = false

const makeUser = async (label: string, admin = false): Promise<string> =>
  (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code, is_admin, created_at)
           VALUES ($1, 'x', 'Mailboxes', $2, $3, now() - interval '30 days') RETURNING id`,
    values: [`${label}-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12), admin],
  }))!.id

const call = async (path: string, init: RequestInit = {}, userId?: string): Promise<Response> => {
  const headers = new Headers(init.headers)
  headers.set("content-type", "application/json")
  headers.set("x-forwarded-for", `198.51.100.${Math.floor(Math.random() * 250)}`)
  if (userId) headers.set("cookie", `${SESSION_COOKIE}=${(await issueSession(userId)).token}`)
  return app(new Request(`http://localhost${path}`, { ...init, headers }))
}

let operator = ""
let customer = ""
let shared: Domain
let operatorBox: Address
let otherDomain: Domain

beforeAll(async () => {
  operator = await makeUser("operator", true)
  customer = await makeUser("customer")
  shared = (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'v', 'active') RETURNING *`,
    values: [operator, `free-${suffix}.invalid`],
  }))!
  otherDomain = (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'v', 'active') RETURNING *`,
    values: [operator, `own-${suffix}.invalid`],
  }))!
  operatorBox = (
    await createAddress({
      domainId: otherDomain.id,
      localPart: "boss",
      type: "standard",
      password: PASSWORD,
    })
  ).address
  // The plan FREE_PLAN names, made here only if the database has none.
  madePlan =
    (
      await db().all({
        text: `INSERT INTO plans (key, name, storage_bytes, daily_in, daily_out, max_domains, max_addresses, visible, position)
             VALUES ($1, 'Free', 1073741824, 500, 25, 0, 1, false, -1)
             ON CONFLICT (key) DO NOTHING RETURNING id`,
        values: [freeKey],
      })
    ).length > 0
})

afterAll(async () => {
  await db().execute({
    text: "DELETE FROM deliveries WHERE domain_id IN ($1, $2)",
    values: [shared.id, otherDomain.id],
  })
  await db().execute({
    text: "UPDATE domains SET open_signup = false WHERE id = $1",
    values: [shared.id],
  })
  // Out of the daily signup count, so repeated runs do not reach the cap.
  await db().execute({
    text: "UPDATE users SET shared_domain_id = NULL WHERE shared_domain_id = $1",
    values: [shared.id],
  })
  if (madePlan) await db().execute({ text: "DELETE FROM plans WHERE key = $1", values: [freeKey] })
})

describe("names", () => {
  test("a claimable name is plain, and not too short", () => {
    expect(checkLocalPart("Jane.Doe")).toEqual({ ok: true, localPart: "jane.doe" })
    expect(checkLocalPart("jd").ok).toBe(false)
    expect(checkLocalPart("jane+news").ok).toBe(false)
    expect(checkLocalPart(".jane").ok).toBe(false)
    expect(checkLocalPart("jane..doe").ok).toBe(false)
    expect(checkLocalPart("x".repeat(33)).ok).toBe(false)
  })

  test("role and service names are reserved", () => {
    for (const name of ["postmaster", "abuse", "admin", "noreply", "fbl", "support"]) {
      expect(checkLocalPart(name)).toEqual({ ok: false, reason: "That name is reserved." })
    }
  })
})

describe("opening a domain", () => {
  test("a closed domain offers nothing", async () => {
    await expect(
      claimMailbox({
        localPart: "early",
        domain: shared.name,
        password: PASSWORD,
        ip: "203.0.113.1",
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  test("only the operator can open one", async () => {
    // The customer owns their own domain and still may not turn it into a free
    // mail service on this server's IP.
    const theirs = (await db().one<Domain>({
      text: `INSERT INTO domains (user_id, name, verification_token, status)
             VALUES ($1, $2, 'v', 'active') RETURNING *`,
      values: [customer, `cust-${suffix}.invalid`],
    }))!
    const refused = await call(
      `/api/domains/${theirs.id}`,
      { method: "PATCH", body: JSON.stringify({ open_signup: true }) },
      customer,
    )
    expect(refused.status).toBe(403)

    const opened = await call(
      `/api/domains/${shared.id}`,
      { method: "PATCH", body: JSON.stringify({ open_signup: true }) },
      operator,
    )
    expect(opened.status).toBe(200)
    expect((await opened.json()).open_signup).toBe(true)

    const listed = await (await call("/api/mailboxes/domains")).json()
    expect(listed.data.map((d: { name: string }) => d.name)).toContain(shared.name)
  })
})

let member = ""
let memberBox: Address

describe("claiming", () => {
  test("creates an account that signs in with one password everywhere", async () => {
    const res = await call("/api/mailboxes", {
      method: "POST",
      body: JSON.stringify({
        local_part: "Jane.Doe",
        domain: shared.name,
        password: PASSWORD,
        name: "Jane",
        recovery_email: "jane@example.invalid",
      }),
    })
    expect(res.status).toBe(201)
    expect(res.headers.get("set-cookie")).toContain(SESSION_COOKIE)
    const body = await res.json()
    expect(body.email).toBe(`jane.doe@${shared.name}`)
    expect(body.shared_mailbox).toBe(true)
    expect(body.notifications_email).toBe("jane@example.invalid")
    member = body.id

    const identity = await authenticateAddress(
      `jane.doe@${shared.name}`,
      PASSWORD,
      undefined,
      "imap",
    )
    expect(identity?.address.user_id).toBe(member)
    memberBox = identity!.address
  })

  test("a taken, reserved or bot-filled claim is refused", async () => {
    const again = await call("/api/mailboxes", {
      method: "POST",
      body: JSON.stringify({ local_part: "jane.doe", domain: shared.name, password: PASSWORD }),
    })
    expect(again.status).toBe(409)

    const reserved = await call("/api/mailboxes", {
      method: "POST",
      body: JSON.stringify({ local_part: "postmaster", domain: shared.name, password: PASSWORD }),
    })
    expect(reserved.status).toBe(400)

    const bot = await call("/api/mailboxes", {
      method: "POST",
      body: JSON.stringify({
        local_part: "robot",
        domain: shared.name,
        password: PASSWORD,
        website: "http://spam.example",
      }),
    })
    expect(bot.status).toBe(404)
  })

  test("whether a name is free can be asked first", async () => {
    // Every test request shares one client address, and these routes allow it
    // five a second.
    await Bun.sleep(1100)
    const taken = await (
      await call(`/api/mailboxes/available?local=jane.doe&domain=${shared.name}`)
    ).json()
    expect(taken.available).toBe(false)
    const free = await (
      await call(`/api/mailboxes/available?local=someone.new&domain=${shared.name}`)
    ).json()
    expect(free.available).toBe(true)
  })

  test("signups from one address stop at the daily cap", async () => {
    const ip = `2001:db8::${suffix}`
    const cap = config.mailboxes.perIpDaily
    for (let i = 0; i < cap; i++) {
      await claimMailbox({
        localPart: `cap-${i}-${suffix}`,
        domain: shared.name,
        password: PASSWORD,
        ip,
      })
    }
    await expect(
      claimMailbox({ localPart: `cap-x-${suffix}`, domain: shared.name, password: PASSWORD, ip }),
    ).rejects.toMatchObject({ status: 429 })
  })
})

describe("the mailbox is its own account", () => {
  test("it is on the free plan, not the trial and not the owner's", async () => {
    const entitlement = await entitlementOf(member)
    expect(entitlement.plan.key).toBe(freeKey)
    expect(entitlement.dailyOut).toBe(25)

    const res = await call("/api/mailbox", {}, member)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.address).toBe(`jane.doe@${shared.name}`)
    expect(body.plan.key).toBe(freeKey)

    expect((await call("/api/mailbox", {}, customer)).status).toBe(403)
  })

  test("its storage is its own and not the domain owner's", async () => {
    await db().execute({
      text: "UPDATE addresses SET bytes_used = 7777 WHERE id = $1",
      values: [memberBox.id],
    })
    expect((await usageOf(member)).bytesUsed).toBe(7777)
    expect((await usageOf(member)).addresses).toBe(1)
    const owner = await usageOf(operator)
    // The operator's own mailbox counts; the member's does not.
    expect(owner.addresses).toBe(1)
    expect(owner.bytesUsed).toBe(0)
  })

  test("it sends as itself and never as the owner's other addresses", async () => {
    const identity = (await authenticateAddress(
      `jane.doe@${shared.name}`,
      PASSWORD,
      undefined,
      "smtp",
    ))!
    expect(await mayUseSender(identity, `jane.doe@${shared.name}`)).toBe(true)
    expect(await mayUseSender(identity, `boss@${otherDomain.name}`)).toBe(false)
    expect(await mayUseSender(identity, `cap-0-${suffix}@${shared.name}`)).toBe(false)

    // The owner keeps the rule it always had for its own mailboxes.
    const boss = (await authenticateAddress(
      `boss@${otherDomain.name}`,
      PASSWORD,
      undefined,
      "smtp",
    ))!
    expect(boss.address.id).toBe(operatorBox.id)
  })

  test("a hold on it pauses its mail and nobody else's on the domain", async () => {
    const [mine] = await enqueue({
      raw: "Subject: member\r\n\r\nhi\r\n",
      mailFrom: `jane.doe@${shared.name}`,
      recipients: ["one@example.invalid"],
      domainId: shared.id,
      addressId: memberBox.id,
    })
    const [owners] = await enqueue({
      raw: "Subject: owner\r\n\r\nhi\r\n",
      mailFrom: `boss@${otherDomain.name}`,
      recipients: ["two@example.invalid"],
      domainId: otherDomain.id,
      addressId: operatorBox.id,
    })

    expect(await hold(member, "manual", "Testing.")).toBe(true)
    const status = async (id: string) =>
      (await db().one<{ status: string }>({
        text: "SELECT status FROM deliveries WHERE id = $1",
        values: [id],
      }))!.status
    expect(await status(mine!.id)).toBe("held")
    expect(await status(owners!.id)).toBe("queued")

    expect((await sendRefusal(member))?.kind).toBe("held")
    expect(await sendRefusal(operator)).toBeNull()
    await expect(
      sendFromMailbox({
        address: memberBox,
        domain: shared,
        to: ["x@example.invalid"],
        subject: "s",
        text: "t",
      }),
    ).rejects.toMatchObject({ status: 403 })

    await release(member)
    expect(await status(mine!.id)).toBe("queued")
  })

  test("its delivery figures are charged to it", async () => {
    await db().execute({
      text: `INSERT INTO deliveries (domain_id, address_id, mail_from, rcpt_to, status, last_code, last_error)
             VALUES ($1, $2, $3, 'gone@example.invalid', 'failed', 550, '550 5.1.1 no such user')`,
      values: [shared.id, memberBox.id, `jane.doe@${shared.name}`],
    })
    const since = new Date(Date.now() - 60_000)
    const figures = await senderStats(since)
    expect(figures.get(member)?.bounced).toBe(1)
    expect(figures.get(operator)?.bounced ?? 0).toBe(0)
  })
})
