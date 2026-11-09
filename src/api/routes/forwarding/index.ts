import { getR, json, putR, type Route } from "@wess/atlas/server"
import { z } from "zod"
import { emit } from "../../../events/index.ts"
import {
  forwardingFor,
  type Mailbox,
  mailboxAddress,
  mailboxForKey,
  setForwarding,
} from "../../../forwarding/index.ts"
import type { Forwarding } from "../../../forwarding/script/index.ts"
import { forwarding, senderOf } from "../../pipes/index.ts"

/**
 * Where a mailbox's incoming mail is copied, for an application holding a
 * `forwarding_access` key. See `src/forwarding`.
 */

const params = z.object({ address_id: z.string().uuid() })

const body = (mailbox: Mailbox, f: Forwarding) => ({
  object: "forwarding" as const,
  address_id: mailbox.id,
  address: mailboxAddress(mailbox),
  targets: f.targets,
  keep_copy: f.keepCopy,
})

export const forwardingRoutes: Route[] = [
  getR(
    "/api/forwarding/:address_id",
    { params, before: forwarding, assigns: {} as never },
    async (c) => {
      const mailbox = await mailboxForKey(c.params.address_id, senderOf(c))
      return json(c, 200, body(mailbox, await forwardingFor(mailbox)))
    },
  ),

  putR(
    "/api/forwarding/:address_id",
    {
      params,
      body: z.object({
        // The cap of ten is enforced after normalising; this bound only keeps a
        // hostile body from being walked at all.
        targets: z.array(z.string().max(320)).max(100),
        keep_copy: z.boolean().optional(),
      }),
      before: forwarding,
      assigns: {} as never,
    },
    async (c) => {
      const key = senderOf(c)
      const mailbox = await mailboxForKey(c.params.address_id, key)
      const result = await setForwarding(mailbox, c.body.targets, c.body.keep_copy ?? true)
      const out = body(mailbox, result)
      void emit({
        userId: mailbox.ownerId,
        type: "address.forwarding_changed",
        domainId: mailbox.domainId,
        data: {
          address_id: out.address_id,
          address: out.address,
          targets: out.targets,
          keep_copy: out.keep_copy,
          api_key_id: key.keyId,
        },
      })
      return json(c, 200, out)
    },
  ),
]
