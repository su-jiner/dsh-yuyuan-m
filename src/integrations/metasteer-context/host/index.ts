// metasteer-context 宿主插件入口：注册各 API 路由和投影，并按版本通知客户端刷新。

import type { Context } from '@deepseek-ai/cordis'
import { createContextActivityDefinition } from './activity.js'
import { watchAttachmentChannel } from './attachment.js'
import { createToolAttribution } from './attribution.js'
import { watchBalanceChannel } from './balance.js'
import { watchActivityBackfill } from './backfill.js'
import { makeColdReadGate } from './coldRead.js'
import { watchCommandPageChannel } from './commandPages.js'
import { Config, resolveBounds } from './config.js'
import { watchDetailChannel } from './detail.js'
import { DetailShadow, observeFaceOf } from './detailShadow.js'
import { watchIntelligenceChannel } from './intelligenceRoute.js'
import { watchMemoryChannel } from './memoryRoute.js'
import { sharedMemoryBankStore } from './memoryStore.js'
import { createFallbackActivityDefinition, createFallbackHeadersDefinition, createFallbackTimelineDefinition } from './fallback.js'
import { watchFleetChannel } from './fleet.js'
import { watchOverviewChannel } from './overview.js'
import { watchActivityRouteChannel } from './activityRoute.js'
import { createContextHeadersDefinition } from './headers.js'
import { watchStepIdentity } from './stepIdentity.js'
import { watchSkillCatalog } from './skills.js'
import { watchRecomChannel } from './recoms.js'
import { watchSettingsChannel } from './settings.js'
import { watchTimelineRowSweep } from './sweep.js'
import { createContextTimelineDefinition } from './timeline.js'
import { detectHarnessVersion } from './version.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'
import { meetsBaseline } from '../shared/version.js'

const VERSION_ROUTE = '/api/metasteer-context/version'

function watchVersionChannel(ctx: Context, current: string | undefined): void {
  ctx.inject(['connection'], (c) => {
    const handler = async (): Promise<Response> => Response.json(
      {
        ok: true,
        value: {
          ready: true,
          failed: false,
          checkedAt: Date.now(),
          current: current ?? 'unknown',
        },
      },
      { headers: { 'cache-control': 'no-store' } },
    )
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, VERSION_ROUTE, handler, 'metasteer-context: version route')
  })
}

export const name = 'metasteer-context'

export const inject = ['sessionProjections']

export { Config } from './config.js'
export function apply(ctx: Context, config: Config): void {
  const coldReads = makeColdReadGate()
  watchBalanceChannel(ctx)
  watchRecomChannel(ctx)
  watchSkillCatalog(ctx)
  watchFleetChannel(ctx, coldReads)
  watchAttachmentChannel(ctx, coldReads)
  watchSettingsChannel(ctx, config)
  watchOverviewChannel(ctx)
  watchActivityRouteChannel(ctx)
  const harnessVersion = detectHarnessVersion(ctx)
  watchVersionChannel(ctx, harnessVersion)
  if (harnessVersion !== undefined && !meetsBaseline(harnessVersion)) {
    ctx.sessionProjections.register(createFallbackTimelineDefinition(harnessVersion) as never)
    ctx.sessionProjections.register(createFallbackHeadersDefinition() as never)
    ctx.sessionProjections.register(createFallbackActivityDefinition() as never)
    return
  }
  const attribution = createToolAttribution(ctx)
  watchStepIdentity(ctx)
  const bounds = resolveBounds(config)
  const sharedShadow = new DetailShadow(ctx, bounds, coldReads, () => observeFaceOf(ctx))
  const gate = watchDetailChannel(ctx, bounds, coldReads, sharedShadow)
  const memoryStore = sharedMemoryBankStore()
  watchIntelligenceChannel(ctx, bounds, sharedShadow, memoryStore)
  watchMemoryChannel(ctx, bounds, sharedShadow, memoryStore)
  watchCommandPageChannel(ctx, bounds, coldReads)
  ctx.sessionProjections.register(createContextTimelineDefinition(config, () => gate.live))
  ctx.sessionProjections.register(createContextHeadersDefinition(name => attribution.ownerOf(name)))
  ctx.sessionProjections.register(createContextActivityDefinition())
  watchTimelineRowSweep(ctx)
  watchActivityBackfill(ctx, coldReads)
}

export type { Category, ContextEventRecord, RequestRecord, Snapshot, ContextTimeline, SurfaceNode } from '../shared/types.js'
export type { ActivityDay, ContextActivity, ContextHeaders, HeaderRecord, HeaderTool, ContextTimelineDetail, TimelineCounts, TimelineLast } from '../shared/types.js'
export type { PlatformBalance, PlatformBalanceEntry, SkillInfo } from '../shared/types.js'
export type {
  ContextCompressionOpportunity,
  ContextIntelligence,
  ContextIntelligenceRequest,
  ContextMemoryAnalysis,
  ContextMemoryItem,
  ContextMemoryLedger,
  ContextQualityAssessment,
  ContextRecommendation,
} from '../shared/intelligence.js'
export type {
  ContextMemoryBankStatus,
  MemoryBankData,
  MemoryRecallItem,
  MemoryRecallResult,
  MemoryReflectResult,
  MemoryRetainResult,
  MemoryCompactionReport,
  MemoryCheckpoint,
} from '../shared/memory.js'
export type { ActivityState } from './activity.js'
export type { TimelineState } from './foldState.js'
export type { HeadersState } from './headers.js'
