import { db } from "../db/index.ts"
import { conflict, invalidParameter, notFound } from "../errors/index.ts"
import { findScript, saveScript } from "../managesieve/scripts/index.ts"
import { compile } from "../sieve/index.ts"
import { buildScript, type Forwarding, parseScript, scriptName } from "./script/index.ts"
import { normalizeTargets } from "./targets/index.ts"

/**
 * Copies of a mailbox's incoming mail to outside addresses, set by an
 * application holding a `forwarding_access` key rather than by the owner in
 * the panel.
 *
 * It is an ordinary Sieve filter, owned by the domain's owner and named
 * `forward-<address id>`, made active on the mailbox. Redirect already gets SRS
 * and an ARC seal on the way out, and the filter shows up in the panel and over
 * ManageSieve like any other, so nothing about delivery is new.
 */

export type Mailbox = {
  id: string
  localPart: string
  type: string
  domainId: string
  domain: string
  ownerId: string
  filterId: string | null
}

export const mailboxAddress = (m: Mailbox): string => `${m.localPart}@${m.domain}`

const FORWARDABLE = new Set(["standard", "catchall"])

export const findMailbox = (addressId: string): Promise<Mailbox | null> =>
  db().one<Mailbox>({
    text: `SELECT a.id, a.local_part AS "localPart", a.type, a.domain_id AS "domainId",
                  d.name AS domain, d.user_id AS "ownerId", a.filter_id AS "filterId"
             FROM addresses a JOIN domains d ON d.id = a.domain_id
            WHERE a.id = $1`,
    values: [addressId],
  })

/**
 * The mailbox, as an API key may see it. The key's account must own the domain
 * outright (no system-administrator reach, unlike `ownedDomain`), and a key
 * scoped to one domain sees nothing else. Every refusal is the same 404, so a
 * key cannot learn which address ids exist on other accounts.
 */
export const mailboxForKey = async (
  addressId: string,
  key: { userId: string; domainId: string | null },
): Promise<Mailbox> => {
  const mailbox = await findMailbox(addressId)
  if (
    !mailbox ||
    mailbox.ownerId !== key.userId ||
    (key.domainId !== null && key.domainId !== mailbox.domainId)
  ) {
    throw notFound("Address not found.")
  }
  assertForwardable(mailbox)
  return mailbox
}

const assertForwardable = (mailbox: Mailbox): void => {
  // Aliases and groups already forward by their destinations, and an agent's
  // mail is read by its agent; a Sieve filter does not run on any of them.
  if (!FORWARDABLE.has(mailbox.type)) {
    throw invalidParameter(
      "Forwarding can only be set on a mailbox, not an alias, group, or agent.",
    )
  }
}

const activeFilter = (mailbox: Mailbox) =>
  mailbox.filterId
    ? db().one<{ id: string; name: string; script: string }>({
        text: "SELECT id, name, script FROM filters WHERE id = $1",
        values: [mailbox.filterId],
      })
    : Promise.resolve(null)

const NONE: Forwarding = { targets: [], keepCopy: true }

/** What is forwarded now: only the generated script counts, and only while it is the active one. */
export const forwardingFor = async (mailbox: Mailbox): Promise<Forwarding> => {
  const filter = await activeFilter(mailbox)
  return filter?.name === scriptName(mailbox.id) ? parseScript(filter.script) : NONE
}

/**
 * Refuses every target on a domain this server hosts, the mailbox's own
 * included. A local target can be an alias, a group, or another mailbox with
 * its own forwarding, and any of them can point back here; the loop cap would
 * end it, but only after thirty hops of queue rows. The API is for copies to
 * the outside, so the simple rule is also the honest one.
 */
const refuseLocal = async (mailbox: Mailbox, targets: string[]): Promise<void> => {
  // Checked first only for the clearer message; the hosted-domain rule covers it.
  // `local+tag@` is the same mailbox.
  const [base, host] = [mailbox.localPart.toLowerCase(), mailbox.domain.toLowerCase()]
  for (const t of targets) {
    const at = t.lastIndexOf("@")
    if (t.slice(at + 1) === host && t.slice(0, at).split("+")[0] === base) {
      throw invalidParameter("A mailbox cannot forward to itself.")
    }
  }

  const hosts = [...new Set(targets.map((t) => t.slice(t.lastIndexOf("@") + 1)))]
  const hosted = await db().all<{ name: string }>({
    text: "SELECT name FROM domains WHERE name IN (SELECT jsonb_array_elements_text($1::jsonb))",
    values: [hosts],
  })
  if (hosted.length) {
    throw invalidParameter(
      `Forwarding is for addresses outside this server, and ${hosted[0]!.name} is hosted here.`,
    )
  }
}

const clear = async (mailbox: Mailbox, name: string): Promise<Forwarding> => {
  await db().execute({
    text: `UPDATE addresses SET filter_id = NULL, updated_at = now()
            WHERE id = $1
              AND filter_id IN (SELECT id FROM filters WHERE user_id = $2 AND name = $3)`,
    values: [mailbox.id, mailbox.ownerId, name],
  })
  await db().execute({
    text: "DELETE FROM filters WHERE user_id = $1 AND name = $2",
    values: [mailbox.ownerId, name],
  })
  return NONE
}

/**
 * Replaces the mailbox's forwarding. An empty list turns it off.
 *
 * Never overwrites a filter the owner chose: a mailbox already running some
 * other script is a 409, and the owner decides. The switch to the generated
 * script is one conditional UPDATE, so a filter set between the check and the
 * write still wins.
 */
export const setForwarding = async (
  mailbox: Mailbox,
  rawTargets: readonly string[],
  keepCopy: boolean,
): Promise<Forwarding> => {
  assertForwardable(mailbox)
  const targets = normalizeTargets(rawTargets)
  const name = scriptName(mailbox.id)

  // Clearing never conflicts: it only ever touches the generated script.
  if (!targets.length) return clear(mailbox, name)

  const current = await activeFilter(mailbox)
  if (current && current.name !== name) {
    throw conflict(
      `This mailbox already runs the filter "${current.name}". Its owner has to turn that off before forwarding can be set here.`,
    )
  }
  await refuseLocal(mailbox, targets)

  const script = buildScript(targets, keepCopy)
  const compiled = compile(script)
  if (!compiled.ok) throw invalidParameter(`Forwarding script does not compile: ${compiled.error}`)

  // No `requireFeature("custom_filters")`. That gate prices a customer writing
  // their own scripts; this one is generated, fixed in shape, and does nothing
  // an alias could not, so it is not the feature being sold.
  await saveScript(mailbox.ownerId, name, script)
  const saved = await findScript(mailbox.ownerId, name)
  if (!saved) throw conflict("The forwarding filter was removed while it was being saved.")

  const activated = await db().one<{ id: string }>({
    text: `UPDATE addresses SET filter_id = $2, updated_at = now()
            WHERE id = $1 AND (filter_id IS NULL OR filter_id = $2)
        RETURNING id`,
    values: [mailbox.id, saved.id],
  })
  if (!activated) {
    await db().execute({
      text: "DELETE FROM filters WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM addresses WHERE filter_id = $1)",
      values: [saved.id],
    })
    throw conflict("This mailbox's filter changed while forwarding was being set. Try again.")
  }

  return { targets, keepCopy }
}
