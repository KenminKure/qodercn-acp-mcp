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

// Discovery metadata is shared across hosts. Keep local settings and job data out of it.
const instructions = `Delegate asynchronous tasks to Qoder CN CLI over ACP. Use only the workspace, model and access authorized for this task.
1. Call qodercn_list_models with an absolute directory. Pass model to check its reasoning effort IDs. Stop if the requested model or effort is unavailable.
2. Use qodercn_fire for a new session. Choose a unique requestId before each turn. Default access=none disables tools. An accepted job is still starting. Save jobId immediately. The sessionId can arrive later.
3. Follow that jobId with qodercn_check or qodercn_wait. A wait with timedOut=true or a disconnected MCP client does not cancel work. Recover lost IDs with qodercn_jobs in the same root.
4. On input_required, review each pending operation and path. Use qodercn_permission only within the user's authorization, then observe the same job. Use qodercn_cancel only to stop execution and check the final status.
5. Read status from structuredContent or the JSON text even when the MCP call succeeds. On unknown, verify the process and workspace. Never automatically replay uncertain work through MCP or the CLI. Failed or cancelled turns can leave edits. On completed, verify the answer and changes. Use detailed=true for text and follow nextOffset for more.
6. Use qodercn_reply with sessionId and a new requestId for the next turn on an idle session. Track its new jobId separately.`

const identifier = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]*$/)
const options = {
  directory: z.string().min(1).describe('Existing absolute workspace directory on the MCP host, within its configured root.'),
  model: identifier.optional().describe('Exact name or ID from qodercn_list_models. Omit to use the CLI default.'),
  reasoningEffort: identifier.optional().describe('Use a reasoningEfforts[].id returned for this model by qodercn_list_models.'),
  contextWindow: z.int().positive().optional().describe('Requested context size in tokens. A sent value alone does not confirm the effective window.'),
}
const submission = {
  prompt: z.string().min(1).max(512_000).refine(v => v.trim() && !v.trimStart().startsWith('/'),
    'Provide plain text, without leading slash commands.')
    .describe('Plain text task, scope and constraints for this turn. No leading slash commands.'),
  requestId: identifier.optional().describe('Unique key per turn within this root. Reuse only with identical inputs while the job is retained. Omission starts a new job.'),
}
const byId = {
  jobId: z.uuid().describe('Exact turn ID from qodercn_fire, qodercn_reply or qodercn_jobs.'),
}
const detail = {
  detailed: z.boolean().optional().describe('Include text, editedPaths, requested settings and runtime evidence. Text may be partial while running.'),
  offset: z.int().nonnegative().optional().describe('With detailed=true, use the previous nextOffset to retrieve the next text page. Starts at 0.'),
  limit: z.int().min(1).max(65_536).optional().describe('Maximum UTF-16 code units per text page. Defaults to 16384.'),
}
const read = { readOnlyHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }

serveStdio(() => {
  const server = new McpServer(info, { capabilities: { tools: {} }, instructions, logger: {} })
  server.registerTool('qodercn_list_models', {
    description: 'Discover Qoder CN models and reasoningEfforts for the selected model before dispatch. Opens an empty session without a prompt. Requires CLI login.',
    inputSchema: z.strictObject(options), annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args, ctx) => handle(async () => {
    const session = new Session(validateProfile({ ...args, access: 'none' }, store.root))
    try { return await session.open(undefined, ctx.mcpReq.signal) }
    finally { await session.dispose() }
  }))

  server.registerTool('qodercn_fire', {
    description: 'Start a new Qoder CN session with a stable requestId. Save the immediate jobId and use qodercn_wait or qodercn_check. The sessionId may arrive later.',
    inputSchema: z.strictObject({
      ...options, ...submission,
      access: z.enum(accessLevels).default('none').describe('Use the least authorized access. none disables tools, read allows file search and reading, edit adds file writes. No shell.'),
    }), annotations: write,
  }, ({ prompt, requestId, ...profile }) => handle(() => launch({ prompt, requestId, profile })))

  server.registerTool('qodercn_reply', {
    description: 'Continue an idle session by sessionId. Inherits directory, model settings and access. Use a new requestId and track the new jobId. On SESSION_BUSY check the active turn.',
    inputSchema: z.strictObject({
      sessionId: z.string().min(1).max(512).describe('Session ID returned by a prior job in the same root and state directory.'),
      ...submission,
    }), annotations: write,
  }, args => handle(() => launch(args)))

  server.registerTool('qodercn_check', {
    description: 'Get a job summary immediately. Set detailed=true for text and nextOffset. Inspect progress.truncated and progress.denied. Never automatically retry unknown jobs.',
    inputSchema: z.strictObject({ ...byId, ...detail }), annotations: read,
  }, ({ jobId, detailed, offset, limit }) => handle(() => view(store.get(jobId), detailed ?? false, offset, limit)))

  server.registerTool('qodercn_wait', {
    description: 'Wait for a result. On input_required use qodercn_permission. If timedOut=true, keep observing the same jobId. Final results include text by default.',
    inputSchema: z.strictObject({
      ...byId, ...detail,
      timeoutSeconds: z.number().min(0).max(86_400).default(30).describe('Observation budget in seconds. Use 0 to poll. Cancelling the wait only stops observation.'),
    }), annotations: read,
  }, (args, ctx) => handle(async () => {
    const { job, timedOut } = await observe(args.jobId, args.timeoutSeconds, ctx.mcpReq.signal)
    return { ...view(job, args.detailed ?? finished(job.status), args.offset, args.limit), timedOut }
  }))

  server.registerTool('qodercn_cancel', {
    description: 'Request an explicit stop for one job. If still cancelling, check again. On unknown, verify the process and workspace. Cancellation does not roll back edits.',
    inputSchema: z.strictObject(byId), annotations: { ...write, idempotentHint: true },
  }, ({ jobId }, ctx) => handle(async () => {
    store.cancel(jobId)
    const { job, timedOut } = await observe(jobId, 8, ctx.mcpReq.signal, false)
    return { ...summary(job), timedOut }
  }))

  server.registerTool('qodercn_permission', {
    description: 'Resolve one pending permission on input_required. Check the requested operation and paths against user authorization, then resume observing the same job.',
    inputSchema: z.strictObject({
      ...byId,
      permissionId: z.uuid().describe('Use pending[].permissionId from this job before its expiresAt timestamp.'),
      decision: z.enum(['allow_once', 'reject_once']).describe('Use allow_once only for the exact authorized action. Reject ambiguous or out-of-scope requests.'),
    }),
    annotations: write,
  }, args => handle(() => summary(store.decide(args.jobId, args.permissionId, args.decision))))

  server.registerTool('qodercn_jobs', {
    description: 'Recover jobId and sessionId from recent jobs in this root, newest first. Results and requestId keys expire 24 hours after termination. Missing jobs may have run.',
    inputSchema: z.strictObject({
      limit: z.int().min(1).max(100).default(20).describe('Maximum number of recent job summaries to return.'),
    }), annotations: read,
  }, ({ limit }) => handle(() => ({ jobs: store.list(limit).map(summary) })))
  return server
})
