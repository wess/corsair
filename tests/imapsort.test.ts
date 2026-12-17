import { describe, expect, test } from "bun:test"
import { type Candidate, parseSortKeys, sortCandidates } from "../src/imap/search/index.ts"
import type { Message } from "../src/schema/index.ts"

/**
 * SORT without a database. Deliveries often land in the same millisecond, and
 * then ARRIVAL has to fall back to UID order with REVERSE still applied: the
 * sequence tie-break ignores REVERSE, so leaning on it turned "newest first"
 * into "oldest first" whenever the clock didn't move.
 */

const at = new Date("2026-12-17T12:00:00.000Z")
const candidate = (sequence: number, uid: number, date = at): Candidate => ({
  sequence,
  message: { uid: BigInt(uid), internal_date: date } as unknown as Message,
})

const order = (keys: string, list: Candidate[]) =>
  sortCandidates(list, parseSortKeys(keys)).map((c) => c.sequence)

describe("SORT ARRIVAL", () => {
  const same = [candidate(1, 10), candidate(2, 11), candidate(3, 12)]

  test("messages from one millisecond come in UID order", () => {
    expect(order("(ARRIVAL)", same)).toEqual([1, 2, 3])
  })

  test("and REVERSE turns that round", () => {
    expect(order("(REVERSE ARRIVAL)", same)).toEqual([3, 2, 1])
  })

  test("the date still decides when it differs", () => {
    const later = new Date(at.getTime() + 1000)
    // the lower UID arrived later, as an APPEND with an explicit date can
    const list = [candidate(1, 10, later), candidate(2, 11)]
    expect(order("(ARRIVAL)", list)).toEqual([2, 1])
    expect(order("(REVERSE ARRIVAL)", list)).toEqual([1, 2])
  })
})
