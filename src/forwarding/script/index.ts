/**
 * The Sieve script that carries a mailbox's forwarding.
 *
 * The script is the only record of the targets: there is no table beside it to
 * drift. That works because this module both writes and reads the one shape
 * below, and `normalizeTargets` has already refused anything that could break
 * out of a quoted string (no quote, backslash, or control character).
 *
 * Spam is never forwarded. `X-Spam-Status` is stamped by `spamHeaders` before
 * the filter runs, and a header test matches if *any* copy does, so a sender
 * who adds their own `X-Spam-Status: No` cannot hide our `Yes`; one who adds a
 * forged `Yes` only stops their own message being forwarded. Spam takes the
 * explicit keep and lands in Junk, so nothing is lost when keep_copy is off.
 *
 * Plain `redirect` cancels the implicit keep and there is no `:copy`, so the
 * mailbox's own copy is an explicit top-level `keep;`.
 */

export const SCRIPT_PREFIX = "forward-"

export const scriptName = (addressId: string): string => `${SCRIPT_PREFIX}${addressId}`

export const buildScript = (targets: readonly string[], keepCopy: boolean): string =>
  [
    "# Managed by the forwarding API. Changes here are replaced on its next update.",
    'if header :matches "X-Spam-Status" "Yes*" {',
    "  keep;",
    "  stop;",
    "}",
    ...targets.map((t) => `redirect "${t}";`),
    ...(keepCopy ? ["keep;"] : []),
    "",
  ].join("\n")

export type Forwarding = { targets: string[]; keepCopy: boolean }

/** Reads back what `buildScript` wrote. Only unindented lines count: the spam branch's `keep;` is not the copy. */
export const parseScript = (script: string): Forwarding => ({
  targets: [...script.matchAll(/^redirect "([^"\\]+)";$/gm)].map((m) => m[1]!),
  keepCopy: /^keep;$/m.test(script),
})
