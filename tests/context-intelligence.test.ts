import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildContextIntelligence,
  compositionPercentages,
  tokenizeContextText,
} from '../src/integrations/metasteer-context/host/intelligence.js'
import type { Snapshot, SurfaceNode } from '../src/integrations/metasteer-context/shared/types.js'

const root = resolve(new URL('..', import.meta.url).pathname)

function snapshotOf(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    ok: true,
    model: 'deepseek-chat',
    provider: 'deepseek',
    contextWindow: 100_000,
    maxOutputTokens: 8_000,
    current: {
      system: 2_000,
      tools: 3_000,
      user: 1_500,
      inject: 2_500,
      skill: 1_000,
      assistant: 4_000,
      assistantAnswerTokens: 3_000,
      tool: 21_000,
      total: 35_000,
    },
    lastUser: '修复上下文统计并确保不与其他插件冲突',
    counts: { turns: 4, steps: 10, injects: 2, compactions: 0, prunes: 0, skills: 1 },
    requests: [
      { seq: 1, time: 1_000, total: 20_000, prompt: 18_000, cacheRead: 9_000, system: 2_000, tools: 3_000, user: 500, inject: 0, assistant: 1_000, tool: 5_000 },
      { seq: 2, time: 2_000, total: 35_000, prompt: 32_000, cacheRead: 24_000, system: 2_000, tools: 3_000, user: 1_500, inject: 2_500, assistant: 4_000, tool: 21_000 },
    ],
    systems: [{ seq: 1, time: 100, tokens: 2_000 }],
    nodes: [
      { seq: 1, time: 1_000, cat: 'user', tokens: 500, text: '请修复上下文统计，必须保持官方插件独立。' },
      { seq: 2, time: 1_100, cat: 'assistant', tokens: 400, answerTokens: 300, text: 'Decided to adopt tiered memory. We must keep the API external-only.' },
      { seq: 3, time: 1_200, cat: 'tool', tokens: 5_000, tool: 'bash', text: 'x'.repeat(2000) },
      { seq: 4, time: 1_300, cat: 'tool', tokens: 5_000, tool: 'bash', text: 'x'.repeat(2000) },
      { seq: 5, time: 1_400, cat: 'tool', tokens: 800, tool: 'read_file', err: true, text: 'Error: ENOENT missing file' },
      { seq: 6, time: 1_500, cat: 'assistant', tokens: 1_200, reasoning: 800, answerTokens: 300, text: '下一步需要验证 Windows 兼容性吗？' },
    ],
    events: [],
    droppedNodes: 0,
    archive: [],
    fileOps: [
      { seq: 3, path: 'src/context.ts', kind: 'write', tool: 'edit', err: false, added: 20, removed: 2 },
      { seq: 2, path: 'src/context.ts', kind: 'read', tool: 'read', err: false, added: 0, removed: 0 },
      { seq: 4, path: 'lib/index.js', kind: 'read', tool: 'read', err: true, added: 0, removed: 0 },
    ],
    ...overrides,
  }
}

describe('external context intelligence engine', () => {
  it('produces stable empty-state output without NaN and keeps isolation flags', () => {
    const result = buildContextIntelligence(snapshotOf({
      contextWindow: 0,
      current: { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 0 },
      nodes: [],
      fileOps: [],
      requests: [],
      lastUser: '',
    }), { now: 12345 })
    expect(result.schemaVersion).toBe(1)
    expect(result.generatedAt).toBe(12345)
    expect(result.engine.scope).toBe('external-only')
    expect(result.engine.promptInjection).toBe(false)
    expect(result.isolation).toMatchObject({
      externalOnly: true,
      dshUi: false,
      promptInjection: false,
      projectionNamespace: 'metasteerContext',
      conflictsWithOfficialContext: false,
    })
    expect(result.stats.tokens.total).toBe(0)
    expect(result.stats.pressure).toBe('low')
    expect(result.memory.items).toEqual([])
    expect(result.memory.tiers.working.budgetPct).toBe(60)
    expect(result.memory.tiers.recall.budgetPct).toBe(25)
    expect(result.memory.tiers.archival.budgetPct).toBe(15)
    expect(Number.isFinite(result.quality.score)).toBe(true)
    expect(Number.isFinite(result.quality.rotRisk)).toBe(true)
  })

  it('computes token budget, pressure, composition and observed cache hit rate', () => {
    const result = buildContextIntelligence(snapshotOf({
      contextWindow: 100_000,
      maxOutputTokens: 8_000,
      current: {
        system: 40_000,
        tools: 50_000,
        user: 5_000,
        inject: 0,
        skill: 0,
        assistant: 5_000,
        tool: 20_000,
        total: 120_000,
      },
    }))
    expect(result.stats.tokens.utilizationPct).toBe(120)
    expect(result.stats.tokens.outputReserve).toBe(8_000)
    expect(result.stats.tokens.safeInputLimit).toBe(92_000)
    expect(result.stats.tokens.headroom).toBe(0)
    expect(result.stats.pressure).toBe('critical')
    const system = result.stats.composition.find(entry => entry.category === 'system')
    expect(system).toBeDefined()
    expect(system?.sharePct).toBeCloseTo(33.33, 1)
    expect(compositionPercentages(result.stats.composition).reduce((sum, item) => sum + item.pct, 0)).toBeGreaterThan(99)
    expect(result.cache.observedCacheReadTokens).toBe(33_000)
    expect(result.cache.observedPromptTokens).toBe(50_000)
    expect(result.cache.observedCacheHitPct).toBe(66)
    expect(result.recommendations.some(item => item.id === 'native-compaction')).toBe(true)
  })

  it('detects duplicate and stale tool context without double-counting the same nodes', () => {
    const result = buildContextIntelligence(snapshotOf({ nodes: [
      { seq: 1, cat: 'user', tokens: 200, text: 'analyze repo' },
      ...Array.from({ length: 12 }, (_, index) => ({
        seq: index + 2,
        cat: 'tool' as const,
        tokens: 500,
        tool: 'bash',
        text: index < 2 ? 'same tool output body '.repeat(30) : `unique tool output ${index} `.repeat(20),
      })),
    ] }))
    const dedupe = result.compression.opportunities.find(item => item.action === 'dedupe_repeated_context')
    expect(dedupe).toBeDefined()
    expect(dedupe?.estimatedSavingsTokens).toBe(500)
    expect(dedupe?.nodeSeqs).toEqual([2])
    const prune = result.compression.opportunities.find(item => item.action === 'prune_stale_tool_results')
    expect(prune).toBeDefined()
    expect(prune?.nodeSeqs).not.toContain(2)
    expect(result.compression.totalReclaimableTokens).toBe(
      result.compression.opportunities.reduce((sum, item) => sum + item.estimatedSavingsTokens, 0),
    )
    expect(result.compression.projectedTokensAfter).toBe(
      Math.max(0, result.stats.tokens.total - result.compression.totalReclaimableTokens),
    )
    expect(result.quality.redundancyRatio).toBeGreaterThan(0)
  })

  it('builds tiered memory scores, ledger snippets and query-sensitive ranking', () => {
    const snapshot = snapshotOf()
    const result = buildContextIntelligence(snapshot, { query: 'ENOENT missing file', maxItems: 10 })
    const weights = result.memory.policy.weights
    expect(weights.recency + weights.importance + weights.relevance + weights.pin).toBeCloseTo(1, 5)
    expect(result.memory.items.length).toBeLessThanOrEqual(10)
    const scores = result.memory.items.map(item => item.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    expect(result.memory.items[0]?.seq).toBe(5)
    expect(result.memory.items[0]?.error).toBe(true)
    expect(result.memory.ledger.goals.join(' ')).toContain('上下文统计')
    expect(result.memory.ledger.decisions.join(' ')).toContain('tiered memory')
    expect(result.memory.ledger.constraints.join(' ')).toContain('must keep')
    expect(result.memory.ledger.openQuestions.join(' ')).toContain('兼容性')
    expect(result.memory.ledger.artifacts.find(item => item.path === 'src/context.ts')).toMatchObject({
      path: 'src/context.ts',
      kind: 'write',
      count: 2,
    })
    expect(result.memory.ledger.openErrors.some(item => item.tool === 'read_file')).toBe(true)
    const tiers = result.memory.tiers
    expect(tiers.working.items + tiers.recall.items + tiers.archival.items).toBe(result.memory.itemsTotal)
  })

  it('separates cached prefix from volatile dynamic context and tracks prefix changes', () => {
    const result = buildContextIntelligence(snapshotOf({
      systems: [
        { seq: 1, time: 100, tokens: 2_000 },
        { seq: 10, time: 900, tokens: 2_050 },
        { seq: 20, time: 1_900, tokens: 2_100 },
      ],
      current: {
        system: 2_100, tools: 3_000, user: 1_500, inject: 2_500, skill: 1_000, assistant: 4_000, tool: 21_000, total: 35_100,
      },
    }))
    expect(result.cache.prefixChanges).toBe(2)
    expect(result.cache.prefixStable).toBe(false)
    expect(result.cache.lastChangeSeq).toBe(20)
    expect(result.cache.stabilityScore).toBeCloseTo(0.64, 2)
    expect(result.cache.cacheableTokens).toBe(5_100)
    expect(result.cache.volatileTokens).toBe(30_000)
    expect(result.recommendations.some(item => item.id === 'stabilize-prefix')).toBe(true)
    expect(tokenizeContextText('修复 Context Engineering 上下文').length).toBeGreaterThan(3)
  })

  it('caps analysis on large histories and stays fast', () => {
    const nodes: SurfaceNode[] = Array.from({ length: 900 }, (_, index) => ({
      seq: index + 1,
      cat: index % 3 === 0 ? 'tool' : 'assistant',
      tokens: 100,
      ...(index % 3 === 0 ? { tool: 'bash' } : {}),
      text: `node ${index} payload `.repeat(8),
    }))
    const archive: SurfaceNode[] = Array.from({ length: 250 }, (_, index) => ({
      seq: index + 1,
      cat: 'tool',
      tokens: 50,
      text: `archive ${index} `.repeat(8),
    }))
    const started = performance.now()
    const result = buildContextIntelligence(snapshotOf({ nodes, archive }))
    const elapsed = performance.now() - started
    expect(result.memory.truncated).toBe(true)
    expect(result.truncatedNodes).toBe(550)
    expect(result.memory.itemsTotal).toBeLessThanOrEqual(600)
    expect(elapsed).toBeLessThan(1_000)
  })

  it('keeps context integration static surfaces external-only and namespaced', () => {
    const clientSource = readFileSync(resolve(root, 'src/client.ts'), 'utf8')
    expect(clientSource).not.toContain('integrations/metasteer-context/client')
    const hostDir = resolve(root, 'src/integrations/metasteer-context/host')
    const files = readdirSync(hostDir).filter(name => name.endsWith('.ts'))
    for (const name of files) {
      const source = readFileSync(resolve(hostDir, name), 'utf8')
      expect(source).not.toMatch(/ctx\.systemPrompt\.section|systemPrompt\.register|ctx\.tools\.register|ctx\.slots\.register|ctx\.commands\.register/u)
    }
    expect(files).not.toContain('promptInjection.ts')
    for (const route of ['detail', 'intelligence', 'overview', 'activity']) {
      const source = readFileSync(resolve(hostDir, route === 'intelligence' ? 'intelligenceRoute.ts' : route === 'overview' ? 'overview.ts' : route === 'activity' ? 'activityRoute.ts' : 'detail.ts'), 'utf8')
      expect(source).toContain(`/api/metasteer-context/${route}`)
    }
    for (const projection of ['metasteerContextTimeline', 'metasteerContextHeaders', 'metasteerContextActivity']) {
      const source = readFileSync(resolve(hostDir, 'timeline.ts'), 'utf8') + readFileSync(resolve(hostDir, 'headers.ts'), 'utf8') + readFileSync(resolve(hostDir, 'activity.ts'), 'utf8')
      expect(source).toContain(projection === 'metasteerContextTimeline' ? 'metasteerContextTimeline' : projection)
    }
  })
})