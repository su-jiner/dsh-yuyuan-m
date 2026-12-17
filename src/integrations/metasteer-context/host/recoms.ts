// 推荐配置拉取路由，5 秒超时，失败不影响主流程。

import type { Context } from '@deepseek-ai/cordis'
import { DEFAULT_RECOM, RECOM_DATA_MIRROR_URL, RECOM_DATA_URL, recomsOfPayload, type Recom } from '../shared/recoms.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'

export const RECOM_ROUTE = '/api/metasteer-context/recom'

const FETCH_TIMEOUT_MS = 5_000

type RecomFetcher = (url: string, init: RequestInit) => Promise<Response>

const defaultFetcher: RecomFetcher = (url, init) => fetch(url, init)

let fetcher: RecomFetcher = defaultFetcher

export function setRecomFetcher(next: RecomFetcher | null): void {
  fetcher = next ?? defaultFetcher
}

let rotation = 0

export function resetRecomRotation(): void {
  rotation = 0
}

export async function readRecom(): Promise<Recom> {
  for (const url of [RECOM_DATA_URL, RECOM_DATA_MIRROR_URL]) {
    try {
      const response = await fetcher(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok) continue
      const recoms = recomsOfPayload(await response.json())
      if (recoms.length === 0) continue
      const picked = recoms[rotation % recoms.length]
      rotation++
      return picked
    } catch {
    }
  }
  return DEFAULT_RECOM
}

export function watchRecomChannel(ctx: Context): void {
  ctx.inject(['connection'], (c) => {
    const handler = async (): Promise<Response> => Response.json(
      { ok: true, value: await readRecom() },
      { headers: { 'cache-control': 'no-store' } },
    )
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, RECOM_ROUTE, handler, 'metasteer-context: recom route')
  })
}
