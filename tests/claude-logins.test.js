import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { accountStateSchema, rateLimitsSchema } from '../api/_lib/schemas.ts'
import {
  appStanding,
  CLAUDE_PROFILE_URL,
  CLAUDE_TOKEN_URL,
  CLAUDE_USAGE_URL,
  buildClaudeSyncPayload,
  discoverClaudeLogins,
  fetchClaudeUsage,
  readIdleAppPlans,
  syncClaudeOnce,
} from '../bin/lib/claude-logins.js'

const usageBody = (session, weekly, extra = {}) => ({
  five_hour: { utilization: session, resets_at: '2026-09-11T07:10:00.191013+00:00' },
  seven_day: { utilization: weekly, resets_at: '2026-09-11T10:00:00.191037+00:00' },
  seven_day_opus: null,
  seven_day_sonnet: null,
  ...extra,
})
const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })

test('the Claude usage response becomes a payload the dashboard sync schema accepts', () => {
  const payload = buildClaudeSyncPayload(usageBody(70, 14, { seven_day_opus: { utilization: 3, resets_at: '2026-09-11T10:00:00Z' } }), { email: 'a@example.com', planType: 'max' })
  assert.deepEqual(accountStateSchema.parse(payload.accountState).account, { type: 'claude', email: 'a@example.com', planType: 'max' })
  const limits = rateLimitsSchema.parse(payload.rateLimits)
  assert.equal(limits.rateLimits.limitId, 'claude')
  assert.equal(limits.rateLimits.primary.usedPercent, 70)
  assert.equal(limits.rateLimits.primary.windowDurationMins, 300, 'the session window is the 5-hour one')
  assert.equal(limits.rateLimits.primary.resetsAt, Math.floor(Date.parse('2026-09-11T07:10:00.191013+00:00') / 1000))
  assert.equal(limits.rateLimits.secondary.usedPercent, 14)
  assert.equal(limits.rateLimits.secondary.windowDurationMins, 10080, 'the weekly window is the second one')
  assert.deepEqual(Object.keys(limits.rateLimitsByLimitId).sort(), ['claude', 'claude_opus'])
  assert.equal(limits.rateLimitsByLimitId.claude_opus.primary, null)
})

test('discovery reads saved switcher logins, the CLI credential file, and the desktop token, folding a token reached twice', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const storePath = path.join(dir, 'accounts.json')
  const credentialsPath = path.join(dir, '.credentials.json')
  await writeFile(storePath, JSON.stringify({ version: 1, accounts: [
    { id: 'one', email: 'A@Example.com', subscription_type: 'max', oauth: { accessToken: 'acc-one', refreshToken: 'ref-one', expiresAt: 1 } },
    { id: 'dead', email: 'dead@example.com', oauth: {} },
  ] }))
  await writeFile(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'acc-cli', refreshToken: 'ref-cli', expiresAt: 2, subscriptionType: 'pro' } }))
  const logins = await discoverClaudeLogins({ storePath, credentialsPath, keychain: () => null, desktopToken: () => 'acc-cli' })
  assert.deepEqual(logins.map((login) => [login.source, login.email, login.oauth.subscriptionType]), [['switcher', 'a@example.com', 'max'], ['cli', null, 'pro']])
  const withDesktop = await discoverClaudeLogins({ storePath, credentialsPath, keychain: () => null, desktopToken: () => 'acc-desktop' })
  assert.deepEqual(withDesktop.map((login) => login.source), ['switcher', 'cli', 'desktop'])
  assert.equal(withDesktop[2].oauth.refreshToken, null, 'the desktop token has no refresh token of its own')
})

test('a 401 gets one refresh and one retry; a login with no refresh token is an expired sign-in', async () => {
  const calls = []
  const fetcher = async (url, options = {}) => {
    calls.push(url)
    if (url === CLAUDE_TOKEN_URL) return json({ access_token: 'acc-new', refresh_token: 'ref-new', expires_in: 3600 })
    const token = options.headers?.Authorization
    if (url === CLAUDE_USAGE_URL) return token === 'Bearer acc-new' ? json(usageBody(1, 2)) : json({ error: { message: 'unauthorized' } }, 401)
    throw new Error(`unexpected ${url}`)
  }
  const refreshed = await fetchClaudeUsage({ accessToken: 'acc-old', refreshToken: 'ref-old' }, fetcher)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.oauth.accessToken, 'acc-new')
  assert.equal(refreshed.data.five_hour.utilization, 1)
  assert.deepEqual(calls, [CLAUDE_USAGE_URL, CLAUDE_TOKEN_URL, CLAUDE_USAGE_URL])
  const expired = await fetchClaudeUsage({ accessToken: 'acc-dead', refreshToken: null }, fetcher)
  assert.match(expired.error, /sign-in expired/)
})

test('the read-only pass never refreshes: a 401 leaves the refresh token to claude-auto-switch', async () => {
  const calls = []
  const fetcher = async (url) => {
    calls.push(url)
    if (url === CLAUDE_USAGE_URL) return json({ error: { message: 'unauthorized' } }, 401)
    throw new Error(`unexpected ${url}`)
  }
  const expired = await fetchClaudeUsage({ accessToken: 'acc-old', refreshToken: 'ref-old' }, fetcher, { refresh: false })
  assert.match(expired.error, /sign-in expired/)
  assert.deepEqual(calls, [CLAUDE_USAGE_URL])
})

test('sync reports one row per email, prefers the login with a refresh token, and writes a refreshed switcher token back', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-sync-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const storePath = path.join(dir, 'accounts.json')
  await writeFile(storePath, JSON.stringify({ version: 1, accounts: [{ id: 'one', email: 'a@example.com', oauth: { accessToken: 'acc-stale', refreshToken: 'ref-one' } }] }))
  const logins = [
    { id: 'desktop', source: 'desktop', email: null, oauth: { accessToken: 'acc-desktop', refreshToken: null, subscriptionType: null } },
    { id: 'one', source: 'switcher', email: 'a@example.com', oauth: { accessToken: 'acc-stale', refreshToken: 'ref-one', subscriptionType: 'max' } },
    { id: 'cli', source: 'cli', email: null, oauth: { accessToken: 'acc-b', refreshToken: 'ref-b', subscriptionType: 'pro' } },
  ]
  const posts = []
  const fetcher = async (url, options = {}) => {
    const token = options.headers?.Authorization ?? ''
    if (url === CLAUDE_PROFILE_URL) {
      if (token.endsWith('acc-b')) return json({ account: { email: 'B@example.com' }, organization: { organization_type: 'claude_pro' } })
      return json({ account: { email: 'a@example.com' }, organization: { organization_type: 'claude_max' } })
    }
    if (url === CLAUDE_TOKEN_URL) return json({ access_token: 'acc-fresh', refresh_token: 'ref-fresh', expires_in: 60 })
    if (url === CLAUDE_USAGE_URL) {
      if (token.endsWith('acc-stale')) return json({}, 401)
      if (token.endsWith('acc-fresh')) return json(usageBody(70, 14))
      if (token.endsWith('acc-b')) return json(usageBody(5, 40))
      throw new Error(`unexpected token ${token}`)
    }
    if (url === 'https://dash.example/api/sync') {
      posts.push(JSON.parse(options.body))
      return { ok: true, status: 200 }
    }
    throw new Error(`unexpected ${url}`)
  }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync', deviceToken: 'dev-token' }, device: { label: 'mac' }, fetcher, logins, storePath, readingsPath: '/nonexistent/login-verdicts.json' })
  assert.equal(summary.total, 3)
  assert.equal(summary.synced, 2, 'three logins named two emails')
  assert.deepEqual(summary.results.map((r) => [r.email, r.ok, r.source, r.planType, r.usedPercent]), [['a@example.com', true, 'switcher', 'max', 70], ['b@example.com', true, 'cli', 'pro', 5]])
  assert.deepEqual(posts.map((post) => post.accountState.account), [
    { type: 'claude', email: 'a@example.com', planType: 'max', autoSwitch: { inPool: true } },
    { type: 'claude', email: 'b@example.com', planType: 'pro', autoSwitch: { inPool: false } },
  ], 'a saved switcher login is in the pool; the CLI-only one is not')
  assert.equal(posts[0].deviceToken, 'dev-token')
  const store = JSON.parse(await readFile(storePath, 'utf8'))
  assert.equal(store.accounts[0].oauth.accessToken, 'acc-fresh', 'the refreshed switcher token is written back')
  assert.equal(store.accounts[0].oauth.refreshToken, 'ref-fresh')
})

test('a refused profile read says its status, never an expired sign-in (her-team#12378)', async () => {
  const logins = [
    { id: 'off-route', source: 'switcher', email: 'a@example.com', oauth: { accessToken: 'acc-403' } },
    { id: 'expired', source: 'switcher', email: 'b@example.com', oauth: { accessToken: 'acc-401' } },
    { id: 'down', source: 'switcher', email: 'c@example.com', oauth: { accessToken: 'acc-net' } },
  ]
  const fetcher = async (url, options = {}) => {
    const token = options.headers?.Authorization ?? ''
    if (token.endsWith('acc-net')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
    return json({ error: { type: 'forbidden' } }, token.endsWith('acc-403') ? 403 : 401)
  }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath: '/nonexistent/login-verdicts.json' })
  assert.deepEqual(summary.results.map((r) => r.reason), [
    'profile request failed (HTTP 403)',
    'profile unavailable; the sign-in may have expired',
    'profile request failed (UND_ERR_CONNECT_TIMEOUT)',
  ])
})

// her-team#12378, 10-15 GMT+8: this agent and `sync --watch` each read every Claude login's profile and usage once a
// minute beside claude-auto-switch's own reads, and nearly every read of all three came back 429 at a run-out.
// Its plan still comes from Anthropic's profile, read at most hourly per sign-in: the sign-in's own plan is the one it
// was saved with, and a lapsed Max kept going up as "max" after its end date.
test('a saved switcher login with a reading in the switcher\'s file is published from it, with only an hourly profile read (her-team#12378)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-readings-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const now = Date.parse('2026-10-15T02:30:00Z')
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(readingsPath, JSON.stringify({
    'login:one': { at: now - 60_000, verdict: { kind: 'available', session: { utilization: 3, resetsAt: '2026-10-15T05:00:00Z' }, weekly: { utilization: 67, resetsAt: '2026-10-20T00:00:00Z' } } },
    // A 429 now, with the reading before it kept beside it.
    'login:two': { at: now - 30_000, rateLimited: 2, verdict: { kind: 'unknown', session: null, weekly: null }, lastKnown: { at: now - 4 * 60_000, verdict: { kind: 'exhausted', session: { utilization: 100, resetsAt: '2026-10-15T03:20:00Z' }, weekly: { utilization: 40, resetsAt: null } } } },
    'login:old': { at: now - 2 * 60 * 60_000, verdict: { kind: 'available', session: { utilization: 1, resetsAt: null }, weekly: { utilization: 1, resetsAt: null } } },
  }))
  const logins = [
    { id: 'one', source: 'switcher', email: 'a@example.com', oauth: { accessToken: 'acc-a', refreshToken: 'ref-a', subscriptionType: 'max' } },
    { id: 'two', source: 'switcher', email: 'b@example.com', oauth: { accessToken: 'acc-b', refreshToken: 'ref-b', subscriptionType: 'max' } },
    { id: 'old', source: 'switcher', email: 'c@example.com', oauth: { accessToken: 'acc-c', refreshToken: 'ref-c', subscriptionType: 'pro' } },
    // The desktop app's live token is account a's: read once for its email, then folded into the switcher's row.
    { id: 'desktop', source: 'desktop', email: null, oauth: { accessToken: 'acc-desk', refreshToken: null, subscriptionType: null } },
  ]
  const calls = []
  const posts = []
  const fetcher = async (url, options = {}) => {
    if (url === 'https://dash.example/api/sync') { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
    calls.push([url, (options.headers?.Authorization ?? '').split(' ')[1]])
    if (url === CLAUDE_PROFILE_URL) return json({ account: { email: 'a@example.com' }, organization: { organization_type: 'claude_max' } })
    throw new Error(`unexpected ${url}`)
  }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now })
  assert.deepEqual(calls, [[CLAUDE_PROFILE_URL, 'acc-desk'], [CLAUDE_PROFILE_URL, 'acc-a'], [CLAUDE_PROFILE_URL, 'acc-b']], 'no usage read for a login the switcher read; one profile read each for its plan')
  assert.deepEqual(posts.map((post) => post.accountState.account.planType), ['max', 'max'])
  calls.length = 0
  await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now: now + 30 * 60_000 })
  assert.deepEqual(calls, [[CLAUDE_PROFILE_URL, 'acc-desk']], 'within the hour the plan is not read again')
  posts.splice(2)
  assert.deepEqual(summary.results.map((r) => [r.email, r.ok, r.usedPercent ?? null, r.weeklyUsedPercent ?? null]), [
    ['c@example.com', false, null, null],
    ['a@example.com', true, 3, 67],
    ['b@example.com', true, 100, 40],
  ])
  assert.equal(summary.results[0].reason, "claude-auto-switch's newest reading is 120 min old")
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0].rateLimits.rateLimits.primary, { resetsAt: Date.parse('2026-10-15T05:00:00Z') / 1000, usedPercent: 3, windowDurationMins: 300 })
  assert.doesNotThrow(() => rateLimitsSchema.parse(posts[0].rateLimits))
})


// An account kept out of switching (her-team#6467) has no saved switcher login: only the switcher's read of
// the Claude app's live login ever saw it, and the dashboard showed a 2.5-day-old row as if it were current.
test('an account read only through the Claude app goes up with the time of its newest reading', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-app-only-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const now = Date.parse('2026-10-15T06:00:00Z')
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(readingsPath, JSON.stringify({
    'login:one': { at: now - 60_000, verdict: { session: { utilization: 3, resetsAt: null }, weekly: { utilization: 67, resetsAt: null } } },
    // The app held a@example.com too: its saved login's row already covers it.
    'desktop:aaa': { at: now - 30_000, email: 'a@example.com', verdict: { session: { utilization: 9, resetsAt: null }, weekly: { utilization: 70, resetsAt: null } } },
    'desktop:old': { at: now - 9 * 60 * 60_000, email: 'Team@Example.com', verdict: { session: { utilization: 10, resetsAt: null }, weekly: { utilization: 80, resetsAt: null } } },
    'desktop:new': { at: now - 8 * 60 * 60_000, email: 'team@example.com', verdict: { kind: 'unknown', session: null, weekly: null }, lastKnown: { at: now - 8.5 * 60 * 60_000, verdict: { session: { utilization: 44, resetsAt: '2026-10-15T01:00:00Z' }, weekly: { utilization: 90, resetsAt: '2026-10-16T19:00:00Z' } } } },
    'desktop:nobody': { at: now - 60_000, verdict: { kind: 'unknown', reason: 'network' } },
  }))
  const logins = [{ id: 'one', source: 'switcher', email: 'a@example.com', oauth: { accessToken: 'acc-a', refreshToken: 'ref-a', subscriptionType: 'max' } }]
  const posts = []
  const fetcher = async (url, options = {}) => {
    if (url === 'https://dash.example/api/sync') { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
    throw new Error(`unexpected ${url}`)
  }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now })
  assert.deepEqual(posts.map((post) => [post.accountState.account.email, post.readAt ?? null, post.rateLimits.rateLimits.secondary?.usedPercent]), [
    ['a@example.com', null, 67],
    ['team@example.com', now - 8.5 * 60 * 60_000, 90],
  ], 'one row per account, the app-only one dated when it was read')
  assert.equal(posts[1].accountState.account.planType, undefined, 'a plan it never read is left to the row')
  assert.doesNotThrow(() => rateLimitsSchema.parse(posts[1].rateLimits))
  assert.deepEqual([summary.synced, summary.total], [2, 2])
})

test('a plan held only as an app sign-in copy, with the app on another plan, goes up idle', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-idle-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const now = Date.parse('2026-10-31T03:00:00Z')
  const storePath = path.join(dir, 'accounts.json')
  const appConfigPath = path.join(dir, 'config.json')
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(storePath, JSON.stringify({ version: 1, accounts: [{ id: 'one', email: 'saved@example.com', oauth: { accessToken: 'acc', refreshToken: 'ref' } }] }))
  const copy = async (uuid, email) => {
    await mkdir(path.join(dir, 'desktop-logins', uuid), { recursive: true })
    await writeFile(path.join(dir, 'desktop-logins', uuid, 'meta.json'), JSON.stringify({ accountUuid: uuid, email }))
  }
  await copy('aaaaaaaa-0000-4000-8000-000000000001', 'Team@Example.com')
  await copy('aaaaaaaa-0000-4000-8000-000000000002', 'current@example.com')
  await writeFile(appConfigPath, JSON.stringify({ lastKnownAccountUuid: 'aaaaaaaa-0000-4000-8000-000000000002' }))
  const reading = (at, weekly) => ({ at, verdict: { kind: 'available', session: { utilization: 0, resetsAt: null }, weekly: { utilization: weekly, resetsAt: null } } })
  await writeFile(readingsPath, JSON.stringify({
    'desktop:team': { ...reading(now - 23 * 60 * 60_000, 0), email: 'team@example.com' },
    'desktop:current': { ...reading(now - 60_000, 40), email: 'current@example.com' },
  }))
  const posts = []
  const fetcher = async (url, options = {}) => {
    if (url === 'https://dash.example/api/sync') { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
    throw new Error(`unexpected ${url}`)
  }
  await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins: [], storePath, readingsPath, appConfigPath, now })
  assert.deepEqual(posts.map((post) => [post.accountState.account.email, post.accountState.account.autoSwitch]), [
    ['team@example.com', { inPool: true, idle: true }],
    ['current@example.com', { inPool: true }],
  ], 'the plan the app is on can be spent; the other cannot')
  assert.deepEqual(accountStateSchema.parse(posts[0].accountState).account.autoSwitch, { inPool: true, idle: true })

  await writeFile(appConfigPath, '{}')
  posts.length = 0
  await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins: [], storePath, readingsPath, appConfigPath, now })
  assert.deepEqual(posts.map((post) => post.accountState.account.autoSwitch), [{ inPool: true }, { inPool: true }], 'with the app\'s account unknown, nothing is vouched idle')
})

test('a lapsed plan goes up as Anthropic says, never as the plan its sign-in was saved with', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-usage-claude-lapsed-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const now = Date.parse('2026-11-02T01:53:00Z')
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(readingsPath, JSON.stringify({ 'login:lapsed': { at: now - 60_000, verdict: { session: { utilization: 0, resetsAt: null }, weekly: { utilization: 0, resetsAt: null } } } }))
  const logins = [{ id: 'lapsed', source: 'switcher', email: 'lapsed@example.com', oauth: { accessToken: 'acc-lapsed', refreshToken: 'ref-lapsed', subscriptionType: 'max' } }]
  const posts = []
  const fetcher = async (url, options = {}) => {
    if (url === 'https://dash.example/api/sync') { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
    if (url === CLAUDE_PROFILE_URL) return json({ account: { email: 'lapsed@example.com' }, organization: { organization_type: 'claude_free', subscription_status: 'canceled' } })
    throw new Error(`unexpected ${url}`)
  }
  await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now })
  assert.equal(posts[0].accountState.account.planType, 'free')
})

// A saved login whose renewal Anthropic refuses is dead, not just slow: on 11-05 five of seven saved Claude logins had
// failed renewal 17 to 72 times while the dashboard kept their last numbers as if current, with no Fix sign-ins.
test('a login whose renewal is refused is published as signed out', async () => {
  const now = Date.parse('2026-11-05T00:00:00Z')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-dead-'))
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(readingsPath, JSON.stringify({
    'login:dead': {
      at: now - 60_000,
      verdict: { kind: 'unknown', reason: 'sign-in renewal failed 23 time(s) (http400: invalid_grant: Refresh token not found or invalid)' },
      lastKnown: { at: now - 18 * 3_600_000, verdict: { kind: 'available', session: { utilization: 0, resetsAt: null }, weekly: { utilization: 29, resetsAt: null } } },
    },
  }))
  const logins = [{ id: 'dead', source: 'switcher', email: 'd@example.com', oauth: { accessToken: 'acc-d', refreshToken: 'ref-d', subscriptionType: 'max' } }]
  const posts = []
  const fetcher = async (url, options = {}) => { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now })
  assert.equal(posts.length, 1)
  const limits = posts[0].rateLimits.rateLimits
  assert.deepEqual(limits.connection, { status: 'needs-login', checkedAt: now - 60_000, accessLost: false }, 'its row says signed out')
  assert.equal(limits.secondary, null, 'its 18 h old weekly number is not published as current')
  assert.doesNotThrow(() => rateLimitsSchema.parse(posts[0].rateLimits))
  assert.match(summary.results[0].reason, /^sign-in expired/)
  await rm(dir, { recursive: true, force: true })
})

// A dead saved login whose account he signed in to in the Claude app since is live there: on 11-05 tgyou168 and
// electricfan244 showed signed out while the app held both and read them.
test('a plan whose saved login is dead, with the app on another plan, goes up idle', async () => {
  const now = Date.parse('2026-11-05T00:00:00Z')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-dead-idle-'))
  const storePath = path.join(dir, 'accounts.json')
  const readingsPath = path.join(dir, 'login-verdicts.json')
  const appConfigPath = path.join(dir, 'config.json')
  await writeFile(storePath, JSON.stringify({ accounts: [{ email: 'd@example.com', account_uuid: 'uuid-d', oauth: { accessToken: 'acc-d', refreshToken: 'ref-d' } }] }))
  await mkdir(path.join(dir, 'desktop-logins', 'uuid-d'), { recursive: true })
  await writeFile(path.join(dir, 'desktop-logins', 'uuid-d', 'meta.json'), JSON.stringify({ email: 'd@example.com', accountUuid: 'uuid-d' }))
  await writeFile(readingsPath, JSON.stringify({
    'login:dead': { at: now - 60_000, verdict: { kind: 'unknown', reason: 'sign-in renewal failed 49 time(s) (http400: invalid_grant: Refresh token not found or invalid)' }, lastKnown: { at: now - 18 * 3_600_000, verdict: { kind: 'available', session: { utilization: 0, resetsAt: null }, weekly: { utilization: 29, resetsAt: null } } } },
    'desktop:app': { at: now - 24 * 3_600_000 + 3_600_000 * 7, email: 'd@example.com', verdict: { kind: 'available', session: { utilization: 10, resetsAt: null }, weekly: { utilization: 46, resetsAt: null } } },
  }))
  const logins = [{ id: 'dead', source: 'switcher', email: 'd@example.com', oauth: { accessToken: 'acc-d', refreshToken: 'ref-d', subscriptionType: 'max' } }]
  const sync = async (appAccount) => {
    await writeFile(appConfigPath, JSON.stringify({ lastKnownAccountUuid: appAccount }))
    const posts = []
    await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher: async (url, options = {}) => { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }, logins, storePath, readingsPath, appConfigPath, now })
    return posts[0]
  }
  const parked = await sync('uuid-other')
  assert.deepEqual(parked.accountState.account.autoSwitch, { inPool: true, idle: true })
  assert.equal(parked.rateLimits.rateLimits.secondary.usedPercent, 46)
  assert.deepEqual((await sync('uuid-d')).accountState.account.autoSwitch, { inPool: true }, 'the app is spending it')
  await rm(dir, { recursive: true, force: true })
})

test('a plan the app has just switched to stays idle until the app reads it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-switch-idle-'))
  const storePath = path.join(dir, 'accounts.json')
  const appConfigPath = path.join(dir, 'config.json')
  await writeFile(storePath, JSON.stringify({ accounts: [] }))
  await mkdir(path.join(dir, 'desktop-logins', 'uuid-e'), { recursive: true })
  await writeFile(path.join(dir, 'desktop-logins', 'uuid-e', 'meta.json'), JSON.stringify({ email: 'e@example.com', accountUuid: 'uuid-e' }))
  await writeFile(appConfigPath, JSON.stringify({ lastKnownAccountUuid: 'uuid-e' }))
  const now = Date.parse('2026-11-25T18:12:00Z')
  const lastRead = now - 6 * 86_400_000
  const idle = (readings) => readIdleAppPlans(storePath, appConfigPath, undefined, new Set(), { appReadings: new Map(readings) })
  assert.ok((await idle([['e@example.com', { at: lastRead }], ['u@example.com', { at: now - 40 * 60_000 }]])).has('e@example.com'), 'the app last read another plan 40 minutes ago: this one waits for its first reading')
  assert.ok(!(await idle([['e@example.com', { at: now - 30_000 }], ['u@example.com', { at: now - 4 * 60_000 }]])).has('e@example.com'), 'the app has read it since')
  await rm(dir, { recursive: true, force: true })
})

test('a dead saved login the app has read since shows the app\'s reading', async () => {
  const now = Date.parse('2026-11-05T00:00:00Z')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-dead-app-'))
  const readingsPath = path.join(dir, 'login-verdicts.json')
  await writeFile(readingsPath, JSON.stringify({
    'login:dead': {
      at: now - 60_000,
      verdict: { kind: 'unknown', reason: 'sign-in renewal failed 23 time(s) (http400: invalid_grant: Refresh token expired)' },
      lastKnown: { at: now - 18 * 3_600_000, verdict: { kind: 'available', session: { utilization: 0, resetsAt: null }, weekly: { utilization: 29, resetsAt: null } } },
    },
    'desktop:app': { at: now - 120_000, email: 'd@example.com', verdict: { kind: 'available', session: { utilization: 10, resetsAt: null }, weekly: { utilization: 40, resetsAt: null } } },
  }))
  const logins = [{ id: 'dead', source: 'switcher', email: 'd@example.com', oauth: { accessToken: 'acc-d', refreshToken: 'ref-d', subscriptionType: 'max' } }]
  const posts = []
  const fetcher = async (url, options = {}) => { posts.push(JSON.parse(options.body)); return { ok: true, status: 200 } }
  const summary = await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, now })
  assert.equal(posts.length, 1)
  const limits = posts[0].rateLimits.rateLimits
  assert.equal(limits.connection, undefined, 'not signed out')
  assert.equal(limits.secondary.usedPercent, 40)
  assert.equal(posts[0].readAt, now - 120_000)
  assert.equal(summary.results[0].ok, true)
  await rm(dir, { recursive: true, force: true })
})

test('a plan the app just switched to is read live when its saved login is dead', async () => {
  const now = Date.parse('2026-11-30T06:51:00Z')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-live-'))
  const readingsPath = path.join(dir, 'login-verdicts.json')
  const entry = (at) => ({
    'login:dead': { at: now, verdict: { kind: 'unknown', reason: 'http400: invalid_grant' }, lastKnown: { at: now - 30 * 86_400_000, verdict: { weekly: { utilization: 29, resetsAt: null } } } },
    'desktop:old': { at, email: 'd@example.com', verdict: { weekly: { utilization: 100, resetsAt: '2026-11-28T05:00:00Z' } } },
  })
  const logins = [
    { id: 'dead', source: 'switcher', email: 'd@example.com', oauth: { accessToken: 'acc-d', refreshToken: 'ref-d', subscriptionType: 'max' } },
    { id: 'desktop', source: 'desktop', email: null, oauth: { accessToken: 'acc-app', refreshToken: null } },
  ]
  const run = async (at, usageOk = true) => {
    await writeFile(readingsPath, JSON.stringify(entry(at)))
    const posts = []
    const json = (body, ok = true) => ({ ok, status: ok ? 200 : 429, text: async () => JSON.stringify(body) })
    const fetcher = async (url, options = {}) => {
      if (String(url).endsWith('/profile')) return json({ account: { email: 'd@example.com' }, organization: { organization_type: 'claude_max' } })
      if (String(url).endsWith('/usage')) return json({ seven_day: { utilization: 2, resets_at: '2026-12-05T05:00:00Z' } }, usageOk)
      posts.push(JSON.parse(options.body)); return { ok: true, status: 200 }
    }
    await syncClaudeOnce({ config: { syncUrl: 'https://dash.example/api/sync' }, device: {}, fetcher, logins, storePath: '/nonexistent/accounts.json', readingsPath, appConfigPath: '/nonexistent/config.json', now })
    assert.equal(posts.length, 1)
    return posts[0]
  }
  const weekAgo = now - 7 * 86_400_000
  const live = await run(weekAgo)
  assert.equal(live.rateLimits.rateLimits.secondary.usedPercent, 2)
  assert.equal(live.rateLimits.rateLimits.secondary.resetsAt, Date.parse('2026-12-05T05:00:00Z') / 1000)
  assert.equal(live.readAt, undefined)
  assert.equal((await run(now - 60_000)).readAt, now - 60_000, 'the switcher reading is fresh: no second read')
  assert.equal((await run(weekAgo, false)).readAt, weekAgo, 'a refused read keeps the last reading')
  await rm(dir, { recursive: true, force: true })
})

test('the app standing changes on a switch and on the first reading after it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claude-standing-'))
  const readingsPath = path.join(dir, 'r.json')
  const appConfigPath = path.join(dir, 'c.json')
  const write = async (uuid, email, at) => {
    await writeFile(appConfigPath, JSON.stringify({ lastKnownAccountUuid: uuid }))
    await writeFile(readingsPath, JSON.stringify({ 'desktop:x': { at, email, verdict: { weekly: { utilization: 1 } } } }))
    return appStanding({ readingsPath, appConfigPath })
  }
  const before = await write('a', 'a@example.com', 1)
  assert.equal(await write('a', 'a@example.com', 2), before)
  const switched = await write('b', 'a@example.com', 2)
  assert.notEqual(switched, before)
  assert.notEqual(await write('b', 'b@example.com', 3), switched)
  await rm(dir, { recursive: true, force: true })
})
