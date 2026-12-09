import { navigate } from "../app.tsx"
import { Card, Copyable, ErrorText, Loading, useLoad } from "../components/index.tsx"
import { get } from "../lib/api.ts"

type Mailbox = {
  address: string
  webmail_url: string
  plan: { key: string; name: string }
  storage: { used: number; limit: number; used_label: string; limit_label: string }
  sent_today: number
  daily_send_limit: number
}

/**
 * Home for an account that holds one free address on a shared domain: it has
 * no domains to manage, so the overview would be empty. Where to read mail,
 * how full it is, and how to get more room.
 */
export const MailboxHome = () => {
  const { data, error, loading } = useLoad(() => get<Mailbox>("/api/mailbox"), [])
  if (loading) return <Loading />
  if (error) return <ErrorText error={error} />
  if (!data) return null

  const share = data.storage.limit ? Math.min(1, data.storage.used / data.storage.limit) : 0

  return (
    <div className="stack" style={{ display: "grid", gap: 16 }}>
      <Card title="Your address">
        <Copyable value={data.address} />
        <p style={{ marginBottom: 0 }}>
          <a className="btn btn-primary" href={data.webmail_url}>
            Open webmail
          </a>
        </p>
      </Card>

      <Card title="Storage">
        <p style={{ marginTop: 0 }}>
          {data.storage.used_label} of {data.storage.limit_label} used on the {data.plan.name} plan.
        </p>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(share * 100)}
          style={{ height: 8, borderRadius: 4, background: "var(--border)", overflow: "hidden" }}
        >
          <div
            style={{
              width: `${share * 100}%`,
              height: "100%",
              background: share > 0.9 ? "var(--bad)" : "var(--accent)",
            }}
          />
        </div>
        <p style={{ marginBottom: 0 }}>
          <button type="button" className="btn btn-sm" onClick={() => navigate("/plans")}>
            Get more space
          </button>
        </p>
      </Card>

      <Card title="Sending">
        <p className="muted" style={{ margin: 0 }}>
          {data.daily_send_limit
            ? `${data.sent_today} of ${data.daily_send_limit} messages sent in the last day.`
            : `${data.sent_today} messages sent in the last day.`}
        </p>
      </Card>

      <Card title="Mail apps">
        <p className="muted" style={{ marginTop: 0 }}>
          Sign in with your address and your password. Most apps find the settings themselves; if
          yours asks, the server for IMAP, SMTP and calendars is this one.
        </p>
      </Card>
    </div>
  )
}
