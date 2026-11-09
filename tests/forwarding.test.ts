import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { createApiKey, type Permission } from "../src/apikeys/index.ts"
import { db } from "../src/db/index.ts"
import { findMailbox, forwardingFor, setForwarding } from "../src/forwarding/index.ts"
import { buildScript, parseScript, scriptName } from "../src/forwarding/script/index.ts"
import { MAX_TARGETS, normalizeTargets } from "../src/forwarding/targets/index.ts"
import * as mime from "../src/mime/index.ts"
import type { Domain } from "../src/schema/index.ts"
import * as sieve from "../src/sieve/index.ts"
import { handleMessage } from "../src/smtp/inbound/index.ts"
import type { Envelope } from "../src/smtp/session/index.ts"
import { spamHeaders } from "../src/smtp/spam/index.ts"

/**
 * The forwarding API against a real database.
 *
 * The boundaries carry the weight: a forwarding key cannot send and a sending
 * key cannot forward, a key sees only its own account's mailboxes (and only its
 * domain, when scoped), and the generated script never forwards spam and never
 * replaces a filter the owner wrote.
 *
 * Needs `bun run db:up && bun run migrate`.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `fwd-${suffix}.invalid`
const otherZone = `fwd2-${suffix}.invalid`
const strangerZone = `fwdx-${suffix}.invalid`
const app = buildFetch(null)

let userId = ""
let strangerId = ""
let domain: Domain
let other: Domain
let mailboxId = ""
let otherMailboxId = ""
let aliasId = ""
let strangerMailboxId = ""
const keys: Record<string, string> = {}

const makeUser = async (label: string): Promise<string> =>
  (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Forwarding', $2) RETURNING id`,
    values: [`${label}-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  }))!.id

const makeDomain = async (owner: string, name: string): Promise<Domain> =>
  (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=fwd', 'active') RETURNING *`,
    values: [owner, name],
  }))!

const mailbox = async (d: Domain, local: string): Promise<string> =>
  (
    await createAddress({
      domainId: d.id,
      localPart: local,
      type: "standard",
      password: "correct horse battery staple",
    })
  ).address.id

const key = async (owner: string, permission: Permission, domainId: string | null = null) =>
  (await createApiKey({ userId: owner, name: permission, permission, domainId })).token

// Paced under the account's 10-a-second limit, which these keys share; the
// last test spends it on purpose.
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

const put = (id: string, token: string | null, body: unknown) =>
  call(`/api/forwarding/${id}`, token, { method: "PUT", body: JSON.stringify(body) })

const mine = async (id: string) => (await findMailbox(id))!

beforeAll(async () => {
  userId = await makeUser("fwd")
  strangerId = await makeUser("fwdx")
  domain = await makeDomain(userId, zone)
  other = await makeDomain(userId, otherZone)
  const strangerDomain = await makeDomain(strangerId, strangerZone)

  mailboxId = await mailbox(domain, "kin")
  otherMailboxId = await mailbox(other, "kin")
  strangerMailboxId = await mailbox(strangerDomain, "kin")
  aliasId = (
    await createAddress({
      domainId: domain.id,
      localPart: "alias",
      type: "alias",
      destinations: ["someone@far.invalid"],
    })
  ).address.id

  keys.forwarding = await key(userId, "forwarding_access")
  keys.scoped = await key(userId, "forwarding_access", domain.id)
  keys.sending = await key(userId, "sending_access")
  keys.full = await key(userId, "full_access")
  keys.stranger = await key(strangerId, "forwarding_access")
})

afterAll(async () => {
  for (const d of [zone, otherZone, strangerZone]) {
    await db().execute({
      text: "DELETE FROM deliveries WHERE domain_id IN (SELECT id FROM domains WHERE name = $1)",
      values: [d],
    })
  }
  await db().execute({
    text: "DELETE FROM mail_log WHERE user_id = ANY(SELECT jsonb_array_elements_text($1::jsonb)::uuid)",
    values: [[userId, strangerId]],
  })
  await db().execute({
    text: "DELETE FROM users WHERE id = ANY(SELECT jsonb_array_elements_text($1::jsonb)::uuid)",
    values: [[userId, strangerId]],
  })
})

describe("permissions", () => {
  test("a forwarding key cannot send", async () => {
    const res = await call("/api/emails", keys.forwarding!, {
      method: "POST",
      body: JSON.stringify({ from: `kin@${zone}`, to: "x@far.invalid", subject: "s", text: "t" }),
    })
    expect(res.status).toBe(401)
    expect((await res.json()).name).toBe("restricted_api_key")

    const batch = await call("/api/emails/batch", keys.forwarding!, {
      method: "POST",
      body: JSON.stringify([{ from: `kin@${zone}`, to: "x@far.invalid", subject: "s", text: "t" }]),
    })
    expect(batch.status).toBe(401)
    expect((await call("/api/emails", keys.forwarding!)).status).toBe(401)
  })

  test("sending and full access keys cannot forward", async () => {
    for (const token of [keys.sending!, keys.full!]) {
      expect((await call(`/api/forwarding/${mailboxId}`, token)).status).toBe(401)
      expect((await put(mailboxId, token, { targets: ["a@far.example"] })).status).toBe(401)
    }
    expect((await forwardingFor(await mine(mailboxId))).targets).toEqual([])
  })

  test("no key, or a bad one, is refused", async () => {
    expect((await call(`/api/forwarding/${mailboxId}`, null)).status).toBe(401)
    expect((await call(`/api/forwarding/${mailboxId}`, "cs_nope")).status).toBe(403)
  })

  test("only a sending or forwarding key may be scoped to a domain", async () => {
    await expect(
      db().execute({
        text: `INSERT INTO api_keys (user_id, domain_id, name, permission, token_hash, token_prefix)
               VALUES ($1, $2, 'bad', 'full_access', $3, 'cs_bad')`,
        values: [userId, domain.id, `hash-${suffix}`],
      }),
    ).rejects.toThrow()
  })
})

describe("visibility", () => {
  test("another account's mailbox is a 404", async () => {
    expect((await call(`/api/forwarding/${strangerMailboxId}`, keys.forwarding!)).status).toBe(404)
    expect((await call(`/api/forwarding/${mailboxId}`, keys.stranger!)).status).toBe(404)
    expect((await put(mailboxId, keys.stranger!, { targets: ["a@far.example"] })).status).toBe(404)
  })

  test("a domain-scoped key sees only its domain", async () => {
    expect((await call(`/api/forwarding/${mailboxId}`, keys.scoped!)).status).toBe(200)
    expect((await call(`/api/forwarding/${otherMailboxId}`, keys.scoped!)).status).toBe(404)
    expect((await call(`/api/forwarding/${otherMailboxId}`, keys.forwarding!)).status).toBe(200)
  })

  test("an unknown id is the same 404", async () => {
    const res = await call(`/api/forwarding/${crypto.randomUUID()}`, keys.forwarding!)
    expect(res.status).toBe(404)
  })

  test("an alias is refused", async () => {
    expect((await call(`/api/forwarding/${aliasId}`, keys.forwarding!)).status).toBe(400)
  })
})

describe("targets", () => {
  test("are trimmed, lowercased, and deduplicated", () => {
    expect(normalizeTargets([" A@X.example ", "a@x.example", "b@y.example"])).toEqual([
      "a@x.example",
      "b@y.example",
    ])
  })

  test("refuse anything that is not a plain address", () => {
    for (const bad of [
      "nope",
      'a"b@x.example',
      "a\\b@x.example",
      "a b@x.example",
      "a@x.example\r\nkeep",
      "a@[127.0.0.1]",
      "a@localhost",
      "<a@x.example>",
    ]) {
      expect(() => normalizeTargets([bad])).toThrow()
    }
  })

  test(`at most ${MAX_TARGETS}`, async () => {
    const many = Array.from({ length: MAX_TARGETS + 1 }, (_, i) => `t${i}@far.example`)
    expect(() => normalizeTargets(many)).toThrow()
    expect((await put(mailboxId, keys.forwarding!, { targets: many })).status).toBe(400)
    expect(normalizeTargets(many.slice(0, MAX_TARGETS))).toHaveLength(MAX_TARGETS)
  })

  test("a mailbox cannot forward to itself, tagged or not", async () => {
    for (const self of [`kin@${zone}`, `KIN@${zone}`, `kin+tag@${zone}`]) {
      const res = await put(mailboxId, keys.forwarding!, { targets: [self] })
      expect(res.status).toBe(400)
      expect((await res.json()).message).toContain("itself")
    }
  })

  test("nor to anything else hosted here", async () => {
    for (const local of [`alias@${zone}`, `kin@${otherZone}`, `kin@${strangerZone}`]) {
      expect((await put(mailboxId, keys.forwarding!, { targets: [local] })).status).toBe(400)
    }
    expect((await forwardingFor(await mine(mailboxId))).targets).toEqual([])
  })
})

describe("the script", () => {
  const script = buildScript(["a@x.example", "b@y.example"], true)

  const decide = (source: string, spam: boolean, extra = "") => {
    const raw = [
      spamHeaders({ score: spam ? 99 : 0, reasons: [] }),
      extra,
      "From: Sender <sender@far.invalid>",
      `To: <kin@${zone}>`,
      "Subject: hello",
      "",
      "body",
      "",
    ]
      .filter(Boolean)
      .join("\r\n")
    return sieve.run(source, {
      message: mime.parseMessage(mime.normalizeEol(raw)),
      size: raw.length,
      envelopeFrom: "sender@far.invalid",
      envelopeTo: `kin@${zone}`,
    })
  }

  test("compiles and reads back what it wrote", () => {
    expect(sieve.compile(script).ok).toBe(true)
    expect(parseScript(script)).toEqual({ targets: ["a@x.example", "b@y.example"], keepCopy: true })
    expect(parseScript(buildScript(["a@x.example"], false))).toEqual({
      targets: ["a@x.example"],
      keepCopy: false,
    })
  })

  test("clean mail is redirected to every target and kept", () => {
    const result = decide(script, false)
    expect(result.redirect).toEqual(["a@x.example", "b@y.example"])
    expect(result.keep).toBe(true)
  })

  test("without keep_copy, clean mail is only redirected", () => {
    const result = decide(buildScript(["a@x.example"], false), false)
    expect(result.redirect).toEqual(["a@x.example"])
    expect(result.keep).toBe(false)
  })

  test("spam is kept and never redirected, even without keep_copy", () => {
    for (const s of [script, buildScript(["a@x.example"], false)]) {
      const result = decide(s, true)
      expect(result.redirect).toEqual([])
      expect(result.keep).toBe(true)
    }
  })

  test("a sender's own X-Spam-Status: No does not hide ours", () => {
    const result = decide(script, true, "X-Spam-Status: No, score=0 required=5")
    expect(result.redirect).toEqual([])
  })
})

describe("setting it", () => {
  test("PUT then GET round-trips, and the script is the owner's, active on the mailbox", async () => {
    const res = await put(mailboxId, keys.forwarding!, {
      targets: ["A@X.example", "b@y.example", "a@x.example"],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      object: "forwarding",
      address_id: mailboxId,
      address: `kin@${zone}`,
      targets: ["a@x.example", "b@y.example"],
      keep_copy: true,
    })

    const read = await (await call(`/api/forwarding/${mailboxId}`, keys.scoped!)).json()
    expect(read).toEqual(body)

    const filter = await db().one<{ id: string; user_id: string; script: string }>({
      text: "SELECT id, user_id, script FROM filters WHERE name = $1",
      values: [scriptName(mailboxId)],
    })
    expect(filter?.user_id).toBe(userId)
    expect((await mine(mailboxId)).filterId).toBe(filter!.id)
  })

  test("a message arriving is copied out and still delivered", async () => {
    const reply = await handleMessage(
      {
        helo: "shop.invalid",
        mailFrom: "noreply@shop.invalid",
        hasSender: true,
        rcptTo: [`kin@${zone}`],
        size: null,
        smtputf8: false,
      } satisfies Envelope,
      [
        "From: Shop <noreply@shop.invalid>",
        `To: <kin@${zone}>`,
        "Subject: Your order",
        `Message-ID: <${Math.random().toString(36).slice(2)}@shop.invalid>`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        "It shipped.",
        "",
      ].join("\r\n"),
      { remoteIp: "203.0.113.9", helo: "shop.invalid" },
    )
    expect(reply.code).toBe(250)

    const queued = await db().all<{ rcpt_to: string }>({
      text: "SELECT rcpt_to FROM deliveries WHERE address_id = $1 ORDER BY rcpt_to",
      values: [mailboxId],
    })
    expect(queued.map((r) => r.rcpt_to)).toEqual(["a@x.example", "b@y.example"])

    const kept = await db().one<{ count: number }>({
      text: "SELECT count(*)::int AS count FROM messages WHERE address_id = $1",
      values: [mailboxId],
    })
    expect(kept?.count).toBe(1)
  })

  test("keep_copy false is stored and read back", async () => {
    const res = await put(mailboxId, keys.forwarding!, {
      targets: ["a@x.example"],
      keep_copy: false,
    })
    expect((await res.json()).keep_copy).toBe(false)
    expect(await forwardingFor(await mine(mailboxId))).toEqual({
      targets: ["a@x.example"],
      keepCopy: false,
    })
  })

  test("an empty list turns it off and removes the script", async () => {
    const res = await put(mailboxId, keys.forwarding!, { targets: [] })
    expect(await res.json()).toMatchObject({ targets: [], keep_copy: true })
    expect((await mine(mailboxId)).filterId).toBeNull()
    const left = await db().one<{ id: string }>({
      text: "SELECT id FROM filters WHERE name = $1",
      values: [scriptName(mailboxId)],
    })
    expect(left).toBeNull()
  })

  test("never replaces a filter the owner chose", async () => {
    const own = await db().one<{ id: string }>({
      text: `INSERT INTO filters (user_id, name, script, size)
             VALUES ($1, 'mine', 'keep;', 5) RETURNING id`,
      values: [userId],
    })
    await db().execute({
      text: "UPDATE addresses SET filter_id = $2 WHERE id = $1",
      values: [otherMailboxId, own!.id],
    })

    const res = await put(otherMailboxId, keys.forwarding!, { targets: ["a@x.example"] })
    expect(res.status).toBe(409)
    expect((await mine(otherMailboxId)).filterId).toBe(own!.id)
    expect((await forwardingFor(await mine(otherMailboxId))).targets).toEqual([])

    // Clearing does not conflict, and leaves the owner's filter alone.
    await setForwarding(await mine(otherMailboxId), [], true)
    expect((await mine(otherMailboxId)).filterId).toBe(own!.id)
  })
})

describe("rate limiting", () => {
  test("shares the account's per-second budget, like the sending API", async () => {
    const burst = await Promise.all(
      Array.from({ length: 30 }, () =>
        app(
          new Request(`http://corsair.test/api/forwarding/${mailboxId}`, {
            headers: { authorization: `Bearer ${keys.forwarding}` },
          }),
        ),
      ),
    )
    expect(burst.some((r) => r.status === 429)).toBe(true)
  })
})
