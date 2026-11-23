import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react"
import {
  addDays,
  byTime,
  dayTitle,
  fullDay,
  hourLabel,
  monthDay,
  monthGrid,
  onDay,
  type Placed,
  sameDay,
  startOfDay,
  timeLabel,
  weekdayName,
  ymd,
} from "./dates.ts"

/**
 * The three ways of looking at a calendar: a month of days, a week of hours,
 * and a plain list.
 *
 * An event's colour says which calendar it is on and nothing else. It is drawn
 * as a bar and a faint tint with the title in the ordinary text colour, so a
 * calendar somebody made pale yellow on their phone is as readable here as one
 * made navy.
 */

export type ViewProps = {
  anchor: Date
  first: number
  events: Placed[]
  colorFor: (calendarId: string) => string
  onOpen: (event: Placed) => void
  onCreate: (start: Date, allDay: boolean) => void
  onShowDay: (day: Date) => void
}

const tint = (color: string): CSSProperties => ({ "--cal": color }) as CSSProperties

/** Cancelled, or declined by this mailbox: still shown, visibly not happening. */
const struck = (event: Placed): boolean =>
  event.status === "cancelled" || event.my_status === "declined"

/** Not settled yet: an invitation still unanswered, or answered "maybe". */
const unsure = (event: Placed): boolean =>
  !struck(event) &&
  (event.my_status === "needs-action" ||
    event.my_status === "tentative" ||
    event.status === "tentative")

const chipClass = (event: Placed): string =>
  `cal-chip${struck(event) ? " struck" : ""}${unsure(event) ? " unsure" : ""}`

const describe = (event: Placed): string =>
  `${event.summary}, ${event.all_day ? "all day" : timeLabel(event.from)}${
    struck(event) ? ", cancelled or declined" : unsure(event) ? ", not confirmed" : ""
  }`

const Chip = ({ event, color, onOpen }: { event: Placed; color: string; onOpen: () => void }) => (
  <button
    type="button"
    className={chipClass(event)}
    style={tint(color)}
    onClick={onOpen}
    aria-label={describe(event)}
    title={event.summary}
  >
    {!event.all_day && <span className="cal-chip-time">{timeLabel(event.from)}</span>}
    <span className="truncate">{event.summary}</span>
  </button>
)

const eventsOn = (events: Placed[], day: Date): Placed[] =>
  events.filter((e) => onDay(e, day)).sort(byTime)

/**
 * A day picked from a grid has no time of day. Nine in the morning is a guess,
 * and a guess that is easier to correct than midnight.
 */
const atNine = (day: Date): Date => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9)

// month

/** How many events a day's cell lists before the rest collapse into a count. */
const MONTH_ROWS = 3

/** The day a month opens on: today when it is this month, otherwise its first. */
const homeDay = (month: Date): Date => {
  const now = startOfDay(new Date())
  return now.getMonth() === month.getMonth() && now.getFullYear() === month.getFullYear()
    ? now
    : month
}

export const MonthView = ({
  anchor,
  first,
  events,
  colorFor,
  onOpen,
  onCreate,
  onShowDay,
  compact,
}: ViewProps & { compact: boolean }) => {
  const days = useMemo(() => monthGrid(anchor, first), [anchor, first])
  const today = startOfDay(new Date())
  const [picked, setPicked] = useState<Date>(() => homeDay(anchor))
  // A different month keeps the picked day only if it is still on the grid.
  useEffect(() => {
    setPicked((current) =>
      current.getMonth() === anchor.getMonth() && current.getFullYear() === anchor.getFullYear()
        ? current
        : homeDay(anchor),
    )
  }, [anchor])

  const pickedEvents = compact ? eventsOn(events, picked) : []

  return (
    <div className={`cal-month${compact ? " compact" : ""}`}>
      <div className="cal-dow" aria-hidden="true">
        {days.slice(0, 7).map((day) => (
          <div key={ymd(day)}>{weekdayName(day)}</div>
        ))}
      </div>
      <div className="cal-grid">
        {days.map((day) => {
          const list = eventsOn(events, day)
          const outside = day.getMonth() !== anchor.getMonth()
          const classes = `cal-cell${outside ? " outside" : ""}${sameDay(day, today) ? " today" : ""}`

          if (compact) {
            // On a phone a cell is one target: it picks the day, and the day's
            // events are listed underneath where a title has room to be read.
            return (
              <button
                key={ymd(day)}
                type="button"
                className={`${classes}${sameDay(day, picked) ? " picked" : ""}`}
                aria-pressed={sameDay(day, picked)}
                aria-label={`${fullDay(day)}, ${list.length === 1 ? "1 event" : `${list.length} events`}`}
                onClick={() => setPicked(day)}
              >
                <span className="cal-daynum">{day.getDate()}</span>
                <span className="cal-dots">
                  {list.slice(0, 4).map((event) => (
                    <span
                      key={`${event.id}${event.recurrence_id ?? ""}`}
                      style={tint(colorFor(event.calendar_id))}
                    />
                  ))}
                </span>
              </button>
            )
          }

          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path to a new event is the New event button; this is the pointer shortcut
            // biome-ignore lint/a11y/noStaticElementInteractions: as above
            <div
              key={ymd(day)}
              className={classes}
              onClick={(e) => {
                // only the cell's own empty space; a chip or the date handles itself
                if ((e.target as HTMLElement).closest("button")) return
                onCreate(atNine(day), false)
              }}
            >
              <button
                type="button"
                className="cal-daynum"
                onClick={() => onShowDay(day)}
                aria-label={`Show ${fullDay(day)}`}
              >
                {day.getDate() === 1 ? monthDay(day) : day.getDate()}
              </button>
              {list.slice(0, MONTH_ROWS).map((event) => (
                <Chip
                  key={`${event.id}${event.recurrence_id ?? ""}`}
                  event={event}
                  color={colorFor(event.calendar_id)}
                  onOpen={() => onOpen(event)}
                />
              ))}
              {list.length > MONTH_ROWS && (
                <button type="button" className="cal-more" onClick={() => onShowDay(day)}>
                  {list.length - MONTH_ROWS} more
                </button>
              )}
            </div>
          )
        })}
      </div>

      {compact && (
        <section className="cal-picked" aria-live="polite">
          <div className="row spread">
            <h3>{dayTitle(picked)}</h3>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onCreate(atNine(picked), false)}
            >
              Add event
            </button>
          </div>
          {pickedEvents.length === 0 && <p className="muted">Nothing on this day.</p>}
          {pickedEvents.map((event) => (
            <Row
              key={`${event.id}${event.recurrence_id ?? ""}`}
              event={event}
              color={colorFor(event.calendar_id)}
              onOpen={() => onOpen(event)}
            />
          ))}
        </section>
      )}
    </div>
  )
}

// week

const HOUR_PX = 48
/** The hours that get a label; midnight sits at the very top and needs none. */
const HOURS = Array.from({ length: 23 }, (_, i) => i + 1)
const MIN_BLOCK_MINUTES = 25
/** Under this a block has room for one line, so the title and time share it. */
const SHORT_MINUTES = 40

type Block = { event: Placed; top: number; bottom: number; column: number; columns: number }

/**
 * Where each timed event sits in a day's column. Events that overlap share the
 * width side by side; a run of events that touch each other is laid out as one
 * group, so nothing is hidden behind anything else.
 */
const blocksFor = (events: Placed[], day: Date): Block[] => {
  const next = addDays(day, 1)
  // Read off the clock rather than measured from midnight, so the day the
  // clocks change still puts nine o'clock at nine.
  const clock = (at: Date) => at.getHours() * 60 + at.getMinutes()
  const items = events
    .filter((e) => !e.all_day && onDay(e, day))
    .map((event) => {
      const top = event.from <= day ? 0 : clock(event.from)
      const end = event.to >= next ? 1440 : clock(event.to)
      return { event, top, bottom: Math.min(1440, Math.max(end, top + MIN_BLOCK_MINUTES)) }
    })
    .sort((a, b) => a.top - b.top || b.bottom - a.bottom)

  const out: Block[] = []
  let group: Block[] = []
  let groupEnd = -1
  const flush = () => {
    const columns = Math.max(0, ...group.map((b) => b.column)) + 1
    for (const block of group) out.push({ ...block, columns })
    group = []
  }
  for (const item of items) {
    if (group.length && item.top >= groupEnd) flush()
    const taken = new Set(group.filter((b) => b.bottom > item.top).map((b) => b.column))
    let column = 0
    while (taken.has(column)) column++
    group.push({ ...item, column, columns: 1 })
    groupEnd = Math.max(groupEnd, item.bottom)
  }
  flush()
  return out
}

export const WeekView = ({ anchor, events, colorFor, onOpen, onCreate, onShowDay }: ViewProps) => {
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(anchor, i)), [anchor])
  const scroller = useRef<HTMLDivElement>(null)
  const [now, setNow] = useState(() => new Date())

  // Opens on the working day rather than at midnight.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 7 * HOUR_PX - 12
  }, [])
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const allDay = days.map((day) => events.filter((e) => e.all_day && onDay(e, day)).sort(byTime))
  const hasAllDay = allDay.some((list) => list.length > 0)

  return (
    <div className="cal-week">
      <div className="cal-week-head">
        <div className="cal-gutter" />
        {days.map((day) => (
          <button
            key={ymd(day)}
            type="button"
            className={`cal-week-day${sameDay(day, now) ? " today" : ""}`}
            onClick={() => onShowDay(day)}
            aria-label={`Show ${fullDay(day)}`}
          >
            <span>{weekdayName(day)}</span>
            <strong>{day.getDate()}</strong>
          </button>
        ))}
      </div>

      {hasAllDay && (
        <div className="cal-allday">
          <div className="cal-gutter">all day</div>
          {days.map((day, i) => (
            <div key={ymd(day)} className="cal-allday-cell">
              {allDay[i]!.map((event) => (
                <Chip
                  key={`${event.id}${event.recurrence_id ?? ""}`}
                  event={event}
                  color={colorFor(event.calendar_id)}
                  onOpen={() => onOpen(event)}
                />
              ))}
            </div>
          ))}
        </div>
      )}

      <div className="cal-hours" ref={scroller}>
        <div className="cal-hours-inner" style={{ height: 24 * HOUR_PX }}>
          <div className="cal-gutter" aria-hidden="true">
            {HOURS.map((hour) => (
              <span key={hour} style={{ top: hour * HOUR_PX }}>
                {hourLabel(hour)}
              </span>
            ))}
          </div>
          {days.map((day) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path to a new event is the New event button; this is the pointer shortcut
            // biome-ignore lint/a11y/noStaticElementInteractions: as above
            <div
              key={ymd(day)}
              className={`cal-col${sameDay(day, now) ? " today" : ""}`}
              onClick={(e) => {
                if ((e.target as HTMLElement).closest("button")) return
                const y = e.clientY - e.currentTarget.getBoundingClientRect().top
                const slot = Math.max(0, Math.min(47, Math.floor((y / HOUR_PX) * 2)))
                onCreate(
                  new Date(
                    day.getFullYear(),
                    day.getMonth(),
                    day.getDate(),
                    Math.floor(slot / 2),
                    (slot % 2) * 30,
                  ),
                  false,
                )
              }}
            >
              {blocksFor(events, day).map(({ event, top, bottom, column, columns }) => (
                <button
                  key={`${event.id}${event.recurrence_id ?? ""}`}
                  type="button"
                  className={`cal-block${bottom - top < SHORT_MINUTES ? " short" : ""}${struck(event) ? " struck" : ""}${unsure(event) ? " unsure" : ""}`}
                  style={{
                    ...tint(colorFor(event.calendar_id)),
                    top: (top / 60) * HOUR_PX,
                    height: ((bottom - top) / 60) * HOUR_PX - 2,
                    left: `calc(${(column / columns) * 100}% + 1px)`,
                    width: `calc(${100 / columns}% - 3px)`,
                  }}
                  onClick={() => onOpen(event)}
                  aria-label={describe(event)}
                  title={event.summary}
                >
                  <span className="cal-block-title">{event.summary}</span>
                  <span className="cal-block-time">
                    {timeLabel(event.from)}
                    {event.location ? `, ${event.location}` : ""}
                  </span>
                </button>
              ))}
              {sameDay(day, now) && (
                <div
                  className="cal-now"
                  style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_PX }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// list

const Row = ({ event, color, onOpen }: { event: Placed; color: string; onOpen: () => void }) => (
  <button
    type="button"
    className={`cal-row${struck(event) ? " struck" : ""}${unsure(event) ? " unsure" : ""}`}
    style={tint(color)}
    onClick={onOpen}
  >
    <span className="cal-row-time">
      {event.all_day
        ? "All day"
        : `${timeLabel(event.from)}${+event.to > +event.from ? ` to ${timeLabel(event.to)}` : ""}`}
    </span>
    <span className="cal-row-main">
      <span className="cal-row-title truncate">{event.summary}</span>
      {event.location && <span className="muted truncate">{event.location}</span>}
    </span>
    {struck(event) && (
      <span className="pill">{event.status === "cancelled" ? "Cancelled" : "Declined"}</span>
    )}
    {unsure(event) && (
      <span className="pill">{event.my_status === "needs-action" ? "Unanswered" : "Maybe"}</span>
    )}
  </button>
)

/** How far ahead the list looks. */
export const LIST_DAYS = 45

export const ListView = ({ anchor, events, colorFor, onOpen, onCreate }: ViewProps) => {
  const today = startOfDay(new Date())
  const groups = useMemo(() => {
    const out: { day: Date; events: Placed[] }[] = []
    for (let i = 0; i < LIST_DAYS; i++) {
      const day = addDays(anchor, i)
      // an event that runs for days is listed once, on the day it starts (or today's edge of the list)
      const list = events
        .filter((e) => onDay(e, day) && (sameDay(e.from, day) || (i === 0 && e.from < day)))
        .sort(byTime)
      if (list.length) out.push({ day, events: list })
    }
    return out
  }, [anchor, events])

  if (!groups.length) {
    return (
      <div className="cal-empty">
        <p>
          Nothing is scheduled from {monthDay(anchor)} to {monthDay(addDays(anchor, LIST_DAYS - 1))}
          .
        </p>
        <button type="button" className="btn" onClick={() => onCreate(atNine(anchor), false)}>
          Add an event on {monthDay(anchor)}
        </button>
      </div>
    )
  }

  return (
    <div className="cal-list">
      {groups.map(({ day, events: list }) => (
        <section key={ymd(day)}>
          <h3 className={sameDay(day, today) ? "today" : undefined}>
            {dayTitle(day)}
            {sameDay(day, today) && <span className="pill">Today</span>}
          </h3>
          {list.map((event) => (
            <Row
              key={`${event.id}${event.recurrence_id ?? ""}`}
              event={event}
              color={colorFor(event.calendar_id)}
              onOpen={() => onOpen(event)}
            />
          ))}
        </section>
      ))}
    </div>
  )
}
