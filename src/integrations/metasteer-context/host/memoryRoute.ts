// /api/metasteer-context/memory：仅面向已配对外部客户端的记忆库接口。
//
// 该路由只操作插件自己的持久化记忆库，不注册 DSH 页面、模型工具或系统提示词，
// 不写入或修改 DSH 会话记录；当请求从当前会话时间线摄取记忆时，只读取共享的只读快照视图。

import type { Context } from '@deepseek-ai/cordis'
import type { FoldBounds } from './config.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'
import { buildTimelineView } from './foldWire.js'
import type { DetailShadow } from './detailShadow.js'
import { MemoryBankStore, sharedMemoryBankStore } from './memoryStore.js'
import type { MemoryNetwork, MemoryReflectProfile } from '../shared/memory.js'

export const MEMORY_ROUTE = '/api/metasteer-context/memory'

const MEMORY_NETWORKS: readonly MemoryNetwork[] = ['world', 'experience', 'observation', 'opinion']

function reply(value: unknown): Response {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

function failure(code: string, message: string): Response {
  return reply({ ok: false, value: null, error: { code, message } })
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function optionalNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(min, Math.min(max, value))
}

function cleanStringArray(value: unknown, maxItems: number, maxLength: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result = value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item !== '' && item.length <= maxLength)
  return result.length > 0 ? [...new Set(result)].slice(0, maxItems) : undefined
}

function parseReflectProfile(value: unknown): Partial<MemoryReflectProfile> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const profile: Partial<MemoryReflectProfile> = {}
  const skepticism = optionalNumber(record.skepticism, 1, 5)
  const literalism = optionalNumber(record.literalism, 1, 5)
  const empathy = optionalNumber(record.empathy, 1, 5)
  const biasStrength = optionalNumber(record.biasStrength, 0, 1)
  if (skepticism !== undefined) profile.skepticism = skepticism
  if (literalism !== undefined) profile.literalism = literalism
  if (empathy !== undefined) profile.empathy = empathy
  if (biasStrength !== undefined) profile.biasStrength = biasStrength
  return Object.keys(profile).length > 0 ? profile : undefined
}

export function watchMemoryChannel(
  ctx: Context,
  bounds: FoldBounds,
  shadow: DetailShadow,
  store: MemoryBankStore = sharedMemoryBankStore(),
): void {
  ctx.inject(['connection', 'sessions'], (c) => {
    const handler = async (request: Request): Promise<Response> => {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return failure('metasteer-context/bad-request', 'body is not JSON')
      }
      const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
      const sessionId = optionalString(record.sessionId)
      if (sessionId === undefined) return failure('metasteer-context/bad-request', 'missing sessionId')
      const actionRaw = optionalString(record.action)
      const query = optionalString(record.query)
      const explicitText = optionalString(record.text)
      const action = actionRaw ?? (explicitText !== undefined ? 'retain' : query !== undefined ? 'recall' : 'status')
      try {
        switch (action) {
          case 'status': {
            const value = await store.status(sessionId)
            return reply({ ok: true, value })
          }
          case 'checkpoint': {
            const status = await store.status(sessionId)
            return reply({
              ok: true,
              value: {
                action: 'checkpoint',
                bank: status.bank,
                checkpoint: status.checkpoint,
                generatedAt: Date.now(),
              },
            })
          }
          case 'retain':
          case 'ingest': {
            if (explicitText !== undefined) {
              const tags = cleanStringArray(record.tags, 10, 40)
              const importance = optionalNumber(record.importance, 0, 1)
              const networkRaw = optionalString(record.network)
              const network = networkRaw !== undefined && MEMORY_NETWORKS.includes(networkRaw as MemoryNetwork)
                ? networkRaw as MemoryNetwork
                : undefined
              const value = await store.retainText(sessionId, {
                text: explicitText,
                ...(tags !== undefined ? { tags } : {}),
                ...(importance !== undefined ? { importance } : {}),
                ...(typeof record.pinned === 'boolean' ? { pinned: record.pinned } : {}),
                ...(network !== undefined ? { network } : {}),
              })
              return reply({ ok: true, value })
            }
            if (action === 'retain' && record.ingest !== true) {
              // retain 未提供 text 时默认从当前会话时间线摄取；显式 ingest 也走同一路径。
            }
            const state = await shadow.stateOf(sessionId)
            if (state === null) return reply({ ok: true, value: null })
            const snapshot = buildTimelineView(state, bounds)
            const value = await store.ingestSnapshot(sessionId, snapshot)
            return reply({ ok: true, value })
          }
          case 'recall': {
            const tokenBudget = optionalNumber(record.tokenBudget, 48, 8_000)
            const limit = optionalNumber(record.limit, 1, 64)
            const value = await store.recall(sessionId, {
              ...(query !== undefined ? { query } : {}),
              ...(tokenBudget !== undefined ? { tokenBudget } : {}),
              ...(limit !== undefined ? { limit } : {}),
            })
            return reply({ ok: true, value })
          }
          case 'reflect': {
            if (query === undefined) return failure('metasteer-context/bad-request', 'reflect requires query')
            const profile = parseReflectProfile(record.profile)
            const value = await store.reflect(sessionId, query, profile)
            return reply({ ok: true, value })
          }
          case 'peek': {
            const limit = optionalNumber(record.limit, 1, 64)
            const value = await store.peek(sessionId, {
              ...(query !== undefined ? { query } : {}),
              ...(limit !== undefined ? { limit } : {}),
            })
            return reply({ ok: true, value })
          }
          case 'drill': {
            const memoryId = optionalString(record.memoryId)
            if (memoryId === undefined) return failure('metasteer-context/bad-request', 'drill requires memoryId')
            const value = await store.drill(sessionId, memoryId)
            if (value === undefined) return failure('metasteer-context/memory-not-found', 'memory note not found')
            return reply({ ok: true, value })
          }
          case 'compact': {
            const force = record.force !== false
            const value = await store.compact(sessionId, force)
            return reply({ ok: true, value })
          }
          case 'forget': {
            const memoryId = optionalString(record.memoryId)
            if (memoryId === undefined) return failure('metasteer-context/bad-request', 'forget requires memoryId')
            const value = await store.forget(sessionId, memoryId)
            return reply({ ok: true, value })
          }
          default:
            return failure('metasteer-context/bad-request', `unsupported memory action: ${action}`)
        }
      } catch (err) {
        return failure('gateway/internal', err instanceof Error ? err.message : String(err))
      }
    }
    registerPostRoute(
      c,
      c.get('connection') as ConnectionHostFace | undefined,
      MEMORY_ROUTE,
      handler,
      'metasteer-context: memory bank route',
    )
  })
}
