import assert from 'node:assert/strict'
import test from 'node:test'
import { buildProviderSeries, DEFAULT_USAGE_VISIBILITY } from '../src/features/dashboard/usage-provider-series'
import { buildWeeklyUsageChart } from '../src/features/dashboard/weekly-usage-chart'

const T0 = Date.parse('2026-09-20T00:00:00Z')
const at = (h) => new Date(T0 + h * 3600000).toISOString()
const points = [
  { provider: 'codex', fetchedAt: at(-1), totalRemainingPercent: 80, accountCount: 1, totalCapacityPercent: 100 },
  { provider: 'codex', fetchedAt: at(0), totalRemainingPercent: 70, accountCount: 1, totalCapacityPercent: 100 },
  { provider: 'claude', fetchedAt: at(-1), totalRemainingPercent: 20, accountCount: 1, totalCapacityPercent: 100 },
  { provider: 'claude', fetchedAt: at(0), totalRemainingPercent: 18, accountCount: 1, totalCapacityPercent: 100 },
]
const accounts = [
  { account_key: 'codex-account', label: 'Codex fixture', secondary_used_percent: 30, secondary_window_mins: 10080, secondary_resets_at: at(4) },
  { account_key: 'claude:fixture', label: 'Claude fixture', secondary_used_percent: 82, secondary_window_mins: 10080, secondary_resets_at: at(8) },
]

test('Codex blue is on and Claude orange is off by default; every toggle combination is independent', () => {
  const defaults = buildProviderSeries(points, accounts, DEFAULT_USAGE_VISIBILITY)
  assert.deepEqual(defaults.map(s => [s.key, s.color]), [['codex', '#3b82f6']])
  assert.deepEqual(buildProviderSeries(points, accounts, { codex: false, claude: true }).map(s => [s.key, s.color]), [['claude', '#f97316']])
  assert.equal(buildProviderSeries(points, accounts, { codex: true, claude: true }).length, 2)
  assert.deepEqual(buildProviderSeries(points, accounts, { codex: false, claude: false }), [])
})

test('each line uses only its provider history, pace, capacity, and resets', () => {
  const [codex, claude] = buildProviderSeries(points, accounts, { codex: true, claude: true })
  assert.deepEqual(codex.points.map(p => p.totalRemainingPercent), [80, 70])
  assert.deepEqual(claude.points.map(p => p.totalRemainingPercent), [20, 18])
  assert.equal(codex.capacityPercent, 100)
  assert.equal(claude.capacityPercent, 100)
  assert.equal(codex.projection?.percentPerHour, 10)
  assert.equal(claude.projection?.percentPerHour, 2)
  assert.deepEqual(codex.projection?.resets?.map(r => r.at), [at(4)])
  assert.deepEqual(claude.projection?.resets?.map(r => r.at), [at(8)])
})

test('overlaid charts share exact axes and each renders a refill jump', () => {
  const series = buildProviderSeries(points, accounts, { codex: true, claude: true })
  const charts = series.map(s => buildWeeklyUsageChart(s.points, '7d', 100, s.projection, { nowMs: T0, domainEndMs: T0 + 168 * 3600000 }))
  assert.deepEqual(charts[0].domain, charts[1].domain)
  assert.deepEqual(charts[0].xTicks, charts[1].xTicks)
  assert.notEqual(charts[0].linePath, charts[1].linePath)
  for (const chart of charts) {
    const reset = chart.resetDots[0]
    assert.ok(chart.projectionPath?.includes(`L ${reset.x} ${reset.y}`))
    assert.equal(chart.projectionPath?.split(`L ${reset.x} `).length, 3, 'two values at reset x draw a vertical refill')
  }
})

test('a provider without history does not borrow the other provider line', () => {
  const [claude] = buildProviderSeries(points.filter(p => p.provider === 'codex'), accounts, { codex: false, claude: true })
  assert.deepEqual(claude.points, [])
  assert.equal(claude.projection, null)
})

test('the rendered default chart exposes both toggles and draws only Codex', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { WeeklyUsageHistoryPanel } = await import('../src/features/dashboard/weekly-usage-history-panel')
  const html = renderToStaticMarkup(createElement(WeeklyUsageHistoryPanel, {
    accounts, points, range: '7d', isLoading: false, errorMessage: null, onRangeChange: () => {},
    visible: DEFAULT_USAGE_VISIBILITY, onVisibilityChange: () => {},
  }))
  assert.match(html, /data-provider="codex"/)
  assert.doesNotMatch(html, /data-provider="claude"/)
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2)
  assert.equal((html.match(/checked=""/g) ?? []).length, 1)
})

test('the effective line draws under the actual one on the same scale, and refills jump straight up', async () => {
  const history = [
    { provider: 'claude', fetchedAt: at(-3), totalRemainingPercent: 40, effectiveRemainingPercent: 40, accountCount: 2, totalCapacityPercent: 200 },
    { provider: 'claude', fetchedAt: at(-2), totalRemainingPercent: 35, effectiveRemainingPercent: 5, accountCount: 2, totalCapacityPercent: 200 },
    { provider: 'claude', fetchedAt: at(-1), totalRemainingPercent: 34, effectiveRemainingPercent: 34, accountCount: 2, totalCapacityPercent: 200 },
  ]
  const chart = buildWeeklyUsageChart(history, '1d', 200, null, { nowMs: T0, domainEndMs: T0 })
  assert.deepEqual(chart.effectiveCoordinates.map(p => p.totalRemainingPercent), [40, 5, 34])
  chart.effectiveCoordinates.forEach((p, i) => assert.ok(p.y >= chart.coordinates[i].y, 'effective never plots above actual'))
  const [, low, high] = chart.effectiveCoordinates
  assert.ok(chart.effectivePath?.endsWith(`L ${high.x} ${low.y} L ${high.x} ${high.y}`), 'a 5-hour reset is a vertical jump, not a ramp')
  assert.equal(buildWeeklyUsageChart(points.slice(0, 2), '7d', 100).effectivePath, null, 'no effective line without its readings')

  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { WeeklyUsageHistoryPanel } = await import('../src/features/dashboard/weekly-usage-history-panel')
  const html = renderToStaticMarkup(createElement(WeeklyUsageHistoryPanel, {
    accounts, points: history, range: '1d', isLoading: false, errorMessage: null, onRangeChange: () => {},
    visible: { codex: false, claude: true }, onVisibilityChange: () => {},
  }))
  assert.match(html, /data-effective="claude"/)
  assert.match(html, /viewBox="0 0 1000 224"/)
  assert.match(html, /17% left/)
  assert.doesNotMatch(html, /% usable now/, 'usable now shows only when it differs')
})

test('a plan corrected to 0% by hand ends the line at the rows\' total, and the forecast starts there at the history pace', () => {
  const now = T0 + 2 * 3600000
  const history = [
    { provider: 'claude', fetchedAt: at(-1), totalRemainingPercent: 120, effectiveRemainingPercent: 120, accountCount: 2, totalCapacityPercent: 200 },
    { provider: 'claude', fetchedAt: at(0), totalRemainingPercent: 118, effectiveRemainingPercent: 118, accountCount: 2, totalCapacityPercent: 200 },
  ]
  const rows = [
    { account_key: 'claude:a', label: 'A', secondary_remaining_percent: 94, secondary_used_percent: 6, secondary_window_mins: 10080, secondary_resets_at: at(100) },
    // The reading said 24%; the owner set it to 0% by hand, which the dashboard view returns as remaining.
    { account_key: 'claude:b', label: 'B', secondary_remaining_percent: 0, secondary_used_percent: 100, secondary_window_mins: 10080, secondary_resets_at: at(120) },
  ]
  const [claude] = buildProviderSeries(history, rows, { codex: false, claude: true }, now)
  assert.equal(claude.points.at(-1).fetchedAt, new Date(now).toISOString())
  assert.equal(claude.points.at(-1).totalRemainingPercent, 94)
  assert.equal(claude.projection.fromRemainingPercent, 94)
  assert.equal(claude.projection.percentPerHour, 2, 'the hand correction is not read as spend')
  const [unchanged] = buildProviderSeries(history, rows, { codex: false, claude: true })
  assert.equal(unchanged.points.at(-1).totalRemainingPercent, 118, 'without a clock the history alone is drawn')
})
