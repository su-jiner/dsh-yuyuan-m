// /api/metasteer-context/intelligence：仅面向已配对外部客户端的只读上下文智能接口。
//
// 该路由不会注册 DSH 页面、工具或系统提示词，也不会改动会话事件。
// 结果按 timeline 状态弱引用缓存，避免移动端轮询拖慢宿主事件循环。

import type { Context } from '@deepseek-ai/cordis'
import type { FoldBounds } from './config.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'
import { buildTimelineView } from './foldWire.js'
import type { DetailShadow } from './detailShadow.js'
import { buildContextIntelligence } from './intelligence.js'
import type { ContextIntelligence } from '../shared/intelligence.js'
import type { Snapshot } from '../shared/types.js'
import type { TimelineState } from './foldState.js'
import type { MemoryBankStore } from './memoryStore.js'

export const CONTEXT_INTELLIGENCE_ROUTE = '/api/metasteer-context/intelligence'

interface IntelligenceCacheEntry {
  rev: number
  key: string
  value: ContextIntelligence
}

const MAX_CACHE_ENTRIES_PER_STATE = 8

function reply(value: unknown): Response {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

function failure(code: string, message: string): Response {
  return reply({ ok: false, error: { code, message } })
}

function cacheKeyOf(query: string | undefined, maxItems: number | undefined): string {
  return `${query ?? ''}\u0000${maxItems ?? ''}`
}

export function watchIntelligenceChannel(
  ctx: Context,
  bounds: FoldBounds,
  shadow: DetailShadow,
  store?: MemoryBankStore,
): void {
  const cache = new WeakMap<TimelineState, IntelligenceCacheEntry[]>()
  const attachMemoryBank = async (value: ContextIntelligence, sessionId: string): Promise<ContextIntelligence> => {
    if (store === undefined) return value
    try {
      return { ...value, memoryBank: await store.statusOf(sessionId) }
    } catch {
      // 记忆库状态属于附加信息，读取失败不影响只读上下文分析结果。
      return value
    }
  }
  ctx.inject(['connection', 'sessions'], (c) => {
    const handler = async (request: Request): Promise<Response> => {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return failure('metasteer-context/bad-request', 'body is not JSON')
      }
      const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
      const sessionId = record.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return failure('metasteer-context/bad-request', 'missing sessionId')
      }
      const query = typeof record.query === 'string' ? record.query : undefined
      const maxItems = typeof record.maxItems === 'number' && Number.isFinite(record.maxItems)
        ? Math.floor(record.maxItems)
        : undefined
      try {
        const state = await shadow.stateOf(sessionId)
        if (state === null) return reply({ ok: true, value: null })
        const rev = state.detailRev ?? 0
        const key = cacheKeyOf(query, maxItems)
        const entries = cache.get(state) ?? []
        const hit = entries.find(entry => entry.rev === rev && entry.key === key)
        if (hit !== undefined) {
          const cached: ContextIntelligence = { ...hit.value, generatedAt: Date.now() }
          return reply({ ok: true, value: await attachMemoryBank(cached, sessionId) })
        }
        const snapshot: Snapshot = buildTimelineView(state, bounds)
        const value = buildContextIntelligence(snapshot, {
          ...(query !== undefined ? { query } : {}),
          ...(maxItems !== undefined ? { maxItems } : {}),
        })
        entries.unshift({ rev, key, value })
        if (entries.length > MAX_CACHE_ENTRIES_PER_STATE) entries.length = MAX_CACHE_ENTRIES_PER_STATE
        cache.set(state, entries)
        return reply({ ok: true, value: await attachMemoryBank(value, sessionId) })
      } catch (err) {
        return failure('gateway/internal', err instanceof Error ? err.message : String(err))
      }
    }
    registerPostRoute(
      c,
      c.get('connection') as ConnectionHostFace | undefined,
      CONTEXT_INTELLIGENCE_ROUTE,
      handler,
      'metasteer-context: intelligence route',
    )
  })
}