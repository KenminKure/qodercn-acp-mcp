// SPDX-License-Identifier: GPL-3.0-only
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

export async function connect(root, state, extra = {}, {
  command = process.execPath, args = [resolve('dist/index.js')], versionNegotiation,
} = {}) {
  const client = new Client({ name: 'qodercn-test-client', version: '1.0.0' }, { versionNegotiation })
  const transport = new StdioClientTransport({
    command, args, cwd: root, stderr: 'pipe',
    env: { QODERCN_MCP_ROOT: root, QODERCN_MCP_STATE_DIR: state, ...extra },
  })
  const errors = []
  transport.stderr.on('data', data => errors.push(data.toString()))
  client.onerror = error => errors.push(error.message)
  await client.connect(transport)
  const raw = (name, input = {}, options) =>
    client.callTool({ name: 'qodercn_' + name, arguments: input }, options)
  const call = async (name, input, options) => {
    const res = await raw(name, input, options)
    assert.ok(!res.isError, JSON.stringify(res.content))
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent)
    return res.structuredContent
  }
  return { call, raw, client, errors, close: () => client.close(), pid: transport.pid }
}
