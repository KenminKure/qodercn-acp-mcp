// SPDX-License-Identifier: GPL-3.0-only
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { directory, Problem, settings, validateProfile, type Permission, type Profile } from './policy.js'
import type { Runtime } from './session.js'

export type Status = 'accepted' | 'running' | 'input_required' | 'cancelling'
  | 'completed' | 'failed' | 'cancelled' | 'unknown'
export const finished = (status: Status) =>
  ['completed', 'failed', 'cancelled', 'unknown'].includes(status)

export interface Job {
  jobId: string
  sessionId?: string
  turn: number
  parentJobId?: string
  profile: Profile
  status: Status
  createdAt: number
  updatedAt: number
  endedAt?: number
  submittedAt?: number
  cancelRequestedAt?: number
  runtime?: Runtime
  stopReason?: string
  error?: { code: string; message: string }
  progress: {
    updates: number
    toolCalls: number
    lastTool?: { kind?: string | null; status?: string | null }
    plan?: { completed: number; total: number }
    used?: number
    size?: number
    truncated?: boolean
    denied: number
  }
  permissions: Permission[]
  editedPaths: string[]
  text: string
}

type Submission = { prompt: string; requestId?: string } & ({ profile: Profile } | { sessionId: string })
const digest = (data: string) => createHash('sha256').update(data).digest('hex')
const ttl = 24 * 3600_000
const stale = 30_000

// DatabaseSync keeps each read/modify/write transaction short and synchronous.
// A worker never holds a lock while waiting on the CLI or the caller.
export class Store {
  readonly db: DatabaseSync
  readonly root = directory(settings.root)
  private silentSince = new Map<string, number>()

  constructor() {
    if (!isAbsolute(settings.state)) throw new Problem('STATE_DIR', 'Use an absolute state path.')
    mkdirSync(settings.state, { recursive: true, mode: 0o700 })
    const stat = lstatSync(settings.state)
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Problem('STATE_DIR', 'Use a private state directory owned by the current user (0700).')
    }
    const file = join(settings.state, 'jobs.sqlite')
    const existing = lstatSync(file, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Problem('STATE_DIR', 'Invalid database file.')
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, root TEXT NOT NULL, request_key TEXT, fingerprint TEXT,
        data TEXT NOT NULL, heartbeat INTEGER NOT NULL, owner INTEGER, revision INTEGER DEFAULT 0,
        session TEXT AS (json_extract(data, '$.sessionId')) STORED,
        status TEXT AS (json_extract(data, '$.status')) STORED,
        created INTEGER AS (json_extract(data, '$.createdAt')) STORED,
        ended INTEGER AS (json_extract(data, '$.endedAt')) STORED,
        UNIQUE(root,request_key)
      );
      CREATE INDEX IF NOT EXISTS sessions ON jobs(root,session,created);
      CREATE UNIQUE INDEX IF NOT EXISTS active_session ON jobs(root,session) WHERE ended IS NULL;
      CREATE INDEX IF NOT EXISTS expiry ON jobs(ended);
    `)
    this.prune()
  }

  private transaction<T>(op: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = op()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private prune() {
    this.db.prepare('DELETE FROM jobs WHERE ended < ?').run(Date.now() - ttl)
  }

  submit(input: Submission): { job: Job; duplicate: boolean } {
    this.prune()
    const profile = 'profile' in input ? validateProfile(input.profile, this.root) : undefined
    const key = input.requestId ? digest(input.requestId) : null
    const target = 'sessionId' in input ? input.sessionId : profile
    const hash = key ? digest(JSON.stringify([target, input.prompt])) : null
    return this.transaction(() => {
      if (key) {
        const row = this.db.prepare('SELECT id,fingerprint FROM jobs WHERE root=? AND request_key=?').get(this.root, key)
        if (row) {
          if (row.fingerprint !== hash) throw new Problem('REQUEST_CONFLICT', 'requestId already used with different input.')
          return { job: this.get(row.id as string), duplicate: true }
        }
      }
      let previous: Job | undefined
      let selected: Profile
      if ('sessionId' in input) {
        const row = this.db.prepare('SELECT id FROM jobs WHERE root=? AND session=? ORDER BY rowid DESC LIMIT 1')
          .get(this.root, input.sessionId)
        if (!row) throw new Problem('NO_SESSION', 'No local session in this root. Never replay a missing turn automatically.')
        previous = this.get(row.id as string)
        if (!finished(previous.status)) throw new Problem('SESSION_BUSY', 'A turn is still active. Check its jobId.')
        if (previous.status === 'unknown') throw new Problem('SESSION_UNKNOWN', 'Check the workspace and CLI before starting new work.')
        selected = validateProfile(previous.profile, this.root)
      } else {
        selected = profile!
      }
      const now = Date.now()
      const job: Job = {
        jobId: randomUUID(), sessionId: previous?.sessionId, parentJobId: previous?.jobId,
        turn: (previous?.turn ?? 0) + 1, profile: selected,
        status: 'accepted', createdAt: now, updatedAt: now,
        progress: { updates: 0, toolCalls: 0, denied: 0 }, permissions: [], editedPaths: [], text: '',
      }
      this.db.prepare('INSERT INTO jobs (id,root,request_key,fingerprint,data,heartbeat) VALUES(?,?,?,?,?,?)')
        .run(job.jobId, this.root, key, hash, JSON.stringify(job), now)
      return { job, duplicate: false }
    })
  }

  // One successful claim per turn, even if a launcher accidentally runs twice.
  claim(id: string) {
    return this.db.prepare('UPDATE jobs SET owner=?,heartbeat=? WHERE root=? AND id=? AND owner IS NULL AND ended IS NULL')
      .run(process.pid, Date.now(), this.root, id).changes === 1
  }

  heartbeat(id: string) {
    this.db.prepare('UPDATE jobs SET heartbeat=? WHERE id=? AND owner=? AND ended IS NULL')
      .run(Date.now(), id, process.pid)
  }

  revision(id: string): number | undefined {
    return this.db.prepare('SELECT revision FROM jobs WHERE root=? AND id=?').get(this.root, id)?.revision as number | undefined
  }

  get(id: string): Job {
    const row = this.db.prepare('SELECT data,owner,heartbeat,revision FROM jobs WHERE root=? AND id=? AND (ended IS NULL OR ended>=?)')
      .get(this.root, id, Date.now() - ttl)
    if (!row) throw new Problem('NO_JOB', 'Job missing or expired. Verify the original workspace before retrying.')
    const job: Job = JSON.parse(row.data as string)
    if (!finished(job.status) && !this.alive(id, row.owner as number | null, row.heartbeat as number)) {
      end(job, 'unknown', new Problem('WORKER_LOST', 'Worker unavailable. Inspect the workspace. Do not automatically retry.'))
      const changed = this.db.prepare('UPDATE jobs SET data=?,revision=revision+1 WHERE id=? AND revision=? AND heartbeat=?')
        .run(JSON.stringify(job), id, row.revision!, row.heartbeat!)
      if (!changed.changes) return this.get(id)
    }
    if (finished(job.status)) this.silentSince.delete(id)
    return job
  }

  private alive(id: string, pid: number | null, heartbeat: number) {
    const recent = Date.now() - heartbeat < stale
    if (!pid) return recent
    // Signal 0 probes existence only. Never terminate a process by a stored PID.
    try { process.kill(pid, 0) } catch { return false }
    if (recent || process.pid === pid) {
      this.silentSince.delete(id)
      return true
    }
    // A reused PID is not proof of ownership. Give a suspended machine time
    // to resume its worker before classifying an old heartbeat as lost.
    const since = this.silentSince.get(id) ?? performance.now()
    this.silentSince.set(id, since)
    return performance.now() - since < 5000
  }

  list(limit: number) {
    this.prune()
    return this.db.prepare('SELECT id FROM jobs WHERE root=? ORDER BY rowid DESC LIMIT ?')
      .all(this.root, limit).map(row => this.get(row.id as string))
  }

  change(id: string, op: (job: Job) => void): Job {
    return this.transaction(() => {
      const job = this.get(id)
      if (!finished(job.status)) {
        op(job)
        job.updatedAt = Date.now()
        this.db.prepare('UPDATE jobs SET data=?,revision=revision+1 WHERE id=?').run(JSON.stringify(job), id)
      }
      return job
    })
  }

  cancel(id: string) {
    return this.change(id, job => {
      job.cancelRequestedAt ??= Date.now()
      job.status = 'cancelling'
      job.permissions = []
    })
  }

  decide(id: string, permissionId: string, decision: NonNullable<Permission['decision']>) {
    const job = this.change(id, job => {
      const pending = job.permissions.find(p => p.permissionId === permissionId)
      if (!pending || pending.decision || pending.expiresAt <= Date.now()) {
        throw new Problem('NO_PERMISSION', 'Permission already resolved, expired, or unavailable.')
      }
      if (decision === 'allow_once') validateProfile(job.profile, this.root)
      pending.decision = decision
      if (job.permissions.every(item => item.decision)) job.status = 'running'
    })
    if (finished(job.status)) throw new Problem('NO_PERMISSION', 'Turn has ended.')
    return job
  }
}

export function end(job: Job, status: 'completed' | 'cancelled' | 'failed' | 'unknown', error?: Problem) {
  job.status = status
  job.updatedAt = job.endedAt = Date.now()
  job.permissions = []
  if (error) job.error = { code: error.code, message: error.message }
}
