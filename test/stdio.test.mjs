// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, existsSync, symlinkSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from './client.mjs'

async function setup(t, extra = {}) {
  mkdirSync('.tmp', { recursive: true })
  const dir = mkdtempSync(resolve('.tmp/test-'))
  const root = join(dir, 'workspace with spaces')
  const state = join(dir, 'state')
  const traceFile = join(dir, 'trace')
  mkdirSync(root)
  const connections = []
  const open = async (env = {}, options) => {
    const conn = await connect(root, state, {
      QODERCN_MCP_BIN: resolve('test/fake-acp.mjs'), TRACE: traceFile, ...extra, ...env,
    }, options)
    connections.push(conn)
    return conn
  }
  t.after(async () => {
    for (const conn of connections) await conn.close()
    rmSync(dir, { recursive: true, force: true })
    for (const conn of connections) assert.doesNotMatch(conn.errors.join(''), /PRIVATE_|Invalid message|SyntaxError/)
  })
  const trace = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const conn = await open()
  const fire = (prompt, options = {}) => conn.call('fire', { directory: root, prompt, ...options })
  const wait = job => conn.call('wait', { jobId: job.jobId, timeoutSeconds: 10 })
  return { ...conn, root, state, trace, open, fire, wait }
}

async function until(call, jobId, status) {
  for (let i = 0; i < 100; i++) {
    const row = await call('check', { jobId, detailed: true })
    if (row.status === status) return row
    await delay(50)
  }
  assert.fail('Timed out waiting for ' + status)
}

async function failure(c, tool, args, code) {
  const res = await c.raw(tool, args)
  assert.ok(res.isError)
  assert.equal(res.structuredContent.error.code, code)
}

test('stdio tools, dynamic model discovery, prompt privacy, compact output and detailed pagination', async t => {
  const c = await setup(t)
  const names = (await c.client.listTools()).tools.map(tool => tool.name)
  assert.equal(names.length, 8)
  const params = { directory: c.root, model: 'CN-Example', reasoningEffort: 'low', contextWindow: 200000 }
  const probe = await c.call('list_models', params)
  assert.equal(probe.models[0].name, params.model)
  assert.equal(probe.runtime.reported.reasoningEffort, 'low')
  assert.equal(probe.runtime.reported.contextWindow, null)
  assert.equal(probe.runtime.backend, null)
  assert.ok(!c.trace().some(r => r.method === 'session/prompt'))
  const job = await c.fire('PRIVATE_PROMPT', params)
  assert.equal(job.status, 'accepted')
  assert.equal(job.sessionId, undefined)
  const final = await c.wait(job)
  assert.equal(final.status, 'completed')
  assert.equal(final.text, 'AB')
  assert.equal(final.progress.used, 15)
  assert.equal(final.runtime.sent.contextWindow, 200000)
  const { jobId } = job
  assert.equal((await c.call('check', { jobId })).text, undefined)
  const page = await c.call('check', { jobId, detailed: true, limit: 1 })
  assert.equal(page.text, 'A')
  assert.equal(page.nextOffset, 1)
  assert.equal((await c.call('check', { jobId, detailed: true, offset: 1 })).text, 'B')
  const args = c.trace()[0].args
  assert.deepEqual(args, ['--acp', '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--permission-mode', 'dont_ask',
    '--model', 'CN-Example', '--reasoning-effort', 'low', '--context-window', '200000'])
  const file = join(c.state, 'jobs.sqlite')
  assert.doesNotMatch(readFileSync(file, 'utf8') + JSON.stringify(c.trace()), /PRIVATE_|WRONG_SESSION/)
  assert.equal(statSync(file).mode & 0o077, 0)
})

test('slow initialization does not block receipt or cancellation and no prompt is sent', async t => {
  const c = await setup(t, { SLOW_SETUP: '1' })
  const job = await c.fire('hello')
  assert.equal(job.status, 'accepted')
  for (let i = 0; !c.trace().length && i < 40; i++) await delay(30)
  const status = await c.call('wait', { jobId: job.jobId, timeoutSeconds: 0.03 })
  assert.equal(status.status, 'accepted')
  assert.ok(status.timedOut)
  const stopped = await c.call('cancel', { jobId: job.jobId })
  assert.equal(stopped.status, 'cancelled')
  assert.ok(!c.trace().some(r => r.method === 'session/prompt'))
})

test('concurrent turns survive observation timeout, explicit observer abort and MCP restart', async t => {
  const c = await setup(t)
  const a = await c.fire('slow', { requestId: 'first' })
  const b = await c.fire('slow')
  const [one, two] = await Promise.all([until(c.call, a.jobId, 'running'), until(c.call, b.jobId, 'running')])
  assert.notEqual(one.sessionId, two.sessionId)
  await failure(c, 'reply', { sessionId: one.sessionId, prompt: 'busy' }, 'SESSION_BUSY')
  assert.equal((await c.call('wait', { jobId: a.jobId, timeoutSeconds: 0 })).timedOut, true)
  const controller = new AbortController()
  const observer = c.raw('wait', { jobId: b.jobId }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(observer)
  await c.close()
  const other = await c.open()
  assert.equal((await other.call('jobs')).jobs.length, 2)
  const duplicate = await other.call('fire', { directory: c.root, requestId: 'first', prompt: 'slow' })
  assert.equal(duplicate.jobId, a.jobId)
  assert.equal(duplicate.duplicate, true)
  const results = await Promise.all([a,b].map(job => other.call('wait', { jobId: job.jobId })))
  assert.deepEqual(results.map(r => r.text), ['AB','AB'])
  assert.equal(c.trace().filter(r => r.method === 'session/prompt').length, 2)
  assert.ok(!c.trace().some(r => r.method === 'session/cancel'))
})

test('idempotence and session exclusion hold across two MCP processes. Load history is discarded', async t => {
  const c = await setup(t)
  const other = await c.open()
  const fire = { requestId: 'key', directory: c.root, prompt: 'ok', access: 'read' }
  const receipts = await Promise.all([c, other].map(conn => conn.call('fire', fire)))
  assert.equal(receipts[0].jobId, receipts[1].jobId)
  await failure(c, 'fire', { ...fire, prompt: 'different' }, 'REQUEST_CONFLICT')
  const first = await c.wait(receipts[0])
  const args = { sessionId: first.sessionId, prompt: 'slow' }
  const attempts = await Promise.all([c.raw('reply', args), other.raw('reply', args)])
  assert.equal(attempts.filter(r => r.isError).length, 1)
  const second = await c.wait(attempts.find(r => !r.isError).structuredContent)
  assert.equal(second.text, 'AB')
  assert.equal(second.access, 'read')
  assert.equal(second.parentJobId, first.jobId)
  assert.equal(second.turn, 2)
  assert.equal(second.sessionId, first.sessionId)
  assert.ok(c.trace().some(r => r.method === 'session/load'))
  assert.equal(c.trace().filter(r => r.method === 'session/prompt').length, 2)
})

for (const [prompt, expected] of [['cancel','cancelled'], ['race','completed'], ['ignore','unknown']]) {
  test('cancellation outcome follows original prompt: ' + prompt, async t => {
    const c = await setup(t)
    const { jobId } = await c.fire(prompt)
    await until(c.call, jobId, 'running')
    const row = await c.call('cancel', { jobId })
    assert.equal(row.status, expected)
    assert.equal((await c.call('cancel', { jobId })).status, expected)
    assert.equal(c.trace().filter(r => r.method === 'session/cancel').length, 1)
    if (expected === 'unknown') assert.equal(row.error.code, 'CANCEL_UNCONFIRMED')
    assert.throws(() => process.kill(c.trace()[0].pid, 0))
  })
}

test('only explicit, scoped, single-use permission can grant a simulated edit', async t => {
  const c = await setup(t)
  const file = join(c.root, 'example.txt')
  for (const decision of ['reject_once', 'allow_once']) {
    const job = await c.fire('edit', { access: 'edit' })
    const pending = await c.wait(job)
    assert.equal(pending.status, 'input_required')
    assert.deepEqual(pending.pending[0].paths, ['example.txt'])
    const args = { jobId: job.jobId, permissionId: pending.pending[0].permissionId, decision }
    await c.call('permission', args)
    await failure(c, 'permission', args, 'NO_PERMISSION')
    const done = await c.wait(job)
    assert.equal(done.status, 'completed')
    assert.equal(existsSync(file), decision === 'allow_once')
  }
  assert.equal(readFileSync(file, 'utf8'), 'approved')
})

test('cancelling a turn answers all pending permission requests with cancelled', async t => {
  const c = await setup(t)
  const job = await c.fire('multi', { access: 'edit' })
  const input = await c.wait(job)
  assert.equal(input.pending.length, 2)
  const row = await c.call('cancel', { jobId: job.jobId })
  assert.equal(row.status, 'cancelled')
  assert.equal(c.trace().filter(r => r.method === 'session/cancel').length, 1)
  assert.deepEqual(c.trace().filter(r => r.choice).map(r => r.choice), ['cancelled', 'cancelled'])
})

test('read and edit restrictions, traversal, symlinks, conflicting inputs and terminal requests', async t => {
  const c = await setup(t)
  symlinkSync(c.state, join(c.root, 'link'))
  writeFileSync(join(c.root, 'example.txt'), 'untouched')
  await failure(c, 'fire', { directory: '../', prompt: 'ok' }, 'INVALID_DIRECTORY')
  await failure(c, 'fire', { directory: join(c.root, 'link'), prompt: 'ok' }, 'OUTSIDE_ROOT')
  const checks = [['edit','none'],['edit','read'],['outside','edit'],['symlink','edit'],['execute','edit'],['unsafe','edit']]
  for (const [task,access] of checks) {
    const final = await c.wait(await c.fire(task, { access }))
    assert.equal(final.text, 'Ano', task)
    assert.equal(final.progress.denied, 1)
  }
  const readable = await c.fire('read', { access: 'read' })
  const input = await c.wait(readable)
  assert.equal(input.pending[0].kind, 'read')
  await c.call('permission', { jobId: readable.jobId, permissionId: input.pending[0].permissionId, decision: 'allow_once' })
  assert.equal((await c.wait(readable)).text, 'Ayes')
  assert.equal(readFileSync(join(c.root, 'example.txt'), 'utf8'), 'untouched')
  const restricted = await c.open({ QODERCN_MCP_MAX_ACCESS: 'read' })
  await failure(restricted, 'fire', { directory: c.root, prompt: 'ok', access: 'edit' }, 'ACCESS_DENIED')
})

test('CLI crash after dispatch is unknown and never automatically repeated', async t => {
  const c = await setup(t)
  const job = await c.fire('crash', { requestId: 'retry' })
  const row = await c.wait(job)
  assert.equal(row.status, 'unknown')
  await failure(c, 'reply', { sessionId: row.sessionId, prompt: 'continue' }, 'SESSION_UNKNOWN')
  assert.equal((await c.fire('crash', { requestId: 'retry' })).jobId, job.jobId)
  assert.equal(c.trace().filter(r => r.method === 'session/prompt').length, 1)
})

for (const [name, env, params, code] of [
  ['login', { NO_LOGIN: '1' }, {}, 'AUTH_REQUIRED'],
  ['wrong edition', { AGENT: 'qoder-cli' }, {}, 'WRONG_AGENT'],
  ['model fallback', {}, { model: 'other' }, 'MODEL_MISMATCH'],
  ['unknown effort', {}, { reasoningEffort: 'ultra' }, 'EFFORT_UNAVAILABLE'],
  ['missing CLI', { QODERCN_MCP_BIN: resolve('.tmp/does-not-exist') }, {}, 'START_FAILED'],
]) {
  test('fail closed before dispatch: ' + name, async t => {
    const c = await setup(t, env)
    const row = await c.wait(await c.fire('test', params))
    assert.equal(row.status, 'failed')
    assert.equal(row.error.code, code)
    if (code === 'MODEL_MISMATCH') {
      assert.equal(row.runtime.reported.model, 'CN-Example')
      assert.equal(row.runtime.sent.model, 'other')
    }
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE_/)
    assert.ok(!c.trace().some(r => r.method === 'session/prompt'))
  })
}

test('incomplete and large outputs are distinguished from a complete, untruncated reply', async t => {
  const c = await setup(t)
  const refusal = await c.wait(await c.fire('refusal'))
  assert.equal(refusal.status, 'failed')
  assert.equal(refusal.stopReason, 'refusal')
  const long = await c.wait(await c.fire('long'))
  assert.equal(long.progress.truncated, true)
  assert.equal(long.nextOffset, 16384)
  assert.equal(long.progress.textLength, 262144)
})

test('progress merges plan totals and partial tool events, retaining only scoped completed edit paths', async t => {
  const c = await setup(t)
  const job = await c.fire('patches', { access: 'edit' })
  const done = await c.wait(job)
  assert.deepEqual(done.editedPaths, ['seen.txt'])
  assert.deepEqual(done.progress.lastTool, { kind: 'edit', status: 'completed' })
  assert.deepEqual(done.progress.plan, { completed: 1, total: 2 })
  assert.equal(done.progress.toolCalls, 2)
  assert.equal(done.progress.editedFileCount, 1)
  assert.doesNotMatch(JSON.stringify(done), /PRIVATE_/)
})

test('a path changed to a symlink while waiting cannot be approved', async t => {
  const c = await setup(t)
  const job = await c.fire('edit', { access: 'edit' })
  const pending = await c.wait(job)
  const target = join(c.state, 'outside')
  symlinkSync(target, join(c.root, 'example.txt'))
  await c.call('permission', { jobId: job.jobId, permissionId: pending.pending[0].permissionId, decision: 'allow_once' })
  assert.equal((await c.wait(job)).text, 'Ano')
  assert.equal(existsSync(target), false)
})

test('abrupt worker loss while approval is pending leaves an unknown job, isolated from other roots', async t => {
  const c = await setup(t)
  const job = await c.fire('edit', { access: 'edit', requestId: 'abrupt' })
  const pending = await c.wait(job)
  const otherRoot = join(c.root, 'nested')
  mkdirSync(otherRoot)
  const isolated = await c.open({ QODERCN_MCP_ROOT: otherRoot })
  assert.equal((await isolated.call('jobs')).jobs.length, 0)
  await failure(isolated, 'check', { jobId: job.jobId }, 'NO_JOB')
  await failure(isolated, 'reply', { sessionId: pending.sessionId, prompt: 'continue' }, 'NO_SESSION')
  assert.equal(pending.status, 'input_required')
  process.kill(c.trace()[0].owner, 'SIGKILL')
  const lost = await until(c.call, job.jobId, 'unknown')
  assert.equal(lost.error.code, 'WORKER_LOST')
  assert.deepEqual(lost.pending, [])
  assert.equal((await c.fire('edit', { access: 'edit', requestId: 'abrupt' })).jobId, job.jobId)
  assert.ok(!existsSync(join(c.root, 'example.txt')))
})

test('approval can be answered after client exit without creating a new job', async t => {
  const c = await setup(t)
  const job = await c.fire('edit', { access: 'edit' })
  const pending = await c.wait(job)
  await c.close()
  const next = await c.open()
  const restored = await next.call('check', { jobId: job.jobId })
  assert.deepEqual(restored.pending, pending.pending)
  await next.call('permission', { jobId: job.jobId, permissionId: restored.pending[0].permissionId, decision: 'reject_once' })
  assert.equal((await next.call('wait', { jobId: job.jobId })).text, 'Ano')
})

test('server guidance is identical on initialize and server/discover, without client configuration', async t => {
  const c = await setup(t)
  const modern = await c.open({ QODERCN_MCP_MAX_ACCESS: 'read' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
  assert.equal(modern.client.getProtocolEra(), 'modern')
  const instructions = modern.client.getInstructions()
  assert.ok(instructions?.trim(), 'missing server instructions')
  assert.equal((await modern.client.discover()).instructions, instructions)
  assert.equal(c.client.getInstructions(), instructions)
  const { tools } = await modern.client.listTools()
  for (const { name } of tools) assert.ok(instructions.includes(name), name)
  for (const field of ['requestId', 'jobId', 'sessionId', 'timedOut', 'input_required', 'unknown']) {
    assert.ok(instructions.includes(field), field)
  }
  const metadata = JSON.stringify({ instructions, tools })
  for (const local of [process.cwd(), c.root, c.state, process.env.HOME]) {
    if (local && local.length > 1) assert.ok(!metadata.includes(local), 'leaked local configuration')
  }
  assert.deepEqual(c.trace(), [], 'reading instructions must not launch the agent')
})

test('tool descriptions and input hints also work when a host omits server instructions', async t => {
  const c = await setup(t)
  const { tools } = await c.client.listTools()
  for (const { name, description, inputSchema } of tools) {
    assert.ok(description?.trim(), name)
    for (const [key, prop] of Object.entries(inputSchema.properties)) {
      assert.ok(prop.description?.trim(), name + '.' + key)
    }
  }
  const descriptions = Object.fromEntries(tools.map(tool => [tool.name, tool.description]))
  assert.match(descriptions.qodercn_fire, /jobId/)
  assert.match(descriptions.qodercn_wait, /timedOut/)
  assert.match(descriptions.qodercn_check, /nextOffset/)
  assert.match(descriptions.qodercn_permission, /pending/)
  assert.match(descriptions.qodercn_reply, /sessionId/)
})

test('version 2025-11-25 stdio handshake, tools and stdout framing', async t => {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const c = await setup(t)
  const child = spawn(process.execPath, [resolve('dist/index.js')], {
    cwd: c.root, env: { ...process.env, QODERCN_MCP_STATE_DIR: c.state, QODERCN_MCP_BIN: resolve('test/fake-acp.mjs') },
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const rpc = (method, params = {}, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
  const receive = async () => JSON.parse((await lines.next()).value)
  rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1' }, capabilities: {} }, 1)
  const init = (await receive()).result
  assert.equal(init.protocolVersion, '2025-11-25')
  assert.ok(init.instructions?.trim())
  assert.equal(init.instructions, c.client.getInstructions())
  rpc('notifications/initialized')
  rpc('tools/list', {}, 2)
  assert.equal((await receive()).result.tools.length, 8)
  rpc('tools/call', { name: 'qodercn_jobs', arguments: {} }, 3)
  assert.deepEqual((await receive()).result.structuredContent.jobs, [])
  child.stdin.end()
  assert.equal((await lines.next()).done, true)
})

test('expired jobs are unavailable and purged without affecting active or recent jobs', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const c = await setup(t)
  const first = await c.wait(await c.fire('first', { requestId: 'old' }))
  const recent = await c.wait(await c.fire('next'))
  const db = new DatabaseSync(join(c.state, 'jobs.sqlite'))
  try {
    db.prepare("UPDATE jobs SET data=json_set(data,'$.endedAt',?) WHERE id=?")
      .run(Date.now() - 25 * 3600000, first.jobId)
    await failure(c, 'check', { jobId: first.jobId }, 'NO_JOB')
    const remaining = (await c.call('jobs')).jobs
    assert.deepEqual(remaining.map(j => j.jobId), [recent.jobId])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1)
    await failure(c, 'reply', { sessionId: first.sessionId, prompt: 'expired' }, 'NO_SESSION')
  } finally {
    db.close()
  }
})

test('invalid or escalated submissions fail validation before creating a job', async t => {
  const c = await setup(t)
  for (const input of [
    { prompt: '  /init' }, { prompt: '   ' }, { model: '--acp' }, { contextWindow: -1 },
    { access: 'bypass_permissions' }, { tools: ['Bash'] }, { permissionMode: 'auto' },
  ]) {
    const invalid = await c.raw('fire', { directory: c.root, prompt: 'hello', ...input }).catch(e => ({ isError: !!e }))
    assert.ok(invalid.isError)
  }
  assert.deepEqual((await c.call('jobs')).jobs, [])
  assert.equal(c.trace().length, 0)
})
