import { useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { Check, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { queryClient } from '@/lib/query-client'

import { getCurrentRateLimitWindows, expectedWeeklyReset, WEEKLY_WINDOW_MINS, type RateLimitWindowSource } from '../../shared/rate-limit-windows'
import { dayIndex, formatPlanEnd, planDaysLeft, planEndFromDateInput, planEndsAt, planEndToDateInput, startOfDay } from './plan-end'

const EXPLANATION =
  'The plan works through this day. Room it still has is lost after it, so it is used before room on plans that last longer.'
const WEEK_MS = WEEKLY_WINDOW_MINS * 60_000

/** Day indexes, from today, on which the weekly room refills before the plan ends. */
function refillDays(account: RateLimitWindowSource & { account_key?: string | null }, now: number, endsAt: number | null, days: number) {
  const weekly = getCurrentRateLimitWindows(account, now).find((window) => window.windowDurationMins === WEEKLY_WINDOW_MINS)
  if (!weekly) return new Set<number>()
  const first = Date.parse(weekly.resetsAt ?? expectedWeeklyReset(account, weekly.key, now) ?? '')
  const out = new Set<number>()
  for (let at = first; Number.isFinite(at) && (endsAt == null || at < endsAt); at += WEEK_MS) {
    const index = dayIndex(at, now)
    if (index >= days) break
    if (index >= 0) out.add(index)
  }
  return out
}

/**
 * A plan's days left as calendar squares, one per day from today: filled while the plan works, a ring where its
 * weekly room refills, empty after it ends. Shown to everyone who sees the row, set by the owner. The plan order reads it (reset-plan.ts), so it is data, not a
 * note.
 */
export function PlanEndDate({
  account,
  canEdit,
  days,
  now,
  session,
}: {
  account: RateLimitWindowSource & { id: string; account_key?: string | null; plan_ends_at?: string | null }
  canEdit: boolean
  /** Squares to draw, shared by every row so the days line up as a calendar. */
  days: number
  now: number
  session: Session
}) {
  const endsAt = planEndsAt(account)
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(endsAtIso: string | null) {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/api/login/plan-end', {
        body: JSON.stringify({ accountId: account.id, endsAt: endsAtIso }),
        headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        method: 'POST',
      })
      const payload = (await response.json().catch(() => null)) as { error?: string } | null
      if (!response.ok) throw new Error(payload?.error ?? 'Unable to save the end date.')
      await queryClient.invalidateQueries({ queryKey: ['dashboard-accounts'] })
      setDraft(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to save the end date.')
    } finally {
      setBusy(false)
    }
  }

  if (draft != null) {
    const parsed = planEndFromDateInput(draft)
    return (
      <form
        className="inline-flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault()
          if (parsed) void save(parsed)
        }}
      >
        <Input
          aria-label="Plan end date"
          className="h-6 w-36 px-1.5 text-xs"
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setDraft(null)
          }}
          type="date"
          value={draft}
        />
        <Button aria-label="Save end date" disabled={!parsed || busy} size="icon-xs" title="Save end date" type="submit" variant="ghost">
          <Check className="size-3" />
        </Button>
        {endsAt != null ? (
          <Button disabled={busy} onClick={() => void save(null)} size="xs" title="Remove the end date" type="button" variant="ghost">
            Clear
          </Button>
        ) : null}
        <Button aria-label="Cancel" disabled={busy} onClick={() => setDraft(null)} size="icon-xs" title="Cancel" type="button" variant="ghost">
          <X className="size-3" />
        </Button>
        {error ? <span className="text-[10px] leading-4 text-destructive">{error}</span> : null}
      </form>
    )
  }

  const left = planDaysLeft(endsAt, now)
  const refills = refillDays(account, now, endsAt, days)
  const tone = left == null ? 'bg-muted-foreground/25' : left <= 1 ? 'bg-red-500' : left <= 7 ? 'bg-amber-500' : 'bg-emerald-500'
  const today = startOfDay(now)
  const dayName = (index: number) => new Date(new Date(today).setDate(new Date(today).getDate() + index))
    .toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
  const label = left == null ? 'no end date' : left === 0 ? formatPlanEnd(endsAt!, now) : left === 1 ? 'last day' : `${left} days`
  const title = [endsAt == null ? 'No end date set' : left === 0 ? formatPlanEnd(endsAt, now) : `Works through ${dayName(left! - 1)}`,
    refills.size ? `weekly refill ${[...refills].map(dayName).join(', ')}` : null, EXPLANATION, canEdit ? 'click to change' : null].filter(Boolean).join(' · ')
  // A small month calendar: one row per week, Monday first, today's row on top; blank cells before today keep the
  // weekdays in columns. Every row of the table draws the same days, so the calendars line up.
  const offset = (new Date(today).getDay() + 6) % 7
  const cells = Math.ceil((offset + days) / 7) * 7
  const squares = (
    <span aria-hidden="true" className="grid grid-cols-7 gap-[3px]">
      {Array.from({ length: cells }, (_, cell) => {
        const index = cell - offset
        if (index < 0 || index >= days) return <span key={cell} className="size-2" />
        const works = left == null || index < left
        return <span key={cell} className={`size-2 rounded-[2px] ${works ? tone : 'border border-border'} ${refills.has(index) ? 'ring-1 ring-offset-1 ring-offset-background ring-sky-400' : ''} ${index === 0 ? 'outline outline-1 outline-offset-1 outline-foreground/50' : ''} ${left == null ? 'opacity-60' : ''}`} />
      })}
    </span>
  )
  const body = (
    <span className="inline-flex items-center gap-2" title={title}>
      {squares}
      <span className={`w-16 text-xs tabular-nums ${left == null ? 'text-muted-foreground' : left <= 1 ? 'font-medium text-red-500' : left <= 7 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
        {label}
      </span>
    </span>
  )
  if (!canEdit) return body
  return (
    <button aria-label={`${label}. Change when this plan ends`} className="rounded-sm text-left hover:opacity-80" onClick={() => setDraft(planEndToDateInput(account.plan_ends_at))} type="button">
      {body}
    </button>
  )
}
