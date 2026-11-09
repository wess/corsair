import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createAddress } from "../src/addresses/index.ts"
import { buildFetch } from "../src/api/index.ts"
import { db } from "../src/db/index.ts"
import { getRaw } from "../src/storage/index.ts"

/**
 * Composing over JMAP: Email/set create, then EmailSubmission/set filing the
 * draft into Sent. A household's app password has no other way to send, because
 * submission only takes a message that already exists in the mailbox.
 *
 * Needs `bun run db:up && bun run migrate`.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const zone = `compose-${suffix}.invalid`
const email = `home@${zone}`
const password = "correct horse battery staple"
const app = buildFetch(null)

let accountId = ""
let drafts = ""
let sent = ""
let inbox = ""

const rpc = async (calls: [string, Record<string, unknown>, string][]) => {
  const res = await app(
    new Request("http://corsair.test/jmap", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${email}:${password}`).toString("base64")}`,
      },
      body: JSON.stringify({
        using: [
          "urn:ietf:params:jmap:core",
          "urn:ietf:params:jmap:mail",
          "urn:ietf:params:jmap:submission",
        ],
        methodCalls: calls,
      }),
    }),
  )
  const body = (await res.json()) as { methodResponses: [string, any, string][] }
  return Object.fromEntries(body.methodResponses.map(([, args, tag]) => [tag, args]))
}

const draft = (overrides: Record<string, unknown> = {}) => ({
  mailboxIds: { [drafts]: true },
  keywords: { $draft: true, $seen: true },
  from: [{ name: "Wess (The Copes)", email }],
  to: [{ name: "School Office", email: "office@lincoln.example" }],
  subject: "Re: Field trip",
  messageId: [`reply-${Math.random().toString(36).slice(2)}@${zone}`],
  inReplyTo: ["trip@lincoln.example"],
  references: ["root@lincoln.example", "trip@lincoln.example"],
  bodyValues: { body: { value: "We'll send the form Friday.\n\nThanks é" } },
  textBody: [{ partId: "body", type: "text/plain" }],
  ...overrides,
})

beforeAll(async () => {
  const user = await db().one<{ id: string }>({
    text: `INSERT INTO users (email, password_hash, name, referral_code)
           VALUES ($1, 'x', 'Compose', $2) RETURNING id`,
    values: [`compose-${suffix}@corsair.test`, Math.random().toString(36).slice(2, 12)],
  })
  const domain = await db().one<{ id: string }>({
    text: `INSERT INTO domains (user_id, name, verification_token, status)
           VALUES ($1, $2, 'mail-host-verify=compose', 'active') RETURNING id`,
    values: [user!.id, zone],
  })
  await createAddress({ domainId: domain!.id, localPart: "home", type: "standard", password })

  const { m } = await rpc([["Mailbox/get", {}, "m"]])
  const role = (name: string) => m.list.find((f: { role: string }) => f.role === name).id as string
  accountId = m.accountId
  drafts = role("drafts")
  sent = role("sent")
  inbox = role("inbox")
})

afterAll(async () => {
  await db().execute({ text: "DELETE FROM domains WHERE name = $1", values: [zone] })
})

describe("Email/set create", () => {
  test("files a message with its threading headers intact", async () => {
    const { s } = await rpc([["Email/set", { accountId, create: { d: draft() } }, "s"]])
    expect(s.notCreated).toEqual({})
    const made = s.created.d
    expect(made.threadId).toBe("<root@lincoln.example>")

    const row = await db().one<{
      folder_id: string
      storage_key: string | null
      id: string
      flags: string[]
    }>({
      text: "SELECT id, folder_id, storage_key, flags FROM messages WHERE id = $1",
      values: [made.id],
    })
    expect(row?.folder_id).toBe(drafts)
    expect(row?.flags.map((f) => f.toLowerCase()).sort()).toEqual(["\\draft", "\\seen"])

    const raw = String(await getRaw({ storageKey: row!.storage_key, messageId: row!.id }))
    expect(raw).toContain("In-Reply-To: <trip@lincoln.example>")
    expect(raw).toContain("References: <root@lincoln.example> <trip@lincoln.example>")
    expect(raw).toContain("office@lincoln.example")
  })

  test("refuses a From this mailbox can't use", async () => {
    const { s } = await rpc([
      [
        "Email/set",
        {
          accountId,
          create: { d: draft({ from: [{ name: "Bank", email: "security@bank.example" }] }) },
        },
        "s",
      ],
    ])
    expect(s.created).toEqual({})
    expect(s.notCreated.d.type).toBe("forbiddenFrom")
  })

  test("refuses a folder from another mailbox and malformed headers", async () => {
    const { s } = await rpc([
      [
        "Email/set",
        {
          accountId,
          create: {
            a: draft({ mailboxIds: { "00000000-0000-0000-0000-000000000000": true } }),
            b: draft({ to: [{ email: "a@b.example\r\nBcc: evil@example.com" }] }),
            c: draft({ references: ["fine@x.example>\r\nBcc: evil@example.com"] }),
            d: draft({ htmlBody: [{ partId: "body", type: "text/html" }] }),
          },
        },
        "s",
      ],
    ])
    expect(s.created).toEqual({})
    expect(s.notCreated.a.properties).toEqual(["mailboxIds"])
    expect(s.notCreated.b.properties).toEqual(["to"])
    expect(s.notCreated.c.properties).toEqual(["references"])
    expect(s.notCreated.d.properties).toEqual(["textBody"])
  })
})

describe("sending what was created", () => {
  test("submission queues it and files it in Sent, keeping its id", async () => {
    const { s } = await rpc([["Email/set", { accountId, create: { d: draft() } }, "s"]])
    const id = s.created.d.id as string
    const { e } = await rpc([
      [
        "EmailSubmission/set",
        {
          accountId,
          create: {
            go: {
              emailId: id,
              envelope: { mailFrom: { email }, rcptTo: [{ email: "office@lincoln.example" }] },
            },
          },
          onSuccessUpdateEmail: {
            "#go": {
              [`mailboxIds/${sent}`]: true,
              [`mailboxIds/${drafts}`]: null,
              "keywords/$draft": null,
            },
          },
        },
        "e",
      ],
    ])
    expect(e.notCreated).toEqual({})
    expect(e.created.go.id).toBe(id)

    const { g } = await rpc([
      ["Email/get", { accountId, ids: [id], properties: ["mailboxIds", "keywords"] }, "g"],
    ])
    expect(Object.keys(g.list[0].mailboxIds)).toEqual([sent])
    expect(g.list[0].keywords.$draft).toBeUndefined()
    expect(inbox).not.toBe(sent)
  })
})
