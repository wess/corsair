import { type CSSProperties, useState } from "react"
import { Dialog, ErrorText, Loading, useLoad } from "../../web/components/index.tsx"
import { del, get, post, RequestError } from "../../web/lib/api.ts"
import { type Calendar, colorOf, type EventDetail, type Invitations, STATUS_WORDS } from "./api.ts"
import { browserZone, place, whenLabel } from "./dates.ts"

/**
 * One event, opened from the grid or from its address.
 *
 * What can be done here depends on whose event it is. Your own can be edited
 * and deleted, and your guests are told. Somebody else's can be answered, or
 * taken off your calendar, and that is all: what it says is theirs to change.
 * One on a subscribed calendar can only be read.
 */

type Step = "view" | "edit-which" | "delete" | "delete-which"

const ANSWERS = [
  ["accept", "accepted", "Accept"],
  ["tentative", "tentative", "Maybe"],
  ["decline", "declined", "Decline"],
] as const

export const EventDialog = ({
  id,
  recurrenceId,
  calendars,
  onClose,
  onEdit,
  onChanged,
  onGone,
}: {
  id: string
  recurrenceId: string | null
  calendars: Calendar[]
  onClose: () => void
  onEdit: (event: EventDetail, scope: "all" | "one") => void
  onChanged: () => void
  onGone: (invitations: Invitations | null) => void
}) => {
  const [nonce, setNonce] = useState(0)
  const { data, error, loading } = useLoad(
    () =>
      get<EventDetail>(
        `/api/mail/calendar/events/${id}?tz=${encodeURIComponent(browserZone())}${
          recurrenceId ? `&recurrence_id=${encodeURIComponent(recurrenceId)}` : ""
        }`,
      ),
    [id, recurrenceId, nonce],
  )
  const [step, setStep] = useState<Step>("view")
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)

  if (loading && !data) {
    return (
      <Dialog title="Event" onClose={onClose}>
        <Loading />
      </Dialog>
    )
  }
  if (error || !data) {
    const missing = error instanceof RequestError && error.status === 404
    return (
      <Dialog title="Event" onClose={onClose}>
        {missing ? (
          <p>
            This event is no longer on the calendar. It may have been deleted on another device.
          </p>
        ) : (
          <ErrorText error={error} />
        )}
        <button type="button" className="btn" onClick={onClose}>
          Back to the calendar
        </button>
      </Dialog>
    )
  }

  const event = data
  const calendar = calendars.find((c) => c.id === event.calendar_id)
  const mine = !event.organizer || event.organizer.me
  const invited = event.my_status !== null && !mine
  const oneOfMany = event.recurring && event.recurrence_id !== null

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setFailure(null)
    try {
      await work()
    } catch (e) {
      setFailure(e)
      setBusy(false)
    }
  }

  const answer = (status: string) =>
    run(async () => {
      await post(`/api/mail/calendar/events/${event.id}/respond`, { status })
      setNonce((n) => n + 1)
      setBusy(false)
      onChanged()
    })

  const remove = (scope: "all" | "one") =>
    run(async () => {
      const result = await del<{ invitations: Invitations }>(
        `/api/mail/calendar/events/${event.id}${
          scope === "one" && event.recurrence_id
            ? `?scope=one&recurrence_id=${encodeURIComponent(event.recurrence_id)}`
            : ""
        }`,
      )
      onGone(result.invitations ?? null)
    })

  return (
    <Dialog title={event.summary} onClose={onClose}>
      <dl className="cal-detail">
        <dt>When</dt>
        <dd>
          {whenLabel(place(event))}
          {event.repeats && <div className="muted">{event.repeats}</div>}
          {event.exception && <div className="muted">This occurrence differs from the series.</div>}
          {event.status === "cancelled" && (
            <div className="cal-bad">Cancelled by the organizer.</div>
          )}
        </dd>

        {event.location && (
          <>
            <dt>Where</dt>
            <dd>{event.location}</dd>
          </>
        )}

        <dt>Calendar</dt>
        <dd>
          <span className="cal-swatch" style={{ "--cal": colorOf(calendar) } as CSSProperties} />
          {calendar?.name ?? "Calendar"}
          {calendar?.read_only && <span className="muted"> (subscribed, read-only)</span>}
        </dd>

        {event.organizer && !event.organizer.me && (
          <>
            <dt>Organizer</dt>
            <dd>
              {event.organizer.name ? `${event.organizer.name} ` : ""}
              <span className="muted">{event.organizer.email}</span>
            </dd>
          </>
        )}

        {event.attendees.length > 0 && (
          <>
            <dt>Guests</dt>
            <dd>
              <ul className="cal-guests">
                {event.attendees.map((guest) => (
                  <li key={guest.email}>
                    <span className="truncate">{guest.name ?? guest.email}</span>
                    <span className="muted">{STATUS_WORDS[guest.status] ?? "No answer yet"}</span>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}

        {event.description && (
          <>
            <dt>Notes</dt>
            <dd className="cal-notes-text">{event.description}</dd>
          </>
        )}
      </dl>

      {invited && !calendar?.read_only && event.status !== "cancelled" && (
        <div className="cal-answer">
          <span className="label-text">Your answer, emailed to the organizer</span>
          <div className="row">
            {ANSWERS.map(([action, status, label]) => (
              <button
                key={action}
                type="button"
                className={`btn btn-sm${event.my_status === status ? " btn-primary" : ""}`}
                aria-pressed={event.my_status === status}
                disabled={busy}
                onClick={() => answer(action)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      <ErrorText error={failure} />

      {step === "view" && (
        <div className="row" style={{ justifyContent: "flex-end" }}>
          {!calendar?.read_only && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => setStep(oneOfMany && mine ? "delete-which" : "delete")}
            >
              {mine ? "Delete" : "Remove from my calendar"}
            </button>
          )}
          {event.editable && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => (oneOfMany ? setStep("edit-which") : onEdit(event, "all"))}
            >
              Edit
            </button>
          )}
        </div>
      )}

      {step === "edit-which" && (
        <div className="cal-confirm">
          <p>This event repeats. What do you want to change?</p>
          <div className="row">
            <button type="button" className="btn" onClick={() => onEdit(event, "one")}>
              Only this occurrence
            </button>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                // the series is edited from its own form, not this occurrence's
                const series = await get<EventDetail>(
                  `/api/mail/calendar/events/${event.id}?tz=${encodeURIComponent(browserZone())}`,
                ).catch(setFailure)
                if (series) onEdit(series, "all")
              }}
            >
              The whole series
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setStep("view")}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {step === "delete" && (
        <div className="cal-confirm">
          <p>
            {mine
              ? event.attendee_count > 0
                ? "Delete this event? Its guests are emailed a cancellation."
                : "Delete this event?"
              : "This removes your copy only, and tells no one. To say you are not coming, decline first."}
          </p>
          <div className="row">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => remove("all")}
            >
              {mine ? "Delete event" : "Remove my copy"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setStep("view")}>
              Keep it
            </button>
          </div>
        </div>
      )}

      {step === "delete-which" && (
        <div className="cal-confirm">
          <p>This event repeats. What do you want to delete?</p>
          <div className="row">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => remove("one")}
            >
              Only this occurrence
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => remove("all")}
            >
              The whole series
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setStep("view")}>
              Keep it
            </button>
          </div>
        </div>
      )}
    </Dialog>
  )
}
