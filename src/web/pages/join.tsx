import { useEffect, useState } from "react"
import { type Me, navigate } from "../app.tsx"
import { Card, ErrorText, Field, Loading, Spinner, useLoad } from "../components/index.tsx"
import { get, post } from "../lib/api.ts"

type OpenDomain = { name: string }
type Availability = { available: boolean; reason?: string }

/**
 * Claiming a free address on a shared domain. Reached at /app/join, before the
 * sign-in gate. The account it makes signs in to this panel, the webmail and
 * every mail client with the one password.
 */
export const JoinPage = ({ onAuthenticated }: { onAuthenticated: (me: Me) => void }) => {
  const domains = useLoad(
    () =>
      get<{
        data: OpenDomain[]
        free_plan: { storage: string; daily_send_limit: number } | null
      }>("/api/mailboxes/domains"),
    [],
  )
  const [local, setLocal] = useState("")
  const [domain, setDomain] = useState("")
  const [name, setName] = useState("")
  const [password, setPassword] = useState("")
  const [recovery, setRecovery] = useState("")
  // A field people never see. See the route: a filled one is a bot.
  const [website, setWebsite] = useState("")
  const [check, setCheck] = useState<Availability | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)

  const offered = domains.data?.data ?? []
  const plan = domains.data?.free_plan ?? null
  const chosen = domain || offered[0]?.name || ""

  // Asks once typing pauses, so a name is not checked a letter at a time.
  useEffect(() => {
    setCheck(null)
    if (local.trim().length < 3 || !chosen) return
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ local: local.trim(), domain: chosen })
      get<Availability>(`/api/mailboxes/available?${query}`)
        .then(setCheck)
        .catch(() => setCheck(null))
    }, 400)
    return () => clearTimeout(timer)
  }, [local, chosen])

  if (domains.loading) return <Loading />

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const me = await post<Me>("/api/mailboxes", {
        local_part: local.trim(),
        domain: chosen,
        password,
        name: name || undefined,
        recovery_email: recovery || undefined,
        website: website || undefined,
      })
      onAuthenticated(me)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <Card>
          <div style={{ textAlign: "center", marginBottom: 20 }}>
            <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: "-0.03em" }}>
              Get a free address
            </div>
            <div className="muted">Webmail, IMAP and your phone, with one password.</div>
          </div>

          {offered.length === 0 ? (
            <p className="muted" style={{ textAlign: "center" }}>
              This server is not offering free addresses right now.
            </p>
          ) : (
            <form onSubmit={submit}>
              <Field label="Name">
                <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
              </Field>

              <Field
                label="Address"
                hint={
                  check
                    ? check.available
                      ? "Available."
                      : (check.reason ?? "Not available.")
                    : "3 to 32 letters, numbers, dots, dashes or underscores."
                }
              >
                <div className="row" style={{ gap: 6, alignItems: "center" }}>
                  <input
                    required
                    value={local}
                    onChange={(e) => setLocal(e.target.value)}
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <span className="muted">@</span>
                  {offered.length === 1 ? (
                    <span className="mono">{chosen}</span>
                  ) : (
                    <select value={chosen} onChange={(e) => setDomain(e.target.value)}>
                      {offered.map((d) => (
                        <option key={d.name} value={d.name}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </Field>

              <Field label="Password" hint="At least 12 characters.">
                <input
                  type="password"
                  required
                  minLength={12}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                />
              </Field>

              <Field
                label="Recovery email"
                hint="Optional. Where a password reset goes if you are locked out."
              >
                <input
                  type="email"
                  value={recovery}
                  onChange={(e) => setRecovery(e.target.value)}
                  autoComplete="email"
                />
              </Field>

              <div
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: "-10000px",
                  width: 1,
                  height: 1,
                  overflow: "hidden",
                }}
              >
                <label>
                  Website
                  <input
                    tabIndex={-1}
                    autoComplete="off"
                    value={website}
                    onChange={(e) => setWebsite(e.target.value)}
                  />
                </label>
              </div>

              {error != null && (
                <div style={{ marginBottom: 14 }}>
                  <ErrorText error={error} />
                </div>
              )}

              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: "100%" }}
                disabled={busy || check?.available === false}
              >
                {busy ? <Spinner /> : `Create ${local.trim() || "your address"}@${chosen}`}
              </button>

              <p className="hint" style={{ marginTop: 12, textAlign: "center" }}>
                {plan &&
                  `Free addresses come with ${plan.storage} of storage${plan.daily_send_limit ? ` and can send ${plan.daily_send_limit} messages a day` : ""}; more space is a paid upgrade. `}
                By creating an account you agree to the{" "}
                <a href="/legal/terms.html" target="_blank" rel="noreferrer">
                  terms of service
                </a>{" "}
                and the{" "}
                <a href="/legal/privacy.html" target="_blank" rel="noreferrer">
                  privacy policy
                </a>
                .
              </p>
            </form>
          )}

          <div style={{ marginTop: 16, textAlign: "center" }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate("/")}>
              I already have an account
            </button>
          </div>
        </Card>
      </div>
    </div>
  )
}
