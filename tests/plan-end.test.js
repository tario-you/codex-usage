import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { dayIndex, endDateFromNote, firstRoomDay, formatPlanEnd, isSettledDateInput, noteWithEnd, hasPlanEnded, planDaysLeft, planEndFromDateInput, planEndsAt, planEndToDateInput } from '../src/features/dashboard/plan-end'

const owner = '11111111-1111-4111-8111-111111111111'
const otherOwner = '22222222-2222-4222-8222-222222222222'
const mine = '33333333-3333-4333-8333-333333333333'
const theirs = '44444444-4444-4444-8444-444444444444'
const { privateKey, publicKey } = await generateKeyPair('ES256')
process.env.SUPABASE_URL = 'https://plan-end-fixture.invalid'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-service-role'
process.env.SUPABASE_JWKS = JSON.stringify({ keys: [{ ...await exportJWK(publicKey), kid: 'plan-end-test' }] })
const token = await new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid: 'plan-end-test' })
  .setIssuer('https://plan-end-fixture.invalid/auth/v1').setAudience('authenticated').setSubject(owner).setExpirationTime('1h').sign(privateKey)
const route = await import('../api/_lib/login/plan-end.ts')
const { resolveLoginRoute } = await import('../api/login.ts')
const request = (body, authenticated = true) => new Request('https://dashboard.invalid/api/login/plan-end', {
  method: 'POST', headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('a calendar day is the last working day: the plan stops when the next day starts, and reads back as that day', () => {
  const iso = planEndFromDateInput('2026-10-18')
  assert.ok(iso)
  const at = new Date(iso)
  assert.deepEqual([at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes()], [2026, 9, 19, 0, 0])
  assert.match(formatPlanEnd(Date.parse(iso), Date.parse(iso) - 1), /18/)
  assert.equal(planEndToDateInput(iso), '2026-10-18')
  assert.equal(planEndFromDateInput('2026-02-30'), null, 'no rollover into March')
  assert.equal(planEndFromDateInput('oct 18'), null, 'only a date input value, never free text')
  assert.equal(planEndToDateInput(null), '')
})

test('days left count today and line up on calendar days', () => {
  const now = new Date(2026, 11, 3, 9, 30).getTime()
  const endOf = (day) => Date.parse(planEndFromDateInput(day))
  assert.equal(planDaysLeft(endOf('2026-12-03'), now), 1, 'its last day is today')
  assert.equal(planDaysLeft(endOf('2026-12-09'), now), 7)
  assert.equal(planDaysLeft(endOf('2026-12-31'), now), 29)
  assert.equal(planDaysLeft(endOf('2026-12-02'), now), 0, 'ended yesterday')
  assert.equal(planDaysLeft(null, now), null)
  assert.equal(dayIndex(new Date(2026, 11, 8, 23).getTime(), now), 5)
  assert.equal(dayIndex(now, now), 0)
})

test('a note saying when the plan ends names its last day, in the year still to come', () => {
  const now = new Date(2026, 11, 3, 9, 15).getTime()
  assert.equal(endDateFromNote('ends jan3', now), '2027-01-03')
  assert.equal(endDateFromNote('ends dec31', now), '2026-12-31')
  assert.equal(endDateFromNote('Ends Dec 19', now), '2026-12-19')
  assert.equal(endDateFromNote('ends dec3', now), '2026-12-03', 'today stays this year')
  assert.equal(endDateFromNote('ends nov5', now), '2026-11-05', 'a plan that ended weeks ago keeps its year')
  assert.equal(endDateFromNote('ends 1/3', now), '2027-01-03')
  assert.equal(endDateFromNote('ends 2027-02-01', now), '2027-02-01')
  assert.equal(endDateFromNote('shared with ojas', now), null)
  assert.equal(endDateFromNote('ends feb30', now), null)
  assert.equal(endDateFromNote(null, now), null)
})

test('a chosen end day rewrites the note\'s own "ends ..." and nothing else', () => {
  assert.equal(noteWithEnd('ends dec3', '2027-01-03'), 'ends jan3')
  assert.equal(noteWithEnd('shared w ojas, ends Dec 19 lol', '2026-12-24'), 'shared w ojas, ends dec24 lol')
  assert.equal(noteWithEnd('ends 1/3', '2026-12-09'), 'ends dec9')
  assert.equal(noteWithEnd('pw in 1password', '2026-12-09'), 'pw in 1password', 'a note with no end is left alone')
  assert.equal(noteWithEnd(null, '2026-12-09'), null)
  const now = new Date(2026, 11, 3, 9).getTime()
  assert.equal(endDateFromNote(noteWithEnd('ends dec3', '2027-01-03'), now), '2027-01-03', 'the rewritten note reads back as the chosen day')
})

test('a picked day saves at once; a year still being typed does not', () => {
  const now = new Date(2026, 11, 3, 9).getTime()
  assert.equal(isSettledDateInput('2027-01-03', now), true)
  assert.equal(isSettledDateInput('0202-01-03', now), false)
  assert.equal(isSettledDateInput('2026-10-01', now), false)
  assert.equal(isSettledDateInput('', now), false)
})

test('a spent week draws red until the day it resets, then green', () => {
  const now = new Date(2026, 11, 3, 9).getTime()
  const at = (days, hours = 12) => new Date(2026, 11, 3 + days, hours).toISOString()
  const row = (remaining, resetsAt) => ({ account_key: 'claude:a@x.test', secondary_window_mins: 10080, secondary_remaining_percent: remaining, secondary_used_percent: 100 - remaining, secondary_resets_at: resetsAt })
  assert.equal(firstRoomDay(row(40, at(5)), now), 0, 'room now: green from today')
  assert.equal(firstRoomDay(row(0, at(2)), now), 2, 'spent, resets in 2 days: red today and tomorrow')
  assert.equal(firstRoomDay(row(0, at(0, 10)), now), 0, 'resets later today: today is green')
  assert.equal(firstRoomDay(row(0, new Date(now - 3600000).toISOString()), now), 0, 'a reset that passed is full again')
  assert.equal(firstRoomDay({ account_key: 'codex', secondary_window_mins: 10080, secondary_remaining_percent: 0, secondary_used_percent: 100, secondary_resets_at: null }, now), Infinity)
})

test('a plan has ended once its end arrives, and reads as ended', () => {
  const endsAt = planEndsAt({ plan_ends_at: '2026-10-18T07:00:00.000Z' })
  assert.equal(endsAt, Date.parse('2026-10-18T07:00:00.000Z'))
  assert.equal(hasPlanEnded({ plan_ends_at: '2026-10-18T07:00:00.000Z' }, endsAt - 1), false)
  assert.equal(hasPlanEnded({ plan_ends_at: '2026-10-18T07:00:00.000Z' }, endsAt), true)
  assert.equal(hasPlanEnded({ plan_ends_at: null }, endsAt), false)
  assert.equal(planEndsAt({ plan_ends_at: 'not a date' }), null)
  assert.match(formatPlanEnd(endsAt, endsAt - 1), /^ends /)
  assert.match(formatPlanEnd(endsAt, endsAt), /^ended /)
})

test('only the owner sets or clears a plan end, and only a real moment is stored', async () => {
  const originalFetch = globalThis.fetch
  const rows = [
    { id: mine, owner_user_id: owner, plan_ends_at: null },
    { id: theirs, owner_user_id: otherOwner, plan_ends_at: null },
  ]
  const calls = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'plan-end-fixture.invalid')
    assert.equal(url.pathname, '/rest/v1/codex_accounts')
    assert.equal(options.method, 'PATCH')
    calls.push(url.searchParams)
    const matches = (row) => [...url.searchParams].filter(([, value]) => value.startsWith('eq.'))
      .every(([field, value]) => row[field] === value.slice(3))
    const patch = JSON.parse(options.body)
    assert.deepEqual(Object.keys(patch), ['plan_ends_at'], 'a plan end write touches nothing else on the row')
    const updated = rows.filter(matches).map((row) => Object.assign(row, patch))
    const result = updated.map(({ id, plan_ends_at }) => ({ id, plan_ends_at }))
    const accept = new Headers(options.headers).get('accept') ?? ''
    return new Response(JSON.stringify(accept.includes('vnd.pgrst.object') ? result[0] ?? null : result), { headers: { 'content-type': 'application/json' } })
  }
  try {
    assert.equal(resolveLoginRoute('POST', '/api/login/plan-end'), route.POST)
    const saved = await route.POST(request({ accountId: mine, endsAt: '2026-10-18T00:00:00-07:00' }))
    assert.equal(saved.status, 200)
    assert.equal(rows[0].plan_ends_at, '2026-10-18T07:00:00.000Z')
    assert.equal((await route.POST(request({ accountId: theirs, endsAt: '2026-10-18T07:00:00Z' }))).status, 404)
    assert.equal(rows[1].plan_ends_at, null, 'another owner\'s plan is untouched')
    assert.equal((await route.POST(request({ accountId: mine, endsAt: null }))).status, 200)
    assert.equal(rows[0].plan_ends_at, null)
    const count = calls.length
    assert.equal((await route.POST(request({ accountId: mine, endsAt: 'ends oct 18' }))).status, 400)
    assert.equal((await route.POST(request({ accountId: mine, endsAt: '1999-01-01T00:00:00Z' }))).status, 400)
    assert.equal((await route.POST(request({ accountId: 'not-a-uuid', endsAt: null }))).status, 400)
    assert.equal((await route.POST(request({ accountId: mine, endsAt: null }, false))).status, 401)
    assert.equal(calls.length, count, 'invalid requests never reach storage')
  } finally {
    globalThis.fetch = originalFetch
  }
})
