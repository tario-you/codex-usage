import { isClaudeAccountKey } from '../../shared/codex.js'
import {
  getCurrentRateLimitWindows,
  expectedWeeklyReset,
  isWeeklyWindowSpent,
  type RateLimitWindowKey,
  type RateLimitWindowSource,
} from '../../shared/rate-limit-windows.js'

import { planEndsAt } from './plan-end.js'
import { comparePlansForUse, isUsablePlan, planEligible, resetPriority, useGroup, type UsePlan } from '../../../bin/lib/plan-order.js'

interface NormalizedResetWindow {
  key: RateLimitWindowKey
  label: string
  remainingPercent: number | null
  resetsAt: number | null
  windowDurationMins: number | null
}

interface NormalizedResetAccount {
  usageKind?: string
  cancelled: boolean
  accessLost: boolean
  connectionStatus: string | null
  checkedAt: number | null
  endsAt: number | null
  id: string
  label: string
  windows: NormalizedResetWindow[]
  planType: string | null
  credits: number
  provider: number
}

export interface ResetPlanRecommendation {
  accountId: string
  accountLabel: string
  /** When this plan's usable room is lost: its next reset or its end, whichever is sooner. */
  expiresAt: number | null
  limitingWindowLabel: string | null
  nextResetAt: number | null
  nextResetWindowLabel: string | null
  planEndsAt: number | null
  usablePercent: number
}

export interface ResetPlanEvent {
  accountId: string
  accountLabel: string
  at: number
  projectedUsablePercent: number | null
  windowKey: RateLimitWindowKey
  windowLabel: string
}

export interface ResetPlan {
  current: ResetPlanRecommendation | null
  fallbacks: ResetPlanRecommendation[]
  nextAvailable: ResetPlanEvent | null
  upcomingResets: ResetPlanEvent[]
  resetFallbacks: Array<{ accountId: string; accountLabel: string; savedMs: number }>
}

export interface ResetPlanAccount extends RateLimitWindowSource {
  account_key: string
  email: string | null
  id: string
  label: string | null
  /** When the owner says the plan stops working; null or absent when unknown. */
  plan_ends_at?: string | null
  plan_type?: string | null
  raw_rate_limits?: unknown
  last_snapshot_at?: string | null
  connection_status?: string | null
  access_lost?: boolean
  metadata?: unknown
}

export function buildResetPlan(
  accounts: ResetPlanAccount[],
  now = Date.now(),
  mode: 'verified' | 'estimate' = 'verified',
): ResetPlan {
  // The plan answers "which Codex login now"; a Claude row is a different
  // product and never a switch target, so it stays out of the ordering. A plan
  // that has ended is no target either.
  const normalizedAccounts = accounts
    .filter((account) => !isClaudeAccountKey(account.account_key) && planEligible(account.plan_type) !== false && inSwitchPool(account))
    .map((account) => mode === 'estimate' ? estimateAccount(account, now) : normalizeAccount(account, now))
    .filter((account) => isUsablePlan(orderPlan(account), now))
    .sort((a, b) => comparePlansForUse(orderPlan(a), orderPlan(b), now))
  const recommendations = normalizedAccounts
    .map(buildRecommendation)
    .filter(
      (recommendation): recommendation is ResetPlanRecommendation =>
        recommendation !== null,
    )

  const upcomingResets = buildUpcomingResets(normalizedAccounts)

  return {
    resetFallbacks: normalizedAccounts.filter(account => useGroup(orderPlan(account), now) === 1)
      .map(account => ({ accountId: account.id, accountLabel: account.label, savedMs: resetPriority(orderPlan(account), now).savedMs })),
    current: recommendations[0] ?? null,
    fallbacks: recommendations.slice(1),
    nextAvailable:
      recommendations.length === 0
        ? findNextAvailableReset(normalizedAccounts, upcomingResets)
        : null,
    upcomingResets,
  }
}

/** Keep switch actions on the verified order. Only display estimates can outlive a check. */
export function orderAccountsForUse<T extends ResetPlanAccount>(accounts: T[], now = Date.now()): T[] {
  return ordered(accounts, now, false)
}

export function estimatedAccounts<T extends ResetPlanAccount>(accounts: T[], now: number): T[] {
  return ordered(accounts, now, true)
}

function estimateAccount(account: ResetPlanAccount, now: number) {
  const normalized = normalizeAccount(account, now)
  // The previous verdict describes the old windows. Recompute after each reset.
  if (normalized.windows.some(w => w.remainingPercent != null)) {
    if (!isUsablePlan(orderPlan(normalized), now)) normalized.credits = 0
    normalized.checkedAt = null
    normalized.usageKind = undefined
    for (const window of normalized.windows) {
      window.resetsAt ??= parseFutureTimestamp(expectedWeeklyReset(account, window.key, now), now)
    }
  }
  return normalized
}

function ordered<T extends ResetPlanAccount>(accounts: T[], now: number, estimate: boolean): T[] {
  return accounts.map((account, index) => {
    const normalized = estimate ? estimateAccount(account, now) : normalizeAccount(account, now)
    return { account, index, plan: orderPlan(normalized) }
  })
    .filter(({ account, plan }) => inSwitchPool(account) && isUsablePlan(plan, now))
    .sort((a, b) => comparePlansForUse(a.plan, b.plan, now) || a.index - b.index)
    .map(({ account }) => account)
}

/**
 * Why a row the shared order leaves out is out, in words, from the same fields
 * `isUsablePlan` reads (plan-order.js stays byte-identical for the switcher).
 * Null when the row is usable. A grey row never reads like spare room.
 */
export function unusableReason(account: ResetPlanAccount, now: number): string | null {
  if (!inSwitchPool(account)) return 'kept out of switching: not counted'
  const normalized = normalizeAccount(account, now)
  const plan = orderPlan(normalized)
  if (isUsablePlan(plan, now)) return null
  const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  if (plan.accessLost) return 'access lost: not counted'
  if (plan.connectionStatus != null && plan.connectionStatus !== 'connected') return 'signed out: not counted'
  const endsAt = normalized.endsAt
  if (endsAt != null && endsAt <= now) return 'plan ended: not counted'
  if (plan.cancelled) return 'cancelled: not counted'
  if (endsAt != null && plan.exhausted && (plan.returnsAt == null || plan.returnsAt >= endsAt)) {
    return plan.returnsAt != null
      ? `used up; last day ${day(endsAt - 1)}, before its reset on ${day(plan.returnsAt)}: no room left`
      : `used up; last day ${day(endsAt - 1)}: no room left`
  }
  if (plan.checkedAt != null) return `last read ${Math.round((now - plan.checkedAt) / 3_600_000)}h ago: estimate only`
  return 'not counted'
}

export function isAccountUsableForUse(account: ResetPlanAccount, now: number): boolean {
  return inSwitchPool(account) && isUsablePlan(orderPlan(normalizeAccount(account, now)), now)
}

/**
 * her-team#15046: a plan its machine's switcher says it never moves to (the row's
 * `auto_switch.in_pool` false: turned off, or set aside, as the Opentrade plan is
 * under his 10-06 ruling) is no room, so the table, the plan order and the reset
 * plan leave it out, as the switcher does. A row with no check keeps what it knew.
 */
export function inSwitchPool(account: ResetPlanAccount): boolean {
  const mark = (account.metadata as { auto_switch?: { in_pool?: unknown } } | null | undefined)?.auto_switch
  return mark?.in_pool !== false
}

function orderPlan(account: NormalizedResetAccount): UsePlan {
  const recommendation = buildRecommendation(account)
  const spent = account.windows.filter(window => window.remainingPercent != null && window.remainingPercent <= 0)
  const returnsAt = spent.length && spent.every(window => window.resetsAt != null)
    ? Math.max(...spent.map(window => window.resetsAt!)) : null
  return {
    cancelled: account.cancelled,
    accessLost: account.accessLost,
    connectionStatus: account.connectionStatus,
    checkedAt: account.checkedAt,
    available: recommendation != null,
    exhausted: account.usageKind === 'exhausted' || spent.length > 0,
    weeklySpent: isWeeklyWindowSpent(spent),
    credits: account.credits,
    endsAt: account.endsAt,
    expiresAt: recommendation?.expiresAt ?? null,
    returnsAt,
    usablePercent: recommendation?.usablePercent ?? null,
    label: account.label,
    planType: account.planType,
    provider: account.provider,
  }
}

function normalizeAccount(
  account: ResetPlanAccount,
  now: number,
): NormalizedResetAccount {
  const raw = account.raw_rate_limits as { resetCredits?: { applicable?: number | null; available?: number }; subscription?: { cancelled?: boolean; endsAt?: number | null }; connection?: { status?: string; checkedAt?: number; accessLost?: boolean; usageKind?: string } } | null
  const expiresAt = Number.isFinite(raw?.subscription?.endsAt) ? raw!.subscription!.endsAt! * 1000 : null
  const subscriptionEnd = planEligible(account.plan_type) === true && expiresAt != null && (expiresAt <= now || raw?.subscription?.cancelled === true) ? expiresAt : null
  const endsAt = earliest(planEndsAt(account), subscriptionEnd)
  return {
    usageKind: raw?.connection?.usageKind,
    cancelled: raw?.subscription?.cancelled === true,
    accessLost: account.access_lost === true || raw?.connection?.accessLost === true,
    connectionStatus: raw?.connection?.status ?? account.connection_status ?? null,
    checkedAt: raw?.connection?.checkedAt ?? idleCheckedAt(account) ?? (Number.isFinite(Date.parse(account.last_snapshot_at ?? '')) ? Date.parse(account.last_snapshot_at!) : null),
    endsAt,
    planType: account.plan_type ?? null,
    credits: isClaudeAccountKey(account.account_key) ? 0 : raw?.resetCredits?.applicable ?? raw?.resetCredits?.available ?? 0,
    provider: isClaudeAccountKey(account.account_key) ? 1 : 0,
    id: account.id,
    label: account.label ?? account.email ?? account.account_key,
    windows: getCurrentRateLimitWindows(account, now).map((window) => {
      const resetsAt = parseFutureTimestamp(window.resetsAt, now)
      return {
        key: window.key,
        label: window.label,
        remainingPercent: window.remainingPercent,
        resetsAt,
        windowDurationMins: window.windowDurationMins,
      }
    }),
  }
}

/**
 * A Claude plan held only as an app sign-in copy while the app is on another plan has not been spent since its last
 * reading, so that reading, less any reset since, is still its room: claude-auto-switch counts it so
 * (copyStanding), and its agent vouches for it at each check. The check, not the reading, says how fresh it is.
 */
function idleCheckedAt(account: ResetPlanAccount): number | null {
  if (!isClaudeAccountKey(account.account_key)) return null
  const mark = (account.metadata as { auto_switch?: { in_pool?: unknown; idle?: unknown; checked_at?: unknown } } | null | undefined)?.auto_switch
  if (mark?.in_pool !== true || mark.idle !== true || typeof mark.checked_at !== 'string') return null
  const checkedAt = Date.parse(mark.checked_at)
  return Number.isFinite(checkedAt) ? checkedAt : null
}

/**
 * When a row was last vouched for, as its count reads it: an idle Claude plan's agent check, else its reading. The row's
 * stale flag and its sign-in button read this, so a plan the Claude app holds never asks him to sign in again.
 */
export function rowCheckedAt(account: ResetPlanAccount): string | null {
  const vouched = idleCheckedAt(account)
  return vouched != null ? new Date(vouched).toISOString() : account.last_snapshot_at ?? null
}

function buildRecommendation(
  account: NormalizedResetAccount,
): ResetPlanRecommendation | null {
  if (account.usageKind === 'exhausted' || account.usageKind === 'unknown') return null
  const usablePercent = getUsablePercent(
    account.windows.map((window) => window.remainingPercent),
  )
  if (usablePercent == null || usablePercent <= 0) {
    return null
  }

  const limitingWindow = account.windows
    .filter((window) => window.remainingPercent != null)
    .sort(
      (left, right) =>
        (left.remainingPercent ?? Number.POSITIVE_INFINITY) -
        (right.remainingPercent ?? Number.POSITIVE_INFINITY),
    )[0]
  const nextReset = account.windows
    .filter((window) => window.resetsAt != null)
    .sort(
      (left, right) =>
        (left.resetsAt ?? Number.POSITIVE_INFINITY) -
        (right.resetsAt ?? Number.POSITIVE_INFINITY),
    )[0]

  const nextResetAt = nextReset?.resetsAt ?? null
  return {
    accountId: account.id,
    accountLabel: account.label,
    expiresAt: earliest(nextResetAt, account.endsAt),
    limitingWindowLabel: limitingWindow?.label ?? null,
    nextResetAt,
    nextResetWindowLabel: nextReset?.label ?? null,
    planEndsAt: account.endsAt,
    usablePercent,
  }
}

function earliest(left: number | null, right: number | null) {
  if (left == null) return right
  if (right == null) return left
  return Math.min(left, right)
}

function buildUpcomingResets(accounts: NormalizedResetAccount[]) {
  const state = new Map(
    accounts.map((account) => [
      account.id,
      Object.fromEntries(
        account.windows.map((window) => [window.key, window.remainingPercent]),
      ) as Partial<Record<RateLimitWindowKey, number | null>>,
    ]),
  )
  const resetWindows = accounts
    .flatMap((account) =>
      account.windows.flatMap((window) =>
        window.resetsAt == null || (account.endsAt != null && window.resetsAt >= account.endsAt)
          ? []
          : [{ account, at: window.resetsAt, window }],
      ),
    )
    .sort((left, right) => {
      const timeDifference = left.at - right.at
      if (timeDifference !== 0) {
        return timeDifference
      }

      return left.account.label.localeCompare(right.account.label)
    })

  return resetWindows.map(({ account, at, window }) => {
    const accountState = state.get(account.id)
    if (accountState) {
      accountState[window.key] = 100
    }

    return {
      accountId: account.id,
      accountLabel: account.label,
      at,
      projectedUsablePercent: accountState
        ? getUsablePercent(Object.values(accountState))
        : null,
      windowKey: window.key,
      windowLabel: window.label,
    }
  })
}

function findNextAvailableReset(
  accounts: NormalizedResetAccount[],
  events: ResetPlanEvent[],
) {
  const accountById = new Map(accounts.map((account) => [account.id, account]))

  return (
    events.find((event) => {
      const account = accountById.get(event.accountId)
      if (!account || event.projectedUsablePercent == null) {
        return false
      }

      const currentUsablePercent = getUsablePercent(
        account.windows.map((window) => window.remainingPercent),
      )
      return currentUsablePercent === 0 && event.projectedUsablePercent > 0
    }) ?? null
  )
}

function getUsablePercent(values: Array<number | null | undefined>) {
  const knownValues = values.filter((value): value is number => value != null)
  return knownValues.length > 0 ? Math.min(...knownValues) : null
}

function parseFutureTimestamp(value: string | null, now: number) {
  if (!value) {
    return null
  }

  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > now ? parsed : null
}
