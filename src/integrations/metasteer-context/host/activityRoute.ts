// /api/metasteer-context/activity 路由，按天返回活跃度。

import type { Context } from '@deepseek-ai/cordis'
import { asRecord } from './record.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'

export const ACTIVITY_ROUTE = '/api/metasteer-context/activity'

const MAX_SESSIONS = 100

interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<unknown>
}

interface SessionsHostFace {
  get?(id: string): unknown
}

interface SessionHeaderLike {
  id: string
}

function headerOf(record: unknown): SessionHeaderLike | null {
  const header = asRecord(asRecord(record)?.header)
  if (header === null) return null
  if (typeof header.id !== 'string' || header.id === '') return null
  return header as unknown as SessionHeaderLike
}

interface DaySummary {
  tokens: number
  requests: number
  turns: number
  toolCalls: number
}

export function watchActivityRouteChannel(ctx: Context): void {
  ctx.inject(['connection', 'sessionQuery', 'sessions'], (c) => {
    const query = c.get('sessionQuery') as SessionQueryLike | undefined
    const sessions = c.get('sessions') as SessionsHostFace | undefined
    if (typeof query?.listSessions !== 'function') return
    const getSession = typeof sessions?.get === 'function' ? sessions.get.bind(sessions) : undefined
    const projections = ctx.sessionProjections

    const handler = async (): Promise<Response> => {
      try {
        const listed = await query.listSessions()
        if (!Array.isArray(listed)) return Response.json({ ok: true, value: { days: {} } }, { headers: { 'cache-control': 'no-store' } })
        const merged: Record<string, DaySummary> = {}
        let count = 0
        for (const record of listed) {
          if (count >= MAX_SESSIONS) break
          const header = headerOf(record)
          if (header === null) continue
          count++
          if (getSession === undefined) continue
          const session = getSession(header.id)
          if (session === undefined || session === null) continue
          try {
            const state = projections.stateOf(session as never, 'metasteerContextActivity')
            if (state === undefined) continue
            const days = (state as { days?: Record<string, unknown> }).days
            if (days === undefined || typeof days !== 'object') continue
            for (const [dayKey, dayVal] of Object.entries(days)) {
              const d = asRecord(dayVal)
              if (d === null) continue
              const existing = merged[dayKey] ?? { tokens: 0, requests: 0, turns: 0, toolCalls: 0 }
              existing.tokens += typeof d.tokens === 'number' ? d.tokens : 0
              existing.requests += typeof d.requests === 'number' ? d.requests : 0
              existing.turns += typeof d.turns === 'number' ? d.turns : 0
              existing.toolCalls += typeof d.toolCalls === 'number' ? d.toolCalls : 0
              merged[dayKey] = existing
            }
          } catch {}
        }
        return Response.json({ ok: true, value: { days: merged } }, { headers: { 'cache-control': 'no-store' } })
      } catch {
        return Response.json({ ok: true, value: { days: {} } }, { headers: { 'cache-control': 'no-store' } })
      }
    }
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, ACTIVITY_ROUTE, handler, 'metasteer-context: activity route')
  })
}
