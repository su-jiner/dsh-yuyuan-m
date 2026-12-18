import { describe, expect, it } from 'vitest'
import { analyzeTeamOrchestration, renderOrchestration } from '../src/integrations/metasteer-teams/orchestration.js'
import type { TeamMember, TeamState, TeamTask } from '../src/integrations/metasteer-teams/types.js'

const NOW = 100_000_000

function memberOf(name: string, role: string, status: TeamMember['status'], id = `session-${name}`): TeamMember {
  return { id, name, role, status, joinedAt: 1_000 }
}

function taskOf(overrides: Partial<TeamTask> & Pick<TeamTask, 'id' | 'subject' | 'status'>): TeamTask {
  return {
    dependencies: [],
    createdAt: NOW - 60_000,
    updatedAt: NOW - 2_000,
    ...overrides,
  }
}

function teamOf(overrides: Partial<TeamState> = {}): TeamState {
  return {
    name: 'context-squad',
    id: 'context-squad',
    description: 'Ship external context memory bank with official Agent Teams interop',
    profile: { name: 'default', protocol: 'Keep official DSH behavior unchanged' },
    captainSessionId: 'captain-session',
    createdAt: 1_000,
    members: [
      memberOf('alice', 'engineer', 'working'),
      memberOf('bob', 'reviewer', 'working'),
      memberOf('charlie', 'qa tester', 'idle'),
    ],
    tasks: [
      taskOf({ id: 't1', subject: 'Requirements baseline', status: 'completed', kind: 'requirements', output: 'Adopted external memory design', changedPaths: ['src/context.ts'], assignee: 'captain' }),
      taskOf({ id: 't2', subject: 'Critical security fix for context route', description: 'Must stop official hook injection', status: 'pending', kind: 'implementation', dependencies: ['t1'] }),
      taskOf({ id: 't3', subject: 'Build status dashboard', status: 'in_progress', kind: 'implementation', dependencies: ['t1'], assignee: 'alice' }),
      taskOf({ id: 't4', subject: 'Review context changes', status: 'pending', kind: 'review', dependencies: ['t2', 't3'], assignee: 'bob' }),
      taskOf({ id: 't5', subject: 'Flaky test', status: 'failed', assignee: 'alice', output: 'timeout in vitest' }),
      taskOf({ id: 't6', subject: 'Verify Windows and macOS', status: 'claimed', kind: 'verification', assignee: 'alice' }),
      taskOf({ id: 't7', subject: 'Update documentation', status: 'pending', kind: 'implementation', dependencies: ['t1'], assignee: 'charlie' }),
    ],
    taskSeq: 7,
    phase: 'running',
    ...overrides,
  }
}

describe('MetasteerTeams orchestration analysis', () => {
  it('computes ready tasks, critical path, workload, waves, assignments and shared blackboard', () => {
    const team = teamOf()
    const result = analyzeTeamOrchestration(team, NOW)
    expect(result.readyTaskIds[0]).toBe('t2')
    expect(result.readyTaskIds).toContain('t7')
    expect(result.blocked.find(item => item.id === 't4')?.blockedBy.sort()).toEqual(['t2', 't3'])
    expect(result.criticalPath.taskIds[0]).toBe('t2')
    expect(result.criticalPath.taskIds).toContain('t4')
    expect(result.criticalPath.length).toBe(2)
    expect(result.failedTaskIds).toEqual(['t5'])
    expect(result.stalledTaskIds).toEqual([])

    const alice = result.workload.find(item => item.name === 'alice')
    expect(alice?.activeTaskIds.sort()).toEqual(['t3', 't6'])
    expect(alice?.overloaded).toBe(true)
    expect(result.workload.find(item => item.name === 'charlie')?.overloaded).toBe(false)

    const suggestion = result.recommendations.find(item => item.taskId === 't2')
    expect(suggestion).toBeDefined()
    expect(suggestion?.assignee).toBe('charlie')
    expect(suggestion?.alternatives.length).toBeGreaterThan(0)

    expect(result.coordination.maxParallelism).toBeGreaterThanOrEqual(2)
    expect(result.coordination.waves.some(wave => wave.includes('t4'))).toBe(true)
    expect(result.coordination.waves[0]).toContain('t2')
    expect(result.coordination.suggestions.some(item => item.includes('parallel'))).toBe(true)
    expect(result.coordination.suggestions.some(item => item.includes('Rebalance alice'))).toBe(true)

    expect(result.blackboard.decisions.some(item => item.includes('Adopted external memory design'))).toBe(true)
    expect(result.blackboard.lessons.some(item => item.includes('timeout in vitest'))).toBe(true)
    expect(result.blackboard.artifacts).toContain('src/context.ts')
    expect(result.blackboard.constraints[0]).toContain('official DSH')
    expect(result.blackboard.blockers.some(item => item.startsWith('t4 waits on'))).toBe(true)
    expect(result.health.score).toBeLessThan(100)
    expect(result.health.grade).toBe('good')
    expect(result.health.signals.some(item => item.includes('failed task'))).toBe(true)
    expect(result.health.signals.some(item => item.includes('overloaded member'))).toBe(true)
    expect(result.health.signals.some(item => item.includes('unassigned'))).toBe(true)

    const rendered = renderOrchestration(result).join('\n')
    expect(rendered).toContain('Orchestration: health')
    expect(rendered).toContain('Critical path: t2 -> t4')
    expect(rendered).toContain('Suggested assignments:')
    expect(rendered).toContain('Blackboard:')
  })

  it('detects dependency cycles and stalled work without throwing', () => {
    const team = teamOf({
      members: [memberOf('alice', 'engineer', 'idle')],
      tasks: [
        taskOf({ id: 't1', subject: 'Loop a', status: 'pending', dependencies: ['t2'], updatedAt: NOW - 60 * 60 * 1_000 }),
        taskOf({ id: 't2', subject: 'Loop b', status: 'pending', dependencies: ['t1'], updatedAt: NOW - 60 * 60 * 1_000 }),
        taskOf({ id: 't3', subject: 'Stuck work', status: 'in_progress', assignee: 'alice', updatedAt: NOW - 2 * 60 * 60 * 1_000 }),
      ],
    })
    const result = analyzeTeamOrchestration(team, NOW)
    expect(result.cycles.length).toBeGreaterThan(0)
    expect(result.cycles[0]?.length).toBeGreaterThanOrEqual(3)
    expect(result.health.score).toBeLessThan(70)
    expect(result.stalledTaskIds).toContain('t3')
    expect(result.coordination.suggestions[0]).toContain('Break dependency cycle')
    expect(result.recommendations.length).toBe(0)
  })
})
