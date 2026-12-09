import { reverse as reverseDns } from "node:dns/promises"
import { from } from "@wess/atlas/db/query"
import {
  accountOf,
  folderBySpecialUse,
  inboxOf,
  type Route,
  resolveRecipient,
} from "../../addresses/index.ts"
import { type ArcChain, dmarcOverride, seal, verifyChain } from "../../arc/index.ts"
import { ingestReports, reportTarget } from "../../authreports/index.ts"
import { recordDmarc } from "../../authreports/outbound/index.ts"
import { config } from "../../config/index.ts"
import { isCorrespondent } from "../../correspondents/index.ts"
import { db } from "../../db/index.ts"
import { aligned, fromDomainOf, verifySignature } from "../../dkim/index.ts"
import { activeDkimKey } from "../../domains/index.ts"
import { emit } from "../../events/index.ts"
import { queueId, uidValidity } from "../../ids/index.ts"
import { receiveScheduling } from "../../invites/index.ts"
import * as mime from "../../mime/index.ts"
import { enqueue } from "../../outbound/index.ts"
import { assertStorageAvailable, withinDailyLimit } from "../../plans/index.ts"
import {
  type Domain,
  type Filter,
  type Folder,
  filters,
  folders,
  mailLog,
} from "../../schema/index.ts"
import { applyFeedback, isFblAddress } from "../../senders/index.ts"
import { applyReport, bounceTarget } from "../../sending/index.ts"
import * as sieve from "../../sieve/index.ts"
import { checkSpf, type DmarcPolicy, lookupDmarc, spfAligned } from "../../spf/index.ts"
import { updateStorageState } from "../../storagestate/index.ts"
import { deliver } from "../../store/index.ts"
import { sendBounce } from "../bounce/index.ts"
import { checkDomains, checkIp, extractDomains, rejectable } from "../dnsbl/index.ts"
import { checkGreylist } from "../greylist/index.ts"
import type { Envelope, Reply } from "../session/index.ts"
import { adjust, isJunk, type SpamVerdict, score, spamHeaders } from "../spam/index.ts"
import { rewrite } from "../srs/index.ts"

/**
 * Everything that happens to a message arriving on port 25.
 *
 * The order is deliberate: authenticate the sender's *identity* first (SPF,
 * DKIM, DMARC), stamp the result into the message so a client can see it, score
 * it, and only then route it. Scoring before routing means one verdict is
 * computed for the message rather than one per recipient.
 */

export type InboundContext = {
  remoteIp: string
  /**
   * True only for a session this machine opened to itself, with no proxy
   * involved. Decided by the listener from the socket, because once a
   * terminator sits in front every connection arrives from loopback and
   * "the peer is 127.0.0.1" stops meaning "this is us".
   */
  local?: boolean
  helo: string
}

// recipients

/** What the listener knows about the client at RCPT time. */
export type RcptContext = { remoteIp: string; local?: boolean }

// RFC 5321 §4.5.1 and RFC 2142: a listed sender still has to be able to reach
// the people who can tell them why.
const ROLE = /^(postmaster|abuse)@/i

/**
 * The two checks that refuse or defer at RCPT rather than score. A blocklist
 * refusal is opt-in (`SPAM_DNSBL_REJECT`) and only for listings that describe
 * the host itself; greylisting is opt-in (`SPAM_GREYLIST`) and only defers.
 */
const screen = async (
  address: string,
  route: Route,
  identity: unknown,
  envelope: Envelope,
  ctx: RcptContext,
): Promise<Reply | null> => {
  const local = spfExempt(ctx)
  if (config.spam.dnsblReject && !local && !ROLE.test(address)) {
    const listed = rejectable(await checkIp(ctx.remoteIp))
    if (listed) {
      return {
        code: 554,
        enhanced: "5.7.1",
        message: `Service unavailable; client host [${listed.subject}] blocked using ${listed.zone} (${listed.category}).`,
      }
    }
  }
  if (config.spam.greylist) {
    return checkGreylist({
      remoteIp: ctx.remoteIp,
      local,
      authenticated: Boolean(identity),
      helo: envelope.helo,
      mailFrom: envelope.mailFrom,
      recipient: address,
      addressId: route.kind === "mailbox" ? route.address.id : null,
    })
  }
  return null
}

export const validateRecipient = async (
  address: string,
  identity: unknown,
  envelope: Envelope,
  ctx?: RcptContext,
): Promise<Reply | null> => {
  // A report for an API send, addressed to its bounce address. Accepted before
  // routing, and whether or not any mailbox by that name exists.
  if (await bounceTarget(address)) return null
  // A provider's feedback loop, likewise: its domain is often this server's
  // own hostname, which is not a hosted domain.
  if (isFblAddress(address)) return null

  const route = await resolveRecipient(address)

  // A domain's report address takes mail whether or not a mailbox answers for
  // it, so pointing `rua` at it works without creating one.
  if (route.kind === "unknown" && route.domain && (await reportTarget(address))) return null

  if (route.kind === "unknown") {
    // The domain distinction matters to the sender: "we do not host this
    // domain" is a relay refusal, "no such user" is a delivery failure.
    return route.domain
      ? { code: 550, enhanced: "5.1.1", message: `No such user here: ${address}` }
      : { code: 550, enhanced: "5.7.1", message: "Relay access denied." }
  }

  if (route.kind === "mailbox") {
    const userId = await accountOf(route.address, route.domain.id)
    if (userId) {
      const limit = await withinDailyLimit(userId, "inbound", route.address.daily_in_limit)
      if (!limit.ok) {
        // 4xx, not 5xx: the recipient is over their daily allowance today, and
        // the sender should try again tomorrow rather than give up.
        return {
          code: 452,
          enhanced: "4.2.2",
          message: "Recipient has reached their message limit for today.",
        }
      }
    }
  }

  return ctx ? screen(address, route, identity, envelope, ctx) : null
}

// authentication

/**
 * Whether a bounce may be sent to this message's sender.
 *
 * A failure after the data is accepted — one of several recipients is over quota,
 * or its filter rejects, or it was deleted mid-transaction — cannot be reported in
 * the reply to DATA, so it becomes a bounce to the envelope sender. That sender is
 * whatever the connection claimed. Bouncing to a forged one mails a stranger about
 * a message they never sent, and this server's IP gets the blame for it
 * (backscatter). So a bounce goes only where the evidence supports it: the sender's
 * SPF passed, or the message carries a DKIM signature that verified. Otherwise the
 * failure is recorded in the log and nothing is sent.
 */
export const mayBounceTo = (results: Pick<AuthResults, "spf" | "dkim">): boolean =>
  results.spf === "pass" || results.dkim === "pass"

type AuthResults = {
  spf: string
  dkim: string
  dmarc: string
  dkimDomain: string | null
  reverseDns: string | null
  arc: ArcChain
  /** The trusted sealer whose ARC pass overrides a DMARC failure, if any. */
  dmarcOverride: string | null
  /** The inputs to the DMARC verdict, kept for the aggregate report. */
  dmarcDetail: {
    policy: DmarcPolicy
    fromDomain: string
    spfDomain: string
    spfAligned: boolean
    dkimAligned: boolean
  } | null
}

/**
 * The From address, when SPF or DKIM authenticates its domain — aligned the
 * way DMARC aligns, relaxed. Null otherwise.
 *
 * This is what the trusted-correspondent bonus is keyed on, so it must not be
 * the bare header: a known correspondent's address in a forged From is the
 * oldest trick there is, and it is exactly the mail that bonus would wave in.
 */
export const authenticatedFrom = (
  parsed: mime.ParsedMessage,
  mailFrom: string,
  results: Pick<AuthResults, "spf" | "dkim" | "dkimDomain">,
): string | null => {
  const address = mime
    .parseAddressList(mime.headerValue(parsed.headers, "from"))[0]
    ?.address.toLowerCase()
  const domain = address?.split("@")[1]
  if (!address || !domain) return null
  const envelopeDomain = mailFrom.split("@")[1]
  const dkimOk =
    results.dkim === "pass" && !!results.dkimDomain && aligned(domain, results.dkimDomain)
  const spfOk = results.spf === "pass" && !!envelopeDomain && spfAligned(domain, envelopeDomain)
  return dkimOk || spfOk ? address : null
}

/** Mail back from someone this mailbox wrote to. Large enough to outweigh most heuristics. */
export const CORRESPONDENT_POINTS = -5

const forMailbox = async (
  verdict: SpamVerdict,
  addressId: string,
  sender: string | null,
): Promise<SpamVerdict> =>
  sender && (await isCorrespondent(addressId, sender).catch(() => false))
    ? adjust(verdict, CORRESPONDENT_POINTS, `${sender} is a correspondent of this mailbox`)
    : verdict

/**
 * A connection from this machine to itself.
 *
 * Mail this server generates for one of its own mailboxes — a bounce, most
 * often — is delivered by connecting to its own MX, which lands on loopback.
 * There is no meaningful SPF answer for 127.0.0.1: it is in nobody's record, so
 * it fails, and the message is then scored as a forgery. That put every
 * "Undelivered Mail Returned to Sender" straight into Junk, which is the one
 * place a delivery failure must not go.
 *
 * Anything reaching port 25 from loopback *directly* is a process on this box,
 * which is us. That stops being true the moment a proxy sits in front: every
 * relayed session then arrives from 127.0.0.1, and this shortcut would hand a
 * free SPF pass to the whole internet. The caller decides — `ctx.local` — and
 * this predicate only answers the narrower question of what the address is.
 */
export const isLoopback = (ip: string): boolean =>
  ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip.startsWith("127.")

/**
 * Whether this session skips the SPF check because it is this server talking to
 * itself. Both halves are required: the address must be loopback *and* the
 * listener must have seen the connection arrive directly. Behind the STARTTLS
 * terminator every session arrives from 127.0.0.1, so the address alone would
 * exempt the entire internet.
 */
export const spfExempt = (ctx: { remoteIp: string; local?: boolean }): boolean =>
  Boolean(ctx.local) && isLoopback(ctx.remoteIp)

const authenticate = async (
  raw: string,
  parsed: mime.ParsedMessage,
  envelope: Envelope,
  ctx: InboundContext,
): Promise<AuthResults> => {
  const [spf, dkim, ptr, arc] = await Promise.all([
    spfExempt(ctx)
      ? Promise.resolve({ result: "pass" as const, domain: ctx.helo })
      : checkSpf({ ip: ctx.remoteIp, mailFrom: envelope.mailFrom, helo: ctx.helo }),
    verifySignature(raw, parsed),
    reverseDns(ctx.remoteIp).then(
      (names) => names[0] ?? null,
      () => null,
    ),
    verifyChain(raw, parsed),
  ])

  const fromDomain = fromDomainOf(parsed)
  let dmarc = "none"
  let dmarcDetail: AuthResults["dmarcDetail"] = null

  if (fromDomain) {
    const policy = await lookupDmarc(fromDomain)
    if (policy) {
      // DMARC passes if *either* SPF or DKIM both passes and aligns with the
      // From domain. One is enough by design — that is what makes forwarding
      // survivable, since forwarding breaks SPF but preserves DKIM.
      const spfOk = spf.result === "pass" && spfAligned(fromDomain, spf.domain, policy.aspf)
      const dkimOk =
        dkim.result === "pass" && dkim.domain
          ? aligned(fromDomain, dkim.domain, policy.adkim)
          : false
      dmarc = spfOk || dkimOk ? "pass" : "fail"
      dmarcDetail = {
        policy,
        fromDomain,
        spfDomain: spf.domain,
        spfAligned: spfAligned(fromDomain, spf.domain, policy.aspf),
        dkimAligned: dkim.domain ? aligned(fromDomain, dkim.domain, policy.adkim) : false,
      }
    }
  }

  return {
    spf: spf.result,
    dkim: dkim.result,
    dmarc,
    dkimDomain: dkim.domain,
    reverseDns: ptr,
    arc,
    dmarcOverride: dmarcOverride(dmarc, arc, config.arc.trustedSealers),
    dmarcDetail,
  }
}

// A domain from the message goes into a header we emit, so anything but a
// hostname's characters is dropped rather than quoted.
const hostnameOnly = (value: string | null): string | null =>
  value && /^[a-z0-9.-]{1,253}$/i.test(value) ? value : null

/** The Authentication-Results payload after the authserv-id, shared with the ARC copy. */
const resultsPayload = (results: AuthResults, envelope: Envelope): string => {
  const sealer = hostnameOnly(results.arc.sealer)
  const parts = [
    `spf=${results.spf} smtp.mailfrom=${envelope.mailFrom || "<>"}`,
    results.dkimDomain
      ? `dkim=${results.dkim} header.d=${results.dkimDomain}`
      : `dkim=${results.dkim}`,
    // The failure is recorded as it was; the override is local policy (RFC 7489
    // §6.7) and says so, rather than rewriting the result into a pass.
    results.dmarcOverride
      ? `dmarc=${results.dmarc} (overridden by local policy: forwarded, arc=pass by ${hostnameOnly(results.dmarcOverride) ?? "a trusted sealer"})`
      : `dmarc=${results.dmarc}`,
    results.arc.result === "pass" && sealer
      ? `arc=pass (i=${results.arc.instance} d=${sealer})`
      : `arc=${results.arc.result}`,
  ]
  return mime.stripControls(parts.join("; "))
}

const authenticationResults = (results: AuthResults, envelope: Envelope): string =>
  `Authentication-Results: ${config.hostname}; ${resultsPayload(results, envelope)}`

/**
 * Adds our ARC set to a message we are relaying to another domain, signed with
 * the forwarding domain's DKIM key — the same key and selector its outbound mail
 * uses, so the receiver resolves it under `d=` exactly as it would a DKIM
 * signature. A domain with no active key relays unsealed, and so does a seal
 * that throws: the mail is the product and the seal is a courtesy to the next hop.
 */
const sealForRelay = async (
  stamped: string,
  domain: Domain,
  results: AuthResults,
  envelope: Envelope,
): Promise<string> => {
  const key = await activeDkimKey(domain.id)
  if (!key) return stamped
  try {
    return seal({
      raw: stamped,
      chain: results.arc,
      authservId: config.hostname,
      results: resultsPayload(results, envelope),
      domain: domain.name,
      selector: key.selector,
      privateKey: key.private_key,
    })
  } catch (e) {
    console.error(`[corsair] could not ARC-seal for ${domain.name}:`, (e as Error).message)
    return stamped
  }
}

const receivedHeader = (ctx: InboundContext, recipient: string): string => {
  const ptr = ctx.helo
  return [
    `Received: from ${mime.stripControls(ptr)} ([${ctx.remoteIp}])`,
    `\tby ${config.hostname} with ESMTP id ${queueId()}`,
    `\tfor <${mime.stripControls(recipient)}>;`,
    `\t${new Date().toUTCString()}`,
  ].join("\r\n")
}

// filtering

const filterFor = async (filterId: string | null): Promise<Filter | null> =>
  filterId ? db().one<Filter>(from(filters).where((q) => q("id").equals(filterId))) : null

const folderNamed = async (
  addressId: string,
  name: string,
  create: boolean,
): Promise<Folder | null> => {
  const existing = await db().one<Folder>(
    from(folders).where((q) => [q("address_id").equals(addressId), q("name").equals(name)]),
  )
  if (existing || !create) return existing
  return db().one<Folder>(
    from(folders)
      .insert({ address_id: addressId, name, uid_validity: uidValidity() })
      .returning(
        "id",
        "address_id",
        "name",
        "special_use",
        "uid_validity",
        "uid_next",
        "highest_modseq",
        "vanished_floor",
        "subscribed",
        "created_at",
        "updated_at",
      ),
  )
}

// deliver

type DeliveryOutcome = { code: number; status: string; detail: string }

const deliverToMailbox = async (
  route: Extract<Route, { kind: "mailbox" }>,
  raw: string,
  envelope: Envelope,
  ctx: InboundContext,
  results: AuthResults,
  verdict: SpamVerdict,
): Promise<DeliveryOutcome> => {
  const userId = await accountOf(route.address, route.domain.id)
  const stamped = `${receivedHeader(ctx, `${route.address.local_part}@${route.domain.name}`)}\r\n${authenticationResults(results, envelope)}\r\n${spamHeaders(verdict)}\r\n${raw}`

  if (userId) {
    try {
      await assertStorageAvailable(userId, stamped.length)
    } catch {
      void updateStorageState(userId, stamped.length)
      return {
        code: 452,
        status: "rejected",
        detail: "Recipient mailbox is over its storage quota.",
      }
    }
  }

  // A filter is the customer's own script and runs before anything is written,
  // so a `discard` never costs a write and a `reject` never leaves a copy.
  let decision: sieve.SieveResult = {
    fileInto: [],
    keep: true,
    discard: false,
    redirect: [],
    reject: null,
    flags: [],
    createFolders: false,
  }

  const filter = await filterFor(route.address.filter_id)
  if (filter && !filter.compile_error) {
    try {
      decision = sieve.run(filter.script, {
        message: mime.parseMessage(mime.normalizeEol(stamped)),
        size: stamped.length,
        envelopeFrom: envelope.mailFrom,
        envelopeTo: `${route.address.local_part}@${route.domain.name}`,
      })
    } catch (e) {
      // A script that throws at delivery time must not lose the message. It is
      // treated as absent, and the error is recorded for the panel to show.
      console.error("[corsair] sieve failed:", (e as Error).message)
      await db()
        .execute(
          from(filters)
            .where((q) => q("id").equals(filter.id))
            .update({ compile_error: (e as Error).message.slice(0, 500) }),
        )
        .catch(() => {})
    }
  }

  if (decision.reject) {
    return { code: 550, status: "rejected", detail: decision.reject }
  }

  const redirected = decision.redirect.length
    ? await sealForRelay(stamped, route.domain, results, envelope)
    : stamped
  for (const target of decision.redirect) {
    await enqueue({
      raw: redirected,
      mailFrom: rewrite(envelope.mailFrom, route.domain.name),
      recipients: [target],
      domainId: route.domain.id,
      addressId: route.address.id,
    })
  }

  if (decision.discard && !decision.fileInto.length && !decision.keep) {
    return { code: 250, status: "accepted", detail: "Discarded by filter." }
  }

  const targets: Folder[] = []
  for (const name of decision.fileInto) {
    const folder = await folderNamed(route.address.id, name, decision.createFolders)
    if (folder) targets.push(folder)
  }

  if (decision.keep || !targets.length) {
    // Junk goes to the Junk folder rather than the inbox — but only when the
    // script did not already choose a destination. A customer's explicit
    // fileinto outranks our spam heuristic.
    const junk = isJunk(verdict) && !targets.length
    const fallback = junk ? await folderBySpecialUse(route.address.id, "junk") : null
    targets.push(fallback ?? (await inboxOf(route.address.id)))
  }

  const flags = [...new Set(decision.flags)]
  const seen = new Set<string>()
  for (const folder of targets) {
    if (seen.has(folder.id)) continue
    seen.add(folder.id)
    await deliver({
      addressId: route.address.id,
      folderId: folder.id,
      raw: stamped,
      flags,
      spamScore: verdict.score,
    })
  }

  return { code: 250, status: "accepted", detail: `Delivered to ${targets.length} folder(s).` }
}

const deliverToForward = async (
  route: Extract<Route, { kind: "forward" }>,
  raw: string,
  envelope: Envelope,
  ctx: InboundContext,
  results: AuthResults,
): Promise<DeliveryOutcome> => {
  const recipient = `${route.localPart}@${route.domain.name}`
  const stamped = `${receivedHeader(ctx, recipient)}\r\n${authenticationResults(results, envelope)}\r\n${raw}`

  // The envelope sender is rewritten into the forwarding domain so the next hop
  // sees a sender whose SPF we actually satisfy. Without this, forwarding to
  // any large provider fails. SRS fixes SPF but not DMARC alignment, which is
  // what the ARC seal is for.
  await enqueue({
    raw: await sealForRelay(stamped, route.domain, results, envelope),
    mailFrom: rewrite(envelope.mailFrom, route.domain.name),
    recipients: route.destinations,
    domainId: route.domain.id,
    addressId: route.address?.id ?? null,
  })

  return {
    code: 250,
    status: "accepted",
    detail: `Forwarded to ${route.destinations.length} recipient(s).`,
  }
}

// entrypoint

/**
 * RFC 5321 §6.3: a message that has been through this many hops is in a loop.
 * Thirty is the figure the RFC gives as a floor for loop detection, and no real
 * path comes near it — a forwarding cycle, or two auto-responders answering each
 * other, climbs it a hop at a time and every hop costs a queue row and a body.
 */
const MAX_HOPS = 30

const hopCount = (raw: string): number => {
  const end = raw.indexOf("\r\n\r\n")
  const headers = end === -1 ? raw : raw.slice(0, end)
  return (headers.match(/^Received:/gim) ?? []).length
}

export const handleMessage = async (
  envelope: Envelope,
  raw: string,
  ctx: InboundContext,
): Promise<Reply> => {
  const normalized = mime.normalizeEol(raw)
  if (hopCount(normalized) > MAX_HOPS) {
    return {
      code: 554,
      enhanced: "5.4.6",
      message: "Too many hops: this message is in a mail loop.",
    }
  }
  const parsed = mime.parseMessage(normalized)
  const bodies = mime.bodyText(normalized, parsed)

  // Blocklists run beside authentication rather than after it; each has its own
  // budget and neither waits on the other. Skipped for this server talking to
  // itself, which no list has anything to say about.
  const screened = !spfExempt(ctx)
  const [results, ipListings, domainListings] = await Promise.all([
    authenticate(normalized, parsed, envelope, ctx),
    screened ? checkIp(ctx.remoteIp) : [],
    screened
      ? checkDomains(
          extractDomains({
            senders: [fromDomainOf(parsed), envelope.mailFrom.split("@")[1]],
            ...bodies,
          }),
        )
      : [],
  ])

  const verdict = score(
    normalized,
    {
      spf: results.spf,
      dkim: results.dkim,
      dmarc: results.dmarc,
      dmarcOverride: results.dmarcOverride,
      helo: ctx.helo,
      remoteIp: ctx.remoteIp,
      mailFrom: envelope.mailFrom,
      reverseDns: results.reverseDns,
      listings: [...ipListings, ...domainListings],
    },
    { parsed, bodies },
  )
  const sender = authenticatedFrom(parsed, envelope.mailFrom, results)

  const subject = mime.decodeWords(mime.headerValue(parsed.headers, "subject") ?? "")
  const messageId = mime.headerValue(parsed.headers, "message-id")

  // Counted toward the From domain's daily aggregate report. Not for this
  // machine talking to itself: 127.0.0.1 is not a source anyone can act on.
  const detail = results.dmarcDetail
  if (detail && !spfExempt(ctx)) {
    void recordDmarc({
      policy: detail.policy,
      headerFrom: detail.fromDomain,
      sourceIp: ctx.remoteIp,
      envelopeFrom: envelope.mailFrom,
      spf: { result: results.spf, domain: detail.spfDomain, aligned: detail.spfAligned },
      dkim: { result: results.dkim, domain: results.dkimDomain, aligned: detail.dkimAligned },
      // What was done, not what was asked for: nothing is refused on DMARC
      // here, and a failing message is quarantined only if it scored as junk.
      disposition: results.dmarc === "fail" && isJunk(verdict) ? "quarantine" : "none",
    })
  }

  // Reports are filed for each domain at most once, however many of its report
  // addresses the message was sent to.
  const ingested = new Set<string>()

  let accepted = 0
  let lastFailure: DeliveryOutcome | null = null

  for (const recipient of envelope.rcptTo) {
    if (isFblAddress(recipient)) {
      const result = await applyFeedback(normalized, mayBounceTo(results)).catch((e: unknown) => {
        console.error("[corsair] could not apply a feedback report:", (e as Error).message)
        return { applied: false, detail: "The report could not be processed." }
      })
      await db()
        .execute(
          from(mailLog).insert({
            direction: "inbound",
            status: "accepted",
            mail_from: envelope.mailFrom,
            rcpt_to: recipient,
            subject,
            message_id: messageId,
            size: normalized.length,
            remote_ip: ctx.remoteIp,
            remote_host: results.reverseDns,
            spf: results.spf,
            dkim: results.dkim,
            dmarc: results.dmarc,
            spam_score: verdict.score,
            code: 250,
            detail: result.detail,
          }),
        )
        .catch((e: unknown) => console.error("[corsair] mail_log insert failed:", e))
      accepted++
      continue
    }

    // Checked ahead of routing, so a catch-all or a mailbox called `bounces`
    // never files a report that belongs to the queue.
    const target = await bounceTarget(recipient)
    if (target) {
      const result = await applyReport(target, normalized).catch((e: unknown) => {
        console.error("[corsair] could not apply a delivery report:", (e as Error).message)
        return { applied: 0, detail: "The report could not be processed." }
      })
      await db()
        .execute(
          from(mailLog).insert({
            user_id: target.user_id,
            domain_id: target.domain_id,
            direction: "inbound",
            status: "accepted",
            mail_from: envelope.mailFrom,
            rcpt_to: recipient,
            subject,
            message_id: messageId,
            size: normalized.length,
            remote_ip: ctx.remoteIp,
            remote_host: results.reverseDns,
            spf: results.spf,
            dkim: results.dkim,
            dmarc: results.dmarc,
            spam_score: verdict.score,
            code: 250,
            detail: result.detail,
          }),
        )
        .catch((e: unknown) => console.error("[corsair] mail_log insert failed:", e))
      accepted++
      continue
    }

    const reportDomain = await reportTarget(recipient)
    let reportDetail: string | null = null
    if (reportDomain && !ingested.has(reportDomain.id)) {
      ingested.add(reportDomain.id)
      const filed = await ingestReports(reportDomain, normalized, parsed, mayBounceTo(results))
      reportDetail = filed.stored
        ? `Filed ${filed.stored} report(s).`
        : filed.refused.length
          ? `No report filed: ${filed.refused[0]}`.slice(0, 300)
          : null
    }

    const route = await resolveRecipient(recipient)
    let outcome: DeliveryOutcome
    // The one part of the verdict that depends on the recipient: whether this
    // mailbox has written to the (authenticated) sender.
    const own =
      route.kind === "mailbox" ? await forMailbox(verdict, route.address.id, sender) : verdict

    if (reportDomain && route.kind === "unknown") {
      outcome = { code: 250, status: "accepted", detail: reportDetail ?? "Report address." }
    } else if (route.kind === "mailbox") {
      outcome = await deliverToMailbox(route, normalized, envelope, ctx, results, own)
      // An attendee's answer, or the organizer changing a meeting that is
      // already on this mailbox's calendar. Not awaited and never throwing, like
      // `emit`: the mail is delivered whatever becomes of the calendar. Junk is
      // left out, and `sender` is null unless SPF or DKIM vouches for the From.
      if (outcome.code === 250 && !isJunk(own)) {
        void receiveScheduling({
          address: route.address,
          email: `${route.address.local_part}@${route.domain.name}`,
          raw: normalized,
          parsed,
          sender,
        })
      }
    } else if (route.kind === "forward") {
      outcome = await deliverToForward(route, normalized, envelope, ctx, results)
    } else {
      // The recipient existed at RCPT time and does not now. Rare, but a
      // deletion mid-transaction is exactly when it happens.
      outcome = { code: 550, status: "rejected", detail: "No such user here." }
    }

    const loggedDomain = route.kind === "unknown" ? (reportDomain ?? null) : route.domain
    const userId = loggedDomain
      ? await accountOf(route.kind === "unknown" ? null : route.address, loggedDomain.id)
      : null
    await db()
      .execute(
        from(mailLog).insert({
          user_id: userId,
          domain_id: loggedDomain?.id ?? null,
          address_id: route.kind === "unknown" ? null : (route.address?.id ?? null),
          direction: "inbound",
          status: outcome.status,
          mail_from: envelope.mailFrom,
          rcpt_to: recipient,
          subject,
          message_id: messageId,
          size: normalized.length,
          remote_ip: ctx.remoteIp,
          remote_host: results.reverseDns,
          spf: results.spf,
          dkim: results.dkim,
          dmarc: results.dmarc,
          spam_score: own.score,
          code: outcome.code,
          detail: outcome.detail,
        }),
      )
      .catch((e: unknown) => console.error("[corsair] mail_log insert failed:", e))

    // Fire-and-forget: a customer's endpoint must never hold up an SMTP
    // transaction, and a failure to notify must never fail a delivery.
    void emit({
      userId,
      domainId: loggedDomain?.id ?? null,
      type:
        outcome.code >= 400
          ? "message.rejected"
          : isJunk(own)
            ? "message.spam"
            : "message.received",
      data: {
        recipient,
        sender: envelope.mailFrom,
        subject,
        message_id: messageId,
        size: normalized.length,
        spam_score: own.score,
        authentication: { spf: results.spf, dkim: results.dkim, dmarc: results.dmarc },
        remote_ip: ctx.remoteIp,
        ...(outcome.code >= 400 ? { reason: outcome.detail, code: outcome.code } : {}),
      },
    })

    if (outcome.code < 400) accepted++
    else {
      lastFailure = outcome
      // A per-recipient failure inside a multi-recipient transaction cannot be
      // reported in the single reply to DATA, so it becomes a bounce.
      if (envelope.rcptTo.length > 1 && !mayBounceTo(results)) {
        console.warn(
          `[corsair] not bouncing to ${envelope.mailFrom}: spf=${results.spf} dkim=${results.dkim}, so the sender may be forged`,
        )
      } else if (envelope.rcptTo.length > 1) {
        await sendBounce({
          recipient,
          returnPath: envelope.mailFrom,
          code: outcome.code,
          status: outcome.code >= 500 ? "5.1.1" : "4.2.2",
          reason: outcome.detail,
          originalHeaders: normalized.slice(0, parsed.bodyStart),
          originalMessageId: messageId,
        }).catch(() => {})
      }
    }
  }

  if (accepted > 0) {
    return {
      code: 250,
      enhanced: "2.0.0",
      message: `Message accepted for ${accepted} recipient(s).`,
    }
  }
  return {
    code: lastFailure?.code ?? 550,
    enhanced: (lastFailure?.code ?? 550) >= 500 ? "5.0.0" : "4.0.0",
    message: lastFailure?.detail ?? "Message could not be delivered.",
  }
}

/** MX never relays, so the sender is only checked for a syntactically sane address. */
export const validateSender = async (address: string): Promise<Reply | null> => {
  if (!address) return null // the null sender is legal and means "this is a bounce"
  if (!address.includes("@") || address.startsWith("@")) {
    return { code: 501, enhanced: "5.1.7", message: "Sender address is not valid." }
  }
  return null
}

/** Exposed for the submission path, which signs on the way out. */
export const signingKeyFor = activeDkimKey
