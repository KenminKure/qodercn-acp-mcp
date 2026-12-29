import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { connect } from './client.mjs'

mkdirSync('.tmp', { recursive: true })
const dest = mkdtempSync(resolve('.tmp/package-'))
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
})

try {
  const manifest = JSON.parse(readFileSync('package.json'))
  const expected = [...manifest.files, 'package.json'].sort()
  const [preview] = JSON.parse(npm(['pack', '--dry-run', '--json', '--silent']))
  assert.deepEqual(preview.files.map(f => f.path).sort(), expected)
  const [packed] = JSON.parse(npm(['pack', '--pack-destination', dest, '--json', '--silent']))
  assert.deepEqual(packed.files.map(f => f.path).sort(), expected)
  writeFileSync(join(dest, 'package.json'), '{"private":true}')
  npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', './' + packed.filename], dest)
  const root = join(dest, 'workspace')
  mkdirSync(root)
  const installed = join(dest, 'node_modules', manifest.name)
  for (const file of expected) {
    const content = readFileSync(join(installed, file), 'utf8')
    assert.doesNotMatch(content, /\/Users\/|\/home\/|PRIVATE_CREDENTIAL|PRIVATE_PROMPT/)
    assert.ok(!content.includes(process.cwd()))
  }
  const bin = join(dest, 'node_modules', '.bin', manifest.name)
  const c = await connect(root, join(dest, 'state'), {
    QODERCN_MCP_BIN: resolve('test/fake-acp.mjs'), TRACE: join(dest, 'trace'),
  }, bin, [])
  try {
    assert.equal((await c.client.listTools()).tools.length, 8)
    const { jobId } = await c.call('fire', { directory: root, prompt: 'installed' })
    const result = await c.call('wait', { jobId, timeoutSeconds: 10 })
    assert.equal(result.text, 'AB')
    assert.equal(result.status, 'completed')
  } finally {
    await c.close()
  }
  console.log('Verified dry-run, tarball, temporary install and installed MCP bin:', expected.join(', '))
} finally {
  rmSync(dest, { recursive: true, force: true })
}
