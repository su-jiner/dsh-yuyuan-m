/**
 * 官方 Agent Teams 协同桥。
 *
 * 设计目标：
 * 1. 以 MetasteerTeams 为高级编排层（计划审批、质量门禁、成员调度、归档审计），
 *    同时把任务 DAG 镜像到 DSH 官方 `agentTeams` 共享任务板，启用官方 Team 模式，
 *    使官方 UI、官方 `team_task_*` 工具与外部客户端看到同一份进度。
 * 2. 双向协调：本地任务变更自动同步到官方任务板；官方任务板中新建的任务会被
 *    导入为本地未分配任务，官方完成的既有任务也会回写完成状态。
 * 3. 完全可选：旧版 DSH 没有 `agentTeams` 服务时静默降级，仅使用原有任务板，
 *    不增加任何必需依赖，也不修改官方包。
 *
 * 协同策略参考 Anthropic 多智能体研究系统（orchestrator-worker + 共享任务板）、
 * MetaGPT（结构化交付契约）、AutoGen/OpenHands（可恢复共享状态）的通用做法，
 * 同时保留 DSH 官方 Agent Teams 的权限与 CAS revision 语义。
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { findTeamByCaptain, onTeamWritten, readTeam, withTeamLock, writeTeam } from './state.js'
import type { TeamState, TeamTask, TaskStatus } from './types.js'

const BRIDGE_RECORD_VERSION = 1
const BRIDGE_FILE = 'official-bridge.json'
const SYNC_DEBOUNCE_MS = 120
const MAX_OFFICIAL_SUBJECT = 200
const MAX_OFFICIAL_DESCRIPTION = 16_000

export interface OfficialTeamTaskView {
  id: string
  revision: number
  subject: string
  description: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  ownerId?: string
  ownerName?: string
  blockedBy?: readonly string[]
  writeScopes?: readonly string[]
}

export interface OfficialTeamService {
  isEnabled(agent: Agent): boolean
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
  listTasks(agent: Agent): OfficialTeamTaskView[]
  createTask(agent: Agent, request: {
    subject: string
    description: string
    blockedBy?: readonly string[]
    writeScopes?: readonly string[]
  }, signal?: AbortSignal): Promise<OfficialTeamTaskView>
  updateTask(agent: Agent, request: {
    taskId: string
    expectedRevision: number
    action: 'claim' | 'release' | 'edit' | 'set_dependencies' | 'complete' | 'reopen' | 'reassign' | 'delete'
    subject?: string
    description?: string
    writeScopes?: readonly string[]
    blockedBy?: readonly string[]
    owner?: string
  }, signal?: AbortSignal): Promise<OfficialTeamTaskView>
}

export interface OfficialBridgeTaskLink {
  officialId: string
  revision: number
  hash: string
  origin: 'metasteer' | 'official'
}

export interface OfficialBridgeRecord {
  version: typeof BRIDGE_RECORD_VERSION
  enabledAt?: number
  lastSyncAt?: number
  baselineOfficialIds: string[]
  tasks: Record<string, OfficialBridgeTaskLink>
  /** 最近一次同步中失败/待重试的本地任务 id；空数组表示镜像健康。 */
  pendingTaskIds?: string[]
  /** 检测到的官方 revision/CAS 冲突累计次数。 */
  conflicts?: number
  /** 最近一次单任务同步失败信息（用于 status 诊断）。 */
  lastError?: string
  lastErrorAt?: number
  /** 成功完成的同步轮次累计值。 */
  syncCount?: number
}

export type OfficialBridgeMutation =
  | { action: 'edit'; taskId: string; expectedRevision: number; subject?: string; description?: string }
  | { action: 'set_dependencies'; taskId: string; expectedRevision: number; blockedBy: string[] }
  | { action: 'reassign'; taskId: string; expectedRevision: number; owner?: string }
  | { action: 'reopen'; taskId: string; expectedRevision: number }
  | { action: 'complete'; taskId: string; expectedRevision: number }

export interface DesiredOfficialState {
  status: 'pending' | 'in_progress' | 'completed'
  ownerId?: string
}

interface AgentServiceFace {
  get?(id: string): Agent | undefined
}

interface LoggerFace {
  debug?(message: string): void
  warn?(message: string): void
}

export function emptyBridgeRecord(): OfficialBridgeRecord {
  return {
    version: BRIDGE_RECORD_VERSION,
    baselineOfficialIds: [],
    tasks: {},
  }
}

function clipText(value: string, max: number): string {
  const clean = value.trim()
  if (clean.length <= max) return clean
  return clean.slice(0, max - 1).trimEnd() + '…'
}

function normalizeTaskStatus(status: TaskStatus): 'pending' | 'in_progress' | 'completed' {
  if (status === 'completed') return 'completed'
  if (status === 'claimed' || status === 'in_progress') return 'in_progress'
  return 'pending'
}

/** 生成官方任务板中的描述文本，附带本地任务 id / 类型 / 状态标记。 */
export function officialTaskDescription(task: TeamTask): string {
  const base = task.description?.trim() || task.subject.trim()
  const marker = `\n\n[MetasteerTeams ${task.id} · ${task.kind ?? 'work'}]`
  return clipText(base, Math.max(1, MAX_OFFICIAL_DESCRIPTION - marker.length)) + marker
}

export function officialTaskSubject(task: TeamTask): string {
  return clipText(task.subject, MAX_OFFICIAL_SUBJECT)
}

/** 用于判断本地任务自上次同步后是否发生过变化。 */
export function taskSyncHash(task: TeamTask): string {
  const payload = JSON.stringify({
    subject: task.subject,
    description: task.description ?? '',
    status: task.status,
    assignee: task.assignee ?? '',
    dependencies: [...task.dependencies].sort(),
    kind: task.kind ?? 'work',
    round: task.round ?? 0,
  })
  return createHash('sha1').update(payload).digest('hex')
}

/** 解析本地 assignee 对应的官方 session id；未生成会话的成员返回 undefined。 */
export function resolveOfficialOwnerId(team: TeamState, assignee: string | undefined): string | undefined {
  if (assignee === undefined || assignee === '') return undefined
  if (assignee === 'captain') return team.captainSessionId
  const member = team.members.find(item => item.name === assignee && item.status !== 'removed')
  if (member === undefined || member.id === '') return undefined
  return member.id
}

/** 把官方任务板的 owner session id 反解为本地成员名或 captain。 */
export function resolveLocalAssignee(team: TeamState, ownerId: string | undefined): string | undefined {
  if (ownerId === undefined || ownerId === '') return undefined
  if (ownerId === team.captainSessionId) return 'captain'
  return team.members.find(member => member.id === ownerId)?.name
}

export function desiredOfficialState(team: TeamState, task: TeamTask): DesiredOfficialState {
  const status = normalizeTaskStatus(task.status)
  if (status === 'pending') return { status: 'pending' }
  const ownerId = resolveOfficialOwnerId(team, task.assignee)
  if (status === 'in_progress') {
    if (ownerId === undefined) return { status: 'pending' }
    return { status: 'in_progress', ownerId }
  }
  // completed：官方 complete 必须发生在 in_progress 且存在 owner；无 owner 时由
  // captain 先接管再完成，保证官方状态机合法。
  return {
    status: 'completed',
    ...(ownerId !== undefined ? { ownerId } : { ownerId: team.captainSessionId }),
  }
}

/**
 * 纯函数：计算把一条本地任务的状态/归属同步到官方任务视图所需的最小 mutation 序列。
 * 返回值里的 expectedRevision 已按顺序递增，调用方只需逐个执行。
 */
export function planOfficialTaskMutations(
  team: TeamState,
  task: TeamTask,
  official: OfficialTeamTaskView,
  mappedBlockedBy: readonly string[],
): OfficialBridgeMutation[] {
  const mutations: OfficialBridgeMutation[] = []
  let revision = official.revision
  const taskId = official.id
  const subject = officialTaskSubject(task)
  const description = officialTaskDescription(task)

  const needsEdit = official.subject !== subject || official.description !== description
  const currentBlocked = [...(official.blockedBy ?? [])]
  const needsDependencies = currentBlocked.length !== mappedBlockedBy.length
    || currentBlocked.some((id, index) => id !== mappedBlockedBy[index])

  if (needsEdit) {
    mutations.push({ action: 'edit', taskId, expectedRevision: revision++, subject, description })
  }
  if (needsDependencies) {
    mutations.push({ action: 'set_dependencies', taskId, expectedRevision: revision++, blockedBy: [...mappedBlockedBy] })
  }

  const desired = desiredOfficialState(team, task)
  let status = official.status
  let ownerId = official.ownerId

  const toPending = (): void => {
    if (status === 'completed') {
      mutations.push({ action: 'reopen', taskId, expectedRevision: revision++ })
      status = 'pending'
      ownerId = undefined
    }
    if (status === 'in_progress') {
      mutations.push({ action: 'reassign', taskId, expectedRevision: revision++ })
      status = 'pending'
      ownerId = undefined
    }
  }

  const toInProgress = (targetOwner: string): void => {
    if (status === 'completed') {
      mutations.push({ action: 'reopen', taskId, expectedRevision: revision++ })
      status = 'pending'
      ownerId = undefined
    }
    if (status === 'pending' || ownerId !== targetOwner) {
      mutations.push({ action: 'reassign', taskId, expectedRevision: revision++, owner: targetOwner })
      status = 'in_progress'
      ownerId = targetOwner
    }
  }

  if (desired.status === 'pending') {
    toPending()
  } else if (desired.status === 'in_progress') {
    toInProgress(desired.ownerId ?? team.captainSessionId)
  } else {
    const targetOwner = desired.ownerId ?? team.captainSessionId
    toInProgress(targetOwner)
    if (status !== 'completed') {
      mutations.push({ action: 'complete', taskId, expectedRevision: revision++ })
      status = 'completed'
    }
  }
  return mutations
}

/** 依赖感知的稳定拓扑排序；若出现异常环则保留原始顺序。 */
export function sortTasksByDependencies(tasks: readonly TeamTask[]): TeamTask[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const order: TeamTask[] = []
  let cycle = false
  const visit = (task: TeamTask): void => {
    if (visited.has(task.id)) return
    if (visiting.has(task.id)) {
      cycle = true
      return
    }
    visiting.add(task.id)
    for (const dep of task.dependencies) {
      const target = byId.get(dep)
      if (target !== undefined) visit(target)
    }
    visiting.delete(task.id)
    if (!visited.has(task.id)) {
      visited.add(task.id)
      order.push(task)
    }
  }
  for (const task of tasks) visit(task)
  return cycle ? [...tasks] : order
}

export async function readOfficialBridge(stateRoot: string, teamId: string): Promise<OfficialBridgeRecord | undefined> {
  try {
    const raw = await readFile(join(stateRoot, teamId, BRIDGE_FILE), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Partial<OfficialBridgeRecord>
    if (record.version !== BRIDGE_RECORD_VERSION) return undefined
    const tasks: Record<string, OfficialBridgeTaskLink> = {}
    for (const [localId, link] of Object.entries(record.tasks ?? {})) {
      if (link === null || typeof link !== 'object') continue
      if (typeof link.officialId !== 'string' || typeof link.revision !== 'number' || typeof link.hash !== 'string') continue
      tasks[localId] = {
        officialId: link.officialId,
        revision: link.revision,
        hash: link.hash,
        origin: link.origin === 'official' ? 'official' : 'metasteer',
      }
    }
    return {
      version: BRIDGE_RECORD_VERSION,
      ...(typeof record.enabledAt === 'number' ? { enabledAt: record.enabledAt } : {}),
      ...(typeof record.lastSyncAt === 'number' ? { lastSyncAt: record.lastSyncAt } : {}),
      baselineOfficialIds: Array.isArray(record.baselineOfficialIds)
        ? record.baselineOfficialIds.filter((id): id is string => typeof id === 'string')
        : [],
      tasks,
      ...(Array.isArray(record.pendingTaskIds)
        ? { pendingTaskIds: record.pendingTaskIds.filter((id): id is string => typeof id === 'string') }
        : {}),
      ...(typeof record.conflicts === 'number' && Number.isFinite(record.conflicts) ? { conflicts: Math.max(0, Math.floor(record.conflicts)) } : {}),
      ...(typeof record.lastError === 'string' && record.lastError !== '' ? { lastError: record.lastError.slice(0, 320) } : {}),
      ...(typeof record.lastErrorAt === 'number' && Number.isFinite(record.lastErrorAt) ? { lastErrorAt: record.lastErrorAt } : {}),
      ...(typeof record.syncCount === 'number' && Number.isFinite(record.syncCount) ? { syncCount: Math.max(0, Math.floor(record.syncCount)) } : {}),
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return undefined
  }
}

export async function writeOfficialBridge(stateRoot: string, teamId: string, record: OfficialBridgeRecord): Promise<void> {
  const dir = join(stateRoot, teamId)
  await mkdir(dir, { recursive: true })
  const target = join(dir, BRIDGE_FILE)
  const temp = join(dir, `.${BRIDGE_FILE}.${randomUUID()}.tmp`)
  await writeFile(temp, JSON.stringify(record, null, 2), 'utf8')
  await rename(temp, target)
}

function officialServiceOf(ctx: Context): OfficialTeamService | undefined {
  const candidate = (ctx as unknown as { get?: (name: string) => unknown }).get?.('agentTeams')
  if (candidate === null || typeof candidate !== 'object') return undefined
  const service = candidate as Partial<OfficialTeamService>
  if (typeof service.isEnabled !== 'function'
    || typeof service.setEnabled !== 'function'
    || typeof service.listTasks !== 'function'
    || typeof service.createTask !== 'function'
    || typeof service.updateTask !== 'function') return undefined
  return candidate as OfficialTeamService
}

function agentOf(ctx: Context, sessionId: string): Agent | undefined {
  const agents = (ctx as unknown as { get?: (name: string) => unknown }).get?.('agents') as AgentServiceFace | undefined
  const agent = agents?.get?.(sessionId)
  if (agent !== undefined) return agent
  const direct = (ctx as unknown as { agents?: AgentServiceFace }).agents
  return direct?.get?.(sessionId)
}

/**
 * 官方任务板镜像协调器。每个团队串行同步，写入防抖避免每次小修改触发抖动。
 */
export class OfficialTeamBridge {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly running = new Set<string>()
  private readonly queued = new Map<string, boolean>()
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly stateDir: string,
  ) {}

  install(): () => void {
    const offWritten = onTeamWritten((stateRoot, teamId) => {
      this.schedule(stateRoot, teamId)
    })
    const anyCtx = this.ctx as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | undefined
    }
    const offEvent = anyCtx.on?.('session/event', (session: unknown, event: unknown) => {
      const type = (event as { type?: unknown } | null)?.type
      if (type !== 'team/task' && type !== 'team/mode') return
      const sid = (session as { id?: unknown } | null)?.id
      if (typeof sid !== 'string' || sid === '') return
      const cwd = (session as { header?: { cwd?: unknown } } | null)?.header?.cwd
      const workspace = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
      void this.scheduleByCaptain(join(workspace, this.stateDir), sid)
    })
    return () => {
      this.dispose()
      offWritten()
      if (typeof offEvent === 'function') offEvent()
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.queued.clear()
  }

  private keyOf(stateRoot: string, teamId: string): string {
    return `${stateRoot}\u0000${teamId}`
  }

  private teamLockKey(stateRoot: string, teamId: string): string {
    // 与 metasteer-teams/tools.ts 的团队锁保持同一命名，确保状态读写严格串行。
    return `team:${stateRoot}:${teamId}`
  }

  schedule(stateRoot: string, teamId: string): void {
    if (this.disposed) return
    const key = this.keyOf(stateRoot, teamId)
    if (this.running.has(key)) {
      this.queued.set(key, true)
      return
    }
    const existing = this.timers.get(key)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      void this.flush(stateRoot, teamId)
    }, SYNC_DEBOUNCE_MS)
    this.timers.set(key, timer)
  }

  private async scheduleByCaptain(stateRoot: string, captainSessionId: string): Promise<void> {
    try {
      const team = await findTeamByCaptain(stateRoot, captainSessionId)
      if (team !== undefined) this.schedule(stateRoot, team.id)
    } catch {
      // 会话事件可能早于团队目录生成，或目录正处于归档移动中；忽略即可。
    }
  }

  private async flush(stateRoot: string, teamId: string): Promise<void> {
    if (this.disposed) return
    const key = this.keyOf(stateRoot, teamId)
    if (this.running.has(key)) {
      this.queued.set(key, true)
      return
    }
    this.running.add(key)
    try {
      await withTeamLock(this.teamLockKey(stateRoot, teamId), async () => {
        if (this.disposed) return
        const team = await readTeam(stateRoot, teamId)
        if (team === undefined || team.phase === 'staged') return
        const service = officialServiceOf(this.ctx)
        if (service === undefined) return
        const captain = agentOf(this.ctx, team.captainSessionId)
        if (captain === undefined) return
        try {
          if (!service.isEnabled(captain)) await service.setEnabled(captain, true)
        } catch (error: unknown) {
          this.logDebug(`official team mode unavailable for ${teamId}: ${String(error)}`)
          return
        }
        let officialTasks = service.listTasks(captain).filter(task => task.status !== 'deleted')
        let record = await readOfficialBridge(stateRoot, teamId)
        if (record === undefined) {
          record = {
            ...emptyBridgeRecord(),
            enabledAt: Date.now(),
            baselineOfficialIds: officialTasks.map(task => task.id),
          }
        } else {
          // 先回读官方侧变化，再写回本地镜像，避免用旧本地状态覆盖刚在官方 UI 完成的操作。
          const reconciled = await this.reconcileInbound(team, officialTasks, record)
          if (reconciled.changed) await writeTeam(stateRoot, team)
          record = reconciled.record
        }
        officialTasks = service.listTasks(captain).filter(task => task.status !== 'deleted')
        const synced = await this.syncOutbound(captain, service, team, officialTasks, record)
        synced.lastSyncAt = Date.now()
        synced.syncCount = (synced.syncCount ?? 0) + 1
        if ((synced.pendingTaskIds ?? []).length === 0) {
          delete synced.lastError
          delete synced.lastErrorAt
        }
        await writeOfficialBridge(stateRoot, teamId, synced)
      })
    } catch (error: unknown) {
      this.logDebug(`official bridge sync failed for ${teamId}: ${String(error)}`)
    } finally {
      this.running.delete(key)
      if (this.queued.get(key) === true && !this.disposed) {
        this.queued.delete(key)
        this.schedule(stateRoot, teamId)
      } else {
        this.queued.delete(key)
      }
    }
  }

  private async applyMutations(
    agent: Agent,
    service: OfficialTeamService,
    mutations: readonly OfficialBridgeMutation[],
  ): Promise<OfficialTeamTaskView | undefined> {
    let latest: OfficialTeamTaskView | undefined
    for (const mutation of mutations) {
      const request = {
        taskId: mutation.taskId,
        expectedRevision: mutation.expectedRevision,
        action: mutation.action,
        ...(mutation.action === 'edit' ? {
          ...(mutation.subject !== undefined ? { subject: mutation.subject } : {}),
          ...(mutation.description !== undefined ? { description: mutation.description } : {}),
        } : {}),
        ...(mutation.action === 'set_dependencies' ? { blockedBy: mutation.blockedBy } : {}),
        ...(mutation.action === 'reassign' && mutation.owner !== undefined ? { owner: mutation.owner } : {}),
      } as Parameters<OfficialTeamService['updateTask']>[1]
      latest = await service.updateTask(agent, request)
    }
    return latest
  }

  private async syncOutbound(
    captain: Agent,
    service: OfficialTeamService,
    team: TeamState,
    officialTasks: readonly OfficialTeamTaskView[],
    record: OfficialBridgeRecord,
  ): Promise<OfficialBridgeRecord> {
    const officialById = new Map(officialTasks.map(task => [task.id, task]))
    const ordered = sortTasksByDependencies(team.tasks)
    const pendingTaskIds: string[] = []
    for (const task of ordered) {
      try {
        const mappedBlockedBy = task.dependencies
          .map(dep => record.tasks[dep]?.officialId)
          .filter((id): id is string => id !== undefined && officialById.has(id))
        let link = record.tasks[task.id]
        if (link !== undefined && !officialById.has(link.officialId)) {
          // 官方任务被删除时重建镜像，避免本地状态永远丢失。
          delete record.tasks[task.id]
          link = undefined
        }
        if (link === undefined) {
          // 桥记录丢失/重建时，优先认领官方板上已带有同一 MetasteerTeams 标记的镜像任务，
          // 避免重复创建官方任务，也避免同一工作同时在两处被认领。
          const marker = `[MetasteerTeams ${task.id} · `
          const usedOfficialIds = new Set(Object.values(record.tasks).map(item => item.officialId))
          const adoptable = officialTasks.find(official =>
            !usedOfficialIds.has(official.id) && official.description.includes(marker))
          if (adoptable !== undefined) {
            link = {
              officialId: adoptable.id,
              revision: adoptable.revision,
              hash: '',
              origin: 'metasteer',
            }
            record.tasks[task.id] = link
            officialById.set(adoptable.id, adoptable)
            this.logDebug(`official bridge adopted existing mirror ${adoptable.id} for task ${task.id}`)
          } else {
            const created = await service.createTask(captain, {
              subject: officialTaskSubject(task),
              description: officialTaskDescription(task),
              blockedBy: mappedBlockedBy,
              writeScopes: [],
            })
            officialById.set(created.id, created)
            link = {
              officialId: created.id,
              revision: created.revision,
              hash: taskSyncHash(task),
              origin: 'metasteer',
            }
            record.tasks[task.id] = link
            const followUps = planOfficialTaskMutations(team, task, created, mappedBlockedBy)
            if (followUps.length > 0) {
              const latest = await this.applyMutations(captain, service, followUps)
              if (latest !== undefined) {
                officialById.set(latest.id, latest)
                link.revision = latest.revision
              }
            }
            link.hash = taskSyncHash(task)
            continue
          }
        }
        const current = officialById.get(link.officialId)
        if (current === undefined) continue
        const localHash = taskSyncHash(task)
        // 若本地未变化但官方 revision 变了，交给 inbound 处理；不要反向覆盖。
        if (localHash === link.hash && current.revision > link.revision) {
          link.revision = current.revision
          continue
        }
        const mutations = planOfficialTaskMutations(team, task, current, mappedBlockedBy)
        if (mutations.length > 0) {
          const latest = await this.applyMutations(captain, service, mutations)
          if (latest !== undefined) {
            officialById.set(latest.id, latest)
            link.revision = latest.revision
          }
        } else {
          link.revision = current.revision
        }
        link.hash = localHash
      } catch (error: unknown) {
        // 单条任务遇到依赖未完成、CAS 冲突或成员会话尚未就绪时保留未同步标记，
        // 下一轮写入继续重试，不阻塞同一团队其他任务的镜像。
        pendingTaskIds.push(task.id)
        const message = String(error)
        if (/revision|conflict|TEAM_TASK_REVISION|already|CAS/iu.test(message)) {
          record.conflicts = (record.conflicts ?? 0) + 1
        }
        record.lastError = clipText(message, 320)
        record.lastErrorAt = Date.now()
        this.logDebug(`official bridge skipped task ${task.id}: ${message}`)
      }
    }
    record.pendingTaskIds = pendingTaskIds
    // 清理本地已不存在的任务映射，不删除官方历史任务（官方板保留审计轨迹）。
    for (const localId of Object.keys(record.tasks)) {
      if (!team.tasks.some(task => task.id === localId)) delete record.tasks[localId]
    }
    return record
  }

  private async reconcileInbound(
    team: TeamState,
    officialTasks: readonly OfficialTeamTaskView[],
    record: OfficialBridgeRecord,
  ): Promise<{ record: OfficialBridgeRecord; changed: boolean }> {
    const linkByOfficialId = new Map<string, { localId: string; link: OfficialBridgeTaskLink }>()
    for (const [localId, link] of Object.entries(record.tasks)) {
      linkByOfficialId.set(link.officialId, { localId, link })
    }
    const baseline = new Set(record.baselineOfficialIds)
    let changed = false
    let nextTaskSeq = team.taskSeq
    for (const official of officialTasks) {
      const mapped = linkByOfficialId.get(official.id)
      if (mapped === undefined) {
        if (baseline.has(official.id)) continue
        // 官方板新建任务：导入本地为未分配任务，并沿用其依赖关系。
        const localId = `t${nextTaskSeq + 1}`
        nextTaskSeq += 1
        const deps = (official.blockedBy ?? [])
          .map(id => linkByOfficialId.get(id)?.localId)
          .filter((id): id is string => id !== undefined)
        const assignee = resolveLocalAssignee(team, official.ownerId)
        const description = official.description.replace(/\n\n\[MetasteerTeams [^\]]+\]$/u, '').trim()
        const imported: TeamTask = {
          id: localId,
          subject: official.subject,
          ...(description !== '' ? { description } : {}),
          status: official.status === 'completed'
            ? 'completed'
            : official.status === 'in_progress' && assignee !== undefined
              ? 'claimed'
              : 'pending',
          ...(assignee !== undefined ? { assignee } : {}),
          dependencies: deps,
          kind: 'work',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        team.tasks.push(imported)
        team.taskSeq = nextTaskSeq
        const link: OfficialBridgeTaskLink = {
          officialId: official.id,
          revision: official.revision,
          hash: taskSyncHash(imported),
          origin: 'official',
        }
        record.tasks[localId] = link
        linkByOfficialId.set(official.id, { localId, link })
        changed = true
        continue
      }
      const localTask = team.tasks.find(task => task.id === mapped.localId)
      if (localTask === undefined) {
        delete record.tasks[mapped.localId]
        changed = true
        continue
      }
      const localHash = taskSyncHash(localTask)
      // 仅在本地自上次同步后未变化且官方产生了新 revision 时回写。
      if (official.revision <= mapped.link.revision || localHash !== mapped.link.hash) continue
      let localChanged = false
      if (official.status === 'completed' && localTask.status !== 'completed') {
        localTask.status = 'completed'
        delete localTask.attemptId
        localTask.updatedAt = Date.now()
        const note = '\n\n[已通过官方 Agent Teams 任务板完成]'
        if (!(localTask.output ?? '').includes(note.trim())) {
          localTask.output = `${(localTask.output ?? '').trim()}${note}`.trim()
        }
        localChanged = true
      } else if (official.status === 'pending' && (localTask.status === 'claimed' || localTask.status === 'in_progress')) {
        localTask.status = 'pending'
        delete localTask.attemptId
        delete localTask.assignee
        localTask.updatedAt = Date.now()
        localChanged = true
      } else if (official.status === 'in_progress') {
        const assignee = resolveLocalAssignee(team, official.ownerId)
        if (assignee !== undefined && (localTask.status === 'pending' || localTask.assignee !== assignee)) {
          localTask.status = localTask.status === 'pending' ? 'claimed' : localTask.status
          localTask.assignee = assignee
          localTask.updatedAt = Date.now()
          localChanged = true
        }
      }
      mapped.link.revision = official.revision
      if (localChanged) mapped.link.hash = taskSyncHash(localTask)
      changed = changed || localChanged
    }
    return { record, changed }
  }

  private logDebug(message: string): void {
    const logger = (this.ctx as unknown as { logger?: LoggerFace }).logger
    try {
      logger?.debug?.(`metasteer-teams: ${message}`)
    } catch {}
  }
}

/** 安装官方协同桥；旧版 Harness 无 agentTeams 时自动空转降级。 */
export function installOfficialTeamBridge(ctx: Context, stateDir: string): () => void {
  const bridge = new OfficialTeamBridge(ctx, stateDir)
  return bridge.install()
}