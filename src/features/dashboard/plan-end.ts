/**
 * A plan's end date: the moment the owner says the plan stops working
 * (`codex_accounts.plan_ends_at`). Room left on a plan is lost then, so the
 * plan order, the forecast and the shared-login pool all read it from here.
 * Pure: no clock is read, so tests pin it.
 */
export interface PlanEndSource {
  plan_ends_at?: string | null
}

/** The end as epoch ms, or null when the owner never set one. */
export function planEndsAt(account: PlanEndSource): number | null {
  const at = account.plan_ends_at ? Date.parse(account.plan_ends_at) : Number.NaN
  return Number.isFinite(at) ? at : null
}

export function hasPlanEnded(account: PlanEndSource, now: number) {
  const endsAt = planEndsAt(account)
  return endsAt != null && endsAt <= now
}

/**
 * A plan's end is entered as its last working day: it works through that day and stops when the next day
 * starts, in the browser's own time zone. "ends dec3" means Dec 3 is still usable.
 */
export function planEndFromDateInput(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return null
  const [, year, month, day] = match.map(Number)
  const at = new Date(year, month - 1, day)
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) return null
  return new Date(year, month - 1, day + 1).toISOString()
}

/** A stored end's last working day, in the browser's time zone, as a date input value. */
export function planEndToDateInput(value: string | null | undefined): string {
  const at = value ? new Date(Date.parse(value) - 1) : null
  if (!at || !Number.isFinite(at.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

export function formatPlanEnd(endsAt: number, now: number) {
  const day = new Date(endsAt - 1).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return endsAt <= now ? `ended ${day}` : `ends ${day}`
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Local midnight that starts the day `now` falls in. */
export function startOfDay(now: number) {
  const at = new Date(now)
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()
}

/**
 * The days a plan still works, counting today: 1 on its last day, 0 once ended, null with no end set.
 * Days are calendar days from local midnight, so every row's squares line up.
 */
export function planDaysLeft(endsAt: number | null, now: number): number | null {
  if (endsAt == null) return null
  if (endsAt <= now) return 0
  const today = startOfDay(now)
  let days = 0
  while (days < 400 && new Date(new Date(today).setDate(new Date(today).getDate() + days)).getTime() < endsAt) days += 1
  return days
}

/** The calendar day index (0 = today) a moment falls on. */
export function dayIndex(at: number, now: number) {
  const today = new Date(startOfDay(now))
  const day = new Date(startOfDay(at))
  return Math.round((Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY_MS)
}

/** How many day squares every row draws: enough for the latest end shown, within 2 to 5 weeks. */
export function calendarDays(accounts: PlanEndSource[], now: number) {
  const longest = Math.max(0, ...accounts.map((account) => planDaysLeft(planEndsAt(account), now) ?? 0))
  return Math.min(35, Math.max(14, longest))
}
