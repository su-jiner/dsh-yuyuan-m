// MetasteerTeams 编排分析与共享黑板。
//
// 纯只读计算：不修改团队状态、不发送消息、不调用模型，只把当前 DAG、成员负载、
// 关键路径、可并行波次、风险信号和协作备忘录汇总成可操作的结构化建议。
// 设计参考公开的多智能体编排实践（Anthropic orchestrator-worker、MetaGPT 结构化契约、
// AutoGen/OpenHands 可恢复共享状态与任务看板、Anthropic 多智能体研究系统的并行子任务拆分），
// 与官方 Agent Teams 任务板通过 official-bridge 协同。

import type { TeamMember, TeamState, TeamTask, TaskStatus, TaskKind } from './types.js'
import { taskKindOf } from './quality-gates.js'

const PENDING_STALL_MS = 10 * 60 * 1_000
const ACTIVE_STALL_MS = 45 * 60 * 1_000
const READY_TTL_MS = 10 * 60 * 1_000

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'into', 'your', 'about', 'task', 'work',
  'use', 'using', 'make', 'when', 'then', 'than', 'all', 'any', 'not', 'are', 'was', 'were',
  'have', 'has', 'had', 'will', 'can', 'should', 'must', 'please', 'team', 'member',
  '的', '了', '和', '与', '及', '在', '是', '为', '把', '将', '对', '并', '一个', '进行', '需要',
])

const CRITICAL_RE = /\b(critical|urgent|blocker|blocking|p0|prod(?:uction)? outage|security incident)\b|紧急|阻塞|最高优先|立即处理|线上故障/iu
const HIGH_RE = /\b(review|verify|verification|acceptance|gate|fix|repair|security|audit)\b|验收|评审|审核|修复|验证|安全|审计/iu

export type TeamTaskPriorityLabel = 'critical' | 'high' | 'normal' | 'low'

export interface TeamTaskInsight {
  id: string
  subject: string
  status: TaskStatus
  kind: TaskKind
  assignee?: string
  priority: number
  priorityLabel: TeamTaskPriorityLabel
  ready: boolean
  blockedBy: string[]
  downstream: number
  weight: number
  stalled: boolean
}

export interface TeamWorkloadInsight {
  name: string
  role: string
  status: TeamMember['status']
  activeTaskIds: string[]
  pendingTaskIds: string[]
  loadScore: number
  overloaded: boolean
}

export interface TeamAssignmentSuggestion {
  taskId: string
  subject: string
  assignee: string
  reason: string
  score: number
  alternatives: Array<{ assignee: string; score: number }>
}

export interface TeamBlackboard {
  goal: string
  decisions: string[]
  constraints: string[]
  openTasks: string[]
  blockers: string[]
  lessons: string[]
  artifacts: string[]
  summary: string
}

export interface TeamCoordinationPlan {
  waves: string[][]
  maxParallelism: number
  suggestions: string[]
}

export interface TeamOrchestration {
  generatedAt: number
  health: {
    score: number
    grade: 'excellent' | 'good' | 'fair' | 'poor'
    signals: string[]
  }
  counts: {
    tasks: number
    active: number
    completed: number
    failed: number
    ready: number
    blocked: number
    stalled: number
    unassignedReady: number
  }
  readyTaskIds: string[]
  blocked: Array<{ id: string; subject: string; blockedBy: string[] }>
  cycles: string[][]
  criticalPath: { taskIds: string[]; length: number; weight: number }
  failedTaskIds: string[]
  stalledTaskIds: string[]
  tasks: TeamTaskInsight[]
  workload: TeamWorkloadInsight[]
  recommendations: TeamAssignmentSuggestion[]
  blackboard: TeamBlackboard
  coordination: TeamCoordinationPlan
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= max) return clean
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

function tokensOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_./-]+/gu) ?? [])
    .filter(token => token.length >= 2 && !STOP_WORDS.has(token))
}

function isClosed(status: TaskStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed'
}

function kindBasePriority(kind: TaskKind): number {
  switch (kind) {
    case 'requirements': return 86
    case 'repair': return 82
    case 'review': return 76
    case 'verification': return 72
    case 'integration': return 70
    case 'implementation': return 62
    case 'work': return 50
    default: return 50
  }
}

function findCycles(tasks: readonly TeamTask[]): string[][] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const cycles: string[][] = []
  const seen = new Set<string>()
  const visit = (id: string): void => {
    const current = state.get(id)
    if (current === 'done') return
    if (current === 'visiting') {
      const index = stack.indexOf(id)
      if (index >= 0) {
        const cycle = [...stack.slice(index), id]
        const key = [...new Set(cycle)].sort().join(',')
        if (!seen.has(key)) {
          seen.add(key)
          cycles.push(cycle)
        }
      }
      return
    }
    const task = byId.get(id)
    if (task === undefined) return
    state.set(id, 'visiting')
    stack.push(id)
    for (const dep of task.dependencies) if (byId.has(dep)) visit(dep)
    stack.pop()
    state.set(id, 'done')
  }
  for (const task of tasks) visit(task.id)
  return cycles
}

/**
 * 分析团队当前 DAG、负载、风险与协作状态。
 * @param team 团队持久化状态。
 * @param now 当前时间戳，测试可注入固定时间。
 * @returns 只读编排快照，可直接挂到 metasteer_teams_status 返回并在 UI/日志中展示。
 */
export function analyzeTeamOrchestration(team: TeamState, now = Date.now()): TeamOrchestration {
  const tasks = team.tasks
  const byId = new Map(tasks.map(task => [task.id, task]))
  const members = team.members.filter(member => member.status !== 'removed')
  const cycles = findCycles(tasks)
  const dependents = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dep of task.dependencies) {
      const list = dependents.get(dep) ?? []
      list.push(task.id)
      dependents.set(dep, list)
    }
  }
  const downstreamCache = new Map<string, number>()
  const downstreamOf = (id: string): number => {
    const cached = downstreamCache.get(id)
    if (cached !== undefined) return cached
    const visited = new Set<string>()
    const queue = [...(dependents.get(id) ?? [])]
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined || visited.has(current)) continue
      visited.add(current)
      const task = byId.get(current)
      if (task !== undefined && !isClosed(task.status)) queue.push(...(dependents.get(current) ?? []))
    }
    downstreamCache.set(id, visited.size)
    return visited.size
  }

  const taskInsights: TeamTaskInsight[] = tasks.filter(task => task.status !== 'cancelled').map(task => {
    const kind = taskKindOf(task)
    const blockedBy = task.dependencies.filter(dep => {
      const target = byId.get(dep)
      return target !== undefined && target.status !== 'completed'
    })
    const ready = task.status === 'pending' && !task.reassigning && blockedBy.length === 0
    const text = `${task.subject} ${task.description ?? ''} ${task.objective ?? ''}`
    let priority = kindBasePriority(kind) + (task.status === 'failed' ? 12 : 0)
    if (CRITICAL_RE.test(text)) priority = Math.max(priority, 94)
    else if (HIGH_RE.test(text)) priority += 8
    const downstream = downstreamOf(task.id)
    priority += Math.min(16, downstream * 4)
    const ageMs = Math.max(0, now - (task.updatedAt || task.createdAt))
    if (task.status === 'pending' && ageMs > READY_TTL_MS) priority += 4
    priority = clamp(round(priority, 1), 0, 100)
    const priorityLabel: TeamTaskPriorityLabel = priority >= 86 ? 'critical' : priority >= 68 ? 'high' : priority >= 45 ? 'normal' : 'low'
    const stalled = task.reassigning === true
      ? false
      : task.status === 'pending'
        ? blockedBy.length === 0 && ageMs > PENDING_STALL_MS
        : (task.status === 'claimed' || task.status === 'in_progress') && ageMs > ACTIVE_STALL_MS
    return {
      id: task.id,
      subject: task.subject,
      status: task.status,
      kind,
      ...(task.assignee !== undefined && task.assignee !== '' ? { assignee: task.assignee } : {}),
      priority,
      priorityLabel,
      ready,
      blockedBy,
      downstream,
      weight: round(1 + priority / 50, 2),
      stalled,
    }
  })
  const insightById = new Map(taskInsights.map(insight => [insight.id, insight]))
  const readyTaskIds = taskInsights
    .filter(insight => insight.ready)
    .sort((a, b) => b.priority - a.priority || b.downstream - a.downstream || a.id.localeCompare(b.id))
    .map(insight => insight.id)
  const blocked = taskInsights
    .filter(insight => (insight.status === 'pending' || insight.status === 'claimed' || insight.status === 'in_progress') && insight.blockedBy.length > 0)
    .map(insight => ({ id: insight.id, subject: insight.subject, blockedBy: insight.blockedBy }))
  const failedTaskIds = taskInsights.filter(insight => insight.status === 'failed').map(insight => insight.id)
  const stalledTaskIds = taskInsights.filter(insight => insight.stalled).map(insight => insight.id)

  // 关键路径：按依赖拓扑计算最长未完成链（已完成依赖权重归零，避免旧工作拉长路径）。
  const depthCache = new Map<string, { length: number; weight: number; path: string[] }>()
  const resolving = new Set<string>()
  const criticalFrom = (id: string): { length: number; weight: number; path: string[] } => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    const task = byId.get(id)
    if (task === undefined || isClosed(task.status) || resolving.has(id)) return { length: 0, weight: 0, path: [] }
    resolving.add(id)
    let best: { length: number; weight: number; path: string[] } = { length: 0, weight: 0, path: [] }
    for (const dep of task.dependencies) {
      const candidate = criticalFrom(dep)
      if (candidate.length > best.length || (candidate.length === best.length && candidate.weight > best.weight)) best = candidate
    }
    resolving.delete(id)
    const weight = insightById.get(id)?.weight ?? 1
    const result = { length: best.length + 1, weight: round(best.weight + weight, 2), path: [...best.path, id] }
    depthCache.set(id, result)
    return result
  }
  let criticalPath = { taskIds: [] as string[], length: 0, weight: 0 }
  for (const task of tasks) {
    if (isClosed(task.status)) continue
    const candidate = criticalFrom(task.id)
    if (candidate.length > criticalPath.length || (candidate.length === criticalPath.length && candidate.weight > criticalPath.weight)) {
      criticalPath = { taskIds: candidate.path, length: candidate.length, weight: candidate.weight }
    }
  }

  // 成员负载：1 个活跃任务为正常负载，多个并行任务视为过载；pending 已指派按 0.4 计入。
  const workload: TeamWorkloadInsight[] = members.map(member => {
    const assigned = taskInsights.filter(insight => insight.assignee === member.name && !isClosed(insight.status))
    const activeTaskIds = assigned.filter(insight => insight.status === 'claimed' || insight.status === 'in_progress').map(insight => insight.id)
    const pendingTaskIds = assigned.filter(insight => insight.status === 'pending').map(insight => insight.id)
    const loadScore = round(activeTaskIds.length * 1.4 + pendingTaskIds.length * 0.4 + (member.status === 'working' ? 0.2 : 0), 2)
    return {
      name: member.name,
      role: member.role ?? '',
      status: member.status,
      activeTaskIds,
      pendingTaskIds,
      loadScore,
      overloaded: activeTaskIds.length > 1 || loadScore >= 2.4,
    }
  })

  // 协作建议：对 ready 任务按技能关键词匹配 + 空闲度 + 当前负载给出推荐负责人。
  const recommendations: TeamAssignmentSuggestion[] = []
  for (const taskId of readyTaskIds.slice(0, 8)) {
    const insight = insightById.get(taskId)
    const task = byId.get(taskId)
    if (insight === undefined || task === undefined) continue
    const taskTokens = new Set(tokensOf(`${task.subject} ${task.description ?? ''} ${task.objective ?? ''}`))
    const candidates: Array<{ assignee: string; score: number; reason: string }> = []
    for (const member of members) {
      const load = workload.find(item => item.name === member.name)?.loadScore ?? 0
      const roleTokens = tokensOf(member.role ?? '')
      const idTokens = tokensOf(member.name)
      const skillHits = [...new Set([...roleTokens, ...idTokens])].filter(token => taskTokens.has(token))
      let score = 50 + skillHits.length * 14 - load * 16
      if (member.status === 'idle') score += 12
      if (member.status === 'working') score -= 8
      if (insight.assignee === member.name) score += 10
      if (task.kind === 'review' && /review|qa|test|审核|评审|测试/iu.test(`${member.name} ${member.role ?? ''}`)) score += 12
      if (task.kind === 'implementation' && /engineer|developer|dev|coder|实现|开发/iu.test(`${member.name} ${member.role ?? ''}`)) score += 10
      if (task.kind === 'verification' && /qa|test|verify|测试|验证/iu.test(`${member.name} ${member.role ?? ''}`)) score += 12
      const reason = skillHits.length > 0
        ? `matches ${skillHits.slice(0, 3).join(', ')}; load ${load}`
        : `available capacity; load ${load}`
      candidates.push({ assignee: member.name, score: round(score, 1), reason })
    }
    // Captain 只作为没有可用成员或 integration/review 场景的兜底候选。
    const captainScore = 40 + (task.kind === 'integration' || task.kind === 'review' ? 12 : 0) - (insight.assignee === 'captain' ? 8 : 0)
    candidates.push({ assignee: 'captain', score: round(captainScore, 1), reason: 'captain fallback' })
    candidates.sort((a, b) => b.score - a.score || a.assignee.localeCompare(b.assignee))
    const best = candidates[0]
    if (best !== undefined) {
      recommendations.push({
        taskId,
        subject: task.subject,
        assignee: best.assignee,
        reason: best.reason,
        score: best.score,
        alternatives: candidates.slice(1, 4).map(item => ({ assignee: item.assignee, score: item.score })),
      })
    }
  }

  // 并行波次：只对尚未关闭的任务分层，用于 captain 决定一次派发多少成员并行工作。
  const pendingIds = new Set(taskInsights.filter(insight => !isClosed(insight.status) && insight.status !== 'failed').map(insight => insight.id))
  const levelCache = new Map<string, number>()
  const levelOf = (id: string, visiting = new Set<string>()): number => {
    const cached = levelCache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    const task = byId.get(id)
    if (task === undefined || !pendingIds.has(id)) return 0
    visiting.add(id)
    let level = 0
    for (const dep of task.dependencies) {
      const target = byId.get(dep)
      if (target === undefined) continue
      if (target.status === 'completed' || target.status === 'cancelled') continue
      level = Math.max(level, levelOf(dep, visiting) + 1)
    }
    visiting.delete(id)
    levelCache.set(id, level)
    return level
  }
  const waveMap = new Map<number, string[]>()
  for (const task of tasks) {
    if (!pendingIds.has(task.id)) continue
    const level = levelOf(task.id)
    const list = waveMap.get(level) ?? []
    list.push(task.id)
    waveMap.set(level, list)
  }
  const waves = [...waveMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ids]) => ids.sort((a, b) => (insightById.get(b)?.priority ?? 0) - (insightById.get(a)?.priority ?? 0) || a.localeCompare(b)))
  const maxParallelism = waves.reduce((max, wave) => Math.max(max, wave.length), 0)

  const unassignedReady = readyTaskIds.filter(id => {
    const insight = insightById.get(id)
    return insight?.assignee === undefined
  })
  const overloadedMembers = workload.filter(item => item.overloaded)
  const activeCount = taskInsights.filter(insight => insight.status === 'claimed' || insight.status === 'in_progress').length
  const completedCount = taskInsights.filter(insight => insight.status === 'completed').length
  const signals: string[] = []
  let healthScore = 100
  if (cycles.length > 0) {
    healthScore -= Math.min(45, cycles.length * 25)
    signals.push(`dependency cycle detected: ${cycles[0]!.join(' -> ')}`)
  }
  if (failedTaskIds.length > 0) {
    healthScore -= Math.min(24, failedTaskIds.length * 8)
    signals.push(`${failedTaskIds.length} failed task(s) need retry or reassignment: ${failedTaskIds.slice(0, 4).join(', ')}`)
  }
  if (stalledTaskIds.length > 0) {
    healthScore -= Math.min(24, stalledTaskIds.length * 8)
    signals.push(`${stalledTaskIds.length} stalled task(s) without progress: ${stalledTaskIds.slice(0, 4).join(', ')}`)
  }
  if (unassignedReady.length > 0) {
    healthScore -= Math.min(16, unassignedReady.length * 4)
    signals.push(`${unassignedReady.length} ready task(s) unassigned: ${unassignedReady.slice(0, 4).join(', ')}`)
  }
  if (overloadedMembers.length > 0) {
    healthScore -= Math.min(16, overloadedMembers.length * 8)
    signals.push(`overloaded member(s): ${overloadedMembers.map(item => `${item.name} (${item.loadScore})`).join(', ')}`)
  }
  const unfinished = taskInsights.filter(insight => !isClosed(insight.status)).length
  if (unfinished > 0 && members.length === 0) {
    healthScore -= 15
    signals.push('unfinished tasks exist but no active team members')
  }
  if (cycles.length === 0 && stalledTaskIds.length === 0 && failedTaskIds.length === 0 && unassignedReady.length === 0) {
    signals.push(unfinished === 0 ? 'all tasks closed' : 'board is balanced and ready for parallel dispatch')
  }
  healthScore = clamp(Math.round(healthScore), 0, 100)
  const grade: TeamOrchestration['health']['grade'] = healthScore >= 85 ? 'excellent' : healthScore >= 70 ? 'good' : healthScore >= 50 ? 'fair' : 'poor'

  // 协作建议文本：面向 captain 模型，保持简洁英文，便于工具调用后直接执行。
  const suggestions: string[] = []
  if (cycles.length > 0) suggestions.push(`Break dependency cycle first: ${cycles[0]!.join(' -> ')}`)
  if (readyTaskIds.length > 1) suggestions.push(`Dispatch ready tasks in parallel: ${readyTaskIds.slice(0, 6).join(', ')}`)
  else if (readyTaskIds.length === 1) suggestions.push(`Dispatch next ready task: ${readyTaskIds[0]}`)
  if (recommendations.length > 0) {
    const top = recommendations[0]!
    if (top.alternatives.every(item => item.score < top.score)) {
      suggestions.push(`Suggested assignment: ${top.taskId} -> ${top.assignee} (${top.reason})`)
    }
  }
  if (criticalPath.taskIds.length > 0) suggestions.push(`Protect critical path: ${criticalPath.taskIds.join(' -> ')}`)
  for (const member of overloadedMembers) suggestions.push(`Rebalance ${member.name}: ${member.activeTaskIds.length} active tasks`)
  if (stalledTaskIds.length > 0) suggestions.push(`Check stalled tasks: ${stalledTaskIds.slice(0, 4).join(', ')}`)
  if (failedTaskIds.length > 0) suggestions.push(`Retry or reassign failed tasks: ${failedTaskIds.slice(0, 4).join(', ')}`)

  // 共享黑板：把已完成交付、约束、阻塞项与失败教训汇总为可跨成员协作的紧凑事实。
  const completed = taskInsights
    .filter(insight => insight.status === 'completed')
    .map(insight => byId.get(insight.id))
    .filter((task): task is TeamTask => task !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const decisions = completed.slice(0, 5).map(task => {
    const output = (task.output ?? '').trim()
    return `${task.id}: ${clip(output !== '' ? output : task.subject, 160)}`
  })
  const constraints: string[] = []
  if (team.profile?.protocol !== undefined && team.profile.protocol.trim() !== '') constraints.push(clip(team.profile.protocol, 160))
  for (const task of tasks.filter(item => !isClosed(item.status) && item.kind !== undefined && item.kind !== 'work' && item.kind !== 'implementation')) {
    for (const item of task.outOfScope ?? []) if (constraints.length < 5) constraints.push(clip(`${task.id} out-of-scope: ${item}`, 140))
    for (const item of task.acceptance ?? []) if (constraints.length < 5) constraints.push(clip(`${task.id} acceptance: ${item}`, 140))
  }
  const openTasks = taskInsights
    .filter(insight => !isClosed(insight.status))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || b.priority - a.priority || a.id.localeCompare(b.id))
    .slice(0, 8)
    .map(insight => `${insight.id} [${insight.status}]${insight.assignee ? ` -> ${insight.assignee}` : ''} ${clip(insight.subject, 100)}`)
  const blockers = blocked.slice(0, 6).map(item => `${item.id} waits on ${item.blockedBy.join(',')}: ${clip(item.subject, 90)}`)
  const lessons = taskInsights
    .filter(insight => insight.status === 'failed')
    .map(insight => byId.get(insight.id))
    .filter((task): task is TeamTask => task !== undefined)
    .slice(0, 4)
    .map(task => `${task.id}: ${clip(task.output !== undefined && task.output.trim() !== '' ? task.output : task.subject, 160)}`)
  const artifactSet = new Set<string>()
  for (const task of completed) for (const path of task.changedPaths ?? []) if (path !== '' && artifactSet.size < 10) artifactSet.add(path)
  const artifacts = [...artifactSet]
  const summary = clip([
    `Goal: ${clip(team.description ?? team.profile?.description ?? team.name, 160)}`,
    `Open: ${openTasks.length}`,
    `Ready: ${readyTaskIds.length}`,
    `Blocked: ${blocked.length}`,
    `Critical: ${criticalPath.taskIds.join('>') || 'none'}`,
    `Health: ${healthScore}/100`,
  ].join(' | '), 420)

  return {
    generatedAt: now,
    health: { score: healthScore, grade, signals: signals.slice(0, 8) },
    counts: {
      tasks: taskInsights.length,
      active: activeCount,
      completed: completedCount,
      failed: failedTaskIds.length,
      ready: readyTaskIds.length,
      blocked: blocked.length,
      stalled: stalledTaskIds.length,
      unassignedReady: unassignedReady.length,
    },
    readyTaskIds,
    blocked: blocked.slice(0, 12),
    cycles,
    criticalPath: { taskIds: criticalPath.taskIds, length: criticalPath.length, weight: criticalPath.weight },
    failedTaskIds,
    stalledTaskIds,
    tasks: taskInsights,
    workload,
    recommendations,
    blackboard: { goal: clip(team.description ?? team.profile?.description ?? team.name, 300), decisions, constraints: constraints.slice(0, 6), openTasks, blockers, lessons, artifacts, summary },
    coordination: { waves, maxParallelism, suggestions: suggestions.slice(0, 8) },
  }
}

/** 把编排快照渲染为 metasteer_teams_status 的可读文本段落。 */
export function renderOrchestration(orchestration: TeamOrchestration): string[] {
  const lines: string[] = []
  const { health, counts, coordination, blackboard } = orchestration
  lines.push(`Orchestration: health ${health.score}/100 (${health.grade}) · ready ${counts.ready} · active ${counts.active} · blocked ${counts.blocked} · stalled ${counts.stalled}`)
  if (orchestration.criticalPath.taskIds.length > 0) {
    lines.push(`Critical path: ${orchestration.criticalPath.taskIds.join(' -> ')} (weight ${orchestration.criticalPath.weight})`)
  }
  if (orchestration.readyTaskIds.length > 0) lines.push(`Ready now: ${orchestration.readyTaskIds.join(', ')}`)
  if (orchestration.blocked.length > 0) {
    lines.push(`Blocked: ${orchestration.blocked.slice(0, 6).map(item => `${item.id}←${item.blockedBy.join(',')}`).join(' · ')}`)
  }
  if (orchestration.workload.length > 0) {
    lines.push(`Workload: ${orchestration.workload.map(item => `${item.name} ${item.activeTaskIds.length} active/${item.pendingTaskIds.length} pending (load ${item.loadScore}${item.overloaded ? ', overloaded' : ''})`).join(' · ')}`)
  }
  if (orchestration.recommendations.length > 0) {
    lines.push('Suggested assignments:')
    for (const item of orchestration.recommendations.slice(0, 5)) {
      lines.push(`  - ${item.taskId} → ${item.assignee} (${item.reason}; score ${item.score})`)
    }
  }
  if (coordination.waves.length > 0) {
    lines.push(`Parallel waves (max ${coordination.maxParallelism}): ${coordination.waves.slice(0, 4).map((wave, index) => `W${index + 1}[${wave.join(',')}]`).join(' → ')}`)
  }
  if (coordination.suggestions.length > 0) {
    lines.push('Coordination suggestions:')
    for (const suggestion of coordination.suggestions.slice(0, 5)) lines.push(`  - ${suggestion}`)
  }
  if (health.signals.length > 0) lines.push(`Health signals: ${health.signals.join('; ')}`)
  lines.push(`Blackboard: ${blackboard.summary}`)
  return lines
}
