import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryBankStore } from '../src/integrations/metasteer-context/host/memoryStore.js'
import type { Snapshot } from '../src/integrations/metasteer-context/shared/types.js'

const tempDirs: string[] = []

async function storeOf(): Promise<MemoryBankStore> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-memory-bank-'))
  tempDirs.push(directory)
  return new MemoryBankStore({ directory })
}

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function snapshotOf(): Snapshot {
  return {
    ok: true,
    contextWindow: 100_000,
    maxOutputTokens: 8_000,
    current: { system: 2_000, tools: 3_000, user: 1_000, inject: 0, skill: 0, assistant: 2_000, tool: 4_000, total: 12_000 },
    lastUser: '请修复上下文统计并保持官方插件独立，必须支持 Windows 和 macOS。',
    counts: { turns: 2, steps: 5, injects: 0, compactions: 0, prunes: 0, skills: 0 },
    requests: [],
    events: [],
    systems: [],
    nodes: [
      { seq: 1, time: 1_000, cat: 'user', tokens: 300, text: '请修复上下文统计并保持官方插件独立，必须支持 Windows 和 macOS。' },
      { seq: 2, time: 1_100, cat: 'assistant', tokens: 300, answerTokens: 200, text: 'Decided to adopt tiered memory. We must keep the API external-only.' },
      { seq: 3, time: 1_200, cat: 'tool', tokens: 500, tool: 'read_file', err: true, text: 'Error: ENOENT missing file src/app.ts' },
    ],
    droppedNodes: 0,
    archive: [],
    fileOps: [
      { seq: 3, path: 'src/context.ts', kind: 'write', tool: 'edit', err: false, added: 20, removed: 2 },
    ],
  }
}

describe('external context memory bank', () => {
  it('retains manual memory with secret redaction, dedupe and bitemporal invalidation', async () => {
    const store = await storeOf()
    const sessionId = 'session-secret-id'
    const rejected = await store.retainText(sessionId, { text: 'api_key=sk-1234567890abcdefghijklmnop' })
    expect(rejected.report.rejectedSensitive).toBe(1)
    expect(rejected.bank.counts.notes).toBe(0)
    const secret = await store.retainText(sessionId, { text: 'Remember that api_key=sk-1234567890abcdefghijklmnop is used for deployment' })
    expect(secret.report.notesAdded).toBe(1)
    expect(secret.bank.counts.notes).toBe(1)
    const recalledSecret = await store.recall(sessionId, { query: 'api_key deployment' })
    expect(recalledSecret.items[0]?.content).toContain('[REDACTED:secret]')
    expect(recalledSecret.items[0]?.content).not.toContain('sk-1234567890')

    const first = await store.retainText(sessionId, { text: 'database: PostgreSQL' })
    expect(first.report.notesAdded).toBe(1)
    const duplicate = await store.retainText(sessionId, { text: 'database: PostgreSQL' })
    expect(duplicate.report.notesDeduped).toBe(1)
    expect(duplicate.bank.counts.notes).toBe(2)

    const updated = await store.retainText(sessionId, { text: 'database: MySQL' })
    expect(updated.report.notesInvalidated).toBe(1)
    const recall = await store.recall(sessionId, { query: 'database' })
    const current = recall.items.filter(item => item.content.includes('database:'))
    expect(current.some(item => item.content.includes('MySQL'))).toBe(true)
    expect(current.some(item => item.content.includes('PostgreSQL'))).toBe(false)

    const drilled = await store.drill(sessionId, current[0]!.id)
    expect(drilled?.note.content).toContain('MySQL')
    expect(drilled?.evidence.length).toBeGreaterThan(0)
    const status = await store.status(sessionId)
    expect(status.bank.counts.archived).toBeGreaterThanOrEqual(1)
    expect(status.bank.isolation).toMatchObject({ externalOnly: true, dshUi: false, promptInjection: false, conflictsWithOfficialContext: false })
  })

  it('ingests a session snapshot into four-network memory and returns a compact checkpoint', async () => {
    const store = await storeOf()
    const sessionId = 'session-ingest'
    const retained = await store.ingestSnapshot(sessionId, snapshotOf())
    expect(retained.report.episodesAdded).toBe(1)
    expect(retained.report.notesAdded).toBeGreaterThan(0)
    expect(retained.bank.counts.notes).toBeGreaterThan(0)
    expect(retained.checkpoint.goal).toContain('上下文统计')
    expect(retained.checkpoint.constraints.join(' ')).toMatch(/must keep|必须|official|独立/iu)
    expect(retained.checkpoint.artifacts.some(path => path.includes('src/context.ts'))).toBe(true)
    expect(retained.checkpoint.resumeBlock.length).toBeLessThanOrEqual(361)

    const again = await store.ingestSnapshot(sessionId, snapshotOf())
    expect(again.report.notesAdded).toBe(0)
    expect(again.report.notesDeduped + again.report.notesUpdated).toBeGreaterThan(0)

    const recall = await store.recall(sessionId, { query: 'ENOENT missing file src/app.ts', tokenBudget: 500 })
    expect(recall.items.length).toBeGreaterThan(0)
    expect(recall.items[0]?.content).toContain('ENOENT')
    expect(recall.tokensUsed).toBeLessThanOrEqual(500)
    expect(recall.strategy.channels).toEqual(['dense', 'bm25', 'graph', 'temporal'])
    expect(recall.items[0]?.channels.length).toBeGreaterThan(0)

    const peek = await store.peek(sessionId, { query: 'ENOENT' })
    expect(peek.items[0]?.contentTruncated).toBe(true)
    expect(peek.items[0]?.content.length ?? 0).toBeLessThanOrEqual(141)

    const status = await store.status(sessionId)
    expect(status.bank.networks.world).toBeGreaterThan(0)
    expect(status.bank.counts.episodes).toBe(2)
    expect(status.bank.health.score).toBeGreaterThan(0)
    expect(status.bank.health.score).toBeLessThanOrEqual(100)
  })

  it('reflects evidence into a reinforced opinion network with behavior profiles', async () => {
    const store = await storeOf()
    await store.retainText('session-a', { text: 'Deployment decision: use PostgreSQL on Windows and macOS for the host plugin.' })
    await store.retainText('session-a', { text: 'Constraint: must keep official DeepSeek Harness components unchanged.' })
    const first = await store.reflect('session-a', 'What database should the plugin use?', { skepticism: 2, literalism: 4, empathy: 3, biasStrength: 0.8 })
    expect(first.statement).toContain('PostgreSQL')
    expect(first.items.length).toBeGreaterThan(0)
    expect(first.confidence).toBeGreaterThan(0)
    expect(first.confidence).toBeLessThan(1)
    expect(first.reinforced).toBe(false)
    const second = await store.reflect('session-a', 'What database should the plugin use?', { skepticism: 2, literalism: 4, empathy: 3, biasStrength: 0.8 })
    expect(second.reinforced).toBe(true)
    expect(second.opinionId).toBe(first.opinionId)
    expect(second.bank.counts.opinions).toBe(1)

    await store.retainText('session-b', { text: 'Deployment decision: use PostgreSQL on Windows and macOS for the host plugin.' })
    const cautious = await store.reflect('session-b', 'What database should the plugin use?', { skepticism: 5, literalism: 1, empathy: 1, biasStrength: 1 })
    expect(cautious.confidence).toBeLessThan(first.confidence)
  })

  it('compacts duplicates, consolidates observations, enforces capacity and persists atomically', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-memory-compact-'))
    tempDirs.push(directory)
    const store = new MemoryBankStore({ directory })
    const sessionId = 'session-compact'
    await store.withSession(sessionId, bank => {
      bank.policy.capacity = 14
      bank.policy.autoCompactMinNotes = 8
      bank.policy.autoCompactRatio = 0.5
      bank.policy.maintenanceIntervalMs = 0
    })
    let lastCompaction: unknown
    for (let i = 0; i < 10; i++) {
      const result = await store.retainText(sessionId, {
        text: `Fact ${i}: module src/app.ts handles host memory rule ${i % 2 === 0 ? 'alpha' : 'beta'} pattern ${i}.`,
        tags: ['host'],
      })
      if (result.compaction !== undefined) lastCompaction = result.compaction
    }
    expect(lastCompaction).toBeDefined()
    const status = await store.status(sessionId)
    expect(status.bank.governance.lastCompactionAt).not.toBeNull()
    expect(status.bank.counts.notes).toBeGreaterThan(0)
    expect(status.bank.governance.activeCapacity).toBeLessThanOrEqual(14)

    const compact = await store.compact(sessionId, true)
    expect(compact.report.triggered).toBe(true)
    expect(compact.bank.engine.scope).toBe('external-only')

    const raw = await readFile(join(directory, `${status.bank.bankId}.json`), 'utf8')
    expect(raw).not.toContain(sessionId)
    const fileMode = (await stat(join(directory, `${status.bank.bankId}.json`))).mode & 0o777
    expect(fileMode).toBe(0o600)

    const reloaded = new MemoryBankStore({ directory })
    const recalled = await reloaded.recall(sessionId, { query: 'src/app.ts host memory' })
    expect(recalled.items.length).toBeGreaterThan(0)
    const forget = await reloaded.forget(sessionId, recalled.items[0]!.id)
    expect(forget.removed).toBe(true)
    const afterForget = await reloaded.recall(sessionId, { query: 'src/app.ts host memory' })
    expect(afterForget.items.some(item => item.id === recalled.items[0]!.id)).toBe(false)
  })
})
