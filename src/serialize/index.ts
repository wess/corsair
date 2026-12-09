import type {
  DmarcOrgRow,
  DmarcSourceRow,
  DmarcTotals,
  TlsOrgRow,
  TlsResultRow,
  TlsTotals,
} from "../authreports/index.ts"
import { formOf, recurrenceOf } from "../calendars/form/index.ts"
import { num } from "../db/index.ts"
import {
  type CalEvent,
  type CalObject,
  instantOf,
  type Occurrence,
  repeatText,
} from "../ical/event/index.ts"
import type { Entitlement, Usage } from "../plans/index.ts"
import type {
  Address,
  Agent,
  ApiKey,
  AppPassword,
  Calendar,
  CalendarObject,
  Contact,
  DkimKey,
  DmarcReport,
  Domain,
  DomainRecord,
  Email,
  Filter,
  Message,
  PaymentMethod,
  Plan,
  Subscription,
  Suppression,
  TaxId,
  TlsReport,
  Transaction,
  Transfer,
  User,
} from "../schema/index.ts"
import { webmailUrl } from "../webmailhost/index.ts"

/**
 * Every response shape lives here so the panel and any API client see one
 * definition. Nothing that is a secret — password hashes, DKIM private keys,
 * TOTP secrets, stored provider tokens — has a field in any of these.
 */

export const userObject = (
  user: User,
): {
  object: "user"
  id: string
  email: string
  name: string | null
  notifications_email: string | null
  status: string
  theme: string
  totp_enabled: boolean
  is_owner: boolean
  is_admin: boolean
  referral_code: string
  notification_prefs: Record<string, boolean>
  sending_hold: { reason: string; detail: string | null; held_at: string } | null
  /** Holds one free mailbox on a shared domain rather than domains of its own. */
  shared_mailbox: boolean
  created_at: string
} => ({
  object: "user",
  id: user.id,
  email: user.email,
  name: user.name,
  notifications_email: user.notifications_email ?? user.email,
  status: user.status,
  theme: user.theme,
  totp_enabled: user.totp_enabled,
  is_owner: user.is_owner,
  is_admin: user.is_admin,
  referral_code: user.referral_code,
  notification_prefs: {
    referrals: true,
    quota: true,
    security: true,
    ...(user.notification_prefs ?? {}),
  },
  // The account's own hold, so the panel can say why mail is not leaving.
  sending_hold: user.send_held_at
    ? {
        reason: user.send_hold_reason ?? "manual",
        detail: user.send_hold_detail,
        held_at: user.send_held_at.toISOString(),
      }
    : null,
  shared_mailbox: Boolean(user.shared_domain_id),
  created_at: user.created_at.toISOString(),
})

export const domainListItem = (domain: Domain) => ({
  object: "domain" as const,
  id: domain.id,
  name: domain.name,
  status: domain.status,
  bytes_used: num(domain.bytes_used),
  created_at: domain.created_at.toISOString(),
})

export const domainRecordObject = (record: DomainRecord) => ({
  object: "domain_record" as const,
  id: record.id,
  purpose: record.purpose,
  type: record.type,
  host: record.host,
  value: record.value,
  priority: record.priority,
  ttl: record.ttl,
  required: record.required,
  status: record.status,
  observed: record.observed,
  checked_at: record.checked_at?.toISOString() ?? null,
})

export const domainObject = (
  domain: Domain,
  records: DomainRecord[] = [],
  extra: {
    fallback?: Domain | null
    addressCount?: number
    /**
     * What the caller may do here, so the panel can render one domain page for
     * an owner and for a delegate. Advisory only — every route re-checks. A
     * client that ignored this would get 404s, not access.
     */
    grant?: { owns: boolean; system: boolean }
  } = {},
) => ({
  ...domainListItem(domain),
  can_manage_domain: Boolean(extra.grant?.owns || extra.grant?.system),
  // Opening a domain to signups is the operator's alone. See src/mailboxes.
  can_open_signup: Boolean(extra.grant?.system),
  verification_token: domain.verification_token,
  dmarc_policy: domain.dmarc_policy,
  self_service_enabled: domain.self_service_enabled,
  open_signup: domain.open_signup,
  fallback_domain: extra.fallback ? { id: extra.fallback.id, name: extra.fallback.name } : null,
  address_count: extra.addressCount ?? 0,
  verified_at: domain.verified_at?.toISOString() ?? null,
  last_checked_at: domain.last_checked_at?.toISOString() ?? null,
  records: records.map(domainRecordObject),
  webmail_url: webmailUrl(domain.name),
})

export const addressObject = (
  address: Address,
  extra: { domain?: Domain; destinations?: string[]; filterName?: string | null } = {},
) => ({
  object: "address" as const,
  id: address.id,
  domain_id: address.domain_id,
  local_part: address.local_part,
  email: extra.domain ? `${address.local_part}@${extra.domain.name}` : address.local_part,
  type: address.type,
  name: address.name,
  disabled: address.disabled,
  bytes_used: num(address.bytes_used),
  destinations: extra.destinations ?? [],
  filter_id: address.filter_id,
  recovery_address: address.recovery_address,
  filter_name: extra.filterName ?? null,
  daily_in_limit: address.daily_in_limit,
  daily_out_limit: address.daily_out_limit,
  // Whether this mailbox signs in with the account password rather than one of
  // its own. Never the account id, and never a hash — the panel only needs to
  // know which password to tell someone to use.
  uses_account_password: Boolean(address.user_id),
  require_app_passwords: address.require_app_passwords,
  last_login_at: address.last_login_at?.toISOString() ?? null,
  created_at: address.created_at.toISOString(),
})

export const filterObject = (filter: Filter) => ({
  object: "filter" as const,
  id: filter.id,
  name: filter.name,
  script: filter.script,
  size: filter.size,
  compile_error: filter.compile_error,
  created_at: filter.created_at.toISOString(),
  updated_at: filter.updated_at.toISOString(),
})

export const transferObject = (transfer: Transfer, extra: { email?: string } = {}) => ({
  object: "transfer" as const,
  id: transfer.id,
  server: transfer.server,
  port: transfer.port,
  secure: transfer.secure,
  username: transfer.username,
  destination: extra.email ?? null,
  address_id: transfer.address_id,
  status: transfer.status,
  message_limit: transfer.message_limit,
  size_limit: transfer.size_limit === null ? null : num(transfer.size_limit),
  newer_than: transfer.newer_than?.toISOString() ?? null,
  folders_total: transfer.folders_total,
  folders_done: transfer.folders_done,
  messages_total: transfer.messages_total,
  messages_done: transfer.messages_done,
  bytes_done: num(transfer.bytes_done),
  last_error: transfer.last_error,
  started_at: transfer.started_at?.toISOString() ?? null,
  finished_at: transfer.finished_at?.toISOString() ?? null,
  created_at: transfer.created_at.toISOString(),
})

export const planObject = (plan: Plan) => ({
  object: "plan" as const,
  id: plan.id,
  key: plan.key,
  name: plan.name,
  storage_bytes: num(plan.storage_bytes),
  daily_in: plan.daily_in,
  daily_out: plan.daily_out,
  monthly_cents: plan.monthly_cents,
  yearly_cents: plan.yearly_cents,
  max_domains: plan.max_domains,
  max_addresses: plan.max_addresses,
  features: plan.features ?? {},
  is_trial: plan.is_trial,
  position: plan.position,
})

export const subscriptionObject = (subscription: Subscription, plan?: Plan | null) => ({
  object: "subscription" as const,
  id: subscription.id,
  status: subscription.status,
  interval: subscription.interval,
  plan: plan ? planObject(plan) : null,
  current_period_start: subscription.current_period_start.toISOString(),
  current_period_end: subscription.current_period_end.toISOString(),
  cancel_at_period_end: subscription.cancel_at_period_end,
  cancelled_at: subscription.cancelled_at?.toISOString() ?? null,
  credit_months: subscription.credit_months,
})

export const transactionObject = (transaction: Transaction) => ({
  object: "transaction" as const,
  id: transaction.id,
  description: transaction.description,
  amount_cents: transaction.amount_cents,
  currency: transaction.currency,
  status: transaction.status,
  invoice_number: transaction.invoice_number,
  transaction_date: transaction.transaction_date.toISOString(),
})

export const paymentMethodObject = (method: PaymentMethod) => ({
  object: "payment_method" as const,
  id: method.id,
  brand: method.brand,
  last4: method.last4,
  exp_month: method.exp_month,
  exp_year: method.exp_year,
  is_default: method.is_default,
  created_at: method.created_at.toISOString(),
})

export const taxIdObject = (taxId: TaxId) => ({
  object: "tax_id" as const,
  id: taxId.id,
  kind: taxId.kind,
  value: taxId.value,
  country: taxId.country,
  business_name: taxId.business_name,
  address_line: taxId.address_line,
})

export const dkimKeyObject = (key: DkimKey) => ({
  object: "dkim_key" as const,
  id: key.id,
  selector: key.selector,
  cname_target: key.cname_target,
  active: key.active,
  created_at: key.created_at.toISOString(),
  rotated_at: key.rotated_at?.toISOString() ?? null,
})

export const messageSummary = (message: Message) => ({
  object: "message" as const,
  id: message.id,
  uid: num(message.uid),
  folder_id: message.folder_id,
  subject: message.subject,
  from: message.from_address,
  to: message.to_addresses ?? [],
  snippet: message.snippet,
  flags: message.flags ?? [],
  size: message.size,
  has_attachments: message.has_attachments,
  internal_date: message.internal_date.toISOString(),
})

export const entitlementObject = (entitlement: Entitlement, usage: Usage) => ({
  object: "entitlement" as const,
  plan: planObject(entitlement.plan),
  subscription: entitlement.subscription
    ? subscriptionObject(entitlement.subscription, entitlement.plan)
    : null,
  features: entitlement.features,
  usage: {
    bytes_used: usage.bytesUsed,
    storage_bytes: usage.storageBytes,
    domains: usage.domains,
    addresses: usage.addresses,
    sent_today: usage.sentToday,
    received_today: usage.receivedToday,
    daily_in: entitlement.dailyIn,
    daily_out: entitlement.dailyOut,
  },
})

// sending

/**
 * The email object, in the SDK-expected shape. `full` adds the bodies and tags, which
 * the single-email read returns and the list does not.
 */
export const emailObject = (email: Email, opts: { full?: boolean } = {}) => {
  const base = {
    object: "email" as const,
    id: email.id,
    to: email.to_addresses,
    from: email.from_address,
    created_at: email.created_at.toISOString(),
    subject: email.subject,
    bcc: email.bcc_addresses,
    cc: email.cc_addresses,
    reply_to: email.reply_to,
    last_event: email.last_event,
    scheduled_at: email.scheduled_at?.toISOString() ?? null,
  }
  if (!opts.full) return base
  return { ...base, html: email.html, text: email.text, tags: email.tags }
}

/** The token is never part of this. It is returned once, by the create route. */
export const apiKeyObject = (key: ApiKey, extra: { domain?: string | null } = {}) => ({
  object: "api_key" as const,
  id: key.id,
  name: key.name,
  permission: key.permission,
  domain_id: key.domain_id,
  domain: extra.domain ?? null,
  token_prefix: key.token_prefix,
  last_used_at: key.last_used_at?.toISOString() ?? null,
  created_at: key.created_at.toISOString(),
})

/** The token is never part of this. It is returned once, by create and rotate. */
export const agentObject = (
  agent: Agent,
  extra: { email: string; localPart: string; domain: string },
) => ({
  object: "agent" as const,
  id: agent.id,
  name: agent.name,
  email: extra.email,
  local_part: extra.localPart,
  domain: extra.domain,
  address_id: agent.address_id,
  token_prefix: agent.token_prefix,
  can_send: agent.can_send,
  last_used_at: agent.last_used_at?.toISOString() ?? null,
  created_at: agent.created_at.toISOString(),
})

/**
 * Never the hash, and never the secret: that is returned once, beside this
 * object, by the create route and nowhere else.
 */
export const appPasswordObject = (row: AppPassword) => ({
  object: "app_password" as const,
  id: row.id,
  address_id: row.address_id,
  name: row.name,
  scopes: row.scopes,
  last_used_at: row.last_used_at?.toISOString() ?? null,
  last_used_ip: row.last_used_ip,
  created_at: row.created_at.toISOString(),
})

export const suppressionObject = (row: Suppression) => ({
  object: "suppression" as const,
  id: row.id,
  email: row.email,
  reason: row.reason,
  detail: row.detail,
  email_id: row.email_id,
  created_at: row.created_at.toISOString(),
})

/** The vCard itself is CardDAV's to serve; the webmail sees the fields it edits. */
export const contactObject = (row: Contact) => ({
  object: "contact" as const,
  id: row.id,
  name: row.full_name,
  emails: row.emails ?? [],
  updated_at: row.updated_at.toISOString(),
})

// calendars

/**
 * A calendar as the webmail lists it. A subscription says where it comes from
 * by host alone: the feed's address is a credential and has no field here.
 */
export const calendarObject = (row: Calendar) => ({
  object: "calendar" as const,
  id: row.id,
  name: row.name,
  color: row.color,
  description: row.description,
  default: row.slug === "default",
  read_only: row.feed_url_enc !== null,
  subscription:
    row.feed_url_enc !== null
      ? {
          host: row.feed_host,
          checked_at: row.feed_checked_at?.toISOString() ?? null,
          error: row.feed_error,
        }
      : null,
  /** Where a CalDAV client finds this calendar, relative to the server. */
  path: `/dav/calendars/${row.address_id}/${encodeURIComponent(row.slug)}/`,
})

type EventContext = {
  /** The mailbox's own address, for "is this mine" and "what did I answer". */
  me: string
  /** The calendar is a subscription. */
  readOnly: boolean
}

const occurrenceTimes = (occurrence: Occurrence) => {
  // A date for an all-day event and a clock reading for a floating one: neither
  // names an instant, and handing the browser one would let it shift them.
  const stamp = (ms: number): string =>
    occurrence.allDay
      ? new Date(ms).toISOString().slice(0, 10)
      : occurrence.floating
        ? new Date(ms).toISOString().slice(0, 19)
        : new Date(ms).toISOString()
  return { start: stamp(occurrence.start), end: stamp(occurrence.end), all_day: occurrence.allDay }
}

const eventFields = (
  stored: Pick<CalendarObject, "id" | "calendar_id">,
  event: CalEvent,
  ctx: EventContext,
) => {
  const mine = event.attendees.find((a) => a.email === ctx.me)
  return {
    object: "event" as const,
    id: stored.id,
    calendar_id: stored.calendar_id,
    uid: event.uid,
    summary: event.summary || "(no title)",
    location: event.location,
    status:
      event.status === "CANCELLED"
        ? ("cancelled" as const)
        : event.status === "TENTATIVE"
          ? ("tentative" as const)
          : ("confirmed" as const),
    my_status: mine ? mine.status.toLowerCase() : null,
    organizer: event.organizer
      ? { ...event.organizer, me: event.organizer.email === ctx.me }
      : null,
    attendee_count: event.attendees.length,
    // Somebody else's meeting can be answered or taken off the calendar, but
    // what it says is the organizer's to change.
    editable: !ctx.readOnly && (!event.organizer || event.organizer.email === ctx.me),
  }
}

/** One thing on the calendar grid. */
export const occurrenceObject = (
  stored: Pick<CalendarObject, "id" | "calendar_id">,
  occurrence: Occurrence,
  ctx: EventContext,
) => ({
  ...eventFields(stored, occurrence.event, ctx),
  ...occurrenceTimes(occurrence),
  recurrence_id: occurrence.recurrenceId,
  recurring: occurrence.recurrenceId !== null,
  exception: occurrence.event.recurrenceId !== null,
})

/**
 * An event opened to read or edit: `form` is what the editor shows, for the
 * whole series or for the one occurrence asked about.
 */
export const eventObject = (
  stored: CalendarObject,
  object: CalObject,
  event: CalEvent,
  ctx: EventContext & {
    viewerZone: string | null
    instance: { id: string; start: number; end: number } | null
  },
) => {
  const master = object.master
  const series = master !== null && (master.rule !== null || master.rdates.length > 0)
  const menu = master ? recurrenceOf(master) : null
  const at = event.recurrenceId ? null : ctx.instance
  const form = formOf(event, ctx.viewerZone, at)
  return {
    ...eventFields(stored, event, ctx),
    // When it is, in the same form the grid gets: an instant, a date, or a
    // clock reading. The form's times are for editing; these are for showing.
    ...occurrenceTimes({
      event,
      start: instantOf({ ...event.start, wall: at?.start ?? event.start.wall }, event.zone),
      end: instantOf({ ...event.end, wall: at?.end ?? event.end.wall }, event.endZone),
      allDay: event.start.date,
      floating: !event.start.date && !event.zone,
      recurrenceId: null,
    }),
    etag: stored.etag,
    description: event.description,
    attendees: event.attendees.map((a) => ({
      email: a.email,
      name: a.name,
      status: a.status.toLowerCase(),
    })),
    recurring: series,
    repeats: master ? repeatText(master) : null,
    /** The series repeats in a way the editor's menu cannot say; it is kept as written. */
    custom_recurrence: series && menu === null,
    recurrence_id: ctx.instance?.id ?? null,
    exception: event.recurrenceId !== null,
    form: {
      ...form,
      recurrence: ctx.instance ? null : series ? (menu ?? ("keep" as const)) : null,
    },
  }
}

// authentication reports

export const dmarcReportObject = (row: DmarcReport) => ({
  object: "dmarc_report" as const,
  id: row.id,
  org_name: row.org_name,
  org_email: row.org_email,
  report_id: row.report_id,
  policy_domain: row.policy_domain,
  policy: row.policy_p,
  date_begin: row.date_begin.toISOString(),
  date_end: row.date_end.toISOString(),
  messages: row.message_count,
  passed: row.pass_count,
  failed: row.fail_count,
  received_at: row.created_at.toISOString(),
})

export const dmarcSummaryObject = (
  days: number,
  summary: {
    totals: DmarcTotals | null
    reports: DmarcReport[]
    bySource: DmarcSourceRow[]
    byOrg: DmarcOrgRow[]
  },
) => ({
  object: "dmarc_summary" as const,
  days,
  totals: {
    reports: num(summary.totals?.reports),
    messages: num(summary.totals?.messages),
    passed: num(summary.totals?.passed),
    failed: num(summary.totals?.failed),
  },
  by_source: summary.bySource.map((r) => ({
    source_ip: r.source_ip,
    messages: num(r.messages),
    passed: num(r.passed),
    failed: num(r.failed),
    reporters: r.reporters ? r.reporters.split(", ") : [],
  })),
  by_reporter: summary.byOrg.map((r) => ({
    org_name: r.org_name,
    reports: num(r.reports),
    messages: num(r.messages),
    passed: num(r.passed),
    failed: num(r.failed),
  })),
  reports: summary.reports.map(dmarcReportObject),
})

export const tlsReportObject = (row: TlsReport) => ({
  object: "tls_report" as const,
  id: row.id,
  org_name: row.org_name,
  report_id: row.report_id,
  contact: row.contact,
  date_begin: row.date_begin.toISOString(),
  date_end: row.date_end.toISOString(),
  succeeded: row.success_count,
  failed: row.failure_count,
  received_at: row.created_at.toISOString(),
})

export const tlsSummaryObject = (
  days: number,
  summary: {
    totals: TlsTotals | null
    reports: TlsReport[]
    byOrg: TlsOrgRow[]
    byResult: TlsResultRow[]
  },
) => ({
  object: "tls_summary" as const,
  days,
  totals: {
    reports: num(summary.totals?.reports),
    succeeded: num(summary.totals?.succeeded),
    failed: num(summary.totals?.failed),
  },
  by_reporter: summary.byOrg.map((r) => ({
    org_name: r.org_name,
    reports: num(r.reports),
    succeeded: num(r.succeeded),
    failed: num(r.failed),
  })),
  by_result: summary.byResult.map((r) => ({
    result_type: r.result_type,
    sessions: num(r.sessions),
  })),
  reports: summary.reports.map(tlsReportObject),
})
