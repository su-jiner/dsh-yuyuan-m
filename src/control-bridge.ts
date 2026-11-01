/**
 * Mobile control bridge shipped inside dsh-mobile-apple (0.8.1).
 *
 * Two capabilities that the plain HTTP RPC surface cannot express:
 *  - approval decisions: Host `approval/request` waterfall, parked until the
 *    paired phone answers through an authenticated gateway route;
 *  - git-like workspace rewind: per-workspace shadow git repository, snapshots
 *    requested by the app at turn boundaries, restore with a safety backup.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { MobileAccessService, MobileExtensionDefinition } from './extensions.js'

const run = promisify(execFile)
const APPROVAL_TIMEOUT_MS = 10 * 60_000
const GIT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 32 * 1024 * 1024
const MAX_PATHS = 500

interface PendingApproval {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly reason: string
  readonly createdAt: number
  readonly settle: (outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable') => void
}

interface Snapshot {
  readonly commit: string
  readonly createdAt: number
  readonly message: string
  readonly turn: number
  readonly seq: number
}

interface RouteReply {
  status: number
  contentType: string
  body: string
}

function json(value: unknown, status = 200): RouteReply {
  return { status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(value) }
}

function bodyObject(body: Uint8Array): Record<string, unknown> {
  if (body.byteLength === 0) throw new Error('missing body')
  const value = JSON.parse(Buffer.from(body).toString('utf8')) as unknown
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid body')
  return value as Record<string, unknown>
}

function text(value: unknown, field: string, maximum = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) throw new Error(`${field} is invalid`)
  return value
}

function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error(`${field} is invalid`)
  return value
}

function safeRelative(path: string): string {
  if (path.length === 0 || path.length > 2048 || path.startsWith('/') || path.includes('\0')) throw new Error('path is invalid')
  const parts = path.split('/')
  if (parts.some(part => part === '..' || part === '.')) throw new Error('path is invalid')
  return parts.join('/')
}

async function workspaceRoot(path: string): Promise<string> {
  const root = await realpath(path)
  return root
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

/** Per-workspace shadow git repository with an app-requested snapshot timeline. */
class RewindStore {
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly root: string) {}

  private async gitDirectory(workspace: string): Promise<{ workspace: string, directory: string }> {
    const root = await workspaceRoot(workspace)
    const hash = createHash('sha256').update(root).digest('hex').slice(0, 24)
    const directory = join(this.root, hash)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await readFile(join(directory, 'HEAD'))
    } catch {
      await run('git', ['init', '--bare', directory], { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER })
      await mkdir(join(directory, 'info'), { recursive: true, mode: 0o700 })
      await writeFile(join(directory, 'info', 'exclude'), [
        '.git', 'node_modules', 'DerivedData', '.build', '.dsh', '.DS_Store',
        '*.log', '*.tmp', '*.zstd', 'dist', 'build', 'Pods', '.next',
      ].join('\n') + '\n', { mode: 0o600 })
    }
    return { workspace: root, directory }
  }

  private async git(repo: { workspace: string, directory: string }, args: readonly string[]): Promise<string> {
    const { stdout } = await run('git', [
      '--git-dir', repo.directory, '--work-tree', repo.workspace,
      '-c', 'user.name=Metasteer Rewind', '-c', 'user.email=rewind@metasteer.local',
      '-c', 'core.autocrlf=false', ...args,
    ], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    })
    return stdout
  }

  private serialized<T>(workspace: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(workspace) ?? Promise.resolve()
    const current = previous.then(action, action)
    this.queues.set(workspace, current.catch(() => undefined))
    return current
  }

  async snapshot(workspace: string, sessionId: string, turn: number, seq: number): Promise<Snapshot> {
    return this.serialized(workspace, async () => {
      const repo = await this.gitDirectory(workspace)
      await this.git(repo, ['add', '-A', '--ignore-errors']).catch(() => undefined)
      const message = `metasteer session=${sessionId} turn=${turn} seq=${seq} at=${new Date().toISOString()}`
      await this.git(repo, ['commit', '--allow-empty', '-m', message])
      const commit = (await this.git(repo, ['rev-parse', 'HEAD'])).trim()
      return { commit, createdAt: Date.now(), message, turn, seq }
    })
  }

  async timeline(workspace: string, sessionId: string): Promise<Snapshot[]> {
    const repo = await this.gitDirectory(workspace)
    await readFile(join(repo.directory, 'HEAD')).catch(() => { throw new Error('no snapshots') })
    const output = await this.git(repo, ['log', '--format=%H%x1f%ct%x1f%s', '--max-count=300'])
    const snapshots: Snapshot[] = []
    for (const line of output.split('\n')) {
      if (line.length === 0) continue
      const [commit, seconds, message] = line.split('\x1f')
      if (commit === undefined || seconds === undefined || message === undefined) continue
      if (!message.startsWith(`metasteer session=${sessionId} `)) continue
      const turn = Number(/turn=(\d+)/.exec(message)?.[1] ?? '0')
      const seq = Number(/seq=(\d+)/.exec(message)?.[1] ?? '0')
      snapshots.push({ commit, createdAt: Number(seconds) * 1000, message, turn, seq })
    }
    return snapshots
  }

  async diff(workspace: string, commit: string, path: string): Promise<string> {
    if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error('commit is invalid')
    const repo = await this.gitDirectory(workspace)
    const relative = safeRelative(path)
    const parent = await this.git(repo, ['rev-parse', `${commit}^`]).then(() => true).catch(() => false)
    return parent
      ? this.git(repo, ['diff', '--no-color', '--unified=3', `${commit}^`, commit, '--', relative])
      : this.git(repo, ['show', '--no-color', '--format=', '--unified=3', commit, '--', relative])
  }

  async restore(workspace: string, sessionId: string, commit: string, paths: readonly string[] | undefined): Promise<{ backup: string, restored: string[], skipped: string[] }> {
    if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error('commit is invalid')
    return this.serialized(workspace, async () => {
      const repo = await this.gitDirectory(workspace)
      await this.git(repo, ['add', '-A', '--ignore-errors']).catch(() => undefined)
      await this.git(repo, ['commit', '--allow-empty', '-m', `metasteer-backup session=${sessionId} at=${new Date().toISOString()}`])
      const backup = (await this.git(repo, ['rev-parse', 'HEAD'])).trim()
      const list = paths === undefined ? undefined : [...new Set(paths)].slice(0, MAX_PATHS)
      if (paths !== undefined && (list === undefined || list.length !== paths.length)) throw new Error('too many paths')
      const restored: string[] = []
      const skipped: string[] = []
      for (const raw of list ?? []) {
        const relative = safeRelative(raw)
        const target = resolve(repo.workspace, relative)
        if (!inside(repo.workspace, target)) { skipped.push(relative); continue }
        try {
          await this.git(repo, ['checkout', commit, '--', relative])
          restored.push(relative)
        } catch {
          skipped.push(relative)
        }
      }
      if (list === undefined) await this.git(repo, ['checkout', commit, '--', '.']).then(() => undefined).catch(() => undefined)
      return { backup, restored, skipped }
    })
  }
}

export function installControlBridge(ctx: any, stateDirectory: string, mobileAccess: MobileAccessService): () => void {
  const rewind = new RewindStore(join(stateDirectory, 'control-rewind'))
  const pending = new Map<string, PendingApproval>()

  const listener = (request: any): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> => {
    const id = randomUUID()
    const sessionId = typeof request?.agent?.session?.id === 'string' ? request.agent.session.id : ''
    return new Promise(resolveOutcome => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const settle = (outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        pending.delete(id)
        resolveOutcome(outcome)
      }
      pending.set(id, {
        id, sessionId,
        toolName: typeof request?.toolName === 'string' ? request.toolName : 'tool',
        reason: typeof request?.reason === 'string' ? request.reason : '',
        createdAt: Date.now(),
        settle,
      })
      timer = setTimeout(() => settle('unavailable'), APPROVAL_TIMEOUT_MS)
      const signal: AbortSignal | undefined = request?.signal
      if (signal !== undefined) {
        if (signal.aborted) settle('cancelled')
        else signal.addEventListener('abort', () => settle('cancelled'), { once: true })
      }
    })
  }

  const off = typeof ctx?.on === 'function' ? ctx.on('approval/request', listener) : undefined

  const definition: MobileExtensionDefinition = {
    schemaVersion: 1,
    id: 'metasteer-control',
    name: 'Metasteer control',
    version: '0.8.1',
    description: 'Paired approval bridge and git-like workspace rewind',
    routes: [
      {
        method: 'GET', path: 'version',
        async handle() {
          return {
            ok: true,
            version: '0.8.1',
            features: ['approvals', 'rewind', 'file-read', 'desktop-images'],
          }
        },
      },
      {
        method: 'GET', path: 'file/read',
        async handle(request) {
          ensurePaired(request.deviceId)
          const workspace = request.query.get('workspace') ?? ''
          const path = request.query.get('path') ?? ''
          if (workspace.length === 0 || path.length === 0) throw new Error('missing query')
          const root = await realpath(workspace)
          const rawTarget = isAbsolute(path) ? path : resolve(root, path)
          const target = await realpath(rawTarget)
          if (!inside(root, target)) throw new Error('path is outside workspace')
          const info = await stat(target)
          if (!info.isFile()) throw new Error('not a file')
          if (info.size > 16 * 1024 * 1024) throw new Error('file is too large')
          const mime: Record<string, string> = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
            '.webp': 'image/webp', '.pdf': 'application/pdf', '.json': 'application/json',
            '.md': 'text/markdown', '.txt': 'text/plain', '.swift': 'text/plain', '.ts': 'text/plain',
            '.js': 'text/plain', '.py': 'text/plain', '.sh': 'text/plain', '.css': 'text/plain',
            '.html': 'text/plain',
          }
          const contentType = mime[extname(target).toLowerCase()] ?? 'application/octet-stream'
          return { status: 200, contentType, body: await readFile(target) }
        },
      },
      {
        method: 'GET', path: 'approvals',
        async handle() {
          const now = Date.now()
          return json({
            approvals: [...pending.values()].map(item => ({
              id: item.id, sessionId: item.sessionId, toolName: item.toolName,
              reason: item.reason, createdAt: item.createdAt, ageMs: now - item.createdAt,
            })),
          })
        },
      },
      {
        method: 'POST', path: 'approvals/decide',
        async handle(request) {
          const body = bodyObject(request.body)
          const id = text(body.id, 'id', 64)
          const outcome = text(body.outcome, 'outcome', 32)
          if (outcome !== 'allowed-once' && outcome !== 'rejected') throw new Error('outcome is invalid')
          const item = pending.get(id)
          if (item === undefined) return json({ ok: false, error: 'unknown approval' }, 404)
          item.settle(outcome)
          return json({ ok: true, outcome })
        },
      },
      {
        method: 'POST', path: 'rewind/snapshot',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const workspace = text(body.workspace, 'workspace', 4096)
          const sessionId = text(body.sessionId, 'sessionId', 200)
          const turn = integer(body.turn, 'turn')
          const seq = integer(body.seq, 'seq', 0)
          const snapshot = await rewind.snapshot(workspace, sessionId, turn, seq)
          return json({ ok: true, ...snapshot })
        },
      },
      {
        method: 'GET', path: 'rewind/timeline',
        async handle(request) {
          ensurePaired(request.deviceId)
          const workspace = request.query.get('workspace') ?? ''
          const sessionId = request.query.get('sessionId') ?? ''
          if (workspace.length === 0 || sessionId.length === 0) throw new Error('missing query')
          return json({ ok: true, snapshots: await rewind.timeline(workspace, sessionId) })
        },
      },
      {
        method: 'GET', path: 'rewind/diff',
        async handle(request) {
          ensurePaired(request.deviceId)
          const workspace = request.query.get('workspace') ?? ''
          const commit = request.query.get('commit') ?? ''
          const path = request.query.get('path') ?? ''
          if (workspace.length === 0 || commit.length === 0 || path.length === 0) throw new Error('missing query')
          return json({ ok: true, patch: await rewind.diff(workspace, commit, path) })
        },
      },
      {
        method: 'POST', path: 'rewind/restore',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const workspace = text(body.workspace, 'workspace', 4096)
          const sessionId = text(body.sessionId, 'sessionId', 200)
          const commit = text(body.commit, 'commit', 64)
          const rawPaths = body.paths
          if (rawPaths !== undefined && (!Array.isArray(rawPaths) || rawPaths.some(item => typeof item !== 'string'))) throw new Error('paths is invalid')
          const result = await rewind.restore(workspace, sessionId, commit, rawPaths as string[] | undefined)
          return json({ ok: true, ...result })
        },
      },
    ],
  }

  const unregister = mobileAccess.registerExtension(definition)
  return () => {
    if (typeof off === 'function') off()
    unregister()
    for (const item of pending.values()) item.settle('cancelled')
  }
}

function ensurePaired(deviceId: string): void {
  if (typeof deviceId !== 'string' || deviceId.length === 0) throw new Error('not paired')
}
