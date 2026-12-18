// 外部上下文记忆库核心引擎。
//
// 只操作插件自己的记忆库数据，不读取或修改 DSH 会话文件，不注册页面/工具/提示词。
// 设计融合了以下公开研究与工程实践（全部以本地确定性算法实现，不依赖外部模型）：
// - Hindsight 四网络（world / experience / observation / opinion）与 retain / recall / reflect
// - Graphiti / Zep 双时间事实（valid time + transaction time）与非破坏性边失效
// - A-MEM Zettelkasten 原子笔记、动态链接与 memory evolution
// - MemOS MemCube 元数据、生命周期（生成/激活/融合/归档/过期）与行为使用指标
// - Mem0 冲突更新（ADD/UPDATE/NOOP）与证据可审计记录
// - SSGM 治理：ground-truth anchor、Weibull 衰减、预算内遗忘、防止迭代摘要漂移
// - TokenMizer 三层 checkpoint 恢复块与类型化知识节点
// - LLMLingua / LongLLMLingua 的“保护代码、命令与精确参数”压缩原则

import { createHash } from 'node:crypto'
import { buildContextIntelligence, tokenizeContextText } from './intelligence.js'
import type { Snapshot, SurfaceNode } from '../shared/types.js'
import {
  DEFAULT_MEMORY_POLICY,
  MEMORY_BANK_ENGINE_VERSION,
  MEMORY_BANK_SCHEMA_VERSION,
  type ContextMemoryBankStatus,
  type MemoryBankData,
  type MemoryBankPolicy,
  type MemoryCheckpoint,
  type MemoryCompactionReport,
  type MemoryEpisode,
  type MemoryEvidence,
  type MemoryLifecycle,
  type MemoryLink,
  type MemoryLinkType,
  type MemoryNetwork,
  type MemoryNote,
  type MemoryNoteKind,
  type MemoryOrigin,
  type MemoryRecallItem,
  type MemoryRecallResult,
  type MemoryReflectProfile,
  type MemoryReflectResult,
  type MemoryRetainReport,
  type MemoryRetainResult,
  type MemoryDrillResult,
  type MemoryForgetResult,
} from '../shared/memory.js'

const RRF_K = 60
const EMBED_DIMS = 64
const MAX_EPISODES = 200
const MAX_EVIDENCE_PER_NOTE = 24
const MAX_LINKS_PER_NOTE = 12
const MAX_QUERY_ITEMS = 64
const DEFAULT_TOKEN_BUDGET = 1_200
const MAX_TOKEN_BUDGET = 8_000
const RECENT_INGEST_NODES = 36
const MAX_CANDIDATES_PER_INGEST = 28
const MAX_EMBED_CACHE = 4_096
const MS_HOUR = 3_600_000

const SUPERSEDE_RE = /(?:改为|改用|改为使用|不再|停止使用|替换为|替换掉|取消|弃用|作废|撤销|instead of|no longer|replaced by|switch(?:ed|ing)? to|stopped using|deprecated|revoked|superseded by|abandoned)/iu
const CONTRADICT_RE = /\b(not|never|no longer|without|stop|avoid|reject|deny)\b|不|别|禁止|取消|停止/iu
const DECISION_RE = /\b(decided|decision|choose|chosen|adopted?|will use|root cause|fixed|solution|final|resolved)\b|决定|结论|采用|根因|修复|方案|最终|解决/iu
const CONSTRAINT_RE = /\b(must|never|must not|required|constraint|acceptance|do not|without|keep)\b|必须|严禁|禁止|约束|验收|不能|务必|保持/iu
const QUESTION_RE = /\b(todo|unresolved|open question|pending|tbd)\b|[?？]|待确认|未解决|待办|待定/iu
const ERROR_RE = /\b(error|failed|failure|exception|traceback|timeout|denied|refused)\b|报错|失败|异常|超时|拒绝/iu
const PREFERENCE_RE = /\b(prefer|prefers|preference|like|likes|dislike|always want|remember that)\b|偏好|喜欢|习惯|记住|以后都/iu

// Hindsight 的 opinion 行为配置默认值：1-5 整数刻度，biasStrength 0-1。
const DEFAULT_REFLECT_PROFILE: MemoryReflectProfile = {
  skepticism: 3,
  literalism: 3,
  empathy: 3,
  biasStrength: 0.5,
}

interface RetainCandidate {
  content: string
  kind: MemoryNoteKind
  network?: MemoryNetwork
  importance?: number
  confidence?: number
  tags?: string[]
  pinned?: boolean
  origin?: MemoryOrigin
  sourceSeq?: number
  sourceSeqs?: number[]
  attributes?: Record<string, string | number | boolean>
  context?: string
}

interface NoteView {
  note: MemoryNote
  tokens: string[]
  tf: Map<string, number>
  length: number
  vec: Float64Array
  freshness: number
  text: string
}

interface RankedChannel {
  ids: string[]
  scores: Map<string, number>
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function clamp01(value: number): number {
  return clamp(value, 0, 1)
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function sha1(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function clip(text: string, max: number): string {
  const clean = normalizeSpace(text)
  if (clean.length <= max) return clean
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

/** 轻量 token 估算：CJK 字符近似 1 token，拉丁文本近似 4 字符 1 token。 */
export function estimateMemoryTokens(text: string): number {
  if (text === '') return 0
  const cjk = (text.match(/[\u3400-\u9fff]/gu) ?? []).length
  const rest = text.replace(/[\u3400-\u9fff]/gu, '')
  const latin = (rest.match(/[A-Za-z]+/gu) ?? []).reduce((sum, word) => sum + Math.max(1, Math.ceil(word.length / 4)), 0)
  const numbers = (rest.match(/\d+/gu) ?? []).reduce((sum, word) => sum + Math.max(1, Math.ceil(word.length / 3)), 0)
  const punctuation = Math.ceil((rest.replace(/[A-Za-z0-9\s]+/gu, '').length) / 4)
  return Math.max(1, cjk + latin + numbers + punctuation)
}

/** 按会话 id 生成稳定的记忆库 id 与不可逆会话哈希，避免在记忆中暴露原始会话 id。 */
export function memoryBankIdForSession(sessionId: string): { bankId: string; sessionHash: string } {
  const sessionHash = sha1(`metasteer-memory-bank\u0000${sessionId}`)
  return { bankId: `mb_${sessionHash.slice(0, 16)}`, sessionHash }
}

/** 敏感信息脱敏（Memory Defense）：密钥、令牌、密码、私钥块与常见凭证模式。 */
export function redactMemorySensitive(text: string): { text: string; redacted: boolean } {
  let redacted = false
  const replace = (pattern: RegExp, replacement: string): void => {
    const next = text.replace(pattern, (...args: unknown[]) => {
      const match = String(args[0] ?? '')
      if (match === replacement) return match
      redacted = true
      return replacement
    })
    text = next
  }
  replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[REDACTED:private_key]')
  replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED:api_key]')
  replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gu, '[REDACTED:github_token]')
  replace(/\bglpat-[A-Za-z0-9_.-]{12,}\b/gu, '[REDACTED:gitlab_token]')
  replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED:aws_key]')
  replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/giu, '[REDACTED:auth_header]')
  replace(/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]{4,}/giu, '[REDACTED:secret]')
  replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED:jwt]')
  return { text, redacted }
}

function normalizeForFingerprint(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function parseKeyValue(content: string): { key: string; value: string } | undefined {
  const match = content.trim().match(/^([A-Za-z0-9_.\-\u4e00-\u9fff ]{1,32})\s*[:=：]\s*(.{1,400})$/u)
  if (match === null) return undefined
  const key = match[1]?.trim().toLowerCase().replace(/\s+/gu, '_') ?? ''
  const value = match[2]?.trim() ?? ''
  if (key === '' || value === '') return undefined
  return { key, value }
}

/** 生成 64 维 signed feature hashing 向量，用于离线语义相似度与近似去重。 */
function embedText(text: string): Float64Array {
  const tokens = tokenizeContextText(text)
  const vector = new Float64Array(EMBED_DIMS)
  const add = (feature: string, weight: number): void => {
    const digest = createHash('sha1').update(feature).digest()
    const index = digest[0]! % EMBED_DIMS
    const sign = (digest[1]! & 1) === 0 ? 1 : -1
    vector[index]! += sign * weight
  }
  const tf = new Map<string, number>()
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
  for (const [token, count] of tf) add(token, 1 + Math.log(count))
  // CJK 字符二元组补充跨词边界语义信号。
  const cjk = text.match(/[\u3400-\u9fff]+/gu) ?? []
  for (const run of cjk) {
    const chars = [...run]
    for (let i = 0; i + 1 < chars.length; i++) add(`bg:${chars[i]}${chars[i + 1]}`, 0.6)
  }
  let norm = 0
  for (let i = 0; i < vector.length; i++) norm += vector[i]! * vector[i]!
  norm = Math.sqrt(norm)
  if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] = vector[i]! / norm
  return vector
}

function cosine(a: Float64Array, b: Float64Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!
  return clamp(sum, -1, 1)
}

const embeddingCache = new Map<string, Float64Array>()

function embeddingForNote(note: MemoryNote): Float64Array {
  const key = `${note.id}:${note.updatedAt}:${note.content.length}`
  const hit = embeddingCache.get(key)
  if (hit !== undefined) return hit
  const vector = embedText(`${note.content}\n${note.summary}\n${note.keywords.join(' ')}\n${note.context}`)
  if (embeddingCache.size >= MAX_EMBED_CACHE) {
    const oldest = embeddingCache.keys().next().value
    if (oldest !== undefined) embeddingCache.delete(oldest)
  }
  embeddingCache.set(key, vector)
  return vector
}

/** Weibull 记忆新鲜度：w(Δτ)=exp(-(Δτ/η)^κ)；高频使用会减缓衰减。 */
export function memoryFreshness(note: MemoryNote, now: number, policy: MemoryBankPolicy): number {
  if (note.pinned) return 1
  const reference = Math.max(note.lastAccessedAt, note.mentionedAt, note.createdAt)
  const elapsedHours = Math.max(0, now - reference) / MS_HOUR
  const accessRelief = 1 + Math.min(2.5, Math.log1p(note.accessCount) * 0.35)
  const effective = elapsedHours / accessRelief
  const eta = Math.max(1, policy.decayEtaHours)
  const kappa = Math.max(0.5, policy.decayKappa)
  const value = Math.exp(-Math.pow(effective / eta, kappa))
  // 已被新事实取代或归档的记忆按固定比例降权，避免旧事实继续影响当前判断。
  if (note.invalidAt !== undefined || note.supersededBy.length > 0) return clamp(value * 0.45, 0, 1)
  if (note.lifecycle === 'archived') return clamp(value * 0.7, 0, 1)
  if (note.lifecycle === 'expired') return 0
  return clamp(value, 0, 1)
}

function importanceForKind(kind: MemoryNoteKind): number {
  switch (kind) {
    case 'constraint': return 0.9
    case 'goal': return 0.86
    case 'decision': return 0.82
    case 'error': return 0.74
    case 'artifact': return 0.62
    case 'preference': return 0.68
    case 'summary': return 0.58
    case 'question': return 0.56
    case 'task': return 0.6
    case 'event': return 0.52
    default: return 0.55
  }
}

function networkForKind(kind: MemoryNoteKind): MemoryNetwork {
  switch (kind) {
    case 'event':
    case 'goal':
    case 'task':
      return 'experience'
    case 'summary':
      return 'observation'
    case 'question':
    case 'error':
    case 'artifact':
    case 'decision':
    case 'constraint':
    case 'preference':
    case 'fact':
    default:
      return 'world'
  }
}

function extractEntities(text: string): string[] {
  const entities = new Set<string>()
  const add = (raw: string | undefined): void => {
    if (raw === undefined) return
    const clean = raw.trim().replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/gu, '').toLowerCase()
    if (clean.length < 2 || clean.length > 64) return
    entities.add(clean)
  }
  for (const match of text.matchAll(/`([^`\n]{1,40})`/gu)) add(match[1])
  for (const match of text.matchAll(/(?:[A-Za-z]:)?(?:[\w.-]+\/){1,8}[\w.-]+/gu)) add(match[0])
  for (const match of text.matchAll(/\b[A-Z]{2,8}\b/gu)) add(match[0])
  for (const match of text.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]+)+\b/gu)) add(match[0])
  for (const match of text.matchAll(/["“]([^"”\n]{2,40})["”]/gu)) add(match[1])
  for (const match of text.matchAll(/@([A-Za-z0-9_.-]{2,32})/gu)) add(match[1])
  return [...entities].slice(0, 10)
}

function extractKeywords(text: string): string[] {
  const tokens = tokenizeContextText(text)
  const freq = new Map<string, number>()
  for (const token of tokens) {
    if (token.length < 2 && !/^\d+$/u.test(token)) continue
    freq.set(token, (freq.get(token) ?? 0) + 1)
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([token]) => token)
}

function tagsForKind(kind: MemoryNoteKind, network: MemoryNetwork, text: string, attributes?: Record<string, string | number | boolean>): string[] {
  const tags = new Set<string>([kind, network])
  if (attributes?.tool !== undefined) tags.add(`tool:${String(attributes.tool)}`)
  if (attributes?.path !== undefined) {
    const path = String(attributes.path)
    tags.add('artifact')
    const match = path.match(/\.([A-Za-z0-9]{1,8})$/u)
    if (match?.[1] !== undefined) tags.add(`ext:${match[1].toLowerCase()}`)
  }
  if (/\b(typescript|javascript|node|swift|android|harmonyos|watchos|kotlin|python|rust|go|java)\b/iu.test(text)) {
    const tech = text.match(/\b(typescript|javascript|node|swift|android|harmonyos|watchos|kotlin|python|rust|go|java)\b/iu)?.[1]
    if (tech !== undefined) tags.add(`tech:${tech.toLowerCase()}`)
  }
  if (/\b(windows|macos|linux|ios|watchos|android)\b|Windows|macOS|Linux|鸿蒙|小米|华为|手表/iu.test(text)) tags.add('platform')
  if (/(?:^|\s)system:|架构|architecture|模块|module/iu.test(text)) tags.add('architecture')
  return [...tags].slice(0, 10)
}

function buildNoteContext(kind: MemoryNoteKind, network: MemoryNetwork, entities: readonly string[], keywords: readonly string[]): string {
  const parts: string[] = [`${kind}/${network}`]
  if (keywords.length > 0) parts.push(`topics: ${keywords.slice(0, 4).join(', ')}`)
  if (entities.length > 0) parts.push(`entities: ${entities.slice(0, 4).join(', ')}`)
  return parts.join(' · ')
}

function emptyReport(): MemoryRetainReport {
  return {
    episodesAdded: 0,
    notesAdded: 0,
    notesUpdated: 0,
    notesInvalidated: 0,
    notesEvolved: 0,
    notesDeduped: 0,
    rejectedSensitive: 0,
    skipped: 0,
  }
}

function maintenanceState(): MemoryBankData['maintenance'] {
  return { totalCompacted: 0, totalMerged: 0, totalArchived: 0, totalExpired: 0 }
}

export function createEmptyMemoryBank(bankId: string, now = Date.now()): MemoryBankData {
  return {
    schemaVersion: MEMORY_BANK_SCHEMA_VERSION,
    engineVersion: MEMORY_BANK_ENGINE_VERSION,
    bankId,
    createdAt: now,
    updatedAt: now,
    episodeSeq: 0,
    policy: { ...DEFAULT_MEMORY_POLICY },
    notes: [],
    episodes: [],
    maintenance: maintenanceState(),
  }
}

/** 兼容旧版本/损坏字段的加载修复。 */
export function sanitizeLoadedBank(raw: unknown, bankId: string, now = Date.now()): MemoryBankData {
  if (raw === null || typeof raw !== 'object') return createEmptyMemoryBank(bankId, now)
  const record = raw as Partial<MemoryBankData>
  const bank = createEmptyMemoryBank(bankId, now)
  bank.createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : now
  bank.updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : now
  bank.episodeSeq = typeof record.episodeSeq === 'number' && Number.isFinite(record.episodeSeq) ? Math.max(0, Math.floor(record.episodeSeq)) : 0
  bank.policy = { ...DEFAULT_MEMORY_POLICY, ...(record.policy ?? {}) }
  bank.maintenance = { ...maintenanceState(), ...(record.maintenance ?? {}) }
  bank.notes = Array.isArray(record.notes) ? record.notes.filter(note => note !== null && typeof note === 'object' && typeof (note as MemoryNote).id === 'string') : []
  bank.episodes = Array.isArray(record.episodes) ? record.episodes.filter(episode => episode !== null && typeof episode === 'object' && typeof (episode as MemoryEpisode).id === 'string') : []
  return bank
}

function createEpisode(bank: MemoryBankData, sessionHash: string, text: string, source: MemoryOrigin, now: number, seq?: number): MemoryEpisode {
  bank.episodeSeq += 1
  const safe = redactMemorySensitive(text).text
  const episode: MemoryEpisode = {
    id: `ep_${String(bank.episodeSeq).padStart(6, '0')}_${sha1(`${bank.bankId}:${now}:${safe}`).slice(0, 8)}`,
    bankId: bank.bankId,
    episodeSeq: bank.episodeSeq,
    at: now,
    source,
    sessionHash,
    ...(seq !== undefined ? { seq } : {}),
    text: clip(safe, 6_000),
    noteIds: [],
  }
  bank.episodes.push(episode)
  if (bank.episodes.length > MAX_EPISODES) bank.episodes.splice(0, bank.episodes.length - MAX_EPISODES)
  return episode
}

function noteFingerprint(note: MemoryNote): string {
  return normalizeForFingerprint(note.content)
}

function findTopSimilar(bank: MemoryBankData, vector: Float64Array, excludeId?: string, limit = 8): Array<{ note: MemoryNote; similarity: number }> {
  const scored: Array<{ note: MemoryNote; similarity: number }> = []
  for (const note of bank.notes) {
    if (note.id === excludeId || note.lifecycle === 'expired') continue
    const similarity = cosine(vector, embeddingForNote(note))
    if (similarity > 0.08) scored.push({ note, similarity })
  }
  scored.sort((a, b) => b.similarity - a.similarity)
  return scored.slice(0, limit)
}

function addLink(note: MemoryNote, link: MemoryLink): void {
  const existing = note.links.find(item => item.to === link.to)
  if (existing !== undefined) {
    if (existing.type === link.type) {
      existing.weight = Math.max(existing.weight, link.weight)
      return
    }
    if (note.links.length >= MAX_LINKS_PER_NOTE) return
    note.links.push(link)
    return
  }
  if (note.links.length >= MAX_LINKS_PER_NOTE) {
    const weakestIndex = note.links.reduce((best, item, index) => item.weight < note.links[best]!.weight ? index : best, 0)
    if (note.links[weakestIndex] !== undefined && note.links[weakestIndex]!.weight < link.weight) note.links[weakestIndex] = link
    return
  }
  note.links.push(link)
}

function addReciprocalLink(bank: MemoryBankData, from: MemoryNote, toId: string, type: MemoryLinkType, weight: number, reason: string, now: number): void {
  const target = bank.notes.find(note => note.id === toId)
  if (target === undefined || target.id === from.id) return
  addLink(target, { to: from.id, type, weight: round(weight, 3), createdAt: now, reason })
}

function mergeEvidence(note: MemoryNote, evidence: MemoryEvidence): boolean {
  const exists = note.evidence.some(item => item.episodeId === evidence.episodeId && item.quote === evidence.quote)
  if (exists) return false
  note.evidence.push(evidence)
  if (note.evidence.length > MAX_EVIDENCE_PER_NOTE) note.evidence.splice(0, note.evidence.length - MAX_EVIDENCE_PER_NOTE)
  return true
}

function isContradiction(oldNote: MemoryNote, newText: string, similarity: number, newKind: MemoryNoteKind): boolean {
  if (oldNote.network === 'opinion' || newKind === 'question' || newKind === 'error' || newKind === 'artifact') return false
  // 同一主键（key: value / key=value）不同取值：视为新事实使旧事实失效。
  const oldKv = parseKeyValue(oldNote.content)
  const newKv = parseKeyValue(newText)
  if (oldKv !== undefined && newKv !== undefined && oldKv.key === newKv.key && normalizeForFingerprint(oldKv.value) !== normalizeForFingerprint(newKv.value)) {
    return true
  }
  if (newKind !== oldNote.kind) return false
  if (SUPERSEDE_RE.test(newText)) return similarity >= 0.22
  // 极性相反的冲突：共享关键词但一方明确否定。
  const oldNegated = CONTRADICT_RE.test(oldNote.content)
  const newNegated = CONTRADICT_RE.test(newText)
  const oldKvTokens = new Set(tokenizeContextText(oldNote.content))
  const newTokens = tokenizeContextText(newText)
  const shared = new Set(newTokens.filter(token => oldKvTokens.has(token))).size
  const union = new Set([...oldKvTokens, ...newTokens]).size || 1
  const jaccard = shared / union
  if (oldNegated !== newNegated && jaccard >= 0.45 && similarity >= 0.35) return true
  return false
}

function invalidateNote(oldNote: MemoryNote, newNote: MemoryNote, now: number): void {
  oldNote.validTo = now
  oldNote.invalidAt = now
  oldNote.updatedAt = now
  if (!oldNote.supersededBy.includes(newNote.id)) oldNote.supersededBy.push(newNote.id)
  if (oldNote.lifecycle === 'active' || oldNote.lifecycle === 'warm') oldNote.lifecycle = 'archived'
  if (!newNote.supersedes.includes(oldNote.id)) newNote.supersedes.push(oldNote.id)
  const link: MemoryLink = { to: oldNote.id, type: 'causal', weight: 0.85, createdAt: now, reason: 'superseded' }
  addLink(newNote, link)
}

/** 写入一条候选记忆：去重、冲突失效、链接生成与元数据演化。 */
function retainCandidate(
  bank: MemoryBankData,
  candidate: RetainCandidate,
  episode: MemoryEpisode,
  sessionHash: string,
  now: number,
  report: MemoryRetainReport,
): MemoryNote | undefined {
  let content = normalizeSpace(candidate.content)
  if (content.length < 4) {
    report.skipped += 1
    return undefined
  }
  const redacted = redactMemorySensitive(content)
  if (redacted.redacted) {
    content = redacted.text
    // 如果整段几乎只剩占位符，直接拒绝写入，避免存储无意义密钥条目。
    if (content.replace(/\[REDACTED:[^\]]+\]/gu, '').replace(/[\s\p{P}]+/gu, '').length < 4) {
      report.rejectedSensitive += 1
      return undefined
    }
  }
  content = clip(content, bank.policy.maxContentChars)
  const fingerprint = normalizeForFingerprint(content)
  if (fingerprint.length < 4) {
    report.skipped += 1
    return undefined
  }

  const vector = embedText(content)
  const existingExact = bank.notes.find(note => note.lifecycle !== 'expired' && noteFingerprint(note) === fingerprint)
  if (existingExact !== undefined) {
    // Mem0 NOOP/UPDATE：完全重复只补充证据与置信度，不新增笔记。
    const evidence: MemoryEvidence = {
      episodeId: episode.id,
      ...(candidate.sourceSeq !== undefined ? { seq: candidate.sourceSeq } : {}),
      at: now,
      quote: clip(content, 600),
      source: candidate.origin ?? 'context',
    }
    if (mergeEvidence(existingExact, evidence)) report.notesDeduped += 1
    existingExact.updatedAt = now
    existingExact.lastAccessedAt = Math.max(existingExact.lastAccessedAt, now)
    existingExact.confidence = clamp01(Math.max(existingExact.confidence, candidate.confidence ?? 0.7) + 0.02)
    existingExact.importance = clamp01(Math.max(existingExact.importance, candidate.importance ?? importanceForKind(candidate.kind)))
    if (existingExact.lifecycle === 'archived' && existingExact.supersededBy.length === 0) existingExact.lifecycle = 'warm'
    for (const seq of candidate.sourceSeqs ?? (candidate.sourceSeq !== undefined ? [candidate.sourceSeq] : [])) {
      if (!existingExact.sourceSeqs.includes(seq)) existingExact.sourceSeqs.push(seq)
    }
    if (!episode.noteIds.includes(existingExact.id)) episode.noteIds.push(existingExact.id)
    return existingExact
  }

  const neighbors = findTopSimilar(bank, vector, undefined, Math.max(bank.policy.maxLinksPerNote, 12))
  const nearDuplicate = neighbors.find(item => item.similarity >= 0.94 && item.note.kind === candidate.kind && item.note.network !== 'opinion')
  if (nearDuplicate !== undefined) {
    const note = nearDuplicate.note
    const evidence: MemoryEvidence = {
      episodeId: episode.id,
      ...(candidate.sourceSeq !== undefined ? { seq: candidate.sourceSeq } : {}),
      at: now,
      quote: clip(content, 600),
      source: candidate.origin ?? 'context',
    }
    if (mergeEvidence(note, evidence)) report.notesDeduped += 1
    note.confidence = clamp01(Math.max(note.confidence, candidate.confidence ?? 0.7) + 0.015)
    note.updatedAt = now
    note.lastAccessedAt = Math.max(note.lastAccessedAt, now)
    for (const tag of candidate.tags ?? []) if (!note.tags.includes(tag) && note.tags.length < 12) note.tags.push(tag)
    if (!episode.noteIds.includes(note.id)) episode.noteIds.push(note.id)
    return note
  }

  const kind = candidate.kind
  const network = candidate.network ?? networkForKind(kind)
  const keywords = extractKeywords(content)
  const entities = extractEntities(content)
  const attributes = candidate.attributes ?? {}
  const tags = [...new Set([...tagsForKind(kind, network, content, attributes), ...(candidate.tags ?? [])])].slice(0, 12)
  const id = `mn_${sha1(`${bank.bankId}:${fingerprint}:${now}`).slice(0, 12)}`
  const note: MemoryNote = {
    id,
    bankId: bank.bankId,
    network,
    kind,
    content,
    summary: clip(content, 180),
    keywords,
    tags,
    context: candidate.context ?? buildNoteContext(kind, network, entities, keywords),
    createdAt: now,
    updatedAt: now,
    mentionedAt: now,
    validFrom: now,
    lastAccessedAt: now,
    accessCount: 0,
    importance: clamp01(candidate.importance ?? importanceForKind(kind)),
    confidence: clamp01(candidate.confidence ?? 0.72),
    pinned: candidate.pinned === true || kind === 'goal' && /必须|never|严禁/iu.test(content),
    lifecycle: 'active',
    origin: candidate.origin ?? 'context',
    sourceSessionHash: sessionHash,
    sourceSeqs: [...new Set(candidate.sourceSeqs ?? (candidate.sourceSeq !== undefined ? [candidate.sourceSeq] : []))],
    entities,
    links: [],
    evidence: [{
      episodeId: episode.id,
      ...(candidate.sourceSeq !== undefined ? { seq: candidate.sourceSeq } : {}),
      at: now,
      quote: clip(content, 600),
      source: candidate.origin ?? 'context',
    }],
    supersedes: [],
    supersededBy: [],
    evolutions: 0,
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
  }
  bank.notes.push(note)
  episode.noteIds.push(note.id)
  report.notesAdded += 1

  // Graphiti 非破坏性边失效：旧事实保留但关闭有效窗口，新事实记录 supersedes。
  for (const item of neighbors) {
    if (item.note.lifecycle === 'expired' || item.note.supersededBy.length > 0) continue
    if (isContradiction(item.note, content, item.similarity, kind)) {
      invalidateNote(item.note, note, now)
      report.notesInvalidated += 1
    }
  }

  // A-MEM 链接生成：语义相似度为种子，再补充实体、时间邻近与因果链接。
  const linkTargets = neighbors.filter(item => item.note.lifecycle !== 'expired' && item.note.id !== note.id && item.note.supersededBy.length === 0).slice(0, bank.policy.maxLinksPerNote)
  for (const item of linkTargets) {
    if (item.similarity >= 0.2) {
      addLink(note, { to: item.note.id, type: 'semantic', weight: round(item.similarity, 3), createdAt: now, reason: 'embedding-cosine' })
      addReciprocalLink(bank, note, item.note.id, 'semantic', item.similarity, 'embedding-cosine', now)
    }
    const sharedEntities = entities.filter(entity => item.note.entities.includes(entity))
    if (sharedEntities.length > 0) {
      const weight = clamp01(0.55 + 0.1 * sharedEntities.length)
      addLink(note, { to: item.note.id, type: 'entity', weight: round(weight, 3), createdAt: now, reason: `shared:${sharedEntities.slice(0, 3).join(',')}` })
      addReciprocalLink(bank, note, item.note.id, 'entity', weight, 'shared-entity', now)
    }
    if (Math.abs(item.note.createdAt - now) <= 5 * 60 * 1000 && item.similarity >= 0.12) {
      addLink(note, { to: item.note.id, type: 'temporal', weight: 0.4, createdAt: now, reason: 'same-ingest-window' })
      addReciprocalLink(bank, note, item.note.id, 'temporal', 0.4, 'temporal-proximity', now)
    }
    const oldAttrPath = item.note.attributes?.path
    if (typeof oldAttrPath === 'string' && oldAttrPath === note.attributes?.path) {
      addLink(note, { to: item.note.id, type: 'causal', weight: 0.65, createdAt: now, reason: `same-artifact:${oldAttrPath}` })
    }
    // A-MEM memory evolution：新笔记触发相邻旧笔记的上下文/关键词/标签演化，原文保持不变。
    if (item.similarity >= 0.45 && item.note.network !== 'opinion' && item.note.evolutions < 24) {
      const evolvedKeywords = new Set([...item.note.keywords, ...keywords]).size
      const evolvedTags = new Set([...item.note.tags, ...tags]).size
      const nextContext = clip(`${item.note.context} · related:${keywords.slice(0, 2).join(',')}`, 320)
      if (evolvedKeywords > item.note.keywords.length || evolvedTags > item.note.tags.length || nextContext !== item.note.context) {
        item.note.keywords = [...new Set([...item.note.keywords, ...keywords])].slice(0, 10)
        item.note.tags = [...new Set([...item.note.tags, ...tags])].slice(0, 12)
        item.note.context = nextContext
        item.note.evolutions += 1
        item.note.updatedAt = now
        item.note.confidence = clamp01(item.note.confidence + 0.01)
        report.notesEvolved += 1
        report.notesUpdated += 1
      }
    }
  }
  return note
}

function candidatesFromSnapshot(snapshot: Snapshot, now: number): { text: string; candidates: RetainCandidate[] } {
  const analysis = buildContextIntelligence(snapshot, { now, maxItems: 1 })
  const ledger = analysis.memory.ledger
  const candidates: RetainCandidate[] = []
  const seen = new Set<string>()
  const push = (candidate: RetainCandidate): void => {
    const key = normalizeForFingerprint(candidate.content)
    if (key.length < 4 || seen.has(key)) return
    seen.add(key)
    candidates.push(candidate)
  }

  for (const goal of ledger.goals.slice(-6)) {
    push({ content: goal, kind: 'goal', importance: 0.86, pinned: true, origin: 'context' })
  }
  for (const decision of ledger.decisions.slice(-8)) {
    push({ content: decision, kind: 'decision', importance: 0.84, origin: 'context' })
  }
  for (const constraint of ledger.constraints.slice(-8)) {
    push({ content: constraint, kind: 'constraint', importance: 0.92, pinned: true, origin: 'context' })
  }
  for (const question of ledger.openQuestions.slice(-4)) {
    push({ content: question, kind: 'question', importance: 0.58, origin: 'context' })
  }
  for (const artifact of ledger.artifacts.slice(0, 12)) {
    push({
      content: `Artifact ${artifact.path} (${artifact.kind}, ${artifact.count}x, last seq ${artifact.lastSeq}${artifact.error ? ', error' : ''})`,
      kind: 'artifact',
      importance: artifact.error ? 0.7 : 0.6,
      tags: ['artifact'],
      attributes: { path: artifact.path, artifactKind: artifact.kind, lastSeq: artifact.lastSeq, error: artifact.error },
      origin: 'context',
    })
  }
  for (const error of ledger.openErrors.slice(-4)) {
    push({
      content: `Open error at seq ${error.seq}${error.tool ? ` in ${error.tool}` : ''}: ${error.preview}`,
      kind: 'error',
      importance: 0.78,
      tags: ['error'],
      ...(error.tool !== undefined ? { attributes: { tool: error.tool, seq: error.seq } } : { attributes: { seq: error.seq } }),
      origin: 'context',
    })
  }

  // 最近消息节点作为体验网络（experience）事实；避免把原始工具输出整段写入记忆库。
  const recent: SurfaceNode[] = [...(snapshot.nodes ?? [])].slice(-RECENT_INGEST_NODES)
  for (const node of recent) {
    if (candidates.length >= MAX_CANDIDATES_PER_INGEST) break
    const text = normalizeSpace(node.text ?? '')
    if (text.length < 8) continue
    if (node.cat === 'tool') {
      if (node.err !== true && !ERROR_RE.test(text)) continue
      push({
        content: `Tool ${node.tool ?? 'tool'} failed at seq ${node.seq}: ${clip(text, 320)}`,
        kind: 'error',
        importance: 0.76,
        sourceSeq: node.seq,
        ...(node.tool !== undefined ? { attributes: { tool: node.tool, seq: node.seq } } : {}),
        origin: 'context',
      })
      continue
    }
    if (node.cat === 'user') {
      const kind: MemoryNoteKind = CONSTRAINT_RE.test(text) ? 'constraint' : DECISION_RE.test(text) || /请|需要|希望|实现|修复|优化|支持/u.test(text) ? 'goal' : 'event'
      push({
        content: clip(text, 600),
        kind,
        network: kind === 'event' ? 'experience' : 'world',
        importance: kind === 'goal' || kind === 'constraint' ? 0.85 : 0.58,
        sourceSeq: node.seq,
        origin: 'context',
      })
      continue
    }
    if (node.cat === 'assistant') {
      if (text.length < 24) continue
      const kind: MemoryNoteKind = DECISION_RE.test(text) ? 'decision' : CONSTRAINT_RE.test(text) ? 'constraint' : QUESTION_RE.test(text) ? 'question' : 'event'
      push({
        content: clip(text, 600),
        kind,
        network: kind === 'event' ? 'experience' : undefined,
        importance: kind === 'decision' || kind === 'constraint' ? 0.78 : 0.5,
        sourceSeq: node.seq,
        origin: 'context',
      })
      continue
    }
  }

  const digest = [
    snapshot.lastUser ? `user: ${clip(snapshot.lastUser, 400)}` : '',
    ledger.goals.length > 0 ? `goals: ${ledger.goals.slice(-3).join(' | ')}` : '',
    ledger.decisions.length > 0 ? `decisions: ${ledger.decisions.slice(-3).join(' | ')}` : '',
    ledger.constraints.length > 0 ? `constraints: ${ledger.constraints.slice(-3).join(' | ')}` : '',
    ledger.openErrors.length > 0 ? `errors: ${ledger.openErrors.slice(-2).map(item => item.preview).join(' | ')}` : '',
  ].filter(Boolean).join('\n')
  return { text: digest || 'empty snapshot', candidates: candidates.slice(0, MAX_CANDIDATES_PER_INGEST) }
}

/** 从外部会话时间线快照摄取记忆。 */
export function ingestSnapshotIntoBank(bank: MemoryBankData, snapshot: Snapshot, sessionHash: string, now = Date.now()): MemoryRetainReport {
  const report = emptyReport()
  const extracted = candidatesFromSnapshot(snapshot, now)
  const episode = createEpisode(bank, sessionHash, extracted.text, 'context', now)
  report.episodesAdded += 1
  for (const candidate of extracted.candidates) {
    retainCandidate(bank, candidate, episode, sessionHash, now, report)
  }
  if (report.notesAdded + report.notesUpdated + report.notesDeduped + report.notesEvolved > 0) bank.updatedAt = now
  return report
}

function classifyManualKind(text: string, network?: MemoryNetwork): { kind: MemoryNoteKind; network: MemoryNetwork } {
  if (PREFERENCE_RE.test(text)) return { kind: 'preference', network: network ?? 'world' }
  if (CONSTRAINT_RE.test(text)) return { kind: 'constraint', network: network ?? 'world' }
  if (ERROR_RE.test(text)) return { kind: 'error', network: network ?? 'world' }
  if (QUESTION_RE.test(text)) return { kind: 'question', network: network ?? 'world' }
  if (DECISION_RE.test(text)) return { kind: 'decision', network: network ?? 'world' }
  if (/^(?:remember|记住|记下|remember that)[:：\s]/iu.test(text)) return { kind: 'fact', network: network ?? 'world' }
  return { kind: 'fact', network: network ?? 'world' }
}

/** 手动写入一段记忆文本；按行/句号拆分为最多 6 条粗粒度事实。 */
export function retainTextIntoBank(
  bank: MemoryBankData,
  input: { text: string; tags?: string[]; importance?: number; pinned?: boolean; network?: MemoryNetwork },
  sessionHash: string,
  now = Date.now(),
): MemoryRetainReport {
  const report = emptyReport()
  const clean = normalizeSpace(input.text.slice(0, 32_000))
  if (clean === '') {
    report.skipped += 1
    return report
  }
  const parts = clean
    .split(/\n+|(?<=[。！？!?；;])\s*/u)
    .map(part => normalizeSpace(part.replace(/^[-*•\d.)、]+\s*/u, '')))
    .filter(part => part.length >= 4 && !/^(?:remember|记住|请记住|记一下)[:：]?$/iu.test(part))
  const segments = (parts.length > 0 ? parts : [clean]).slice(0, 6)
  const episode = createEpisode(bank, sessionHash, clean, 'manual', now)
  report.episodesAdded += 1
  for (const segment of segments) {
    const classified = classifyManualKind(segment, input.network)
    retainCandidate(bank, {
      content: segment,
      kind: classified.kind,
      network: classified.network,
      importance: input.importance,
      pinned: input.pinned,
      tags: input.tags,
      origin: 'manual',
    }, episode, sessionHash, now, report)
  }
  if (report.notesAdded + report.notesUpdated + report.notesDeduped + report.notesEvolved > 0) bank.updatedAt = now
  return report
}

/** 构建 TokenMizer 风格恢复 checkpoint。 */
export function buildMemoryCheckpoint(bank: MemoryBankData, now = Date.now()): MemoryCheckpoint {
  const usable = bank.notes
    .filter(note => note.lifecycle !== 'expired' && note.supersededBy.length === 0)
    .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
  const pick = (kind: MemoryNoteKind, limit: number): MemoryNote[] => usable.filter(note => note.kind === kind).slice(0, limit)
  const goal = pick('goal', 1)[0]
  const decisions = pick('decision', 4).map(note => clip(note.summary, 100))
  const constraints = pick('constraint', 4).map(note => clip(note.summary, 100))
  const openTasks = [
    ...pick('task', 2).map(note => clip(note.summary, 90)),
    ...pick('question', 3).map(note => clip(note.summary, 90)),
  ].slice(0, 4)
  const openErrors = pick('error', 3).map(note => clip(note.summary, 90))
  const resolvedErrors = bank.notes
    .filter(note => note.kind === 'error' && (note.supersededBy.length > 0 || note.invalidAt !== undefined))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 2)
    .map(note => clip(note.summary, 80))
  const artifacts = pick('artifact', 6)
    .map(note => typeof note.attributes?.path === 'string' ? note.attributes.path : clip(note.summary, 80))
  const line = (label: string, values: readonly string[]): string => values.length === 0 ? '' : `${label}: ${values.join('; ')}`
  const resumeParts = [
    goal ? `Goal: ${clip(goal.summary, 120)}` : '',
    line('Decisions', decisions.slice(0, 2)),
    line('Constraints', constraints.slice(0, 2)),
    line('Open', openTasks.slice(0, 2)),
    line('Errors', openErrors.slice(0, 2)),
    line('Files', artifacts.slice(0, 3)),
  ].filter(part => part !== '')
  const resumeBlock = clip(resumeParts.join(' | ') || 'No durable memory yet.', 360)
  void now
  return {
    goal: goal !== undefined ? clip(goal.content, 240) : null,
    decisions,
    constraints,
    openTasks,
    resolvedErrors,
    openErrors,
    artifacts,
    resumeBlock,
  }
}

function bankCounts(bank: MemoryBankData): ContextMemoryBankStatus['counts'] {
  const counts = {
    notes: bank.notes.length,
    active: 0,
    warm: 0,
    archived: 0,
    expired: 0,
    pinned: 0,
    episodes: bank.episodes.length,
    links: 0,
    entities: 0,
    opinions: 0,
  }
  const entities = new Set<string>()
  for (const note of bank.notes) {
    counts[note.lifecycle] += 1
    if (note.pinned) counts.pinned += 1
    counts.links += note.links.length
    for (const entity of note.entities) entities.add(entity)
    if (note.network === 'opinion') counts.opinions += 1
  }
  counts.entities = entities.size
  return counts
}

export function buildMemoryBankStatus(bank: MemoryBankData, now = Date.now()): ContextMemoryBankStatus {
  const counts = bankCounts(bank)
  const networks: Record<MemoryNetwork, number> = { world: 0, experience: 0, observation: 0, opinion: 0 }
  const lifecycle: Record<MemoryLifecycle, number> = { active: 0, warm: 0, archived: 0, expired: 0 }
  const usable = bank.notes.filter(note => note.lifecycle !== 'expired')
  let freshnessSum = 0
  let confidenceSum = 0
  let stale = 0
  let linked = 0
  let tokenEstimate = 0
  for (const note of bank.notes) {
    networks[note.network] += 1
    lifecycle[note.lifecycle] += 1
    if (note.lifecycle === 'expired') continue
    const freshness = memoryFreshness(note, now, bank.policy)
    freshnessSum += freshness
    confidenceSum += note.confidence
    if ((note.lifecycle === 'active' || note.lifecycle === 'warm') && freshness < bank.policy.freshnessThreshold) stale += 1
    if (note.links.length > 0) linked += 1
    tokenEstimate += estimateMemoryTokens(note.content)
  }
  const usableCount = Math.max(1, usable.length)
  const freshness = usable.length === 0 ? 1 : round(freshnessSum / usableCount, 3)
  const avgConfidence = usable.length === 0 ? 1 : round(confidenceSum / usableCount, 3)
  const coherence = usable.length <= 1 ? 1 : round(linked / usable.length, 3)
  const activeWarm = counts.active + counts.warm
  const capacityUsagePct = round((activeWarm / Math.max(1, bank.policy.capacity)) * 100, 2)
  const staleRatio = activeWarm === 0 ? 0 : round(stale / activeWarm, 3)
  const capacityPenalty = capacityUsagePct > 80 ? ((capacityUsagePct - 80) / 20) * 0.22 : 0
  const score = round(clamp01(0.34 * freshness + 0.22 * avgConfidence + 0.22 * coherence + 0.22 * (1 - staleRatio) - capacityPenalty) * 100, 1)
  const grade: ContextMemoryBankStatus['health']['grade'] = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'fair' : 'poor'
  return {
    schemaVersion: MEMORY_BANK_SCHEMA_VERSION,
    engine: {
      name: 'metasteer-memory-bank',
      version: MEMORY_BANK_ENGINE_VERSION,
      scope: 'external-only',
      storage: 'plugin-state',
      promptInjection: false,
    },
    bankId: bank.bankId,
    sessionScoped: true,
    generatedAt: now,
    counts,
    networks,
    lifecycle,
    health: {
      score,
      grade,
      freshness,
      avgConfidence,
      coherence,
      capacityUsagePct,
      staleRatio,
    },
    governance: {
      decay: {
        etaHours: bank.policy.decayEtaHours,
        kappa: bank.policy.decayKappa,
        freshnessThreshold: bank.policy.freshnessThreshold,
        expireThreshold: bank.policy.expireThreshold,
      },
      capacity: bank.policy.capacity,
      activeCapacity: activeWarm,
      tokenEstimate,
      lastMaintenanceAt: bank.maintenance.lastMaintenanceAt ?? null,
      lastCompactionAt: bank.maintenance.lastCompactionAt ?? null,
      totalCompacted: bank.maintenance.totalCompacted,
      totalMerged: bank.maintenance.totalMerged,
      totalArchived: bank.maintenance.totalArchived,
      totalExpired: bank.maintenance.totalExpired,
    },
    policy: { ...bank.policy },
    checkpoint: buildMemoryCheckpoint(bank, now),
    capabilities: [
      'retain',
      'recall',
      'reflect',
      'peek',
      'drill',
      'compact',
      'forget',
      'checkpoint',
      'hybrid-4way-rrf-rerank',
      'bitemporal-invalidation',
      'zettelkasten-linking',
      'memory-evolution',
      'weibull-forgetting',
      'ground-truth-anchor',
      'guarded-compression',
    ],
    isolation: {
      externalOnly: true,
      dshUi: false,
      promptInjection: false,
      projectNamespace: 'metasteerMemoryBank',
      routeNamespace: '/api/metasteer-context/memory',
      storageRoot: 'plugin-state',
      conflictsWithOfficialContext: false,
    },
  }
}

interface TemporalQuery {
  from: number | null
  to: number | null
  label: string | null
}

function startOfDay(time: number): number {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function parseTemporalQuery(query: string, now: number): TemporalQuery {
  const normalized = query.normalize('NFKC')
  const iso = normalized.match(/(\d{4})[-/.年](\d{1,2})(?:[-/.月](\d{1,2}))?/u)
  if (iso !== null) {
    const year = Number(iso[1])
    const month = Number(iso[2])
    const day = iso[3] !== undefined ? Number(iso[3]) : undefined
    if (year >= 1970 && year <= 2200 && month >= 1 && month <= 12) {
      if (day !== undefined && day >= 1 && day <= 31) {
        const from = new Date(year, month - 1, day).getTime()
        return { from, to: from + 24 * MS_HOUR - 1, label: iso[0] }
      }
      const from = new Date(year, month - 1, 1).getTime()
      const to = new Date(year, month, 1).getTime() - 1
      return { from, to, label: iso[0] }
    }
  }
  const dayStart = startOfDay(now)
  if (/昨[天日]|yesterday/iu.test(normalized)) {
    return { from: dayStart - 24 * MS_HOUR, to: dayStart - 1, label: 'yesterday' }
  }
  if (/今[天日]|today/iu.test(normalized)) {
    return { from: dayStart, to: dayStart + 24 * MS_HOUR - 1, label: 'today' }
  }
  if (/本周|这周|this week/iu.test(normalized)) {
    const weekday = (new Date(now).getDay() + 6) % 7
    const from = dayStart - weekday * 24 * MS_HOUR
    return { from, to: from + 7 * 24 * MS_HOUR - 1, label: 'this week' }
  }
  if (/上周|last week/iu.test(normalized)) {
    const weekday = (new Date(now).getDay() + 6) % 7
    const to = dayStart - weekday * 24 * MS_HOUR - 1
    return { from: to - 7 * 24 * MS_HOUR + 1, to, label: 'last week' }
  }
  if (/本月|这个月|this month/iu.test(normalized)) {
    const date = new Date(now)
    const from = new Date(date.getFullYear(), date.getMonth(), 1).getTime()
    const to = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime() - 1
    return { from, to, label: 'this month' }
  }
  if (/上个月|last month/iu.test(normalized)) {
    const date = new Date(now)
    const from = new Date(date.getFullYear(), date.getMonth() - 1, 1).getTime()
    const to = new Date(date.getFullYear(), date.getMonth(), 1).getTime() - 1
    return { from, to, label: 'last month' }
  }
  return { from: null, to: null, label: null }
}

function noteView(note: MemoryNote, now: number, policy: MemoryBankPolicy): NoteView {
  const text = `${note.content}\n${note.summary}\n${note.keywords.join(' ')}\n${note.tags.join(' ')}\n${note.context}`
  const tokens = tokenizeContextText(text)
  return {
    note,
    tokens,
    tf: termFreq(tokens),
    length: Math.max(1, tokens.length),
    vec: embeddingForNote(note),
    freshness: memoryFreshness(note, now, policy),
    text,
  }
}

function termFreq(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>()
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
  return tf
}

function overlapsTemporalRange(note: MemoryNote, range: TemporalQuery, now: number): boolean {
  if (range.from === null || range.to === null) return true
  const start = note.validFrom ?? note.createdAt
  const end = note.validTo ?? (note.expiredAt ?? now)
  return start <= range.to && end >= range.from
}

interface RecallOptions {
  query?: string
  tokenBudget?: number
  limit?: number
  now?: number
  includeSuperseded?: boolean
  recordAccess?: boolean
}

interface RecallComputation {
  items: MemoryRecallItem[]
  totalCandidates: number
  totalNotes: number
  tokensUsed: number
  tokenBudget: number
  temporalRange: TemporalQuery
  query: string | null
  scoreMap: Map<string, { score: number; rrf: number; channels: string[]; freshness: number }>
  rankedIds: string[]
}

function itemOf(note: MemoryNote, now: number, policy: MemoryBankPolicy, extra: { score: number; rrfScore: number; channels: string[]; freshness: number; includeLinks?: boolean; contentMax?: number }): MemoryRecallItem {
  const item: MemoryRecallItem = {
    id: note.id,
    network: note.network,
    kind: note.kind,
    content: extra.contentMax !== undefined ? clip(note.content, extra.contentMax) : note.content,
    summary: note.summary,
    context: note.context,
    keywords: [...note.keywords],
    tags: [...note.tags],
    score: round(extra.score, 4),
    channels: extra.channels,
    rrfScore: round(extra.rrfScore, 6),
    importance: round(note.importance, 3),
    confidence: round(note.confidence, 3),
    freshness: round(extra.freshness, 4),
    lifecycle: note.lifecycle,
    pinned: note.pinned,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    ...(note.validFrom !== undefined ? { validFrom: note.validFrom } : {}),
    ...(note.validTo !== undefined ? { validTo: note.validTo } : {}),
    ...(note.invalidAt !== undefined ? { invalidAt: note.invalidAt } : {}),
    accessCount: note.accessCount,
    entities: [...note.entities],
    evidenceCount: note.evidence.length,
    source: note.origin,
    ...(extra.contentMax !== undefined && note.content.length > extra.contentMax ? { contentTruncated: true } : {}),
  }
  void now
  void policy
  if (extra.includeLinks === true) {
    item.links = note.links.map(link => ({
      to: link.to,
      type: link.type,
      weight: link.weight,
      ...(link.reason !== undefined ? { preview: link.reason } : {}),
    }))
  }
  return item
}

function computeRecall(bank: MemoryBankData, options: RecallOptions = {}): RecallComputation {
  const now = options.now ?? Date.now()
  const queryText = normalizeSpace(options.query ?? '')
  const tokenBudget = clamp(Math.floor(options.tokenBudget ?? DEFAULT_TOKEN_BUDGET), 48, MAX_TOKEN_BUDGET)
  const limit = clamp(Math.floor(options.limit ?? 12), 1, MAX_QUERY_ITEMS)
  const temporalRange = parseTemporalQuery(queryText, now)
  // 当前事实优先：被新事实取代的旧记录默认不参与召回，只用于审计或 reflect 的反证。
  const candidates = bank.notes.filter(note => note.lifecycle !== 'expired'
    && (options.includeSuperseded === true || note.supersededBy.length === 0))
  const views = candidates.map(note => noteView(note, now, bank.policy))
  const byId = new Map(views.map(view => [view.note.id, view]))
  const queryTokens = tokenizeContextText(queryText)
  const queryVec = queryTokens.length > 0 ? embedText(queryText) : new Float64Array(EMBED_DIMS)
  const channels: Record<'dense' | 'bm25' | 'graph' | 'temporal', RankedChannel> = {
    dense: { ids: [], scores: new Map() },
    bm25: { ids: [], scores: new Map() },
    graph: { ids: [], scores: new Map() },
    temporal: { ids: [], scores: new Map() },
  }
  const channelFor = new Map<string, Set<string>>()
  const touch = (channel: keyof typeof channels, id: string, score: number): void => {
    const target = channels[channel]
    target.scores.set(id, Math.max(target.scores.get(id) ?? 0, score))
    let set = channelFor.get(id)
    if (set === undefined) {
      set = new Set()
      channelFor.set(id, set)
    }
    set.add(channel)
  }

  const denseScores = new Map<string, number>()
  const lexicalScores = new Map<string, number>()
  if (queryTokens.length > 0 && views.length > 0) {
    // 1) Dense 语义通道（signed feature hashing 余弦相似度）。
    for (const view of views) {
      const similarity = Math.max(0, cosine(queryVec, view.vec))
      if (similarity > 0.01) denseScores.set(view.note.id, similarity)
    }
    const denseRanked = [...denseScores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 32)
    for (const [id, score] of denseRanked) {
      channels.dense.ids.push(id)
      touch('dense', id, score)
    }
    // 2) BM25 关键词通道。
    const df = new Map<string, number>()
    let totalLength = 0
    for (const view of views) {
      totalLength += view.length
      for (const term of view.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
    }
    const avgLength = totalLength / Math.max(1, views.length)
    const uniqueQuery = [...new Set(queryTokens)]
    const N = views.length
    for (const view of views) {
      let sum = 0
      for (const term of uniqueQuery) {
        const tfValue = view.tf.get(term) ?? 0
        if (tfValue === 0) continue
        const docFreq = df.get(term) ?? 0
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5))
        sum += idf * ((tfValue * 2.2) / (tfValue + 1.2 * (0.25 + 0.75 * (view.length / avgLength))))
      }
      if (sum > 0) lexicalScores.set(view.note.id, sum)
    }
    const lexicalRanked = [...lexicalScores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 32)
    const maxLexical = lexicalRanked[0]?.[1] ?? 1
    for (const [id, score] of lexicalRanked) {
      channels.bm25.ids.push(id)
      touch('bm25', id, score / maxLexical)
    }
    // 3) Graph 扩散激活通道：从双路种子出发沿 semantic/entity/temporal/causal 链接扩散两跳。
    const seedIds = new Set<string>([...channels.dense.ids.slice(0, 6), ...channels.bm25.ids.slice(0, 6)])
    const activation = new Map<string, number>()
    let frontier = new Map<string, number>()
    for (const id of seedIds) frontier.set(id, 1)
    for (let depth = 1; depth <= 2; depth++) {
      const next = new Map<string, number>()
      for (const [id, weight] of frontier) {
        const view = byId.get(id)
        if (view === undefined) continue
        for (const link of view.note.links) {
          if (!byId.has(link.to) || link.to === id) continue
          const propagated = weight * link.weight * Math.pow(0.55, depth)
          if (propagated < 0.02) continue
          const previous = activation.get(link.to) ?? 0
          if (propagated > previous) {
            activation.set(link.to, propagated)
            next.set(link.to, Math.max(next.get(link.to) ?? 0, propagated))
          }
        }
      }
      frontier = next
      if (frontier.size === 0) break
    }
    const graphRanked = [...activation.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 28)
    for (const [id, score] of graphRanked) {
      channels.graph.ids.push(id)
      touch('graph', id, score)
    }
  }

  // 4) Temporal 通道：显式日期做区间重叠过滤，否则按最近提及/访问时间排序。
  if (temporalRange.from !== null && temporalRange.to !== null) {
    const temporalRanked = views
      .filter(view => overlapsTemporalRange(view.note, temporalRange, now))
      .sort((a, b) => b.note.mentionedAt - a.note.mentionedAt)
      .slice(0, 32)
    for (const view of temporalRanked) {
      channels.temporal.ids.push(view.note.id)
      touch('temporal', view.note.id, 1)
    }
  } else if (queryText === '') {
    const recentRanked = [...views]
      .sort((a, b) => Number(b.note.pinned) - Number(a.note.pinned)
        || b.freshness * b.note.importance - a.freshness * a.note.importance
        || b.note.updatedAt - a.note.updatedAt)
      .slice(0, 48)
    for (const view of recentRanked) {
      channels.temporal.ids.push(view.note.id)
      touch('temporal', view.note.id, 0.5 + 0.5 * view.freshness)
    }
  } else {
    const recentRanked = [...views]
      .sort((a, b) => b.note.mentionedAt - a.note.mentionedAt)
      .slice(0, 16)
    for (const view of recentRanked) {
      channels.temporal.ids.push(view.note.id)
      touch('temporal', view.note.id, 0.4 + 0.6 * view.freshness)
    }
  }

  const rrf = new Map<string, number>()
  for (const channel of Object.values(channels)) {
    channel.ids.forEach((id, index) => {
      rrf.set(id, (rrf.get(id) ?? 0) + 1 / (RRF_K + index + 1))
    })
  }
  const maxRrf = 1 / (RRF_K + 1)
  const maxLexical = Math.max(1e-9, ...[...lexicalScores.values()])
  const scoreMap = new Map<string, { score: number; rrf: number; channels: string[]; freshness: number }>()
  const scored: Array<{ view: NoteView; score: number; rrf: number; channels: string[] }> = []
  for (const view of views) {
    const rrfValue = rrf.get(view.note.id) ?? 0
    const channelNames = [...(channelFor.get(view.note.id) ?? [])]
    if (channelNames.length === 0) continue
    const normRrf = clamp01(rrfValue / maxRrf)
    const dense = clamp01(denseScores.get(view.note.id) ?? 0)
    const lexical = clamp01((lexicalScores.get(view.note.id) ?? 0) / maxLexical)
    let score = 0.40 * normRrf
      + 0.11 * dense
      + 0.11 * lexical
      + 0.12 * view.note.importance
      + 0.10 * view.note.confidence
      + 0.16 * view.freshness
    if (view.note.pinned) score += 0.08
    if (view.note.lifecycle === 'archived') score -= 0.12
    else if (view.note.lifecycle === 'warm') score -= 0.03
    if (view.note.network === 'opinion') score -= 0.02
    if (view.note.network === 'observation') score += 0.02
    score = clamp01(score)
    scoreMap.set(view.note.id, { score, rrf: rrfValue, channels: channelNames, freshness: view.freshness })
    scored.push({ view, score, rrf: rrfValue, channels: channelNames })
  }
  scored.sort((a, b) => b.score - a.score
    || b.rrf - a.rrf
    || Number(b.view.note.pinned) - Number(a.view.note.pinned)
    || b.view.note.updatedAt - a.view.note.updatedAt)
  const rankedIds = scored.map(item => item.view.note.id)
  const items: MemoryRecallItem[] = []
  let tokensUsed = 0
  for (const entry of scored) {
    if (items.length >= limit) break
    const item = itemOf(entry.view.note, now, bank.policy, {
      score: entry.score,
      rrfScore: entry.rrf,
      channels: entry.channels,
      freshness: entry.view.freshness,
    })
    const tokens = estimateMemoryTokens(`${item.content}\n${item.summary}`)
    if (tokensUsed + tokens > tokenBudget) {
      if (items.length === 0) {
        const available = Math.max(24, tokenBudget - 8)
        items.push(itemOf(entry.view.note, now, bank.policy, {
          score: entry.score,
          rrfScore: entry.rrf,
          channels: entry.channels,
          freshness: entry.view.freshness,
          contentMax: available * 2,
        }))
        tokensUsed += available
      }
      continue
    }
    items.push(item)
    tokensUsed += tokens
  }
  if (options.recordAccess !== false) {
    for (const item of items) {
      const note = bank.notes.find(entry => entry.id === item.id)
      if (note === undefined || note.lifecycle === 'expired') continue
      note.accessCount += 1
      note.lastAccessedAt = now
      if (note.lifecycle === 'archived' && note.supersededBy.length === 0) note.lifecycle = 'warm'
      else if (note.lifecycle === 'warm' && note.accessCount >= 3) note.lifecycle = 'active'
      note.updatedAt = Math.max(note.updatedAt, note.lastAccessedAt)
    }
  }
  return {
    items,
    totalCandidates: scored.length,
    totalNotes: bank.notes.length,
    tokensUsed,
    tokenBudget,
    temporalRange,
    query: queryText === '' ? null : clip(queryText, 200),
    scoreMap,
    rankedIds,
  }
}

/** 外部 recall：四路混合检索 + RRF + 重排 + 预算裁剪。 */
export function recallMemory(bank: MemoryBankData, options: RecallOptions = {}): MemoryRecallResult {
  const now = options.now ?? Date.now()
  const computed = computeRecall(bank, options)
  return {
    action: 'recall',
    bank: buildMemoryBankStatus(bank, now),
    query: computed.query,
    tokenBudget: computed.tokenBudget,
    tokensUsed: computed.tokensUsed,
    totalCandidates: computed.totalCandidates,
    totalNotes: computed.totalNotes,
    strategy: {
      name: 'hybrid-4way-rrf-rerank',
      channels: ['dense', 'bm25', 'graph', 'temporal'],
      fusion: 'reciprocal-rank-fusion',
      rerank: 'heuristic-cross-encoder',
      rrfK: RRF_K,
    },
    temporalRange: computed.temporalRange,
    checkpoint: buildMemoryCheckpoint(bank, now),
    items: computed.items,
    generatedAt: now,
  }
}

/** A-MEM 两步读取的第一步：只返回轻量元数据（content 截短），降低 token 消耗。 */
export function peekMemory(bank: MemoryBankData, query: string | undefined, now = Date.now(), limit = 12): { action: 'peek'; bank: ContextMemoryBankStatus; query: string | null; items: MemoryRecallItem[]; totalCandidates: number; generatedAt: number } {
  const computed = computeRecall(bank, { query, now, limit, recordAccess: false })
  return {
    action: 'peek',
    bank: buildMemoryBankStatus(bank, now),
    query: computed.query,
    items: computed.items.map(item => ({ ...item, content: clip(item.content, 140), contentTruncated: true })),
    totalCandidates: computed.totalCandidates,
    generatedAt: now,
  }
}

/** A-MEM 两步读取的第二步：返回完整笔记、证据、链接与一跳邻居预览。 */
export function drillMemory(bank: MemoryBankData, memoryId: string, now = Date.now()): MemoryDrillResult | undefined {
  const note = bank.notes.find(entry => entry.id === memoryId)
  if (note === undefined) return undefined
  note.accessCount += 1
  note.lastAccessedAt = now
  if (note.lifecycle === 'warm' && note.accessCount >= 3) note.lifecycle = 'active'
  const byId = new Map(bank.notes.map(entry => [entry.id, entry]))
  const links = note.links.map(link => {
    const target = byId.get(link.to)
    return {
      to: link.to,
      type: link.type,
      weight: link.weight,
      ...(target !== undefined ? { preview: clip(`${target.kind}: ${target.summary}`, 120) } : {}),
    }
  })
  const neighbors: MemoryRecallItem[] = note.links
    .map(link => byId.get(link.to))
    .filter((target): target is MemoryNote => target !== undefined && target.lifecycle !== 'expired')
    .slice(0, 8)
    .map(target => itemOf(target, now, bank.policy, {
      score: target.importance * target.confidence,
      rrfScore: 0,
      channels: ['graph'],
      freshness: memoryFreshness(target, now, bank.policy),
      includeLinks: false,
    }))
  return {
    action: 'drill',
    bank: buildMemoryBankStatus(bank, now),
    note: itemOf(note, now, bank.policy, {
      score: note.importance * note.confidence,
      rrfScore: 0,
      channels: ['drill'],
      freshness: memoryFreshness(note, now, bank.policy),
      includeLinks: true,
    }),
    evidence: [...note.evidence],
    links,
    neighbors,
    checkpoint: buildMemoryCheckpoint(bank, now),
    generatedAt: now,
  }
}

/** Hindsight reflect：基于召回证据形成/强化观点网络，支持行为配置（1-5）与偏置强度。 */
export function reflectMemory(
  bank: MemoryBankData,
  query: string,
  profileInput: Partial<MemoryReflectProfile> | undefined,
  sessionHash: string,
  now = Date.now(),
): MemoryReflectResult {
  const profile: MemoryReflectProfile = {
    skepticism: clamp(Math.round(profileInput?.skepticism ?? DEFAULT_REFLECT_PROFILE.skepticism), 1, 5),
    literalism: clamp(Math.round(profileInput?.literalism ?? DEFAULT_REFLECT_PROFILE.literalism), 1, 5),
    empathy: clamp(Math.round(profileInput?.empathy ?? DEFAULT_REFLECT_PROFILE.empathy), 1, 5),
    biasStrength: clamp(profileInput?.biasStrength ?? DEFAULT_REFLECT_PROFILE.biasStrength, 0, 1),
  }
  const cleanQuery = normalizeSpace(query)
  const recalled = recallMemory(bank, { query: cleanQuery, tokenBudget: 1_400, limit: 10, now })
  const items = recalled.items
  const queryTokens = new Set(tokenizeContextText(cleanQuery))
  const support = items.slice(0, 6)
  // 反证：已被取代但仍与查询相关的旧事实（Graphiti 时间线语义）。
  const contradictingNotes = bank.notes
    .filter(note => (note.invalidAt !== undefined || note.supersededBy.length > 0) && note.kind !== 'question')
    .map(note => ({ note, sim: cosine(embedText(cleanQuery), embeddingForNote(note)) }))
    .filter(entry => entry.sim >= 0.3)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 3)
    .map(entry => entry.note)
  const evidenceConfidence = items.length === 0
    ? 0.2
    : clamp01(items.reduce((sum, item, index) => sum + item.confidence * item.score * (1 / (1 + index * 0.35)), 0)
      / Math.max(0.2, items.reduce((sum, item, index) => sum + item.score * (1 / (1 + index * 0.35)), 0)))
  let confidence = clamp01(0.35 + 0.45 * evidenceConfidence + Math.min(0.12, items.length * 0.02))
  confidence -= (profile.skepticism - 3) * 0.07
  confidence += (profile.literalism - 3) * 0.025
  confidence -= contradictingNotes.length * 0.06
  if (profile.empathy >= 4) confidence += 0.015
  // biasStrength=0 时观点向 0.5 收缩，=1 时保留原始置信度。
  confidence = clamp01(0.5 + (confidence - 0.5) * (0.35 + 0.65 * profile.biasStrength))
  confidence = clamp(confidence, 0.05, 0.95)

  const topFacts = support.map(item => `${item.summary}${item.network === 'opinion' ? ' [prior-belief]' : ''}`)
  const tonePrefix = profile.skepticism >= 4
    ? 'Cautious assessment'
    : profile.empathy >= 4
      ? 'Context-aware assessment'
      : profile.literalism >= 4
        ? 'Evidence-grounded assessment'
        : 'Assessment'
  const goalItem = support.find(item => item.kind === 'goal')
  let statement: string
  if (items.length === 0) {
    statement = `${tonePrefix}: no stored evidence matches "${clip(cleanQuery, 120)}" yet.`
  } else {
    const evidenceText = topFacts.slice(0, profile.literalism >= 4 ? 4 : 3).join('; ')
    const goalText = profile.empathy >= 4 && goalItem !== undefined ? ` User goal considered: ${clip(goalItem.summary, 100)}.` : ''
    statement = `${tonePrefix} (confidence ${(confidence * 100).toFixed(0)}%): ${evidenceText}.${goalText}`
  }
  statement = clip(statement, 1200)

  // 观点网络：同一主题复用并做置信度强化/削弱。
  const statementVec = embedText(statement)
  const queryKey = sha1(cleanQuery.toLowerCase()).slice(0, 12)
  const existing = bank.notes.find(note => note.network === 'opinion'
    && note.supersededBy.length === 0
    && (note.attributes?.queryKey === queryKey || cosine(statementVec, embeddingForNote(note)) >= 0.62))
  let opinion: MemoryNote
  let reinforced = false
  if (existing !== undefined) {
    reinforced = true
    const delta = confidence - existing.confidence
    existing.confidence = clamp01(existing.confidence + 0.35 * delta)
    existing.content = statement
    existing.summary = clip(statement, 180)
    existing.context = `opinion · topics: ${[...queryTokens].slice(0, 4).join(', ')}`
    existing.updatedAt = now
    existing.lastAccessedAt = now
    existing.evolutions += 1
    existing.accessCount += 1
    existing.keywords = [...new Set([...existing.keywords, ...extractKeywords(cleanQuery)])].slice(0, 8)
    existing.tags = [...new Set([...existing.tags, 'opinion', 'reflect'])].slice(0, 10)
    existing.evidence.push({
      episodeId: `reflect_${sha1(`${existing.id}:${now}:${statement}`).slice(0, 10)}`,
      at: now,
      quote: clip(`reflect(${cleanQuery}): ${statement}`, 600),
      source: 'context',
    })
    if (existing.evidence.length > MAX_EVIDENCE_PER_NOTE) existing.evidence.splice(0, existing.evidence.length - MAX_EVIDENCE_PER_NOTE)
    if (existing.lifecycle === 'archived') existing.lifecycle = 'warm'
    opinion = existing
  } else {
    const episode = createEpisode(bank, sessionHash, `reflect: ${cleanQuery}\n${statement}`, 'context', now)
    opinion = {
      id: `mo_${sha1(`${bank.bankId}:opinion:${queryKey}:${now}`).slice(0, 12)}`,
      bankId: bank.bankId,
      network: 'opinion',
      kind: 'summary',
      content: statement,
      summary: clip(statement, 180),
      keywords: [...new Set([...extractKeywords(cleanQuery), ...extractKeywords(statement)])].slice(0, 8),
      tags: ['opinion', 'reflect', 'summary'],
      context: `opinion · topics: ${[...queryTokens].slice(0, 4).join(', ')}`,
      createdAt: now,
      updatedAt: now,
      mentionedAt: now,
      validFrom: now,
      lastAccessedAt: now,
      accessCount: 1,
      importance: 0.58,
      confidence,
      pinned: false,
      lifecycle: 'active',
      origin: 'context',
      sourceSessionHash: sessionHash,
      sourceSeqs: [],
      entities: extractEntities(statement),
      links: [],
      evidence: [{
        episodeId: episode.id,
        at: now,
        quote: clip(`reflect(${cleanQuery}): ${statement}`, 600),
        source: 'context',
      }],
      supersedes: [],
      supersededBy: [],
      evolutions: 0,
      attributes: { queryKey, reflectCount: 1, skepticism: profile.skepticism, literalism: profile.literalism, empathy: profile.empathy, biasStrength: profile.biasStrength },
    }
    bank.notes.push(opinion)
    episode.noteIds.push(opinion.id)
  }
  // 观点链接到支持证据，便于图检索与溯源。
  for (const item of support) {
    const sourceNote = bank.notes.find(note => note.id === item.id)
    if (sourceNote === undefined) continue
    addLink(opinion, { to: item.id, type: item.network === 'world' ? 'entity' : 'semantic', weight: round(clamp01(item.score), 3), createdAt: now, reason: 'reflect-support' })
    addReciprocalLink(bank, opinion, item.id, 'semantic', 0.35, 'opinion-evidence', now)
    if (sourceNote.network !== 'opinion') {
      // 仅补充观点关联，不改原始事实内容。
      sourceNote.updatedAt = Math.max(sourceNote.updatedAt, now)
    }
  }
  for (const oldNote of contradictingNotes) {
    addLink(opinion, { to: oldNote.id, type: 'causal', weight: 0.5, createdAt: now, reason: 'reflect-contradiction' })
  }
  bank.updatedAt = now
  return {
    action: 'reflect',
    bank: buildMemoryBankStatus(bank, now),
    query: cleanQuery,
    statement,
    confidence: round(confidence, 3),
    profile,
    opinionId: opinion.id,
    reinforced,
    supporting: support.map(item => item.summary),
    contradicting: contradictingNotes.map(note => note.summary),
    items,
    checkpoint: buildMemoryCheckpoint(bank, now),
    generatedAt: now,
  }
}

function lifecycleCounts(bank: MemoryBankData): MemoryCompactionReport['before'] {
  const counts = { active: 0, warm: 0, archived: 0, expired: 0, tokens: 0 }
  for (const note of bank.notes) {
    counts[note.lifecycle] += 1
    if (note.lifecycle === 'active' || note.lifecycle === 'warm') counts.tokens += estimateMemoryTokens(note.content)
  }
  return counts
}

/** 判断是否应触发自动维护/压缩（容量压力、陈旧压力或显式 force）。 */
export function shouldAutoCompact(bank: MemoryBankData, now = Date.now(), force = false): { triggered: boolean; reason: string } {
  const activeWarm = bank.notes.filter(note => note.lifecycle === 'active' || note.lifecycle === 'warm')
  const last = bank.maintenance.lastMaintenanceAt
  if (!force && last !== undefined && now - last < bank.policy.maintenanceIntervalMs) {
    return { triggered: false, reason: 'recently-maintained' }
  }
  const capacityThreshold = Math.max(bank.policy.autoCompactMinNotes, Math.floor(bank.policy.capacity * bank.policy.autoCompactRatio))
  if (activeWarm.length >= capacityThreshold) return { triggered: true, reason: 'capacity-pressure' }
  const stale = activeWarm.filter(note => !note.pinned && memoryFreshness(note, now, bank.policy) < bank.policy.freshnessThreshold).length
  const staleRatio = activeWarm.length === 0 ? 0 : stale / activeWarm.length
  if (activeWarm.length >= 20 && staleRatio >= 0.35) return { triggered: true, reason: 'stale-pressure' }
  if (force) return { triggered: true, reason: 'forced' }
  return { triggered: false, reason: 'below-threshold' }
}

interface DuplicateCluster {
  survivor: MemoryNote
  duplicates: MemoryNote[]
  similarity: number
}

function mergeNotesInto(survivor: MemoryNote, duplicate: MemoryNote, now: number): void {
  survivor.importance = Math.max(survivor.importance, duplicate.importance)
  survivor.confidence = clamp01(Math.max(survivor.confidence, duplicate.confidence) + 0.01)
  survivor.accessCount += duplicate.accessCount
  survivor.lastAccessedAt = Math.max(survivor.lastAccessedAt, duplicate.lastAccessedAt)
  survivor.createdAt = Math.min(survivor.createdAt, duplicate.createdAt)
  survivor.updatedAt = now
  survivor.keywords = [...new Set([...survivor.keywords, ...duplicate.keywords])].slice(0, 10)
  survivor.tags = [...new Set([...survivor.tags, ...duplicate.tags])].slice(0, 12)
  survivor.entities = [...new Set([...survivor.entities, ...duplicate.entities])].slice(0, 12)
  for (const seq of duplicate.sourceSeqs) if (!survivor.sourceSeqs.includes(seq)) survivor.sourceSeqs.push(seq)
  for (const item of duplicate.evidence) mergeEvidence(survivor, item)
  for (const link of duplicate.links) {
    if (link.to === survivor.id) continue
    addLink(survivor, link)
  }
  if (!duplicate.supersededBy.includes(survivor.id)) duplicate.supersededBy.push(survivor.id)
  if (!survivor.supersedes.includes(duplicate.id)) survivor.supersedes.push(duplicate.id)
  duplicate.links.push({ to: survivor.id, type: 'semantic', weight: 0.9, createdAt: now, reason: 'merged-duplicate' })
  duplicate.lifecycle = 'archived'
  duplicate.updatedAt = now
  duplicate.invalidAt = duplicate.invalidAt ?? now
}

function findDuplicateClusters(bank: MemoryBankData): DuplicateCluster[] {
  const active = bank.notes.filter(note => (note.lifecycle === 'active' || note.lifecycle === 'warm') && note.supersededBy.length === 0 && note.network !== 'opinion')
  const clusters: DuplicateCluster[] = []
  const consumed = new Set<string>()
  // 1) 完全重复：按归一化指纹聚组。
  const exact = new Map<string, MemoryNote[]>()
  for (const note of active) {
    const key = `${note.kind}\u0000${noteFingerprint(note)}`
    const list = exact.get(key) ?? []
    list.push(note)
    exact.set(key, list)
  }
  for (const list of exact.values()) {
    if (list.length < 2) continue
    const sorted = [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || b.updatedAt - a.updatedAt)
    const survivor = sorted[0]!
    const duplicates = sorted.slice(1)
    clusters.push({ survivor, duplicates, similarity: 1 })
    consumed.add(survivor.id)
    for (const note of duplicates) consumed.add(note.id)
  }
  // 2) 近似重复：按关键词/实体分桶，限制桶内比较次数，避免 O(N^2) 抖动。
  const buckets = new Map<string, MemoryNote[]>()
  for (const note of active) {
    if (consumed.has(note.id)) continue
    const keys = [note.entities[0], note.keywords[0], note.keywords[1]].filter((key): key is string => typeof key === 'string' && key.length > 1)
    for (const key of new Set(keys)) {
      const bucketKey = `${note.kind}\u0000${key}`
      const list = buckets.get(bucketKey) ?? []
      list.push(note)
      buckets.set(bucketKey, list)
    }
  }
  for (const list of buckets.values()) {
    if (list.length < 2) continue
    const limited = list.slice(0, 80)
    for (let i = 0; i < limited.length; i++) {
      const left = limited[i]!
      if (consumed.has(left.id)) continue
      let best: { note: MemoryNote; sim: number } | undefined
      const leftVec = embeddingForNote(left)
      for (let j = i + 1; j < limited.length; j++) {
        const right = limited[j]!
        if (consumed.has(right.id) || right.lifecycle === 'expired') continue
        const similarity = cosine(leftVec, embeddingForNote(right))
        if (similarity >= 0.9 && (best === undefined || similarity > best.sim)) best = { note: right, sim: similarity }
      }
      if (best === undefined) continue
      const pair = [left, best.note].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || b.updatedAt - a.updatedAt)
      const survivor = pair[0]!
      const duplicate = pair[1]!
      clusters.push({ survivor, duplicates: [duplicate], similarity: best.sim })
      consumed.add(survivor.id)
      consumed.add(duplicate.id)
    }
  }
  return clusters
}

function consolidateObservations(bank: MemoryBankData, now: number): { created: number; updated: number } {
  const sources = bank.notes.filter(note => note.lifecycle === 'active' && note.network !== 'observation' && note.network !== 'opinion' && note.supersededBy.length === 0)
  const groups = new Map<string, MemoryNote[]>()
  for (const note of sources) {
    const keys = [
      ...note.entities.slice(0, 2).map(entity => `entity:${entity}`),
      ...note.tags.filter(tag => !['world', 'experience', 'goal', 'decision', 'constraint', 'event', 'fact', 'artifact'].includes(tag)).slice(0, 2).map(tag => `tag:${tag}`),
    ]
    for (const key of new Set(keys)) {
      const list = groups.get(key) ?? []
      list.push(note)
      groups.set(key, list)
    }
  }
  const rankedGroups = [...groups.entries()]
    .filter(([, notes]) => notes.length >= 3)
    .map(([key, notes]) => {
      const unique = new Map(notes.map(note => [note.id, note]))
      const items = [...unique.values()].sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt).slice(0, 6)
      return { key, items }
    })
    .sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key))
    .slice(0, 8)
  let created = 0
  let updated = 0
  for (const group of rankedGroups) {
    const existing = bank.notes.find(note => note.network === 'observation'
      && note.attributes?.groupKey === group.key
      && note.lifecycle !== 'expired'
      && note.supersededBy.length === 0)
    const memberIds = group.items.map(item => item.id)
    const content = `Consolidated observation for ${group.key.replace(/^(entity|tag):/u, '')}: ${group.items.map(item => clip(item.summary, 120)).join(' · ')}`
    const contentClipped = clip(content, 700)
    if (existing !== undefined) {
      if (existing.content === contentClipped && existing.keywords.length > 0) continue
      existing.content = contentClipped
      existing.summary = clip(contentClipped, 180)
      existing.updatedAt = now
      existing.updatedAt = now
      existing.confidence = clamp01(group.items.reduce((sum, item) => sum + item.confidence, 0) / group.items.length + 0.02)
      existing.keywords = [...new Set(group.items.flatMap(item => item.keywords))].slice(0, 10)
      existing.tags = [...new Set(['observation', 'summary', group.key.split(':')[0] ?? 'group'])].slice(0, 8)
      linkedObservation(bank, existing, memberIds, now)
      updated += 1
    } else {
      const id = `mo_obs_${sha1(`${bank.bankId}:${group.key}`).slice(0, 12)}`
      const observation: MemoryNote = {
        id,
        bankId: bank.bankId,
        network: 'observation',
        kind: 'summary',
        content: contentClipped,
        summary: clip(contentClipped, 180),
        keywords: [...new Set(group.items.flatMap(item => item.keywords))].slice(0, 10),
        tags: [...new Set(['observation', 'summary', group.key.split(':')[0] ?? 'group'])].slice(0, 8),
        context: `observation · group ${group.key} · ${group.items.length} facts`,
        createdAt: now,
        updatedAt: now,
        mentionedAt: now,
        validFrom: now,
        lastAccessedAt: now,
        accessCount: 0,
        importance: 0.62,
        confidence: clamp01(group.items.reduce((sum, item) => sum + item.confidence, 0) / group.items.length + 0.02),
        pinned: false,
        lifecycle: 'active',
        origin: 'consolidation',
        sourceSeqs: [...new Set(group.items.flatMap(item => item.sourceSeqs))].slice(0, 20),
        entities: [...new Set(group.items.flatMap(item => item.entities))].slice(0, 12),
        links: [],
        evidence: [],
        supersedes: [],
        supersededBy: [],
        evolutions: 0,
        attributes: { groupKey: group.key, memberCount: group.items.length, memberIds: memberIds.join(',') },
      }
      bank.notes.push(observation)
      linkedObservation(bank, observation, memberIds, now)
      created += 1
    }
  }
  return { created, updated }
}

function linkedObservation(bank: MemoryBankData, observation: MemoryNote, memberIds: readonly string[], now: number): void {
  for (const memberId of memberIds.slice(0, 8)) {
    addLink(observation, { to: memberId, type: 'semantic', weight: 0.7, createdAt: now, reason: 'observation-member' })
    addReciprocalLink(bank, observation, memberId, 'semantic', 0.3, 'member-observation', now)
  }
}

/** 维护/压缩：去重合并、观察合成、Weibull 归档与过期、容量裁剪。 */
export function compactMemoryBank(
  bank: MemoryBankData,
  options: { now?: number; force?: boolean; auto?: boolean; reason?: string } = {},
): MemoryCompactionReport {
  const now = options.now ?? Date.now()
  const started = performance.now()
  const before = lifecycleCounts(bank)
  const gate = shouldAutoCompact(bank, now, options.force === true)
  if (!gate.triggered) {
    return {
      triggered: false,
      reason: gate.reason,
      mergedDuplicates: 0,
      observationsCreated: 0,
      observationsUpdated: 0,
      archived: 0,
      expired: 0,
      capacityTrimmed: 0,
      autoCompacted: false,
      durationMs: round(performance.now() - started, 2),
      before,
      after: before,
    }
  }
  let mergedDuplicates = 0
  let archived = 0
  let expired = 0
  let capacityTrimmed = 0

  // 1) 去重合并（Mem0 风格更新 + Graphiti 非破坏性保留）。
  const clusters = findDuplicateClusters(bank)
  for (const cluster of clusters) {
    for (const duplicate of cluster.duplicates) {
      if (duplicate.id === cluster.survivor.id) continue
      mergeNotesInto(cluster.survivor, duplicate, now)
      mergedDuplicates += 1
    }
  }

  // 2) 观察网络合成（Hindsight observation）。
  const observations = consolidateObservations(bank, now)

  // 3) 衰减治理（SSGM）：先温层，再归档，最后在低新鲜度且非保护条件下过期。
  for (const note of bank.notes) {
    if (note.lifecycle === 'expired') continue
    const freshness = memoryFreshness(note, now, bank.policy)
    if (note.lifecycle === 'active' && freshness < bank.policy.freshnessThreshold && !note.pinned) {
      note.lifecycle = 'warm'
    } else if (note.lifecycle === 'warm' && freshness < bank.policy.freshnessThreshold && !note.pinned) {
      note.lifecycle = 'archived'
      archived += 1
    } else if (note.lifecycle === 'archived'
      && freshness < bank.policy.expireThreshold
      && !note.pinned
      && note.confidence < 0.8
      && note.importance < 0.85
      && now - note.updatedAt > bank.policy.decayEtaHours * MS_HOUR * 1.5) {
      note.lifecycle = 'expired'
      note.expiredAt = now
      expired += 1
    }
  }

  // 4) 容量上限：优先保留置顶、约束/目标/决策、高置信与高新鲜度条目。
  let activeWarm = bank.notes.filter(note => note.lifecycle === 'active' || note.lifecycle === 'warm')
  if (activeWarm.length > bank.policy.capacity) {
    const keepPriority = (note: MemoryNote): number => (note.pinned ? 10 : 0)
      + (note.kind === 'constraint' || note.kind === 'goal' ? 3 : note.kind === 'decision' ? 2 : 0)
      + note.importance * 2
      + note.confidence
      + memoryFreshness(note, now, bank.policy) * 2
    const ordered = [...activeWarm].sort((a, b) => keepPriority(b) - keepPriority(a) || b.updatedAt - a.updatedAt)
    for (const note of ordered.slice(bank.policy.capacity)) {
      if (note.pinned) continue
      note.lifecycle = 'archived'
      note.updatedAt = now
      archived += 1
      capacityTrimmed += 1
    }
    // 极端情况：活跃笔记仍超上限时，将已归档中最旧且置信度低者物理清除（episode 原文保留作锚点）。
    activeWarm = bank.notes.filter(note => note.lifecycle === 'active' || note.lifecycle === 'warm')
    if (activeWarm.length > bank.policy.capacity * 1.25) {
      const removable = bank.notes
        .filter(note => note.lifecycle === 'archived' && !note.pinned && note.confidence < 0.7)
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, bank.notes.length - bank.policy.capacity)
      const removeIds = new Set(removable.map(note => note.id))
      if (removeIds.size > 0) {
        bank.notes = bank.notes.filter(note => !removeIds.has(note.id))
        for (const note of bank.notes) note.links = note.links.filter(link => !removeIds.has(link.to))
        capacityTrimmed += removeIds.size
      }
    }
  }

  // 5) 清理悬空链接并维护计数。
  const validIds = new Set(bank.notes.map(note => note.id))
  for (const note of bank.notes) {
    note.links = note.links.filter(link => link.to !== note.id && validIds.has(link.to))
  }
  const maintenance = bank.maintenance
  maintenance.lastMaintenanceAt = now
  if (mergedDuplicates > 0 || observations.created > 0 || observations.updated > 0 || archived > 0 || expired > 0 || capacityTrimmed > 0) {
    maintenance.lastCompactionAt = now
    maintenance.totalCompacted += 1
  }
  maintenance.totalMerged += mergedDuplicates
  maintenance.totalArchived += archived
  maintenance.totalExpired += expired
  bank.updatedAt = now
  const after = lifecycleCounts(bank)
  return {
    triggered: true,
    reason: options.reason ?? gate.reason,
    mergedDuplicates,
    observationsCreated: observations.created,
    observationsUpdated: observations.updated,
    archived,
    expired,
    capacityTrimmed,
    autoCompacted: options.auto === true,
    durationMs: round(performance.now() - started, 2),
    before,
    after,
  }
}

export function forgetMemoryNote(bank: MemoryBankData, memoryId: string): { removed: boolean; linksCleaned: number } {
  const index = bank.notes.findIndex(note => note.id === memoryId)
  if (index < 0) return { removed: false, linksCleaned: 0 }
  const [removed] = bank.notes.splice(index, 1)
  if (removed === undefined) return { removed: false, linksCleaned: 0 }
  let linksCleaned = 0
  for (const note of bank.notes) {
    const before = note.links.length
    note.links = note.links.filter(link => link.to !== memoryId)
    linksCleaned += before - note.links.length
    if (note.supersedes.includes(memoryId)) note.supersedes = note.supersedes.filter(id => id !== memoryId)
    if (note.supersededBy.includes(memoryId)) note.supersededBy = note.supersededBy.filter(id => id !== memoryId)
  }
  for (const episode of bank.episodes) {
    episode.noteIds = episode.noteIds.filter(id => id !== memoryId)
  }
  bank.updatedAt = Date.now()
  return { removed: true, linksCleaned }
}

/** 为外部上下文智能引擎提供“受保护压缩”的附加建议（不触碰官方会话）。 */
export function buildMemoryCompressionAdvice(bank: MemoryBankData, now = Date.now()): { shouldCompact: boolean; reason: string; status: ContextMemoryBankStatus } {
  const gate = shouldAutoCompact(bank, now, false)
  return { shouldCompact: gate.triggered, reason: gate.reason, status: buildMemoryBankStatus(bank, now) }
}

export type { MemoryRetainResult, MemoryReflectResult }

