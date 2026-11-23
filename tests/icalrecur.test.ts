import { describe, expect, test } from "bun:test"
import { describeRule, occurrencesOf, parseRule } from "../src/ical/recur/index.ts"

/**
 * The recurrence walk, against the worked examples of RFC 5545 3.8.5.3.
 *
 * Those examples are the closest thing recurrence has to a conformance suite:
 * every client's rule editor was checked against them, so agreeing with them is
 * agreeing with the clients. The expected dates below are copied from the RFC,
 * not produced by this code.
 */

const at = (text: string): number => {
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/)
  if (!m) throw new Error(`bad date ${text}`)
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 9),
    Number(m[5] ?? 0),
  )
}

const show = (wall: number): string => {
  const iso = new Date(wall).toISOString()
  return iso.slice(11, 16) === "09:00"
    ? iso.slice(0, 10)
    : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

const take = (rule: string, start: string, count: number, until?: string): string[] => {
  const out: string[] = []
  const options = until ? { until: at(until) } : {}
  for (const wall of occurrencesOf(parseRule(rule), at(start), options)) {
    out.push(show(wall))
    if (out.length >= count) break
  }
  return out
}

const days = (year: number, month: number, ...list: number[]): string[] =>
  list.map((d) => `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`)

describe("RFC 5545 examples: daily and weekly", () => {
  test("daily for 10 occurrences", () => {
    expect(take("FREQ=DAILY;COUNT=10", "1997-09-02", 99)).toEqual(
      days(1997, 9, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11),
    )
  })

  test("daily until a date", () => {
    const all = take("FREQ=DAILY", "1997-09-02", 999, "1997-12-23 19:00")
    expect(all.length).toBe(113)
    expect(all.at(-1)).toBe("1997-12-23")
  })

  test("every other day", () => {
    expect(take("FREQ=DAILY;INTERVAL=2", "1997-09-02", 5)).toEqual(days(1997, 9, 2, 4, 6, 8, 10))
  })

  test("every 10 days, 5 occurrences", () => {
    expect(take("FREQ=DAILY;INTERVAL=10;COUNT=5", "1997-09-02", 99)).toEqual([
      ...days(1997, 9, 2, 12, 22),
      ...days(1997, 10, 2, 12),
    ])
  })

  test("every day in January for three years, written two ways", () => {
    const yearly = take(
      "FREQ=YEARLY;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA",
      "1998-01-01",
      999,
      "2000-01-31 09:00",
    )
    const daily = take("FREQ=DAILY;BYMONTH=1", "1998-01-01", 999, "2000-01-31 09:00")
    expect(yearly.length).toBe(93)
    expect(yearly).toEqual(daily)
    expect(yearly[31]).toBe("1999-01-01")
  })

  test("weekly for 10 occurrences", () => {
    expect(take("FREQ=WEEKLY;COUNT=10", "1997-09-02", 99)).toEqual([
      ...days(1997, 9, 2, 9, 16, 23, 30),
      ...days(1997, 10, 7, 14, 21, 28),
      ...days(1997, 11, 4),
    ])
  })

  test("every other week", () => {
    expect(take("FREQ=WEEKLY;INTERVAL=2;WKST=SU", "1997-09-02", 6)).toEqual([
      ...days(1997, 9, 2, 16, 30),
      ...days(1997, 10, 14, 28),
      ...days(1997, 11, 11),
    ])
  })

  test("weekly on Tuesday and Thursday for five weeks", () => {
    expect(take("FREQ=WEEKLY;COUNT=10;WKST=SU;BYDAY=TU,TH", "1997-09-02", 99)).toEqual([
      ...days(1997, 9, 2, 4, 9, 11, 16, 18, 23, 25, 30),
      ...days(1997, 10, 2),
    ])
  })

  test("every other week on Monday, Wednesday and Friday until a date", () => {
    const all = take(
      "FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=MO,WE,FR",
      "1997-09-01",
      999,
      "1997-12-23 19:00",
    )
    expect(all).toEqual([
      ...days(1997, 9, 1, 3, 5, 15, 17, 19, 29),
      ...days(1997, 10, 1, 3, 13, 15, 17, 27, 29, 31),
      ...days(1997, 11, 10, 12, 14, 24, 26, 28),
      ...days(1997, 12, 8, 10, 12, 22),
    ])
  })

  test("every other week on Tuesday and Thursday, 8 occurrences", () => {
    expect(take("FREQ=WEEKLY;INTERVAL=2;COUNT=8;WKST=SU;BYDAY=TU,TH", "1997-09-02", 99)).toEqual([
      ...days(1997, 9, 2, 4, 16, 18, 30),
      ...days(1997, 10, 2, 14, 16),
    ])
  })

  test("the week start changes which weeks an every-other-week rule lands in", () => {
    expect(take("FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO", "1997-08-05", 99)).toEqual(
      days(1997, 8, 5, 10, 19, 24),
    )
    expect(take("FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU", "1997-08-05", 99)).toEqual(
      days(1997, 8, 5, 17, 19, 31),
    )
  })
})

describe("RFC 5545 examples: monthly", () => {
  test("the first Friday for 10 occurrences", () => {
    expect(take("FREQ=MONTHLY;COUNT=10;BYDAY=1FR", "1997-09-05", 99)).toEqual([
      "1997-09-05",
      "1997-10-03",
      "1997-11-07",
      "1997-12-05",
      "1998-01-02",
      "1998-02-06",
      "1998-03-06",
      "1998-04-03",
      "1998-05-01",
      "1998-06-05",
    ])
  })

  test("every other month on the first and last Sunday", () => {
    expect(take("FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU", "1997-09-07", 99)).toEqual([
      ...days(1997, 9, 7, 28),
      ...days(1997, 11, 2, 30),
      ...days(1998, 1, 4, 25),
      ...days(1998, 3, 1, 29),
      ...days(1998, 5, 3, 31),
    ])
  })

  test("the second-to-last Monday for 6 months", () => {
    expect(take("FREQ=MONTHLY;COUNT=6;BYDAY=-2MO", "1997-09-22", 99)).toEqual([
      "1997-09-22",
      "1997-10-20",
      "1997-11-17",
      "1997-12-22",
      "1998-01-19",
      "1998-02-16",
    ])
  })

  test("the third-to-last day of the month", () => {
    expect(take("FREQ=MONTHLY;BYMONTHDAY=-3", "1997-09-28", 6)).toEqual([
      "1997-09-28",
      "1997-10-29",
      "1997-11-28",
      "1997-12-29",
      "1998-01-29",
      "1998-02-26",
    ])
  })

  test("the 2nd and 15th for 10 occurrences", () => {
    expect(take("FREQ=MONTHLY;COUNT=10;BYMONTHDAY=2,15", "1997-09-02", 99)).toEqual([
      ...days(1997, 9, 2, 15),
      ...days(1997, 10, 2, 15),
      ...days(1997, 11, 2, 15),
      ...days(1997, 12, 2, 15),
      ...days(1998, 1, 2, 15),
    ])
  })

  test("the first and last day of the month", () => {
    expect(take("FREQ=MONTHLY;COUNT=10;BYMONTHDAY=1,-1", "1997-09-30", 99)).toEqual([
      "1997-09-30",
      ...days(1997, 10, 1, 31),
      ...days(1997, 11, 1, 30),
      ...days(1997, 12, 1, 31),
      ...days(1998, 1, 1, 31),
      "1998-02-01",
    ])
  })

  test("every 18 months on the 10th through the 15th", () => {
    expect(
      take("FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15", "1997-09-10", 99),
    ).toEqual([...days(1997, 9, 10, 11, 12, 13, 14, 15), ...days(1999, 3, 10, 11, 12, 13)])
  })

  test("every Tuesday, every other month", () => {
    expect(take("FREQ=MONTHLY;INTERVAL=2;BYDAY=TU", "1997-09-02", 11)).toEqual([
      ...days(1997, 9, 2, 9, 16, 23, 30),
      ...days(1997, 11, 4, 11, 18, 25),
      ...days(1998, 1, 6, 13),
    ])
  })

  test("Friday the 13th", () => {
    // DTSTART is always an occurrence; the RFC's example excludes it with an EXDATE
    expect(take("FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13", "1997-09-02", 6).slice(1)).toEqual([
      "1998-02-13",
      "1998-03-13",
      "1998-11-13",
      "1999-08-13",
      "2000-10-13",
    ])
  })

  test("the first Saturday that follows the first Sunday", () => {
    expect(take("FREQ=MONTHLY;BYDAY=SA;BYMONTHDAY=7,8,9,10,11,12,13", "1997-09-13", 6)).toEqual([
      "1997-09-13",
      "1997-10-11",
      "1997-11-08",
      "1997-12-13",
      "1998-01-10",
      "1998-02-07",
    ])
  })

  test("the third instance of Tuesday, Wednesday or Thursday", () => {
    expect(take("FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3", "1997-09-04", 99)).toEqual([
      "1997-09-04",
      "1997-10-07",
      "1997-11-06",
    ])
  })

  test("the second-to-last weekday of the month", () => {
    expect(take("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2", "1997-09-29", 7)).toEqual([
      "1997-09-29",
      "1997-10-30",
      "1997-11-27",
      "1997-12-30",
      "1998-01-29",
      "1998-02-26",
      "1998-03-30",
    ])
  })

  test("a day a month does not have is skipped, not moved", () => {
    expect(take("FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5", "2007-01-15", 99)).toEqual([
      ...days(2007, 1, 15, 30),
      ...days(2007, 2, 15),
      ...days(2007, 3, 15, 30),
    ])
    // the 31st, from a start on the 31st: only the months that have one
    expect(take("FREQ=MONTHLY", "2026-01-31", 4)).toEqual([
      "2026-01-31",
      "2026-03-31",
      "2026-05-31",
      "2026-07-31",
    ])
  })
})

describe("RFC 5545 examples: yearly", () => {
  test("June and July for 10 occurrences", () => {
    expect(take("FREQ=YEARLY;COUNT=10;BYMONTH=6,7", "1997-06-10", 99)).toEqual(
      [1997, 1998, 1999, 2000, 2001].flatMap((y) => [`${y}-06-10`, `${y}-07-10`]),
    )
  })

  test("every other year in January, February and March", () => {
    expect(take("FREQ=YEARLY;INTERVAL=2;COUNT=10;BYMONTH=1,2,3", "1997-03-10", 99)).toEqual([
      "1997-03-10",
      ...[1999, 2001, 2003].flatMap((y) => [`${y}-01-10`, `${y}-02-10`, `${y}-03-10`]),
    ])
  })

  test("every third year on the 1st, 100th and 200th day", () => {
    expect(take("FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200", "1997-01-01", 99)).toEqual([
      "1997-01-01",
      "1997-04-10",
      "1997-07-19",
      "2000-01-01",
      "2000-04-09",
      "2000-07-18",
      "2003-01-01",
      "2003-04-10",
      "2003-07-19",
      "2006-01-01",
    ])
  })

  test("the 20th Monday of the year", () => {
    expect(take("FREQ=YEARLY;BYDAY=20MO", "1997-05-19", 3)).toEqual([
      "1997-05-19",
      "1998-05-18",
      "1999-05-17",
    ])
  })

  test("Monday of week number 20", () => {
    expect(take("FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO", "1997-05-12", 3)).toEqual([
      "1997-05-12",
      "1998-05-11",
      "1999-05-17",
    ])
  })

  test("every Thursday in March", () => {
    expect(take("FREQ=YEARLY;BYMONTH=3;BYDAY=TH", "1997-03-13", 11)).toEqual([
      ...days(1997, 3, 13, 20, 27),
      ...days(1998, 3, 5, 12, 19, 26),
      ...days(1999, 3, 4, 11, 18, 25),
    ])
  })

  test("every Thursday in June, July and August", () => {
    expect(take("FREQ=YEARLY;BYDAY=TH;BYMONTH=6,7,8", "1997-06-05", 13)).toEqual([
      ...days(1997, 6, 5, 12, 19, 26),
      ...days(1997, 7, 3, 10, 17, 24, 31),
      ...days(1997, 8, 7, 14, 21, 28),
    ])
  })

  test("US presidential election day", () => {
    expect(
      take("FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8", "1996-11-05", 3),
    ).toEqual(["1996-11-05", "2000-11-07", "2004-11-02"])
  })

  test("the 29th of February only in leap years", () => {
    expect(take("FREQ=YEARLY", "2024-02-29", 3)).toEqual(["2024-02-29", "2028-02-29", "2032-02-29"])
  })
})

describe("RFC 5545 examples: within a day", () => {
  test("every 3 hours from 9 to 5", () => {
    expect(take("FREQ=HOURLY;INTERVAL=3", "1997-09-02", 99, "1997-09-02 17:00")).toEqual([
      "1997-09-02",
      "1997-09-02 12:00",
      "1997-09-02 15:00",
    ])
  })

  test("every 15 minutes for 6 occurrences", () => {
    expect(take("FREQ=MINUTELY;INTERVAL=15;COUNT=6", "1997-09-02", 99)).toEqual([
      "1997-09-02",
      "1997-09-02 09:15",
      "1997-09-02 09:30",
      "1997-09-02 09:45",
      "1997-09-02 10:00",
      "1997-09-02 10:15",
    ])
  })

  test("every hour and a half", () => {
    expect(take("FREQ=MINUTELY;INTERVAL=90;COUNT=4", "1997-09-02", 99)).toEqual([
      "1997-09-02",
      "1997-09-02 10:30",
      "1997-09-02 12:00",
      "1997-09-02 13:30",
    ])
  })

  test("every 20 minutes from 9:00 to 16:40, written two ways", () => {
    const daily = take(
      "FREQ=DAILY;BYHOUR=9,10,11,12,13,14,15,16;BYMINUTE=0,20,40",
      "1997-09-02",
      30,
    )
    const minutely = take(
      "FREQ=MINUTELY;INTERVAL=20;BYHOUR=9,10,11,12,13,14,15,16",
      "1997-09-02",
      30,
    )
    expect(daily).toEqual(minutely)
    expect(daily.slice(0, 3)).toEqual(["1997-09-02", "1997-09-02 09:20", "1997-09-02 09:40"])
    expect(daily[23]).toBe("1997-09-02 16:40")
    expect(daily[24]).toBe("1997-09-03")
  })
})

describe("bounds", () => {
  test("a rule that can never match ends instead of spinning", () => {
    const started = performance.now()
    expect(take("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30", "2026-01-01", 5)).toEqual(["2026-01-01"])
    expect(take("FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30", "2026-01-01", 5)).toEqual(["2026-01-01"])
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  test("a window far from the start is reached without walking there", () => {
    const rule = parseRule("FREQ=MINUTELY")
    const from = at("2026-11-23")
    const started = performance.now()
    const seen: number[] = []
    for (const wall of occurrencesOf(rule, at("1990-01-01"), { from })) {
      if (wall >= from) seen.push(wall)
      if (seen.length >= 3) break
    }
    expect(seen.map(show)).toEqual(["2026-11-23", "2026-11-23 09:01", "2026-11-23 09:02"])
    expect(performance.now() - started).toBeLessThan(500)
  })

  test("a count is spent in order even with a window hint", () => {
    const rule = parseRule("FREQ=DAILY;COUNT=5")
    const all = [...occurrencesOf(rule, at("2026-01-01"), { from: at("2026-06-01") })]
    expect(all.map(show)).toEqual(days(2026, 1, 1, 2, 3, 4, 5))
  })

  test("a malformed rule is refused", () => {
    for (const bad of [
      "INTERVAL=2",
      "FREQ=SOMETIMES",
      "FREQ=DAILY;INTERVAL=0",
      "FREQ=MONTHLY;BYMONTHDAY=32",
      "FREQ=WEEKLY;BYDAY=XX",
      "FREQ=DAILY;UNTIL=tomorrow",
      "FREQ=DAILY;BYHOUR=24",
    ]) {
      expect(() => parseRule(bad)).toThrow()
    }
  })
})

describe("describeRule", () => {
  const say = (rule: string) => describeRule(parseRule(rule))

  test("the rules an editor produces read as a sentence", () => {
    expect(say("FREQ=DAILY")).toBe("Every day")
    expect(say("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR")).toBe("Every weekday")
    expect(say("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH")).toBe("Every 2 weeks on Tuesday and Thursday")
    expect(say("FREQ=MONTHLY;BYDAY=1FR;COUNT=10")).toBe("Every month on the first Friday, 10 times")
    expect(say("FREQ=YEARLY;UNTIL=20301231")).toBe("Every year, until Dec 31, 2030")
  })

  test("anything it cannot put into honest words is just 'Repeats'", () => {
    expect(say("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2")).toBe("Repeats")
    expect(say("FREQ=MINUTELY;INTERVAL=15")).toBe("Repeats")
  })
})
