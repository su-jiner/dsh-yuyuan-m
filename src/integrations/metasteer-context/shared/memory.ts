// 外部上下文记忆库协议（仅面向已配对外部客户端）。
//
// 记忆库存放于插件自身状态目录 `$DSH_HOME/yuyuan-host/memory/`，按会话哈希隔离。
// 融合了分层记忆、四网络事实/观察/观点、双时间知识图谱、Zettelkasten 笔记网络、
// MemCube 生命周期治理、Weibull 衰减遗忘与受保护的上下文压缩策略。
// 不注册任何 DSH 页面、提示词分段或模型工具。

export const MEMORY_BANK_SCHEMA_VERSION = 1
export const MEMORY_BANK_ENGINE_VERSION = '1.0.0'

export type MemoryNetwork = 'world' | 'experience' | 'observation' | 'opinion'

export type MemoryNoteKind =
  | 'fact'
  | 'decision'
  | 'constraint'
  | 'goal'
  | 'question'
  | 'error'
  | 'artifact'
  | 'task'
  | 'summary'
  | 'preference'
  | 'event'

export type MemoryLifecycle = 'active' | 'warm' | 'archived' | 'expired'

export type MemoryLinkType = 'semantic' | 'temporal' | 'entity' | 'causal'

export type MemoryOrigin = 'context' | 'manual' | 'consolidation' | 'import'

export interface MemoryLink {
  /** 目标记忆 id。 */
  to: string
  type: MemoryLinkType
  weight: number
  createdAt: number
  reason?: string
}

export interface MemoryEvidence {
  episodeId: string
  seq?: number
  at: number
  quote: string
  source: 'context' | 'manual' | 'consolidation' | 'import'
}

/** 单条记忆笔记（MemCube + Zettelkasten 原子笔记 + 双时间事实边）。 */
export interface MemoryNote {
  id: string
  bankId: string
  network: MemoryNetwork
  kind: MemoryNoteKind
  /** 原始内容，作为 ground-truth anchor 不被演化覆写。 */
  content: string
  summary: string
  keywords: string[]
  tags: string[]
  context: string
  createdAt: number
  updatedAt: number
  /** 首次被提及/系统获知时间（双时间中的 transaction time 起点）。 */
  mentionedAt: number
  /** 事实在现实世界中的有效区间起点。 */
  validFrom?: number
  /** 事实在现实世界中的有效区间终点；新事实使旧事实失效时关闭。 */
  validTo?: number
  /** 系统时间：该事实被新证据取代/失效的时间。 */
  invalidAt?: number
  /** 系统时间：该记忆进入过期或者被清理的时间。 */
  expiredAt?: number
  lastAccessedAt: number
  accessCount: number
  importance: number
  confidence: number
  pinned: boolean
  lifecycle: MemoryLifecycle
  origin: MemoryOrigin
  sourceSessionHash?: string
  sourceSeqs: number[]
  entities: string[]
  links: MemoryLink[]
  evidence: MemoryEvidence[]
  supersedes: string[]
  supersededBy: string[]
  /** 元数据演化次数（A-MEM memory evolution）。 */
  evolutions: number
  /** 显式属性（例如 artifact 路径/错误工具/决策来源）。 */
  attributes?: Record<string, string | number | boolean>
}

/** 原始输入 episode，作为可审计的非丢失证据源。 */
export interface MemoryEpisode {
  id: string
  bankId: string
  episodeSeq: number
  at: number
  source: MemoryOrigin
  sessionHash: string
  seq?: number
  text: string
  noteIds: string[]
}

export interface MemoryBankPolicy {
  /** 每个会话记忆库的最大笔记容量（活跃 + 温层）。 */
  capacity: number
  /** Weibull 衰减尺度 η（小时）。 */
  decayEtaHours: number
  /** Weibull 衰减形状 κ。 */
  decayKappa: number
  /** 新鲜度低于该阈值时归档。 */
  freshnessThreshold: number
  /** 新鲜度低于该阈值且已归档时允许过期清理。 */
  expireThreshold: number
  maxLinksPerNote: number
  maxContentChars: number
  /** 活跃容量占比达到该值时触发自动维护。 */
  autoCompactRatio: number
  /** 最少笔记数达到该值才允许自动维护（避免小库抖动）。 */
  autoCompactMinNotes: number
  /** 两次自动维护最小间隔（毫秒）。 */
  maintenanceIntervalMs: number
}

export const DEFAULT_MEMORY_POLICY: MemoryBankPolicy = {
  capacity: 1500,
  decayEtaHours: 168,
  decayKappa: 1.25,
  freshnessThreshold: 0.16,
  expireThreshold: 0.06,
  maxLinksPerNote: 12,
  maxContentChars: 8_000,
  autoCompactRatio: 0.8,
  autoCompactMinNotes: 48,
  maintenanceIntervalMs: 10 * 60 * 1_000,
}

export interface MemoryMaintenanceState {
  lastMaintenanceAt?: number
  lastCompactionAt?: number
  totalCompacted: number
  totalMerged: number
  totalArchived: number
  totalExpired: number
}

/** 持久化到磁盘的单个会话记忆库数据。 */
export interface MemoryBankData {
  schemaVersion: typeof MEMORY_BANK_SCHEMA_VERSION
  engineVersion: string
  bankId: string
  createdAt: number
  updatedAt: number
  episodeSeq: number
  policy: MemoryBankPolicy
  notes: MemoryNote[]
  episodes: MemoryEpisode[]
  maintenance: MemoryMaintenanceState
}

export type MemoryHealthGrade = 'excellent' | 'good' | 'fair' | 'poor'

export interface MemoryBankHealth {
  score: number
  grade: MemoryHealthGrade
  freshness: number
  avgConfidence: number
  coherence: number
  capacityUsagePct: number
  staleRatio: number
}

export interface MemoryBankGovernance {
  decay: {
    etaHours: number
    kappa: number
    freshnessThreshold: number
    expireThreshold: number
  }
  capacity: number
  activeCapacity: number
  tokenEstimate: number
  lastMaintenanceAt: number | null
  lastCompactionAt: number | null
  totalCompacted: number
  totalMerged: number
  totalArchived: number
  totalExpired: number
}

/** TokenMizer 风格的三层 checkpoint：用于外部客户端快速恢复当前工作状态。 */
export interface MemoryCheckpoint {
  goal: string | null
  decisions: string[]
  constraints: string[]
  openTasks: string[]
  resolvedErrors: string[]
  openErrors: string[]
  artifacts: string[]
  /** 约 78 token 的紧凑恢复块。 */
  resumeBlock: string
}

export interface ContextMemoryBankStatus {
  schemaVersion: typeof MEMORY_BANK_SCHEMA_VERSION
  engine: {
    name: 'metasteer-memory-bank'
    version: string
    scope: 'external-only'
    storage: 'plugin-state'
    promptInjection: false
  }
  bankId: string
  sessionScoped: true
  generatedAt: number
  counts: {
    notes: number
    active: number
    warm: number
    archived: number
    expired: number
    pinned: number
    episodes: number
    links: number
    entities: number
    opinions: number
  }
  networks: Record<MemoryNetwork, number>
  lifecycle: Record<MemoryLifecycle, number>
  health: MemoryBankHealth
  governance: MemoryBankGovernance
  policy: MemoryBankPolicy
  checkpoint: MemoryCheckpoint
  capabilities: string[]
  isolation: {
    externalOnly: true
    dshUi: false
    promptInjection: false
    projectNamespace: 'metasteerMemoryBank'
    routeNamespace: '/api/metasteer-context/memory'
    storageRoot: 'plugin-state'
    conflictsWithOfficialContext: false
  }
}

export interface MemoryRecallStrategy {
  name: 'hybrid-4way-rrf-rerank'
  channels: ['dense', 'bm25', 'graph', 'temporal']
  fusion: 'reciprocal-rank-fusion'
  rerank: 'heuristic-cross-encoder'
  rrfK: 60
}

/** recall / peek / drill 返回的单条外部记忆。 */
export interface MemoryRecallItem {
  id: string
  network: MemoryNetwork
  kind: MemoryNoteKind
  content: string
  summary: string
  context: string
  keywords: string[]
  tags: string[]
  score: number
  channels: string[]
  rrfScore: number
  importance: number
  confidence: number
  freshness: number
  lifecycle: MemoryLifecycle
  pinned: boolean
  createdAt: number
  updatedAt: number
  validFrom?: number
  validTo?: number
  invalidAt?: number
  accessCount: number
  entities: string[]
  evidenceCount: number
  source: MemoryOrigin
  /** peek 等轻量视图会截短 content，需要 drill 获取完整原文。 */
  contentTruncated?: boolean
  links?: Array<{ to: string; type: MemoryLinkType; weight: number; preview?: string }>
}

export interface MemoryRecallResult {
  action: 'recall'
  bank: ContextMemoryBankStatus
  query: string | null
  tokenBudget: number
  tokensUsed: number
  totalCandidates: number
  totalNotes: number
  strategy: MemoryRecallStrategy
  temporalRange: { from: number | null; to: number | null; label: string | null }
  checkpoint: MemoryCheckpoint
  items: MemoryRecallItem[]
  generatedAt: number
}

export interface MemoryRetainReport {
  episodesAdded: number
  notesAdded: number
  notesUpdated: number
  notesInvalidated: number
  notesEvolved: number
  notesDeduped: number
  rejectedSensitive: number
  skipped: number
}

export interface MemoryCompactionReport {
  triggered: boolean
  reason: string
  mergedDuplicates: number
  observationsCreated: number
  observationsUpdated: number
  archived: number
  expired: number
  capacityTrimmed: number
  autoCompacted: boolean
  durationMs: number
  before: { active: number; warm: number; archived: number; expired: number; tokens: number }
  after: { active: number; warm: number; archived: number; expired: number; tokens: number }
}

export interface MemoryRetainResult {
  action: 'retain'
  bank: ContextMemoryBankStatus
  report: MemoryRetainReport
  compaction?: MemoryCompactionReport
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryReflectProfile {
  skepticism: number
  literalism: number
  empathy: number
  biasStrength: number
}

export interface MemoryReflectResult {
  action: 'reflect'
  bank: ContextMemoryBankStatus
  query: string
  statement: string
  confidence: number
  profile: MemoryReflectProfile
  opinionId: string
  reinforced: boolean
  supporting: string[]
  contradicting: string[]
  items: MemoryRecallItem[]
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryPeekResult {
  action: 'peek'
  bank: ContextMemoryBankStatus
  query: string | null
  items: MemoryRecallItem[]
  totalCandidates: number
  generatedAt: number
}

export interface MemoryDrillResult {
  action: 'drill'
  bank: ContextMemoryBankStatus
  note: MemoryRecallItem
  evidence: MemoryEvidence[]
  links: Array<{ to: string; type: MemoryLinkType; weight: number; preview?: string }>
  neighbors: MemoryRecallItem[]
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryCompactResult {
  action: 'compact'
  bank: ContextMemoryBankStatus
  report: MemoryCompactionReport
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryForgetResult {
  action: 'forget'
  bank: ContextMemoryBankStatus
  memoryId: string
  removed: boolean
  linksCleaned: number
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryStatusResult {
  action: 'status'
  bank: ContextMemoryBankStatus
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export interface MemoryCheckpointResult {
  action: 'checkpoint'
  bank: ContextMemoryBankStatus
  checkpoint: MemoryCheckpoint
  generatedAt: number
}

export type MemoryBankActionResult =
  | MemoryRecallResult
  | MemoryRetainResult
  | MemoryReflectResult
  | MemoryPeekResult
  | MemoryDrillResult
  | MemoryCompactResult
  | MemoryForgetResult
  | MemoryStatusResult
  | MemoryCheckpointResult

/** POST /api/metasteer-context/memory 请求体。 */
export interface MemoryBankRequest {
  sessionId: string
  action?:
    | 'status'
    | 'retain'
    | 'ingest'
    | 'recall'
    | 'reflect'
    | 'peek'
    | 'drill'
    | 'compact'
    | 'forget'
    | 'checkpoint'
  query?: string
  /** 手动写入记忆的文本；省略且 action=retain 时从当前会话时间线自动提取。 */
  text?: string
  /** 可选标签/重要性/置顶，仅手动写入时生效。 */
  tags?: string[]
  importance?: number
  pinned?: boolean
  network?: MemoryNetwork
  memoryId?: string
  tokenBudget?: number
  limit?: number
  /** reflect 行为配置：skepticism/literalism/empathy 1-5，biasStrength 0-1。 */
  profile?: Partial<MemoryReflectProfile>
  /** 强制运行维护（compact 默认强制）。 */
  force?: boolean
}

export interface MemoryBankPayload {
  ok: boolean
  value: MemoryBankActionResult | null
  error?: { code: string; message: string }
}
