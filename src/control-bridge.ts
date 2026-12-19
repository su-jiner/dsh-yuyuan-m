/**
 * Mobile control bridge shipped inside dsh-yuyuan-m.
 *
 * Two capabilities that the plain HTTP RPC surface cannot express:
 *  - approval decisions: Host `approval/request` waterfall, parked until the
 *    paired phone answers through an authenticated gateway route;
 *  - git-like workspace rewind: per-workspace shadow git repository, snapshots
 *    requested by the app at turn boundaries, restore with a safety backup.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { MobileAccessService, MobileExtensionDefinition } from './extensions.js'
import { HostMetricsSampler } from './host-metrics.js'

const run = promisify(execFile)
const APPROVAL_TIMEOUT_MS = 10 * 60_000
const GIT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 32 * 1024 * 1024
const MAX_PATHS = 500
const CONTROL_BRIDGE_VERSION = '0.9.1'
const CONTROL_BRIDGE_FEATURES = [
  'approvals', 'rewind', 'file-read', 'computer-images', 'agent-teams', 'dsh-context',
  'host-metrics', 'remote-status', 'approval-tool-calls', 'workspace-changes', 'workspace-state', 'workspace-create', 'workspace-delete',
  'session-delete', 'session-delete-full', 'session-unarchive', 'session-cleanup', 'providers-sync',
  'fs-browse', 'fs-search', 'fs-mkdir', 'workspace-create-outside-home', 'harness-chat',
  'harness-catalog', 'harness-services', 'harness-events', 'harness-configs',
  'harness-providers', 'harness-inspect', 'harness-rpc', 'harness-rpc-invoke', 'harness-tools', 'harness-tools-execute',
  'agent-teams-state', 'agent-teams-plan', 'agent-teams-halt',
  'harness-rc4-complete', 'harness-rc4-streams', 'approval-display', 'approval-countdown',
  'session-search', 'workspace-files', 'terminal-control', 'connectors', 'cua-access',
  'jobs-detail', 'schedule-catalog', 'deliverables-control', 'workflow-control',
  'quotes', 'feedback', 'action-cards', 'subagents', 'agent-presets', 'auto-review',
  'read-aloud', 'skills', 'mcp-manager', 'settings-write',
] as const

/** What the host can truthfully say about its current remote entry. */
export interface ControlBridgeRemoteStatus {
  /** Canonical LAN instance id of this Host (used by clients to match account P2P hosts). */
  readonly hostInstanceId?: string
  readonly frp?: {
    readonly enabled: boolean
    readonly state: string
    readonly origin?: string
    /** The public entry answered this host and advertised its identity. */
    readonly verified?: boolean
    /** Stable FRP failure code (`frp_start_timeout`, `frp_remote_port_in_use`, …). */
    readonly errorCode?: string
  }
  readonly p2p?: unknown
  /** Host 远程开关状态：未开启时客户端应识别为未授权并等待用户开启，不得当作远程已就绪。 */
  readonly remoteAccess?: {
    readonly authorized: boolean
    readonly ready: boolean
    readonly provider?: string
  }
  /** Saved phone-side connection preference; missing means the legacy default (LAN first). */
  readonly connect?: {
    readonly preferLan?: boolean
    readonly autoReconnect?: boolean
  }
  /** LAN gateway state, so the app can offer “LAN first, remote as backup” truthfully. */
  readonly lan?: {
    readonly enabled: boolean
    readonly origin?: string
    readonly port?: number
  }
}

interface PendingApproval {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly reason: string
  readonly displayReason?: string | undefined
  readonly approveLabel?: string | undefined
  readonly rejectLabel?: string | undefined
  readonly rememberLabel?: string | undefined
  readonly createdAt: number
  readonly expiresAt: number
  readonly toolCallId: string | null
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

// MARK: - Model provider bridge (Metasteer ⇄ DeepSeek Harness llm-pi-ai)
//
// The phone owns the provider catalog and the API key. Pairing a phone with this
// harness lets the key be written into the harness credential store as well, so
// the provider becomes selectable in Harness immediately. The key never goes to
// the Metasteer account server.

const HARNESS_PROVIDER_NS = 'llm-pi-ai'
const HARNESS_PROVIDER_PREFIX = 'mt-'
const HARNESS_LOCAL_NO_KEY = 'metasteer-local-no-key'

function harnessProviderRoute(providerId: string): string {
  const raw = providerId.trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(raw)) throw new Error('providerId is invalid')
  return `${HARNESS_PROVIDER_PREFIX}${raw}`
}

function harnessProviderEnv(route: string): string {
  return `MT_${route.slice(HARNESS_PROVIDER_PREFIX.length).toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
}

function harnessModelId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) throw new Error('model.id is invalid')
  return value.trim()
}

function harnessProviderProfile(input: Record<string, unknown>, route: string): Record<string, unknown> {
  const displayName = text(input.displayName, 'displayName', 80).trim()
  const baseURL = text(input.baseURL, 'baseURL', 2048).trim().replace(/\/+$/u, '')
  if (!/^https?:\/\//iu.test(baseURL)) throw new Error('baseURL must be http(s)')
  const rawModels = input.models
  if (!Array.isArray(rawModels) || rawModels.length === 0) throw new Error('models is empty')
  const models = rawModels.slice(0, 200).map((model: unknown) => {
    if (model === null || typeof model !== 'object' || Array.isArray(model)) throw new Error('model is invalid')
    const row = model as Record<string, unknown>
    const id = harnessModelId(row.id)
    const name = typeof row.name === 'string' && row.name.trim().length > 0 ? row.name.trim().slice(0, 200) : id
    return { id, name }
  })
  const requestedApi = typeof input.api === 'string' ? input.api : ''
  const api = requestedApi === 'anthropic-messages' || requestedApi === 'openai-responses'
    ? requestedApi
    : 'openai-completions'
  return {
    displayName,
    apiKeyEnv: harnessProviderEnv(route),
    baseURL,
    api,
    models,
  }
}

function harnessSettings(ctx: any): { settings: any; row: any } {
  const settings = optionalService(ctx, 'settings')
  if (settings === undefined
    || typeof settings.describe !== 'function'
    || typeof settings.mutate !== 'function') {
    throw new Error('电脑端设置服务不可用')
  }
  const rows = settings.describe({ redactSecrets: true })
  const row = Array.isArray(rows) ? rows.find((item: any) => item?.ns === HARNESS_PROVIDER_NS) : undefined
  if (row === undefined) throw new Error('电脑端未启用多提供商能力，请先在 DeepSeek Harness 设置中打开模型设置')
  return { settings, row }
}

async function setHarnessCredential(ctx: any, ref: string, secret: string): Promise<void> {
  const credentials = optionalService(ctx, 'credentials')
  if (credentials === undefined || typeof credentials.set !== 'function') throw new Error('电脑端凭据服务不可用')
  await credentials.set(ref, secret)
}

async function unsetHarnessCredential(ctx: any, ref: string): Promise<void> {
  const credentials = optionalService(ctx, 'credentials')
  if (credentials === undefined || typeof credentials.unset !== 'function') return
  try { await credentials.unset(ref) } catch {}
}

async function upsertHarnessProvider(ctx: any, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const route = harnessProviderRoute(text(input.providerId, 'providerId', 64))
  const profile = harnessProviderProfile(input, route)
  const key = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (key.length > 0) {
    await setHarnessCredential(ctx, String(profile.apiKeyEnv), key)
  } else if (input.hasKey === false) {
    await setHarnessCredential(ctx, String(profile.apiKeyEnv), HARNESS_LOCAL_NO_KEY)
  }
  const { settings, row } = harnessSettings(ctx)
  await settings.mutate(
    HARNESS_PROVIDER_NS,
    [{ op: 'set', path: ['providers', route], value: profile }],
    row.revision,
  )
  return { route, profile }
}

async function removeHarnessProvider(ctx: any, providerId: string): Promise<Record<string, unknown>> {
  const route = harnessProviderRoute(providerId)
  const { settings, row } = harnessSettings(ctx)
  const profile = row.user?.providers?.[route]
  await settings.mutate(
    HARNESS_PROVIDER_NS,
    [{ op: 'unset', path: ['providers', route] }],
    row.revision,
  )
  if (typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv.startsWith('MT_')) {
    await unsetHarnessCredential(ctx, profile.apiKeyEnv)
  }
  return { route }
}

async function syncAllHarnessProviders(ctx: any, inputs: unknown): Promise<Record<string, unknown>> {
  if (!Array.isArray(inputs)) throw new Error('providers is invalid')
  const { settings, row } = harnessSettings(ctx)
  const merged: Record<string, unknown> = { ...(row.user?.providers ?? {}) }
  const routes: string[] = []
  for (const input of inputs.slice(0, 80)) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue
    const item = input as Record<string, unknown>
    const route = harnessProviderRoute(text(item.providerId, 'providerId', 64))
    const profile = harnessProviderProfile(item, route)
    const key = typeof item.apiKey === 'string' ? item.apiKey.trim() : ''
    if (key.length > 0) {
      await setHarnessCredential(ctx, String(profile.apiKeyEnv), key)
    } else if (item.hasKey === false) {
      await setHarnessCredential(ctx, String(profile.apiKeyEnv), HARNESS_LOCAL_NO_KEY)
    }
    merged[route] = profile
    routes.push(route)
  }
  if (routes.length === 0) return { ok: true, synced: 0, routes: [] }
  await settings.mutate(
    HARNESS_PROVIDER_NS,
    [{ op: 'set', path: ['providers'], value: merged }],
    row.revision,
  )
  return { ok: true, synced: routes.length, routes }
}

function listHarnessProviders(ctx: any): Record<string, unknown> {
  const { row } = harnessSettings(ctx)
  const raw = row.user?.providers ?? {}
  const providers = Object.entries(raw).map(([route, value]: [string, any]) => ({
    route,
    providerId: route.startsWith(HARNESS_PROVIDER_PREFIX) ? route.slice(HARNESS_PROVIDER_PREFIX.length) : route,
    displayName: typeof value?.displayName === 'string' ? value.displayName : route,
    baseURL: typeof value?.baseURL === 'string' ? value.baseURL : '',
    api: typeof value?.api === 'string' ? value.api : '',
    models: Array.isArray(value?.models) ? value.models.map((model: any) => model?.id).filter((id: any) => typeof id === 'string') : [],
  }))
  let loaded: any[] = []
  try {
    const llm = optionalService(ctx, 'llm')
    if (llm !== undefined && typeof llm.listProviders === 'function') loaded = llm.listProviders()
  } catch {}
  return {
    ok: true,
    namespace: HARNESS_PROVIDER_NS,
    providers,
    loaded: loaded.map((provider: any) => ({
      id: typeof provider?.id === 'string' ? provider.id : '',
      name: typeof provider?.name === 'string' ? provider.name : '',
      models: Array.isArray(provider?.models) ? provider.models.length : 0,
    })).filter((provider: any) => provider.id.length > 0),
  }
}

/**
 * Pure model chat for a paired device model.
 *
 * This route intentionally passes no `tools` array: selecting a device model in
 * the mobile "chat" mode must behave like a normal model conversation, not a
 * Harness agent run. The Host's own LLM service still performs the real provider
 * call, so keys, routes and usage accounting stay on the computer.
 */
async function chatWithHarnessModel(ctx: any, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const llm = optionalService(ctx, 'llm')
  if (llm === undefined || typeof llm.stream !== 'function') throw new Error('电脑端模型服务不可用')
  const provider = text(body.provider, 'provider', 200)
  const model = text(body.model, 'model', 200)
  const rawMessages = body.messages
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > 60) throw new Error('messages is invalid')

  const messages: any[] = []
  for (const [index, item] of rawMessages.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('message is invalid')
    const row = item as Record<string, unknown>
    const role = row.role === 'assistant' ? 'assistant' : 'user'
    const content = typeof row.content === 'string' ? row.content : ''
    const trimmed = content.trim()
    if (trimmed.length === 0) continue
    if (trimmed.length > 20000) throw new Error('message is too long')
    if (role === 'assistant') {
      const sourceProvider = typeof row.provider === 'string' && row.provider.length > 0 ? row.provider : provider
      const sourceModel = typeof row.model === 'string' && row.model.length > 0 ? row.model : model
      messages.push({
        role: 'assistant',
        id: `dsh-mobile-chat-${index}`,
        content: [{ type: 'text', text: trimmed }],
        source: { kind: 'model', provider: sourceProvider, model: sourceModel },
      })
    } else {
      messages.push({ role: 'user', content: [{ type: 'text', text: trimmed }] })
    }
  }
  if (messages.length === 0) throw new Error('messages is empty')

  const rawSystem = typeof body.system === 'string' ? body.system.trim() : ''
  const system = rawSystem.length > 0 ? rawSystem.slice(0, 8192) : undefined

  let output = ''
  let usage: Record<string, unknown> | undefined
  let finishKind = 'stop'
  for await (const chunk of llm.stream({ provider, model, messages, system, maxTokens: 4096 })) {
    if (chunk === null || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      output += chunk.text
    } else if (chunk.type === 'usage' && chunk.usage !== undefined) {
      usage = chunk.usage
    } else if (chunk.type === 'finish') {
      finishKind = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : 'stop'
      if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
        const failure = chunk.reason?.failure
        throw new Error(typeof failure?.message === 'string' ? failure.message : String(failure?.code ?? '模型生成失败'))
      }
    }
  }

  const trimmed = output.trim()
  if (trimmed.length === 0) throw new Error('模型没有返回内容')
  return { ok: true, text: trimmed, provider, model, finish: finishKind, usage }
}


async function workspaceRoot(path: string): Promise<string> {
  const root = await realpath(path)
  return root
}

async function isDirectoryPath(target: string): Promise<boolean> {
  try { return (await stat(target)).isDirectory() } catch { return false }
}

function parentPath(target: string): string | undefined {
  const parent = resolve(target, '..')
  return parent === target ? undefined : parent
}

function directoryEntry(target: string, name: string): { name: string; path: string; kind: 'directory' } {
  return { name, path: join(target, name), kind: 'directory' }
}

/** 跨平台根目录：macOS 根/家目录/外接卷，Windows 盘符，Linux 根/挂载点。 */
async function hostRoots(): Promise<Array<{ name: string; path: string; kind: string }>> {
  const roots: Array<{ name: string; path: string; kind: string }> = []
  const push = (name: string, path: string, kind: string) => {
    if (!roots.some((item) => item.path === path)) roots.push({ name, path, kind })
  }
  const os = platform()
  if (os === 'win32') {
    const systemDrive = process.env.SystemDrive ?? 'C:'
    for (let i = 0; i < 26; i += 1) {
      const letter = String.fromCharCode(65 + i)
      const drive = `${letter}:\\`
      if (drive.toLowerCase().startsWith(systemDrive.toLowerCase()) || await isDirectoryPath(drive)) {
        push(`${letter}: 盘`, drive, 'drive')
      }
    }
  } else {
    push('根目录', '/', 'root')
    push('用户目录', homedir(), 'home')
    if (os === 'darwin') {
      push('外接卷', '/Volumes', 'volumes')
      try {
        const volumes = await readdir('/Volumes', { withFileTypes: true })
        for (const entry of volumes) {
          if (entry.isDirectory() || entry.isSymbolicLink()) push(entry.name, join('/Volumes', entry.name), 'volume')
        }
      } catch {}
    } else {
      push('挂载点', '/mnt', 'mounts')
      push('媒体', '/media', 'media')
      push('用户列表', '/home', 'home')
      // Linux 桌面把磁盘挂在 /media/<user>/<disk> 或 /run/media/<user>/<disk>，
      // 直接列出来，手机端不用自己猜路径。
      for (const base of ['/media', '/run/media']) {
        let users: import('node:fs').Dirent[] = []
        try {
          users = await readdir(base, { withFileTypes: true })
        } catch {
          continue
        }
        for (const user of users) {
          if (!user.isDirectory()) continue
          const userDir = join(base, user.name)
          try {
            const volumes = await readdir(userDir, { withFileTypes: true })
            for (const volume of volumes) {
              if (volume.isDirectory() || volume.isSymbolicLink()) push(volume.name, join(userDir, volume.name), 'volume')
            }
          } catch {}
        }
      }
    }
  }
  return roots
}

async function listDirectory(input: string | undefined, query: string, limit: number) {
  const target = input === undefined ? homedir() : resolve(input)
  if (!isAbsolute(target)) throw new Error('path must be absolute')
  let dirs
  try {
    dirs = await readdir(target, { withFileTypes: true })
  } catch (error) {
    // 目录读不到时给出可诊断的真实原因，让手机端能提示「授予完全磁盘访问权限」。
    // 注意：网关会把任何抛出的 Error 统一压成 500 internal_error，
    // 所以这里不抛，改为把原因放在返回值里，由路由原样回给手机端。
    const code = (error as NodeJS.ErrnoException).code
    const reason = code === 'EACCES' || code === 'EPERM'
      ? `permission-denied:${target}`
      : code === 'ENOENT'
        ? `not-found:${target}`
        : `unreadable:${target}`
    return {
      path: target,
      parent: parentPath(target),
      entries: [] as Array<{ name: string; path: string; kind: string }>,
      files: [] as Array<{ name: string; path: string }>,
      fileCount: 0,
      error: reason,
    }
  }
  const entries = dirs
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => query.length === 0 || name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .slice(0, limit)
  // 目录里的文件也要能看见：文件夹用于选择工作区，文件用于确认真实内容存在。
  const files = dirs
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => query.length === 0 || name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .slice(0, Math.min(limit, 200))
  return {
    path: target,
    parent: parentPath(target),
    entries: entries.map((name) => directoryEntry(target, name)),
    files: files.map((name) => ({ name, path: join(target, name) })),
    fileCount: files.length,
    error: undefined as string | undefined,
  }
}

async function nativeFolderSearch(root: string, query: string, limit: number) {
  const needle = query.trim().toLowerCase()
  let lines: string[] = []
  if (platform() === 'darwin') {
    const escaped = query.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const { stdout } = await run(
      'mdfind',
      ['-onlyin', root, `kMDItemFSName == "*${escaped}*"c`],
      { timeout: 8_000, maxBuffer: 4 * 1024 * 1024 },
    )
    lines = stdout.split('\n')
  } else if (platform() === 'linux') {
    const escaped = query.trim().replace(/[*?[\]\\]/g, (char) => `\\${char}`)
    const { stdout } = await run(
      'find',
      [root, '-maxdepth', '6', '-type', 'd', '-iname', `*${escaped}*`],
      { timeout: 12_000, maxBuffer: 4 * 1024 * 1024 },
    )
    lines = stdout.split('\n')
  } else {
    return []
  }
  const results: Array<{ name: string; path: string; kind: 'directory' }> = []
  for (const raw of lines) {
    const candidate = raw.trim()
    if (candidate.length === 0 || candidate === root || !inside(root, candidate)) continue
    if (candidate.split(/[\\/]/).some((segment) => segment === 'node_modules' || segment === '.git' || segment === '$RECYCLE.BIN')) continue
    try {
      const info = await stat(candidate)
      if (!info.isDirectory()) continue
    } catch {
      continue
    }
    if (!basename(candidate).toLowerCase().includes(needle)) continue
    results.push(directoryEntry(parentPath(candidate) ?? root, basename(candidate)))
    if (results.length >= limit) break
  }
  return results
}

async function searchDirectories(rootInput: string | undefined, query: string, limit: number) {
  if (query.trim().length === 0) throw new Error('query is required')
  const root = resolve(rootInput === undefined ? homedir() : rootInput)
  if (!isAbsolute(root)) throw new Error('path must be absolute')
  const needle = query.trim().toLowerCase()
  const results: Array<{ name: string; path: string; kind: 'directory' }> = []

  // macOS / Linux 优先使用系统索引/原生 find，避免在根目录逐层 readdir 导致超时。
  try {
    const nativeResults = await nativeFolderSearch(root, query, limit)
    if (nativeResults.length > 0) return { root, query, entries: nativeResults }
    if (platform() === 'darwin' || platform() === 'linux') return { root, query, entries: [] }
  } catch {
    // 索引不可用时退回受控广度扫描，保留跨平台能力。
  }

  let scanned = 0
  const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }]
  while (queue.length > 0 && results.length < limit && scanned < 6000) {
    const current = queue.shift() as { path: string; depth: number }
    let entries
    try { entries = await readdir(current.path, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      scanned += 1
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'Library' || entry.name === '$RECYCLE.BIN') continue
      const child = join(current.path, entry.name)
      if (entry.name.toLowerCase().includes(needle)) results.push(directoryEntry(current.path, entry.name))
      if (results.length >= limit) break
      if (current.depth < 5) queue.push({ path: child, depth: current.depth + 1 })
    }
  }
  return { root, query, entries: results }
}

function inside(root: string, candidate: string): boolean {
  if (candidate === root) return true
  if (root === sep) return candidate.startsWith(sep)
  return candidate.startsWith(`${root}${sep}`)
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

function optionalService(ctx: any, key: string): any {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    if (viaGet !== undefined) return viaGet
    return ctx?.[key]
  } catch {
    try {
      return ctx?.[key]
    } catch {
      return undefined
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function harnessErrorDetail(error: unknown): Record<string, unknown> | null {
  if (error === null || typeof error !== 'object') return null
  const item = error as Record<string, unknown>
  const detail: Record<string, unknown> = {}
  if (typeof item.name === 'string') detail.name = item.name
  if (typeof item.code === 'string') detail.code = item.code
  if (typeof item.message === 'string') detail.message = item.message
  if (item.details !== undefined) {
    try {
      detail.details = JSON.parse(JSON.stringify(item.details))
    } catch {}
  }
  return Object.keys(detail).length === 0 ? null : detail
}

function harnessLiveServiceKeys(ctx: any): string[] {
  try {
    const reflect = optionalService(ctx, 'reflect')
    const props = reflect?.props
    if (props !== null && typeof props === 'object') return Object.keys(props).sort()
  } catch {}
  return []
}

function harnessAgent(ctx: any, sessionId: string): any {
  try {
    const registry = optionalService(ctx, 'agents')
    if (registry !== undefined && typeof registry.get === 'function') return registry.get(sessionId)
  } catch {}
  return undefined
}

function harnessInspect(
  ctx: any,
  provider: string,
  method: string,
  input: unknown,
  signal: AbortSignal,
  platform: 'host' | 'client' = 'host',
  agent?: any,
): Promise<unknown> {
  const inspect = optionalService(ctx, 'cordisInspect')
  if (inspect === undefined || typeof inspect.query !== 'function') {
    return Promise.reject(new Error('cordisInspect service is unavailable'))
  }
  return inspect.query(platform, provider, method, input as any, agent as any, signal)
}

export function harnessJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined
  const kind = typeof value
  if (value === null || kind === 'string' || kind === 'boolean') return value
  if (kind === 'number') return Number.isFinite(value as number) ? value : null
  if (kind === 'bigint') return (value as bigint).toString()
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return undefined
  if (Array.isArray(value)) {
    // 单次遍历直接构造紧凑数组，避免 map 临时数组 + filter 二次遍历。
    const out: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const next = harnessJsonSafe(value[index], depth + 1)
      if (next !== undefined) out.push(next)
    }
    return out
  }
  if (kind === 'object') {
    const out: Record<string, unknown> = {}
    for (const key in value as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue
      const next = harnessJsonSafe((value as Record<string, unknown>)[key], depth + 1)
      if (next !== undefined) out[key] = next
    }
    return out
  }
  return String(value)
}

function harnessToolDefinitions(ctx: any, agent?: any): Array<Record<string, unknown>> {
  try {
    const tools = optionalService(ctx, 'tools')
    if (tools === undefined || typeof tools.getAll !== 'function') return []
    const all = tools.getAll(agent) ?? []
    return Array.from(all, (tool: any) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: harnessJsonSafe(tool.parameters ?? {}),
      output: tool.output === undefined ? null : harnessJsonSafe(tool.output),
      timeoutMs: tool.timeoutMs ?? null,
      host: tool.host ?? null,
      deferLoading: tool.deferLoading === true,
      hasGuidance: tool.guidance !== undefined,
      presentCall: typeof tool.presentCall === 'function',
      presentResult: typeof tool.presentResult === 'function',
    }))
  } catch {
    return []
  }
}

function harnessRpcDescriptors(ctx: any): Array<Record<string, unknown>> {
  try {
    const typert = optionalService(ctx, 'typert')
    const local = typert?.local
    if (local === undefined || typeof local.list !== 'function') return []
    const list = local.list() ?? []
    return Array.from(list, (d: any) => ({
      endpoint: `${d.namespace}/${d.method}`,
      id: d.id,
      service: d.service,
      namespace: d.namespace,
      method: d.method,
      mode: d.mode === 'stream' ? 'stream' : 'unary',
      invocation: d.invocation?.kind ?? 'direct',
      parameters: Array.isArray(d.parameters)
        ? d.parameters.map((p: any) => ({
            name: p.name,
            wire: p.wire ?? p.name,
            source: p.source ?? 'json',
            required: p.acceptsUndefined !== true,
            description: p.description ?? null,
            lookup: p.lookup ?? null,
          }))
        : [],
      description: d.description ?? null,
      hasUplink: d.uplink !== undefined,
      supportsCancellation: d.cancellation !== undefined,
    }))
  } catch {
    return []
  }
}

/** Host 只提供 archiveSession，没有反向 RPC；这里复用官方 workspaceRegistry 的持久化归档集合。 */
async function unarchiveSession(ctx: any, sessionId: string): Promise<'ui' | 'registry'> {
  const ui = optionalService(ctx, 'uiWorkspace')
  if (ui !== undefined && typeof ui.unarchiveSession === 'function') {
    await ui.unarchiveSession(sessionId)
    return 'ui'
  }
  const registry = optionalService(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.unarchiveSession === 'function') {
    await registry.unarchiveSession(sessionId)
    return 'registry'
  }
  if (registry === undefined
    || typeof registry.enqueueOperation !== 'function'
    || typeof registry.requireState !== 'function'
    || typeof registry.setState !== 'function') {
    throw new Error('workspaceRegistry service is unavailable')
  }
  await registry.enqueueOperation(async () => {
    const state = registry.requireState()
    const archived: unknown = state?.archivedSessionIds
    if (!Array.isArray(archived) || !archived.includes(sessionId)) return
    await registry.setState({
      ...state,
      archivedSessionIds: archived.filter((id: unknown) => id !== sessionId),
    })
  })
  return 'registry'
}

export function installControlBridge(
  ctx: any,
  stateDirectory: string,
  mobileAccess: MobileAccessService,
  remoteStatus?: () => ControlBridgeRemoteStatus | undefined | Promise<ControlBridgeRemoteStatus | undefined>,
): () => void {
  const rewind = new RewindStore(join(stateDirectory, 'control-rewind'))
  const pending = new Map<string, PendingApproval>()
  const hostMetrics = new HostMetricsSampler()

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
      const createdAt = Date.now()
      pending.set(id, {
        id, sessionId,
        toolName: typeof request?.toolName === 'string' ? request.toolName : 'tool',
        reason: typeof request?.reason === 'string' ? request.reason : '',
        displayReason: approvalDisplayReason(request),
        approveLabel: typeof request?.approveLabel === 'string' ? request.approveLabel : undefined,
        rejectLabel: typeof request?.rejectLabel === 'string' ? request.rejectLabel : undefined,
        rememberLabel: typeof request?.rememberLabel === 'string' ? request.rememberLabel : undefined,
        createdAt,
        expiresAt: createdAt + APPROVAL_TIMEOUT_MS,
        toolCallId: approvalToolCallId(request),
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

  /**
   * Host 的 session/list 只能归档，没有物理删除。真正的删除必须同时处理：
   * 1) 运行中的 Agent 拒绝删除；空闲 Agent 先按 fiber 顺序卸载，关闭持久化 writer；
   * 2) 从 `ctx.sessions.store` detach，避免磁盘删除后仍以 ghost 行出现；
   * 3) 从每个 workspace 的 sessionIds detach；
   * 4) 从 workspaceRegistry 的 archived/pinned 集合移除；
   * 5) 删除 `$DSH_HOME/sessions/<workspace>/<sessionId>` 与投影缓存。
   * 只允许精确的 `session-<uuid>`，拒绝路径穿越。
   */
  async function deleteSessionFiles(sessionId: string): Promise<string[]> {
    if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) throw new Error('sessionId is invalid')
    const dirs = await findSessionDirectories(sessionId)
    for (const directory of dirs) await rm(directory, { recursive: true, force: true })
    return dirs
  }

  async function findSessionDirectories(sessionId: string): Promise<string[]> {
    if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) throw new Error('sessionId is invalid')
    const roots = [join(homedir(), '.dsh', 'sessions')]
    const dshHome = process.env.DSH_HOME?.trim()
    if (dshHome !== undefined && dshHome.length > 0) roots.push(join(dshHome, 'sessions'))
    const matches: string[] = []
    for (const root of [...new Set(roots)]) {
      let groups: string[]
      try {
        groups = await readdir(root)
      } catch {
        continue
      }
      for (const group of groups) {
        if (group.startsWith('.')) continue
        const candidate = join(root, group, sessionId)
        try {
          const info = await stat(candidate)
          if (info.isDirectory()) matches.push(candidate)
        } catch {}
      }
    }
    return matches
  }

  async function detachWorkspaceRecords(ctx: any, sessionId: string): Promise<number> {
    const registry = optionalService(ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return 0
    let removed = 0
    for (const workspace of registry.list()) {
      try {
        const ids: unknown = workspace?.sessionIds
        if (Array.isArray(ids) && ids.includes(sessionId) && typeof workspace.detachSession === 'function') {
          await workspace.detachSession(sessionId)
          removed += 1
        }
      } catch {}
    }
    return removed
  }

  async function removeRegistryReferences(ctx: any, sessionId: string): Promise<{ archived: boolean; pinned: boolean }> {
    const registry = optionalService(ctx, 'workspaceRegistry')
    if (registry === undefined
      || typeof registry.enqueueOperation !== 'function'
      || typeof registry.requireState !== 'function'
      || typeof registry.setState !== 'function') {
      return { archived: false, pinned: false }
    }
    let archived = false
    let pinned = false
    await registry.enqueueOperation(async () => {
      const state = registry.requireState()
      const archivedIds: unknown = state?.archivedSessionIds
      const pinnedIds: unknown = state?.pinnedSessionIds
      const nextArchived = Array.isArray(archivedIds) ? archivedIds.filter((id: unknown) => id !== sessionId) : []
      const nextPinned = Array.isArray(pinnedIds) ? pinnedIds.filter((id: unknown) => id !== sessionId) : []
      archived = Array.isArray(archivedIds) && archivedIds.length !== nextArchived.length
      pinned = Array.isArray(pinnedIds) && pinnedIds.length !== nextPinned.length
      if (archived || pinned) {
        await registry.setState({ ...state, archivedSessionIds: nextArchived, pinnedSessionIds: nextPinned })
      }
    })
    return { archived, pinned }
  }

  async function disposeIdleSessionAgent(ctx: any, sessionId: string): Promise<boolean> {
    const agents = optionalService(ctx, 'agents')
    const agent = agents?.get?.(sessionId)
    if (agent === undefined) return false
    if (agent.status === 'running') throw new Error('session is running; stop it before deleting')
    const fiber = agent?.ctx?.fiber
    if (fiber?._unload === undefined) throw new Error('session agent could not be stopped')
    try {
      await fiber._unload()
      return true
    } catch (error) {
      throw new Error(`session agent could not be stopped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function detachLiveSession(ctx: any, sessionId: string): boolean {
    const sessions = optionalService(ctx, 'sessions')
    const entry = sessions?.store?.get?.(sessionId)
    if (entry?.detach === undefined) return false
    try {
      entry.detach()
      return true
    } catch {
      return false
    }
  }

  async function removeProjectionCache(sessionId: string): Promise<number> {
    if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) return 0
    const roots = [join(homedir(), '.dsh')]
    const dshHome = process.env.DSH_HOME?.trim()
    if (dshHome !== undefined && dshHome.length > 0) roots.push(dshHome)
    let removed = 0
    for (const root of [...new Set(roots)]) {
      const sessionsDir = join(root, 'storages', 'session_projcache', 'sessions')
      let entries: string[]
      try {
        entries = await readdir(sessionsDir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry !== `${sessionId}.json` && entry !== `${sessionId}.json.tmp`) continue
        try {
          await rm(join(sessionsDir, entry), { force: true })
          removed += 1
        } catch {}
      }
    }
    return removed
  }

  /**
   * Host 在 dispose 后仍可能把内存里的 projection 再写回 cache，单次 rm 会留下
   * 一个“删除成功、磁盘还在”的假象。这里按真实写回窗口做多次清理并复核，
   * 只有确认所有 cache 文件不存在才返回。
   */
  async function removeProjectionCacheStable(sessionId: string): Promise<number> {
    let removed = 0
    for (const delayMs of [0, 250, 800]) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      removed += await removeProjectionCache(sessionId)
    }
    const leftovers = await projectionCacheFiles(sessionId)
    if (leftovers.length > 0) {
      throw new Error(`session projection cache still exists: ${leftovers.join(', ')}`)
    }
    return removed
  }

  async function projectionCacheFiles(sessionId: string): Promise<string[]> {
    if (!/^session-[A-Za-z0-9-]{1,96}$/u.test(sessionId)) return []
    const roots = [join(homedir(), '.dsh')]
    const dshHome = process.env.DSH_HOME?.trim()
    if (dshHome !== undefined && dshHome.length > 0) roots.push(dshHome)
    const matches: string[] = []
    for (const root of [...new Set(roots)]) {
      const sessionsDir = join(root, 'storages', 'session_projcache', 'sessions')
      for (const name of [`${sessionId}.json`, `${sessionId}.json.tmp`]) {
        try {
          await stat(join(sessionsDir, name))
          matches.push(join(sessionsDir, name))
        } catch {}
      }
    }
    return matches
  }

  async function sessionStillExists(ctx: any, sessionId: string): Promise<boolean> {
    const sessions = optionalService(ctx, 'sessions')
    const live = sessions?.get?.(sessionId)
    // A live runtime entry alone is not proof that the session still exists:
    // cleanup runs after session files/directories were removed, and the old
    // live object kept every archived/pinned ghost alive forever. Only a
    // running agent is authoritative; idle live entries must pass the same
    // persistence/directory checks as cold sessions.
    if (live !== undefined && live?.status === 'running') return true
    const persistence = optionalService(ctx, 'sessionPersistence')
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        if (snapshot !== undefined) return true
      } catch {
        // Storage fault must not be mistaken for absence.
        return true
      }
    }
    return (await findSessionDirectories(sessionId)).length > 0
  }

  /** 清理 registry 中已无对应会话/目录的历史归档与置顶幽灵项，并删除其投影缓存。 */
  async function cleanupStaleSessionReferences(ctx: any): Promise<{ archived: string[]; pinned: string[]; cache: number }> {
    const registry = optionalService(ctx, 'workspaceRegistry')
    if (registry === undefined
      || typeof registry.enqueueOperation !== 'function'
      || typeof registry.requireState !== 'function'
      || typeof registry.setState !== 'function') {
      throw new Error('workspaceRegistry service is unavailable')
    }
    const state = registry.requireState()
    const archivedIds: string[] = Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds : []
    const pinnedIds: string[] = Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds : []
    const staleArchived: string[] = []
    const stalePinned: string[] = []
    for (const id of archivedIds) {
      if (!(await sessionStillExists(ctx, id))) staleArchived.push(id)
    }
    for (const id of pinnedIds) {
      if (!(await sessionStillExists(ctx, id))) stalePinned.push(id)
    }
    if (staleArchived.length === 0 && stalePinned.length === 0) return { archived: [], pinned: [], cache: 0 }
    let cache = 0
    for (const id of [...new Set([...staleArchived, ...stalePinned])]) cache += await removeProjectionCache(id)
    await registry.enqueueOperation(async () => {
      const latest = registry.requireState()
      await registry.setState({
        ...latest,
        archivedSessionIds: (Array.isArray(latest?.archivedSessionIds) ? latest.archivedSessionIds : [])
          .filter((id: string) => !staleArchived.includes(id)),
        pinnedSessionIds: (Array.isArray(latest?.pinnedSessionIds) ? latest.pinnedSessionIds : [])
          .filter((id: string) => !stalePinned.includes(id)),
      })
    })
    return { archived: staleArchived, pinned: stalePinned, cache }
  }

  const off = typeof ctx?.on === 'function' ? ctx.on('approval/request', listener) : undefined

  const definition: MobileExtensionDefinition = {
    schemaVersion: 1,
    id: 'metasteer-control',
    name: 'Metasteer control',
    version: CONTROL_BRIDGE_VERSION,
    description: 'Paired approval, host metrics and git-like workspace rewind',
    routes: [
      {
        method: 'GET', path: 'version',
        async handle() {
          return json({
            ok: true,
            version: CONTROL_BRIDGE_VERSION,
            features: CONTROL_BRIDGE_FEATURES,
            hostMetrics: {
              path: 'host/metrics',
              schemaVersion: 1,
              fields: ['cpu', 'memory', 'disk', 'network', 'host'],
            },
          })
        },
      },
      {
        method: 'GET', path: 'integrations',
        async handle() {
          return json({
            ok: true,
            integrations: [
              {
                id: 'metasteer-context',
                name: 'Context Insight',
                version: '0.90.0',
                apiRoutes: [
                  '/api/metasteer-context/detail',
                  '/api/metasteer-context/intelligence',
                  '/api/metasteer-context/memory',
                  '/api/metasteer-context/fleet',
                  '/api/metasteer-context/skills',
                  '/api/metasteer-context/recom',
                ],
                description: 'External-only context stats, intelligence and persistent memory bank API for Metasteer clients; no DSH UI or prompt hooks',
              },
              {
                id: 'metasteer-teams',
                name: 'Agent Teams',
                version: '0.1.28',
                apiRoutes: ['/api/metasteer-teams/teams', '/api/metasteer-teams/tasks', '/api/metasteer-teams/members'],
                description: 'Built-in multi-agent team collaboration with captain, members, tasks and messaging',
              },
            ],
          })
        },
      },
      {
        method: 'GET', path: 'workspaces/state',
        async handle(request) {
          ensurePaired(request.deviceId)
          const registry = optionalService(ctx, 'workspaceRegistry')
          if (registry === undefined || typeof registry.list !== 'function' || typeof registry.requireState !== 'function') {
            try { ctx?.logger?.('dsh-mobile')?.warn?.('workspaces/state unavailable: workspaceRegistry missing') } catch {}
            return json({ ok: false, error: 'workspace-registry-unavailable' }, 503)
          }
          try {
            const state = registry.requireState()
            const workspaces = registry.list().map((workspace: any) => ({
              workspaceId: workspace.id,
              path: workspace.path,
              title: workspace.title,
              sessionIds: workspace.sessionIds,
              createdAt: workspace.createdAt,
              updatedAt: workspace.updatedAt,
            }))
            try {
              ctx?.logger?.('dsh-mobile')?.info?.(
                'workspaces/state served %d workspaces, %d archived, %d pinned',
                workspaces.length,
                Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds.length : 0,
                Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds.length : 0,
              )
            } catch {}
            // registry 可能保留一个已被注销的 defaultWorkspaceId（例如
            // 用户删掉的正是默认工作区）。这里必须把默认值校正到现存工作区，
            // 否则 App 的逐字段镜像校验会永远失败，且“新建会话”会指向幽灵目录。
            const rawDefault = state?.defaultWorkspaceId
            const defaultWorkspaceId = rawDefault && workspaces.some((workspace: any) => workspace.workspaceId === rawDefault)
              ? rawDefault
              : workspaces[0]?.workspaceId
            if (state !== undefined && rawDefault !== defaultWorkspaceId) {
              try { state.defaultWorkspaceId = defaultWorkspaceId } catch {}
              try {
                ctx?.logger?.('dsh-mobile')?.warn?.(
                  'workspaces/state repaired stale default %s -> %s',
                  String(rawDefault), String(defaultWorkspaceId),
                )
              } catch {}
            }
            return json({
              ok: true,
              workspaces,
              archivedSessionIds: Array.isArray(state?.archivedSessionIds) ? state.archivedSessionIds : [],
              pinnedSessionIds: Array.isArray(state?.pinnedSessionIds) ? state.pinnedSessionIds : [],
              defaultWorkspaceId,
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try { ctx?.logger?.('dsh-mobile')?.warn?.('workspaces/state failed: %s', message) } catch {}
            return json({ ok: false, error: message }, 500)
          }
        },
      },
      {
        method: 'GET', path: 'teams/state',
        async handle(request) {
          ensurePaired(request.deviceId)
          const registry = optionalService(ctx, 'workspaceRegistry')
          if (registry === undefined || typeof registry.list !== 'function') {
            return json({ ok: false, error: 'workspace-registry-unavailable' }, 503)
          }
          const archived = request.query?.get?.('archived') === '1'
          const collectActivity = archived
            ? (ctx as any).__metasteerTeamsArchivedActivity ?? (ctx as any).__metasteerTeamsActivity
            : (ctx as any).__metasteerTeamsActivity
          if (typeof collectActivity !== 'function') {
            try { ctx?.logger?.('dsh-mobile')?.warn?.('teams/state unavailable: teams integration hook missing') } catch {}
            return json({ ok: false, error: 'teams-integration-unavailable' }, 503)
          }
          try {
            const roots = registry.list().map((workspace: any) => ({
              workspace: workspace.title,
              workspacePath: workspace.path,
              stateRoot: join(workspace.path, '.metasteer-teams'),
            }))
            const teams = await collectActivity(roots)
            try { ctx?.logger?.('dsh-mobile')?.info?.('teams/state served %d teams across %d roots', teams.length, roots.length) } catch {}
            return json({ ok: true, teams })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try { ctx?.logger?.('dsh-mobile')?.warn?.('teams/state failed: %s', message) } catch {}
            return json({ ok: false, error: message }, 500)
          }
        },
      },
      {
        method: 'POST', path: 'teams/plan',
        async handle(request) {
          ensurePaired(request.deviceId)
          const hook = (ctx as any).__metasteerTeamsPlan
          if (typeof hook !== 'function') return json({ ok: false, error: 'teams-integration-unavailable' }, 503)
          const payload = bodyObject(request.body)
          const result = await hook(payload)
          return json(result.body, Number(result.status) || 200)
        },
      },
      {
        method: 'POST', path: 'teams/halt',
        async handle(request) {
          ensurePaired(request.deviceId)
          const hook = (ctx as any).__metasteerTeamsHalt
          if (typeof hook !== 'function') return json({ ok: false, error: 'teams-integration-unavailable' }, 503)
          const payload = bodyObject(request.body)
          const result = await hook(payload)
          return json(result.body, Number(result.status) || 200)
        },
      },
      {
        method: 'POST', path: 'workspaces/create',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const rawName = body.name === undefined ? undefined : text(body.name, 'name', 80).trim()
          if (rawName !== undefined && (rawName.length === 0 || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..'))) {
            throw new Error('name is invalid')
          }
          const rawPath = body.path === undefined ? undefined : text(body.path, 'path', 4096)
          if (rawName === undefined && rawPath === undefined) throw new Error('name or path is required')
          // 用户要求：已连接设备的全盘目录都可选。不再把工作区限制在 home 内；
          // 是否可写由真实 mkdir/registry 结果决定，失败会原样返回，不伪造成功。
          const requested = rawPath ?? join(homedir(), 'DevelopmentProjects', rawName as string)
          if (!isAbsolute(requested)) throw new Error('path must be absolute')
          const registry = optionalService(ctx, 'workspaceRegistry')
          if (registry === undefined || typeof registry.list !== 'function' || typeof registry.create !== 'function') {
            return json({ ok: false, error: 'workspace-registry-unavailable' }, 503)
          }
          let existedBefore = false
          try {
            const info = await stat(requested)
            existedBefore = info.isDirectory()
            if (!existedBefore) throw new Error('path exists and is not a directory')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          if (!existedBefore) await mkdir(requested, { recursive: true, mode: 0o700 })
          const canonical = await realpath(requested)
          const registeredBefore = registry.list().some((workspace: any) => workspace.path === canonical)
          const workspace = await registry.create(canonical)
          const listed = registry.list().find((candidate: any) => candidate.id === workspace.id)
          if (listed === undefined || listed.path !== canonical) {
            return json({ ok: false, error: 'workspace registration was not confirmed', workspaceId: workspace.id }, 500)
          }
          try {
            ctx?.logger?.('dsh-mobile')?.info?.(
              'workspaces/create %s: path=%s existed=%s registeredBefore=%s',
              workspace.id, canonical, String(existedBefore), String(registeredBefore),
            )
          } catch {}
          return json({
            ok: true,
            workspace: {
              workspaceId: listed.id,
              path: listed.path,
              title: listed.title,
              sessionIds: listed.sessionIds,
              createdAt: listed.createdAt,
              updatedAt: listed.updatedAt,
            },
            created: !registeredBefore,
            directoryCreated: !existedBefore,
            existedBefore,
            verified: true,
          })
        },
      },
      {
        method: 'POST', path: 'workspaces/delete',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const workspaceId = text(body.workspaceId, 'workspaceId', 200)
          const registry = optionalService(ctx, 'workspaceRegistry')
          if (registry === undefined || typeof registry.list !== 'function' || typeof registry.delete !== 'function') {
            return json({ ok: false, error: 'workspace-registry-unavailable' }, 503)
          }
          const before = registry.list().find((candidate: any) => candidate.id === workspaceId)
          if (before === undefined) return json({ ok: false, error: 'workspace not found', workspaceId }, 404)
          const deleted = await registry.delete(workspaceId)
          const remaining = registry.list().some((candidate: any) => candidate.id === workspaceId)
          if (deleted !== true || remaining) {
            return json({ ok: false, error: 'workspace deletion was not confirmed', workspaceId }, 500)
          }
          try { ctx?.logger?.('dsh-mobile')?.info?.('workspaces/delete %s: path=%s', workspaceId, before.path) } catch {}
          return json({ ok: true, deleted: true, workspaceId, path: before.path, filesRetained: true, verified: true })
        },
      },
      {
        method: 'GET', path: 'fs/roots',
        async handle(request) {
          ensurePaired(request.deviceId)
          const roots = await hostRoots()
          return json({ ok: true, platform: platform(), home: homedir(), roots })
        },
      },
      {
        method: 'GET', path: 'fs/list',
        async handle(request) {
          ensurePaired(request.deviceId)
          const path = request.query.get('path') ?? undefined
          const query = (request.query.get('q') ?? '').trim()
          const limitRaw = Number(request.query.get('limit') ?? '300')
          const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 300
          const roots = path === undefined ? await hostRoots() : []
          const listing = path === undefined ? undefined : await listDirectory(path, query, limit)
          if (listing?.error !== undefined) {
            // 读不到就如实说原因（权限/不存在/不可读），HTTP 仍走 200，
            // 让手机端能按 error 文本给出「去开完全磁盘访问权限」这类可操作提示。
            return json({
              ok: false,
              error: listing.error,
              platform: platform(),
              home: homedir(),
              roots: [],
              path: listing.path,
              parent: listing.parent,
              entries: [],
              files: [],
              fileCount: 0,
            })
          }
          return json({
            ok: true,
            platform: platform(),
            home: homedir(),
            roots,
            path: listing?.path ?? '',
            parent: listing?.parent,
            entries: listing?.entries ?? [],
            // 目录里的文件必须一起回传：App 用它证明「这块盘的文件内容真的读得到」，
            // 也是工作区选择时判断目录是否可用的依据。
            files: listing?.files ?? [],
            fileCount: listing?.fileCount ?? 0,
          })
        },
      },
      {
        method: 'GET', path: 'fs/search',
        async handle(request) {
          ensurePaired(request.deviceId)
          const root = request.query.get('root') ?? undefined
          const query = (request.query.get('q') ?? '').trim()
          const limitRaw = Number(request.query.get('limit') ?? '200')
          const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 400) : 200
          const found = await searchDirectories(root, query, limit)
          return json({ ok: true, platform: platform(), home: homedir(), ...found })
        },
      },
      {
        method: 'POST', path: 'fs/mkdir',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const parent = text(body.parent, 'parent', 4096)
          const name = text(body.name, 'name', 120).trim()
          if (!isAbsolute(parent)) throw new Error('parent must be absolute')
          if (name.length === 0 || name.includes('/') || name.includes('\\') || name.includes('..')) throw new Error('name is invalid')
          const target = join(resolve(parent), name)
          try {
            await mkdir(target, { recursive: true, mode: 0o700 })
            const canonical = await realpath(target)
            const info = await stat(canonical)
            if (!info.isDirectory()) return json({ ok: false, error: 'not-a-directory:' + target }, 200)
            try { ctx?.logger?.('dsh-mobile')?.info?.('fs/mkdir %s', canonical) } catch {}
            return json({ ok: true, path: canonical, created: true, verified: true })
          } catch (error) {
            // 统一压成可读原因，别让网关把它变成 internal_error。
            const code = (error as NodeJS.ErrnoException).code
            const reason = code === 'EACCES' || code === 'EPERM'
              ? `permission-denied:${target}`
              : code === 'ENOENT'
                ? `not-found:${target}`
                : `unreadable:${target}`
            return json({ ok: false, error: reason }, 200)
          }
        },
      },
      {
        method: 'GET', path: 'host/metrics',
        async handle(request) {
          ensurePaired(request.deviceId)
          const snapshot = await hostMetrics.sample()
          return json({ ok: true, ...snapshot })
        },
      },
      {
        /**
         * Real remote-reachability state for the app's "continue outside" consent.
         * FRP and account P2P both carry authenticated gateway traffic; they are
         * reported as one usable remote path so the app can pair once and switch
         * between LAN, FRP and P2P without creating separate pair records.
         */
        method: 'GET', path: 'remote/status',
        async handle(request) {
          ensurePaired(request.deviceId)
          const status = await (remoteStatus?.() ?? Promise.resolve(undefined))
          const frp = status?.frp
          const p2p = status?.p2p
          const frpEnabled = frp !== undefined && frp.enabled === true
          const frpState = frp === undefined ? 'off' : String(frp.state ?? 'off')
          const frpReady = frpEnabled && frpState === 'ready'
          // The selected remote provider (Cloudflared / CPolar / Tailscale / self-hosted
          // origin) is just as usable as FRP; before this check it stayed invisible to
          // phones because remoteReady only looked at `frp` and `p2p`.
          const selectedProvider = typeof status?.provider === 'string' && status.provider.length > 0
            ? status.provider
            : undefined
          const providerOrigin = typeof status?.origin === 'string' && status.origin.length > 0
            ? status.origin
            : undefined
          const providerState = typeof status?.state === 'string' ? status.state : 'off'
          const providerReady = selectedProvider !== undefined && selectedProvider !== 'frp'
            && status?.running !== false && providerState === 'ready' && providerOrigin !== undefined
          const p2pRecord = p2p !== undefined && p2p !== null && typeof p2p === 'object'
            ? p2p as Record<string, unknown>
            : undefined
          const p2pSupported = p2pRecord !== undefined
          // 服务端同时返回 ready/available/enabled：旧版本只给 enabled+ready，
          // 新版本补 available。这里兼容三者，任一明确就绪即视为账号 P2P 可用。
          const p2pServerAvailable = p2pRecord !== undefined && (
            p2pRecord.available === true
            || p2pRecord.ready === true
          )
          const hostAuthorized = status?.remoteAccess?.authorized !== false
          const p2pAvailable = p2pServerAvailable && hostAuthorized
          const remoteReady = frpReady || providerReady || p2pAvailable
          const remotePath = frpReady
            ? 'frp'
            : providerReady
              ? selectedProvider
              : p2pAvailable ? 'p2p' : null
          // One deduplicated entry list (LAN first, then ready remote entries). Phones
          // switch between these addresses under a single pairing instead of treating
          // each address as a different computer.
          const entries: Array<{ origin: string; kind: string; verified: boolean }> = []
          const seenOrigins = new Set<string>()
          const addEntry = (origin: unknown, kind: unknown, verified: unknown): void => {
            if (typeof origin !== 'string' || origin.length === 0 || seenOrigins.has(origin)) return
            seenOrigins.add(origin)
            entries.push({
              origin,
              kind: typeof kind === 'string' && kind.length > 0 ? kind : 'remote',
              verified: verified !== false,
            })
          }
          const rawEntries = Array.isArray(status?.entries) ? status.entries : []
          for (const raw of rawEntries) {
            if (raw !== null && typeof raw === 'object') {
              const item = raw as Record<string, unknown>
              addEntry(item.origin, item.kind, item.verified)
            }
          }
          // Offline providers can leave stale entries behind in older hosts; only keep
          // entries that are either the live LAN origin or a ready remote channel.
          const allowedKinds = new Set<string>(['lan'])
          if (frpReady) { allowedKinds.add('frp'); addEntry(frp.origin, 'frp', true) }
          if (providerReady) { allowedKinds.add(selectedProvider); addEntry(providerOrigin, selectedProvider, true) }
          if (status?.lan?.enabled === true) addEntry(status.lan.origin, 'lan', true)
          const filteredEntries = entries.filter(entry => allowedKinds.has(entry.kind))
          // Why the channel is usable or not, in a vocabulary the app can render
          // without guessing. 远程开关未开启时即使账号 P2P 在线也明确返回未授权原因，
          // 让 App 提示用户到电脑端开启，而不是误判为“已就绪”反复超时。
          const reason = remoteReady
            ? remotePath === 'frp'
              ? 'frp-ready'
              : remotePath === 'p2p'
                ? 'p2p-ready'
                : 'remote-ready'
            : !hostAuthorized
              ? 'remote-authorization-required'
              : selectedProvider !== undefined && selectedProvider !== 'frp'
                ? providerState === 'starting' || providerState === 'connecting'
                  ? 'remote-starting'
                  : providerState === 'error'
                    ? 'remote-error'
                    : 'remote-off'
                : !frpEnabled
                  ? (p2pSupported ? 'p2p-not-available' : 'frp-off')
                  : frpState === 'starting' || frpState === 'connecting'
                    ? 'frp-starting'
                    : frpState === 'error'
                      ? 'frp-error'
                      : frpState === 'unavailable'
                        ? 'frp-unavailable'
                        : p2pSupported
                          ? 'p2p-not-available'
                          : 'remote-off'
          return json({
            ok: true,
            remoteReady,
            remotePath,
            ...(selectedProvider === undefined ? {} : { provider: selectedProvider }),
            ...(providerReady && providerOrigin !== undefined ? { origin: providerOrigin } : {}),
            ...(filteredEntries.length === 0 ? {} : { entries: filteredEntries }),
            ...(typeof status?.hostInstanceId === 'string' && status.hostInstanceId.length > 0
              ? { hostInstanceId: status.hostInstanceId }
              : {}),
            reason,
            connect: {
              preferLan: status?.connect?.preferLan !== false,
              autoReconnect: status?.connect?.autoReconnect !== false,
            },
            frp: frp === undefined
              ? { enabled: false, state: 'off' }
              : {
                  enabled: frpEnabled,
                  state: frpState,
                  ...(frp.origin === undefined ? {} : { origin: frp.origin }),
                  ...(frp.verified === undefined ? {} : { verified: frp.verified }),
                  ...(frp.errorCode === undefined ? {} : { errorCode: frp.errorCode }),
                },
            remoteAccess: {
              authorized: hostAuthorized,
              ready: status?.remoteAccess?.ready === true,
              ...(typeof status?.remoteAccess?.provider === 'string' ? { provider: status.remoteAccess.provider } : {}),
            },
            p2p: {
              supported: p2pSupported,
              available: p2pAvailable,
              serverAvailable: p2pServerAvailable,
              authorized: hostAuthorized,
              ...(p2pRecord === undefined ? {} : {
                ...(typeof p2pRecord.enabled === 'boolean' ? { enabled: p2pRecord.enabled } : {}),
                ...(typeof p2pRecord.ready === 'boolean' ? { ready: p2pRecord.ready } : {}),
                ...(typeof p2pRecord.status === 'string' ? { status: p2pRecord.status } : {}),
              }),
            },
            lan: status?.lan === undefined
              ? { enabled: false }
              : {
                  enabled: status.lan.enabled === true,
                  ...(status.lan.origin === undefined ? {} : { origin: status.lan.origin }),
                  ...(status.lan.port === undefined ? {} : { port: status.lan.port }),
                },
            checkedAt: Date.now(),
          })
        },
      },
      {
        method: 'GET', path: 'changes/summary',
        async handle(request) {
          ensurePaired(request.deviceId)
          const sessionId = text(request.query.get('sessionId'), 'sessionId', 200)
          const seq = Number(request.query.get('seq'))
          if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('seq is invalid')
          const changes = resolveWorkspaceChanges(ctx)
          if (changes === undefined || typeof changes.summary !== 'function') {
            return json({ ok: true, available: false, reason: 'workspace-changes-unavailable' })
          }
          try {
            const summary = changes.summary(sessionId, seq)
            if (summary === undefined) return json({ ok: true, available: false, reason: 'summary-expired' })
            return json({ ok: true, available: true, summary })
          } catch {
            return json({ ok: true, available: false, reason: 'summary-unavailable' })
          }
        },
      },
      {
        method: 'GET', path: 'changes/diff',
        async handle(request) {
          ensurePaired(request.deviceId)
          const sessionId = text(request.query.get('sessionId'), 'sessionId', 200)
          const seq = Number(request.query.get('seq'))
          const index = Number(request.query.get('index'))
          if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('seq is invalid')
          if (!Number.isSafeInteger(index) || index < 0) throw new Error('index is invalid')
          const changes = resolveWorkspaceChanges(ctx)
          if (changes === undefined || typeof changes.summary !== 'function' || typeof changes.diff !== 'function') {
            return json({ ok: true, available: false, reason: 'workspace-changes-unavailable' })
          }
          try {
            const summary = changes.summary(sessionId, seq)
            if (summary === undefined) return json({ ok: true, available: false, reason: 'summary-expired' })
            const diff = await changes.diff(sessionId, seq, index, new AbortController().signal)
            return json({ ok: true, available: true, diff })
          } catch {
            return json({ ok: true, available: false, reason: 'diff-unavailable' })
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
        method: 'POST', path: 'sessions/unarchive',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const sessionId = text(body.sessionId, 'sessionId', 200)
          try {
            const via = await unarchiveSession(ctx, sessionId)
            return json({ ok: true, unarchived: true, sessionId, via })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try { ctx?.logger?.('dsh-mobile')?.warn?.('sessions/unarchive failed for %s: %s', sessionId, message) } catch {}
            return json({ ok: false, error: message, sessionId }, 500)
          }
        },
      },
      {
        method: 'POST', path: 'sessions/delete',
        async handle(request) {
          ensurePaired(request.deviceId)
          const body = bodyObject(request.body)
          const sessionId = text(body.sessionId, 'sessionId', 200)
          try {
            const dirsBefore = await findSessionDirectories(sessionId)
            const live = optionalService(ctx, 'sessions')?.get?.(sessionId) !== undefined
            if (!live && dirsBefore.length === 0) {
              return json({ ok: false, error: 'session not found', sessionId }, 404)
            }
            const agentDisposed = await disposeIdleSessionAgent(ctx, sessionId)
            const detached = detachLiveSession(ctx, sessionId)
            const workspaces = await detachWorkspaceRecords(ctx, sessionId)
            const registry = await removeRegistryReferences(ctx, sessionId)
            const files = await deleteSessionFiles(sessionId)
            // 目录删除完成后再清 projection cache，并等待 Host 的收尾写回，
            // 否则 cache 会在同一个删除时刻被重建，形成“假删干净”。
            const cache = await removeProjectionCacheStable(sessionId)
            const remaining = await findSessionDirectories(sessionId)
            if (remaining.length > 0) {
              return json({ ok: false, error: 'session directory still exists', sessionId, remaining }, 500)
            }
            try {
              ctx?.logger?.('dsh-mobile')?.info?.(
                'sessions/delete %s: agentDisposed=%s detached=%s workspaces=%d files=%d cache=%d archived=%s pinned=%s',
                sessionId, String(agentDisposed), String(detached), workspaces, files.length, cache,
                String(registry.archived), String(registry.pinned),
              )
            } catch {}
            return json({
              ok: true, deleted: true, sessionId,
              files, workspaces, cache, detached, agentDisposed,
              removedArchive: registry.archived, removedPin: registry.pinned,
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const status = message.includes('running') ? 409 : 500
            try { ctx?.logger?.('dsh-mobile')?.warn?.('sessions/delete failed for %s: %s', sessionId, message) } catch {}
            return json({ ok: false, error: message, sessionId }, status)
          }
        },
      },
      {
        method: 'POST', path: 'sessions/cleanup',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const result = await cleanupStaleSessionReferences(ctx)
            if (result.archived.length > 0 || result.pinned.length > 0) {
              try {
                ctx?.logger?.('dsh-mobile')?.info?.(
                  'sessions/cleanup removed archived=%d pinned=%d cache=%d',
                  result.archived.length, result.pinned.length, result.cache,
                )
              } catch {}
            }
            return json({ ok: true, ...result })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return json({ ok: false, error: message }, 500)
          }
        },
      },
      {
        method: 'GET', path: 'approvals',
        async handle(request) {
          ensurePaired(request.deviceId)
          const now = Date.now()
          return json({
            approvals: [...pending.values()].map(item => ({
              id: item.id, sessionId: item.sessionId, toolName: item.toolName,
              reason: item.reason, displayReason: item.displayReason,
              approveLabel: item.approveLabel, rejectLabel: item.rejectLabel, rememberLabel: item.rememberLabel,
              createdAt: item.createdAt, ageMs: now - item.createdAt,
              expiresAt: item.expiresAt, remainingMs: Math.max(0, item.expiresAt - now),
              toolCallId: item.toolCallId,
            })),
          })
        },
      },
      {
        method: 'POST', path: 'approvals/decide',
        async handle(request) {
          ensurePaired(request.deviceId)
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
      {
        method: 'GET', path: 'providers/harness',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            return json(listHarnessProviders(ctx))
          } catch (error) {
            return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 503)
          }
        },
      },
      {
        method: 'POST', path: 'providers/harness/chat',
        async handle(request) {
          ensurePaired(request.deviceId)
          let body: Record<string, unknown> = {}
          try {
            body = bodyObject(request.body)
            const provider = typeof body.provider === 'string' ? body.provider : ''
            const model = typeof body.model === 'string' ? body.model : ''
            try { ctx?.logger?.('dsh-mobile')?.info?.('providers/harness/chat hit provider=%s model=%s', provider, model) } catch {}
            return json(await chatWithHarnessModel(ctx, body))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try { ctx?.logger?.('dsh-mobile')?.warn?.('providers/harness/chat failed: %s', message) } catch {}
            return json({ ok: false, error: message })
          }
        },
      },
      {
        method: 'POST', path: 'providers/harness/sync',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            const result = await upsertHarnessProvider(ctx, body)
            return json({ ok: true, providerId: body.providerId, route: result.route, modelCount: (result.profile as any)?.models?.length ?? 0 })
          } catch (error) {
            return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400)
          }
        },
      },
      {
        method: 'POST', path: 'providers/harness/sync-all',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            const result = await syncAllHarnessProviders(ctx, body.providers)
            return json(result)
          } catch (error) {
            return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400)
          }
        },
      },
      {
        method: 'POST', path: 'providers/harness/remove',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            const result = await removeHarnessProvider(ctx, text(body.providerId, 'providerId', 64))
            return json({ ok: true, ...result })
          } catch (error) {
            return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 400)
          }
        },
      },
      // ── Harness 全量能力：运行时目录、官方 RPC 通用调用、全部工具枚举与执行 ──
      {
        method: 'GET', path: 'harness/catalog',
        async handle(request) {
          ensurePaired(request.deviceId)
          const inspect = optionalService(ctx, 'cordisInspect')
          const [runtime, services, events, configs] = await Promise.all([
            harnessInspect(ctx, 'Runtime', 'getVersion', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Service', 'listService', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Event', 'listEvents', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Config', 'listConfigs', { offset: 0, limit: 100 }, request.signal).catch(error => ({ error: errorText(error) })),
          ])
          const rpc = harnessRpcDescriptors(ctx)
          const tools = harnessToolDefinitions(ctx)
          let agents: any[] = []
          try {
            const registry = optionalService(ctx, 'agents')
            if (registry !== undefined && typeof registry.list === 'function') agents = registry.list() ?? []
          } catch {}
          let providers: any[] = []
          try {
            if (inspect !== undefined && typeof inspect.list === 'function') providers = inspect.list() ?? []
          } catch {}
          const liveServiceKeys = harnessLiveServiceKeys(ctx)
          const cataloguedServices = (services as any)?.services
          const cataloguedEvents = (events as any)?.events
          return json({
            ok: true,
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            runtime,
            counts: {
              services: Array.isArray(cataloguedServices) ? cataloguedServices.length : liveServiceKeys.length,
              liveServices: liveServiceKeys.length,
              events: Array.isArray(cataloguedEvents) ? cataloguedEvents.length : null,
              rpcEndpoints: rpc.length,
              tools: tools.length,
              liveAgents: agents.length,
              providers: providers.length,
            },
            capabilities: {
              catalog: 'harness/catalog',
              services: 'harness/services?key=',
              events: 'harness/events?name=',
              configs: 'harness/configs',
              providers: 'harness/providers',
              inspect: 'POST harness/inspect',
              rpc: 'harness/rpc',
              rpcInvoke: 'POST harness/rpc/invoke',
              tools: 'harness/tools',
              toolsExecute: 'POST harness/tools/execute',
              snapshot: 'harness/snapshot',
              rawHttp: '/api（官方 Typert 网关，经主机登录态代理）',
              rawWs: '/api/remote.mux（官方 remote.mux，支持全部 follow/cancel 流）',
              streamRpc: 'open /api/remote.mux + {type:open,endpoint,payload:{args}}，item 帧为下行、item/end 帧为上行',
              settingsWrite: 'POST settings/replace | settings/mutate | settings/update',
              plugins: 'pluginManager/* + pluginMarket/*',
              jobs: 'job/list | job/kill | job/follow',
              schedule: 'schedule/list | schedule/catalog | schedule/view | schedule/history | schedule/create | schedule/edit | schedule/run | schedule/deleteInactive',
              deliverables: 'deliverables/* 与 presented/artifacts 投影',
              workflow: 'workflow/* 与 workflowRuns 投影',
              quotes: 'message-quotes 投影与 session-reference',
              feedback: 'messageFeedback/put | delete | list',
              actionCards: 'actionCards/act | action-cards/decision',
              subagents: 'subagents/* | subagent/*',
              agentPresets: 'agentPresets/list | read | select | composed',
              autoReview: 'auto-review 事件/投影',
              cua: 'cuaAccess/* 与 cua/cua_run_code 工具',
              readAloud: 'readAloud/configure | plan | synthesize | follow | sample',
              terminal: 'terminal/create | attach | watch | list | close | rename | shells | environment | handBack',
              workspaceFiles: 'workspaceFiles/list | read | readBytes | search | stat | changes',
              skills: 'skills/list',
              connectors: 'connectors/* + connectorAccounts/* + mcpManager/*',
              sessionSearch: 'session/search | session/title | session/fork | session/attachment',
              fileUploads: 'fileUploads/upload + fileReferences/list',
            },
            liveServiceKeys,
          })
        },
      },
      {
        method: 'GET', path: 'harness/services',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const key = request.query.get('key') ?? undefined
            const result = await harnessInspect(ctx, 'Service', 'listService', key === undefined ? undefined : { service: key }, request.signal)
            return json({ ok: true, ...(result as object) })
          } catch (error) {
            return json({ ok: false, error: errorText(error) }, 400)
          }
        },
      },
      {
        method: 'GET', path: 'harness/events',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const name = request.query.get('name') ?? undefined
            const result = await harnessInspect(ctx, 'Event', 'listEvents', name === undefined ? undefined : { event: name }, request.signal)
            return json({ ok: true, ...(result as object) })
          } catch (error) {
            return json({ ok: false, error: errorText(error) }, 400)
          }
        },
      },
      {
        method: 'GET', path: 'harness/configs',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const entry = request.query.get('entry') ?? undefined
            const name = request.query.get('name') ?? undefined
            const offsetRaw = request.query.get('offset')
            const limitRaw = request.query.get('limit')
            const input: Record<string, unknown> = {}
            if (entry !== undefined) input.entry = entry
            if (name !== undefined) input.name = name
            if (offsetRaw !== null) input.offset = integer(Number(offsetRaw), 'offset', 0)
            if (limitRaw !== null) input.limit = Math.min(100, integer(Number(limitRaw), 'limit', 1))
            const result = await harnessInspect(ctx, 'Config', 'listConfigs', input, request.signal)
            return json({ ok: true, ...(result as object) })
          } catch (error) {
            return json({ ok: false, error: errorText(error) }, 400)
          }
        },
      },
      {
        method: 'GET', path: 'harness/providers',
        async handle(request) {
          ensurePaired(request.deviceId)
          const inspect = optionalService(ctx, 'cordisInspect')
          if (inspect === undefined || typeof inspect.list !== 'function') {
            return json({ ok: false, error: 'cordisInspect service is unavailable', providers: [] }, 503)
          }
          return json({ ok: true, providers: inspect.list() ?? [] })
        },
      },
      {
        method: 'GET', path: 'harness/rpc',
        async handle(request) {
          ensurePaired(request.deviceId)
          const endpoints = harnessRpcDescriptors(ctx)
          const endpoint = request.query.get('endpoint')
          if (endpoint !== null && endpoint.length > 0) {
            const found = endpoints.filter(item => item.endpoint === endpoint)
            if (found.length === 0) return json({ ok: false, error: `RPC endpoint not found: ${endpoint}`, endpoints: [] }, 404)
            return json({ ok: true, endpoints: found })
          }
          const namespace = request.query.get('namespace')
          const filtered = namespace !== null && namespace.length > 0
            ? endpoints.filter(item => item.namespace === namespace)
            : endpoints
          return json({ ok: true, count: filtered.length, endpoints: filtered })
        },
      },
      {
        method: 'GET', path: 'harness/tools',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const sessionId = request.query.get('sessionId') ?? undefined
            const agent = sessionId === undefined ? undefined : harnessAgent(ctx, sessionId)
            if (sessionId !== undefined && agent === undefined) {
              return json({ ok: false, error: `live agent not found: ${sessionId}`, tools: [] }, 404)
            }
            const tools = harnessToolDefinitions(ctx, agent)
            return json({ ok: true, sessionId: sessionId ?? null, count: tools.length, tools })
          } catch (error) {
            return json({ ok: false, error: errorText(error), tools: [] }, 400)
          }
        },
      },
      {
        method: 'POST', path: 'harness/tools/execute',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            const name = text(body.name, 'name', 256)
            const callId = typeof body.callId === 'string' && body.callId.length > 0 && body.callId.length <= 256
              ? body.callId
              : `mobile-tool-${randomUUID()}`
            let argsText: string
            if (typeof body.args === 'string') {
              JSON.parse(body.args)
              argsText = body.args
            } else {
              argsText = JSON.stringify(body.args ?? {})
            }
            const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined
            const agent = sessionId === undefined ? undefined : harnessAgent(ctx, sessionId)
            if (sessionId !== undefined && agent === undefined) {
              return json({ ok: false, error: `live agent not found: ${sessionId}`, callId }, 404)
            }
            const tools = optionalService(ctx, 'tools')
            if (tools === undefined || typeof tools.execute !== 'function') {
              return json({ ok: false, error: 'tools service is unavailable', callId }, 503)
            }
            const batch = await tools.execute({
              calls: [{ type: 'tool-call', id: callId, name, arguments: argsText }],
              signal: request.signal,
              ...(agent === undefined ? {} : { agent }),
            })
            const outcome = batch?.results?.[0]?.result
            return json({
              ok: outcome !== undefined && outcome.isError !== true,
              callId,
              isError: outcome?.isError === true,
              result: outcome ?? null,
              results: batch?.results ?? [],
              additionalContexts: batch?.additionalContexts ?? [],
              concluded: batch?.concluded === true,
            })
          } catch (error) {
            return json({ ok: false, error: errorText(error), detail: harnessErrorDetail(error) }, 400)
          }
        },
      },
      {
        method: 'POST', path: 'harness/rpc/invoke',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            let namespace: string
            let method: string
            const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
            if (endpoint.includes('/')) {
              const cut = endpoint.indexOf('/')
              namespace = endpoint.slice(0, cut)
              method = endpoint.slice(cut + 1)
            } else {
              namespace = text(body.namespace, 'namespace', 128)
              method = text(body.method, 'method', 128)
            }
            if (namespace.length === 0 || method.length === 0) throw new Error('namespace/method is invalid')
            let args: Record<string, unknown>
            if (typeof body.args === 'string') {
              const parsed = JSON.parse(body.args) as unknown
              if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('args must be an object')
              args = parsed as Record<string, unknown>
            } else if (body.args === undefined || body.args === null) {
              args = {}
            } else if (typeof body.args === 'object' && !Array.isArray(body.args)) {
              args = body.args as Record<string, unknown>
            } else {
              throw new Error('args must be an object')
            }
            const gateway = optionalService(ctx, 'typertGateway')
            const connection = optionalService(ctx, 'connection')
            if (gateway === undefined || typeof gateway.invoke !== 'function' || connection === undefined || typeof connection.createPeer !== 'function') {
              return json({ ok: false, error: 'typertGateway/connection service is unavailable' }, 503)
            }
            const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
            try {
              const result = await gateway.invoke({
                namespace,
                method,
                args,
                peer,
                signal: request.signal,
              })
              return json({ ok: true, endpoint: `${namespace}/${method}`, result })
            } finally {
              await Promise.resolve(peer.dispose?.()).catch(() => undefined)
            }
          } catch (error) {
            return json({ ok: false, error: errorText(error), detail: harnessErrorDetail(error) }, 400)
          }
        },
      },
      {
        method: 'POST', path: 'harness/inspect',
        async handle(request) {
          ensurePaired(request.deviceId)
          try {
            const body = bodyObject(request.body)
            const platform = body.platform === 'client' ? 'client' : 'host'
            const provider = text(body.provider, 'provider', 128)
            const method = text(body.method, 'method', 128)
            let input: unknown = body.input
            if (typeof input === 'string') {
              try { input = JSON.parse(input) } catch { throw new Error('input must be JSON') }
            }
            const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined
            const agent = sessionId === undefined ? undefined : harnessAgent(ctx, sessionId)
            if (platform === 'client' && agent === undefined) {
              return json({ ok: false, error: 'client inspect requires a live sessionId / page' }, 400)
            }
            const result = await harnessInspect(ctx, provider, method, input, request.signal, platform, agent)
            return json({ ok: true, platform, provider, method, result })
          } catch (error) {
            return json({ ok: false, error: errorText(error), detail: harnessErrorDetail(error) }, 400)
          }
        },
      },
      {
        method: 'GET', path: 'harness/snapshot',
        async handle(request) {
          ensurePaired(request.deviceId)
          const [runtime, services, events, configs] = await Promise.all([
            harnessInspect(ctx, 'Runtime', 'getVersion', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Service', 'listService', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Event', 'listEvents', undefined, request.signal).catch(error => ({ error: errorText(error) })),
            harnessInspect(ctx, 'Config', 'listConfigs', { offset: 0, limit: 100 }, request.signal).catch(error => ({ error: errorText(error) })),
          ])
          let providers: any[] = []
          try {
            const inspect = optionalService(ctx, 'cordisInspect')
            if (inspect !== undefined && typeof inspect.list === 'function') providers = inspect.list() ?? []
          } catch {}
          let agents: any[] = []
          try {
            const registry = optionalService(ctx, 'agents')
            if (registry !== undefined && typeof registry.list === 'function') {
              agents = (registry.list() ?? []).map((agent: any) => ({
                sessionId: agent?.session?.id ?? agent?.id ?? null,
                status: agent?.status ?? null,
              }))
            }
          } catch {}
          return json({
            ok: true,
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            runtime,
            liveServiceKeys: harnessLiveServiceKeys(ctx),
            providers,
            liveAgents: agents,
            rpc: harnessRpcDescriptors(ctx),
            tools: harnessToolDefinitions(ctx),
            services,
            events,
            configs,
          })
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

function approvalDisplayReason(request: any): string | undefined {
  const candidates: unknown[] = [
    request?.displayReason,
    request?.display?.reason,
    request?.reasonText,
    request?.title,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.length <= 2000) return candidate.trim()
    if (candidate !== null && typeof candidate === 'object') {
      const record = candidate as Record<string, unknown>
      const nested = record.zh ?? record['zh-CN'] ?? record.en
      if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim()
    }
  }
  return undefined
}

function approvalToolCallId(request: any): string | null {
  const candidates: unknown[] = [
    request?.toolCallId,
    request?.callId,
    request?.toolCall?.id,
    request?.toolCall?.callId,
    request?.tool?.callId,
    request?.tool?.id,
    request?.call?.id,
    request?.source?.callId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 256) return candidate
  }
  return null
}

/**
 * Host 的服务上下文有两种形态：直接属性（ctx.workspaceChanges）和按名解析。
 * 当服务尚未注册时，属性读取可能抛异常；这里必须降级成 undefined，
 * 让路由始终返回 200 + available:false，而不是把 500 漏给 App。
 */
function resolveWorkspaceChanges(ctx: any): any {
  try {
    const direct = ctx?.workspaceChanges
    if (direct !== undefined) return direct
  } catch {}
  try {
    if (typeof ctx?.get === 'function') return ctx.get('workspaceChanges')
  } catch {}
  return undefined
}

function ensurePaired(deviceId: string): void {
  if (typeof deviceId !== 'string' || deviceId.length === 0) throw new Error('not paired')
}
