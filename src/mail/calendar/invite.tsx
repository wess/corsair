import { useState } from "react"
import { ErrorText } from "../../web/components/index.tsx"
import { post } from "../../web/lib/api.ts"
import { type Invitation, STATUS_WORDS } from "./api.ts"
import { parseYmd, whenLabel } from "./dates.ts"

/**
 * An invitation, shown on the message that carries it.
 *
 * Reading the message puts nothing on the calendar. Answering does two things
 * and the card says both: the event is filed, and the organizer is emailed.
 * The organizer's address is printed because that is where the answer goes,
 * and it is whatever the invitation says it is, not necessarily the sender.
 */

const HEADINGS: Record<string, string> = {
  REQUEST: "Invitation",
  CANCEL: "Cancelled event",
  PUBLISH: "Event",
  COUNTER: "Proposed new time",
}

const ANSWERED: Record<string, string> = {
  ACCEPTED: "You accepted.",
  DECLINED: "You declined.",
  TENTATIVE: "You answered maybe.",
}

const LABELS = {
  accept: "Accept",
  tentative: "Maybe",
  decline: "Decline",
  add: "Add to calendar",
  remove: "Remove from calendar",
} as const

const CURRENT: Record<string, string> = {
  accept: "ACCEPTED",
  tentative: "TENTATIVE",
  decline: "DECLINED",
}

export const InvitationCard = ({
  messageId,
  invitation: initial,
  onShow,
}: {
  messageId: string
  invitation: Invitation
  onShow: (eventId: string, start: string | null) => void
}) => {
  const [invitation, setInvitation] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const act = async (action: Invitation["actions"][number]) => {
    setBusy(true)
    setError(null)
    try {
      setInvitation(
        await post<Invitation>(`/api/mail/messages/${messageId}/invitation`, { action }),
      )
    } catch (failure) {
      setError(failure)
    }
    setBusy(false)
  }

  // In the reader's own time zone, like the calendar. The server's sentence
  // is in the organizer's, and is what is left when an answer names no time.
  const from = invitation.start
    ? invitation.all_day
      ? parseYmd(invitation.start)
      : new Date(invitation.start)
    : null
  const to = invitation.end
    ? invitation.all_day
      ? parseYmd(invitation.end)
      : new Date(invitation.end)
    : null
  const when = from && to ? whenLabel({ from, to, all_day: invitation.all_day }) : invitation.when

  const reply = invitation.reply
  const answering = invitation.actions.includes("accept")
  const heading = reply
    ? `${reply.name ?? reply.email}: ${STATUS_WORDS[reply.status.toLowerCase()] ?? "answered"}`
    : (HEADINGS[invitation.method] ?? "Event")

  return (
    <section className="cal-invite" aria-label={heading}>
      <div className="cal-invite-kind">{heading}</div>
      <div className="cal-invite-title">{invitation.summary}</div>
      {when && <div>{when}</div>}
      {invitation.repeats && <div className="muted">{invitation.repeats}</div>}
      {invitation.location && <div>{invitation.location}</div>}
      {invitation.organizer && !reply && (
        <div className="muted">
          Organized by {invitation.organizer.name ? `${invitation.organizer.name}, ` : ""}
          {invitation.organizer.email}
          {answering && ". Your answer is emailed to that address."}
        </div>
      )}
      {invitation.attendee_count > 1 && !reply && (
        <div className="muted">{invitation.attendee_count} guests</div>
      )}

      {invitation.stored?.cancelled ? (
        <p className="cal-bad">This event was cancelled and is still on your calendar.</p>
      ) : (
        invitation.stored?.status &&
        ANSWERED[invitation.stored.status] && <p>{ANSWERED[invitation.stored.status]}</p>
      )}

      <ErrorText error={error} />

      {(invitation.actions.length > 0 || invitation.stored) && (
        <div className="row">
          {invitation.actions.map((action) => {
            const current = invitation.stored?.status === CURRENT[action]
            return (
              <button
                key={action}
                type="button"
                className={`btn btn-sm${current ? " btn-primary" : action === "remove" ? " btn-danger" : ""}`}
                aria-pressed={action in CURRENT ? current : undefined}
                disabled={busy}
                onClick={() => act(action)}
              >
                {LABELS[action]}
              </button>
            )
          })}
          {invitation.stored && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => onShow(invitation.stored!.id, invitation.start)}
            >
              Show in calendar
            </button>
          )}
        </div>
      )}
    </section>
  )
}
