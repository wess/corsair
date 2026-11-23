import type { Occurrence } from "./dates.ts"

/** What the calendar API returns, as the client reads it. */

export type Calendar = {
  id: string
  name: string
  color: string | null
  description: string | null
  default: boolean
  read_only: boolean
  subscription: { host: string | null; checked_at: string | null; error: string | null } | null
  path: string
}

export type Recurrence = {
  freq: "daily" | "weekly" | "monthly" | "yearly"
  interval: number
  by_day?: string[]
  count?: number | null
  until?: string | null
}

export type EventForm = {
  summary: string
  location: string
  description: string
  all_day: boolean
  start: string
  end: string
  timezone: string | null
  recurrence: Recurrence | "keep" | null
  attendees: { email: string; name?: string | null }[]
  alarm: number | null
}

export type Invitations = { sent: number; error: string | null }

export type EventDetail = Occurrence & {
  etag: string
  description: string
  attendees: { email: string; name: string | null; status: string }[]
  repeats: string | null
  custom_recurrence: boolean
  form: EventForm
  invitations?: Invitations
}

export type Invitation = {
  method: string
  uid: string
  summary: string
  location: string
  description: string
  when: string
  start: string | null
  end: string | null
  all_day: boolean
  repeats: string | null
  recurrence_id: string | null
  organizer: { email: string; name: string | null } | null
  attendees: { email: string; name: string | null; status: string }[]
  attendee_count: number
  invited: boolean
  stored: { id: string; status: string | null; cancelled: boolean } | null
  reply: { email: string; name: string | null; status: string } | null
  actions: ("accept" | "tentative" | "decline" | "add" | "remove")[]
}

/**
 * Colours a new calendar can be given. They label the user's own data, so they
 * are chosen to stay apart from each other as a thin bar and a faint tint, in
 * both themes, rather than to match the interface's accent.
 */
export const COLORS: { value: string; name: string }[] = [
  { value: "#2f6fed", name: "Blue" },
  { value: "#0a8f5b", name: "Green" },
  { value: "#c2410c", name: "Rust" },
  { value: "#b4234a", name: "Crimson" },
  { value: "#7c3aed", name: "Violet" },
  { value: "#0e7490", name: "Teal" },
  { value: "#a16207", name: "Ochre" },
  { value: "#57606a", name: "Slate" },
]

/** A calendar's colour as CSS. Clients that write `#RRGGBBAA` mean the first six. */
export const colorOf = (calendar: Calendar | undefined): string =>
  calendar?.color && /^#[0-9a-fA-F]{6}/.test(calendar.color)
    ? calendar.color.slice(0, 7)
    : COLORS[0]!.value

export const STATUS_WORDS: Record<string, string> = {
  accepted: "Accepted",
  declined: "Declined",
  tentative: "Maybe",
  "needs-action": "No answer yet",
  delegated: "Delegated",
}
