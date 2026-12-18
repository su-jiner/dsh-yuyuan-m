// 插件设置读写路由。

import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.js'
import { type ConnectionHostFace, registerPostRoute } from './connection.js'
import type { PluginSettings, SettingsField } from '../shared/types.js'

export const SETTINGS_ROUTE = '/api/metasteer-context/settings'

const SETTINGS_FIELDS: readonly SettingsField[] = [
  'defaultPlacement',
  'defaultGranularity',
  'defaultTrendMode',
  'defaultDeltaBase',
  'defaultToolSort',
  'defaultFileSort',
  'insightsEntry',
  'defaultDurationCurve',
  'overviewAutoSteps',
  'defaultOverviewRange',
  'fleetTab',
  'promptPrefix',
  'promptSuffix',
]

export function watchSettingsChannel(ctx: Context, config: Config): void {
  ctx.inject(['connection'], (c) => {
    const handler = async (): Promise<Response> => {
      const value: Partial<PluginSettings> = {}
      for (const key of SETTINGS_FIELDS) {
        const v = (config as Record<string, unknown>)[key]
        if (v !== undefined) (value as Record<string, unknown>)[key] = v
      }
      return Response.json(
        {
          ok: true,
          value,
          mode: 'external',
          dshUi: false,
          promptInjection: false,
        },
        { headers: { 'cache-control': 'no-store' } },
      )
    }
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, SETTINGS_ROUTE, handler, 'metasteer-context: settings route')
  })
}
