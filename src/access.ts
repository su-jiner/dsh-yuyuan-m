// 设备配对、会话令牌、CSRF 校验和限流状态机；只存摘要，不落明文令牌。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DeviceSnapshot, DeviceStore, StoredDevice } from './storage.js'

/** Stable error categories converted to deliberately terse HTTP responses. */
export class AccessError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
    this.name = 'AccessError'
  }
}

/** Resource and lifetime controls for device authentication. */
export interface AccessControllerOptions {
  readonly pairingTtlMs: number
  readonly deviceTtlMs: number
  readonly sessionTtlMs: number
  readonly maxDevices: number
  readonly maxSessions: number
  readonly rateLimitWindowMs: number
  readonly maxPairingAttempts: number
  readonly maxRateLimitKeys: number
  /** Native identity stored with newly paired device credentials. */
  readonly pairingInstanceId?: string
  /** Native response identity for older credentials without a stored binding. */
  readonly legacyInstanceId?: string
  readonly now?: () => number
}

function normalizeClientInstance(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  if (trimmed === '') return undefined
  const hex = trimmed.replace(/-/gu, '')
  return /^[a-f\d]{32}$/u.test(hex) ? hex : undefined
}

/** Values issued once after pairing; only digests survive the response. */
export interface PairingResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly deviceToken: string
  readonly deviceExpiresAt: number
  readonly sessionToken: string
  readonly csrfToken: string
  readonly sessionExpiresAt: number
}

/** Values issued after renewal with the persistent HttpOnly device Cookie. */
export interface RenewalResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly sessionToken: string
  readonly csrfToken: string
  readonly sessionExpiresAt: number
}

/** Authenticated Session identity retained only inside the gateway. */
export interface SessionAuthorization {
  readonly sessionKey: string
  readonly deviceId: string
  readonly expiresAt: number
}

/** Result of a persistent-device reachability check without opening a Session. */
export interface DeviceProbeResult {
  readonly nativeInstanceId?: string
  readonly deviceId: string
  readonly deviceExpiresAt: number
}

/** Why a short-lived Session ended; only device revocation is sent to clients. */
export type SessionEndReason = 'logout' | 'expired' | 'evicted' | 'revoked'

/** Safe device metadata returned by the loopback administration API. */
export interface DeviceSummary {
  readonly id: string
  readonly label: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly lastSeenAt: number
  readonly model?: string
  readonly platform?: string
  readonly revokedAt?: number
}

interface PairingWindow {
  readonly digest: Buffer
  readonly expiresAt: number
}

interface SessionRecord {
  readonly key: string
  readonly deviceId: string
  readonly csrfDigest: Buffer
  readonly createdAt: number
  readonly expiresAt: number
}

interface LimitBucket {
  count: number
  resetAt: number
}

/**
 * Fixed-window limiter whose attacker-controlled key table is itself bounded.
 * 每个请求都全量扫 Map 太浪费，这里把清理改成按窗口摊销：常规请求只碰目标桶，
 * 只有窗口到期或表满时才顺带清一遍过期项。
 */
export class BoundedRateLimiter {
  private readonly buckets = new Map<string, LimitBucket>()
  private nextSweepAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maximumKeys: number,
  ) {}

  private sweep(now: number): void {
    for (const [candidate, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(candidate)
    }
    // 下一次例行清理放在一个完整窗口之后；期间过期桶由 take() 原地重置。
    this.nextSweepAt = now + this.windowMs
  }

  /** Consume one attempt; unknown keys fail closed when the bounded table is full. */
  take(key: string, now: number): boolean {
    if (now >= this.nextSweepAt) this.sweep(now)

    const current = this.buckets.get(key)
    if (current === undefined || current.resetAt <= now) {
      if (current === undefined && this.buckets.size >= this.maximumKeys) {
        // 表满先强制清一次过期桶，避免旧窗口把新 key 误挡在门外。
        this.sweep(now)
        if (this.buckets.size >= this.maximumKeys) return false
      }
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs })
      return true
    }

    if (current.count >= this.limit) return false
    current.count += 1
    return true
  }

  /** Discard entries that no longer identify an eligible key in a trusted, finite key set. */
  retainKeys(eligible: ReadonlySet<string>): void {
    for (const key of this.buckets.keys()) {
      if (!eligible.has(key)) this.buckets.delete(key)
    }
  }

  /** Current table size, exposed for bounded-state assertions. */
  get size(): number {
    return this.buckets.size
  }
}

function opaqueToken(): string {
  return randomBytes(32).toString('base64url')
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function digestHex(value: string): string {
  return digest(value).toString('hex')
}

function matchesDigest(value: string, expected: Buffer): boolean {
  return timingSafeEqual(digest(value), expected)
}

function normalizeLabel(value: string | undefined): string {
  const label = (value ?? 'Mobile device').normalize('NFC').trim()
  if (label.length < 1 || label.length > 64 || /[\u0000-\u001f\u007f]/u.test(label)) {
    throw new AccessError(400, 'invalid_request')
  }
  return label
}

function normalizeOptionalMetadata(value: string | undefined, maximum: number): string | undefined {
  if (value === undefined) return undefined
  const normalized = value.normalize('NFC').trim()
  if (normalized.length < 1 || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new AccessError(400, 'invalid_request')
  }
  return normalized
}

function publicDevice(device: StoredDevice): DeviceSummary {
  return Object.freeze({
    id: device.id,
    label: device.label,
    createdAt: device.createdAt,
    expiresAt: device.expiresAt,
    lastSeenAt: device.lastSeenAt,
    ...(device.model === undefined ? {} : { model: device.model }),
    ...(device.platform === undefined ? {} : { platform: device.platform }),
    ...(device.revokedAt === undefined ? {} : { revokedAt: device.revokedAt }),
  })
}

/** Pairing, persistent-device, short-Session, revocation, and CSRF state machine. */
export class AccessController {
  private readonly now: () => number
  private readonly pairLimiter: BoundedRateLimiter
  private devices: StoredDevice[] = []
  private pairingWindow: PairingWindow | undefined
  private pairPending = false
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly sessionEndedListeners = new Set<(authorization: SessionAuthorization, reason: SessionEndReason) => void>()
  private mutation: Promise<void> = Promise.resolve()
  private initialized = false
  private closing = false
  private closeTask: Promise<void> | undefined

  constructor(private readonly store: DeviceStore, private readonly options: AccessControllerOptions) {
    this.now = options.now ?? Date.now
    this.pairLimiter = new BoundedRateLimiter(
      options.maxPairingAttempts,
      options.rateLimitWindowMs,
      options.maxRateLimitKeys,
    )
  }

  /** Load and validate digest-only durable state before accepting traffic. */
  async initialize(): Promise<void> {
    if (this.initialized || this.closing) throw new Error('access controller cannot be initialized again')
    const snapshot = await this.store.load()
    // Older releases retained revoked identities. Remove those tombstones on upgrade.
    const devices = snapshot.devices.filter(device => device.revokedAt === undefined)
    if (devices.length > this.options.maxDevices) throw new Error('device state exceeds configured maxDevices')
    if (devices.length !== snapshot.devices.length) await this.store.save(this.snapshot(devices))
    this.devices = devices
    this.initialized = true
  }

  private requireInitialized(): void {
    if (!this.initialized || this.closing) throw new Error('access controller is not available')
  }

  /**
   * Re-read the durable device snapshot so pairings written by another gateway
   * (LAN <-> remote <-> P2P share one device file) become visible without a restart.
   * Existing in-memory sessions stay valid; revoked/expired devices drop out.
   */
  async reloadDevices(): Promise<void> {
    if (!this.initialized || this.closing) return
    await this.exclusive(async () => {
      if (this.closing) return
      let snapshot: DeviceSnapshot
      try {
        snapshot = await this.store.load()
      } catch {
        return
      }
      const freshest = new Map<string, StoredDevice>()
      for (const device of this.devices) freshest.set(device.id, device)
      for (const device of snapshot.devices) {
        if (device.revokedAt !== undefined) continue
        const existing = freshest.get(device.id)
        if (existing === undefined || device.lastSeenAt >= existing.lastSeenAt) {
          freshest.set(device.id, device)
        }
      }
      const liveDeviceIds = new Set([...this.sessions.values()].map(session => session.deviceId))
      const next = [...snapshot.devices].filter(device => device.revokedAt === undefined)
      // 多网关会共享同一个设备文件，这里按 id 做一次 Set 去重；
      // 原来的 next.some() 在设备多时是 O(n²)，移动端弱网重连会频繁触发。
      const nextIds = new Set(next.map(device => device.id))
      for (const [id, device] of freshest) {
        if (!nextIds.has(id) && liveDeviceIds.has(id)) {
          next.push(device)
          nextIds.add(id)
        }
      }
      this.devices = next.slice(0, this.options.maxDevices)
    })
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const prior = this.mutation
    let release!: () => void
    this.mutation = new Promise<void>(resolve => { release = resolve })
    await prior
    try {
      return await operation()
    } finally {
      release()
    }
  }

  private snapshot(devices: readonly StoredDevice[]): DeviceSnapshot {
    return Object.freeze({ version: 2, devices: Object.freeze([...devices]) })
  }

  private nativeIdentity(device: StoredDevice): Pick<DeviceProbeResult, 'nativeInstanceId'> {
    const nativeInstanceId = device.nativeInstanceId ?? this.options.legacyInstanceId ?? this.options.pairingInstanceId
    return nativeInstanceId === undefined ? {} : { nativeInstanceId }
  }

  private emitSessionEnded(session: SessionRecord, reason: SessionEndReason): void {
    const authorization = Object.freeze({
      sessionKey: session.key,
      deviceId: session.deviceId,
      expiresAt: session.expiresAt,
    })
    for (const listener of this.sessionEndedListeners) listener(authorization, reason)
  }

  private removeSession(key: string, reason: SessionEndReason): void {
    const session = this.sessions.get(key)
    if (session === undefined) return
    this.sessions.delete(key)
    this.emitSessionEnded(session, reason)
  }

  private pruneSessions(now: number): void {
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.removeSession(key, 'expired')
    }
  }

  private createSession(device: StoredDevice, now: number): RenewalResult {
    this.pruneSessions(now)
    if (this.sessions.size >= this.options.maxSessions) {
      // 会话上限默认很小，线性找最早创建的一条即可，没必要为一次淘汰排序整个 Map。
      let oldest: SessionRecord | undefined
      for (const session of this.sessions.values()) {
        if (oldest === undefined || session.createdAt < oldest.createdAt) oldest = session
      }
      if (oldest !== undefined) this.removeSession(oldest.key, 'evicted')
    }
    const sessionToken = opaqueToken()
    const csrfToken = opaqueToken()
    const key = digestHex(sessionToken)
    const record: SessionRecord = Object.freeze({
      key,
      deviceId: device.id,
      csrfDigest: digest(csrfToken),
      createdAt: now,
      expiresAt: Math.min(now + this.options.sessionTtlMs, device.expiresAt),
    })
    this.sessions.set(key, record)
    return Object.freeze({
      ...this.nativeIdentity(device),
      deviceId: device.id,
      sessionToken,
      csrfToken,
      sessionExpiresAt: record.expiresAt,
    })
  }

  /** Open one short pairing window and return its one-time secret to a loopback caller only. */
  async openPairing(requestedTtlMs?: number): Promise<{ token: string; expiresAt: number }> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const ttl = requestedTtlMs ?? this.options.pairingTtlMs
      if (!Number.isSafeInteger(ttl) || ttl < 10_000 || ttl > this.options.pairingTtlMs) {
        throw new AccessError(400, 'invalid_request')
      }
      const token = opaqueToken()
      const expiresAt = this.now() + ttl
      this.pairingWindow = Object.freeze({ digest: digest(token), expiresAt })
      return Object.freeze({ token, expiresAt })
    })
  }

  /** Limit invalid guesses by peer without letting them consume a valid one-time secret's admission. */
  private rejectPairingAttempt(sourceKey: string, now: number): never {
    if (!this.pairLimiter.take(sourceKey, now)) throw new AccessError(429, 'rate_limited')
    // A wrong or already-used one-time pairing secret is not an expired session.
    // Keep the wire code distinct so the app can tell the user to generate a new
    // QR/key instead of silently retrying the same unusable credential forever.
    throw new AccessError(401, 'pairing_expired')
  }

  /** Consume the pairing window exactly once and persist only the device-token digest. */
  async pair(sourceKey: string, token: string, label?: string, model?: string, platform?: string, clientInstance?: string, pairingInstanceId?: string): Promise<PairingResult> {
    const effectivePairingInstanceId = pairingInstanceId ?? this.options.pairingInstanceId
    this.requireInitialized()
    const initialNow = this.now()
    const initialWindow = this.pairingWindow
    // Reject unknown guesses before the serialized mutation queue. A candidate
    // is checked again inside it because another pairing or opening can replace
    // the one-time window while this request waits.
    if (token.length > 512 || initialWindow === undefined || initialWindow.expiresAt <= initialNow
      || !matchesDigest(token, initialWindow.digest)) {
      this.rejectPairingAttempt(sourceKey, initialNow)
    }
    if (this.pairPending) throw new AccessError(429, 'rate_limited')
    this.pairPending = true
    try {
      return await this.exclusive(async () => {
        const now = this.now()
        const window = this.pairingWindow
        if (window === undefined || window.expiresAt <= now || !matchesDigest(token, window.digest)) {
          if (window !== undefined && window.expiresAt <= now) this.pairingWindow = undefined
          this.rejectPairingAttempt(sourceKey, now)
        }
        this.pairingWindow = undefined
        const active = this.devices.filter(device => device.revokedAt === undefined && device.expiresAt > now)
        const normalizedClient = normalizeClientInstance(clientInstance)
        // Re-pairing the same app install must update its existing credential
        // instead of stacking a second row for the same physical device.
        const previous = normalizedClient === undefined
          ? undefined
          : active.find(candidate => candidate.clientInstance === normalizedClient)
        if (previous === undefined && active.length >= this.options.maxDevices) throw new AccessError(409, 'device_limit')

        const deviceToken = opaqueToken()
        const normalizedModel = normalizeOptionalMetadata(model, 64)
        const normalizedPlatform = normalizeOptionalMetadata(platform, 16)
        const device: StoredDevice = previous === undefined
          ? Object.freeze({
            id: randomBytes(16).toString('hex'),
            label: normalizeLabel(label),
            tokenDigest: digestHex(deviceToken),
            createdAt: now,
            expiresAt: now + this.options.deviceTtlMs,
            lastSeenAt: now,
            ...(normalizedModel === undefined ? {} : { model: normalizedModel }),
            ...(normalizedPlatform === undefined ? {} : { platform: normalizedPlatform }),
            ...(normalizedClient === undefined ? {} : { clientInstance: normalizedClient }),
            ...(effectivePairingInstanceId === undefined ? {} : { nativeInstanceId: effectivePairingInstanceId }),
          })
          : Object.freeze({
            ...previous,
            label: normalizeLabel(label),
            tokenDigest: digestHex(deviceToken),
            lastSeenAt: now,
            expiresAt: now + this.options.deviceTtlMs,
            ...(normalizedModel === undefined ? {} : { model: normalizedModel }),
            ...(normalizedPlatform === undefined ? {} : { platform: normalizedPlatform }),
            ...(normalizedClient === undefined ? {} : { clientInstance: normalizedClient }),
            ...(effectivePairingInstanceId === undefined ? {} : { nativeInstanceId: effectivePairingInstanceId }),
          })
        const retained = this.devices.filter(candidate => candidate.revokedAt === undefined
          && candidate.expiresAt > now
          && (previous === undefined || candidate.id !== previous.id))
        const next = [...retained, device]
        await this.store.save(this.snapshot(next))
        this.devices = next
        const session = this.createSession(device, now)
        return Object.freeze({
          ...session,
          deviceToken,
          deviceExpiresAt: device.expiresAt,
        })
      })
    } finally {
      this.pairPending = false
    }
  }

  /**
   * Exchange a valid persistent device credential for a new short Session.
   *
   * Metadata reported by newer clients is merged here so paired devices created
   * before hardware reporting existed pick up their real name and model on the
   * next reconnect, without a re-pair.
   */
  async renew(deviceToken: string, metadata?: { readonly label?: string, readonly model?: string, readonly platform?: string }): Promise<RenewalResult> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const now = this.now()
      const device = this.requireDevice(deviceToken, now)
      const index = this.devices.indexOf(device)
      const label = metadata?.label === undefined ? undefined : normalizeLabel(metadata.label)
      const model = metadata?.model === undefined ? undefined : normalizeOptionalMetadata(metadata.model, 64)
      const platform = metadata?.platform === undefined ? undefined : normalizeOptionalMetadata(metadata.platform, 16)
      const updated: StoredDevice = Object.freeze({
        ...device,
        lastSeenAt: now,
        ...(label === undefined ? {} : { label }),
        ...(model === undefined ? {} : { model }),
        ...(platform === undefined ? {} : { platform }),
      })
      const next = [...this.devices]
      next[index] = updated
      await this.store.save(this.snapshot(next))
      this.devices = next
      return this.createSession(updated, now)
    })
  }

  /** Validate a persistent device credential without consuming a Session slot. */
  async probe(deviceToken: string): Promise<DeviceProbeResult> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const now = this.now()
      const device = this.requireDevice(deviceToken, now)
      const index = this.devices.indexOf(device)
      const updated: StoredDevice = Object.freeze({ ...device, lastSeenAt: now })
      const next = [...this.devices]
      next[index] = updated
      await this.store.save(this.snapshot(next))
      this.devices = next
      return Object.freeze({ ...this.nativeIdentity(device), deviceId: device.id, deviceExpiresAt: device.expiresAt })
    })
  }

  /** Validate a device credential without writing state or opening a Session. */
  authorizeDevice(deviceToken: string): DeviceProbeResult {
    this.requireInitialized()
    const device = this.requireDevice(deviceToken, this.now())
    return Object.freeze({ ...this.nativeIdentity(device), deviceId: device.id, deviceExpiresAt: device.expiresAt })
  }

  private requireDevice(deviceToken: string, now: number): StoredDevice {
    if (deviceToken.length > 512) throw new AccessError(401, 'device_unknown')
    const tokenDigest = digest(deviceToken)
    const device = this.devices.find(candidate => timingSafeEqual(Buffer.from(candidate.tokenDigest, 'hex'), tokenDigest))
    // A device token that is not in the persisted device list is terminal for
    // auto-renewal: retrying the same token can never succeed. Keep it distinct
    // from a revoked/expired device so the app can clear the stale local session.
    if (device === undefined) throw new AccessError(401, 'device_unknown')
    if (device.revokedAt !== undefined) throw new AccessError(401, 'device_revoked')
    if (device.expiresAt <= now) throw new AccessError(401, 'device_expired')
    return device
  }

  /** Resolve a short Session Cookie without revealing whether device or Session failed. */
  authorizeSession(sessionToken: string): SessionAuthorization {
    this.requireInitialized()
    if (sessionToken.length > 512) throw new AccessError(401, 'authentication_failed')
    const now = this.now()
    this.pruneSessions(now)
    const key = digestHex(sessionToken)
    const session = this.sessions.get(key)
    const device = session === undefined ? undefined : this.devices.find(candidate => candidate.id === session.deviceId)
    if (session === undefined || device === undefined || device.revokedAt !== undefined || device.expiresAt <= now) {
      if (session !== undefined) this.removeSession(session.key, 'expired')
      throw new AccessError(401, 'authentication_failed')
    }
    return Object.freeze({ sessionKey: key, deviceId: session.deviceId, expiresAt: session.expiresAt })
  }

  /** Require the Session-bound anti-CSRF value for an authenticated mutation. */
  assertCsrf(authorization: SessionAuthorization, csrfToken: string | undefined): void {
    const session = this.sessions.get(authorization.sessionKey)
    if (session === undefined || csrfToken === undefined || csrfToken.length > 512
      || !matchesDigest(csrfToken, session.csrfDigest)) {
      throw new AccessError(403, 'forbidden')
    }
  }

  /** End one short Session and notify the gateway to abort its attached work. */
  logout(authorization: SessionAuthorization): void {
    this.removeSession(authorization.sessionKey, 'logout')
  }

  /** Durably delete the device, then end every Session owned by that device. */
  async revokeDevice(deviceId: string): Promise<boolean> {
    this.requireInitialized()
    return this.exclusive(async () => {
      const next = this.devices.filter(device => device.id !== deviceId)
      if (next.length === this.devices.length) return false
      await this.store.save(this.snapshot(next))
      this.devices = next
      for (const [key, session] of this.sessions) {
        if (session.deviceId === deviceId) this.removeSession(key, 'revoked')
      }
      return true
    })
  }

  /** Remove every persistent credential and terminate every active Session. */
  async resetDevices(): Promise<void> {
    this.requireInitialized()
    await this.exclusive(async () => {
      await this.store.save(this.snapshot([]))
      this.devices = []
      for (const key of [...this.sessions.keys()]) this.removeSession(key, 'revoked')
      this.pairingWindow = undefined
    })
  }

  /** Safe metadata for the loopback administration surface. */
  listDevices(): readonly DeviceSummary[] {
    this.requireInitialized()
    return Object.freeze(this.devices.map(publicDevice))
  }

  /** Pairing status without exposing the one-time secret. */
  pairingStatus(): { open: boolean; expiresAt?: number } {
    this.requireInitialized()
    const window = this.pairingWindow
    if (window === undefined || window.expiresAt <= this.now()) {
      this.pairingWindow = undefined
      return Object.freeze({ open: false })
    }
    return Object.freeze({ open: true, expiresAt: window.expiresAt })
  }

  /** Subscribe gateway resources to Session logout, expiry, eviction, and device revocation. */
  onSessionEnded(listener: (authorization: SessionAuthorization, reason: SessionEndReason) => void): () => void {
    this.sessionEndedListeners.add(listener)
    return () => { this.sessionEndedListeners.delete(listener) }
  }

  /** Stop new operations, drain durable mutations, then clear volatile credentials. */
  close(): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask
    this.closing = true
    this.closeTask = this.finishClose()
    return this.closeTask
  }

  private async finishClose(): Promise<void> {
    await this.mutation
    this.pairingWindow = undefined
    for (const key of [...this.sessions.keys()]) this.removeSession(key, 'expired')
    this.sessionEndedListeners.clear()
    this.initialized = false
  }

  /** Bounded volatile-state metrics for tests and local status. */
  metrics(): { sessions: number; rateLimitKeys: number } {
    return Object.freeze({ sessions: this.sessions.size, rateLimitKeys: this.pairLimiter.size })
  }
}
