import { invalidParameter } from "../../errors/index.ts"
import { isSafeAddress } from "../../mime/index.ts"

export const MAX_TARGETS = 10

// A plain hostname with at least one dot. No address literals: `[1.2.3.4]` would
// let a key point a mailbox at an arbitrary host, MX or not.
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

/**
 * Trimmed, lowercased, deduplicated, and safe to quote in a Sieve string and
 * to write into `RCPT TO:<…>`. Throws on the first bad one rather than dropping
 * it, so a caller never believes a typo is being forwarded to.
 */
export const normalizeTargets = (raw: readonly string[]): string[] => {
  const out: string[] = []
  for (const value of raw) {
    const target = value.trim().toLowerCase()
    const host = target.slice(target.lastIndexOf("@") + 1)
    if (!isSafeAddress(target) || !HOST.test(host)) {
      throw invalidParameter(`${JSON.stringify(value.slice(0, 80))} is not a valid email address.`)
    }
    if (!out.includes(target)) out.push(target)
  }
  if (out.length > MAX_TARGETS) {
    throw invalidParameter(`At most ${MAX_TARGETS} forwarding addresses.`)
  }
  return out
}
