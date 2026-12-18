// 外部上下文智能分析协议。
//
// 该协议只通过 /api/metasteer-context/intelligence 提供给已配对的移动端/外部客户端，
// 不参与 DSH 的提示词拼接、工具注册或页面渲染，因此不会与官方或其他上下文插件竞争。

import type { Category, ContextEventRecord, SurfaceNode, TimelineCounts } from './types.js'
import type { ContextMemoryBankStatus } from './memory.js'

export const CONTEXT_INTELLIGENCE_SCHEMA_VERSION = 1
export const CONTEXT_INTELLIGENCE_ENGINE_VERSION = '1.0.0'

export type ContextPressureLevel = 'low' | 'moderate' | 'high' | 'critical'
export type ContextRiskLevel = 'low' | 'moderate' | 'high' | 'severe'
export type MemoryTier = 'working' | 'recall' | 'archival'
export type MemoryKind = 'episodic' | 'semantic' | 'procedural'
export type ContextStrategy = 'write' | 'select' | 'compress' | 'isolate'
export type RecommendationPriority = 'low' | 'medium' | 'high' | 'critical'

export interface ContextTokenStats {
  total: number
  contextWindow: number | null
  outputReserve: number | null
  safeInputLimit: number | null
  headroom: number | null
  utilizationPct: number | null
  fixedPrefixPct: number | null
  dynamicPct: number | null
}

export interface ContextCompositionEntry {
  category: Category | 'system' | 'tools'
  tokens: number
  sharePct: number
}

export interface ContextCacheTelemetry {
  prefixFingerprint: string
  prefixStable: boolean
  prefixChanges: number
  lastChangeSeq: number | null
  stabilityScore: number
  cacheableTokens: number
  volatileTokens: number
  estimatedCacheShare: number | null
  observedCacheReadTokens: number
  observedPromptTokens: number
  observedCacheHitPct: number | null
}

export interface ContextQualitySignal {
  id: string
  label: string
  severity: ContextRiskLevel
  value: number
  detail: string
}

export interface ContextQualityAssessment {
  score: number
  grade: 'excellent' | 'good' | 'fair' | 'poor'
  rotRisk: number
  density: number
  redundancyRatio: number
  unsummarizedTokens: number
  signals: ContextQualitySignal[]
}

export interface MemoryScoreComponents {
  recency: number
  importance: number
  relevance: number
  pin: number
}

export interface ContextMemoryItem {
  id: string
  seq: number
  time?: number
  category: Category
  kind: MemoryKind
  tier: MemoryTier
  tokens: number
  score: number
  components: MemoryScoreComponents
  importanceReasons: string[]
  pinned: boolean
  live: boolean
  preview: string
  tool?: string
  skill?: string
  error?: boolean
}

export interface ContextMemoryTierSummary {
  items: number
  tokens: number
  budgetPct: number
}

export interface ContextMemoryLedger {
  goals: string[]
  decisions: string[]
  constraints: string[]
  openQuestions: string[]
  artifacts: Array<{
    path: string
    kind: 'read' | 'write' | 'search'
    count: number
    lastSeq: number
    error: boolean
  }>
  openErrors: Array<{
    tool?: string
    seq: number
    tokens: number
    preview: string
  }>
}

export interface ContextMemoryAnalysis {
  policy: {
    name: 'tiered-attention'
    tauSeqs: number
    weights: {
      recency: number
      importance: number
      relevance: number
      pin: number
    }
  }
  query: string | null
  tiers: Record<MemoryTier, ContextMemoryTierSummary>
  items: ContextMemoryItem[]
  itemsTotal: number
  truncated: boolean
  ledger: ContextMemoryLedger
}

export interface ContextCompressionOpportunity {
  id: string
  strategy: ContextStrategy
  action: string
  title: string
  detail: string
  estimatedSavingsTokens: number
  confidence: number
  priority: RecommendationPriority
  nodeSeqs?: number[]
}

export interface ContextCompressionGuard {
  /** 本地保护策略名称：代码块、命令、错误栈与精确数值默认不被 token 级裁剪。 */
  name: 'guarded-hybrid'
  autoApplyInHost: false
  protectedTokens: number
  protectionRatio: number
  codeProtectedTokens: number
  commandProtectedTokens: number
  errorProtectedTokens: number
  numericProtectedTokens: number
  strategies: ['dedupe-safe', 'protect-code', 'protect-commands-and-errors', 'selective-prune']
}

export interface ContextCompressionPlan {
  totalReclaimableTokens: number
  projectedTokensAfter: number
  projectedUtilizationPct: number | null
  opportunities: ContextCompressionOpportunity[]
  guard?: ContextCompressionGuard
}

export interface ContextRecommendation {
  id: string
  strategy: ContextStrategy
  priority: RecommendationPriority
  title: string
  detail: string
  estimatedSavingsTokens: number
  confidence: number
  externalOnly: true
}

export interface ContextIsolationContract {
  externalOnly: true
  dshUi: false
  promptInjection: false
  projectionNamespace: 'metasteerContext'
  routeNamespace: '/api/metasteer-context'
  conflictsWithOfficialContext: false
}

export interface ContextIntelligence {
  schemaVersion: typeof CONTEXT_INTELLIGENCE_SCHEMA_VERSION
  generatedAt: number
  engine: {
    name: 'metasteer-context-intel'
    version: string
    scope: 'external-only'
    readOnly: true
    promptInjection: false
  }
  model?: string
  provider?: string
  stats: {
    tokens: ContextTokenStats
    pressure: ContextPressureLevel
    counts: TimelineCounts & {
      nodes: number
      archiveNodes: number
      droppedNodes: number
      requests: number
      toolCalls: number
      images: number
    }
    composition: ContextCompositionEntry[]
  }
  cache: ContextCacheTelemetry
  quality: ContextQualityAssessment
  memory: ContextMemoryAnalysis
  compression: ContextCompressionPlan
  recommendations: ContextRecommendation[]
  isolation: ContextIsolationContract
  events?: ContextEventRecord[]
  truncatedNodes?: number
  /** 由 /api/metasteer-context/memory 提供的会话记忆库健康快照；旧客户端可忽略。 */
  memoryBank?: ContextMemoryBankStatus
}

export interface ContextIntelligenceRequest {
  sessionId: string
  query?: string
  maxItems?: number
}

export interface ContextIntelligencePayload {
  ok: boolean
  value: ContextIntelligence | null
}

/** 单条节点的基础文本预览，供外部列表渲染与检索复用。 */
export interface ContextNodeSummary {
  node: SurfaceNode
  preview: string
  live: boolean
}