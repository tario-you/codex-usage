import type { DashboardAccountRow, DashboardWeeklyUsageHistoryPoint, UsageProvider } from '../../lib/dashboard'
import { isClaudeAccountKey } from '../../shared/codex'
import { getCurrentRateLimitWindows, WEEKLY_WINDOW_MINS } from '../../shared/rate-limit-windows'
import { weeklyPlanCapacity } from './usage-plan-capacity'
import { forecastWeeklyUsage } from './usage-forecast'

export const USAGE_PROVIDERS = [
  { key: 'codex', label: 'Codex', color: '#3b82f6' },
  { key: 'claude', label: 'Claude', color: '#f97316' },
] as const
export { DEFAULT_USAGE_VISIBILITY } from './usage-provider-visibility'

/**
 * The rows' own total at `nowMs`: each counted plan's weekly room as the row shows it, a manual correction
 * included, so the chart ends where the rows stand. The history RPC sums raw readings and never sees a
 * correction, so without this point a plan set to 0% by hand still drew its old room.
 */
export function rowsTotalPoint(
  provider: UsageProvider,
  plans: readonly DashboardAccountRow[],
  nowMs: number,
): DashboardWeeklyUsageHistoryPoint | null {
  let remaining = 0
  let effective = 0
  let capacity = 0
  let count = 0
  for (const plan of plans) {
    const windows = getCurrentRateLimitWindows(plan, nowMs)
    const weekly = windows.find((window) => window.windowDurationMins === WEEKLY_WINDOW_MINS)
    if (weekly?.remainingPercent == null) continue
    const size = weeklyPlanCapacity(plan)
    const room = weekly.remainingPercent * size / 100
    const sessionSpent = windows.some((window) => window.windowDurationMins === 300 && window.remainingPercent === 0)
    remaining += room
    effective += sessionSpent ? 0 : room
    capacity += size
    count += 1
  }
  if (count === 0) return null
  return {
    provider,
    accountCount: count,
    fetchedAt: new Date(nowMs).toISOString(),
    totalCapacityPercent: capacity,
    totalRemainingPercent: Math.round(remaining * 100) / 100,
    effectiveRemainingPercent: Math.round(effective * 100) / 100,
  }
}

/**
 * One line per shown provider. `accounts` are the plans the rows count. With `nowMs`, the line ends at the
 * rows' own total and the forecast starts there, at the pace read from history alone (a hand correction is
 * no spend).
 */
export function buildProviderSeries(
  points: DashboardWeeklyUsageHistoryPoint[],
  accounts: DashboardAccountRow[],
  visible: Record<UsageProvider, boolean>,
  nowMs?: number,
  /** The history the spend pace is read from: a week of it whatever range is drawn. Defaults to `points`. */
  pacePoints: DashboardWeeklyUsageHistoryPoint[] = points,
) {
  return USAGE_PROVIDERS.filter((provider) => visible[provider.key]).map((provider) => {
    const history = points.filter((point) => point.provider === provider.key)
      .sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt))
    const plans = accounts.filter((account) =>
      isClaudeAccountKey(account.account_key) === (provider.key === 'claude'))
    const paceHistory = pacePoints.filter((point) => point.provider === provider.key)
      .sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt))
    const last = history.at(-1)
    const current = nowMs == null || (last && Date.parse(last.fetchedAt) >= nowMs) ? null : rowsTotalPoint(provider.key, plans, nowMs)
    const shown = current ? [...history, current] : history
    return {
      ...provider,
      points: shown,
      capacityPercent: Math.max(plans.reduce((sum, plan) => sum + weeklyPlanCapacity(plan), 0), shown.at(-1)?.totalCapacityPercent ?? 0),
      projection: forecastWeeklyUsage(paceHistory.length >= 2 ? paceHistory : history, plans, current ? { at: current.fetchedAt, remainingPercent: current.totalRemainingPercent } : undefined),
    }
  })
}
export type UsageProviderSeries = ReturnType<typeof buildProviderSeries>[number]
