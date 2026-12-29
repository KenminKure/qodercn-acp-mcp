#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { accessLevels, info, Problem, validateProfile } from './policy.js'
import { Session } from './session.js'
import { end, finished, Store, type Job } from './store.js'

process.umask(0o077)
const worker = fileURLToPath(new URL('./worker.js', import.meta.url))
const store = new Store()

function launch(input: Parameters<Store['submit']>[0]) {
  const { job, duplicate } = store.submit(input)
  if (!duplicate) {
    const failed = () => store.change(job.jobId, row =>
      end(row, 'failed', new Problem('LAUNCH_FAILED', 'Could not start the background worker.')))
    try {
      const child = spawn(process.execPath, [worker, job.jobId], {
        detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
      })
      child.once('error', failed)
      child.stdin.on('error', () => { /* The worker validates complete JSON before dispatch. */ })
      child.stdin.end(JSON.stringify(input.prompt))
      child.unref()
    } catch { return summary(failed()) }
  }
  return { ...summary(job), duplicate }
}

function summary(job: Job) {
  const { jobId, sessionId, turn, parentJobId, status, profile, createdAt, updatedAt, endedAt,
    progress, submittedAt, cancelRequestedAt, error, stopReason } = job
  return {
    jobId, sessionId, turn, parentJobId, status, directory: profile.directory, access: profile.access,
    createdAt, updatedAt, submittedAt, cancelRequestedAt, endedAt, stopReason, error,
    progress: { ...progress, textLength: job.text.length, editedFileCount: job.editedPaths.length },
    pending: job.permissions.filter(p => !p.decision),
  }
}

function view(job: Job, detailed: boolean, offset = 0, limit = 16_384) {
  if (!detailed) return summary(job)
  const text = job.text.slice(offset, offset + limit)
  return {
    ...summary(job), requested: job.profile, runtime: job.runtime, editedPaths: job.editedPaths, text, offset,
    nextOffset: offset + text.length < job.text.length ? offset + text.length : undefined,
  }
}

async function observe(id: string, seconds: number, signal: AbortSignal, includeInput = true) {
  const until = performance.now() + seconds * 1000
  for (;;) {
    const job = store.get(id)
    if (finished(job.status) || (includeInput && job.permissions.some(p => !p.decision))) {
      return { job, timedOut: false }
    }
    const ms = until - performance.now()
    if (ms <= 0) return { job, timedOut: true }
    await delay(Math.min(200, ms), undefined, { signal })
  }
}

function result(data: Record<string, unknown>, isError = false): CallToolResult {
  return { isError, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }
}

async function handle(fn: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  try { return result(await fn()) }
  catch (error) {
    const problem = error instanceof Problem ? error : new Problem('LOCAL_ERROR', 'Local operation interrupted. Check jobs before retrying.')
    return result({ error: { code: problem.code, message: problem.message } }, true)
  }
}

const identifier = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]*$/)
const options = {
  directory: z.string().min(1).describe('Absolute workspace directory inside QODERCN_MCP_ROOT.'),
  model: identifier.optional().describe('Qoder CN model name from qodercn_list_models.'),
  reasoningEffort: identifier.optional().describe('Reasoning effort ID from the selected model.'),
  contextWindow: z.int().positive().optional().describe('Requested CLI context size in tokens. May not be reported back.'),
}
const submission = {
  prompt: z.string().min(1).max(512_000).refine(v => v.trim() && !v.trimStart().startsWith('/'),
    'Provide plain text, without leading slash commands.'),
  requestId: identifier.optional().describe('Stable unique submission key. Reuse only with identical input to recover a lost receipt.'),
}
const byId = { jobId: z.uuid() }
const detail = {
  detailed: z.boolean().optional().describe('Include response text and configuration evidence.'),
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(65_536).optional(),
}
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }

serveStdio(() => {
  const server = new McpServer(info, { capabilities: { tools: {} }, logger: {} })
  server.registerTool('qodercn_list_models', {
    description: 'Probe a new Qoder CN ACP session without a prompt. Lists model names and selected model effort IDs. Requires login.',
    inputSchema: z.strictObject(options), annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args, ctx) => handle(async () => {
    const session = new Session(validateProfile({ ...args, access: 'none' }, store.root))
    try { return await session.open(undefined, ctx.mcpReq.signal) }
    finally { await session.dispose() }
  }))

  server.registerTool('qodercn_fire', {
    description: 'Start an independent Qoder CN turn and return jobId immediately. Use a stable requestId. Default access none disables tools. Only request read or edit when authorized.',
    inputSchema: z.strictObject({ ...options, ...submission, access: z.enum(accessLevels).default('none') }), annotations: write,
  }, ({ prompt, requestId, ...profile }) => handle(() => launch({ prompt, requestId, profile })))

  server.registerTool('qodercn_reply', {
    description: 'Start one follow-up turn on an idle local session. Inherits workspace, model settings and access. Returns a new jobId.',
    inputSchema: z.strictObject({ sessionId: z.string().min(1).max(512), ...submission }), annotations: write,
  }, args => handle(() => launch(args)))

  server.registerTool('qodercn_check', {
    description: 'Inspect one job. Set detailed=true for response text, configuration evidence and nextOffset. Never resubmit unknown jobs automatically.',
    inputSchema: z.strictObject({ ...byId, ...detail }), annotations: read,
  }, ({ jobId, detailed, offset, limit }) => handle(() => view(store.get(jobId), detailed ?? false, offset, limit)))

  server.registerTool('qodercn_wait', {
    description: 'Observe until terminal, pending approval or timeout. Timeout and MCP cancellation only stop observation. Includes result text by default on terminal states.',
    inputSchema: z.strictObject({ ...byId, ...detail, timeoutSeconds: z.number().min(0).max(86_400).default(30) }), annotations: read,
  }, (args, ctx) => handle(async () => {
    const { job, timedOut } = await observe(args.jobId, args.timeoutSeconds, ctx.mcpReq.signal)
    return { ...view(job, args.detailed ?? finished(job.status), args.offset, args.limit), timedOut }
  }))

  server.registerTool('qodercn_cancel', {
    description: 'Explicitly cancel one job, then briefly wait for the original ACP stop reason. Unknown requires workspace review. Changes are not rolled back.',
    inputSchema: z.strictObject(byId), annotations: { ...write, idempotentHint: true },
  }, ({ jobId }, ctx) => handle(async () => {
    store.cancel(jobId)
    const { job, timedOut } = await observe(jobId, 8, ctx.mcpReq.signal, false)
    return { ...summary(job), timedOut }
  }))

  server.registerTool('qodercn_permission', {
    description: 'Answer a pending ACP permission once. Allow only exact paths and operations authorized by the user. Reject ambiguous requests.',
    inputSchema: z.strictObject({ ...byId, permissionId: z.uuid(), decision: z.enum(['allow_once', 'reject_once']) }),
    annotations: write,
  }, args => handle(() => summary(store.decide(args.jobId, args.permissionId, args.decision))))

  server.registerTool('qodercn_jobs', {
    description: 'List recent local jobs in this root to recover lost job IDs, newest first. Results are retained for 24 hours after termination.',
    inputSchema: z.strictObject({ limit: z.int().min(1).max(100).default(20) }), annotations: read,
  }, ({ limit }) => handle(() => ({ jobs: store.list(limit).map(summary) })))
  return server
})
