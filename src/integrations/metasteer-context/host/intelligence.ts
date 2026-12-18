// 外部上下文智能引擎。
//
// 只读分析会话快照，不写会话日志、不改系统提示词、不注册 DSH 工具或页面。
// 设计参考：
// - MemGPT (Packer et al., 2023) 的分层记忆（working / recall / archival）
// - Generative Agents (Park et al., 2023) 的 recency / importance / relevance 记忆检索打分
// - LangChain "Context Engineering for Agents" 的 write / select / compress / isolate 四策略
// - Anthropic "Effective context engineering" 的压缩、外部记录与子代理隔离
// - Chroma "Context Rot" 关于长上下文退化的风险提示
// 所有数值均为本地确定性启发式指标，用于外部客户端展示和决策辅助，不冒充模型实测值。

import { createHash } from 'node:crypto'
import type { Category, Snapshot, SurfaceNode } from '../shared/types.js'
import {
  CONTEXT_INTELLIGENCE_ENGINE_VERSION,
  CONTEXT_INTELLIGENCE_SCHEMA_VERSION,
  type ContextCompositionEntry,
  type ContextCompressionGuard,
  type ContextCompressionOpportunity,
  type ContextIntelligence,
  type ContextMemoryItem,
  type ContextMemoryLedger,
  type ContextQualitySignal,
  type ContextRecommendation,
  type ContextRiskLevel,
  type MemoryKind,
  type MemoryTier,
  type RecommendationPriority,
} from '../shared/intelligence.js'

const MEMORY_WEIGHTS = { recency: 0.25, importance: 0.30, relevance: 0.35, pin: 0.10 } as const
const TIER_BUDGETS: Record<MemoryTier, number> = { working: 60, recall: 25, archival: 15 }
const TAU_SEQS = 40
const MAX_MEMORY_DOCS = 600
const MAX_LIVE_DOCS = 480
const MAX_ARCHIVE_DOCS = 120
const RECENT_TOOL_KEEP = 6
const TOOL_PRUNE_RATIO = 0.85

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'will', 'into', 'your', 'about',
  'then', 'than', 'when', 'what', 'were', 'been', 'they', 'them', 'their', 'there', 'here', 'just',
  'also', 'only', 'some', 'more', 'most', 'very', 'can', 'could', 'should', 'would', 'not', 'are',
  'was', 'but', 'you', 'our', 'its', 'it', 'to', 'of', 'in', 'on', 'at', 'is', 'be', 'as', 'by',
  'or', 'if', 'an', 'a', 'do', 'does', 'did', 'has', 'had', 'we', 'us', 'me', 'my', 'i',
])

const DECISION_RE = /\b(decided|decision|choose|chosen|adopted?|will use|root cause|fixed|solution|final|resolved)\b|决定|结论|采用|根因|修复|方案|最终|解决/iu
const CONSTRAINT_RE = /\b(must|never|must not|required|constraint|acceptance|do not|without|keep)\b|必须|严禁|禁止|约束|验收|不能|务必|保持/iu
const QUESTION_RE = /\b(todo|unresolved|open question|pending|tbd)\b|[?？]|待确认|未解决|待办|待定/iu
const ERROR_RE = /\b(error|failed|failure|exception|traceback|timeout|denied|refused)\b|报错|失败|异常|超时|拒绝/iu

interface MemoryDoc {
  node: SurfaceNode
  live: boolean
  text: string
  preview: string
  tokens: number
  kind: MemoryKind
  importance: number
  importanceReasons: string[]
  pinned: boolean
  error: boolean
  recency: number
  relevance: number
  pin: number
  score: number
  tier: MemoryTier
  tf: Map<string, number>
  length: number
}

interface AnalysisOptions {
  query?: string
  maxItems?: number
  now?: number
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0
  return round((part / total) * 100, 2)
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= max) return clean
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

/** 中英文混合轻量分词：CJK 单字 + 双字组合，拉丁词按空白与标点切分。 */
export function tokenizeContextText(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const tokens: string[] = []
  const cjkRuns = normalized.match(/[\u3400-\u9fff]+/gu) ?? []
  for (const run of cjkRuns) {
    const chars = [...run]
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]
      if (ch !== undefined) tokens.push(ch)
      const next = chars[i + 1]
      if (next !== undefined) tokens.push(ch + next)
    }
  }
  const latinRuns = normalized.replace(/[\u3400-\u9fff]+/gu, ' ').split(/[^\p{L}\p{N}_./-]+/u)
  for (const raw of latinRuns) {
    const word = raw.replace(/^[._/-]+|[._/-]+$/gu, '')
    if (word.length === 0 || word.length > 64) continue
    if (word.length < 2 && !/^\d+$/u.test(word)) continue
    if (STOP_WORDS.has(word)) continue
    tokens.push(word)
  }
  return tokens.slice(0, 512)
}

function termFrequency(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>()
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
  return tf
}

function nodeText(node: SurfaceNode): string {
  if (typeof node.text === 'string' && node.text.trim() !== '') return node.text
  if (typeof node.skill === 'string' && node.skill !== '') return `skill:${node.skill}`
  if (typeof node.tool === 'string' && node.tool !== '') return `tool:${node.tool}`
  if (Array.isArray(node.calls) && node.calls.length > 0) return `calls:${node.calls.join(', ')}`
  return node.cat
}

function memoryKindOf(node: SurfaceNode): MemoryKind {
  if (node.cat === 'tool') return 'procedural'
  if (node.cat === 'skill' || node.cat === 'inject') return 'semantic'
  if (node.cat === 'assistant' && (node.calls?.length ?? 0) > 0 && !node.answerTokens) return 'procedural'
  return 'episodic'
}

function importanceOf(node: SurfaceNode, text: string): { value: number; reasons: string[] } {
  const reasons: string[] = []
  let value: number
  switch (node.cat) {
    case 'user':
      value = 0.82
      reasons.push('user-intent')
      break
    case 'assistant':
      value = node.answerTokens !== undefined || text !== 'assistant' ? 0.62 : 0.42
      reasons.push(node.answerTokens ? 'assistant-answer' : 'assistant-action')
      break
    case 'tool':
      value = node.err === true ? 0.72 : 0.24
      reasons.push(node.err === true ? 'tool-error' : 'tool-output')
      break
    case 'inject':
      value = 0.56
      reasons.push('injected-context')
      break
    case 'skill':
      value = 0.54
      reasons.push('skill-instruction')
      break
    default:
      value = 0.4
  }
  if (text.length > 0 && DECISION_RE.test(text)) {
    value += 0.14
    reasons.push('decision-signal')
  }
  if (text.length > 0 && CONSTRAINT_RE.test(text)) {
    value += 0.12
    reasons.push('constraint-signal')
  }
  if (text.length > 0 && QUESTION_RE.test(text)) {
    value += 0.06
    reasons.push('open-question')
  }
  if (node.err === true || (text.length > 0 && ERROR_RE.test(text))) {
    value += 0.1
    reasons.push('error-signal')
  }
  if (/(?:\/[\w.-]+){2,}|[A-Za-z]:\\[\w.-]+/u.test(text)) {
    value += 0.05
    reasons.push('artifact-reference')
  }
  if (node.tokens >= 4_000 && node.cat === 'tool' && node.err !== true) {
    value -= 0.06
    reasons.push('large-raw-tool')
  }
  return { value: round(clamp01(value), 3), reasons: [...new Set(reasons)] }
}

function isPinned(node: SurfaceNode): boolean {
  return node.cat === 'user' || node.cat === 'inject' || node.cat === 'skill' || node.err === true
}

function lookback(nodes: SurfaceNode[], limit: number): SurfaceNode[] {
  if (nodes.length <= limit) return nodes
  return nodes.slice(nodes.length - limit)
}

function addSnippet(target: string[], text: string, maxChars = 180): void {
  const clean = clip(text, maxChars)
  if (clean === '') return
  if (target.some(item => item === clean || item.includes(clean) || clean.includes(item))) return
  target.push(clean)
}

function matchingLines(text: string, matcher: RegExp, limit = 3): string[] {
  const lines = text.split(/\n+|(?<=[.!?。！？])\s+/u).map(line => line.trim()).filter(Boolean)
  const matches: string[] = []
  for (const line of lines) {
    if (matcher.test(line)) {
      matches.push(line)
      if (matches.length >= limit) break
    }
  }
  if (matches.length === 0 && matcher.test(text)) matches.push(text)
  return matches
}

function buildMemoryLedger(snapshot: Snapshot, docs: readonly MemoryDoc[]): ContextMemoryLedger {
  const ledger: ContextMemoryLedger = {
    goals: [],
    decisions: [],
    constraints: [],
    openQuestions: [],
    artifacts: [],
    openErrors: [],
  }
  const liveDocs = docs.filter(doc => doc.live)
  const ordered = [...liveDocs].sort((a, b) => b.node.seq - a.node.seq)
  for (const doc of ordered) {
    if (doc.node.cat !== 'user') continue
    addSnippet(ledger.goals, doc.text)
    if (ledger.goals.length >= 3) break
  }
  for (const doc of ordered) {
    const text = doc.text
    if (doc.node.cat === 'assistant' && doc.node.text) {
      for (const line of matchingLines(text, DECISION_RE, 2)) {
        addSnippet(ledger.decisions, line)
        if (ledger.decisions.length >= 4) break
      }
    }
    if (ledger.decisions.length >= 4) break
  }
  for (const doc of ordered) {
    for (const line of matchingLines(doc.text, CONSTRAINT_RE, 2)) {
      addSnippet(ledger.constraints, line)
      if (ledger.constraints.length >= 4) break
    }
    if (ledger.constraints.length >= 4) break
  }
  for (const doc of ordered) {
    if (doc.node.cat !== 'user' && doc.node.cat !== 'assistant') continue
    for (const line of matchingLines(doc.text, QUESTION_RE, 1)) {
      addSnippet(ledger.openQuestions, line)
      if (ledger.openQuestions.length >= 4) break
    }
    if (ledger.openQuestions.length >= 4) break
  }
  const artifacts = new Map<string, ContextMemoryLedger['artifacts'][number]>()
  for (const op of snapshot.fileOps ?? []) {
    if (!op.path) continue
    const existing = artifacts.get(op.path)
    if (existing === undefined) {
      artifacts.set(op.path, { path: op.path, kind: op.kind, count: 1, lastSeq: op.seq, error: op.err })
      continue
    }
    existing.count += 1
    existing.lastSeq = Math.max(existing.lastSeq, op.seq)
    existing.error = existing.error || op.err
    if (op.kind === 'write' || (op.kind === 'read' && existing.kind === 'search')) existing.kind = op.kind
  }
  ledger.artifacts = [...artifacts.values()].sort((a, b) => b.lastSeq - a.lastSeq).slice(0, 8)
  for (const doc of ordered) {
    if (doc.node.cat !== 'tool') continue
    if (!doc.error && !ERROR_RE.test(doc.preview)) continue
    const entry: ContextMemoryLedger['openErrors'][number] = {
      seq: doc.node.seq,
      tokens: doc.tokens,
      preview: doc.preview,
      ...(doc.node.tool !== undefined ? { tool: doc.node.tool } : {}),
    }
    ledger.openErrors.push(entry)
    if (ledger.openErrors.length >= 5) break
  }
  return ledger
}

function buildComposition(snapshot: Snapshot): ContextCompositionEntry[] {
  const current = snapshot.current
  const entries: ContextCompositionEntry[] = [
    { category: 'system', tokens: nonNegative(current.system), sharePct: pct(current.system, current.total) },
    { category: 'tools', tokens: nonNegative(current.tools), sharePct: pct(current.tools, current.total) },
    { category: 'user', tokens: nonNegative(current.user), sharePct: pct(current.user, current.total) },
    { category: 'inject', tokens: nonNegative(current.inject), sharePct: pct(current.inject, current.total) },
    { category: 'skill', tokens: nonNegative(current.skill), sharePct: pct(current.skill, current.total) },
    { category: 'assistant', tokens: nonNegative(current.assistant), sharePct: pct(current.assistant, current.total) },
    { category: 'tool', tokens: nonNegative(current.tool), sharePct: pct(current.tool, current.total) },
  ]
  return entries.filter(entry => entry.tokens > 0)
}

function pressureLevel(utilization: number | null, total: number): ContextIntelligence['stats']['pressure'] {
  if (utilization !== null) {
    if (utilization >= 0.95) return 'critical'
    if (utilization >= 0.82) return 'high'
    if (utilization >= 0.62) return 'moderate'
    return 'low'
  }
  if (total >= 192_000) return 'critical'
  if (total >= 96_000) return 'high'
  if (total >= 32_000) return 'moderate'
  return 'low'
}

function severityOfRisk(value: number): ContextRiskLevel {
  if (value >= 80) return 'severe'
  if (value >= 55) return 'high'
  if (value >= 30) return 'moderate'
  return 'low'
}

function severityOfRatio(value: number): ContextRiskLevel {
  if (value >= 0.75) return 'severe'
  if (value >= 0.5) return 'high'
  if (value >= 0.3) return 'moderate'
  return 'low'
}

function buildCacheTelemetry(snapshot: Snapshot): ContextIntelligence['cache'] {
  const systems = snapshot.systems ?? []
  const changes = Math.max(0, systems.length - 1)
  const lastChangeSeq = systems.length > 1 ? systems[systems.length - 1]?.seq ?? null : null
  const fingerprintSource = systems.map(node => `${node.seq}:${Math.round(node.tokens)}`).join('|') || 'empty'
  const fingerprint = createHash('sha1').update(fingerprintSource).digest('hex').slice(0, 16)
  const stabilityScore = round(clamp01(1 - Math.min(1, changes * 0.18)), 3)
  const cacheableTokens = nonNegative(snapshot.current.system) + nonNegative(snapshot.current.tools)
  const total = nonNegative(snapshot.current.total)
  const volatileTokens = Math.max(0, total - cacheableTokens)
  let observedCacheReadTokens = 0
  let observedPromptTokens = 0
  for (const request of snapshot.requests) {
    observedCacheReadTokens += nonNegative(request.cacheRead)
    observedPromptTokens += nonNegative(request.prompt)
  }
  const observedCacheHitPct = observedPromptTokens > 0
    ? round(Math.min(100, (observedCacheReadTokens / observedPromptTokens) * 100), 2)
    : null
  return {
    prefixFingerprint: fingerprint,
    prefixStable: changes <= 1,
    prefixChanges: changes,
    lastChangeSeq,
    stabilityScore,
    cacheableTokens,
    volatileTokens,
    estimatedCacheShare: total > 0 ? round(cacheableTokens / total, 4) : null,
    observedCacheReadTokens,
    observedPromptTokens,
    observedCacheHitPct,
  }
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

function bandKeys(tokens: ReadonlySet<string>): string[] {
  const sorted = [...tokens].sort()
  const bands: string[] = []
  for (let band = 0; band < 4; band++) {
    const slice = sorted.filter((_, index) => index % 4 === band)
    const hash = createHash('sha1').update(slice.join('\u0001')).digest('hex').slice(0, 10)
    bands.push(`${band}:${hash}`)
  }
  return bands
}

function shingleSet(text: string): Set<string> {
  const tokens = tokenizeContextText(text).slice(0, 96)
  const shingles = new Set<string>()
  if (tokens.length === 1) {
    const single = tokens[0]
    if (single !== undefined) shingles.add(single)
    return shingles
  }
  for (let i = 0; i + 1 < tokens.length; i++) {
    const left = tokens[i]
    const right = tokens[i + 1]
    if (left !== undefined && right !== undefined) shingles.add(`${left}\u0002${right}`)
  }
  return shingles
}

function findDuplicateClusters(docs: readonly MemoryDoc[]): {
  clusters: Array<{ docs: MemoryDoc[]; exact: boolean; similarity: number }>
} {
  const eligible = docs.filter((doc) =>
    doc.live
    && doc.tokens >= 80
    && doc.text.length >= 40
    && doc.node.cat !== 'user'
    && doc.error === false
    && doc.node.cat !== 'skill')
  const exactGroups = new Map<string, MemoryDoc[]>()
  const candidates: MemoryDoc[] = []
  for (const doc of eligible) {
    const normalized = doc.text.replace(/\s+/gu, ' ').trim().toLowerCase()
    const hash = createHash('sha1').update(normalized).digest('hex')
    const group = exactGroups.get(hash)
    if (group !== undefined) {
      group.push(doc)
      continue
    }
    exactGroups.set(hash, [doc])
    candidates.push(doc)
  }
  const clusters: Array<{ docs: MemoryDoc[]; exact: boolean; similarity: number }> = []
  const assigned = new Set<MemoryDoc>()
  for (const group of exactGroups.values()) {
    if (group.length < 2) continue
    for (const doc of group) assigned.add(doc)
    // 与近似重复聚类保持一致：最新节点保留，旧副本计入可去除项。
    group.sort((a, b) => b.node.seq - a.node.seq)
    clusters.push({ docs: group, exact: true, similarity: 1 })
  }
  const buckets = new Map<string, MemoryDoc[]>()
  const tokenSets = new Map<MemoryDoc, Set<string>>()
  for (const doc of candidates) {
    if (assigned.has(doc)) continue
    const tokens = shingleSet(doc.text)
    tokenSets.set(doc, tokens)
    for (const key of bandKeys(tokens)) {
      const bucket = buckets.get(key)
      if (bucket === undefined) buckets.set(key, [doc])
      else bucket.push(doc)
    }
  }
  const visited = new Set<MemoryDoc>()
  for (const doc of candidates) {
    if (assigned.has(doc) || visited.has(doc)) continue
    const docSet = tokenSets.get(doc)
    if (docSet === undefined) continue
    const neighbors = new Set<MemoryDoc>()
    for (const key of bandKeys(docSet)) {
      for (const other of buckets.get(key) ?? []) {
        if (other !== doc && !assigned.has(other)) neighbors.add(other)
      }
    }
    let cluster: MemoryDoc[] = [doc]
    let bestSimilarity = 0
    for (const other of neighbors) {
      const otherSet = tokenSets.get(other)
      if (otherSet === undefined) continue
      const sim = jaccard(docSet, otherSet)
      if (sim >= 0.86) {
        cluster.push(other)
        bestSimilarity = Math.max(bestSimilarity, sim)
      }
    }
    if (cluster.length > 1) {
      // 聚类内按最新优先，保留最新节点，其余视为可去除重复项。
      cluster = cluster.sort((a, b) => b.node.seq - a.node.seq)
      for (const member of cluster) {
        assigned.add(member)
        visited.add(member)
      }
      clusters.push({ docs: cluster, exact: false, similarity: round(bestSimilarity, 3) })
    }
    visited.add(doc)
  }
  return { clusters }
}

function priorityForSavings(tokens: number, total: number): RecommendationPriority {
  const share = total > 0 ? tokens / total : 0
  if (share >= 0.18 || tokens >= 24_000) return 'critical'
  if (share >= 0.1 || tokens >= 8_000) return 'high'
  if (share >= 0.04 || tokens >= 2_000) return 'medium'
  return 'low'
}

interface ProtectedTokenEstimate {
  code: number
  command: number
  error: number
  numeric: number
  union: number
}

/**
 * 估算一段上下文里必须保护、不能做 token 级裁剪的内容量。
 * 参考 LLMLingua 系列评测结论：代码、结构化数值和精确命令在 token pruning 下容易退化，
 * 因此插件只把它们标记为保护区间，并把压缩收益从这些区间中扣除；不会真正改写会话。
 */
function protectedTokenEstimate(text: string, tokens: number): ProtectedTokenEstimate {
  if (text === '' || tokens <= 0) return { code: 0, command: 0, error: 0, numeric: 0, union: 0 }
  interface Span { start: number; end: number }
  const collect = (pattern: RegExp): Span[] => {
    const spans: Span[] = []
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0
      const raw = match[0] ?? ''
      if (raw.length > 0) spans.push({ start, end: Math.min(text.length, start + raw.length) })
    }
    return spans
  }
  const codeSpans = [
    ...collect(/```[\s\S]*?```/gu),
    ...collect(/`[^`\n]+`/gu),
    ...collect(/^(?: {4}|\t)\S.*$/gmu),
  ]
  const commandSpans = collect(/^(?:\$|>|PS>|[A-Za-z]:\\)\s*\S.*$/gmu)
  const errorSpans = collect(/(?:Error:|TypeError|ReferenceError|SyntaxError|Traceback|Exception|ENOENT|EACCES|TS\d{4}|\bat\s+\S+:\d+(?::\d+)?)[^\n]*/gu)
  const numericSpans = collect(/(?:\b\d+(?:\.\d+)?\b|"[^"\n]{1,40}"\s*:|[A-Za-z0-9_.-]+\s*=\s*[^\s,;]+)/gu)
  const merge = (spans: Span[]): Span[] => {
    if (spans.length === 0) return []
    const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
    const merged: Span[] = []
    for (const span of sorted) {
      const last = merged[merged.length - 1]
      if (last !== undefined && span.start <= last.end) {
        last.end = Math.max(last.end, span.end)
      } else {
        merged.push({ ...span })
      }
    }
    return merged
  }
  const charsOf = (spans: Span[]): number => merge(spans).reduce((sum, span) => sum + (span.end - span.start), 0)
  const totalChars = Math.max(1, text.length)
  const toTokens = (chars: number): number => Math.round(Math.min(1, chars / totalChars) * tokens)
  const numericRaw = toTokens(charsOf(numericSpans))
  const numeric = Math.round(Math.min(numericRaw, tokens * 0.35))
  const unionSpans = merge([...codeSpans, ...commandSpans, ...errorSpans, ...numericSpans])
  return {
    code: toTokens(charsOf(codeSpans)),
    command: toTokens(charsOf(commandSpans)),
    error: toTokens(charsOf(errorSpans)),
    numeric,
    union: Math.min(tokens, toTokens(charsOf(unionSpans))),
  }
}

function buildCompressionPlan(
  snapshot: Snapshot,
  docs: readonly MemoryDoc[],
): { plan: ContextIntelligence['compression']; riskSignals: { redundancyRatio: number }; liveToolErrors: number } {
  const liveDocs = docs.filter(doc => doc.live)
  const total = nonNegative(snapshot.current.total)
  const opportunities: ContextCompressionOpportunity[] = []
  const guardTotals = { code: 0, command: 0, error: 0, numeric: 0, protected: 0 }
  for (const doc of liveDocs) {
    const estimate = protectedTokenEstimate(doc.text, doc.tokens)
    guardTotals.code += estimate.code
    guardTotals.command += estimate.command
    guardTotals.error += estimate.error
    guardTotals.numeric += estimate.numeric
    guardTotals.protected += estimate.union
  }
  const guard: ContextCompressionGuard = {
    name: 'guarded-hybrid',
    autoApplyInHost: false,
    protectedTokens: guardTotals.protected,
    protectionRatio: total > 0 ? clamp01(guardTotals.protected / total) : 0,
    codeProtectedTokens: guardTotals.code,
    commandProtectedTokens: guardTotals.command,
    errorProtectedTokens: guardTotals.error,
    numericProtectedTokens: guardTotals.numeric,
    strategies: ['dedupe-safe', 'protect-code', 'protect-commands-and-errors', 'selective-prune'],
  }
  const clustered = new Set<number>()
  const { clusters } = findDuplicateClusters(liveDocs)
  for (const cluster of clusters) {
    const keep = cluster.docs[0]
    if (keep === undefined) continue
    const duplicates = cluster.docs.slice(1)
    const savings = duplicates.reduce((sum, doc) => sum + doc.tokens, 0)
    if (savings <= 0) continue
    for (const doc of cluster.docs) clustered.add(doc.node.seq)
    const duplicateSeqs = duplicates.map(doc => doc.node.seq)
    opportunities.push({
      id: `dedupe-${keep.node.seq}`,
      strategy: 'compress',
      action: 'dedupe_repeated_context',
      title: `去除 ${duplicates.length} 条重复上下文`,
      detail: `序列 ${duplicateSeqs.join(', ')} 与序列 ${keep.node.seq} 内容${cluster.exact ? '完全一致' : '高度相似'}，可保留最新项并裁剪旧副本。`,
      estimatedSavingsTokens: savings,
      confidence: cluster.exact ? 0.98 : round(0.72 + cluster.similarity * 0.15, 2),
      priority: priorityForSavings(savings, total),
      nodeSeqs: duplicateSeqs,
    })
  }
  const toolDocs = liveDocs
    .filter(doc => doc.node.cat === 'tool' && doc.node.err !== true && !clustered.has(doc.node.seq))
    .sort((a, b) => b.node.seq - a.node.seq)
  const oldTools = toolDocs.slice(RECENT_TOOL_KEEP)
  const oldToolTokens = oldTools.reduce((sum, doc) => sum + doc.tokens, 0)
  const oldToolSavings = oldTools.reduce((sum, doc) => {
    const estimate = protectedTokenEstimate(doc.text, doc.tokens)
    const protectedTokens = Math.max(estimate.union, estimate.error)
    const unprotectedTokens = Math.max(0, doc.tokens - protectedTokens)
    return sum + unprotectedTokens * TOOL_PRUNE_RATIO
  }, 0)
  if (oldToolTokens > 0 && oldToolSavings > 0) {
    const savings = Math.round(oldToolSavings)
    const protectedShare = oldToolTokens > 0 ? 1 - oldToolSavings / (oldToolTokens * TOOL_PRUNE_RATIO) : 0
    opportunities.push({
      id: 'prune-old-tool-results',
      strategy: 'compress',
      action: 'prune_stale_tool_results',
      title: '裁剪较早的工具输出（保护代码与命令）',
      detail: `保留最近 ${RECENT_TOOL_KEEP} 条工具结果，较早的 ${oldTools.length} 条共占 ${oldToolTokens} tokens；扣除约 ${Math.round(protectedShare * 100)}% 的代码/命令/错误栈保护区间后，可交给原生工具结果裁剪器选择性压缩。`,
      estimatedSavingsTokens: savings,
      confidence: 0.78,
      priority: priorityForSavings(savings, total),
      nodeSeqs: oldTools.slice(0, 64).map(doc => doc.node.seq),
    })
  }
  const largeInject = liveDocs
    .filter(doc => doc.node.cat === 'inject' && !clustered.has(doc.node.seq) && doc.tokens >= 1_600)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 3)
  for (const doc of largeInject) {
    const estimate = protectedTokenEstimate(doc.text, doc.tokens)
    const unprotectedRatio = doc.tokens > 0 ? Math.max(0, doc.tokens - estimate.union) / doc.tokens : 0
    const savings = Math.round(doc.tokens * unprotectedRatio * 0.4)
    if (savings < 60) continue
    opportunities.push({
      id: `summarize-inject-${doc.node.seq}`,
      strategy: 'compress',
      action: 'summarize_large_injection',
      title: '压缩大段注入上下文（保留代码与精确参数）',
      detail: `序列 ${doc.node.seq} 的注入内容约 ${doc.tokens} tokens，其中约 ${estimate.union} tokens 属于代码/命令/结构化数值保护区间；仅对非保护叙述部分保留结论与约束、将细节外置。`,
      estimatedSavingsTokens: savings,
      confidence: 0.62,
      priority: priorityForSavings(savings, total),
      nodeSeqs: [doc.node.seq],
    })
  }
  const assistantDocs = liveDocs
    .filter(doc => doc.node.cat === 'assistant' && (doc.node.reasoning ?? 0) > 0)
    .sort((a, b) => b.node.seq - a.node.seq)
  const olderReasoning = assistantDocs.slice(4).reduce((sum, doc) => sum + (doc.node.reasoning ?? 0), 0)
  if (olderReasoning >= 600 && total > 0 && olderReasoning / total >= 0.08) {
    const savings = Math.round(olderReasoning * 0.75)
    opportunities.push({
      id: 'distill-old-reasoning',
      strategy: 'compress',
      action: 'distill_reasoning_traces',
      title: '蒸馏较早的推理轨迹',
      detail: `较早的助手推理约 ${olderReasoning} tokens，可在后续轮次由原生压缩保留结论并移除中间推理。`,
      estimatedSavingsTokens: savings,
      confidence: 0.6,
      priority: priorityForSavings(savings, total),
    })
  }
  opportunities.sort((a, b) => {
    const order: Record<RecommendationPriority, number> = { critical: 3, high: 2, medium: 1, low: 0 }
    return order[b.priority] - order[a.priority] || b.estimatedSavingsTokens - a.estimatedSavingsTokens
  })
  const totalReclaimableTokens = opportunities.reduce((sum, item) => sum + item.estimatedSavingsTokens, 0)
  const projectedTokensAfter = Math.max(0, total - totalReclaimableTokens)
  const windowSize = nonNegative(snapshot.contextWindow)
  const projectedUtilizationPct = windowSize > 0 ? round((projectedTokensAfter / windowSize) * 100, 2) : null
  const redundancyRatio = total > 0 ? clamp01(totalReclaimableTokens / total) : 0
  const liveToolErrors = liveDocs.filter(doc => doc.node.cat === 'tool' && doc.node.err === true).length
  return {
    plan: { totalReclaimableTokens, projectedTokensAfter, projectedUtilizationPct, opportunities, guard },
    riskSignals: { redundancyRatio },
    liveToolErrors,
  }
}

function buildQuality(
  snapshot: Snapshot,
  options: {
    windowSize: number
    total: number
    redundancyRatio: number
    density: number
    cacheStability: number
    unsummarizedTokens: number
    liveToolErrors: number
    latestCompactionSeq: number | null
  },
): ContextIntelligence['quality'] {
  const { windowSize, total, redundancyRatio, density, cacheStability, unsummarizedTokens, liveToolErrors } = options
  const utilization = windowSize > 0 ? total / windowSize : 0
  let rotRisk = 0
  if (windowSize > 0) {
    rotRisk += clamp01(1 / (1 + Math.exp(-(utilization - 0.72) / 0.11))) * 62
  } else {
    rotRisk += total >= 96_000 ? 52 : total >= 32_000 ? 30 : 12
  }
  rotRisk += redundancyRatio * 18
  const toolShare = total > 0 ? nonNegative(snapshot.current.tool) / total : 0
  if (toolShare > 0.45) rotRisk += Math.min(12, ((toolShare - 0.45) / 0.55) * 12)
  const unsummarizedShare = total > 0 ? unsummarizedTokens / total : 0
  if (unsummarizedShare > 0.7) rotRisk += Math.min(10, ((unsummarizedShare - 0.7) / 0.3) * 10)
  if (liveToolErrors >= 2) rotRisk += 5
  if (snapshot.counts && snapshot.counts.compactions === 0 && total > 24_000) rotRisk += 3
  rotRisk = Math.max(0, Math.min(100, Math.round(rotRisk)))

  const signals: ContextQualitySignal[] = []
  if (utilization > 0) {
    signals.push({
      id: 'context-utilization',
      label: '上下文占用率',
      severity: severityOfRatio(utilization),
      value: round(utilization, 3),
      detail: `当前占用约 ${pct(total, windowSize)}% 的模型上下文窗口。`,
    })
  }
  signals.push({
    id: 'redundancy',
    label: '可回收冗余',
    severity: severityOfRatio(redundancyRatio),
    value: round(redundancyRatio, 3),
    detail: `约 ${Math.round(redundancyRatio * 100)}% 的上下文被识别为可裁剪重复或陈旧工具输出。`,
  })
  if (toolShare > 0) {
    signals.push({
      id: 'tool-ratio',
      label: '工具输出占比',
      severity: severityOfRatio(toolShare),
      value: round(toolShare, 3),
      detail: `工具结果占当前上下文的 ${Math.round(toolShare * 100)}%。`,
    })
  }
  signals.push({
    id: 'prefix-stability',
    label: '提示词前缀稳定性',
    severity: cacheStability >= 0.8 ? 'low' : cacheStability >= 0.5 ? 'moderate' : 'high',
    value: round(cacheStability, 3),
    detail: `系统提示词共发生 ${snapshot.systems ? Math.max(0, snapshot.systems.length - 1) : 0} 次变更，前缀稳定性评分 ${Math.round(cacheStability * 100)}%。`,
  })
  signals.push({
    id: 'unsummarized',
    label: '未摘要上下文',
    severity: severityOfRatio(unsummarizedShare),
    value: round(unsummarizedShare, 3),
    detail: options.latestCompactionSeq === null
      ? `尚未发生压缩，当前约 ${unsummarizedTokens} tokens 未进入摘要。`
      : `上次压缩（seq ${options.latestCompactionSeq}）之后新增约 ${unsummarizedTokens} tokens。`,
  })

  let score = 100
    - rotRisk * 0.62
    - redundancyRatio * 100 * 0.18
    - (1 - density) * 100 * 0.08
    + (cacheStability >= 0.8 ? 3 : 0)
  score = Math.max(0, Math.min(100, Math.round(score)))
  const grade: ContextIntelligence['quality']['grade'] = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'fair' : 'poor'
  return {
    score,
    grade,
    rotRisk,
    density: round(density, 3),
    redundancyRatio: round(redundancyRatio, 3),
    unsummarizedTokens: Math.round(unsummarizedTokens),
    signals,
  }
}

function buildRecommendations(
  snapshot: Snapshot,
  quality: ContextIntelligence['quality'],
  plan: ContextIntelligence['compression'],
  cache: ContextIntelligence['cache'],
  memory: ContextIntelligence['memory'],
  pressure: ContextIntelligence['stats']['pressure'],
): ContextRecommendation[] {
  const recommendations: ContextRecommendation[] = []
  const total = nonNegative(snapshot.current.total)
  const safeLimit = snapshot.contextWindow && snapshot.maxOutputTokens
    ? Math.max(0, snapshot.contextWindow - snapshot.maxOutputTokens)
    : nonNegative(snapshot.contextWindow) > 0 ? Math.round(nonNegative(snapshot.contextWindow) * 0.92) : null
  const windowSize = nonNegative(snapshot.contextWindow)
  const overLimit = safeLimit !== null && total > safeLimit
  const savingsFloor = plan.totalReclaimableTokens
  if (overLimit || pressure === 'critical' || pressure === 'high') {
    const savings = Math.max(savingsFloor, safeLimit !== null ? Math.max(0, total - safeLimit) : 0)
    recommendations.push({
      id: 'native-compaction',
      strategy: 'compress',
      priority: pressure === 'critical' || overLimit ? 'critical' : 'high',
      title: '交由 DSH 原生压缩收敛上下文',
      detail: '仅在外部建议中提示；本插件只读、不自动修改会话，也不覆盖官方或第三方上下文插件的压缩流程。',
      estimatedSavingsTokens: savings,
      confidence: 0.72,
      externalOnly: true,
    })
  }
  if (quality.unsummarizedTokens > Math.max(12_000, total * 0.6) && snapshot.counts?.compactions === 0) {
    recommendations.push({
      id: 'first-compaction',
      strategy: 'compress',
      priority: 'high',
      title: '在长会话中建立首个摘要检查点',
      detail: `当前已有 ${quality.unsummarizedTokens} tokens 未摘要，建议按原生策略在下一轮前生成摘要，保留目标、约束和未决事项。`,
      estimatedSavingsTokens: Math.round(quality.unsummarizedTokens * 0.35),
      confidence: 0.68,
      externalOnly: true,
    })
  }
  if (!cache.prefixStable) {
    recommendations.push({
      id: 'stabilize-prefix',
      strategy: 'write',
      priority: cache.stabilityScore < 0.5 ? 'high' : 'medium',
      title: '稳定系统提示词与工具前缀',
      detail: `检测到 ${cache.prefixChanges} 次前缀变更，易降低提供商 KV/前缀缓存命中率。将动态内容后置、固定系统段可提升复用。`,
      estimatedSavingsTokens: 0,
      confidence: 0.74,
      externalOnly: true,
    })
  }
  if (plan.opportunities.some(item => item.action === 'dedupe_repeated_context')) {
    const dedupe = plan.opportunities.find(item => item.action === 'dedupe_repeated_context')
    if (dedupe !== undefined) {
      recommendations.push({
        id: 'dedupe-context',
        strategy: 'compress',
        priority: dedupe.priority,
        title: '去除重复注入与重复工具输出',
        detail: dedupe.detail,
        estimatedSavingsTokens: dedupe.estimatedSavingsTokens,
        confidence: dedupe.confidence,
        externalOnly: true,
      })
    }
  }
  if (plan.opportunities.some(item => item.action === 'prune_stale_tool_results')) {
    const prune = plan.opportunities.find(item => item.action === 'prune_stale_tool_results')
    if (prune !== undefined) {
      recommendations.push({
        id: 'prune-tools',
        strategy: 'select',
        priority: prune.priority,
        title: '选择性保留最近工具结果',
        detail: prune.detail,
        estimatedSavingsTokens: prune.estimatedSavingsTokens,
        confidence: prune.confidence,
        externalOnly: true,
      })
    }
  }
  if (quality.density < 0.45 && total > 8_000) {
    recommendations.push({
      id: 'raise-density',
      strategy: 'select',
      priority: 'medium',
      title: '提高上下文信息密度',
      detail: `有效信号占比约 ${Math.round(quality.density * 100)}%，可通过裁剪原始输出、保留结论与文件指针提高信噪比。`,
      estimatedSavingsTokens: Math.round(total * 0.12),
      confidence: 0.58,
      externalOnly: true,
    })
  }
  const archiveTokens = memory.tiers.archival.tokens
  if (archiveTokens > 8_000) {
    recommendations.push({
      id: 'externalize-archive',
      strategy: 'write',
      priority: 'low',
      title: '把归档层记忆外置到会话记录',
      detail: '将低分历史工具输出与旧推理保留为外部检索片段，只在需要时按需取回（just-in-time retrieval），避免重新占满工作区。',
      estimatedSavingsTokens: 0,
      confidence: 0.6,
      externalOnly: true,
    })
  }
  if (memory.ledger.openErrors.length > 0) {
    recommendations.push({
      id: 'resolve-open-errors',
      strategy: 'isolate',
      priority: memory.ledger.openErrors.length >= 3 ? 'high' : 'medium',
      title: '隔离未解决错误并交给子代理排查',
      detail: `发现 ${memory.ledger.openErrors.length} 条疑似未解决错误输出，建议用独立子代理验证根因，只把结论回填主上下文。`,
      estimatedSavingsTokens: Math.round(memory.ledger.openErrors.reduce((sum, item) => sum + item.tokens, 0) * 0.6),
      confidence: 0.55,
      externalOnly: true,
    })
  }
  if (plan.guard !== undefined && plan.guard.protectedTokens > 0) {
    recommendations.push({
      id: 'guarded-compression',
      strategy: 'compress',
      priority: plan.guard.protectionRatio >= 0.25 ? 'high' : 'medium',
      title: '采用保护式混合压缩',
      detail: `约 ${plan.guard.protectedTokens} tokens 属于代码、命令、错误栈与精确参数（占 ${Math.round(plan.guard.protectionRatio * 100)}%），压缩时保留这些原文，仅裁剪重复项与低价值叙述；本插件不会自动修改会话。`,
      estimatedSavingsTokens: 0,
      confidence: 0.8,
      externalOnly: true,
    })
  }
  const order: Record<RecommendationPriority, number> = { critical: 3, high: 2, medium: 1, low: 0 }
  recommendations.sort((a, b) => order[b.priority] - order[a.priority] || b.estimatedSavingsTokens - a.estimatedSavingsTokens)
  const seen = new Set<string>()
  return recommendations.filter(item => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  }).slice(0, 8)
}

export function buildContextIntelligence(snapshot: Snapshot, options: AnalysisOptions = {}): ContextIntelligence {
  const now = options.now ?? Date.now()
  const current = snapshot.current
  const total = nonNegative(current.total)
  const contextWindow = nonNegative(snapshot.contextWindow) || null
  const maxOutputTokens = nonNegative(snapshot.maxOutputTokens) || null
  const outputReserve = maxOutputTokens ?? (contextWindow !== null ? Math.min(32_768, Math.max(1_024, Math.round(contextWindow * 0.08))) : null)
  const safeInputLimit = contextWindow !== null && outputReserve !== null ? Math.max(0, contextWindow - outputReserve) : null
  const headroom = safeInputLimit !== null ? Math.max(0, safeInputLimit - total) : null
  const utilization = contextWindow !== null ? total / contextWindow : null
  const fixedPrefix = nonNegative(current.system) + nonNegative(current.tools)
  const dynamic = Math.max(0, total - fixedPrefix)
  const pressure = pressureLevel(utilization, total)
  const cache = buildCacheTelemetry(snapshot)

  const liveSource = lookback(snapshot.nodes ?? [], MAX_LIVE_DOCS)
  const archiveSource = lookback(snapshot.archive ?? [], MAX_ARCHIVE_DOCS)
  const selectedSources: Array<{ node: SurfaceNode; live: boolean }> = [
    ...liveSource.map(node => ({ node, live: true })),
    ...archiveSource.map(node => ({ node, live: false })),
  ]
  const totalNodes = (snapshot.nodes?.length ?? 0) + (snapshot.archive?.length ?? 0)
  const truncated = totalNodes > selectedSources.length

  const queryText = (options.query?.trim()
    || snapshot.lastUser?.trim()
    || [...liveSource].reverse().find(node => node.cat === 'user')?.text?.trim()
    || '')
  const queryTokens = tokenizeContextText(queryText)
  const maxSeq = selectedSources.reduce((max, item) => Math.max(max, item.node.seq), 0)
  const docs: MemoryDoc[] = selectedSources.map(({ node, live }) => {
    const text = nodeText(node)
    const tokens = nonNegative(node.tokens)
    const importance = importanceOf(node, text)
    const kind = memoryKindOf(node)
    const pinned = isPinned(node)
    const error = node.err === true || ERROR_RE.test(text)
    let recencyValue = Math.exp(-Math.max(0, maxSeq - node.seq) / TAU_SEQS)
    if (!live) recencyValue *= 0.35
    const wordTokens = tokenizeContextText(text)
    return {
      node,
      live,
      text,
      preview: clip(text, 160),
      tokens,
      kind,
      importance: importance.value,
      importanceReasons: importance.reasons,
      pinned,
      error,
      recency: round(clamp01(recencyValue), 4),
      relevance: 0.5,
      pin: pinned ? 1 : 0,
      score: 0,
      tier: 'archival',
      tf: termFrequency(wordTokens),
      length: wordTokens.length,
    }
  })

  if (queryTokens.length > 0 && docs.length > 0) {
    const df = new Map<string, number>()
    let totalLength = 0
    for (const doc of docs) {
      totalLength += doc.length
      for (const token of doc.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1)
    }
    const avgLength = totalLength / docs.length || 1
    const N = docs.length
    const uniqueQuery = [...new Set(queryTokens)]
    for (const doc of docs) {
      let sum = 0
      for (const term of uniqueQuery) {
        const tfValue = doc.tf.get(term) ?? 0
        if (tfValue === 0) continue
        const docFreq = df.get(term) ?? 0
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5))
        sum += idf * ((tfValue * 2.2) / (tfValue + 1.2 * (0.25 + 0.75 * (doc.length / avgLength))))
      }
      doc.relevance = round(clamp01(1 - Math.exp(-Math.max(0, sum) / 2.5)), 4)
    }
  }

  const liveSeqsDesc = [...new Set(liveSource.map(node => node.seq))].sort((a, b) => b - a)
  const recentCutoff = liveSeqsDesc[Math.min(11, Math.max(0, liveSeqsDesc.length - 1))] ?? maxSeq
  for (const doc of docs) {
    doc.score = round(clamp01(
      MEMORY_WEIGHTS.recency * doc.recency
      + MEMORY_WEIGHTS.importance * doc.importance
      + MEMORY_WEIGHTS.relevance * doc.relevance
      + MEMORY_WEIGHTS.pin * doc.pin,
    ), 4)
    if (doc.live) {
      doc.tier = doc.score >= 0.45 || doc.node.seq >= recentCutoff ? 'working' : 'recall'
    } else {
      doc.tier = doc.pinned || doc.score >= 0.4 ? 'recall' : 'archival'
    }
  }

  const tiers: ContextIntelligence['memory']['tiers'] = {
    working: { items: 0, tokens: 0, budgetPct: TIER_BUDGETS.working },
    recall: { items: 0, tokens: 0, budgetPct: TIER_BUDGETS.recall },
    archival: { items: 0, tokens: 0, budgetPct: TIER_BUDGETS.archival },
  }
  for (const doc of docs) {
    const tier = tiers[doc.tier]
    tier.items += 1
    tier.tokens += doc.tokens
  }
  const maxItemsRequested = typeof options.maxItems === 'number' && Number.isFinite(options.maxItems)
    ? Math.max(1, Math.min(64, Math.floor(options.maxItems)))
    : 24
  const sortedDocs = [...docs].sort((a, b) => b.score - a.score || b.node.seq - a.node.seq)
  const items: ContextMemoryItem[] = sortedDocs.slice(0, maxItemsRequested).map((doc) => ({
    id: `${doc.live ? 'live' : 'archive'}-${doc.node.seq}`,
    seq: doc.node.seq,
    ...(doc.node.time !== undefined ? { time: doc.node.time } : {}),
    category: doc.node.cat,
    kind: doc.kind,
    tier: doc.tier,
    tokens: doc.tokens,
    score: doc.score,
    components: {
      recency: doc.recency,
      importance: doc.importance,
      relevance: doc.relevance,
      pin: doc.pin,
    },
    importanceReasons: doc.importanceReasons,
    pinned: doc.pinned,
    live: doc.live,
    preview: doc.preview,
    ...(doc.node.tool !== undefined ? { tool: doc.node.tool } : {}),
    ...(doc.node.skill !== undefined ? { skill: doc.node.skill } : {}),
    ...(doc.node.err === true ? { error: true } : {}),
  }))

  const ledger = buildMemoryLedger(snapshot, docs)
  const memory: ContextIntelligence['memory'] = {
    policy: { name: 'tiered-attention', tauSeqs: TAU_SEQS, weights: MEMORY_WEIGHTS },
    query: queryText === '' ? null : clip(queryText, 120),
    tiers,
    items,
    itemsTotal: docs.length,
    truncated,
    ledger,
  }

  const { plan, riskSignals, liveToolErrors } = buildCompressionPlan(snapshot, docs)

  const signalTokens = nonNegative(current.user)
    + nonNegative(current.assistantAnswerTokens ?? Math.round(nonNegative(current.assistant) * 0.6))
    + nonNegative(current.inject) * 0.6
    + nonNegative(current.skill) * 0.8
  const density = total > 0 ? clamp01(signalTokens / total) : 0
  const compactions = (snapshot.events ?? []).filter(event => event.kind === 'compaction')
  const latestCompactionSeq = compactions.length > 0 ? compactions[compactions.length - 1]?.seq ?? null : null
  let unsummarizedTokens = 0
  for (const doc of docs) {
    if (!doc.live) continue
    if (latestCompactionSeq === null || doc.node.seq > latestCompactionSeq) unsummarizedTokens += doc.tokens
  }
  const quality = buildQuality(snapshot, {
    windowSize: contextWindow ?? 0,
    total,
    redundancyRatio: riskSignals.redundancyRatio,
    density,
    cacheStability: cache.stabilityScore,
    unsummarizedTokens,
    liveToolErrors,
    latestCompactionSeq,
  })
  const recommendations = buildRecommendations(snapshot, quality, plan, cache, memory, pressure)

  return {
    schemaVersion: CONTEXT_INTELLIGENCE_SCHEMA_VERSION,
    generatedAt: now,
    engine: {
      name: 'metasteer-context-intel',
      version: CONTEXT_INTELLIGENCE_ENGINE_VERSION,
      scope: 'external-only',
      readOnly: true,
      promptInjection: false,
    },
    ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
    ...(snapshot.provider !== undefined ? { provider: snapshot.provider } : {}),
    stats: {
      tokens: {
        total,
        contextWindow,
        outputReserve,
        safeInputLimit,
        headroom,
        utilizationPct: utilization !== null ? round(utilization * 100, 2) : null,
        fixedPrefixPct: total > 0 ? pct(fixedPrefix, total) : null,
        dynamicPct: total > 0 ? pct(dynamic, total) : null,
      },
      pressure,
      counts: {
        turns: snapshot.counts?.turns ?? 0,
        steps: snapshot.counts?.steps ?? snapshot.requests.length,
        injects: snapshot.counts?.injects ?? 0,
        compactions: snapshot.counts?.compactions ?? 0,
        prunes: snapshot.counts?.prunes ?? 0,
        skills: snapshot.counts?.skills ?? 0,
        nodes: snapshot.nodes?.length ?? 0,
        archiveNodes: snapshot.archive?.length ?? 0,
        droppedNodes: snapshot.droppedNodes ?? 0,
        requests: snapshot.requests.length,
        toolCalls: snapshot.toolCalls ?? 0,
        images: snapshot.images ?? 0,
      },
      composition: buildComposition(snapshot),
    },
    cache,
    quality,
    memory,
    compression: plan,
    recommendations,
    isolation: {
      externalOnly: true,
      dshUi: false,
      promptInjection: false,
      projectionNamespace: 'metasteerContext',
      routeNamespace: '/api/metasteer-context',
      conflictsWithOfficialContext: false,
    },
    ...(Array.isArray(snapshot.events) && snapshot.events.length > 0 ? { events: snapshot.events.slice(-8) } : {}),
    ...(truncated ? { truncatedNodes: totalNodes - selectedSources.length } : {}),
  }
}

/** 供外部客户端绘制简版上下文构成环图。 */
export function compositionPercentages(entries: readonly ContextCompositionEntry[]): Array<{ category: Category | 'system' | 'tools'; pct: number }> {
  const total = entries.reduce((sum, entry) => sum + entry.tokens, 0)
  return entries.map(entry => ({ category: entry.category, pct: total > 0 ? round((entry.tokens / total) * 100, 1) : 0 }))
}