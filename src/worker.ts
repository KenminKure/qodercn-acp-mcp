// SPDX-License-Identifier: GPL-3.0-only
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { permissionScope, Problem, safePath, validateProfile } from './policy.js'
import { fault, reported, Session } from './session.js'
import { end, finished, Store, type Job } from './store.js'

const cancelled = { outcome: { outcome: 'cancelled' } } as const
const maxText = 256 * 1024

function choose(params: RequestPermissionRequest, kind: 'allow_once' | 'reject_once'): RequestPermissionResponse {
  const option = params.options.find(o => o.kind === kind)
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled
}

class Turn {
  private readonly session: Session
  private dirty = false
  private cancelling = false
  private stopped = false
  private grace?: NodeJS.Timeout
  private readonly stopPermissions = new AbortController()
  private tools = new Map<string, { kind?: string; status?: string; paths: Set<string> }>()

  constructor(private store: Store, private job: Job) {
    const profile = validateProfile(job.profile, store.root)
    if (profile.directory !== job.profile.directory) throw new Problem('DIRECTORY_CHANGED', 'Workspace path changed.')
    this.session = new Session(profile, {
      update: ({ update }) => this.update(update),
      permission: (params, signal) => this.permission(params, signal),
    })
  }

  private tool(update: ToolCallUpdate) {
    // Tool call updates are patches. Qoder often reports the paths, kind and
    // terminal status in three different messages.
    const { progress, editedPaths, profile } = this.job
    let item = this.tools.get(update.toolCallId)
    if (!item) {
      item = { paths: new Set() }
      this.tools.set(update.toolCallId, item)
      progress.toolCalls++
    }
    if (update.kind) item.kind = update.kind
    if (update.status) item.status = update.status
    progress.lastTool = { kind: item.kind, status: item.status }
    if (profile.access !== 'edit') return
    const paths = (update.locations ?? []).map(loc => loc.path)
    for (const entry of update.content ?? []) if (entry.type === 'diff') paths.push(entry.path)
    for (const path of paths.slice(0, 32)) {
      const normalized = safePath(profile.directory, path, true)
      if (normalized) item.paths.add(normalized)
    }
    if (item.kind === 'edit' && item.status === 'completed') {
      for (const path of item.paths) {
        if (editedPaths.length < 64 && !editedPaths.includes(path)) editedPaths.push(path)
      }
    }
  }

  private update(update: SessionNotification['update']) {
    const { progress, runtime } = this.job
    progress.updates++
    this.dirty = true
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content.type === 'text') {
          const room = maxText - this.job.text.length
          this.job.text += update.content.text.slice(0, room)
          if (update.content.text.length > room) progress.truncated = true
        }
        break
      case 'tool_call':
      case 'tool_call_update':
        this.tool(update)
        break
      case 'plan':
        progress.plan = { total: update.entries.length, completed: update.entries.filter(item => item.status === 'completed').length }
        break
      case 'usage_update':
        progress.used = update.used
        progress.size = update.size
        break
      case 'config_option_update':
        if (runtime) runtime.reported = reported(update.configOptions, runtime.reported.mode ?? undefined)
        break
      case 'current_mode_update':
        if (runtime) runtime.reported.mode = update.currentModeId
        break
      // Never copy thought chunks, user messages, tool payloads or raw metadata.
    }
  }

  private flush(job: Job) {
    job.text = this.job.text
    job.progress = this.job.progress
    job.editedPaths = this.job.editedPaths
    job.runtime = this.job.runtime ?? this.session.runtime
    this.dirty = false
  }

  private async permission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const { profile, jobId } = this.job
    if (this.cancelling || this.stopped || signal.aborted) return cancelled
    const scope = permissionScope(profile, params.toolCall)
    if (!scope || !params.options.some(o => o.kind === 'allow_once')) {
      this.job.progress.denied++
      this.dirty = true
      return choose(params, 'reject_once')
    }
    const permissionId = randomUUID()
    const expiresAt = Date.now() + 300_000
    const waiting = this.store.change(jobId, row => {
      if (!row.cancelRequestedAt) {
        this.flush(row)
        row.permissions.push({ ...scope, permissionId, expiresAt })
        row.status = 'input_required'
      }
    })
    if (waiting.cancelRequestedAt) this.cancel()
    if (this.cancelling || finished(waiting.status)) return cancelled
    let revision = -1
    let decision: 'allow_once' | 'reject_once' = 'reject_once'
    let aborted = false
    while (!this.stopped && !this.cancelling && !signal.aborted && Date.now() < expiresAt) {
      const current = this.store.revision(jobId)
      if (current !== revision) {
        const row = this.store.get(jobId)
        const request = row.permissions.find(p => p.permissionId === permissionId)
        if (row.cancelRequestedAt) this.cancel()
        if (row.cancelRequestedAt || !request) { aborted = true; break }
        if (request.decision) { decision = request.decision; break }
        revision = current!
      }
      await delay(75, undefined, { signal: this.stopPermissions.signal }).catch(() => {})
    }
    if (this.stopped || this.cancelling) return cancelled
    const row = this.store.change(jobId, row => {
      row.permissions = row.permissions.filter(p => p.permissionId !== permissionId)
      if (!row.permissions.length && !row.cancelRequestedAt) row.status = 'running'
    })
    if (row.cancelRequestedAt) this.cancel()
    if (aborted || signal.aborted || this.cancelling || finished(row.status)) return cancelled
    if (decision === 'allow_once' && !permissionScope(profile, params.toolCall)) decision = 'reject_once'
    if (decision !== 'allow_once') {
      this.job.progress.denied++
      this.dirty = true
    }
    return choose(params, decision)
  }

  private cancel() {
    if (this.cancelling || this.stopped) return
    this.cancelling = true
    this.stopPermissions.abort()
    if (!this.job.submittedAt) {
      this.session.interrupt(new Problem('BEFORE_PROMPT', 'Cancelled before prompt submission.'))
      return
    }
    const unconfirmed = new Problem('CANCEL_UNCONFIRMED', 'No confirmed stop. Verify the workspace before retrying.')
    this.grace = setTimeout(() => this.session.interrupt(unconfirmed), 5000)
    void this.session.cancel().catch(() => this.session.interrupt(unconfirmed))
  }

  async run(prompt: string) {
    const { jobId } = this.job
    let revision = -1
    const watch = setInterval(() => {
      try {
        const current = this.store.revision(jobId)
        if (revision !== current) {
          const row = this.store.get(jobId)
          if (row.cancelRequestedAt || finished(row.status)) this.cancel()
          revision = current!
        }
        if (this.dirty) this.store.change(jobId, row => this.flush(row))
      } catch {
        this.session.interrupt(new Problem('STATE_ERROR', 'Lost access to local job state. Check the workspace.'))
      }
    }, 100)
    const heartbeat = setInterval(() => {
      try { this.store.heartbeat(jobId) }
      catch { this.session.interrupt(new Problem('STATE_ERROR', 'Could not renew worker heartbeat. Check the workspace.')) }
    }, 2000)
    const interrupt = () => this.cancel()
    process.once('SIGTERM', interrupt)
    process.once('SIGINT', interrupt)
    let outcome: 'completed' | 'cancelled' | 'failed' | 'unknown' = 'unknown'
    let error: Problem | undefined
    try {
      if (this.job.cancelRequestedAt) { outcome = 'cancelled'; return }
      const { runtime } = await this.session.open(this.job.sessionId)
      const ready = this.store.change(jobId, row => {
        row.sessionId = this.session.id
        row.runtime = runtime
        if (!row.cancelRequestedAt && !this.cancelling) {
          row.status = 'running'
          row.submittedAt = Date.now()
        }
      })
      if (!ready.submittedAt || finished(ready.status)) { outcome = 'cancelled'; return }
      this.job = ready
      const stop = await this.session.prompt(prompt)
      this.job.stopReason = stop
      if (stop === 'cancelled') outcome = 'cancelled'
      else if (stop === 'end_turn') outcome = 'completed'
      else if (['max_tokens', 'max_turn_requests', 'refusal'].includes(stop)) {
        outcome = 'failed'
        error = new Problem('INCOMPLETE_TURN', 'ACP ended the turn without completing it. Check stopReason and any partial output.')
      } else {
        error = new Problem('INVALID_STOP', 'Unknown ACP stop reason. Check the workspace.')
      }
    } catch (cause) {
      error = fault(cause)
      if (!this.job.submittedAt) {
        outcome = this.cancelling || this.store.get(jobId).cancelRequestedAt ? 'cancelled' : 'failed'
        if (outcome === 'cancelled') error = undefined
      } else if (error.code === 'ACP_ERROR' && !this.cancelling) {
        outcome = 'failed'
      }
    } finally {
      this.stopped = true
      this.stopPermissions.abort()
      clearInterval(watch)
      clearTimeout(this.grace)
      try {
        await this.session.dispose()
      } finally {
        clearInterval(heartbeat)
        this.store.change(jobId, row => {
          this.flush(row)
          row.stopReason = this.job.stopReason
          end(row, outcome, error)
        })
      }
    }
  }
}

async function main() {
  process.umask(0o077)
  const id = process.argv[2]!
  const store = new Store()
  if (!store.claim(id)) return
  try {
    let data = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) data += chunk
    const prompt: unknown = JSON.parse(data)
    if (typeof prompt !== 'string' || !prompt) throw new Problem('INVALID_PROMPT', 'Missing prompt.')
    await new Turn(store, store.get(id)).run(prompt)
  } catch (error) {
    store.change(id, row => end(row, row.submittedAt ? 'unknown' : 'failed',
      error instanceof Problem ? error : new Problem('WORKER_ERROR', 'Worker interrupted. Check the workspace.')))
  } finally {
    store.db.close()
  }
}

await main()
