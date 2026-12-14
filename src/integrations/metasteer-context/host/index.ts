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
import { createFallbackActivityDefinition, createFallbackHeadersDefinition, createFallbackTimelineDefinition } from './fallback.js'
import { watchFleetChannel } from './fleet.js'
import { watchOverviewChannel } from './overview.js'
import { watchActivityRouteChannel } from './activityRoute.js'
import { createContextHeadersDefinition } from './headers.js'
import { watchPromptInjection } from './promptInjection.js'
import { watchStepIdentity } from './stepIdentity.js'
import { watchSkillCatalog } from './skills.js'
import { watchRecomChannel } from './recoms.js'
import { watchSettingsChannel } from './settings.js'
import { watchTimelineRowSweep } from './sweep.js'
import { createContextTimelineDefinition } from './timeline.js'
import { detectHarnessVersion } from './version.js'
import { meetsBaseline } from '../shared/version.js'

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
  if (harnessVersion !== undefined && !meetsBaseline(harnessVersion)) {
    ctx.sessionProjections.register(createFallbackTimelineDefinition(harnessVersion) as never)
    ctx.sessionProjections.register(createFallbackHeadersDefinition() as never)
    ctx.sessionProjections.register(createFallbackActivityDefinition() as never)
    return
  }
  const attribution = createToolAttribution(ctx)
  watchStepIdentity(ctx)
  const gate = watchDetailChannel(ctx, resolveBounds(config), coldReads)
  watchCommandPageChannel(ctx, resolveBounds(config), coldReads)
  ctx.sessionProjections.register(createContextTimelineDefinition(config, () => gate.live))
  ctx.sessionProjections.register(createContextHeadersDefinition(name => attribution.ownerOf(name)))
  ctx.sessionProjections.register(createContextActivityDefinition())
  watchTimelineRowSweep(ctx)
  watchActivityBackfill(ctx, coldReads)
  watchPromptInjection(ctx, config)
}

export type { Category, ContextEventRecord, RequestRecord, Snapshot, ContextTimeline, SurfaceNode } from '../shared/types.js'
export type { ActivityDay, ContextActivity, ContextHeaders, HeaderRecord, HeaderTool, ContextTimelineDetail, TimelineCounts, TimelineLast } from '../shared/types.js'
export type { PlatformBalance, PlatformBalanceEntry, SkillInfo } from '../shared/types.js'
export type { ActivityState } from './activity.js'
export type { TimelineState } from './foldState.js'
export type { HeadersState } from './headers.js'
