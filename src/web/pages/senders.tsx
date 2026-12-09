import { useState } from "react"
import { navigate } from "../app.tsx"
import {
  Banner,
  Card,
  ErrorText,
  Field,
  Icon,
  icons,
  Loading,
  Pill,
  useLoad,
} from "../components/index.tsx"
import { formatDate, get, post } from "../lib/api.ts"

/**
 * Who is sending what, and the switch that stops them.
 *
 * Every account shares this server's IP, so one account's bounces and spam
 * complaints decide whether everyone else's mail is accepted. This page is the
 * operator's view of that: worst senders first, with the hold that pauses one
 * without touching their incoming mail.
 */

type Hold = { reason: string; detail: string | null; held_at: string }

type Sender = {
  user_id: string
  email: string
  status: string
  is_owner: boolean
  created_at: string
  ramp_daily_limit: number | null
  pool: string | null
  sending_from: string | null
  hold: Hold | null
  held_messages: number
  stats: {
    finished: number
    sent: number
    bounced: number
    refused: number
    complaints: number
    deferred: number
    bounce_rate: number
    refusal_rate: number
    complaint_rate: number
  }
}

type Failure = {
  recipient: string
  sender: string
  code: number | null
  reply: string | null
  at: string
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`

/** Shaded from the thresholds' defaults, so the numbers that matter stand out. */
const ratePill = (rate: number, warnAt: number) => (
  <Pill kind={rate >= warnAt ? "bad" : rate >= warnAt / 2 ? "warn" : "neutral"}>{pct(rate)}</Pill>
)

const REASONS: Record<string, string> = {
  bounces: "Bounces",
  complaints: "Complaints",
  refusals: "Refused as spam",
  manual: "Paused by hand",
}

export const SendersPage = ({ id }: { id?: string }) =>
  id ? <SenderDetail id={id} /> : <SenderList />

const SenderList = () => {
  const [span, setSpan] = useState<"24h" | "7d">("24h")
  const { data, loading, error } = useLoad(
    () => get<{ data: Sender[] }>(`/api/senders?window=${span}`),
    [span],
  )

  return (
    <Card
      title="Senders"
      actions={
        <div className="row">
          {(["24h", "7d"] as const).map((w) => (
            <button
              key={w}
              type="button"
              className={`btn btn-sm${w === span ? "" : " btn-ghost"}`}
              onClick={() => setSpan(w)}
            >
              {w === "24h" ? "Last day" : "Last week"}
            </button>
          ))}
        </div>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        Every account here sends from the same address, so one account's bounces and complaints
        decide whether everyone else's mail arrives. Paused accounts keep their incoming mail; what
        they queued waits here until you release or discard it.
      </p>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorText error={error} />
      ) : !data?.data.length ? (
        <Banner>
          <Icon path={icons.check} size={15} />
          <span>Nobody has sent anything in this window.</span>
        </Banner>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>Delivered</th>
              <th>Bounced</th>
              <th>Refused</th>
              <th>Complaints</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {data.data.map((s) => (
              <tr key={s.user_id}>
                <td>
                  {/* A button rather than a clickable row, so it is reachable by keyboard. */}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => navigate(`/senders/${s.user_id}`)}
                  >
                    {s.email}
                  </button>
                  {s.ramp_daily_limit !== null && (
                    <div className="muted">New account: {s.ramp_daily_limit} a day</div>
                  )}
                </td>
                <td>
                  {s.stats.sent} / {s.stats.finished}
                </td>
                <td>{ratePill(s.stats.bounce_rate, 0.1)}</td>
                <td>{ratePill(s.stats.refusal_rate, 0.05)}</td>
                <td>{s.stats.complaints ? <Pill kind="bad">{s.stats.complaints}</Pill> : "0"}</td>
                <td>
                  {s.hold ? (
                    <Pill kind="bad">
                      Paused{s.held_messages ? `, ${s.held_messages} waiting` : ""}
                    </Pill>
                  ) : (
                    <Pill kind="good">Sending</Pill>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  )
}

const SenderDetail = ({ id }: { id: string }) => {
  const { data, loading, error, reload } = useLoad(
    () => get<Sender & { recent_failures: Failure[]; pools: string[] }>(`/api/senders/${id}`),
    [id],
  )
  const [detail, setDetail] = useState("")
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const [confirmPurge, setConfirmPurge] = useState(false)

  if (loading) return <Loading />
  if (error) return <ErrorText error={error} />
  if (!data) return null

  const act = async (path: string, body?: unknown) => {
    setBusy(true)
    setActionError(null)
    try {
      await post(`/api/senders/${id}/${path}`, body)
      setConfirmPurge(false)
      reload()
    } catch (e) {
      setActionError(e)
    } finally {
      setBusy(false)
    }
  }

  const s = data.stats

  return (
    <>
      <Card
        title={data.email}
        actions={
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => navigate("/senders")}
          >
            All senders
          </button>
        }
      >
        <ErrorText error={actionError} />
        {data.hold ? (
          <>
            <Banner kind="bad">
              <Icon path={icons.warn} size={15} />
              <span>
                {REASONS[data.hold.reason] ?? data.hold.reason} since{" "}
                {formatDate(data.hold.held_at)}. {data.hold.detail}
              </span>
            </Banner>
            <p>
              {data.held_messages} message{data.held_messages === 1 ? "" : "s"} waiting. Releasing
              sends them; discarding drops them without telling anyone, because held mail is usually
              the reason for the hold.
            </p>
            <div className="row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => act("release")}
              >
                Resume sending
              </button>
              {data.held_messages > 0 &&
                (confirmPurge ? (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => act("purge")}
                  >
                    Discard {data.held_messages} for good
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => setConfirmPurge(true)}
                  >
                    Discard waiting mail
                  </button>
                ))}
            </div>
          </>
        ) : data.is_owner ? (
          <p className="muted">This is the server owner's account, which is never paused.</p>
        ) : (
          <>
            <Field label="Reason" hint="Shown to the account, and in the notice it receives.">
              <input value={detail} maxLength={500} onChange={(e) => setDetail(e.target.value)} />
            </Field>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => act("hold", detail.trim() ? { detail: detail.trim() } : {})}
            >
              Pause sending
            </button>
          </>
        )}
      </Card>

      <Card title="Sending address">
        <p className="muted" style={{ marginTop: 0 }}>
          Sending from <strong>{data.sending_from ?? "the main address"}</strong>.{" "}
          {data.pool === null
            ? "Chosen automatically: new accounts and recently released ones use the isolation pool when one is configured."
            : "Pinned by an administrator."}
        </p>
        {data.pools.length > 1 && (
          <Field label="Pool">
            <select
              value={data.pool ?? ""}
              disabled={busy}
              onChange={(e) => act("pool", { pool: e.target.value || null })}
            >
              <option value="">Automatic</option>
              {data.pools.map((p) => (
                <option key={p} value={p}>
                  {p === "default" ? "Main address" : p}
                </option>
              ))}
            </select>
          </Field>
        )}
      </Card>

      <Card title="Last day">
        <table>
          <tbody>
            <tr>
              <td>Delivered</td>
              <td>
                {s.sent} of {s.finished}
              </td>
            </tr>
            <tr>
              <td>Bounced (address does not exist)</td>
              <td>
                {s.bounced} ({pct(s.bounce_rate)})
              </td>
            </tr>
            <tr>
              <td>Refused as spam or by policy</td>
              <td>
                {s.refused} ({pct(s.refusal_rate)})
              </td>
            </tr>
            <tr>
              <td>Spam complaints</td>
              <td>{s.complaints}</td>
            </tr>
            <tr>
              <td>Still retrying</td>
              <td>{s.deferred}</td>
            </tr>
            <tr>
              <td>Account opened</td>
              <td>
                {formatDate(data.created_at)}
                {data.ramp_daily_limit !== null &&
                  ` (new: limited to ${data.ramp_daily_limit} a day)`}
              </td>
            </tr>
          </tbody>
        </table>
      </Card>

      <Card title="Recent permanent failures">
        {data.recent_failures.length === 0 ? (
          <p className="muted">None.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Recipient</th>
                <th>Reply</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {data.recent_failures.map((f) => (
                <tr key={`${f.recipient}-${f.at}`}>
                  <td className="mono">{f.recipient}</td>
                  <td className="mono">{f.reply}</td>
                  <td>{formatDate(f.at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  )
}
