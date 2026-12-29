// SPDX-License-Identifier: GPL-3.0-only
import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type ClientConnection, type InitializeRequest, type NewSessionRequest, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionConfigOption, type SessionNotification,
} from '@agentclientprotocol/sdk'
import { cliArgs, info, Problem, settings, type Profile } from './policy.js'

export interface Runtime {
  cliVersion: string
  sent: { model?: string; reasoningEffort?: string; contextWindow?: number; permissionMode: string }
  reported: {
    model: string | null
    modelId: string | null
    reasoningEffort: string | null
    contextWindow: number | null
    mode: string | null
  }
  backend: null
}
interface Handlers {
  update: (notification: SessionNotification) => void
  permission: (params: RequestPermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>
}

export function fault(error: unknown) {
  if (error instanceof Problem) return error
  if (error instanceof RequestError) {
    if (error.code === -32000) return new Problem('AUTH_REQUIRED', 'Log in to Qoder CN CLI before starting a session.')
    return new Problem('ACP_ERROR', `ACP request failed (code ${error.code}). Check Qoder CN and the workspace.`)
  }
  return new Problem('ACP_DISCONNECTED', 'Qoder CN connection lost. Inspect the workspace before any retry.')
}

function select(options: SessionConfigOption[], id: string, category = id) {
  const found = options.find(o => o.id === id) ?? options.find(o => o.category === category)
  if (found?.type !== 'select') return
  return {
    id: found.id, value: found.currentValue,
    choices: found.options.flatMap(option => 'options' in option ? option.options : [option])
      .map(({ value, name }) => ({ id: value, name })),
  }
}

export function reported(options: SessionConfigOption[], mode?: string): Runtime['reported'] {
  const model = select(options, 'model')
  const size = Number(select(options, 'context_window')?.value)
  return {
    model: model?.choices.find(m => m.id === model.value)?.name ?? null,
    modelId: model?.value ?? null,
    reasoningEffort: select(options, 'reasoning_effort', 'thought_level')?.value ?? null,
    contextWindow: Number.isSafeInteger(size) && size > 0 ? size : null,
    mode: select(options, 'mode')?.value ?? mode ?? null,
  }
}

const cancelled = { outcome: { outcome: 'cancelled' } } as const

export class Session {
  private readonly child
  private readonly conn: ClientConnection
  private readonly exited: Promise<void>
  private closeSupported = false
  private active = false
  private failure?: Problem
  id?: string
  runtime?: Runtime

  constructor(private readonly profile: Profile, handlers?: Handlers) {
    if (settings.cli !== 'qodercn' && !isAbsolute(settings.cli)) {
      throw new Problem('INVALID_BIN', 'Set QODERCN_MCP_BIN to an absolute executable path.')
    }
    const child = this.child = spawn(settings.cli, cliArgs(profile), {
      cwd: profile.directory, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32',
      windowsHide: true, shell: false,
    })
    this.exited = new Promise(resolve => {
      child.once('exit', () => {
        resolve()
        // An inherited stdout descriptor can outlive the actual ACP agent.
        // Give queued final frames a chance to drain, then release the RPC.
        setTimeout(() => {
          if (!this.conn.signal.aborted) this.conn.close()
        }, 500).unref()
      })
      child.once('error', () => {
        this.interrupt(new Problem('START_FAILED', 'Could not start qodercn. Check PATH or QODERCN_MCP_BIN.'))
        resolve()
      })
    })
    child.stdin.on('error', () => { /* The connection reports failed requests. */ })
    this.conn = client()
      .onNotification('session/update', ({ params }) => {
        if (this.active && this.id === params.sessionId) handlers?.update(params)
      })
      .onRequest('session/request_permission', ({ params, signal }) =>
        this.active && this.id === params.sessionId && handlers ? handlers.permission(params, signal) : cancelled)
      .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
  }

  async open(sessionId?: string, signal?: AbortSignal) {
    const timer = setTimeout(() => this.interrupt(new Problem('START_TIMEOUT', 'Qoder CN session setup timed out.')), 45_000)
    const abort = () => this.interrupt(new Problem('INTERRUPTED', 'Stopped before submitting a prompt.'))
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      const agent = this.conn.agent
      const initParams: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION, clientInfo: info, clientCapabilities: {},
      }
      const init = await agent.request('initialize', initParams)
      if (init.agentInfo?.name !== 'qoder-cli-cn' || init.protocolVersion !== 1) {
        throw new Problem('WRONG_AGENT', 'Requires Qoder CLI CN (qoder-cli-cn), ACP v1.')
      }
      const capabilities = init.agentCapabilities ?? {}
      this.closeSupported = !!capabilities.sessionCapabilities?.close
      const base: NewSessionRequest = { cwd: this.profile.directory, mcpServers: [] }
      // Discard session/load history. Only the subsequent session/prompt
      // creates a window in which updates count towards this turn.
      const open = async () => {
        if (!sessionId) return agent.request('session/new', base)
        const params = { ...base, sessionId }
        if (capabilities.loadSession) return agent.request('session/load', params)
        if (capabilities.sessionCapabilities?.resume) return agent.request('session/resume', params)
        throw new Problem('RESUME_UNSUPPORTED', 'This Qoder CN CLI cannot load the session.')
      }
      const res = await open()
      const id = 'sessionId' in res ? res.sessionId : sessionId
      if (typeof id !== 'string' || !id || (sessionId && id !== sessionId)) {
        throw new Problem('INVALID_SESSION', 'Missing or unexpected ACP sessionId.')
      }
      this.id = id
      let options = res.configOptions ?? []
      const { model, reasoningEffort, contextWindow, access } = this.profile
      // Preserve evidence even when configuration checks stop dispatch.
      this.runtime = {
        cliVersion: init.agentInfo.version,
        sent: { model, reasoningEffort, contextWindow, permissionMode: access === 'none' ? 'dont_ask' : 'default' },
        reported: reported(options, res.modes?.currentModeId), backend: null,
      }
      const effort = select(options, 'reasoning_effort', 'thought_level')
      if (reasoningEffort && effort?.value !== reasoningEffort) {
        if (!effort?.choices.some(c => c.id === reasoningEffort)) {
          throw new Problem('EFFORT_UNAVAILABLE', 'Requested reasoning effort unavailable in this session.')
        }
        const modified = await agent.request('session/set_config_option', {
          sessionId: id, configId: effort.id, value: reasoningEffort,
        })
        options = modified.configOptions
        this.runtime.reported = reported(options, res.modes?.currentModeId)
      }
      const current = this.runtime.reported
      const models = select(options, 'model')?.choices ?? []
      if (!models.length) throw new Problem('NO_MODELS', 'No ACP model options. Check the Qoder CN CLI version.')
      if (model && current.model !== model && current.modelId !== model && current.model !== model + ' (default)') {
        throw new Problem('MODEL_MISMATCH', 'Qoder CN did not select the requested model. No prompt submitted.')
      }
      if (reasoningEffort && current.reasoningEffort !== reasoningEffort) {
        throw new Problem('EFFORT_MISMATCH', 'Qoder CN did not confirm the requested effort.')
      }
      if (contextWindow && current.contextWindow && contextWindow !== current.contextWindow) {
        throw new Problem('WINDOW_MISMATCH', 'Session context window differs from the requested size.')
      }
      const expected = access === 'none' ? 'dontAsk' : 'default'
      if (current.mode !== expected || (res.modes && res.modes.currentModeId !== expected)) {
        throw new Problem('MODE_MISMATCH', 'Unexpected Qoder CN permission mode. No prompt submitted.')
      }
      return { runtime: this.runtime, models, reasoningEfforts: select(options, 'reasoning_effort', 'thought_level')?.choices ?? [] }
    } catch (error) {
      throw this.failure ?? fault(error)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  async prompt(text: string) {
    this.active = true
    try {
      const result = await this.conn.agent.request('session/prompt', {
        sessionId: this.id!, prompt: [{ type: 'text', text }],
      })
      return result.stopReason
    } catch (error) {
      throw this.failure ?? fault(error)
    } finally {
      this.active = false
    }
  }

  async cancel() {
    if (this.active) await this.conn.agent.notify('session/cancel', { sessionId: this.id! })
  }

  interrupt(reason: Problem) {
    this.failure ??= reason
    this.conn.close(reason)
  }

  private signal(signal: NodeJS.Signals) {
    const pid = this.child.pid
    if (!pid) return
    try {
      if (process.platform === 'win32') this.child.kill(signal)
      else process.kill(-pid, signal)
    } catch { /* Already exited. */ }
  }

  async dispose() {
    if (this.id && this.closeSupported && !this.conn.signal.aborted) {
      await Promise.race([
        this.conn.agent.request('session/close', { sessionId: this.id }).catch(() => {}),
        delay(800, undefined, { ref: false }),
      ])
    }
    this.conn.close()
    this.child.stdin.end()
    await Promise.race([this.exited, delay(250, undefined, { ref: false })])
    this.signal('SIGTERM')
    await Promise.race([this.exited, delay(500, undefined, { ref: false })])
    this.signal('SIGKILL')
    await Promise.race([this.exited, delay(500, undefined, { ref: false })])
    this.child.stdout.destroy()
  }
}
