import assert from 'node:assert/strict'
import test from 'node:test'

import {
  estimatedAccounts,
  isAccountUsableForUse,
  unusableReason,
  buildResetPlan,
  orderAccountsForUse,
  type ResetPlanAccount,
} from '../src/features/dashboard/reset-plan'
import { expiredEmailSet, ownConnectionStatus, type RepairDevice } from '../src/features/dashboard/repair-signins-state'

const NOW = Date.parse('2026-07-15T18:00:00.000Z')

test('live paid room leads across Pro and Pro Lite, including cancellation at a future end', () => {
  const rows = [
    account({ id: 'active', plan_type: 'prolite', primary_remaining_percent: 18, primary_resets_at: isoAfterHours(1) }),
    account({ id: 'pro', plan_type: 'pro', primary_remaining_percent: 28, primary_resets_at: isoAfterHours(2) }),
    account({ id: 'ending', plan_type: 'prolite', primary_remaining_percent: 49, primary_resets_at: isoAfterHours(20),
      raw_rate_limits: { subscription: { cancelled: true, endsAt: (NOW + 86400000) / 1000 }, connection: { status: 'connected', checkedAt: NOW } } }),
    account({ id: 'ended', plan_type: 'pro', primary_remaining_percent: 84, plan_ends_at: isoAfterHours(-1) }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['ending', 'pro', 'active'])
  assert.equal(buildResetPlan(rows, NOW).current?.accountId, 'ending')
})

test('current structured health overrides an old email-level sign-in badge', () => {
  const rows = [account({ id: 'renewed', plan_type: 'prolite', connection_status: 'needs-login',
    raw_rate_limits: { connection: { status: 'connected', checkedAt: NOW, accessLost: false } } })]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['renewed'])
  assert.equal(buildResetPlan(rows, NOW).current?.accountId, 'renewed')
})

test('a live exhausted verdict outranks stale apparent room in a snapshot', () => {
  const rows = [account({ id: 'free', plan_type: 'free' }), account({ id: 'exhausted', plan_type: 'prolite', primary_remaining_percent: 1,
    raw_rate_limits: { resetCredits: { available: 2 }, connection: { status: 'connected', checkedAt: NOW, usageKind: 'exhausted' } } })]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['exhausted', 'free'])
  const plan = buildResetPlan(rows, NOW)
  assert.equal(plan.current, null)
  assert.deepEqual(plan.resetFallbacks.map(row => row.accountId), ['exhausted'])
})

test('paid reset holders lead free quota and share the reset spending order', () => {
  const rows = [
    account({ id: 'free', plan_type: 'free' }),
    account({ id: 'spent', plan_type: 'prolite', secondary_remaining_percent: 0 }),
    account({ id: 'credit-soon', plan_type: 'prolite', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(48), raw_rate_limits: { resetCredits: { applicable: 1 } } }),
    account({ id: 'credit-late', plan_type: 'prolite', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(96), raw_rate_limits: { resetCredits: { applicable: 2 } } }),
    account({ id: 'open', plan_type: 'prolite', primary_remaining_percent: 12 }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['open', 'credit-late', 'credit-soon', 'spent', 'free'])
  assert.equal(buildResetPlan([rows[0]], NOW).current, null, 'free quota is never recommended')
})

test('a reset can rescue a paid plan before it ends, but cannot revive an ended plan', () => {
  const credit = { resetCredits: { applicable: 1, available: 1 } }
  const rows = [
    account({ id: 'free', plan_type: 'free_workspace' }),
    account({ id: 'long-wait', plan_type: 'pro', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(120), raw_rate_limits: credit }),
    account({ id: 'last-chance', plan_type: 'prolite', secondary_remaining_percent: 0, plan_ends_at: isoAfterHours(2), raw_rate_limits: credit }),
    account({ id: 'ended', plan_type: 'pro', secondary_remaining_percent: 0, plan_ends_at: isoAfterHours(-1), raw_rate_limits: credit }),
    account({ id: 'inapplicable', plan_type: 'pro', secondary_remaining_percent: 0, raw_rate_limits: { resetCredits: { applicable: 0, available: 9 } } }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['last-chance', 'long-wait', 'inapplicable', 'free'])
})

test('cancelled, lost-access and unusably stale logins leave every order and recommendation', () => {
  const rows = [
    account({ id: 'current', plan_type: 'prolite', last_snapshot_at: new Date(NOW).toISOString() }),
    account({ id: 'cancelled', raw_rate_limits: { subscription: { cancelled: true, endsAt: (NOW - 1) / 1000 } } }),
    account({ id: 'lost', access_lost: true }),
    account({ id: 'expired', connection_status: 'needs-login' }),
    account({ id: 'stale', last_snapshot_at: isoAfterHours(-13) }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id), ['current'])
  const plan = buildResetPlan(rows, NOW)
  assert.equal(plan.current?.accountId, 'current')
  assert.deepEqual(plan.fallbacks, [])
  assert.ok(plan.upcomingResets.every(event => event.accountId === 'current'))
})

test('table order follows the recommendation and keeps exhausted and unknown rows at the bottom', () => {
  const rows = [
    account({ id: 'empty', primary_remaining_percent: 0 }),
    account({ id: 'later', primary_remaining_percent: 90, primary_resets_at: isoAfterHours(4) }),
    account({ id: 'soon-low', primary_remaining_percent: 30, primary_resets_at: isoAfterHours(1) }),
    account({ id: 'unknown', primary_used_percent: null, primary_remaining_percent: null, secondary_used_percent: null, secondary_remaining_percent: null }),
    account({ id: 'soon-high', primary_remaining_percent: 80, primary_resets_at: isoAfterHours(1) }),
    account({ id: 'weekly-empty', secondary_remaining_percent: 0, primary_resets_at: isoAfterHours(0.5) }),
  ]
  const original = [...rows]
  const ordered = orderAccountsForUse(rows, NOW)
  assert.deepEqual(ordered.map((row) => row.id), ['later', 'soon-high', 'soon-low', 'empty', 'unknown', 'weekly-empty'])
  assert.equal(ordered[0].id, buildResetPlan(rows, NOW).current?.accountId)
  assert.deepEqual(rows, original, 'the query cache is not reordered in place')
  assert.ok(ordered.every((row) => rows.includes(row)), 'keep original account identities and controls')
})

test('unknown reset times use balance then label, instead of a NaN comparison', () => {
  const rows = [
    account({ id: 'low', label: 'Low', primary_remaining_percent: 20, primary_resets_at: null, secondary_resets_at: null }),
    account({ id: 'z', label: 'Z', primary_remaining_percent: 80, primary_resets_at: 'invalid', secondary_resets_at: null }),
    account({ id: 'a', label: 'A', primary_remaining_percent: 80, primary_resets_at: new Date(NOW - 1).toISOString(), secondary_resets_at: null }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map((row) => row.id), ['a', 'z', 'low'])
})

test('a spent weekly allowance sinks below every row with weekly left, whatever its 5-hour says', () => {
  const claude = (id: string, overrides: Partial<ResetPlanAccount>) =>
    account({ id, label: `${id}@example.test`, account_key: `claude:${id}@example.test`, ...overrides })
  const rows = [
    claude('fresh', { primary_remaining_percent: 95, primary_resets_at: isoAfterHours(4.5), secondary_remaining_percent: 32, secondary_resets_at: isoAfterHours(105) }),
    claude('weekly-out-late', { primary_remaining_percent: 88, primary_resets_at: isoAfterHours(2.5), secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(121) }),
    claude('weekly-out-soon', { primary_remaining_percent: 0, primary_resets_at: isoAfterHours(-1), secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(73) }),
    claude('five-hour-out', { primary_remaining_percent: 0, primary_resets_at: isoAfterHours(1), secondary_remaining_percent: 20, secondary_resets_at: isoAfterHours(64) }),
    claude('refilled', { primary_remaining_percent: 51, primary_resets_at: isoAfterHours(-2), secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(-0.5) }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map((row) => row.id), ['fresh', 'refilled', 'five-hour-out', 'weekly-out-soon', 'weekly-out-late'])
})

test('a spent weekly Codex row sits below a usable Claude row', () => {
  const codex = account({ id: 'codex', secondary_remaining_percent: 0 })
  const claude = account({ id: 'claude', account_key: 'claude:fixture@example.com' })
  assert.deepEqual(orderAccountsForUse([codex, claude], NOW).map((row) => row.id), ['claude', 'codex'])
})

test('a window whose reset has passed counts as full again', () => {
  const plan = buildResetPlan(
    [account({ primary_remaining_percent: 0, primary_resets_at: isoAfterHours(-0.1), secondary_remaining_percent: 40 })],
    NOW,
  )
  assert.equal(plan.current?.usablePercent, 40)
  assert.equal(plan.current?.limitingWindowLabel, 'Weekly')
  assert.ok(plan.upcomingResets.every((event) => event.windowKey !== 'primary'), 'a passed reset is not upcoming')
})

test('order updates after a reset passes and after a new usage snapshot exhausts a plan', () => {
  const rows = [
    account({ id: 'soon', primary_resets_at: isoAfterHours(1) }),
    account({ id: 'later', primary_resets_at: isoAfterHours(2) }),
  ]
  assert.equal(orderAccountsForUse(rows, NOW)[0].id, 'soon')
  assert.equal(orderAccountsForUse(rows, NOW + 90 * 60_000)[0].id, 'later')
  rows[0] = account({ id: 'soon', primary_remaining_percent: 0 })
  assert.equal(orderAccountsForUse(rows, NOW)[0].id, 'later')
})

test('Claude rows are preserved without becoming Codex recommendations', () => {
  const claude = account({ id: 'claude', account_key: 'claude:fixture@example.com', primary_resets_at: isoAfterHours(0.1) })
  const codex = account({ id: 'codex' })
  assert.deepEqual(orderAccountsForUse([claude, codex], NOW), [codex, claude])
  assert.deepEqual(orderAccountsForUse([claude], NOW), [claude])
  assert.deepEqual(orderAccountsForUse([], NOW), [])
})

test('uses the paid account with most room before its earlier reset', () => {
  const plan = buildResetPlan(
    [
      account({
        id: 'later',
        label: 'Later reset',
        primary_remaining_percent: 90,
        primary_resets_at: isoAfterHours(4),
      }),
      account({
        id: 'soon',
        label: 'Soon reset',
        primary_remaining_percent: 30,
        primary_resets_at: isoAfterHours(1),
      }),
    ],
    NOW,
  )

  assert.equal(plan.current?.accountId, 'later')
  assert.deepEqual(
    plan.fallbacks.map((fallback) => fallback.accountId),
    ['soon'],
  )
})

test('uses the lowest rate-limit window as the usable balance', () => {
  const plan = buildResetPlan(
    [
      account({
        primary_remaining_percent: 80,
        secondary_remaining_percent: 25,
      }),
    ],
    NOW,
  )

  assert.equal(plan.current?.usablePercent, 25)
  assert.equal(plan.current?.limitingWindowLabel, 'Weekly')
})

test('waits for the first reset that actually restores usable balance', () => {
  const plan = buildResetPlan(
    [
      account({
        primary_remaining_percent: 0,
        primary_resets_at: isoAfterHours(1),
        secondary_remaining_percent: 0,
        secondary_resets_at: isoAfterHours(12),
      }),
    ],
    NOW,
  )

  assert.equal(plan.current, null)
  assert.equal(plan.nextAvailable?.windowKey, 'secondary')
  assert.equal(plan.nextAvailable?.at, NOW + 12 * 60 * 60 * 1000)
  assert.equal(plan.nextAvailable?.projectedUsablePercent, 100)
})

test('ignores expired or invalid reset timestamps', () => {
  const plan = buildResetPlan(
    [
      account({
        primary_remaining_percent: 50,
        primary_resets_at: 'not-a-date',
        secondary_resets_at: new Date(NOW - 1).toISOString(),
      }),
    ],
    NOW,
  )

  assert.equal(plan.current?.nextResetAt, null)
  assert.deepEqual(plan.upcomingResets, [])
})

test('treats a weekly primary with no secondary as one weekly-only limit', () => {
  const plan = buildResetPlan(
    [
      account({
        primary_remaining_percent: 72,
        primary_resets_at: isoAfterHours(48),
        primary_used_percent: 28,
        primary_window_mins: 10_080,
        secondary_remaining_percent: 100,
        secondary_resets_at: null,
        secondary_used_percent: null,
        secondary_window_mins: null,
      }),
    ],
    NOW,
  )

  assert.equal(plan.current?.usablePercent, 72)
  assert.equal(plan.current?.limitingWindowLabel, 'Weekly')
  assert.equal(plan.upcomingResets.length, 1)
  assert.equal(plan.upcomingResets[0]?.windowLabel, 'Weekly')
})

test('a Claude login is never the next Codex plan, even with the most left', () => {
  const plan = buildResetPlan(
    [
      account({ id: 'codex', label: 'Codex', primary_remaining_percent: 10, primary_resets_at: isoAfterHours(1) }),
      account({ account_key: 'claude:me@example.com', id: 'claude', label: 'Claude', primary_remaining_percent: 95, primary_resets_at: isoAfterHours(2) }),
    ],
    NOW,
  )

  assert.equal(plan.current?.accountId, 'codex')
  assert.deepEqual(plan.fallbacks, [])
  assert.ok(plan.upcomingResets.every((event) => event.accountId !== 'claude'), 'the reset schedule is Codex-only too')
})

test('two plans whose room expires at the same reset: the one that ends sooner goes first', () => {
  // The 10-09 case: two Claude plans whose 5-hour windows reset in the same hour, one ending 2 days before the other.
  const claude = (id: string, overrides: Partial<ResetPlanAccount>) =>
    account({ id, label: id, account_key: `claude:${id}@example.test`, ...overrides })
  const rows = [
    claude('more-room-ends-later', { primary_remaining_percent: 100, primary_resets_at: isoAfterHours(4.6), secondary_remaining_percent: 100, plan_ends_at: isoAfterHours(19 * 24) }),
    claude('less-room-ends-sooner', { primary_remaining_percent: 93, primary_resets_at: isoAfterHours(4.6), secondary_remaining_percent: 86, plan_ends_at: isoAfterHours(17 * 24) }),
  ]
  assert.deepEqual(orderAccountsForUse(rows, NOW).map((row) => row.id), ['less-room-ends-sooner', 'more-room-ends-later'])
  assert.deepEqual(
    orderAccountsForUse(rows.map((row) => ({ ...row, plan_ends_at: null })), NOW).map((row) => row.id),
    ['more-room-ends-later', 'less-room-ends-sooner'],
    'without end dates the tie still goes to more room',
  )
})

test('room expires at the plan end when the plan ends before its next reset', () => {
  const plan = buildResetPlan(
    [
      account({ id: 'reset-soon', label: 'Reset soon', primary_resets_at: isoAfterHours(3), secondary_resets_at: isoAfterHours(40) }),
      account({ id: 'ends-sooner', label: 'Ends sooner', primary_resets_at: null, secondary_resets_at: null, plan_ends_at: isoAfterHours(2) }),
      account({ id: 'never-expires', label: 'Never expires', primary_resets_at: null, secondary_resets_at: null }),
      account({ id: 'ends-later', label: 'Ends later', primary_resets_at: null, secondary_resets_at: null, plan_ends_at: isoAfterHours(30 * 24) }),
    ],
    NOW,
  )

  assert.deepEqual(
    [plan.current?.accountId, ...plan.fallbacks.map((fallback) => fallback.accountId)],
    ['ends-sooner', 'reset-soon', 'ends-later', 'never-expires'],
  )
  assert.equal(plan.current?.expiresAt, NOW + 2 * 60 * 60 * 1000)
  assert.equal(plan.current?.planEndsAt, NOW + 2 * 60 * 60 * 1000)
})

test('an ended plan never ranks, whatever room it had', () => {
  const rows = [
    account({ id: 'ended', label: 'Ended', primary_resets_at: isoAfterHours(0.5), plan_ends_at: isoAfterHours(-1) }),
    account({ id: 'weekly-spent', label: 'Weekly spent', secondary_remaining_percent: 0 }),
    account({ id: 'usable', label: 'Usable', primary_remaining_percent: 10 }),
  ]
  const plan = buildResetPlan(rows, NOW)
  assert.equal(plan.current?.accountId, 'usable')
  assert.deepEqual(plan.fallbacks, [])
  assert.ok(plan.upcomingResets.every((event) => event.accountId !== 'ended'), 'an ended plan has no resets to come')
  assert.deepEqual(orderAccountsForUse(rows, NOW).map((row) => row.id), ['usable', 'weekly-spent'])
})

test('a spent plan whose next reset comes after its end is never resumed', () => {
  const rows = [
    account({ id: 'back-after-end', label: 'Back after end', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(30), plan_ends_at: isoAfterHours(20) }),
    account({ id: 'back-before-end', label: 'Back before end', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(40), plan_ends_at: isoAfterHours(50) }),
  ]
  const plan = buildResetPlan(rows, NOW)
  assert.equal(plan.current, null)
  assert.equal(plan.nextAvailable?.accountId, 'back-before-end')
  assert.ok(plan.upcomingResets.every((event) => event.at < NOW + 20 * 60 * 60 * 1000 || event.accountId !== 'back-after-end'), 'no reset after the plan ends')
  assert.deepEqual(orderAccountsForUse(rows, NOW).map((row) => row.id), ['back-before-end'])
})

test('a row grays only from its own fresh reading: a machine\'s expired list never reaches a Claude row, and an old list counts for nothing', () => {
  const device = (reportedAt: string): RepairDevice => ({ id: 'mac', label: 'mac', machineName: null, lastSeenAt: reportedAt, reportedAt,
    expired: ['shared@example.com'], missing: [], link: null, lastResult: null, pending: null })
  const fresh = expiredEmailSet([device(isoAfterHours(-0.05))], NOW)
  assert.deepEqual([...fresh], ['shared@example.com'])
  assert.equal(expiredEmailSet([device(isoAfterHours(-96))], NOW).size, 0, 'a list its machine stopped sending is not today\'s reading')
  const claude = account({ id: 'claude', account_key: 'claude:shared@example.com', email: 'shared@example.com', last_snapshot_at: isoAfterHours(-0.02) })
  const codexBare = account({ id: 'codex-bare', email: 'shared@example.com', last_snapshot_at: isoAfterHours(-0.02) })
  const codexOwn = account({ id: 'codex-own', email: 'shared@example.com', raw_rate_limits: { connection: { status: 'connected', checkedAt: NOW } } })
  assert.equal(ownConnectionStatus(claude, fresh), null)
  assert.equal(ownConnectionStatus(codexBare, fresh), 'needs-login')
  assert.equal(ownConnectionStatus(codexOwn, fresh), 'connected')
  const rows = [claude, codexBare, codexOwn].map(row => ({ ...row, connection_status: ownConnectionStatus(row, fresh) }))
  assert.deepEqual(orderAccountsForUse(rows, NOW).map(row => row.id).sort(), ['claude', 'codex-own'])
})

function account(overrides: Partial<ResetPlanAccount>): ResetPlanAccount {
  const primaryRemaining = overrides.primary_remaining_percent ?? 100
  const secondaryRemaining = overrides.secondary_remaining_percent ?? 100

  return {
    account_key: 'chatgpt:test@example.com',
    email: 'test@example.com',
    id: 'test',
    label: 'Test account',
    primary_remaining_percent: primaryRemaining,
    primary_resets_at: isoAfterHours(5),
    primary_used_percent: 100 - primaryRemaining,
    primary_window_mins: 300,
    secondary_remaining_percent: secondaryRemaining,
    secondary_resets_at: isoAfterHours(24),
    secondary_used_percent: 100 - secondaryRemaining,
    secondary_window_mins: 10_080,
    ...overrides,
  }
}

function isoAfterHours(hours: number) {
  return new Date(NOW + hours * 60 * 60 * 1000).toISOString()
}

// her-team#15046: the two grey Claude rows say why they are out, never look like spare room.
test('a plan used up and ending before its weekly reset says it has no room left', () => {
  const row = account({ id: 'ending', account_key: 'claude:a@example.com', plan_type: 'max',
    primary_remaining_percent: 100, secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(24 * 6),
    plan_ends_at: isoAfterHours(24), last_snapshot_at: isoAfterHours(0) })
  assert.equal(isAccountUsableForUse(row, NOW), false)
  assert.match(unusableReason(row, NOW) ?? '', /^used up; last day .+, before its reset on .+: no room left$/)
})

test('stale readings are estimates only', () => {
  const row = account({ id: 'stale', account_key: 'claude:b@example.com', plan_type: 'max', last_snapshot_at: isoAfterHours(-19) })
  assert.equal(isAccountUsableForUse(row, NOW), false)
  assert.equal(unusableReason(row, NOW), 'last read 19h ago: estimate only')
})

// A Claude plan held only as an app sign-in copy, with the app on another plan, is spent by nothing: claude-auto-switch
// counts it by its last reading, and so do the rows, while its agent's latest check says so.
test('an idle Claude plan read 23 h ago counts while its agent vouches for it, and only then', () => {
  const idle = (checkedHoursAgo: number, extra: Record<string, unknown> = {}) => account({ id: 'idle', account_key: 'claude:team@example.com', plan_type: 'max',
    last_snapshot_at: isoAfterHours(-23), metadata: { auto_switch: { in_pool: true, idle: true, checked_at: isoAfterHours(-checkedHoursAgo), ...extra } } })
  assert.equal(isAccountUsableForUse(idle(0), NOW), true)
  assert.equal(unusableReason(idle(0), NOW), null)
  assert.equal(unusableReason(idle(13), NOW), 'last read 13h ago: estimate only', 'an agent silent for 13 h vouches for nothing')
  assert.equal(isAccountUsableForUse(idle(0, { idle: false }), NOW), false, 'a plan something here can spend needs a fresh reading')
  assert.equal(isAccountUsableForUse(idle(0, { in_pool: false }), NOW), false)
  const codex = account({ id: 'codex', account_key: 'chatgpt:team@example.com', plan_type: 'pro', last_snapshot_at: isoAfterHours(-23),
    metadata: { auto_switch: { in_pool: true, idle: true, checked_at: isoAfterHours(0) } } })
  assert.equal(isAccountUsableForUse(codex, NOW), false, 'a Codex plan is spent from anywhere, so the mark is Claude only')
})

// her-team#15046: the switcher never moves to a plan out of its pool, so a fresh reading of one with full room is no
// room either: the table, the order and the reset plan leave it out and say why, as the switcher does.
test('a fresh plan its switcher set aside is never counted and says so', () => {
  const setAside = account({ id: 'set-aside', account_key: 'codex:c@example.com', plan_type: 'pro',
    primary_remaining_percent: 100, secondary_remaining_percent: 100, last_snapshot_at: isoAfterHours(0), metadata: { auto_switch: { in_pool: false } } })
  const inPool = account({ id: 'in-pool', account_key: 'codex:d@example.com', plan_type: 'pro',
    primary_remaining_percent: 40, secondary_remaining_percent: 40, last_snapshot_at: isoAfterHours(0), metadata: { auto_switch: { in_pool: true } } })
  assert.equal(isAccountUsableForUse(setAside, NOW), false)
  assert.equal(unusableReason(setAside, NOW), 'kept out of switching: not counted')
  assert.deepEqual(orderAccountsForUse([setAside, inPool], NOW).map(row => row.id), ['in-pool'])
  assert.deepEqual([buildResetPlan([setAside, inPool], NOW).current?.accountId], ['in-pool'])
})

test('a usable row has no reason', () => {
  assert.equal(unusableReason(account({ last_snapshot_at: isoAfterHours(0) }), NOW), null)
})

test('theoretical balances survive a sync outage and refill exactly at reset without enabling switches', () => {
  const stale = { plan_type: 'max', account_key: 'claude:example', last_snapshot_at: isoAfterHours(-38),
    primary_resets_at: isoAfterHours(-33), plan_ends_at: isoAfterHours(120) }
  const rows = [
    account({ ...stale, id: 'spent', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(5),
      raw_rate_limits: { connection: { usageKind: 'exhausted' } } }),
    account({ ...stale, id: 'one', secondary_remaining_percent: 1 }),
    account({ ...stale, id: 'ended', plan_ends_at: isoAfterHours(-1) }),
    account({ ...stale, id: 'lost', access_lost: true }),
    account({ ...stale, id: 'full', secondary_remaining_percent: 0, secondary_resets_at: isoAfterHours(-2) }),
  ]
  assert.deepEqual(estimatedAccounts(rows, NOW).map(row => row.id), ['one', 'full', 'spent'])
  assert.deepEqual(estimatedAccounts(rows, NOW + 5 * 3600000).map(row => row.id), ['one', 'spent', 'full'])
  assert.deepEqual(orderAccountsForUse(rows, NOW), [])
})

test('Codex reset panel can estimate beyond a stale exhausted verdict while the switcher cannot', () => {
  const rows = [account({ plan_type: 'pro', last_snapshot_at: isoAfterHours(-48),
    primary_remaining_percent: 0, primary_resets_at: isoAfterHours(-43), secondary_remaining_percent: 36,
    raw_rate_limits: { connection: { usageKind: 'exhausted' } } })]
  assert.equal(buildResetPlan(rows, NOW, 'estimate').current?.usablePercent, 36)
  assert.equal(buildResetPlan(rows, NOW).current, null)
})
