import { StrictMode, useCallback, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { Banner, Icon, icons, Loading, useLoad } from "./components/index.tsx"
import { get, post } from "./lib/api.ts"
import { AccountPage } from "./pages/account.tsx"
import { AdminsPage } from "./pages/admins.tsx"
import { AgentsPage } from "./pages/agents.tsx"
import { AuthPage } from "./pages/auth.tsx"
import { BillingPage, PlansPage } from "./pages/billing.tsx"
import { AddressDetailPage, DomainDetailPage, DomainsPage } from "./pages/domains.tsx"
import { FilterEditPage, FiltersPage } from "./pages/filters.tsx"
import { HookDetailPage, HooksPage } from "./pages/hooks.tsx"
import { JoinPage } from "./pages/join.tsx"
import { LogsPage } from "./pages/logs.tsx"
import { MailboxHome } from "./pages/mailbox.tsx"
import { OverviewPage } from "./pages/overview.tsx"
import {
  AddressRecoveryPage,
  ForgotPasswordPage,
  ResetPasswordPage,
  VerifyEmailPage,
} from "./pages/recover.tsx"
import { ReportsPage } from "./pages/reports.tsx"
import { SendersPage } from "./pages/senders.tsx"
import { SendingPage } from "./pages/sending.tsx"
import { TransfersPage } from "./pages/transfers.tsx"

export const BASE = "/app"

export type Me = {
  object: "user"
  id: string
  email: string
  name: string | null
  notifications_email: string | null
  status: string
  theme: "light" | "dark" | "lights_out"
  totp_enabled: boolean
  is_owner: boolean
  is_admin: boolean
  referral_code: string
  notification_prefs: Record<string, boolean>
  sending_hold: { reason: string; detail: string | null; held_at: string } | null
  shared_mailbox: boolean
}

type Notice = {
  id: string
  level: "info" | "warn"
  title: string
  body: string
  action?: { label: string; target: string }
}

// router

export const navigate = (path: string) => {
  window.history.pushState({}, "", `${BASE}${path}`)
  window.dispatchEvent(new PopStateEvent("popstate"))
}

/** The current path, minus the app's base, kept in sync with history. */
const readRoute = (): string => {
  const path = window.location.pathname
  const stripped = path.startsWith(BASE) ? path.slice(BASE.length) : path
  return stripped === "" ? "/" : stripped
}

const useRoute = (): string => {
  const [route, setRoute] = useState(readRoute)
  useEffect(() => {
    const onPop = () => setRoute(readRoute())
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [])
  return route
}

const NAV = [
  { label: "Overview", path: "/", icon: icons.overview },
  { label: "Domains", path: "/domains", icon: icons.domains },
  { label: "Reports", path: "/reports", icon: icons.check },
  { label: "Filters", path: "/filters", icon: icons.filters },
  { label: "Transfers", path: "/transfers", icon: icons.transfers },
  { label: "Webhooks", path: "/webhooks", icon: icons.webhook },
  { label: "Sending API", path: "/sending", icon: icons.send },
  { label: "Agent email", path: "/agents", icon: icons.agent },
  { label: "Account", path: "/account", icon: icons.account },
  { label: "Plans", path: "/plans", icon: icons.plans },
  { label: "Billing", path: "/billing", icon: icons.billing },
] as const

/**
 * Shown only to the account that owns the instance.
 *
 * The journal carries every account's addresses and delivery outcomes, so this
 * is not a feature of a plan — it belongs to whoever runs the machine. The API
 * enforces that independently; hiding the link is courtesy, not the control.
 */
const OWNER_NAV = [
  { label: "Administrators", path: "/admins", icon: icons.account },
  { label: "Logs", path: "/logs", icon: icons.docs },
] as const

/**
 * For the owner and system administrators: the API lets both act on senders,
 * since pausing a spamming account should not wait for one person.
 */
/**
 * An account holding one free address on a shared domain has no domains, keys
 * or hooks to manage: its mailbox, its account, and the way to more room.
 */
const MAILBOX_NAV = [
  { label: "Mailbox", path: "/", icon: icons.mail },
  { label: "Account", path: "/account", icon: icons.account },
  { label: "Plans", path: "/plans", icon: icons.plans },
  { label: "Billing", path: "/billing", icon: icons.billing },
] as const

const ADMIN_NAV = [{ label: "Senders", path: "/senders", icon: icons.send }] as const

const titleFor = (route: string): string => {
  if (route.startsWith("/logs")) return "Server logs"
  if (route.startsWith("/admins")) return "Administrators"
  if (route.startsWith("/senders")) return "Senders"

  if (route.startsWith("/domains")) return "Domains"
  if (route.startsWith("/reports")) return "DMARC & TLS reports"
  if (route.startsWith("/addresses")) return "Address"
  if (route.startsWith("/filters")) return "Filters"
  if (route.startsWith("/transfers")) return "Transfers"
  if (route.startsWith("/webhooks")) return "Webhooks"
  if (route.startsWith("/sending")) return "Sending API"
  if (route.startsWith("/agents")) return "Agent email"
  if (route.startsWith("/account")) return "Account"
  if (route.startsWith("/plans")) return "Plans"
  if (route.startsWith("/billing")) return "Billing"
  return "Overview"
}

const Shell = ({
  me,
  onUpdated,
  onSignOut,
}: {
  me: Me
  onUpdated: (me: Me) => void
  onSignOut: () => void
}) => {
  const route = useRoute()

  const system = me.is_owner || me.is_admin
  const items = me.shared_mailbox
    ? [...MAILBOX_NAV]
    : [...NAV, ...(system ? ADMIN_NAV : []), ...(me.is_owner ? OWNER_NAV : [])]

  const active = [...items]
    .sort((a, b) => b.path.length - a.path.length)
    .find((item) => (item.path === "/" ? route === "/" : route.startsWith(item.path)))

  const render = () => {
    if (me.shared_mailbox) {
      if (route.startsWith("/account"))
        return <AccountPage me={me} onUpdated={onUpdated} onSignOut={onSignOut} />
      if (route.startsWith("/plans")) return <PlansPage />
      if (route.startsWith("/billing")) return <BillingPage />
      return <MailboxHome />
    }
    if (route === "/" || route === "") return <OverviewPage name={me.name} />

    const domainDetail = route.match(/^\/domains\/([0-9a-f-]{36})/)
    if (domainDetail) return <DomainDetailPage id={domainDetail[1]!} />
    if (route.startsWith("/domains")) return <DomainsPage />

    const addressDetail = route.match(/^\/addresses\/([0-9a-f-]{36})/)
    if (addressDetail) return <AddressDetailPage id={addressDetail[1]!} />

    const filterDetail = route.match(/^\/filters\/([0-9a-f-]{36}|new)/)
    if (filterDetail) return <FilterEditPage id={filterDetail[1]!} />
    if (route.startsWith("/filters")) return <FiltersPage />

    const hookDetail = route.match(/^\/webhooks\/([0-9a-f-]{36})/)
    if (hookDetail) return <HookDetailPage id={hookDetail[1]!} />
    if (route.startsWith("/webhooks")) return <HooksPage />

    if (route.startsWith("/reports")) return <ReportsPage />
    if (route.startsWith("/sending")) return <SendingPage />
    if (route.startsWith("/agents")) return <AgentsPage />
    if (route.startsWith("/transfers")) return <TransfersPage />
    if (route.startsWith("/account"))
      return <AccountPage me={me} onUpdated={onUpdated} onSignOut={onSignOut} />
    if (route.startsWith("/plans")) return <PlansPage />
    if (route.startsWith("/billing")) return <BillingPage />
    if (route.startsWith("/admins") && me.is_owner) return <AdminsPage />
    if (route.startsWith("/logs") && me.is_owner) return <LogsPage />
    const senderDetail = route.match(/^\/senders\/([0-9a-f-]{36})/)
    if (senderDetail && system) return <SendersPage id={senderDetail[1]!} />
    if (route.startsWith("/senders") && system) return <SendersPage />

    return <OverviewPage name={me.name} />
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">🏴 Corsair</div>

        <nav>
          {items.map((item) => (
            <button
              type="button"
              key={item.path}
              className={`nav-item${active?.path === item.path ? " active" : ""}`}
              onClick={() => navigate(item.path)}
            >
              <Icon path={item.icon} />
              {item.label}
            </button>
          ))}
        </nav>

        {/*
          A real link, not a route: the webmail is a separate application with
          its own session cookie, and it opens in a new tab so the panel is not
          lost mid-task. `rel="noopener"` because `target="_blank"` otherwise
          hands the opened page a reference back to this one.
        */}
        <a
          className="nav-item nav-external"
          href="/webmail"
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon path={icons.mail} />
          <span>Webmail</span>
          <Icon path={icons.external} size={13} />
        </a>

        <div className="sidebar-footer">
          <button type="button" className="nav-item" onClick={() => navigate("/account")}>
            <Icon path={icons.account} />
            <span className="truncate">{me.name ?? me.email}</span>
          </button>
          <button type="button" className="nav-item" onClick={onSignOut}>
            <Icon path={icons.logout} />
            Sign out
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <h1>
            {me.shared_mailbox && titleFor(route) === "Overview" ? "Mailbox" : titleFor(route)}
          </h1>
          <div className="row">
            <a className="btn btn-sm" href="/docs">
              Docs
            </a>
          </div>
        </header>
        <div className="content">
          <Notices route={route} />
          {render()}
        </div>
      </main>
    </div>
  )
}

/**
 * What needs doing, above whatever page you happened to open.
 *
 * Reloaded on navigation rather than only at sign-in, so acting on one makes it
 * disappear without a refresh — which is also why there is no dismiss button.
 * Every notice here is something this account can fix, and fixing it is the
 * only way to clear it.
 */
const Notices = ({ route }: { route: string }) => {
  const { data } = useLoad(() => get<{ data: Notice[] }>("/api/notices"), [route])
  const notices = data?.data ?? []
  if (!notices.length) return null

  return (
    <div style={{ display: "grid", gap: 10, marginBottom: 18 }}>
      {notices.map((notice) => (
        <Banner key={notice.id} kind={notice.level === "warn" ? "warn" : "info"}>
          <Icon path={notice.level === "warn" ? icons.warn : icons.overview} size={15} />
          <span style={{ flex: 1 }}>
            <strong>{notice.title}</strong> — {notice.body}
          </span>
          {notice.action && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate(notice.action!.target)}
            >
              {notice.action.label}
            </button>
          )}
        </Banner>
      ))}
    </div>
  )
}

const App = () => {
  const [me, setMe] = useState<Me | null>(null)
  const [ready, setReady] = useState(false)
  const [forgot, setForgot] = useState(false)
  const route = useRoute()

  const load = useCallback(() => {
    get<Me>("/api/auth/me")
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => setReady(true))
  }, [])

  useEffect(load, [load])

  // The theme lives on the account, so it follows a customer between machines
  // rather than being a per-browser setting they have to redo.
  useEffect(() => {
    document.documentElement.dataset.theme = me?.theme ?? "dark"
  }, [me?.theme])

  const signOut = useCallback(async () => {
    await post("/api/auth/logout").catch(() => {})
    setMe(null)
    navigate("/")
  }, [])

  if (!ready) return <Loading />

  // These render before the sign-in gate: somebody who has lost their password
  // cannot sign in to reach them.
  const params = new URLSearchParams(window.location.search)
  if (route.startsWith("/reset")) {
    return <ResetPasswordPage token={params.get("token") ?? ""} onDone={() => navigate("/")} />
  }
  if (route.startsWith("/verify")) {
    return (
      <VerifyEmailPage
        token={params.get("token") ?? ""}
        onDone={() => {
          load()
          navigate("/")
        }}
      />
    )
  }
  if (route.startsWith("/recover")) return <AddressRecoveryPage />
  if (!me && route.startsWith("/join")) {
    return (
      <JoinPage
        onAuthenticated={(created) => {
          setMe(created)
          navigate("/")
        }}
      />
    )
  }
  if (!me && forgot) return <ForgotPasswordPage onBack={() => setForgot(false)} />

  if (!me) return <AuthPage onAuthenticated={setMe} onForgot={() => setForgot(true)} />
  return <Shell me={me} onUpdated={setMe} onSignOut={signOut} />
}

const root = document.getElementById("root")
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
