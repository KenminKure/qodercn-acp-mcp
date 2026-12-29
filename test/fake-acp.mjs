#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = name => args[args.indexOf(name) + 1]
const mode = arg('--permission-mode') === 'dont_ask' ? 'dontAsk' : 'default'
const record = event => appendFileSync(process.env.TRACE, JSON.stringify({ pid: process.pid, ...event }) + '\n')
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const message = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const update = (update, sessionId = sid) => send({ method: 'session/update', params: { sessionId, update } })
let sid, turn, task, count = 0
let effort = 'medium'
const config = () => [
  { type: 'select', id: 'model', currentValue: 'fake1', options: [
    { group: 'models', name: 'New', options: [{ value: 'fake1', name: 'CN-Example' }] },
  ] },
  { type: 'select', id: 'dynamic_effort', category: 'thought_level', currentValue: effort,
    options: ['low', 'medium'].map(value => ({ value, name: value })) },
  { type: 'select', id: 'mode', currentValue: mode, options: [] },
]
function finish(stopReason = 'end_turn') {
  if (turn !== undefined) send({ id: turn, result: { stopReason } })
  turn = undefined
}
function request(kind, path, extra = {}) {
  count++
  send({ id: 'p' + count, method: 'session/request_permission', params: {
    sessionId: sid,
    toolCall: { toolCallId: String(count), kind, title: 'PRIVATE_TITLE', locations: [{ path }], ...extra },
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Deny', kind: 'reject_once' },
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
    ],
  } })
}
record({ args, owner: process.ppid })
console.error('PRIVATE_CLI_STDERR')
const io = createInterface({ input: process.stdin })
io.on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  const reply = data => send({ id, result: data })
  if (method) record({ method })
  switch (method) {
    case 'initialize':
      if (process.env.SLOW_SETUP) return setTimeout(() => reply({}), 2500)
      return reply({
        agentInfo: { name: process.env.AGENT ?? 'qoder-cli-cn', version: 'test' }, protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      })
    case 'session/load':
    case 'session/new':
      if (process.env.NO_LOGIN) return send({ id, error: { code: -32000, message: 'PRIVATE_CREDENTIAL' } })
      if (params.cwd !== process.cwd() || params.mcpServers.length) return process.exit(2)
      sid = params.sessionId ?? randomUUID()
      if (params.sessionId) message('PAST_TURN')
      return reply({ sessionId: sid, configOptions: config(), modes: { currentModeId: mode } })
    case 'session/set_config_option':
      if (params.configId !== 'dynamic_effort') return process.exit(3)
      effort = params.value
      return reply({ configOptions: config() })
    case 'session/prompt': {
      turn = id
      task = params.prompt[0].text
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THOUGHT' } })
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: task } })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG_SESSION' } }, 'other')
      update({ sessionUpdate: 'tool_call', kind: 'read', toolCallId: '1', title: 'PRIVATE_TITLE', rawInput: task })
      update({ sessionUpdate: 'usage_update', used: 15, size: 200000 })
      message('A')
      switch (task) {
        case 'slow': return setTimeout(() => { message('B'); finish() }, 1300)
        case 'cancel': case 'race': case 'ignore':
          setTimeout(() => finish(), 15000)
          return
        case 'crash': return process.exit(44)
        case 'refusal': return finish('refusal')
        case 'patches':
          update({ sessionUpdate: 'plan', entries: [
            { status: 'completed', priority: 'medium', content: 'PRIVATE_PLAN' },
            { status: 'in_progress', priority: 'high', content: 'PRIVATE_PLAN' },
          ] })
          update({ sessionUpdate: 'tool_call', kind: 'edit', toolCallId: '2', title: 'edit', status: 'pending' })
          update({ sessionUpdate: 'tool_call_update', toolCallId: '2', locations: [
            { path: 'seen.txt' }, { path: '../untrusted' }, { path: '.env' },
          ] })
          update({ sessionUpdate: 'tool_call_update', toolCallId: '2', status: 'completed' })
          update({ sessionUpdate: 'tool_call_update', toolCallId: '2', rawOutput: 'PRIVATE_RAW' })
          return finish()
        case 'edit': return request('edit', 'example.txt')
        case 'read': return request('read', 'example.txt')
        case 'outside': return request('edit', '../escape')
        case 'symlink': return request('edit', 'link/escape')
        case 'unsafe': return request('edit', 'example.txt', { rawInput: { file_path: '../wrong' } })
        case 'execute': return request('execute', 'example.txt')
        case 'multi':
          request('edit', 'a.txt')
          return request('edit', 'b.txt')
        case 'long': message('x'.repeat(270000)); return finish()
        default: message('B'); return finish()
      }
    }
    case 'session/cancel':
      if (task === 'ignore') { process.on('SIGTERM', () => {}); return }
      if (count > 0) return
      return finish(task === 'race' ? 'end_turn' : 'cancelled')
    case 'session/close': return reply({})
    default:
      if (result?.outcome) {
        const choice = result.outcome.optionId ?? result.outcome.outcome
        record({ choice })
        if (choice === 'yes' && task === 'edit') writeFileSync(join(process.cwd(), 'example.txt'), 'approved')
        message(choice)
        if (--count === 0) finish(choice === 'cancelled' ? 'cancelled' : 'end_turn')
      }
  }
})
