// SPDX-License-Identifier: GPL-3.0-only
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import manifest from '../package.json' with { type: 'json' }

export class Problem extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

export const accessLevels = ['none', 'read', 'edit'] as const
export type Access = typeof accessLevels[number]
export interface Options {
  model?: string
  reasoningEffort?: string
  contextWindow?: number
}
export interface Profile extends Options {
  directory: string
  access: Access
}

export const info = { name: manifest.name, version: manifest.version }
export const settings = {
  root: process.env.QODERCN_MCP_ROOT ?? process.cwd(),
  state: process.env.QODERCN_MCP_STATE_DIR ?? join(homedir(), '.local', 'state', info.name),
  cli: process.env.QODERCN_MCP_BIN ?? 'qodercn',
  maxAccess: process.env.QODERCN_MCP_MAX_ACCESS ?? 'edit',
}

export function directory(path: string): string {
  if (isAbsolute(path)) {
    try {
      if (statSync(path).isDirectory()) return realpathSync(path)
    } catch { /* Return a bounded error without OS details. */ }
  }
  throw new Problem('INVALID_DIRECTORY', 'Use an existing absolute directory.')
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function validateProfile(profile: Profile, root: string): Profile {
  const cwd = directory(profile.directory)
  if (!inside(root, cwd)) throw new Problem('OUTSIDE_ROOT', 'Directory outside QODERCN_MCP_ROOT.')
  if (!accessLevels.includes(profile.access) || accessLevels.indexOf(profile.access) > accessLevels.indexOf(settings.maxAccess as Access)) {
    throw new Problem('ACCESS_DENIED', 'Access exceeds QODERCN_MCP_MAX_ACCESS.')
  }
  return { ...profile, directory: cwd }
}

const tools = {
  none: [''],
  read: ['Read', 'Grep', 'Glob'],
  edit: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
}
export function cliArgs(profile: Profile): string[] {
  const args = ['--acp', '--strict-mcp-config', '--setting-sources', '',
    '--tools', ...tools[profile.access], '--permission-mode', profile.access === 'none' ? 'dont_ask' : 'default']
  if (profile.model) args.push('--model', profile.model)
  if (profile.reasoningEffort) args.push('--reasoning-effort', profile.reasoningEffort)
  if (profile.contextWindow) args.push('--context-window', String(profile.contextWindow))
  return args
}

export interface Permission {
  permissionId: string
  kind: 'read' | 'search' | 'edit'
  paths: readonly string[]
  expiresAt: number
  decision?: 'allow_once' | 'reject_once'
}

// Resolve each existing component, including the parent of a new file. Do not
// offer an approval for an alias, a protected path, or a special file.
export function safePath(cwd: string, path: string, edit: boolean): string | undefined {
  if (!path || path.length > 4096 || /[\x00-\x1f]/.test(path) || path.split(/[\\/]/).includes('..')) return
  const absolute = resolve(cwd, path)
  if (!inside(cwd, absolute)) return
  const rel = relative(cwd, absolute)
  if (rel.split(sep).some(part => /^(\.git|\.qoder.*|\.env.*|\.ssh|\.mcp\.json|\.idea|\.vscode|\.husky|.*\.pem)$/i.test(part))) return
  const parts = rel.split(sep).filter(Boolean)
  if (parts.length > 128) return
  let cursor = cwd
  for (const part of parts) {
    cursor = join(cursor, part)
    try {
      const st = lstatSync(cursor)
      if (st.isSymbolicLink() || !(st.isDirectory() || (st.isFile() && st.nlink === 1))) return
      if (cursor === absolute && edit && st.isDirectory()) return
    } catch (error) {
      if (!edit || (error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
  }
  if (edit && !rel) return
  return rel || '.'
}

export function permissionScope(profile: Profile, call: RequestPermissionRequest['toolCall']) {
  const { kind, name, rawInput } = call
  if (profile.access === 'none' || (kind !== 'read' && kind !== 'search' && kind !== 'edit')) return
  if (kind === 'edit' && profile.access !== 'edit') return
  if (name && !tools[profile.access].includes(name)) return
  if (name && ['Edit', 'Write'].includes(name) !== (kind === 'edit')) return
  try {
    if (realpathSync(profile.directory) !== profile.directory) return
  } catch { return }
  const paths = (call.locations ?? []).map(loc => loc.path)
  if (rawInput && typeof rawInput === 'object') {
    for (const [key, value] of Object.entries(rawInput)) {
      if (/^(command|cmd|url|script)$/i.test(key)) return
      if (/path|directory|^file$|^cwd$/i.test(key)) {
        if (typeof value !== 'string') return
        paths.push(value)
      }
    }
  }
  for (const content of call.content ?? []) {
    if (content.type === 'diff') paths.push(content.path)
    if (content.type === 'terminal') return
  }
  if (!paths.length || paths.length > 32) return
  const checked = new Set<string>()
  for (const path of paths) {
    const file = safePath(profile.directory, path, kind === 'edit')
    if (!file) return
    checked.add(file)
  }
  return { kind, paths: [...checked] } as const
}
