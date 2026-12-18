// 外部上下文记忆库持久化存储。
//
// 仅写入插件自身状态目录（默认 `$DSH_HOME/yuyuan-host/memory`），按会话哈希分库，
// 文件权限 0600、目录权限 0700；不读写 DSH 会话目录、官方配置或提示词。

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Snapshot } from '../shared/types.js'
import type {
  ContextMemoryBankStatus,
  MemoryBankActionResult,
  MemoryBankData,
  MemoryCompactionReport,
  MemoryDrillResult,
  MemoryForgetResult,
  MemoryNetwork,
  MemoryReflectProfile,
  MemoryReflectResult,
  MemoryRetainReport,
  MemoryRetainResult,
} from '../shared/memory.js'
import {
  buildMemoryBankStatus,
  buildMemoryCheckpoint,
  compactMemoryBank,
  createEmptyMemoryBank,
  drillMemory,
  forgetMemoryNote,
  ingestSnapshotIntoBank,
  memoryBankIdForSession,
  peekMemory,
  recallMemory,
  reflectMemory,
  retainTextIntoBank,
  sanitizeLoadedBank,
  shouldAutoCompact,
} from './memory.js'

const MAX_CACHED_BANKS = 32

export function defaultMemoryDirectory(): string {
  const configured = process.env.DSH_HOME?.trim()
  const dshHome = configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured
  return join(dshHome, 'yuyuan-host', 'memory')
}

export interface MemoryBankStoreOptions {
  directory?: string
}

export class MemoryBankStore {
  readonly directory: string
  private readonly banks = new Map<string, MemoryBankData>()
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(options: MemoryBankStoreOptions = {}) {
    this.directory = options.directory ?? defaultMemoryDirectory()
  }

  private fileOf(bankId: string): string {
    // bankId 只含 [a-z0-9_]，直接拼接即可避免路径穿越。
    return join(this.directory, `${bankId}.json`)
  }

  private async readFromDisk(bankId: string): Promise<MemoryBankData | undefined> {
    try {
      const raw = await readFile(this.fileOf(bankId), 'utf8')
      const parsed: unknown = JSON.parse(raw)
      return sanitizeLoadedBank(parsed, bankId)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      // 损坏文件不阻塞外部客户端：改名备份为 .corrupt-*，后续以空库继续运行。
      try {
        await rename(this.fileOf(bankId), `${this.fileOf(bankId)}.corrupt-${Date.now()}`)
      } catch {
        // 备份失败时保持原文件不动，读取路径已经安全回退为空库。
      }
      return undefined
    }
  }

  private async writeToDisk(bank: MemoryBankData): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    try {
      await chmod(this.directory, 0o700)
    } catch {
      // Windows / 某些文件系统不支持 chmod，忽略即可。
    }
    const target = this.fileOf(bank.bankId)
    const temp = join(this.directory, `.${bank.bankId}.${randomUUID()}.tmp`)
    await writeFile(temp, JSON.stringify(bank), { encoding: 'utf8', mode: 0o600 })
    await rename(temp, target)
    try {
      await chmod(target, 0o600)
    } catch {
      // 同上：尽力而为。
    }
  }

  private remember(bank: MemoryBankData): void {
    this.banks.delete(bank.bankId)
    this.banks.set(bank.bankId, bank)
    while (this.banks.size > MAX_CACHED_BANKS) {
      const oldest = this.banks.keys().next().value
      if (oldest === undefined) break
      this.banks.delete(oldest)
    }
  }

  private async loadBank(sessionId: string): Promise<{ bank: MemoryBankData; sessionHash: string }> {
    const { bankId, sessionHash } = memoryBankIdForSession(sessionId)
    const cached = this.banks.get(bankId)
    if (cached !== undefined) {
      this.remember(cached)
      return { bank: cached, sessionHash }
    }
    const loaded = await this.readFromDisk(bankId)
    const bank = loaded !== undefined && loaded.bankId === bankId ? loaded : createEmptyMemoryBank(bankId)
    this.remember(bank)
    return { bank, sessionHash }
  }

  /** 按会话串行执行记忆库操作；写操作在回调完成后原子落盘。 */
  async withSession<T>(
    sessionId: string,
    fn: (bank: MemoryBankData, context: { sessionHash: string; now: number }) => T | Promise<T>,
    options: { persist?: boolean } = {},
  ): Promise<T> {
    const { bankId, sessionHash } = memoryBankIdForSession(sessionId)
    const previous = this.queues.get(bankId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(async () => {
      const { bank } = await this.loadBank(sessionId)
      const result = await fn(bank, { sessionHash, now: Date.now() })
      if (options.persist !== false) await this.writeToDisk(bank)
      return result
    })
    const tracked = run.catch(() => undefined)
    this.queues.set(bankId, tracked)
    try {
      return await run
    } finally {
      if (this.queues.get(bankId) === tracked) this.queues.delete(bankId)
    }
  }

  /** 只读状态（不创建磁盘文件）；供外部上下文智能接口附带记忆库健康快照。 */
  async statusOf(sessionId: string): Promise<ContextMemoryBankStatus> {
    const { bankId } = memoryBankIdForSession(sessionId)
    const cached = this.banks.get(bankId)
    if (cached !== undefined) return buildMemoryBankStatus(cached, Date.now())
    const loaded = await this.readFromDisk(bankId)
    if (loaded !== undefined && loaded.bankId === bankId) {
      this.remember(loaded)
      return buildMemoryBankStatus(loaded, Date.now())
    }
    return buildMemoryBankStatus(createEmptyMemoryBank(bankId), Date.now())
  }

  async ingestSnapshot(sessionId: string, snapshot: Snapshot): Promise<MemoryRetainResult> {
    return this.withSession(sessionId, (bank, { sessionHash, now }) => {
      const report = ingestSnapshotIntoBank(bank, snapshot, sessionHash, now)
      return this.finishRetain(bank, report, now)
    })
  }

  async retainText(
    sessionId: string,
    input: { text: string; tags?: string[]; importance?: number; pinned?: boolean; network?: MemoryNetwork },
  ): Promise<MemoryRetainResult> {
    return this.withSession(sessionId, (bank, { sessionHash, now }) => {
      const report = retainTextIntoBank(bank, input, sessionHash, now)
      return this.finishRetain(bank, report, now)
    })
  }

  private finishRetain(bank: MemoryBankData, report: MemoryRetainReport, now: number): MemoryRetainResult {
    let compaction: MemoryCompactionReport | undefined
    const gate = shouldAutoCompact(bank, now, false)
    if (gate.triggered) {
      compaction = compactMemoryBank(bank, { now, auto: true, reason: gate.reason })
    }
    return {
      action: 'retain',
      bank: buildMemoryBankStatus(bank, now),
      report,
      ...(compaction !== undefined ? { compaction } : {}),
      checkpoint: buildMemoryCheckpoint(bank, now),
      generatedAt: now,
    }
  }

  async recall(sessionId: string, options: { query?: string; tokenBudget?: number; limit?: number }): Promise<Extract<MemoryBankActionResult, { action: 'recall' }>> {
    return this.withSession(sessionId, (bank, { now }) => recallMemory(bank, { ...options, now }))
  }

  async peek(sessionId: string, options: { query?: string; limit?: number }): Promise<Extract<MemoryBankActionResult, { action: 'peek' }>> {
    return this.withSession(sessionId, (bank, { now }) => peekMemory(bank, options.query, now, options.limit ?? 12), { persist: false })
  }

  async drill(sessionId: string, memoryId: string): Promise<MemoryDrillResult | undefined> {
    return this.withSession(sessionId, (bank, { now }) => drillMemory(bank, memoryId, now))
  }

  async reflect(sessionId: string, query: string, profile?: Partial<MemoryReflectProfile>): Promise<MemoryReflectResult> {
    return this.withSession(sessionId, (bank, { sessionHash, now }) => reflectMemory(bank, query, profile, sessionHash, now))
  }

  async compact(sessionId: string, force = true): Promise<Extract<MemoryBankActionResult, { action: 'compact' }>> {
    return this.withSession(sessionId, (bank, { now }) => {
      const report = compactMemoryBank(bank, { now, force, auto: false })
      return {
        action: 'compact',
        bank: buildMemoryBankStatus(bank, now),
        report,
        checkpoint: buildMemoryCheckpoint(bank, now),
        generatedAt: now,
      }
    })
  }

  async forget(sessionId: string, memoryId: string): Promise<MemoryForgetResult> {
    return this.withSession(sessionId, (bank, { now }) => {
      const outcome = forgetMemoryNote(bank, memoryId)
      return {
        action: 'forget',
        bank: buildMemoryBankStatus(bank, now),
        memoryId,
        removed: outcome.removed,
        linksCleaned: outcome.linksCleaned,
        checkpoint: buildMemoryCheckpoint(bank, now),
        generatedAt: now,
      }
    })
  }

  async status(sessionId: string): Promise<Extract<MemoryBankActionResult, { action: 'status' }>> {
    const bankStatus = await this.statusOf(sessionId)
    return {
      action: 'status',
      bank: bankStatus,
      checkpoint: bankStatus.checkpoint,
      generatedAt: Date.now(),
    }
  }
}


let sharedStore: MemoryBankStore | undefined

export function sharedMemoryBankStore(): MemoryBankStore {
  if (sharedStore === undefined) sharedStore = new MemoryBankStore()
  return sharedStore
}
