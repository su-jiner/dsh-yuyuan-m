// /api/metasteer-context/overview 路由，返回会话概览列表。

import type { Context } from '@deepseek-ai/cordis'
import { asRecord } from './record.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'
import { buildTimelineHead } from './foldWire.js'

export const OVERVIEW_ROUTE = '/api/metasteer-context/overview'

const MAX_SESSIONS = 100

interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<unknown>
}

interface SessionsHostFace {
  get?(id: string): unknown
}

interface SessionHeaderLike {
  id: string
  createdAt: number
  cwd?: string
  parentSession?: string
}

function headerOf(record: unknown): SessionHeaderLike | null {
  const header = asRecord(asRecord(record)?.header)
  if (header === null) return null
  if (typeof header.id !== 'string' || header.id === '') return null
  return header as unknown as SessionHeaderLike
}

export function watchOverviewChannel(ctx: Context): void {
  ctx.inject(['connection', 'sessionQuery', 'sessions'], (c) => {
    const query = c.get('sessionQuery') as SessionQueryLike | undefined
    const sessions = c.get('sessions') as SessionsHostFace | undefined
    if (typeof query?.listSessions !== 'function') return
    const getSession = typeof sessions?.get === 'function' ? sessions.get.bind(sessions) : undefined
    const projections = ctx.sessionProjections

    const handler = async (): Promise<Response> => {
      try {
        const listed = await query.listSessions()
        if (!Array.isArray(listed)) return Response.json({ ok: true, value: [] }, { headers: { 'cache-control': 'no-store' } })
        const rows: unknown[] = []
        for (const record of listed) {
          if (rows.length >= MAX_SESSIONS) break
          const header = headerOf(record)
          if (header === null) continue
          let turns = 0, steps = 0, tokens = 0
          let cost: unknown = undefined
          let running = false
          if (getSession !== undefined) {
            const session = getSession(header.id)
            if (session !== undefined && session !== null) {
              running = true
              try {
                const state = projections.stateOf(session as never, 'metasteerContextTimeline')
                if (state !== undefined) {
                  const head = buildTimelineHead(state)
                  turns = head.counts?.turns ?? 0
                  steps = head.counts?.steps ?? 0
                  tokens = head.current?.total ?? 0
                  cost = head.cost
                }
              } catch {}
            }
          }
          rows.push({
            id: header.id,
            createdAt: header.createdAt,
            cwd: header.cwd,
            parentSession: header.parentSession,
            running,
            turns,
            steps,
            tokens,
            cost,
          })
        }
        return Response.json({ ok: true, value: rows }, { headers: { 'cache-control': 'no-store' } })
      } catch {
        return Response.json({ ok: true, value: [] }, { headers: { 'cache-control': 'no-store' } })
      }
    }
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, OVERVIEW_ROUTE, handler, 'metasteer-context: overview route')
  })
}
