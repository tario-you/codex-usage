import { expectedWeeklyReset, getCurrentRateLimitWindows, WEEKLY_WINDOW_MINS, type RateLimitWindowSource } from '../../shared/rate-limit-windows.js'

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

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * 12-03 (his words: "i just updated this and it didnt reflect on the website"): a note like "ends jan3", "ends Jan 3",
 * "ends 1/3" or "ends 2027-01-03" names the plan's last working day, so saving it sets the end date. A day without a
 * year is the next one to come, allowing a month back for a plan that just ended. A date input value, or null.
 */
export function endDateFromNote(text: string | null | undefined, now: number): string | null {
  const value = String(text ?? '').toLowerCase()
  const pad = (part: number) => String(part).padStart(2, '0')
  const iso = /\bends?\s*(?:on\s*)?(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(value)
  if (iso) return planEndFromDateInput(`${iso[1]}-${pad(Number(iso[2]))}-${pad(Number(iso[3]))}`) ? `${iso[1]}-${pad(Number(iso[2]))}-${pad(Number(iso[3]))}` : null
  const named = /\bends?\s*(?:on\s*)?([a-z]{3})[a-z]*\.?\s*(\d{1,2})\b/.exec(value)
  const numeric = /\bends?\s*(?:on\s*)?(\d{1,2})\/(\d{1,2})\b/.exec(value)
  const month = named ? MONTHS.indexOf(named[1]) + 1 : numeric ? Number(numeric[1]) : 0
  const day = Number(named?.[2] ?? numeric?.[2] ?? 0)
  if (month < 1 || month > 12 || day < 1) return null
  const today = new Date(now)
  let year = today.getFullYear()
  if (new Date(year, month - 1, day).getTime() < now - 30 * DAY_MS) year += 1
  const input = `${year}-${pad(month)}-${pad(day)}`
  return planEndFromDateInput(input) ? input : null
}

/**
 * 12-03 (his words: "make it so that it auto updates based on the chosen end date"): a note's "ends ..." rewritten to a
 * newly chosen last day, in his own short form ("ends jan3"), so the note never puts back an old date when saved again.
 * The note unchanged when it names no end. Pure.
 */
export function noteWithEnd(text: string | null | undefined, dayInput: string): string | null {
  const value = text ?? ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayInput)
  if (!match) return text ?? null
  const phrase = /\bends?\s*(?:on\s*)?(?:\d{4}-\d{1,2}-\d{1,2}|[a-z]{3}[a-z]*\.?\s*\d{1,2}|\d{1,2}\/\d{1,2})\b/i
  if (!phrase.test(value)) return text ?? null
  return value.replace(phrase, `ends ${MONTHS[Number(match[2]) - 1]}${Number(match[3])}`)
}

/** A date input value plausible enough to save at once: a whole date, this year or later, not more than a month past. */
export function isSettledDateInput(value: string, now: number) {
  const iso = planEndFromDateInput(value)
  return iso != null && Date.parse(iso) > now - 30 * DAY_MS && Date.parse(iso) < now + 3 * 365 * DAY_MS
}

/**
 * 12-03 (his words: "it should be a red square if it's currently 0 but will be green say like in 2 days"): the first
 * day, from today, on which the plan has weekly room. 0 while it has room now; the day of its next weekly reset while
 * its week is spent; Infinity when spent with no reset known. Days before it draw red, from it green.
 */
export function firstRoomDay(account: RateLimitWindowSource & { account_key?: string | null }, now: number) {
  const weekly = getCurrentRateLimitWindows(account, now).find((window) => window.windowDurationMins === WEEKLY_WINDOW_MINS)
  if (weekly?.remainingPercent == null || weekly.remainingPercent > 0) return 0
  const reset = Date.parse(weekly.resetsAt ?? expectedWeeklyReset(account, weekly.key, now) ?? '')
  return Number.isFinite(reset) ? Math.max(0, dayIndex(reset, now)) : Number.POSITIVE_INFINITY
}

