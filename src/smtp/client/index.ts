import { resolve4, resolveMx } from "node:dns/promises"
import { isIP } from "node:net"
import type { TlsSessionResult } from "../../authreports/outbound/index.ts"
import { config } from "../../config/index.ts"
import {
  type DanePolicy,
  daneStatus,
  matchChain,
  peerChain,
  policyForHost,
  secureMx,
  type TlsResult,
} from "../../dane/index.ts"
import { createWriter, type SocketWriter } from "../../socketio/index.ts"
import { peerError } from "../../tlsverify/index.ts"

/**
 * An SMTP client, used to hand a message to somebody else's server.
 *
 * Written against Bun.connect rather than a library because the interesting
 * behaviour here is not "send a mail" — it is distinguishing a 4xx that should
 * be retried from a 5xx that should bounce, and surviving the many servers that
 * are almost but not quite conforming. That logic has to be ours either way.
 */

const CRLF = "\r\n"

export type SendResult = {
  ok: boolean
  /** True when the failure is worth retrying: a 4xx, or the connection itself. */
  retryable: boolean
  code: number
  message: string
  host: string | null
  /**
   * The transport-security verdict for the session, shaped for TLS-RPT. Absent
   * when no session was attempted (console transport, no MX).
   */
  tls?: TlsResult
  /**
   * What happened to TLS on each session that got as far as EHLO, for the
   * TLS reports in `src/authreports`. A session that never reached EHLO says
   * nothing about TLS and is not counted.
   */
  sessions?: TlsSessionResult[]
}

/**
 * A 5xx that rejects *this server* rather than this message.
 *
 * A blocklisted sending IP is a permanent-looking answer to a temporary
 * condition. Nothing about the message or the recipient is wrong, and the
 * operator can fix it by getting delisted — so bouncing throws away mail that
 * would have been delivered an hour later, and the sender is told their message
 * failed when the truth is that the server needs attention.
 *
 * Deliberately narrow on both axes. It is applied only to rejections that
 * arrive *before the recipient is named*, so "no such user" can never reach it,
 * and only when the text actually names a blocklist. Every other 5xx keeps
 * RFC 5321's rule that a permanent reply is permanent.
 */
const REPUTATION_BLOCK =
  /\b(spamhaus|dnsbl|rbl|blocklist|blacklist|blocked using|listed by|poor reputation|bad reputation|barracudacentral|sorbs|spamcop)\b/i

export const isReputationBlock = (text: string): boolean => REPUTATION_BLOCK.test(text)

export type SendInput = {
  host: string
  port?: number
  mailFrom: string
  rcptTo: string
  raw: string
  /** Implicit TLS from the first byte, as on port 465. */
  implicitTls?: boolean
  auth?: { user: string; pass: string }
  timeoutMs?: number
  /**
   * A DANE policy for this host. STARTTLS becomes mandatory and, when the policy
   * has usable records, the certificate must match one. See `src/dane`.
   */
  dane?: DanePolicy
  /**
   * Which of this server's addresses to send from, and the name to give in
   * EHLO, which must be that address's PTR. Unset is the system's default
   * route and `CORSAIR_HOSTNAME`. See `OUTBOUND_POOLS`.
   */
  source?: OutboundSource
}

export type OutboundSource = { address: string; helo: string }

type DaneVerdict = { ok: boolean; outcome: TlsResult["outcome"]; reason: string }

type Conn = {
  read: (expect?: number) => Promise<{ code: number; text: string }>
  write: (line: string) => void
  upgrade: () => Promise<void>
  /** Set by `upgrade` when a DANE check ran. */
  dane: () => DaneVerdict | null
  close: () => void
  secure: () => boolean
}

class SmtpFailure extends Error {
  readonly code: number
  readonly retryable: boolean
  constructor(code: number, message: string, retryable: boolean) {
    super(message)
    this.name = "SmtpFailure"
    this.code = code
    this.retryable = retryable
  }
}

/**
 * A reply is complete when a line has a space rather than a hyphen after the
 * code. Reading "the next line" is not enough: greetings and EHLO answers are
 * routinely multi-line, and treating the first line as the whole reply is the
 * classic way to desynchronise a client.
 */
const parseReply = (buffer: string): { code: number; text: string; rest: string } | null => {
  const lines: string[] = []
  let remaining = buffer
  while (true) {
    const end = remaining.indexOf(CRLF)
    if (end === -1) return null
    const line = remaining.slice(0, end)
    lines.push(line)
    remaining = remaining.slice(end + 2)
    if (/^\d{3} /.test(line)) {
      return {
        code: Number(line.slice(0, 3)),
        text: lines.join("\n"),
        rest: remaining,
      }
    }
    if (!/^\d{3}-/.test(line)) {
      // Not a reply at all. Bail rather than spin.
      return { code: 421, text: lines.join("\n"), rest: remaining }
    }
  }
}

const connect = async (input: {
  host: string
  port: number
  tls: boolean
  timeoutMs: number
  verifyTls: boolean
  dane?: DanePolicy
  localAddress?: string
}): Promise<Conn> => {
  let buffer = ""
  let closed = false
  let secure = input.tls
  let notify: (() => void) | null = null
  const verdict: { dane: DaneVerdict | null } = { dane: null }

  /**
   * Set the instant a TLS upgrade begins, and never cleared.
   *
   * `upgradeTLS()` hands back `[rawSocket, tlsSocket]` and the raw socket keeps
   * the handlers it was created with. Without this gate the pre-upgrade `data`
   * callback goes on appending **ciphertext** from the socket underneath while
   * the TLS socket appends the decrypted stream, into one buffer — and
   * `parseReply` then finds plausible-looking replies in the wreckage and the
   * client sails through a session the server never received. That failure is
   * silent: mail is marked sent and is simply gone.
   */
  let upgraded = false

  const onData = (data: Uint8Array) => {
    if (closed) return
    if (buffer.length + data.byteLength > 64 * 1024) {
      onClosed()
      socket.end()
      return
    }
    buffer += Buffer.from(data).toString("latin1")
    notify?.()
  }
  const onClosed = () => {
    closed = true
    buffer = ""
    writer?.close()
    notify?.()
  }

  // Every write goes through this, so what the socket will not take now is
  // queued and sent on `drain` instead of being dropped, and strings go out as
  // latin1 instead of being re-encoded as UTF-8. See `src/socketio`.
  let writer!: SocketWriter

  const handlers = {
    handshake(socket: Bun.Socket<unknown>, success: boolean, error: Error | null) {
      if (!success || (input.verifyTls && peerError(socket, input.host, error))) {
        onClosed()
        socket.end()
      }
    },
    data(_socket: unknown, data: Uint8Array) {
      if (upgraded) return
      onData(data)
    },
    drain() {
      if (upgraded) return
      writer.drain()
    },
    close() {
      if (upgraded) return
      onClosed()
    },
    error() {
      if (upgraded) return
      onClosed()
    },
  }

  // Bound to a chosen source address, the name is resolved here to IPv4: an
  // IPv4 source cannot reach an IPv6 peer, and leaving the choice to the
  // connect would fail whenever the MX publishes AAAA first. The TLS name is
  // still `input.host`, set explicitly at the upgrade.
  let target = input.host
  if (input.localAddress && !isIP(input.host)) {
    const addresses = await resolve4(input.host)
    if (!addresses.length) throw new Error(`${input.host} has no IPv4 address`)
    target = addresses[0]!
  }

  let socket = await Bun.connect({
    hostname: target,
    port: input.port,
    // Undeclared in Bun's types and honoured: the peer sees this address.
    ...(input.localAddress ? { localAddress: input.localAddress } : {}),
    ...(input.tls ? { tls: true } : {}),
    socket: handlers as never,
  })
  writer = createWriter(() => socket)

  const read = async (expect?: number): Promise<{ code: number; text: string }> => {
    const deadline = Date.now() + input.timeoutMs
    while (true) {
      const parsed = parseReply(buffer)
      if (parsed) {
        buffer = parsed.rest
        if (expect && Math.floor(parsed.code / 100) !== Math.floor(expect / 100)) {
          // 4xx is transient, 5xx is permanent. Anything else from a server
          // this confused is treated as transient — retrying costs a
          // connection, giving up loses the mail.
          throw new SmtpFailure(parsed.code, parsed.text, parsed.code < 500)
        }
        return parsed
      }
      if (closed) throw new SmtpFailure(421, "Connection closed by the remote server.", true)
      if (Date.now() > deadline) throw new SmtpFailure(421, "Timed out waiting for a reply.", true)
      await new Promise<void>((resolve) => {
        notify = resolve
        setTimeout(resolve, 250)
      })
      notify = null
    }
  }

  return {
    read,
    write: (line) => {
      writer.write(line)
    },
    upgrade: async () => {
      let settle!: () => void
      // On an object rather than a bare `let`: TypeScript cannot see that the
      // handshake callback ran, so it narrows a closure-assigned local to
      // `never` at the check below.
      const outcome: { error: Error | null } = { error: null }
      const handshaken = new Promise<void>((resolve) => {
        settle = resolve
      })

      // Before upgradeTLS, so the raw socket's handlers are already muted when
      // it starts producing ciphertext.
      upgraded = true

      const [, tls] = socket.upgradeTLS({
        // Its own handlers. Sharing the pre-upgrade object leaves them attached
        // to the raw socket as well, and both then write into one buffer.
        socket: {
          data(_socket: unknown, data: Uint8Array) {
            onData(data)
          },
          close() {
            onClosed()
          },
          error() {
            onClosed()
          },
          handshake(socket: Bun.Socket<unknown>, success: boolean, error: Error | null) {
            if (input.dane) {
              // DANE replaces PKIX rather than adding to it: the certificate is
              // judged against the TLSA records alone, so the handshake runs
              // with rejectUnauthorized off and Bun's verdict is not consulted.
              if (!input.dane.records.length) {
                verdict.dane = {
                  ok: true,
                  outcome: "tlsa-invalid",
                  reason: "no usable TLSA records; encrypted without authentication",
                }
              } else {
                const match = matchChain(peerChain(socket), input.dane)
                verdict.dane = match.ok
                  ? { ok: true, outcome: "success", reason: match.reason }
                  : { ok: false, outcome: match.outcome, reason: match.reason }
                if (!match.ok) outcome.error = new Error(`DANE: ${match.reason}`)
              }
              settle()
              return
            }
            const invalid = input.verifyTls ? peerError(socket, input.host, error) : null
            if (input.verifyTls && (!success || invalid))
              outcome.error = invalid ?? error ?? new Error("TLS handshake failed")
            settle()
          },
          open() {},
          drain() {
            writer.drain()
          },
        },
        // A mail server's certificate is very often self-signed or expired, and
        // refusing to deliver on that basis loses real mail. Opportunistic TLS
        // is about passive eavesdropping, not authentication, so the connection
        // is encrypted but the certificate is not enforced.
        // Under DANE the SNI is the TLSA base domain (RFC 7672 §8.1).
        tls: {
          rejectUnauthorized: input.verifyTls && !input.dane,
          serverName: input.dane?.serverName ?? input.host,
        },
      } as never)

      socket = tls as never
      secure = true

      // upgradeTLS returns while the handshake is still in flight. Anything
      // written before it completes is dropped on the floor — including the
      // EHLO that follows immediately — so the reply never arrives and the
      // session stalls with no error to report.
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        handshaken,
        new Promise<void>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new SmtpFailure(421, "TLS handshake timed out.", true)),
            input.timeoutMs,
          )
        }),
      ]).finally(() => clearTimeout(timer))

      if (outcome.error) {
        // 4.7.5 under DANE: temporary, so the queue retries rather than bounces,
        // and never a fallback to cleartext.
        const status = input.dane ? "4.7.5 " : ""
        throw new SmtpFailure(421, `${status}TLS handshake failed: ${outcome.error.message}`, true)
      }
    },
    dane: () => verdict.dane,
    close: () => {
      try {
        socket.end()
      } catch {
        // Already gone.
      }
    },
    secure: () => secure,
  }
}

/**
 * Dot-stuffs the body and writes it with the terminator.
 *
 * Each rewrite happens only when the body needs it. Queued mail is already CRLF
 * and almost never has a line starting with a dot, so a message is normally sent
 * as the very string that was read from storage — the unconditional `replace`
 * calls made two more full copies of every message, which on a 25 MB one is
 * most of what the delivery worker holds. The terminator is a separate write for
 * the same reason: concatenating it would copy the body again.
 */
const writeData = (write: (data: string) => void, raw: string): void => {
  const normalized = /(?<!\r)\n|\r(?!\n)/.test(raw) ? raw.replace(/\r\n|\r|\n/g, CRLF) : raw
  const stuffed = /(^|\r\n)\./.test(normalized)
    ? normalized.replace(/(^|\r\n)\./g, "$1..")
    : normalized
  write(stuffed)
  write(stuffed.endsWith(CRLF) ? `.${CRLF}` : `${CRLF}.${CRLF}`)
}

export const sendMessage = async (input: SendInput): Promise<SendResult> => {
  const port = input.port ?? 25
  const timeoutMs = input.timeoutMs ?? 60_000
  let conn: Conn | null = null
  // Whether a recipient has been named yet. Everything before that point is the
  // remote server's opinion of *us*; only after it can a rejection be about who
  // the mail is for. See REPUTATION_BLOCK.
  let namedRecipient = false
  // Set when DANE refuses the session before a handshake could judge it.
  let daneRefusal: TlsResult | null = null

  const tlsResult = (): TlsResult => {
    if (input.dane) {
      const verdict = conn?.dane()
      if (verdict) return { policy: "dane", outcome: verdict.outcome, reason: verdict.reason }
      return (
        daneRefusal ?? { policy: "dane", outcome: "validation-failure", reason: "no TLS session" }
      )
    }
    return {
      policy: "none",
      outcome: "success",
      reason: !conn?.secure()
        ? "cleartext"
        : input.auth
          ? "TLS with a verified certificate"
          : "TLS without certificate checks",
    }
  }
  let session: TlsSessionResult | undefined
  let reachedEhlo = false
  // Under DANE the report speaks for the TLSA policy and its verdict; otherwise
  // it says how opportunistic STARTTLS went.
  const sessions = (): { sessions?: TlsSessionResult[] } => {
    if (input.dane) {
      if (!reachedEhlo) return {}
      const verdict = tlsResult()
      return {
        sessions: [
          { host: input.host, policy: "tlsa", result: verdict.outcome, detail: verdict.reason },
        ],
      }
    }
    return session ? { sessions: [session] } : {}
  }

  try {
    conn = await connect({
      host: input.host,
      port,
      tls: Boolean(input.implicitTls),
      timeoutMs,
      verifyTls: Boolean(input.auth),
      dane: input.dane,
      localAddress: input.source?.address,
    })

    await conn.read(220)

    conn.write(`EHLO ${input.source?.helo ?? config.hostname}${CRLF}`)
    let greeting = await conn.read(250)
    reachedEhlo = true

    const offersStartTls = /\bSTARTTLS\b/i.test(greeting.text)
    if (input.dane && !conn.secure() && !offersStartTls) {
      // The capability is exactly what an attacker on the path strips, and the
      // signed TLSA record is the receiver saying it would never omit it.
      daneRefusal = {
        policy: "dane",
        outcome: "starttls-not-supported",
        reason: "TLSA records are published but STARTTLS was not offered",
      }
      throw new SmtpFailure(421, `4.7.5 ${daneRefusal.reason}.`, true)
    }

    if (!conn.secure() && offersStartTls) {
      conn.write(`STARTTLS${CRLF}`)
      try {
        await conn.read(220)
      } catch (e) {
        // Under DANE even a 5xx here is a deferral: the mail is fine, the
        // session just cannot be made safe right now.
        if (!input.dane || !(e instanceof SmtpFailure)) throw e
        daneRefusal = {
          policy: "dane",
          outcome: "starttls-not-supported",
          reason: `STARTTLS refused: ${e.message}`,
        }
        throw new SmtpFailure(421, `4.7.5 ${daneRefusal.reason}`, true)
      }
      try {
        await conn.upgrade()
      } catch (e) {
        session = {
          host: input.host,
          policy: "no-policy-found",
          result: "validation-failure",
          detail: (e as Error).message,
        }
        throw e
      }
      session = { host: input.host, policy: "no-policy-found", result: "success", detail: "" }
      conn.write(`EHLO ${input.source?.helo ?? config.hostname}${CRLF}`)
      greeting = await conn.read(250)
    } else if (!input.implicitTls) {
      session = {
        host: input.host,
        policy: "no-policy-found",
        result: "starttls-not-supported",
        detail: "",
      }
    }

    if (input.auth) {
      if (!conn.secure()) throw new Error("The relay must offer TLS before authentication.")
      const payload = Buffer.from(`\0${input.auth.user}\0${input.auth.pass}`).toString("base64")
      conn.write(`AUTH PLAIN ${payload}${CRLF}`)
      await conn.read(235)
    }

    const sizeParam = /\bSIZE\b/i.test(greeting.text) ? ` SIZE=${input.raw.length}` : ""
    conn.write(`MAIL FROM:<${input.mailFrom}>${sizeParam}${CRLF}`)
    await conn.read(250)

    namedRecipient = true
    conn.write(`RCPT TO:<${input.rcptTo}>${CRLF}`)
    await conn.read(250)

    conn.write(`DATA${CRLF}`)
    await conn.read(354)

    writeData(conn.write, input.raw)
    const accepted = await conn.read(250)

    conn.write(`QUIT${CRLF}`)
    return {
      ok: true,
      retryable: false,
      code: accepted.code,
      message: accepted.text,
      host: input.host,
      tls: tlsResult(),
      ...sessions(),
    }
  } catch (e) {
    if (e instanceof SmtpFailure) {
      return {
        ok: false,
        // A blocklist rejection of this server's own address, seen before any
        // recipient was named, is deferred rather than bounced — the mail is
        // still deliverable, just not from here yet.
        retryable: e.retryable || (!namedRecipient && isReputationBlock(e.message)),
        code: e.code,
        message: e.message,
        host: input.host,
        tls: tlsResult(),
        ...sessions(),
      }
    }
    // A DNS or TCP failure is transient by definition — the remote end never
    // got a chance to have an opinion.
    return {
      ok: false,
      retryable: true,
      code: 421,
      message: (e as Error).message,
      host: input.host,
      tls: tlsResult(),
      ...sessions(),
    }
  } finally {
    conn?.close()
  }
}

/** MX hosts for a domain, lowest preference first. */
export const mxHostsOf = async (domain: string): Promise<string[]> => {
  try {
    const records = await resolveMx(domain)
    if (records.length) {
      return records
        .sort((a, b) => a.priority - b.priority)
        .map((r) => r.exchange.replace(/\.$/, ""))
        .filter(Boolean)
    }
  } catch {
    // Fall through to the implicit MX.
  }
  // RFC 5321 §5.1: a domain with no MX is delivered to its A record.
  return [domain]
}

/**
 * Delivers one recipient, trying each MX in preference order.
 *
 * A permanent rejection stops the walk — every MX for a domain shares the same
 * mailbox database, so a 550 from one is a 550 from all, and trying the rest
 * only multiplies the rejection in the recipient's logs.
 */
export const deliverToDomain = async (input: {
  domain: string
  mailFrom: string
  rcptTo: string
  raw: string
  /** Ignored by the relay transport: the relay's address is what receivers see. */
  source?: OutboundSource
}): Promise<SendResult> => {
  if (config.delivery.transport === "console") {
    console.log(
      `[corsair] console transport — would deliver to ${input.rcptTo} (${input.raw.length} bytes)`,
    )
    return { ok: true, retryable: false, code: 250, message: "Console transport.", host: null }
  }

  if (config.delivery.transport === "relay") {
    const relay = config.delivery.relay
    if (!relay.host) {
      return {
        ok: false,
        retryable: false,
        code: 550,
        message: "DELIVERY_TRANSPORT is relay but SMTP_RELAY_HOST is empty.",
        host: null,
      }
    }
    return sendMessage({
      host: relay.host,
      port: relay.port,
      implicitTls: relay.secure === "tls",
      auth: relay.user ? { user: relay.user, pass: relay.pass } : undefined,
      mailFrom: input.mailFrom,
      rcptTo: input.rcptTo,
      raw: input.raw,
    })
  }

  return deliverToMx(input)
}

/**
 * The direct-to-MX half of `deliverToDomain`. With DANE on, the MX and TLSA
 * lookups go through the validating resolver and each host gets its own policy;
 * a host whose DNSSEC answer is broken is skipped as a deferral, so the walk can
 * still reach a healthy one. `port` exists for tests; the internet uses 25.
 */
export const deliverToMx = async (input: {
  domain: string
  mailFrom: string
  rcptTo: string
  raw: string
  port?: number
  timeoutMs?: number
  source?: OutboundSource
}): Promise<SendResult> => {
  const dane = daneStatus().enabled
  let hosts: string[]
  let mxSecure = false
  if (dane) {
    const mx = await secureMx(input.domain)
    if (mx.kind === "error") {
      return {
        ok: false,
        retryable: true,
        code: 421,
        message: `4.4.3 MX lookup for ${input.domain} failed: ${mx.reason}`,
        host: null,
        tls: { policy: "dane", outcome: "dnssec-invalid", reason: mx.reason },
      }
    }
    hosts = mx.hosts
    mxSecure = mx.secure
  } else {
    hosts = await mxHostsOf(input.domain)
  }

  let last: SendResult = {
    ok: false,
    retryable: true,
    code: 421,
    message: `No MX host for ${input.domain}.`,
    host: null,
  }

  const sessions: TlsSessionResult[] = []
  for (const host of hosts) {
    const policy = dane ? await policyForHost(host, { domain: input.domain, mxSecure }) : null
    if (policy?.kind === "defer") {
      last = {
        ok: false,
        retryable: true,
        code: 421,
        message: `4.7.5 ${host}: ${policy.reason}`,
        host,
        tls: { policy: "dane", outcome: "dnssec-invalid", reason: policy.reason },
      }
      sessions.push({ host, policy: "tlsa", result: "dnssec-invalid", detail: policy.reason })
      continue
    }
    last = await sendMessage({
      host,
      port: input.port,
      timeoutMs: input.timeoutMs,
      mailFrom: input.mailFrom,
      rcptTo: input.rcptTo,
      raw: input.raw,
      dane: policy?.kind === "dane" ? policy.policy : undefined,
      source: input.source,
    })
    sessions.push(...(last.sessions ?? []))
    if (last.ok || !last.retryable) break
  }
  return { ...last, sessions }
}
