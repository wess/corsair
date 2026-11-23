import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Banner,
  Dialog,
  ErrorText,
  Icon,
  icons,
  Loading,
  Spinner,
  Toast,
  useLoad,
} from "../../web/components/index.tsx"
import { get } from "../../web/lib/api.ts"
import { type Calendar, colorOf, type EventDetail, type Invitations } from "./api.ts"
import {
  addDays,
  addMonths,
  monthGrid,
  monthTitle,
  type Occurrence,
  parseYmd,
  place,
  startOfDay,
  startOfWeek,
  type View,
  weekStart,
  weekTitle,
  ymd,
} from "./dates.ts"
import { EventDialog } from "./detail.tsx"
import { Editor, type EditorTarget } from "./editor.tsx"
import { CalendarList, EditCalendar, NewCalendar, SyncDialog } from "./manage.tsx"
import { LIST_DAYS, ListView, MonthView, WeekView } from "./views.tsx"

/**
 * The calendar, as a screen of the webmail.
 *
 * Where you are is in the address: `/webmail/calendar/week/2026-11-23`, and an
 * open event adds `/event/<id>`. Back, forward and reload all land on the same
 * view of the same dates, and an event can be linked to.
 */

export const CALENDAR_PATH = "/webmail/calendar"

type Route = {
  view: View
  anchor: Date
  /** Whether the address named a view, or this is the bare calendar link. */
  explicit: boolean
  event: { id: string; recurrenceId: string | null } | null
}

const ROUTE =
  /^\/webmail\/calendar(?:\/(month|week|list)(?:\/(\d{4}-\d{2}(?:-\d{2})?))?)?(?:\/event\/([0-9a-f-]{36})(?:\/([0-9TZ]{8,16}))?)?\/?$/

const parseRoute = (path: string): Route => {
  const m = path.match(ROUTE)
  return {
    view: (m?.[1] as View | undefined) ?? "month",
    anchor: parseYmd(m?.[2]) ?? startOfDay(new Date()),
    explicit: Boolean(m?.[1]),
    event: m?.[3] ? { id: m[3], recurrenceId: m[4] ?? null } : null,
  }
}

/** The date a view is anchored on: its month, its week, or the day itself. */
const settle = (view: View, date: Date, first: number): Date =>
  view === "month"
    ? new Date(date.getFullYear(), date.getMonth(), 1)
    : view === "week"
      ? startOfWeek(date, first)
      : startOfDay(date)

const pathFor = (view: View, anchor: Date, event?: Route["event"]): string =>
  `${CALENDAR_PATH}/${view}/${view === "month" ? ymd(anchor).slice(0, 7) : ymd(anchor)}${
    event ? `/event/${event.id}${event.recurrenceId ? `/${event.recurrenceId}` : ""}` : ""
  }`

/** Where to send someone who wants to see one event: the month it is in, with it open. */
export const eventPath = (id: string, start: string | null): string => {
  const day = (start ? parseYmd(start.slice(0, 10)) : null) ?? new Date()
  return pathFor("month", new Date(day.getFullYear(), day.getMonth(), 1), {
    id,
    recurrenceId: null,
  })
}

const HIDDEN_KEY = "corsair.calendar.hidden"
const VIEW_KEY = "corsair.calendar.view"

/** Per-browser conveniences. Storage can be absent or refuse; the calendar works without it. */
const stored = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

const store = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // private windows and blocked storage: the choice just does not stick
  }
}

const useMedia = (query: string): boolean => {
  const [matches, setMatches] = useState(() => window.matchMedia?.(query).matches ?? false)
  useEffect(() => {
    const list = window.matchMedia?.(query)
    if (!list) return
    const on = () => setMatches(list.matches)
    list.addEventListener("change", on)
    return () => list.removeEventListener("change", on)
  }, [query])
  return matches
}

const rangeFor = (view: View, anchor: Date, first: number): [Date, Date] => {
  if (view === "month") {
    const grid = monthGrid(anchor, first)
    return [grid[0] as Date, addDays(grid[41] as Date, 1)]
  }
  return [anchor, addDays(anchor, view === "week" ? 7 : LIST_DAYS)]
}

type Loaded = { key: string; events: Occurrence[]; truncated: boolean }

export const CalendarApp = ({
  email,
  accountUrl,
  path,
  navigate,
  utilities,
}: {
  email: string
  accountUrl: string
  path: string
  navigate: (to: string, replace?: boolean) => void
  /** The sidebar's account and sign-out buttons, which the mail view shares. */
  utilities: ReactNode
}) => {
  const first = useMemo(weekStart, [])
  const compact = useMedia("(max-width: 720px)")
  const route = useMemo(() => parseRoute(path), [path])

  // The bare link opens the view this browser last used.
  const remembered = stored(VIEW_KEY)
  const wanted: View =
    route.explicit || !["month", "week", "list"].includes(remembered ?? "")
      ? route.view
      : (remembered as View)
  // A week of hour columns does not fit a phone; the list says the same thing.
  const view: View = compact && wanted === "week" ? "list" : wanted
  const anchor = useMemo(() => settle(view, route.anchor, first), [view, route.anchor, first])

  const go = useCallback(
    (nextView: View, date: Date, event?: Route["event"]) =>
      navigate(pathFor(nextView, settle(nextView, date, first), event)),
    [navigate, first],
  )

  const [calendarNonce, setCalendarNonce] = useState(0)
  const calendars = useLoad(() => get<{ data: Calendar[] }>("/api/mail/calendars"), [calendarNonce])
  const list = calendars.data?.data ?? []
  const colors = useMemo(() => new Map(list.map((c) => [c.id, colorOf(c)])), [list])

  const [hidden, setHidden] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(stored(HIDDEN_KEY) ?? "[]") as string[])
    } catch {
      return new Set()
    }
  })
  const toggle = (id: string) =>
    setHidden((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      store(HIDDEN_KEY, JSON.stringify([...next]))
      return next
    })

  // Events are kept while the next range loads, so moving a month does not
  // blank the grid; `key` says which range the ones on screen belong to.
  const [from, to] = useMemo(() => rangeFor(view, anchor, first), [view, anchor, first])
  const rangeKey = `${from.toISOString()}/${to.toISOString()}`
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [eventNonce, setEventNonce] = useState(0)
  const reload = useCallback(() => setEventNonce((n) => n + 1), [])
  const latest = useRef("")

  // biome-ignore lint/correctness/useExhaustiveDependencies: `eventNonce` is the manual reload trigger
  useEffect(() => {
    latest.current = rangeKey
    setLoading(true)
    get<{ data: Occurrence[]; truncated: boolean }>(
      `/api/mail/calendar/events?start=${encodeURIComponent(from.toISOString())}&end=${encodeURIComponent(to.toISOString())}`,
    )
      .then((result) => {
        if (latest.current !== rangeKey) return
        setLoaded({ key: rangeKey, events: result.data, truncated: result.truncated })
        setError(null)
      })
      .catch((failure) => {
        if (latest.current === rangeKey) setError(failure)
      })
      .finally(() => {
        if (latest.current === rangeKey) setLoading(false)
      })
  }, [rangeKey, eventNonce])

  const events = useMemo(
    () => (loaded?.events ?? []).filter((e) => !hidden.has(e.calendar_id)).map(place),
    [loaded, hidden],
  )

  const [editor, setEditor] = useState<EditorTarget | null>(null)
  const [adding, setAdding] = useState(false)
  const [editingCalendar, setEditingCalendar] = useState<Calendar | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [calendarsOpen, setCalendarsOpen] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  /** Says what became of the invitations a save or a delete set off. */
  const report = (invitations: Invitations | null | undefined, done: string) => {
    if (invitations?.error) {
      setNotice(`${done}, but the guests could not be emailed: ${invitations.error}`)
    } else if (invitations?.sent) {
      setToast(
        `${done}. ${invitations.sent === 1 ? "1 guest was" : `${invitations.sent} guests were`} emailed.`,
      )
    } else setToast(`${done}.`)
  }

  const step = (direction: 1 | -1) => {
    if (view === "month") go("month", addMonths(anchor, direction))
    else go(view, addDays(anchor, direction * (view === "week" ? 7 : 14)))
  }
  const switchTo = (next: View) => {
    store(VIEW_KEY, next)
    // today if it is on screen, so Month to Week lands on this week and not
    // on the week the month happens to start in
    const today = startOfDay(new Date())
    go(next, today >= from && today < to ? today : anchor)
  }

  const title =
    view === "month"
      ? monthTitle(anchor)
      : view === "week"
        ? weekTitle(anchor)
        : `From ${new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" }).format(anchor)}`
  const unit = view === "month" ? "month" : view === "week" ? "week" : "two weeks"

  const origin = (() => {
    try {
      return new URL(accountUrl)
    } catch {
      return new URL(window.location.href)
    }
  })()

  const openNew = (start: Date, allDay: boolean) => setEditor({ kind: "new", start, allDay })
  const newEvent = () => {
    const today = startOfDay(new Date())
    const day = today >= from && today < to ? today : anchor
    openNew(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9), false)
  }
  const viewProps = {
    anchor,
    first,
    events,
    colorFor: (id: string) => colors.get(id) ?? colorOf(undefined),
    onOpen: (event: { id: string; recurrence_id: string | null }) =>
      go(view, anchor, { id: event.id, recurrenceId: event.recurrence_id }),
    onCreate: openNew,
    onShowDay: (day: Date) => go("list", day),
  }

  const calendarControls = (
    <>
      <CalendarList
        calendars={list}
        hidden={hidden}
        onToggle={toggle}
        onEdit={(calendar) => {
          setCalendarsOpen(false)
          setEditingCalendar(calendar)
        }}
      />
      <ErrorText error={calendars.error} />
      <button
        type="button"
        className="nav-item"
        onClick={() => {
          setCalendarsOpen(false)
          setAdding(true)
        }}
      >
        <Icon path={icons.plus} />
        Add a calendar
      </button>
      <button
        type="button"
        className="nav-item"
        onClick={() => {
          setCalendarsOpen(false)
          setSyncing(true)
        }}
      >
        <Icon path={icons.refresh} />
        Sync a phone or computer
      </button>
    </>
  )

  return (
    <div className="mail cal">
      <aside className="mail-folders">
        <div className="brand" style={{ padding: "4px 8px 14px" }}>
          ✉️ Webmail
        </div>
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginBottom: 10 }}
          onClick={newEvent}
        >
          <Icon path={icons.plus} size={15} /> New event
        </button>
        <button type="button" className="nav-item" onClick={() => navigate("/webmail")}>
          <Icon path={icons.mail} />
          Mail
        </button>
        <div className="cal-side">
          <div className="cal-side-title">Calendars</div>
          {calendarControls}
        </div>
        <div className="sidebar-footer">{utilities}</div>
      </aside>

      <section className="cal-main">
        <header className="cal-bar">
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => go(view, new Date())}>
              Today
            </button>
            <button
              type="button"
              className="btn btn-sm cal-step"
              onClick={() => step(-1)}
              aria-label={`Previous ${unit}`}
            >
              <Icon path={icons.back} size={15} />
            </button>
            <button
              type="button"
              className="btn btn-sm cal-step cal-next"
              onClick={() => step(1)}
              aria-label={`Next ${unit}`}
            >
              <Icon path={icons.back} size={15} />
            </button>
            <h2>{title}</h2>
            {loading && loaded && <Spinner />}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-sm cal-only-small"
              onClick={() => setCalendarsOpen(true)}
            >
              Calendars
            </button>
            <div className="segmented">
              {(compact ? (["month", "list"] as const) : (["month", "week", "list"] as const)).map(
                (option) => (
                  <button
                    key={option}
                    type="button"
                    className={view === option ? "active" : undefined}
                    aria-pressed={view === option}
                    onClick={() => switchTo(option)}
                  >
                    {option === "month" ? "Month" : option === "week" ? "Week" : "List"}
                  </button>
                ),
              )}
            </div>
          </div>
        </header>

        {notice && (
          <div className="cal-notice">
            <Banner kind="warn">
              <Icon path={icons.warn} size={15} />
              <span>
                {notice}{" "}
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setNotice(null)}
                >
                  Dismiss
                </button>
              </span>
            </Banner>
          </div>
        )}
        {loaded?.truncated && (
          <div className="cal-notice">
            <Banner kind="warn">
              <Icon path={icons.warn} size={15} />
              <span>
                This range holds more events than can be shown at once. Try a shorter view.
              </span>
            </Banner>
          </div>
        )}
        {error !== null && (
          <div className="cal-notice">
            <ErrorText error={error} />
            <button type="button" className="btn btn-sm" onClick={reload}>
              Try again
            </button>
          </div>
        )}

        <div className="cal-body">
          {!loaded && loading ? (
            <Loading />
          ) : view === "month" ? (
            <MonthView {...viewProps} compact={compact} />
          ) : view === "week" ? (
            <WeekView {...viewProps} />
          ) : (
            <ListView {...viewProps} />
          )}
        </div>
      </section>

      {route.event && (
        <EventDialog
          key={`${route.event.id}/${route.event.recurrenceId ?? ""}`}
          id={route.event.id}
          recurrenceId={route.event.recurrenceId}
          calendars={list}
          onClose={() => go(view, anchor)}
          onChanged={reload}
          onEdit={(event, scope) => {
            go(view, anchor)
            setEditor({ kind: "edit", event, scope })
          }}
          onGone={(invitations) => {
            go(view, anchor)
            reload()
            report(invitations, "Removed")
          }}
        />
      )}

      {editor && (
        <Editor
          target={editor}
          calendars={list}
          defaultCalendar={list.find((c) => c.default && !c.read_only)?.id ?? null}
          onClose={() => setEditor(null)}
          onSaved={(saved: EventDetail) => {
            setEditor(null)
            reload()
            report(saved.invitations, "Saved")
          }}
        />
      )}

      {adding && (
        <NewCalendar
          onClose={() => setAdding(false)}
          onDone={(calendar) => {
            setAdding(false)
            setCalendarNonce((n) => n + 1)
            reload()
            setToast(`${calendar.name} was added.`)
          }}
        />
      )}
      {editingCalendar && (
        <EditCalendar
          calendar={editingCalendar}
          onClose={() => {
            setEditingCalendar(null)
            setCalendarNonce((n) => n + 1)
            reload()
          }}
          onDone={() => {
            setEditingCalendar(null)
            setCalendarNonce((n) => n + 1)
            reload()
          }}
        />
      )}
      {syncing && (
        <SyncDialog
          email={email}
          server={origin.host}
          docs={`${origin.origin}/docs/calendar`}
          onClose={() => setSyncing(false)}
        />
      )}
      {calendarsOpen && (
        <Dialog title="Calendars" onClose={() => setCalendarsOpen(false)}>
          {calendarControls}
        </Dialog>
      )}
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </div>
  )
}
