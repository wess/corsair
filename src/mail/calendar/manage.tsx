import { type CSSProperties, useEffect, useRef, useState } from "react"
import {
  Banner,
  Copyable,
  Dialog,
  ErrorText,
  Field,
  Icon,
  icons,
} from "../../web/components/index.tsx"
import { del, patch, post } from "../../web/lib/api.ts"
import { type Calendar, COLORS, colorOf } from "./api.ts"

/**
 * The mailbox's calendars: which are shown, what they are called, and where a
 * subscribed one comes from.
 */

const tint = (color: string): CSSProperties => ({ "--cal": color }) as CSSProperties

export const CalendarList = ({
  calendars,
  hidden,
  onToggle,
  onEdit,
}: {
  calendars: Calendar[]
  hidden: Set<string>
  onToggle: (id: string) => void
  onEdit: (calendar: Calendar) => void
}) => (
  <ul className="cal-calendars">
    {calendars.map((calendar) => (
      <li key={calendar.id}>
        <label style={tint(colorOf(calendar))}>
          <input
            type="checkbox"
            checked={!hidden.has(calendar.id)}
            onChange={() => onToggle(calendar.id)}
          />
          <span className="truncate">{calendar.name}</span>
        </label>
        {calendar.subscription?.error && (
          <span className="cal-bad" title={calendar.subscription.error}>
            <Icon path={icons.warn} size={14} />
            <span className="cal-sr">This subscription could not be refreshed.</span>
          </span>
        )}
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => onEdit(calendar)}
          aria-label={`Edit ${calendar.name}`}
        >
          Edit
        </button>
      </li>
    ))}
  </ul>
)

const Swatches = ({ value, onChange }: { value: string; onChange: (color: string) => void }) => (
  <fieldset className="cal-swatches">
    <legend className="label-text">Color</legend>
    {COLORS.map((color) => (
      <label key={color.value} title={color.name}>
        <input
          type="radio"
          name="calendar-color"
          value={color.value}
          checked={value.toLowerCase() === color.value}
          onChange={() => onChange(color.value)}
        />
        <span style={{ background: color.value }} />
        <span className="cal-sr">{color.name}</span>
      </label>
    ))}
  </fieldset>
)

export const NewCalendar = ({
  onClose,
  onDone,
}: {
  onClose: () => void
  onDone: (calendar: Calendar) => void
}) => {
  const [mode, setMode] = useState<"new" | "subscribe">("new")
  const [name, setName] = useState("")
  const [url, setUrl] = useState("")
  const [color, setColor] = useState(COLORS[0]!.value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  // after the dialog's own effect has opened it; `autoFocus` fires too early
  const nameField = useRef<HTMLInputElement>(null)
  useEffect(() => nameField.current?.focus(), [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onDone(
        await post<Calendar>(
          "/api/mail/calendars",
          mode === "new" ? { name, color } : { name, color, url },
        ),
      )
    } catch (failure) {
      setError(failure)
      setBusy(false)
    }
  }

  return (
    <Dialog title="Add a calendar" onClose={onClose}>
      <div className="segmented" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={mode === "new" ? "active" : undefined}
          aria-pressed={mode === "new"}
          onClick={() => setMode("new")}
        >
          New calendar
        </button>
        <button
          type="button"
          className={mode === "subscribe" ? "active" : undefined}
          aria-pressed={mode === "subscribe"}
          onClick={() => setMode("subscribe")}
        >
          Subscribe to one
        </button>
      </div>

      <form onSubmit={submit} className="cal-editor">
        {mode === "subscribe" && (
          <Field
            label="Calendar address"
            hint="The private iCal (.ics) link from the other calendar's sharing settings. It is shown here read-only, refreshed about once an hour, and synced to your devices with the rest."
          >
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://calendar.example.com/your-private-link/basic.ics"
              autoFocus
            />
          </Field>
        )}
        <Field
          label="Name"
          hint={mode === "subscribe" ? "Leave empty to use the calendar's own name." : undefined}
        >
          <input
            ref={nameField}
            value={name}
            required={mode === "new"}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Swatches value={color} onChange={setColor} />
        <ErrorText error={error} />
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy
              ? mode === "subscribe"
                ? "Fetching the calendar"
                : "Adding"
              : mode === "subscribe"
                ? "Subscribe"
                : "Add calendar"}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

export const EditCalendar = ({
  calendar,
  onClose,
  onDone,
}: {
  calendar: Calendar
  onClose: () => void
  onDone: () => void
}) => {
  const [name, setName] = useState(calendar.name)
  const [color, setColor] = useState(colorOf(calendar))
  const [current, setCurrent] = useState(calendar)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const subscription = current.subscription

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (failure) {
      setError(failure)
    }
    setBusy(false)
  }

  return (
    <Dialog title={`Edit ${calendar.name}`} onClose={onClose}>
      <form
        className="cal-editor"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            await patch(`/api/mail/calendars/${calendar.id}`, { name, color })
            onDone()
          })
        }}
      >
        <Field label="Name">
          <input value={name} required maxLength={200} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Swatches value={color} onChange={setColor} />

        {subscription && (
          <div className="cal-subscription">
            <p>
              Subscribed from <strong>{subscription.host ?? "another server"}</strong>. Events in it
              change there, not here.
              {subscription.checked_at &&
                ` Last checked ${new Date(subscription.checked_at).toLocaleString()}.`}
            </p>
            {subscription.error && (
              <Banner kind="warn">
                <Icon path={icons.warn} size={15} />
                <span>{subscription.error} The last good copy is still shown.</span>
              </Banner>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setCurrent(await post<Calendar>(`/api/mail/calendars/${calendar.id}/refresh`))
                })
              }
            >
              <Icon path={icons.refresh} size={14} /> Refresh now
            </button>
          </div>
        )}

        <ErrorText error={error} />

        {confirming ? (
          <div className="cal-confirm">
            <p>
              {subscription
                ? "Unsubscribe? The calendar itself is untouched; it just stops being shown here and on your devices."
                : "Delete this calendar and every event in it? It is removed from your devices too, and cannot be undone."}
            </p>
            <div className="row">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await del(`/api/mail/calendars/${calendar.id}`)
                    onDone()
                  })
                }
              >
                {subscription ? "Unsubscribe" : "Delete calendar"}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>
                Keep it
              </button>
            </div>
          </div>
        ) : (
          <div className="row spread">
            <button type="button" className="btn btn-danger" onClick={() => setConfirming(true)}>
              {subscription ? "Unsubscribe" : "Delete"}
            </button>
            <div className="row">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Save
              </button>
            </div>
          </div>
        )}
      </form>
    </Dialog>
  )
}

/**
 * What to type into a phone or desktop calendar to sync with this mailbox.
 * `server` is the installation's own host: on a custom webmail domain the
 * page's host serves webmail only, and CalDAV lives where the panel does.
 */
export const SyncDialog = ({
  email,
  server,
  docs,
  onClose,
}: {
  email: string
  server: string
  docs: string
  onClose: () => void
}) => (
  <Dialog title="Sync a phone or computer" onClose={onClose}>
    <p>
      Add a CalDAV account in your device's calendar settings with these details. Every calendar
      here appears on the device, and what you change there appears here.
    </p>
    <dl className="cal-detail">
      <dt>Server</dt>
      <dd>
        <Copyable value={server} />
      </dd>
      <dt>Username</dt>
      <dd>
        <Copyable value={email} />
      </dd>
      <dt>Password</dt>
      <dd>Your mailbox password, or an app password if you use them.</dd>
      <dt>Path</dt>
      <dd>
        <Copyable value="/dav/" /> <span className="muted">only if the device asks for one</span>
      </dd>
    </dl>
    <p>
      <a href={docs} target="_blank" rel="noreferrer">
        Steps for iPhone, Mac, Android and Thunderbird
      </a>
    </p>
  </Dialog>
)
