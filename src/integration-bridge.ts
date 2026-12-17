// 把内嵌的 metasteer-teams / metasteer-context 两个子插件挂到主 ctx 上；
// 任一子插件加载失败只记日志，不影响网关本身启动。

import type { Context } from '@deepseek-ai/cordis'

interface IntegrationLogger {
  info: (...args: readonly unknown[]) => void
  warn: (...args: readonly unknown[]) => void
}

interface IntegrationModule {
  apply: (ctx: Context, config: Record<string, unknown>) => Promise<void> | void
  name: string
  inject: readonly string[]
}

async function loadModule(path: string): Promise<IntegrationModule | null> {
  try {
    const mod = await import(path) as Record<string, unknown>
    if (typeof mod.apply === 'function' && typeof mod.name === 'string') {
      return {
        apply: mod.apply as IntegrationModule['apply'],
        name: mod.name,
        inject: Array.isArray(mod.inject) ? mod.inject as readonly string[] : [],
      }
    }
  } catch (error) {
    void error
  }
  return null
}

export async function installIntegrations(ctx: Context, logger: IntegrationLogger): Promise<readonly string[]> {
  const installed: string[] = []

  const metasteerTeams = await loadModule('./integrations/metasteer-teams/index.mjs')
  if (metasteerTeams !== null) {
    try {
      await metasteerTeams.apply(ctx, {})
      installed.push(metasteerTeams.name)
      logger.info('%s plugin integrated into dsh-yuyuan-m', metasteerTeams.name)
    } catch (error) {
      logger.warn('%s integration failed: %s', metasteerTeams.name, String(error))
    }
  } else {
    logger.warn('metasteer-teams module not found or invalid')
  }

  const metasteerContext = await loadModule('./integrations/metasteer-context/host/index.mjs')
  if (metasteerContext !== null) {
    try {
      await metasteerContext.apply(ctx, {})
      installed.push(metasteerContext.name)
      logger.info('%s plugin integrated into dsh-yuyuan-m', metasteerContext.name)
    } catch (error) {
      logger.warn('%s integration failed: %s', metasteerContext.name, String(error))
    }
  } else {
    logger.warn('metasteer-context module not found or invalid')
  }

  return installed
}

export const integrationInject = ['tools', 'llm', 'subagents', 'systemPrompt', 'agents', 'sessionProjections'] as const
