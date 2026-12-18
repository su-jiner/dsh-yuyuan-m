import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  desiredOfficialState,
  officialTaskDescription,
  planOfficialTaskMutations,
  resolveLocalAssignee,
  resolveOfficialOwnerId,
  sortTasksByDependencies,
  taskSyncHash,
  OfficialTeamBridge,
  type OfficialTeamService,
  type OfficialTeamTaskView,
} from '../src/integrations/metasteer-teams/official-bridge.js'
import { createTeamDir, readTeam, writeTeam } from '../src/integrations/metasteer-teams/state.js'
import type { TeamState, TeamTask } from '../src/integrations/metasteer-teams/types.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function teamOf(overrides: Partial<TeamState> = {}): TeamState {
  return {
    name: 'context-squad',
    id: 'context-squad',
    description: 'Improve context pipeline',
    captainSessionId: 'captain-session',
    createdAt: 1_000,
    members: [{
      id: 'member-session-1',
      name: 'researcher',
      role: 'research',
      status: 'idle',
      joinedAt: 1_100,
    }],
    tasks: [],
    taskSeq: 0,
    phase: 'running',
    ...overrides,
  }
}

function taskOf(overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: 't1',
    subject: 'Map context pipeline',
    description: 'Inspect the existing context integration and summarize constraints.',
    status: 'pending',
    dependencies: [],
    createdAt: 1_900,
    updatedAt: 2_000,
    ...overrides,
  }
}

function officialOf(overrides: Partial<OfficialTeamTaskView> = {}): OfficialTeamTaskView {
  return {
    id: 'task-1',
    revision: 1,
    subject: 'Map context pipeline',
    description: officialTaskDescription(taskOf()),
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ...overrides,
  }
}

function fakeOfficialService(): {
  service: OfficialTeamService
  calls: string[]
  tasks: Map<string, OfficialTeamTaskView>
  addOfficialTask(task: Partial<OfficialTeamTaskView>): OfficialTeamTaskView
} {
  let enabled = false
  let nextNumber = 1
  const calls: string[] = []
  const tasks = new Map<string, OfficialTeamTaskView>()
  const applyOwner = (task: OfficialTeamTaskView, owner: string | undefined): OfficialTeamTaskView => {
    const next = { ...task, revision: task.revision + 1 }
    if (owner === undefined) {
      delete next.ownerId
      delete next.ownerName
      return { ...next, status: 'pending' }
    }
    next.ownerId = owner
    next.ownerName = owner === 'captain-session' ? 'captain' : 'researcher'
    next.status = 'in_progress'
    return next
  }
  const service: OfficialTeamService = {
    isEnabled: () => enabled,
    async setEnabled(_agent, value) {
      enabled = value
      calls.push(`setEnabled:${value}`)
    },
    listTasks: () => [...tasks.values()].filter(task => task.status !== 'deleted'),
    async createTask(_agent, request) {
      if (!enabled) throw new Error('TEAM_DISABLED')
      const id = `task-${nextNumber++}`
      const created: OfficialTeamTaskView = {
        id,
        revision: 1,
        subject: request.subject,
        description: request.description,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
      }
      tasks.set(id, created)
      calls.push(`create:${id}:${created.subject}`)
      return created
    },
    async updateTask(_agent, request) {
      const current = tasks.get(request.taskId)
      if (current === undefined) throw new Error('TEAM_TASK_NOT_FOUND')
      if (current.revision !== request.expectedRevision) throw new Error('TEAM_TASK_STALE_REVISION')
      calls.push(`update:${request.taskId}:${request.action}`)
      let next: OfficialTeamTaskView
      if (request.action === 'edit') {
        next = {
          ...current,
          revision: current.revision + 1,
          ...(request.subject !== undefined ? { subject: request.subject } : {}),
          ...(request.description !== undefined ? { description: request.description } : {}),
        }
      } else if (request.action === 'set_dependencies') {
        next = { ...current, revision: current.revision + 1, blockedBy: [...(request.blockedBy ?? [])] }
      } else if (request.action === 'reassign') {
        next = applyOwner(current, request.owner)
      } else if (request.action === 'reopen') {
        next = { ...current, revision: current.revision + 1, status: 'pending' }
        delete next.ownerId
        delete next.ownerName
      } else if (request.action === 'complete') {
        if (current.status !== 'in_progress') throw new Error('TEAM_TASK_INVALID_TRANSITION')
        next = { ...current, revision: current.revision + 1, status: 'completed' }
      } else {
        throw new Error(`unsupported ${request.action}`)
      }
      tasks.set(next.id, next)
      return next
    },
  }
  return {
    service,
    calls,
    tasks,
    addOfficialTask(task) {
      const id = task.id ?? `task-${nextNumber++}`
      const created: OfficialTeamTaskView = {
        id,
        revision: 1,
        subject: 'Official-created task',
        description: 'Created from the official Agent Teams board for reconciliation.',
        status: 'pending',
        blockedBy: [],
        writeScopes: [],
        ...task,
      }
      tasks.set(id, created)
      return created
    },
  }
}

describe('MetasteerTeams × official Agent Teams federation', () => {
  it('maps local status and ownership into legal official task transitions', () => {
    const team = teamOf()
    expect(resolveOfficialOwnerId(team, 'researcher')).toBe('member-session-1')
    expect(resolveOfficialOwnerId(team, 'captain')).toBe('captain-session')
    expect(resolveOfficialOwnerId(team, 'unspawned')).toBeUndefined()
    expect(resolveLocalAssignee(team, 'member-session-1')).toBe('researcher')
    expect(desiredOfficialState(team, taskOf({ status: 'claimed', assignee: 'researcher' }))).toEqual({
      status: 'in_progress',
      ownerId: 'member-session-1',
    })
    expect(desiredOfficialState(team, taskOf({ status: 'completed' }))).toEqual({
      status: 'completed',
      ownerId: 'captain-session',
    })

    const description = officialTaskDescription(taskOf())
    expect(description).toContain('[MetasteerTeams t1 · work]')
    expect(taskSyncHash(taskOf())).not.toBe(taskSyncHash(taskOf({ status: 'claimed', assignee: 'researcher' })))

    const reassign = planOfficialTaskMutations(team, taskOf({ status: 'in_progress', assignee: 'researcher' }), officialOf(), [])
    expect(reassign).toEqual([
      { action: 'reassign', taskId: 'task-1', expectedRevision: 1, owner: 'member-session-1' },
    ])
    const complete = planOfficialTaskMutations(team, taskOf({ status: 'completed' }), officialOf(), [])
    expect(complete.map(item => item.action)).toEqual(['reassign', 'complete'])
    expect(complete.map(item => item.expectedRevision)).toEqual([1, 2])
    const reopen = planOfficialTaskMutations(team, taskOf({ status: 'pending' }), officialOf({ status: 'completed' }), [])
    expect(reopen.map(item => item.action)).toEqual(['reopen'])
    const deps = planOfficialTaskMutations(team, taskOf(), officialOf(), ['task-0'])
    expect(deps).toEqual([
      { action: 'set_dependencies', taskId: 'task-1', expectedRevision: 1, blockedBy: ['task-0'] },
    ])
    const ordered = sortTasksByDependencies([
      taskOf({ id: 't2', dependencies: ['t1'] }),
      taskOf({ id: 't1' }),
    ])
    expect(ordered.map(task => task.id)).toEqual(['t1', 't2'])
  })

  it('mirrors local tasks to official board, syncs completion and imports official tasks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'metasteer-bridge-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const stateDir = '.metasteer-teams'
    const stateRoot = join(root, stateDir)
    const initial = teamOf({ tasks: [taskOf()], taskSeq: 1 })
    await createTeamDir(stateRoot, initial)
    const official = fakeOfficialService()
    const listeners: Array<(...args: unknown[]) => void> = []
    const ctx = {
      get(name: string) {
        if (name === 'agentTeams') return official.service
        if (name === 'agents') return { get: (id: string) => id === 'captain-session' ? { id, session: { id, header: { cwd: root } } } : undefined }
        return undefined
      },
      on(name: string, listener: (...args: unknown[]) => void) {
        if (name === 'session/event') {
          listeners.push(listener)
          return () => {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          }
        }
        return undefined
      },
      logger: { debug() {}, warn() {} },
    }
    const bridge = new OfficialTeamBridge(ctx as never, stateDir)
    const uninstall = bridge.install()
    cleanups.push(uninstall)

    // 写盘通知触发防抖同步。
    await writeTeam(stateRoot, initial)
    await new Promise(resolve => setTimeout(resolve, 320))
    expect(official.calls).toContain('setEnabled:true')
    expect(official.tasks.size).toBe(1)
    const mirrored = [...official.tasks.values()][0]
    expect(mirrored?.subject).toBe('Map context pipeline')
    expect(mirrored?.description).toContain('[MetasteerTeams t1 · work]')

    // 本地完成 → 官方先 reassign 再 complete。
    const completed = await readTeam(stateRoot, initial.id)
    expect(completed).toBeDefined()
    if (completed !== undefined) {
      completed.tasks[0]!.status = 'completed'
      completed.tasks[0]!.assignee = 'researcher'
      completed.tasks[0]!.updatedAt = Date.now()
      await writeTeam(stateRoot, completed)
    }
    await new Promise(resolve => setTimeout(resolve, 320))
    expect([...official.tasks.values()][0]?.status).toBe('completed')
    expect([...official.tasks.values()][0]?.ownerId).toBe('member-session-1')

    // 官方侧新建任务 → session 事件触发导入本地。
    const external = official.addOfficialTask({ id: 'task-90', subject: 'Official follow-up' })
    for (const listener of listeners) {
      listener(
        { id: 'captain-session', header: { cwd: root } },
        { type: 'team/task', seq: 99, data: { version: 2, teamId: 'captain-session', task: external } },
      )
    }
    await new Promise(resolve => setTimeout(resolve, 420))
    const afterImport = await readTeam(stateRoot, initial.id)
    expect(afterImport?.tasks.some(task => task.subject === 'Official follow-up' && task.id === 't2')).toBe(true)
    expect(afterImport?.taskSeq).toBe(2)
  })

  it('adopts an orphan official mirror by its MetasteerTeams marker instead of creating a duplicate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'metasteer-bridge-adopt-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const stateDir = '.metasteer-teams'
    const stateRoot = join(root, stateDir)
    const initial = teamOf({ tasks: [taskOf()], taskSeq: 1 })
    await createTeamDir(stateRoot, initial)
    const official = fakeOfficialService()
    // 模拟桥记录丢失后官方板上仍保留着同一任务的镜像。
    official.addOfficialTask({
      id: 'task-70',
      subject: 'Map context pipeline',
      description: 'Older description from previous mirror\n\n[MetasteerTeams t1 · work]',
    })
    const ctx = {
      get(name: string) {
        if (name === 'agentTeams') return official.service
        if (name === 'agents') return { get: (id: string) => id === 'captain-session' ? { id, session: { id, header: { cwd: root } } } : undefined }
        return undefined
      },
      on() { return undefined },
      logger: { debug() {}, warn() {} },
    }
    const bridge = new OfficialTeamBridge(ctx as never, stateDir)
    const uninstall = bridge.install()
    cleanups.push(uninstall)
    await writeTeam(stateRoot, initial)
    await new Promise(resolve => setTimeout(resolve, 320))
    expect(official.tasks.size).toBe(1)
    expect(official.calls.some(call => call.startsWith('create:'))).toBe(false)
    expect(official.tasks.has('task-70')).toBe(true)
    expect(official.calls).toContain('update:task-70:edit')
  })
})