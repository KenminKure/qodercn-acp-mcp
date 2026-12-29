// SPDX-License-Identifier: GPL-3.0-only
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
  const lock = JSON.parse(readFileSync('package-lock.json'))
  assert.equal(manifest.license, 'GPL-3.0-only')
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(lock.packages[''].license, manifest.license)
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
  const installedManifest = JSON.parse(readFileSync(join(installed, 'package.json')))
  assert.equal(installedManifest.license, manifest.license)
  assert.deepEqual(readFileSync(join(installed, 'LICENSE')), readFileSync('LICENSE'))
  for (const file of expected) {
    const content = readFileSync(join(installed, file), 'utf8')
    assert.doesNotMatch(content, /\/Users\/|\/home\/|PRIVATE_CREDENTIAL|PRIVATE_PROMPT/)
    assert.ok(!content.includes(process.cwd()))
  }
  // Recompile the shipped sources, using the repository's locked toolchain.
  const rebuilt = join(dest, 'rebuilt')
  execFileSync(process.execPath, [
    resolve('node_modules/typescript/bin/tsc'), '-p', join(installed, 'tsconfig.json'), '--outDir', rebuilt,
  ], { stdio: 'inherit' })
  for (const file of expected.filter(file => file.startsWith('dist/'))) {
    const relative = file.slice('dist/'.length)
    const source = 'src/' + relative.replace(/\.js$/, '.ts')
    assert.deepEqual(readFileSync(join(installed, source)), readFileSync(source), source)
    assert.deepEqual(readFileSync(join(rebuilt, relative)), readFileSync(join(installed, file)), file)
  }
  const bin = join(dest, 'node_modules', '.bin', manifest.name)
  const c = await connect(root, join(dest, 'state'), {
    QODERCN_MCP_BIN: resolve('test/fake-acp.mjs'), TRACE: join(dest, 'trace'),
  }, { command: bin, args: [] })
  try {
    assert.equal(c.client.getServerVersion().version, manifest.version)
    assert.match(c.client.getInstructions(), /qodercn_fire/)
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
