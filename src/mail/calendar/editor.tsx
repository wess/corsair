import { useEffect, useMemo, useRef, useState } from "react"
import { Dialog, ErrorText, Field } from "../../web/components/index.tsx"
import { patch, post } from "../../web/lib/api.ts"
import { RecipientInput } from "../recipient.tsx"
import type { Calendar, EventDetail, EventForm, Recurrence } from "./api.ts"
import { addDays, browserZone, hm, parseYmd, ymd, zones } from "./dates.ts"

/**
 * The event editor.
 *
 * Smaller than iCalendar on purpose: the repeats a person picks from a menu,
 * one reminder, a list of guests. An event that repeats in a way the menu
 * cannot say arrives marked "keep", and saving sends that back, so editing its
 * title here does not rewrite a rule some other client wrote.
 */

const WEEKDAYS = [
  ["MO", "Mon"],
  ["TU", "Tue"],
  ["WE", "Wed"],
  ["TH", "Thu"],
  ["FR", "Fri"],
  ["SA", "Sat"],
  ["SU", "Sun"],
] as const

const UNITS: Record<Recurrence["freq"], string> = {
  daily: "day",
  weekly: "week",
  monthly: "month",
  yearly: "year",
}

const REMINDERS: [value: string, label: string][] = [
  ["", "None"],
  ["0", "At the start"],
  ["5", "5 minutes before"],
  ["10", "10 minutes before"],
  ["15", "15 minutes before"],
  ["30", "30 minutes before"],
  ["60", "1 hour before"],
  ["1440", "1 day before"],
]

export type EditorTarget =
  | { kind: "new"; start: Date; allDay: boolean }
  | { kind: "edit"; event: EventDetail; scope: "all" | "one" }

/** A blank form for an event starting at `start`: an hour long, or one whole day. */
const blank = (from: Date, allDay: boolean): EventForm => {
  const to = allDay ? addDays(from, 1) : new Date(+from + 3_600_000)
  return {
    summary: "",
    location: "",
    description: "",
    all_day: allDay,
    start: allDay ? ymd(from) : `${ymd(from)}T${hm(from)}`,
    end: allDay ? ymd(to) : `${ymd(to)}T${hm(to)}`,
    timezone: browserZone(),
    recurrence: null,
    attendees: [],
    alarm: null,
  }
}

type Fields = {
  startDate: string
  startTime: string
  /** Inclusive for an all-day event, which is how a person says it. */
  endDate: string
  endTime: string
}

const fieldsOf = (form: EventForm): Fields => {
  const [startDate = "", startTime = "09:00"] = form.start.split("T")
  const [endDate = "", endTime = "10:00"] = form.end.split("T")
  const last = form.all_day ? parseYmd(endDate) : null
  return {
    startDate,
    startTime: startTime.slice(0, 5),
    endDate: last ? ymd(addDays(last, -1)) : endDate,
    endTime: endTime.slice(0, 5),
  }
}

const guestsOf = (text: string, known: EventForm["attendees"]): EventForm["attendees"] => {
  const names = new Map(known.map((a) => [a.email.toLowerCase(), a.name ?? null]))
  return [...new Set(text.split(/[,;\s]+/).map((v) => v.trim().toLowerCase()))]
    .filter(Boolean)
    .map((email) => ({ email, name: names.get(email) ?? null }))
}

export const Editor = ({
  target,
  calendars,
  defaultCalendar,
  onClose,
  onSaved,
}: {
  target: EditorTarget
  calendars: Calendar[]
  defaultCalendar: string | null
  onClose: () => void
  onSaved: (event: EventDetail) => void
}) => {
  const editing = target.kind === "edit" ? target.event : null
  const single = target.kind === "edit" && target.scope === "one"
  const initial = useMemo(
    () => (target.kind === "edit" ? target.event.form : blank(target.start, target.allDay)),
    [target],
  )
  const writable = calendars.filter((c) => !c.read_only)

  const [form, setForm] = useState<EventForm>(initial)
  const [fields, setFields] = useState<Fields>(() => fieldsOf(initial))
  const [guests, setGuests] = useState(initial.attendees.map((a) => a.email).join(", "))
  const [calendarId, setCalendarId] = useState(
    editing?.calendar_id ?? defaultCalendar ?? writable[0]?.id ?? "",
  )
  const [zoneOpen, setZoneOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const zoneList = useMemo(zones, [])

  // The dialog opens in an effect of its own, after this component has
  // mounted, so `autoFocus` fires while it is still closed and is lost. This
  // effect runs after the dialog's, when the field can take focus.
  const titleField = useRef<HTMLInputElement>(null)
  useEffect(() => titleField.current?.focus(), [])

  const set = (changes: Partial<EventForm>) => setForm((f) => ({ ...f, ...changes }))
  const repeat = form.recurrence
  const rule = repeat && repeat !== "keep" ? repeat : null
  const setRule = (changes: Partial<Recurrence>) =>
    rule && set({ recurrence: { ...rule, ...changes } })

  /** Moving the start carries the end with it, so the length someone chose survives. */
  const moveStart = (startDate: string, startTime: string) => {
    const before = parseYmd(fields.startDate)
    const after = parseYmd(startDate)
    const end = parseYmd(fields.endDate)
    if (!before || !after || !end) return setFields((f) => ({ ...f, startDate, startTime }))
    const days = Math.round((+after - +before) / 86_400_000)
    const [h = 0, m = 0] = fields.startTime.split(":").map(Number)
    const [eh = 0, em = 0] = fields.endTime.split(":").map(Number)
    const [nh = 0, nm = 0] = startTime.split(":").map(Number)
    const length = +end - +before + (eh * 60 + em - (h * 60 + m)) * 60_000
    const finish = new Date(+after + (nh * 60 + nm) * 60_000 + length)
    setFields({
      startDate,
      startTime,
      endDate: form.all_day ? ymd(addDays(end, days)) : ymd(finish),
      endTime: form.all_day ? fields.endTime : hm(finish),
    })
  }

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    const start = parseYmd(fields.startDate)
    const end = parseYmd(fields.endDate)
    if (!start || !end) return setError(new Error("Pick a start and an end date."))
    const startText = form.all_day ? fields.startDate : `${fields.startDate}T${fields.startTime}`
    const endText = form.all_day ? ymd(addDays(end, 1)) : `${fields.endDate}T${fields.endTime}`
    if (endText < startText) return setError(new Error("The event ends before it starts."))

    const body = {
      ...form,
      start: startText,
      end: endText,
      timezone: form.all_day ? null : (form.timezone ?? browserZone()),
      attendees: guestsOf(guests, form.attendees),
      calendar_id: calendarId || undefined,
    }
    setSaving(true)
    setError(null)
    try {
      const saved = editing
        ? await patch<EventDetail>(`/api/mail/calendar/events/${editing.id}`, {
            ...body,
            scope: single ? "one" : "all",
            recurrence_id: single ? editing.recurrence_id : null,
            etag: editing.etag,
          })
        : await post<EventDetail>("/api/mail/calendar/events", body)
      onSaved(saved)
    } catch (failure) {
      setError(failure)
      setSaving(false)
    }
  }

  const title = editing ? (single ? "Edit this occurrence" : "Edit event") : "New event"
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={save} className="cal-editor">
        <Field label="Title">
          <input
            ref={titleField}
            value={form.summary}
            onChange={(e) => set({ summary: e.target.value })}
            maxLength={500}
          />
        </Field>

        <label className="cal-check">
          <input
            type="checkbox"
            checked={form.all_day}
            onChange={(e) => {
              set({ all_day: e.target.checked })
              // "all day" on one date; back to an hour on the same date
              if (e.target.checked) setFields((f) => ({ ...f, endDate: f.startDate }))
            }}
          />
          All day
        </label>

        <div className="cal-times">
          <Field label="Starts">
            <span className="cal-datetime">
              <input
                type="date"
                required
                value={fields.startDate}
                onChange={(e) => moveStart(e.target.value, fields.startTime)}
              />
              {!form.all_day && (
                <input
                  type="time"
                  required
                  aria-label="Start time"
                  value={fields.startTime}
                  onChange={(e) => moveStart(fields.startDate, e.target.value)}
                />
              )}
            </span>
          </Field>
          <Field label="Ends">
            <span className="cal-datetime">
              <input
                type="date"
                required
                min={fields.startDate}
                value={fields.endDate}
                onChange={(e) => setFields((f) => ({ ...f, endDate: e.target.value }))}
              />
              {!form.all_day && (
                <input
                  type="time"
                  required
                  aria-label="End time"
                  value={fields.endTime}
                  onChange={(e) => setFields((f) => ({ ...f, endTime: e.target.value }))}
                />
              )}
            </span>
          </Field>
        </div>

        {!form.all_day &&
          (zoneOpen ? (
            <Field label="Time zone">
              <select
                value={form.timezone ?? ""}
                onChange={(e) => set({ timezone: e.target.value })}
              >
                {[
                  ...new Set([form.timezone ?? browserZone(), browserZone(), "UTC", ...zoneList]),
                ].map((zone) => (
                  <option key={zone} value={zone}>
                    {zone.replaceAll("_", " ")}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <p className="cal-zone">
              Times are in {(form.timezone ?? browserZone()).replaceAll("_", " ")}.{" "}
              <button type="button" className="cal-link" onClick={() => setZoneOpen(true)}>
                Change time zone
              </button>
            </p>
          ))}

        {!single && (
          <Field label="Repeats">
            <select
              value={repeat === "keep" ? "keep" : (rule?.freq ?? "")}
              onChange={(e) => {
                const value = e.target.value
                if (value === "keep") return set({ recurrence: "keep" })
                if (!value) return set({ recurrence: null })
                set({
                  recurrence: {
                    freq: value as Recurrence["freq"],
                    interval: rule?.interval ?? 1,
                    count: rule?.count ?? null,
                    until: rule?.until ?? null,
                  },
                })
              }}
            >
              <option value="">Does not repeat</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
              {editing?.custom_recurrence && (
                <option value="keep">{editing.repeats ?? "Repeats"} (as set elsewhere)</option>
              )}
            </select>
          </Field>
        )}

        {rule && (
          <fieldset className="cal-repeat">
            <legend className="label-text">How it repeats</legend>
            <label className="cal-inline">
              Every
              <input
                type="number"
                min={1}
                max={99}
                value={rule.interval}
                onChange={(e) =>
                  setRule({ interval: Math.max(1, Math.min(99, Number(e.target.value) || 1)) })
                }
              />
              {UNITS[rule.freq]}
              {rule.interval > 1 ? "s" : ""}
            </label>

            {rule.freq === "weekly" && (
              <fieldset className="cal-weekdays">
                <legend className="cal-sr">On these days</legend>
                {WEEKDAYS.map(([code, label]) => {
                  const on = rule.by_day?.includes(code) ?? false
                  return (
                    <button
                      key={code}
                      type="button"
                      aria-pressed={on}
                      className={on ? "on" : undefined}
                      onClick={() =>
                        setRule({
                          by_day: on
                            ? (rule.by_day ?? []).filter((d) => d !== code)
                            : [...(rule.by_day ?? []), code],
                        })
                      }
                    >
                      {label}
                    </button>
                  )
                })}
              </fieldset>
            )}

            <label className="cal-inline">
              Ends
              <select
                value={rule.count ? "count" : rule.until ? "until" : "never"}
                onChange={(e) =>
                  setRule(
                    e.target.value === "count"
                      ? { count: 10, until: null }
                      : e.target.value === "until"
                        ? { count: null, until: fields.endDate || fields.startDate }
                        : { count: null, until: null },
                  )
                }
              >
                <option value="never">never</option>
                <option value="until">on a date</option>
                <option value="count">after a number of times</option>
              </select>
              {rule.until && (
                <input
                  type="date"
                  aria-label="Last day"
                  min={fields.startDate}
                  value={rule.until}
                  onChange={(e) => setRule({ until: e.target.value || null })}
                />
              )}
              {rule.count ? (
                <input
                  type="number"
                  aria-label="Number of times"
                  min={1}
                  max={999}
                  value={rule.count}
                  onChange={(e) =>
                    setRule({ count: Math.max(1, Math.min(999, Number(e.target.value) || 1)) })
                  }
                />
              ) : null}
            </label>
          </fieldset>
        )}

        <Field label="Where">
          <input
            value={form.location}
            onChange={(e) => set({ location: e.target.value })}
            maxLength={1000}
          />
        </Field>

        <Field
          label="Guests"
          hint="Addresses separated by commas. Each is emailed an invitation when you save, and again if the time or place changes."
        >
          <RecipientInput id="cal-guests" value={guests} onChange={setGuests} />
        </Field>

        <div className="cal-when">
          <Field label="Reminder">
            <select
              value={form.alarm === null ? "" : String(form.alarm)}
              onChange={(e) =>
                set({ alarm: e.target.value === "" ? null : Number(e.target.value) })
              }
            >
              {REMINDERS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
              {form.alarm !== null && !REMINDERS.some(([v]) => v === String(form.alarm)) && (
                <option value={String(form.alarm)}>{form.alarm} minutes before</option>
              )}
            </select>
          </Field>
          {!single && writable.length > 1 && (
            <Field label="Calendar">
              <select value={calendarId} onChange={(e) => setCalendarId(e.target.value)}>
                {writable.map((calendar) => (
                  <option key={calendar.id} value={calendar.id}>
                    {calendar.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>

        <Field label="Notes">
          <textarea
            className="cal-notes"
            value={form.description}
            onChange={(e) => set({ description: e.target.value })}
            maxLength={10_000}
          />
        </Field>

        <ErrorText error={error} />
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving" : editing ? "Save changes" : "Add to calendar"}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
