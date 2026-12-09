import { getR, json, postR, type Route } from "@wess/atlas/server"
import { z } from "zod"
import { issueSession, sessionCookie } from "../../../auth/index.ts"
import { num } from "../../../db/index.ts"
import { forbidden, invalidParameter, notFound } from "../../../errors/index.ts"
import {
  availability,
  claimMailbox,
  freePlan,
  mailboxOf,
  openDomains,
} from "../../../mailboxes/index.ts"
import { entitlementOf, formatBytes, usageOf } from "../../../plans/index.ts"
import { userObject } from "../../../serialize/index.ts"
import { webmailUrl } from "../../../webmailhost/index.ts"
import { authed, ipOf, principalOf, publicLimit } from "../../pipes/index.ts"

const availableQuery = z.object({ local: z.string().max(64), domain: z.string().max(253) })

/**
 * Free addresses on a shared domain. See src/mailboxes.
 *
 * Whether a name is free is answered to anyone, as every mail service that
 * lets you pick a name does: the claim itself would say so. It is behind the
 * same per-IP limit as sign-in.
 */
export const mailboxRoutes: Route[] = [
  getR("/api/mailboxes/domains", { before: [publicLimit], assigns: {} as never }, async (c) => {
    const plan = await freePlan()
    return json(c, 200, {
      object: "list",
      data: (await openDomains()).map((d) => ({ object: "open_domain", name: d.name })),
      // What a new address gets, so the page does not promise a number the
      // operator has since changed. Null when no plan has the FREE_PLAN key.
      free_plan: plan
        ? {
            storage: formatBytes(num(plan.storage_bytes)),
            daily_send_limit: plan.daily_out,
          }
        : null,
    })
  }),

  getR("/api/mailboxes/available", { before: [publicLimit], assigns: {} as never }, async (c) => {
    const query = availableQuery.safeParse(c.query ?? {})
    if (!query.success) throw invalidParameter("Give a name as local and a domain as domain.")
    const answer = await availability(query.data.local, query.data.domain)
    return json(c, 200, { object: "availability", ...answer })
  }),

  postR(
    "/api/mailboxes",
    {
      body: z.object({
        local_part: z.string().max(64),
        domain: z.string().max(253),
        password: z.string().min(12).max(200),
        name: z.string().max(120).optional(),
        recovery_email: z.string().email().max(320).optional(),
        // Left empty by a person; filled by a form-filling bot that does not
        // read CSS. Refused with the same answer as a closed domain.
        website: z.string().max(200).optional(),
      }),
      before: [publicLimit],
      assigns: {} as never,
    },
    async (c) => {
      if (c.body.website) throw notFound("Addresses are not offered on that domain.")
      const { user } = await claimMailbox({
        localPart: c.body.local_part,
        domain: c.body.domain,
        password: c.body.password,
        name: c.body.name,
        recoveryEmail: c.body.recovery_email,
        ip: ipOf(c as never),
      })
      const session = await issueSession(user.id, {
        ip: ipOf(c as never),
        userAgent: c.headers.get("user-agent"),
      })
      const response = json(c, 201, userObject(user))
      return {
        ...response,
        respHeaders: new Headers([
          ...response.respHeaders,
          ["set-cookie", sessionCookie(session.token)],
        ]),
      }
    },
  ),

  /** The signed-in account's free mailbox: what the panel's home shows it. */
  getR("/api/mailbox", { before: authed, assigns: {} as never }, async (c) => {
    const userId = principalOf(c).userId
    const held = await mailboxOf(userId)
    if (!held) throw forbidden("This account does not hold a mailbox on a shared domain.")
    const [usage, entitlement] = await Promise.all([usageOf(userId), entitlementOf(userId)])
    return json(c, 200, {
      object: "mailbox",
      address: `${held.address.local_part}@${held.domain.name}`,
      address_id: held.address.id,
      webmail_url: webmailUrl(held.domain.name) ?? "/webmail",
      plan: { key: entitlement.plan.key, name: entitlement.plan.name },
      storage: {
        used: usage.bytesUsed,
        limit: usage.storageBytes,
        used_label: formatBytes(usage.bytesUsed),
        limit_label: formatBytes(usage.storageBytes),
      },
      sent_today: usage.sentToday,
      daily_send_limit: entitlement.dailyOut,
    })
  }),
]
