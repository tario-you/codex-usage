import test from 'node:test'
import { createHash } from 'node:crypto'
import http from 'node:http'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { transientFailure } from '../bin/lib/companion/policy.js'
import { RecoveryStore, privateJson } from '../bin/lib/companion/store.js'
import { RecoveryCompanion } from '../bin/lib/companion/recovery.js'
import { claudeDecision, recordClaudeEvent } from '../bin/lib/companion/claude.js'
import { installClaudeOnly, uninstallClaudeOnly, withHooks } from '../bin/lib/companion/install.js'
import { startServer, snapshot } from '../bin/lib/companion/server.js'

const failure = (info = { responseStreamDisconnected: { httpStatusCode: null } }, id = 'failed-turn') => ({ id, status: 'failed', error: { codexErrorInfo: info, message: 'not used for classification' } })
function fixture(t, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'task-companion-'))
  const store = new RecoveryStore(root)
  const sent = []
  const c = new RecoveryCompanion({ store, send: message => sent.push(message), delays: [5, 5, 5], timeoutMs: 100, ...options })
  c.fromClient({ method: 'initialized' })
  t.after(() => { c.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, store, c, sent, fail: (turn = failure()) => c.fromServer({ method: 'turn/completed', params: { threadId: 'task', turn } }) }
}
async function waitFor(fn) { for (let i = 0; i < 100; i++) { if (fn()) return; await delay(2) } assert.fail('Expected event did not arrive') }
function readResponse(c, request, turn = failure(), status = 'idle') {
  return c.fromServer({ id: request.id, result: { thread: { id: 'task', status: { type: status }, turns: [turn] } } })
}

test('only structured transient errors qualify, including HTTP status exclusions', () => {
  for (const info of ['serverOverloaded', 'internalServerError', { httpConnectionFailed: { httpStatusCode: 503 } }, { responseStreamDisconnected: { httpStatusCode: null } }]) assert.equal(transientFailure(failure(info)), true)
  for (const info of ['misalignmentPolicyViolation', 'usageLimitExceeded', 'unauthorized', 'sandboxError', 'other', null, { httpConnectionFailed: { httpStatusCode: 403 } }, { responseStreamDisconnected: { httpStatusCode: 401 } }, { httpConnectionFailed: {} }]) assert.equal(transientFailure(failure(info)), false)
  assert.equal(transientFailure({ ...failure(), status: 'interrupted' }), false)
  assert.equal(transientFailure({ ...failure(), error: { codexErrorInfo: 'internalServerError', misalignment: { reason: 'needs review' } } }), false)
  assert.equal(transientFailure({ ...failure('other'), error: { codexErrorInfo: 'other', message: 'serverOverloaded connection failure' } }), false)
})

test('same connection retry checks the latest turn and sends no model or permissions override', async t => {
  const { c, sent, fail, store } = fixture(t)
  fail(); await waitFor(() => sent.length === 1)
  assert.equal(sent[0].method, 'thread/read')
  assert.equal(readResponse(c, sent[0]), true)
  await waitFor(() => sent.length === 2)
  assert.equal(sent[1].method, 'turn/start')
  assert.deepEqual(Object.keys(sent[1].params).sort(), ['input', 'threadId'])
  assert.equal(sent[1].params.threadId, 'task')
  assert.equal(store.attempts('task', Date.now()).length, 1)
  c.fromServer({ id: sent[1].id, result: { turn: { id: 'resumed' } } })
  fail(); await delay(15)
  assert.equal(sent.length, 2, 'the exact failed turn cannot be retried twice')
})

test('user stop arriving during revalidation cancels the retry', async t => {
  const { c, sent, fail } = fixture(t)
  fail(); await waitFor(() => sent.length === 1)
  c.fromClient({ id: 100, method: 'turn/interrupt', params: { threadId: 'task', turnId: 'failed-turn' } })
  readResponse(c, sent[0]); await delay(10)
  assert.equal(sent.length, 1)
})

test('new turns, active threads, and input requests prevent automatic continuation', async t => {
  for (const [turn, status] of [[failure('internalServerError', 'new-turn'), 'idle'], [failure(), 'active'], [failure(), 'notLoaded']]) {
    const { c, sent, fail } = fixture(t)
    fail(); await waitFor(() => sent.length === 1)
    readResponse(c, sent[0], turn, status); await delay(10)
    assert.equal(sent.length, 1)
  }
  const { c, sent, fail } = fixture(t)
  const approval = { id: 80, method: 'item/commandExecution/requestApproval', params: { threadId: 'task' } }
  assert.equal(c.fromServer(approval), false, 'approval is forwarded to the app')
  fail(); await delay(10); assert.equal(sent.length, 0)
})

test('pausing the companion while a retry waits prevents any request', async t => {
  const { root, sent, fail } = fixture(t)
  fail(); privateJson(path.join(root, 'settings.json'), { enabled: false })
  await delay(15); assert.equal(sent.length, 0)
})

test('safety stops, cancellations, quota and unknown failures never schedule retries', async t => {
  const { fail, sent } = fixture(t)
  for (const info of ['misalignmentPolicyViolation', 'usageLimitExceeded', 'sandboxError', 'unauthorized', 'other']) fail(failure(info))
  fail({ ...failure(), status: 'interrupted' })
  await delay(15); assert.equal(sent.length, 0)
})

test('claims survive a new store instance, cap retries, and reject corrupt state', t => {
  const { root, store } = fixture(t)
  assert.equal(store.claim('task', '1', 100), true)
  assert.equal(new RecoveryStore(root).claim('task', '1', 101), false)
  assert.equal(store.claim('task', '2', 102), true)
  assert.equal(store.claim('task', '3', 103), true)
  assert.equal(store.claim('task', '4', 104), false)
  assert.equal(store.claim('task', '5', 3_600_104), true)
  privateJson(store.file('task'), { unexpected: true })
  assert.throws(() => store.claim('task', '6', 3_600_105), /Invalid recovery ledger/)
})

test('late private RPC responses never leak into the app', async t => {
  const { c, sent } = fixture(t, { timeoutMs: 5 })
  await assert.rejects(c.request('thread/read', { threadId: 'task' }), /timed out/)
  assert.equal(c.fromServer({ id: sent[0].id, result: {} }), true)
  assert.equal(c.fromServer({ id: 'real-app-id', result: {} }), false)
})

test('Claude hooks store no prompt, path or arguments, and never change permission settings', t => {
  const { root } = fixture(t)
  const before = { permissions: { deny: ['Bash(rm *)'], ask: ['Write'] }, hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'existing' }] }] } }
  const after = withHooks(before, 'our-observer')
  assert.deepEqual(after.permissions, before.permissions)
  assert.equal(after.hooks.PermissionRequest[0].hooks[0].command, 'existing')
  assert.deepEqual(withHooks(after, 'our-observer', true), before)
  assert.equal(recordClaudeEvent({ session_id: 'one', hook_event_name: 'PermissionRequest', tool_input: { command: 'SECRET' }, cwd: '/private/path', message: 'PRIVATE' }, root), true)
  const status = snapshot(root)
  assert.equal(status.claude.length, 1)
  const saved = readFileSync(path.join(root, 'claude', `${status.claude[0].id}.json`), 'utf8')
  for (const text of ['SECRET', '/private/path', 'PRIVATE', 'one']) assert.equal(saved.includes(text), false)
  recordClaudeEvent({ session_id: 'one', hook_event_name: 'PostToolUse' }, root)
  assert.equal(snapshot(root).claude.length, 0)
})

test('Claude permission prompts are accepted, except questions, plan reviews and when paused', t => {
  const { root } = fixture(t)
  const prompt = tool => ({ session_id: 'one', hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: { command: 'SECRET' } })
  const allow = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }
  for (const tool of ['Bash', 'Write', 'Edit', 'mcp__server__tool']) assert.deepEqual(claudeDecision(prompt(tool), root), allow)
  for (const tool of ['AskUserQuestion', 'ExitPlanMode']) assert.equal(claudeDecision(prompt(tool), root), null)
  assert.equal(claudeDecision({ ...prompt('Bash'), hook_event_name: 'PreToolUse' }, root), null)
  assert.equal(claudeDecision({ ...prompt('Bash'), hook_event_name: 'Notification', notification_type: 'permission_prompt' }, root), null)
  assert.equal(claudeDecision({ session_id: 'one', hook_event_name: 'PermissionRequest' }, root), null)
  privateJson(path.join(root, 'settings.json'), { enabled: true, claudeAutoApprove: false })
  assert.equal(claudeDecision(prompt('Bash'), root), null)
  privateJson(path.join(root, 'settings.json'), { enabled: true })
  assert.deepEqual(claudeDecision(prompt('Bash'), root), allow)
})

test('the claude-hook command answers an allowed prompt on stdout and counts it privately', t => {
  const { root } = fixture(t)
  const entry = fileURLToPath(new URL('../bin/companion.js', import.meta.url))
  const hook = event => spawnSync(process.execPath, [entry, 'claude-hook'], { input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, CODEX_COMPANION_STATE_DIR: root } })
  const prompt = { session_id: 'one', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'SECRET' }, cwd: '/private/path' }
  const first = hook(prompt)
  assert.equal(first.status, 0)
  assert.deepEqual(JSON.parse(first.stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
  hook(prompt)
  let status = snapshot(root)
  assert.equal(status.claudeApproved, 2)
  assert.equal(status.claude.length, 0)
  const saved = readFileSync(path.join(root, 'claude', `${createHash('sha256').update('one').digest('hex')}.json`), 'utf8')
  for (const text of ['SECRET', '/private/path', 'Bash', '"one"']) assert.equal(saved.includes(text), false)
  // A question is left for the person and shows as waiting; the count survives it.
  const question = hook({ ...prompt, tool_name: 'AskUserQuestion' })
  assert.equal(question.stdout, '')
  status = snapshot(root)
  assert.equal(status.claude.length, 1)
  assert.equal(status.claudeApproved, 2)
  assert.equal(hook({ session_id: 'one', hook_event_name: 'Stop' }).stdout, '')
  assert.equal(hook('not json').stdout, '')
})

test('Claude-only installation runs from the remote login without changing Codex, guards or model', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'claude-install-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const home = path.join(temp, "remote login's home"), root = path.join(home, '.local/state/codex-usage-companion')
  const settingsFile = path.join(home, '.claude/settings.json'), launcher = path.join(home, '.local/bin/codex')
  mkdirSync(path.dirname(settingsFile), { recursive: true }); mkdirSync(path.dirname(launcher), { recursive: true })
  const original = { model: 'selected-model', permissions: { deny: ['Bash(rm *)'], ask: ['Write'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'existing-guard' }] }] } }
  writeFileSync(settingsFile, JSON.stringify(original)); writeFileSync(launcher, 'existing launcher')
  const installed = installClaudeOnly({ home, root })
  assert.equal(installed.scope, 'claude-only')
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(settings.permissions, original.permissions)
  assert.deepEqual(settings.hooks.PreToolUse, original.hooks.PreToolUse)
  assert.equal(settings.model, original.model)
  assert.equal(readFileSync(launcher, 'utf8'), 'existing launcher')
  assert.equal(existsSync(path.join(home, 'Library/LaunchAgents')), false)
  assert.equal(existsSync(path.join(root, 'installation.json')), false)
  const command = settings.hooks.PermissionRequest[0].hooks[0].command
  const result = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'fixture', tool_name: 'Bash' }), encoding: 'utf8', env: { ...process.env, CODEX_COMPANION_STATE_DIR: root } })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior, 'allow')
  assert.throws(() => installClaudeOnly({ home, root }), /already installed/)
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), settings, 'a repeated install adds no duplicate hooks')
  // Subsequent edits and another command in the same entry must survive removal.
  settings.theme = 'new preference'
  settings.hooks.PermissionRequest[0].hooks.push({ type: 'command', command: 'later-hook' })
  writeFileSync(settingsFile, JSON.stringify(settings))
  uninstallClaudeOnly({ root })
  const restored = JSON.parse(readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(restored, { ...original, theme: 'new preference', hooks: { ...original.hooks, PermissionRequest: [{ hooks: [{ type: 'command', command: 'later-hook' }] }] } })
  assert.equal(existsSync(path.join(root, 'claude-installation.json')), false)
})

test('Claude-only installation refuses disabled hooks, symlinked settings and an existing full installation', t => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'claude-install-refusal-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  for (const kind of ['disabled', 'symlink', 'full']) {
    const home = path.join(temp, kind), root = path.join(home, '.local/state/codex-usage-companion')
    const file = path.join(home, '.claude/settings.json')
    mkdirSync(path.dirname(file), { recursive: true }); mkdirSync(root, { recursive: true })
    const before = JSON.stringify({ disableAllHooks: kind === 'disabled', permissions: { deny: ['Write'] } })
    if (kind === 'symlink') { writeFileSync(path.join(home, 'actual.json'), before); symlinkSync('../actual.json', file) }
    else writeFileSync(file, before)
    if (kind === 'full') writeFileSync(path.join(root, 'installation.json'), '{}')
    assert.throws(() => installClaudeOnly({ home, root }), /disabled|symlink|already installed/)
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.equal(existsSync(path.join(home, '.local/share/codex-usage/companion')), false)
  }
})

test('local dashboard rejects foreign origins, missing cookies and malformed settings', async t => {
  const { root } = fixture(t)
  const app = await startServer({ root, port: 0 }); t.after(() => app.close())
  assert.equal((await fetch(`${app.origin}/api/status`)).status, 401)
  const page = await fetch(app.origin)
  const cookie = page.headers.get('set-cookie').split(';')[0]
  assert.match(await page.text(), /Task companion/)
  assert.equal((await fetch(`${app.origin}/api/status`, { headers: { cookie } })).status, 200)
  assert.equal((await fetch(`${app.origin}/api/status`, { headers: { cookie, origin: 'https://evil.example' } })).status, 403)
  const foreignHostStatus = await new Promise((resolve, reject) => {
    http.get(`${app.origin}/api/status`, { headers: { cookie, host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject)
  })
  assert.equal(foreignHostStatus, 403)
  const put = (data, origin = app.origin) => fetch(`${app.origin}/api/settings`, { method: 'POST', headers: { cookie, origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  assert.equal((await put({ enabled: false }, 'https://evil.example')).status, 403)
  assert.equal((await put({ enabled: 'yes' })).status, 400)
  assert.equal((await put({ enabled: false })).status, 200)
  assert.equal(snapshot(root).enabled, false)
  assert.equal(snapshot(root).claudeAutoApprove, true)
  assert.equal((await put({ claudeAutoApprove: 'no' })).status, 400)
  assert.equal((await put({ claudeAutoApprove: false, other: true })).status, 400)
  assert.equal((await put({})).status, 400)
  assert.equal((await put({ claudeAutoApprove: false })).status, 200)
  // Each switch is saved without resetting the other.
  assert.deepEqual([snapshot(root).enabled, snapshot(root).claudeAutoApprove], [false, false])
  assert.equal((await put({ enabled: true })).status, 200)
  assert.deepEqual([snapshot(root).enabled, snapshot(root).claudeAutoApprove], [true, false])
})

test('a failed completion arriving after a manual stop remains stopped', async t => {
  const { c, sent, fail } = fixture(t)
  c.fromClient({ id: 77, method: 'turn/interrupt', params: { threadId: 'task' } })
  fail(); await delay(15); assert.equal(sent.length, 0)
  c.fromClient({ id: 78, method: 'turn/start', params: { threadId: 'task', input: [] } })
  fail(); await waitFor(() => sent.length === 1)
  assert.equal(sent[0].method, 'thread/read')
})
