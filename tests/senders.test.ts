import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { issueSession, SESSION_COOKIE } from "../src/auth/index.ts"
import { db } from "../src/db/index.ts"
import { sendFromMailbox } from "../src/mailsend/index.ts"
import { enqueue, messageIdOf } from "../src/outbound/index.ts"
import type { Address, Domain } from "../src/schema/index.ts"
import {
  applyFeedback,
  checkSenders,
  hold,
  isFblAddress,
  isRefusal,
  parsePools,
  poolNameFor,
  rampLimit,
  release,
  type SenderStats,
  sendRefusal,
  verdict,
} from "../src/senders/index.ts"
import { sendMessage } from "../src/smtp/client/index.ts"
import { drain } from "../src/smtp/index.ts"

/**
 * Pausing an account's outbound mail.
 *
 * The properties that matter, each of which fails quietly if lost:
 *
 * - a held account cannot start a send on any path, and the queue does not
 *   deliver what it already queued, including rows that arrive after the hold;
 * - held mail is kept, not discarded, and goes out on release;
 * - a release is not undone by the next check reading the same numbers;
 * - the instance owner and administrators are never held automatically;
 * - only a server administrator can see or change any of it.
 *
 * Needs `bun run db:up && bun run migrate`.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const app = buildFetch(null)

const stats = (s: Partial<SenderStats>): SenderStats => ({
  finished: 0,
  sent: 0,
  bounced: 0,
  refused: 0,
  complaints: 0,
  deferred: 0,
  ...s,
})

describe("thresholds", () => {
  test("nothing is decided below the volume floor", () => {
    expect(verdict(stats({ finished: 10, bounced: 9 }))).toBeNull()
  })

  test("a high hard-bounce rate holds", () => {
    expect(verdict(stats({ finished: 100, sent: 85, bounced: 15 }))?.reason).toBe("bounces")
    expect(verdict(stats({ finished: 100, sent: 95, bounced: 5 }))).toBeNull()
  })

  test("refusals as spam hold", () => {
    expect(verdict(stats({ finished: 100, refused: 6 }))?.reason).toBe("refusals")
  })

  test("complaints need both a count and a rate", () => {
    // Three complaints in twenty thousand is a healthy sender.
    expect(verdict(stats({ finished: 20_000, complaints: 3 }))).toBeNull()
    expect(verdict(stats({ finished: 200, complaints: 3 }))?.reason).toBe("complaints")
    // Enough complaints count below the volume floor.
    expect(verdict(stats({ finished: 5, complaints: 3 }))?.reason).toBe("complaints")
    expect(verdict(stats({ finished: 200, complaints: 2 }))).toBeNull()
  })

  test("a refusal is about the mail, not the address", () => {
    expect(isRefusal(550, "550 5.7.1 Message rejected as spam")).toBe(true)
    expect(isRefusal(554, "554 Message blocked due to content policy")).toBe(true)
    expect(
      isRefusal(550, "550 5.1.1 The email account that you tried to reach does not exist"),
    ).toBe(false)
    expect(isRefusal(451, "451 spam suspected, try later")).toBe(false)
    expect(isRefusal(552, "552 Mailbox full")).toBe(false)
  })

  test("new accounts ramp; the owner and administrators do not", () => {
    const now = new Date("2026-12-09T00:00:00Z")
    const young = new Date("2026-12-07T00:00:00Z")
    const old = new Date("2026-11-01T00:00:00Z")
    expect(rampLimit({ created_at: young, is_owner: false, is_admin: false }, now)).toBe(100)
    expect(rampLimit({ created_at: old, is_owner: false, is_admin: false }, now)).toBeNull()
    expect(rampLimit({ created_at: young, is_owner: true, is_admin: false }, now)).toBeNull()
    expect(rampLimit({ created_at: young, is_owner: false, is_admin: true }, now)).toBeNull()
  })
})

const makeUser = async (label: string, admin = false): Promise<string> =>
  (await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code, is_admin, created_at)
           VALUES ($1, 'x', 'Senders', $2, $3, now() - interval '30 days') RETURNING id`,
    values: [`${label}-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12), admin],
  }))!.id

const makeDomain = async (owner: string, name: string): Promise<Domain> =>
  (await db().one<Domain>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=snd', 'active') RETURNING *`,
    values: [owner, name],
  }))!

const statusOf = async (id: string): Promise<string> =>
  (await db().one<{ status: string }>({
    text: "SELECT status FROM deliveries WHERE id = $1",
    values: [id],
  }))!.status

/** Rows that already reached an outcome, backdated to `minutesAgo`. */
const finished = async (
  domain: Domain,
  n: number,
  status: "sent" | "failed",
  error: string | null,
  minutesAgo = 0,
) => {
  for (let i = 0; i < n; i++) {
    await db().execute({
      text: `INSERT INTO deliveries (domain_id, mail_from, rcpt_to, status, last_code, last_error, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, now() - ($7 || ' minutes')::interval)`,
      values: [
        domain.id,
        `out@${domain.name}`,
        `r${i}-${status}@example.invalid`,
        status,
        status === "failed" ? 550 : 250,
        error,
        String(minutesAgo),
      ],
    })
  }
}

let sender = ""
let admin = ""
let bystander = ""
let domain: Domain
let address: Address

beforeAll(async () => {
  sender = await makeUser("sender")
  admin = await makeUser("admin", true)
  bystander = await makeUser("bystander")
  domain = await makeDomain(sender, `snd-${suffix}.invalid`)
  address = (
    await createAddress({
      domainId: domain.id,
      localPart: "out",
      type: "standard",
      password: "correct horse battery staple",
    })
  ).address
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM deliveries WHERE domain_id = $1", values: [domain.id] })
})

describe("a hold", () => {
  test("refuses every send and keeps what was queued", async () => {
    const [queued] = await enqueue({
      raw: "Subject: queued before\r\n\r\nhi\r\n",
      mailFrom: `out@${domain.name}`,
      recipients: ["before@example.invalid"],
      domainId: domain.id,
      addressId: address.id,
    })

    expect(await hold(sender, "manual", "Testing.")).toBe(true)
    expect(await hold(sender, "manual", "Again.")).toBe(false)
    expect(await statusOf(queued!.id)).toBe("held")

    expect((await sendRefusal(sender))?.kind).toBe("held")
    await expect(
      sendFromMailbox({ address, domain, to: ["x@example.invalid"], subject: "s", text: "t" }),
    ).rejects.toMatchObject({ status: 403 })
  })

  test("the queue does not deliver a row that arrived after the hold", async () => {
    // A forward or a Sieve redirect queues without passing a send gate.
    const [late] = await enqueue({
      raw: "Subject: queued after\r\n\r\nhi\r\n",
      mailFrom: `out@${domain.name}`,
      recipients: ["after@example.invalid"],
      domainId: domain.id,
    })
    await drain(500)
    expect(await statusOf(late!.id)).toBe("queued")
  })

  test("release puts held mail back in the queue", async () => {
    const result = await release(sender)
    expect(result.released).toBe(true)
    expect(result.requeued).toBeGreaterThan(0)
    expect(await sendRefusal(sender)).toBeNull()
    const rows = await db().all<{ status: string }>({
      text: "SELECT status FROM deliveries WHERE domain_id = $1 AND status = 'held'",
      values: [domain.id],
    })
    expect(rows.length).toBe(0)
    await db().execute({ text: "DELETE FROM deliveries WHERE domain_id = $1", values: [domain.id] })
  })
})

describe("the automatic check", () => {
  test("holds an account mailing addresses that do not exist", async () => {
    await finished(domain, 20, "sent", null)
    await finished(
      domain,
      10,
      "failed",
      "550 5.1.1 <x@example.invalid>: Recipient address rejected: User unknown",
    )

    const heldNow = await checkSenders()
    expect(heldNow).toContain(sender)
    const user = await db().one<{ send_hold_reason: string }>({
      text: "SELECT send_hold_reason FROM users WHERE id = $1",
      values: [sender],
    })
    expect(user?.send_hold_reason).toBe("bounces")
  })

  test("a release is not undone by the numbers that caused the hold", async () => {
    await release(sender)
    expect(await checkSenders()).not.toContain(sender)
  })

  test("an administrator is never held automatically", async () => {
    const own = await makeDomain(admin, `snda-${suffix}.invalid`)
    await finished(own, 30, "failed", "550 5.1.1 no such user")
    expect(await checkSenders()).not.toContain(admin)
    await db().execute({ text: "DELETE FROM deliveries WHERE domain_id = $1", values: [own.id] })
  })
})

describe("the operator's routes", () => {
  const call = async (path: string, userId: string, method = "GET") => {
    await Bun.sleep(110)
    return app(
      new Request(`http://corsair.test${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${(await issueSession(userId)).token}`,
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
    )
  }

  test("an ordinary account cannot see or change senders", async () => {
    expect((await call("/api/senders", bystander)).status).toBe(403)
    expect((await call(`/api/senders/${sender}/hold`, bystander, "POST")).status).toBe(403)
  })

  test("an administrator can hold, review, purge and release", async () => {
    const list = await call("/api/senders", admin)
    expect(list.status).toBe(200)
    const body = (await list.json()) as { data: { user_id: string }[] }
    expect(body.data.some((s) => s.user_id === sender)).toBe(true)

    // Purge refuses an account that is not held.
    expect((await call(`/api/senders/${sender}/purge`, admin, "POST")).status).toBe(400)

    expect((await call(`/api/senders/${sender}/hold`, admin, "POST")).status).toBe(200)
    await enqueue({
      raw: "Subject: spam\r\n\r\nhi\r\n",
      mailFrom: `out@${domain.name}`,
      recipients: ["a@example.invalid", "b@example.invalid"],
      domainId: domain.id,
    })
    await checkSenders()

    const detail = (await (await call(`/api/senders/${sender}`, admin)).json()) as {
      held_messages: number
      hold: { reason: string } | null
    }
    expect(detail.hold?.reason).toBe("manual")
    expect(detail.held_messages).toBe(2)

    const purged = (await (await call(`/api/senders/${sender}/purge`, admin, "POST")).json()) as {
      discarded: number
    }
    expect(purged.discarded).toBe(2)

    expect((await call(`/api/senders/${sender}/release`, admin, "POST")).status).toBe(200)
  })

  test("an administrator cannot pause their own sending", async () => {
    expect((await call(`/api/senders/${admin}/hold`, admin, "POST")).status).toBe(400)
  })
})

const arf = (messageId: string, recipient: string | null, type = "abuse") =>
  [
    "From: <fbl@provider.invalid>",
    "MIME-Version: 1.0",
    'Content-Type: multipart/report; report-type=feedback-report; boundary="b2"',
    "",
    "--b2",
    "Content-Type: message/feedback-report",
    "",
    `Feedback-Type: ${type}`,
    "Version: 1",
    ...(recipient ? [`Original-Rcpt-To: <${recipient}>`] : []),
    "",
    "--b2",
    "Content-Type: message/rfc822",
    "",
    `Message-ID: ${messageId}`,
    "Subject: buy now",
    "",
    "body",
    "",
    "--b2--",
    "",
  ].join("\r\n")

describe("feedback loops", () => {
  const complaintsFor = async (userId: string) =>
    Number(
      (await db().one<{ n: string }>({
        text: "SELECT count(*)::text AS n FROM complaints WHERE user_id = $1",
        values: [userId],
      }))!.n,
    )

  test("the Message-ID is recorded on queued mail that did not name one", async () => {
    expect(messageIdOf("Subject: x\r\nMessage-ID: <abc@host.invalid>\r\n\r\nbody")).toBe(
      "<abc@host.invalid>",
    )
    expect(messageIdOf("Subject: x\r\nMessage-ID:\r\n <folded@host.invalid>\r\n\r\n")).toBe(
      "<folded@host.invalid>",
    )
    // A header-looking line in the body is not the header.
    expect(messageIdOf("Subject: x\r\n\r\nMessage-ID: <body@host.invalid>")).toBeNull()
  })

  test("a report about mail we sent is charged to the account that sent it", async () => {
    const id = `<fbl-${suffix}@${domain.name}>`
    await enqueue({
      raw: `Message-ID: ${id}\r\nSubject: hi\r\n\r\nhi\r\n`,
      mailFrom: `out@${domain.name}`,
      recipients: ["one@example.invalid", "two@example.invalid"],
      domainId: domain.id,
    })
    const before = await complaintsFor(sender)

    expect((await applyFeedback(arf(id, "one@example.invalid"), true)).applied).toBe(true)
    expect(await complaintsFor(sender)).toBe(before + 1)
    // Providers resend; one complaint is one complaint.
    expect((await applyFeedback(arf(id, "one@example.invalid"), true)).applied).toBe(false)
    expect(await complaintsFor(sender)).toBe(before + 1)
  })

  test("an unauthenticated or unknown report changes nothing", async () => {
    const id = `<fbl-${suffix}@${domain.name}>`
    const before = await complaintsFor(sender)
    expect((await applyFeedback(arf(id, "two@example.invalid"), false)).applied).toBe(false)
    expect(
      (await applyFeedback(arf(`<never-${suffix}@x.invalid>`, "two@example.invalid"), true))
        .applied,
    ).toBe(false)
    // A recipient the message was never sent to.
    expect((await applyFeedback(arf(id, "victim@example.invalid"), true)).applied).toBe(false)
    expect(await complaintsFor(sender)).toBe(before)
  })

  test("the feedback address is recognised whatever its case", () => {
    expect(isFblAddress("FBL@localhost")).toBe(isFblAddress("fbl@localhost"))
  })
})

describe("refusals about the IP are not charged to an account", () => {
  test("blocklist and IP-ban replies are excluded", () => {
    expect(
      isRefusal(
        550,
        "550 5.7.1 Service unavailable; client host [1.2.3.4] blocked using zen.spamhaus.org",
      ),
    ).toBe(false)
    expect(isRefusal(550, "550 5.7.606 Access denied, banned sending IP [1.2.3.4]")).toBe(false)
    expect(isRefusal(554, "554 5.7.1 Your IP address is listed")).toBe(false)
    // About the message: still counted.
    expect(
      isRefusal(
        550,
        "550 5.7.1 [TSS04] Messages from this sender are temporarily deferred due to user complaints",
      ),
    ).toBe(true)
    expect(isRefusal(554, "554 5.7.1 URL in message is listed in DBL")).toBe(true)
  })
})

describe("pools", () => {
  test("the specification parses, and refuses what it cannot use", () => {
    const pools = parsePools("isolated=10.99.0.2@out2.example.com, free=10.99.0.3@out3.example.com")
    expect(pools.get("isolated")).toEqual({ address: "10.99.0.2", helo: "out2.example.com" })
    expect(pools.size).toBe(2)
    expect(() => parsePools("broken")).toThrow()
    expect(() => parsePools("default=10.0.0.1@x.example.com")).toThrow()
  })

  test("with no pools configured every account sends from the main address", () => {
    const young = {
      send_pool: null,
      created_at: new Date(),
      is_owner: false,
      is_admin: false,
      send_released_at: null,
      shared_domain_id: null,
    }
    expect(poolNameFor(young)).toBeNull()
    expect(poolNameFor({ ...young, send_pool: "isolated" })).toBeNull()
  })
})

describe("sending from a pool's address", () => {
  test("the session binds the address and introduces itself by the pool's name", async () => {
    const seen: { ehlo?: string; peer?: string } = {}
    const server = Bun.listen<undefined>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          seen.peer = socket.remoteAddress
          socket.write("220 fake.invalid ESMTP\r\n")
        },
        data(socket, raw) {
          const text = Buffer.from(raw).toString("latin1")
          for (const line of text.split("\r\n").filter(Boolean)) {
            if (/^EHLO /i.test(line)) {
              seen.ehlo = line.slice(5)
              socket.write("250 fake.invalid\r\n")
            } else if (/^(MAIL|RCPT)/i.test(line)) socket.write("250 ok\r\n")
            else if (/^DATA/i.test(line)) socket.write("354 go\r\n")
            else if (line === ".") socket.write("250 queued\r\n")
            else if (/^QUIT/i.test(line)) socket.write("221 bye\r\n")
          }
        },
      },
    })
    try {
      const result = await sendMessage({
        host: "127.0.0.1",
        port: server.port,
        mailFrom: "a@pool.invalid",
        rcptTo: "b@pool.invalid",
        raw: "Subject: x\r\n\r\nhi\r\n",
        source: { address: "127.0.0.1", helo: "out2.pool.invalid" },
      })
      expect(result.ok).toBe(true)
      expect(seen.ehlo).toBe("out2.pool.invalid")
      expect(seen.peer).toBe("127.0.0.1")
    } finally {
      server.stop(true)
    }
  })
})
