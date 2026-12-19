// ==============================================================================
// Metasteer Host 插件 · 账号扫码登录与 Host 在线链路
// ------------------------------------------------------------------------------
// 该模块只负责“账号身份”和“Host 信令在线”，不替代原有局域网/远程配对。
// 设备授权采用 OAuth Device Grant 风格：Host 展示二维码，手机审批，
// Host 轮询一次性兑换用户令牌与 Host 令牌，然后连接 Host WebSocket。
// ==============================================================================
import {
  accountNetworkErrorCode,
  accountRequest,
  isTlsTrustError,
  probeAccountEndpoints,
  type AccountEndpointProbe,
  type AccountRequestInit,
} from './account-server.js'
import { bundledAccountServerUrls } from './bundled-server.js'
import { hostname } from 'node:os'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { dirname, join } from 'node:path'
import { WebSocket } from 'ws'
type WeriftPeerConnection = import('werift').RTCPeerConnection
import { restrictPrivateFile } from './private-file.js'

export interface MetasteerAccountUser {
  readonly id: string
  readonly email: string
  readonly displayName: string
  readonly role?: string
  readonly planId?: string
}

export interface MetasteerAccountHost {
  readonly id: string
  readonly instanceId?: string
  readonly name: string
  readonly status?: string
  readonly online?: boolean
  readonly platform?: string
  readonly version?: string
  readonly tokenMasked?: string
}

export interface MetasteerAccountState {
  readonly version: 1
  readonly serverUrl: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly accessExpiresAt: number
  readonly user: MetasteerAccountUser
  readonly host?: MetasteerAccountHost
  readonly hostToken?: string
  readonly wsUrl?: string
  readonly protocol?: string
  readonly iceServers?: readonly unknown[]
  readonly p2p?: unknown
  readonly savedAt: number
}

export interface MetasteerAccountStart {
  readonly serverUrl: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  readonly qrPayload: string
  readonly expiresAt: number
  readonly interval: number
}

export interface MetasteerAccountConnection {
  readonly online: boolean
  readonly sessions: number
  readonly relaySessions: number
}

export interface MetasteerAccountView {
  readonly status: 'disconnected' | 'pending' | 'connected' | 'expired'
  readonly user?: MetasteerAccountUser
  readonly host?: MetasteerAccountHost
  readonly hostOnline: boolean
  readonly p2p?: unknown
  readonly connection?: MetasteerAccountConnection
  readonly userCode?: string
  readonly verificationUri?: string
  readonly verificationUriComplete?: string
  readonly qrPayload?: string
  readonly expiresAt?: number
  readonly remainingMs?: number
  /** Built-in account service state; the actual origin stays internal to the Host. */
  readonly server?: {
    readonly phoneReachable: boolean
    readonly tlsTrusted: boolean
    readonly latencyMs?: number
  }
  /** Non-fatal condition the user should see (e.g. LAN-only server, transient network). */
  readonly warning?: 'server_local_only' | 'network_transient'
  readonly error?: string
}

interface DeviceStartResponse {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  readonly qrPayload?: string
  readonly expiresIn: number
  readonly interval?: number
}

interface DeviceTokenResponse {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresIn: number
  readonly user: MetasteerAccountUser
  readonly host?: MetasteerAccountHost
  readonly hostToken?: string
  readonly wsUrl?: string
  readonly protocol?: string
  readonly iceServers?: readonly unknown[]
  readonly p2p?: unknown
  readonly hostError?: string
}

interface PendingDevice {
  readonly serverUrl: string
  readonly phoneReachable: boolean
  readonly tlsTrusted: boolean
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  readonly qrPayload: string
  readonly expiresAt: number
  readonly interval: number
}

export class MetasteerAccountError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'MetasteerAccountError'
  }
}

/** One-time QR login plus durable account/Host credentials. */
export class MetasteerAccountManager {
  private state: MetasteerAccountState | undefined
  private pending: PendingDevice | undefined
  private link: MetasteerHostLink | undefined
  private refreshing: Promise<MetasteerAccountState | undefined> | undefined
  private readonly stateFile: string
  private readonly instanceId: string
  private readonly displayHostName: string
  private readonly platform: string
  private readonly version: string
  private readonly accountServerUrls: readonly string[]
  private lastProbe: AccountEndpointProbe | undefined
  private refreshTimer: NodeJS.Timeout | undefined
  private lastRefreshAttemptAt = 0
  private lastRefreshFailureAt = 0
  private closed = false

  private readonly localOrigin: string | undefined
  private readonly upstreamAuthenticatedUrl: string | (() => string | undefined) | undefined
  private readonly mobileGateway: (() => { readonly origin: string; readonly caFile: string } | undefined) | undefined
  private hostAccess: HostRemoteAccessStatus = DEFAULT_HOST_ACCESS

  constructor(options: {
    readonly stateFile: string
    readonly instanceId: string
    readonly hostName?: string
    readonly platform?: string
    readonly version?: string
    readonly localOrigin?: string
    readonly upstreamAuthenticatedUrl?: string | (() => string | undefined)
    readonly mobileGateway?: () => { readonly origin: string; readonly caFile: string } | undefined
    readonly serverUrl?: string
    readonly serverUrls?: readonly string[]
  }) {
    this.stateFile = options.stateFile
    this.instanceId = options.instanceId
    this.displayHostName = sanitizeHostName(options.hostName ?? hostname())
    this.platform = options.platform ?? process.platform
    this.version = options.version ?? '0.0.1'
    this.localOrigin = options.localOrigin
    this.upstreamAuthenticatedUrl = options.upstreamAuthenticatedUrl
    this.mobileGateway = options.mobileGateway
    const configured = options.serverUrls ?? (options.serverUrl === undefined ? undefined : [options.serverUrl])
    this.accountServerUrls = configured === undefined ? bundledAccountServerUrls() : configured
  }

  /** 远程访问开关变化时实时上报服务端，供客户端识别授权状态并拒绝/放行 P2P 会话。 */
  setRemoteAccess(status: HostRemoteAccessStatus): void {
    this.hostAccess = status
    this.link?.setHostAccess(status)
  }

  async initialize(): Promise<void> {
    this.closed = false
    this.state = await readAccountState(this.stateFile)
    if (this.state !== undefined) {
      const host = this.state.host
      if (host !== undefined && (host.version !== this.version || host.platform !== this.platform)) {
        this.state = {
          ...this.state,
          host: { ...host, version: this.version, platform: this.platform },
          savedAt: Date.now(),
        }
        await this.save(this.state).catch(() => undefined)
      }
      // Bring the Host link up immediately. Token refresh is a background
      // maintenance task and must never delay DSH's own startup/auth window.
      this.startLink()
      this.startRefreshMaintenance()
      void this.refreshIfExpiring().catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = undefined
    }
    this.link?.close()
    this.link = undefined
  }

  /**
   * Keep the Host account token fresh even when the settings panel is closed.
   * Tokens are short-lived; without this timer an idle Host would let the access
   * token expire and then fail its next refresh during a network hiccup.
   */
  private startRefreshMaintenance(): void {
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer)
    this.refreshTimer = setInterval(() => {
      if (this.closed || this.state === undefined) return
      void this.refreshIfExpiring().catch(() => undefined)
    }, 30_000)
    this.refreshTimer.unref?.()
  }

  /** Restart the link after a refresh that delivered a new Host token or WS URL. */
  private linkParametersChanged(previous: MetasteerAccountState, next: MetasteerAccountState): boolean {
    return previous.hostToken !== next.hostToken
      || previous.wsUrl !== next.wsUrl
      || previous.host?.id !== next.host?.id
  }

  /** Begin a QR login. The endpoint comes only from the encrypted package. */
  async start(): Promise<MetasteerAccountView> {
    const probes = await probeAccountEndpoints(this.stateFile, this.accountServerUrls, { force: true })
    const candidates = [...probes.filter(probe => probe.reachable), ...probes.filter(probe => !probe.reachable)]
    let serverUrl: string | undefined
    let chosen: AccountEndpointProbe | undefined
    let data: DeviceStartResponse | undefined
    let lastError: unknown
    for (const probe of candidates) {
      try {
        const normalized = normalizeServerUrl(probe.url)
        data = await requestJSON<DeviceStartResponse>(this.stateFile, normalized, '/api/v1/auth/device/start', {
          method: 'POST',
          body: JSON.stringify({
            clientName: 'DSH Host',
            platform: this.platform,
            version: this.version,
            instanceId: this.instanceId,
            hostName: this.displayHostName,
          }),
        })
        serverUrl = normalized
        chosen = probe
        break
      } catch (error) {
        lastError = error
        if (error instanceof MetasteerAccountError && error.status >= 400 && error.status < 500) throw error
      }
    }
    if (serverUrl === undefined || data === undefined || chosen === undefined) {
      if (lastError instanceof MetasteerAccountError) throw lastError
      const first = probes[0]
      throw new MetasteerAccountError(
        'network_error',
        first === undefined ? '没有配置账号服务端地址' : `无法连接账号服务端 ${first.url}`,
        0,
      )
    }
    this.lastProbe = chosen
    const expiresAt = Date.now() + Math.max(60, data.expiresIn) * 1000
    this.pending = {
      serverUrl,
      phoneReachable: chosen.phoneReachable,
      tlsTrusted: chosen.tlsTrusted !== false,
      deviceCode: data.deviceCode,
      userCode: data.userCode,
      verificationUri: data.verificationUri,
      verificationUriComplete: data.verificationUriComplete,
      qrPayload: data.qrPayload ?? data.verificationUriComplete,
      expiresAt,
      interval: Math.max(2, data.interval ?? 4),
    }
    // 直接返回可用视图：二维码首帧就能显示，不必等第一次轮询。
    return this.view('pending')
  }

  /** Poll after the phone approves. Returns pending until the code is approved. */
  async poll(): Promise<MetasteerAccountView> {
    const pending = this.pending
    if (pending === undefined) return this.view('disconnected')
    if (Date.now() >= pending.expiresAt) {
      // The server code lives for ten minutes. Rotating automatically keeps the
      // QR alive instead of dropping the user on a dead “expired” screen.
      try {
        await this.start()
        return this.view('pending')
      } catch {
        this.pending = undefined
        return this.view('expired', '二维码已过期，请重新生成')
      }
    }
    try {
      const data = await requestJSON<DeviceTokenResponse>(this.stateFile, pending.serverUrl, '/api/v1/auth/device/token', {
        method: 'POST',
        body: JSON.stringify({ deviceCode: pending.deviceCode }),
      })
      const state: MetasteerAccountState = {
        version: 1,
        serverUrl: pending.serverUrl,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        accessExpiresAt: Date.now() + Math.max(60, data.expiresIn) * 1000,
        user: normalizeUser(data.user),
        ...(data.host === undefined ? {} : { host: normalizeHost(data.host) }),
        ...(data.hostToken === undefined ? {} : { hostToken: data.hostToken }),
        ...(data.wsUrl === undefined ? {} : { wsUrl: data.wsUrl }),
        ...(data.protocol === undefined ? {} : { protocol: data.protocol }),
        ...(data.iceServers === undefined ? {} : { iceServers: data.iceServers }),
        ...(data.p2p === undefined ? {} : { p2p: data.p2p }),
        savedAt: Date.now(),
      }
      this.pending = undefined
      await this.save(state)
      this.startRefreshMaintenance()
      this.startLink()
      const view = this.view('connected')
      return data.hostError === undefined ? view : { ...view, error: data.hostError }
    } catch (error) {
      if (error instanceof MetasteerAccountError && error.code === 'authorization_pending') {
        return this.view('pending')
      }
      if (error instanceof MetasteerAccountError && error.code === 'slow_down') {
        return this.view('pending')
      }
      if (error instanceof MetasteerAccountError && error.code === 'access_denied') {
        this.pending = undefined
        return this.view('disconnected', '手机端拒绝了本次登录')
      }
      if (error instanceof MetasteerAccountError && error.code === 'expired_token') {
        this.pending = undefined
        return this.view('expired', '二维码已过期，请重新生成')
      }
      // A Wi-Fi hiccup must not destroy a QR the user is about to scan: keep
      // polling and surface a soft warning instead of throwing.
      if (error instanceof MetasteerAccountError && (error.code === 'network_error' || isTlsTrustError(error))) {
        return { ...this.view('pending'), warning: 'network_transient' }
      }
      throw error
    }
  }

  /** Live endpoint reachability, used by the account page’s “服务端” strip. */
  async serverStatus(): Promise<readonly AccountEndpointProbe[]> {
    const probes = await probeAccountEndpoints(this.stateFile, this.accountServerUrls, { force: true })
    if (this.pending !== undefined) {
      this.lastProbe = probes.find(probe => probe.url === this.pending?.serverUrl) ?? this.lastProbe
    }
    return probes
  }

  async status(): Promise<MetasteerAccountView> {
    if (this.state !== undefined) {
      await this.refreshIfExpiring().catch(() => undefined)
    }
    if (this.pending !== undefined && this.state === undefined) return this.view('pending')
    return this.view(this.state === undefined ? 'disconnected' : 'connected')
  }

  async logout(): Promise<MetasteerAccountView> {
    const state = this.state
    this.pending = undefined
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = undefined
    }
    this.link?.close()
    this.link = undefined
    this.state = undefined
    await rm(this.stateFile, { force: true }).catch(() => undefined)
    if (state !== undefined) {
      await requestJSON<unknown>(this.stateFile, state.serverUrl, '/api/v1/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: state.refreshToken }),
      }).catch(() => undefined)
    }
    return this.view('disconnected')
  }

  /** Abandon a QR login locally. The one-time code still expires on the server. */
  /** Abort the current QR grant locally and invalidate it on the server. */
  async cancel(): Promise<MetasteerAccountView> {
    const pending = this.pending
    this.pending = undefined
    if (pending !== undefined) {
      // Best-effort: the QR must stop working immediately, but a transient
      // network failure must not trap the user in the pending screen.
      await requestJSON<unknown>(this.stateFile, pending.serverUrl, '/api/v1/auth/device/cancel', {
        method: 'POST',
        body: JSON.stringify({ deviceCode: pending.deviceCode }),
      }).catch(() => undefined)
    }
    return this.view(this.state === undefined ? 'disconnected' : 'connected')
  }

  private view(status: MetasteerAccountView['status'], error?: string): MetasteerAccountView {
    const state = this.state
    if (state === undefined) {
      const pending = this.pending
      return {
        status,
        hostOnline: false,
        connection: { online: false, sessions: 0, relaySessions: 0 },
        ...(pending === undefined ? {} : {
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          verificationUriComplete: pending.verificationUriComplete,
          qrPayload: pending.qrPayload,
          expiresAt: pending.expiresAt,
          remainingMs: Math.max(0, pending.expiresAt - Date.now()),
          server: {
            phoneReachable: pending.phoneReachable,
            tlsTrusted: pending.tlsTrusted,
            ...(this.lastProbe?.latencyMs === undefined ? {} : { latencyMs: this.lastProbe.latencyMs }),
          },
          ...(pending.phoneReachable ? {} : { warning: 'server_local_only' as const }),
        }),
        ...(error === undefined ? {} : { error }),
      }
    }
    return {
      status,
      user: state.user,
      ...(state.host === undefined ? {} : { host: { ...state.host, online: this.link?.online() ?? false, status: this.link?.online() === true ? 'online' : 'offline' } }),
      hostOnline: this.link?.online() ?? false,
      connection: this.link?.stats() ?? { online: false, sessions: 0, relaySessions: 0 },
      ...(state.p2p === undefined ? {} : { p2p: state.p2p }),
      expiresAt: state.accessExpiresAt,
      remainingMs: Math.max(0, state.accessExpiresAt - Date.now()),
      ...(error === undefined ? {} : { error }),
    }
  }

  private startLink(): void {
    this.link?.close()
    const state = this.state
    if (state?.host === undefined || state.hostToken === undefined || state.wsUrl === undefined) {
      this.link = undefined
      return
    }
    this.link = new MetasteerHostLink({
      wsUrl: state.wsUrl,
      hostId: state.host.id,
      hostToken: state.hostToken,
      ...(state.iceServers === undefined ? {} : { iceServers: state.iceServers }),
      ...(this.localOrigin === undefined ? {} : { localOrigin: this.localOrigin }),
      ...(this.mobileGateway === undefined ? {} : { mobileGateway: this.mobileGateway }),
      remoteAccess: () => this.hostAccess,
      upstreamAuthenticatedUrl: () => (typeof this.upstreamAuthenticatedUrl === 'function' ? this.upstreamAuthenticatedUrl() : this.upstreamAuthenticatedUrl),
    })
    this.link.start()
  }

  private async refreshIfExpiring(): Promise<MetasteerAccountState | undefined> {
    const state = this.state
    if (state === undefined) return undefined
    // Refresh five minutes before expiry: a failed attempt still has time to
    // retry on the next timer tick before the access token truly expires.
    if (state.accessExpiresAt > Date.now() + 300_000) return state
    if (this.refreshing !== undefined) return this.refreshing
    const now = Date.now()
    // After a transient failure do not hammer the server from every status poll.
    if (this.lastRefreshFailureAt > 0 && now - this.lastRefreshFailureAt < 10_000) return state
    this.lastRefreshAttemptAt = now
    this.refreshing = (async () => {
      try {
        const data = await requestJSON<DeviceTokenResponse>(this.stateFile, state.serverUrl, '/api/v1/auth/refresh', {
          method: 'POST',
          body: JSON.stringify({ refreshToken: state.refreshToken }),
        })
        const next: MetasteerAccountState = {
          ...state,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          accessExpiresAt: Date.now() + Math.max(60, data.expiresIn) * 1000,
          user: normalizeUser(data.user),
          ...(data.host === undefined ? {} : { host: normalizeHost(data.host) }),
          ...(data.hostToken === undefined ? {} : { hostToken: data.hostToken }),
          ...(data.wsUrl === undefined ? {} : { wsUrl: data.wsUrl }),
          ...(data.protocol === undefined ? {} : { protocol: data.protocol }),
          ...(data.iceServers === undefined ? {} : { iceServers: data.iceServers }),
          ...(data.p2p === undefined ? {} : { p2p: data.p2p }),
          savedAt: Date.now(),
        }
        this.lastRefreshFailureAt = 0
        await this.save(next)
        // The server may rotate the Host token / wsUrl on refresh; reconnect
        // immediately so the P2P control channel stays authenticated.
        if (this.state !== undefined && this.state === next && this.linkParametersChanged(state, next)) {
          this.startLink()
        }
        return next
      } catch (error) {
        // Only an explicit server rejection means the refresh credential is
        // dead. Network outages, timeouts and TLS hiccups must keep the Host
        // logged in and its link reconnectable; otherwise going offline for a
        // moment permanently unbinds the account and kills external P2P access.
        const rejected = error instanceof MetasteerAccountError
          && error.status >= 400
          && error.status < 500
          && error.status !== 408
          && error.status !== 429
        if (!rejected) {
          this.lastRefreshFailureAt = Date.now()
          // Keep the existing state file and link intact; the next timer tick
          // (or the link's own reconnect) retries automatically.
          return state
        }
        this.state = undefined
        this.lastRefreshFailureAt = 0
        this.link?.close()
        this.link = undefined
        await rm(this.stateFile, { force: true }).catch(() => undefined)
        throw error
      } finally {
        this.refreshing = undefined
      }
    })()
    return this.refreshing
  }

  private async save(state: MetasteerAccountState): Promise<void> {
    this.state = state
    await mkdir(dirname(this.stateFile), { recursive: true, mode: 0o700 })
    const temp = join(dirname(this.stateFile), `.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`)
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await restrictPrivateFile(temp)
    await rename(temp, this.stateFile)
    await restrictPrivateFile(this.stateFile)
  }
}

/** Minimal Host WebSocket link: presence, heartbeat and reconnect. */
interface HostPeerSession {
  readonly id: string
  readonly pc: WeriftPeerConnection
  dc?: import('werift').RTCDataChannel
  localWs: WebSocket | undefined
  wsId: string | undefined
  wsPending: Record<string, unknown>[]
  pendingCandidates: unknown[]
  relay: boolean
  /** 对端声明 chunk-v1 后才对大帧分片，旧客户端保持原有裸帧行为。 */
  chunking: boolean
  outbox: Buffer[]
  outboxRunning: boolean
  chunkTransfer: { id: string; total: number; acked: number; wake: (() => void) | undefined } | undefined
  incomingChunks: Map<string, { total: number; parts: Array<Buffer | undefined>; received: number }>
  transferSeq: number
  closed: boolean
}

const RELAY_CHUNK_FEATURE = 'chunk-v1'
/** 单个分片原始字节数；外层两次 Base64 后仍明显低于服务端 8MiB 读取上限。 */
const RELAY_CHUNK_SIZE = 512 * 1024
/** 每个传输窗口允许的在途分片数，配合 ACK 为慢网络提供背压。 */
const RELAY_CHUNK_WINDOW = 8
const RELAY_CHUNK_ACK_TIMEOUT_MS = 30_000
const RELAY_CHUNK_MAX_TOTAL = 32768
const RELAY_CHUNK_MAX_INCOMING_TRANSFERS = 16

export interface HostRemoteAccessStatus {
  readonly authorized: boolean
  readonly ready: boolean
  readonly provider: string
}

const DEFAULT_HOST_ACCESS: HostRemoteAccessStatus = { authorized: false, ready: false, provider: '' }

interface HostLinkOptions {
  readonly wsUrl: string
  readonly hostId: string
  readonly hostToken: string
  readonly remoteAccess?: () => HostRemoteAccessStatus
  readonly iceServers?: readonly unknown[]
  readonly localOrigin?: string
  readonly upstreamAuthenticatedUrl?: string | (() => string | undefined)
  /**
   * 本机移动网关的 loopback 入口。P2P relay 收到 `/mobile-access/*` 时转发到这里，
   * 让手机在没有局域网、也没有 FRP 的情况下仍能走服务端 P2P 完成配对与 API 调用。
   */
  readonly mobileGateway?: () => { readonly origin: string; readonly caFile: string } | undefined
}

/** Minimal Host WebSocket link: presence, reconnect and WebRTC per-session bridge. */
export class MetasteerHostLink {
  private socket: WebSocket | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private reconnectTimer: NodeJS.Timeout | undefined
  private closed = false
  private isOnline = false
  private reconnectAttempt = 0
  private lastInboundAt = 0
  private readonly peers = new Map<string, HostPeerSession>()
  private upstreamCookie: string | undefined
  private upstreamCookieAt = 0
  private hostAccess: HostRemoteAccessStatus | undefined

  constructor(private readonly options: HostLinkOptions) {}

  /** 本地远程开关变化时立即推送 host.status；未连接时只记录，连上后自动补发。 */
  setHostAccess(status: HostRemoteAccessStatus): void {
    this.hostAccess = status
    this.sendHostStatus()
  }

  private sendHostStatus(): void {
    if (this.socket === undefined || this.socket.readyState !== WebSocket.OPEN) return
    const status = this.hostAccess ?? this.options.remoteAccess?.() ?? DEFAULT_HOST_ACCESS
    try {
      this.socket.send(JSON.stringify({
        type: 'host.status',
        remoteAuthorized: status.authorized === true,
        remoteReady: status.ready === true,
        remoteProvider: status.provider,
        at: new Date().toISOString(),
      }))
    } catch { /* reconnect will resend */ }
  }

  online(): boolean {
    return this.isOnline
  }

  /** Live presence plus per-session transport, without exposing peer identifiers. */
  stats(): MetasteerAccountConnection {
    let relaySessions = 0
    for (const peer of this.peers.values()) if (peer.relay) relaySessions += 1
    return { online: this.isOnline, sessions: this.peers.size, relaySessions }
  }

  start(): void {
    this.closed = false
    this.connect()
  }

  close(): void {
    this.closed = true
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.isOnline = false
    for (const peer of this.peers.values()) this.closePeer(peer)
    this.peers.clear()
    try { this.socket?.close(1000, 'host plugin closed') } catch {}
    this.socket = undefined
  }

  private connect(): void {
    if (this.closed) return
    const url = new URL(this.options.wsUrl)
    url.searchParams.set('hostId', this.options.hostId)
    const socket = new WebSocket(url, {
      headers: {
        authorization: `Bearer ${this.options.hostToken}`,
        'x-metasteer-host-id': this.options.hostId,
      },
      // Windows 上休眠唤醒、代理切换后容易出现半开连接；关闭压缩、限制握手时间，
      // 并让 ws 自动回复协议层 ping，避免误判心跳。
      handshakeTimeout: 15_000,
      perMessageDeflate: false,
      followRedirects: true,
      autoPong: true,
    })
    this.socket = socket
    socket.on('open', () => {
      this.isOnline = true
      this.reconnectAttempt = 0
      this.lastInboundAt = Date.now()
      this.sendHostStatus()
      if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
      this.heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return
        // 服务端可能回复协议层 pong，也可能是 JSON 消息；两种都刷新 lastInboundAt。
        // 连续 90 秒没有任何入站（3 个心跳周期）才判定半开连接，减少 Windows 网络抖动误断。
        if (Date.now() - this.lastInboundAt > 90_000) {
          try { socket.terminate() } catch { /* close handler reconnects */ }
          return
        }
        this.sendHostStatus()
        try { socket.send(JSON.stringify({ type: 'ping', at: new Date().toISOString() })) } catch { /* close handler reconnects */ }
      }, 30_000)
    })
    // ws 收到协议层 PONG 时不会触发 message 事件；Windows 休眠/网络切换后
    // 服务端通常只回 pong，之前漏监听会导致 70 秒后被自己主动断开，表现为总是离线。
    socket.on('pong', () => {
      this.lastInboundAt = Date.now()
    })
    socket.on('message', raw => {
      this.lastInboundAt = Date.now()
      let message: unknown
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (typeof message !== 'object' || message === null) return
      void this.onSignal(message as Record<string, unknown>)
    })
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      this.isOnline = false
      if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
      this.heartbeat = undefined
      for (const peer of this.peers.values()) this.closePeer(peer)
      this.peers.clear()
      if (this.socket === socket) this.socket = undefined
      try { socket.terminate() } catch { /* already closed */ }
      if (!this.closed && this.reconnectTimer === undefined) {
        // 指数退避 1s → 15s，带抖动，Windows 休眠唤醒或网络闪断后快速恢复且不会打爆服务端。
        const delay = Math.min(1000 * 2 ** Math.min(this.reconnectAttempt, 4), 15_000)
        this.reconnectAttempt += 1
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined
          this.connect()
        }, Math.round(delay * (0.85 + Math.random() * 0.3)))
      }
    }
    socket.on('close', finish)
    socket.on('error', finish)
    socket.on('unexpected-response', (_request, response) => {
      try { response.resume() } catch { /* ignore */ }
      finish()
    })
  }

  private signalQueue: Promise<void> = Promise.resolve()

  private onSignal(message: Record<string, unknown>): Promise<void> {
    // 逐帧串行处理：session.invite / relay(ws.open) / relay(ws.message) 必须保持到达顺序，
    // 同时不阻塞 WebSocket 读循环。
    const next = this.signalQueue.then(() => this.handleSignal(message)).catch(() => undefined)
    this.signalQueue = next
    return next
  }

  private async handleSignal(message: Record<string, unknown>): Promise<void> {
    const type = typeof message.type === 'string' ? message.type : ''
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
    if (sessionId === '') return
    if (type === 'session.invite' || type === 'offer' || type === 'candidate' || type === 'relay') {
      // Signaling can arrive slightly out of order; a placeholder keeps early ICE/relay frames.
      if (!this.peers.has(sessionId)) this.peers.set(sessionId, { id: sessionId, pc: undefined as unknown as WeriftPeerConnection, localWs: undefined, wsId: undefined, wsPending: [], pendingCandidates: [], relay: false, chunking: false, outbox: [], outboxRunning: false, chunkTransfer: undefined, incomingChunks: new Map(), transferSeq: 0, closed: false })
    }
    if (type === 'session.invite') return
    if (type === 'relay') {
      const peer = this.peers.get(sessionId)
      if (peer === undefined || typeof message.data !== 'string') return
      peer.relay = true
      let frame: unknown
      try { frame = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) } catch { return }
      if (typeof frame === 'object' && frame !== null) await this.handleFrame(peer, frame as Record<string, unknown>)
      return
    }
    if (type === 'offer') {
      await this.handleOffer(sessionId, message.sdp)
      return
    }
    if (type === 'candidate') {
      const peer = this.peers.get(sessionId)
      if (message.candidate === undefined) return
      if (peer === undefined) return
      if (peer.pc === undefined) {
        peer.pendingCandidates.push(message.candidate)
        return
      }
      await peer.pc.addIceCandidate(message.candidate as Parameters<WeriftPeerConnection['addIceCandidate']>[0]).catch(() => undefined)
      return
    }
    if (type === 'bye' || type === 'session.close') {
      const peer = this.peers.get(sessionId)
      if (peer !== undefined) { this.closePeer(peer); this.peers.delete(sessionId) }
      return
    }
  }

  private async handleOffer(sessionId: string, rawSdp: unknown): Promise<void> {
    const remote = parseOffer(rawSdp)
    if (remote === undefined) {
      this.send({ type: 'error', sessionId, message: 'invalid_offer' })
      return
    }
    const existing = this.peers.get(sessionId)
    const earlyCandidates = existing?.pendingCandidates ?? []
    if (existing !== undefined) { this.closePeer(existing); this.peers.delete(sessionId) }
    if (this.options.localOrigin === undefined) {
      this.send({ type: 'error', sessionId, message: 'local_origin_unconfigured' })
      return
    }
    let RTCPeerConnection: typeof import('werift').RTCPeerConnection
    try {
      ({ RTCPeerConnection } = await import('werift'))
    } catch {
      this.send({ type: 'error', sessionId, message: 'webrtc_runtime_missing' })
      return
    }
    const pc = new RTCPeerConnection({ iceServers: normalizeIceServers(this.options.iceServers) })
    const session: HostPeerSession = { id: sessionId, pc, localWs: undefined, wsId: undefined, wsPending: [], pendingCandidates: earlyCandidates, relay: false, chunking: false, outbox: [], outboxRunning: false, chunkTransfer: undefined, incomingChunks: new Map(), transferSeq: 0, closed: false }
    this.peers.set(sessionId, session)
    pc.onIceCandidate.subscribe(candidate => {
      if (candidate === undefined) return
      this.send({ type: 'candidate', sessionId, candidate: candidate.toJSON() })
    })
    pc.connectionStateChange.subscribe(state => {
      if (state === 'failed' || state === 'closed') {
        this.send({ type: 'error', sessionId, message: `webrtc_${state}` })
      }
    })
    const channel = pc.createDataChannel('metasteer', { ordered: true })
    this.attachDataChannel(session, channel)
    pc.onDataChannel.subscribe(remoteChannel => this.attachDataChannel(session, remoteChannel))
    try {
      await pc.setRemoteDescription(remote as Parameters<WeriftPeerConnection['setRemoteDescription']>[0])
      for (const candidate of session.pendingCandidates.splice(0)) {
        await pc.addIceCandidate(candidate as Parameters<WeriftPeerConnection['addIceCandidate']>[0]).catch(() => undefined)
      }
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      this.send({ type: 'answer', sessionId, sdp: { type: 'answer', sdp: answer.sdp } })
    } catch (error) {
      this.send({ type: 'error', sessionId, message: error instanceof Error ? error.message : 'offer_failed' })
      this.closePeer(session)
      this.peers.delete(sessionId)
    }
  }

  private attachDataChannel(session: HostPeerSession, channel: import('werift').RTCDataChannel): void {
    session.dc = channel
    session.relay = false
    channel.onopen = () => {
      this.send({ type: 'connected', sessionId: session.id })
    }
    channel.onMessage.subscribe(message => {
      const text = typeof message === 'string' ? message : message.toString('utf8')
      let value: unknown
      try { value = JSON.parse(text) } catch {
        this.sendData(session, { type: 'error', message: 'invalid_frame' })
        return
      }
      if (typeof value !== 'object' || value === null) return
      void this.handleFrame(session, value as Record<string, unknown>)
    })
    channel.onclose = () => {
      this.closePeer(session)
      this.peers.delete(session.id)
    }
  }

  private async handleFrame(session: HostPeerSession, frame: Record<string, unknown>): Promise<void> {
    const type = typeof frame.type === 'string' ? frame.type : ''
    if (type === 'hello') {
      session.chunking = true
      this.sendControl(session, { type: 'hello', features: [RELAY_CHUNK_FEATURE] })
      return
    }
    if (type === 'chunk.ack') { this.onChunkAck(session, frame); return }
    if (type === 'chunk') { this.onChunk(session, frame); return }
    if (type === 'ping') { this.sendControl(session, { type: 'pong', at: new Date().toISOString() }); return }
    // 不阻塞信令串行队列：HTTP 请求执行期间仍需及时处理 ping / chunk.ack / chunk。
    if (type === 'http.request') { void this.handleHttpFrame(session, frame); return }
    if (type === 'ws.open') { await this.handleWsOpen(session, frame); return }
    if (type === 'ws.message') {
      const id = typeof frame.id === 'string' ? frame.id : ''
      if (session.wsId !== id) {
        this.sendData(session, { type: 'error', message: 'ws_not_open' })
        return
      }
      if (session.localWs?.readyState === WebSocket.OPEN) {
        this.sendLocalWsFrame(session, frame)
      } else {
        // ws.open 可能仍在等待上游 cookie/握手；先缓存，等 local 'open' 后按序冲刷。
        if (session.wsPending.length < 64) session.wsPending.push(frame)
      }
      return
    }
    if (type === 'ws.close') {
      const id = typeof frame.id === 'string' ? frame.id : ''
      if (session.wsId !== id) return
      session.wsPending = []
      session.localWs?.close(1000, 'client closed')
      session.localWs = undefined
      session.wsId = undefined
    }
  }

  private remoteAccessBlocked(): boolean {
    const status = this.hostAccess ?? this.options.remoteAccess?.()
    return status !== undefined && status.authorized === false
  }

  private sendRemoteAccessBlocked(session: HostPeerSession, id: string): void {
    const payload = Buffer.from(JSON.stringify({
      ok: false,
      error: { code: 'remote_access_disabled', message: '电脑端未开启远程访问，请在电脑端打开远程开关后再连接' },
    }), 'utf8')
    this.sendData(session, {
      type: 'http.response', id, status: 403,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      bodyBase64: payload.toString('base64'),
    })
  }

  private async handleHttpFrame(session: HostPeerSession, frame: Record<string, unknown>): Promise<void> {
    const id = typeof frame.id === 'string' ? frame.id : ''
    const method = typeof frame.method === 'string' ? frame.method.toUpperCase() : 'GET'
    const path = typeof frame.path === 'string' ? frame.path : ''
    if (id === '' || path === '' || !path.startsWith('/') || path.startsWith('//')) {
      this.sendData(session, { type: 'http.response', id, status: 400, error: 'invalid_path' })
      return
    }
    const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
    if (!allowedMethods.has(method)) {
      this.sendData(session, { type: 'http.response', id, status: 405, error: 'method_not_allowed' })
      return
    }
    if (this.remoteAccessBlocked()) {
      this.sendRemoteAccessBlocked(session, id)
      return
    }
    if (path === '/mobile-access' || path.startsWith('/mobile-access/') || this.options.mobileGateway?.() !== undefined) {
      await this.handleMobileGatewayFrame(session, id, method, path, frame)
      return
    }
    const origin = this.options.localOrigin
    if (origin === undefined) {
      this.sendData(session, { type: 'http.response', id, status: 503, error: 'local_origin_unconfigured' })
      return
    }
    const headers = sanitizeRequestHeaders(frame.headers)
    const body = typeof frame.bodyBase64 === 'string' && frame.bodyBase64 !== ''
      ? Buffer.from(frame.bodyBase64, 'base64')
      : undefined
    const url = new URL(path, origin)
    if (url.origin !== origin) {
      this.sendData(session, { type: 'http.response', id, status: 400, error: 'invalid_origin' })
      return
    }
    try {
      let cookie = await this.getUpstreamCookie()
      let response = await this.fetchLocal(url, method, headers, body, cookie)
      if ((response.status === 401 || response.status === 403) && this.resolveUpstreamAuthenticatedUrl() !== undefined) {
        cookie = await this.getUpstreamCookie(true)
        response = await this.fetchLocal(url, method, headers, body, cookie)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      this.sendData(session, {
        type: 'http.response', id, status: response.status,
        headers: sanitizeResponseHeaders(response.headers),
        bodyBase64: buffer.toString('base64'),
      })
    } catch (error) {
      this.sendData(session, { type: 'http.response', id, status: 502, error: error instanceof Error ? error.message : 'proxy_failed' })
    }
  }

  private async fetchLocal(url: URL, method: string, headers: Record<string, string>, body: Buffer | undefined, cookie: string | undefined): Promise<Response> {
    const requestHeaders = new Headers(headers)
    if (cookie !== undefined) requestHeaders.set('cookie', cookie)
    return fetch(url, {
      method, headers: requestHeaders,
      ...(body === undefined ? {} : { body: body as unknown as BodyInit }),
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    })
  }

  /**
   * P2P 数据面：把手机发来的 HTTP 帧转给本机移动网关。
   *
   * 必须走网关而不是 DSH 的 loopback origin，因为网关负责原生会话、CSRF、设备撤销
   * 和 `/api` 上游鉴权；直接落到 DSH 会绕过这些检查，既不安全也不完整。
   * 证书只信任本机网关自己签发的 CA，不做 `rejectUnauthorized: false` 之类的降级。
   */
  private async handleMobileGatewayFrame(
    session: HostPeerSession,
    id: string,
    method: string,
    path: string,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const target = this.options.mobileGateway?.()
    if (target === undefined) {
      this.sendData(session, { type: 'http.response', id, status: 503, error: 'mobile_gateway_unavailable' })
      return
    }
    let ca: Buffer
    try {
      ca = await readFile(target.caFile)
    } catch {
      this.sendData(session, { type: 'http.response', id, status: 503, error: 'mobile_gateway_ca_unavailable' })
      return
    }
    const headers = sanitizeRequestHeaders(frame.headers)
    // iOS URLRequest 会把请求头规范成 "Cookie" / "Origin"；不能只读全小写 key。
    const cookie = readHeaderCaseInsensitive(frame.headers, 'cookie')
    if (cookie !== undefined && cookie.length <= 8192) headers.cookie = cookie
    // 网关强制同源校验；手机原来的 Origin 是局域网/FRP 入口，这里改写成 loopback 入口。
    headers.origin = target.origin
    // 桥接响应头会剥离 content-encoding；若继续透传手机的 gzip/br 协商，
    // loopback 网关会压缩 JSON，手机端会拿到裸 gzip 字节而解帧失败。
    // loopback 为同机跳转，强制 identity 既省压缩开销又保证字节原样可达。
    headers['accept-encoding'] = 'identity'
    const body = typeof frame.bodyBase64 === 'string' && frame.bodyBase64 !== ''
      ? Buffer.from(frame.bodyBase64, 'base64')
      : undefined
    if (body !== undefined) headers['content-length'] = String(body.byteLength)
    const url = new URL(path, target.origin)
    try {
      const response = await new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
        const request = httpsRequest(url, {
          method,
          headers,
          ca,
          rejectUnauthorized: true,
          timeout: 120_000,
        }, incoming => {
          const chunks: Buffer[] = []
          incoming.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
          })
          incoming.on('end', () => {
            const responseHeaders: Record<string, string> = {}
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (value === undefined) continue
              const lower = name.toLowerCase()
              if (['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie'].includes(lower)) continue
              responseHeaders[lower] = Array.isArray(value) ? value.join(', ') : value
            }
            resolve({ status: incoming.statusCode ?? 502, headers: responseHeaders, body: Buffer.concat(chunks) })
          })
        })
        request.on('timeout', () => request.destroy(new Error('mobile_gateway_timeout')))
        request.on('error', reject)
        if (body !== undefined && method !== 'HEAD') request.write(body)
        request.end()
      })
      this.sendData(session, {
        type: 'http.response', id, status: response.status,
        headers: response.headers,
        bodyBase64: response.body.toString('base64'),
      })
    } catch (error) {
      this.sendData(session, {
        type: 'http.response', id, status: 502,
        error: error instanceof Error ? error.message : 'mobile_gateway_failed',
      })
    }
  }

  private resolveUpstreamAuthenticatedUrl(): string | undefined {
    const source = this.options.upstreamAuthenticatedUrl
    return typeof source === 'function' ? source() : source
  }

  private async getUpstreamCookie(force = false): Promise<string | undefined> {
    const authUrl = this.resolveUpstreamAuthenticatedUrl()
    if (authUrl === undefined) return undefined
    if (!force && this.upstreamCookie !== undefined && Date.now() - this.upstreamCookieAt < 10 * 60_000) return this.upstreamCookie
    const response = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
    const headers = response.headers as unknown as { getSetCookie?: () => string[] }
    const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
    const raw = cookies[0] ?? response.headers.get('set-cookie') ?? ''
    const pair = raw.split(';', 1)[0]?.trim() ?? ''
    if (pair === '' || pair.length > 4096) return undefined
    this.upstreamCookie = pair
    this.upstreamCookieAt = Date.now()
    return pair
  }

  private async handleWsOpen(session: HostPeerSession, frame: Record<string, unknown>): Promise<void> {
    const id = typeof frame.id === 'string' ? frame.id : ''
    const path = typeof frame.path === 'string' ? frame.path : ''
    if (id === '' || path === '' || !path.startsWith('/') || path.startsWith('//')) {
      this.sendData(session, { type: 'ws.close', id, reason: 'invalid_path' })
      return
    }
    const gateway = this.options.mobileGateway?.()
    let url: URL
    let headers: Record<string, string>
    let ca: Buffer | undefined
    if (gateway !== undefined) {
      // 与 HTTP 数据面保持同一条安全链路：P2P 的 WebSocket 也必须经过本机移动网关，
      // 由网关执行 WS_PATHS 白名单、Origin 校验、设备会话鉴权与上游 Cookie 注入，
      // 不能直连 DSH loopback 绕过这些检查。
      let gatewayOrigin: URL
      try {
        gatewayOrigin = new URL(gateway.origin)
      } catch {
        this.sendData(session, { type: 'ws.close', id, reason: 'mobile_gateway_invalid_origin' })
        return
      }
      url = new URL(path, gatewayOrigin.origin)
      if (url.origin !== gatewayOrigin.origin) {
        this.sendData(session, { type: 'ws.close', id, reason: 'invalid_origin' })
        return
      }
      url.protocol = 'wss:'
      try {
        ca = await readFile(gateway.caFile)
      } catch {
        this.sendData(session, { type: 'ws.close', id, reason: 'mobile_gateway_ca_unavailable' })
        return
      }
      const rawCookie = readHeaderCaseInsensitive(frame.headers, 'cookie')
      if (typeof rawCookie !== 'string' || rawCookie.length === 0 || rawCookie.length > 8192) {
        this.sendData(session, { type: 'ws.close', id, reason: 'missing_session_cookie' })
        return
      }
      headers = sanitizeRequestHeaders(frame.headers)
      for (const name of ['cookie', 'origin', 'host', 'upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']) {
        delete headers[name]
      }
      headers.origin = gatewayOrigin.origin
      headers['sec-fetch-site'] = 'same-origin'
      headers.cookie = rawCookie
    } else {
      const origin = this.options.localOrigin
      if (origin === undefined) {
        this.sendData(session, { type: 'ws.close', id, reason: 'invalid_path' })
        return
      }
      url = new URL(path, origin)
      if (url.origin !== origin) {
        this.sendData(session, { type: 'ws.close', id, reason: 'invalid_origin' })
        return
      }
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const cookie = await this.getUpstreamCookie().catch(() => undefined)
      headers = {
        Origin: origin.replace(/\/$/, ''),
        'Sec-Fetch-Site': 'same-origin',
      }
      if (cookie !== undefined) headers.cookie = cookie
    }
    // 先占用 wsId：等待上游握手期间到达的 ws.message 会进入 wsPending 而不是被丢弃。
    session.localWs?.close(1000, 'replaced')
    session.localWs = undefined
    session.wsId = id
    session.wsPending = []
    if (session.wsId !== id) {
      this.sendData(session, { type: 'ws.close', id, reason: 'superseded' })
      return
    }
    const protocols = Array.isArray(frame.protocols)
      ? frame.protocols.filter((value): value is string => typeof value === 'string')
      : []
    const options: WebSocket.ClientOptions = { headers }
    if (ca !== undefined) {
      options.ca = ca
      options.rejectUnauthorized = true
    }
    let local: WebSocket
    try {
      local = protocols.length > 0 ? new WebSocket(url, protocols, options) : new WebSocket(url, options)
    } catch (error) {
      if (session.wsId === id) { session.wsId = undefined; session.wsPending = [] }
      this.sendData(session, { type: 'ws.close', id, reason: error instanceof Error ? error.message : 'ws_connect_failed' })
      return
    }
    session.localWs = local
    let handshakeSettled = false
    const finish = (reason: string, code?: number): void => {
      if (handshakeSettled) return
      handshakeSettled = true
      if (session.localWs === local) {
        session.localWs = undefined
        if (session.wsId === id) {
          session.wsId = undefined
          session.wsPending = []
          if (code === undefined) this.sendData(session, { type: 'ws.close', id, reason })
          else this.sendData(session, { type: 'ws.close', id, code, reason })
        }
      }
      try { local.terminate() } catch {}
    }
    local.on('unexpected-response', (_request, response) => {
      response.resume()
      finish(`upstream_http_${response.statusCode ?? 0}`)
    })
    local.on('open', () => {
      if (session.wsId !== id) { try { local.close(1000, 'superseded') } catch {} ; return }
      handshakeSettled = true
      this.sendData(session, { type: 'ws.open', id })
      const pending = session.wsPending.splice(0)
      for (const queued of pending) this.sendLocalWsFrame(session, queued)
    })
    local.on('message', (data, binary) => {
      if (session.wsId !== id) return
      const isBinary = binary === true
      const text = isBinary
        ? (Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(String(data)).toString('base64'))
        : (Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
      this.sendData(session, { type: 'ws.message', id, data: text, binary: isBinary })
    })
    local.on('close', (code, reason) => {
      handshakeSettled = true
      if (session.localWs === local) {
        session.localWs = undefined
        if (session.wsId === id) {
          session.wsId = undefined
          session.wsPending = []
          this.sendData(session, { type: 'ws.close', id, code, reason: reason.toString() })
        }
      }
    })
    local.on('error', error => {
      if (session.localWs === local && session.wsId === id) {
        if (handshakeSettled) {
          session.localWs = undefined
          session.wsId = undefined
          session.wsPending = []
          this.sendData(session, { type: 'ws.close', id, reason: error.message })
        } else {
          finish(error.message)
        }
      }
    })
  }

  private sendLocalWsFrame(session: HostPeerSession, frame: Record<string, unknown>): void {
    const socket = session.localWs
    if (socket?.readyState !== WebSocket.OPEN) return
    const data = typeof frame.data === 'string' ? frame.data : ''
    try { socket.send(frame.binary === true ? Buffer.from(data, 'base64') : data) } catch { /* the close event reports the failure */ }
  }

  /** 发送无需保序的控制帧（hello / ping / pong / chunk / chunk.ack），不进入大帧队列。 */
  private sendControl(session: HostPeerSession, value: unknown): void {
    if (session.closed) return
    this.sendRawInner(session, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  /** 真正写入底层通道；relay 为外层 base64，DataChannel 为原样 JSON 文本。 */
  private sendRawInner(session: HostPeerSession, payload: Buffer): void {
    if (session.relay) {
      this.send({ type: 'relay', sessionId: session.id, data: payload.toString('base64') })
      return
    }
    if (session.dc?.readyState !== 'open') return
    try { session.dc.send(payload.toString('utf8')) } catch { /* data channel will close */ }
  }

  /**
   * 发送业务帧。小帧直接写；大帧且对端支持 chunk-v1 时按单通道有序队列分片发送。
   * 返回 void（与原有调用方兼容）；分片过程中通过 ACK 窗口控制背压，不会淹没服务端发送队列。
   */
  private sendData(session: HostPeerSession, value: unknown): void {
    if (session.closed) return
    const payload = Buffer.from(JSON.stringify(value), 'utf8')
    if ((!session.chunking || payload.length <= RELAY_CHUNK_SIZE) && !session.outboxRunning && session.outbox.length === 0) {
      this.sendRawInner(session, payload)
      return
    }
    session.outbox.push(payload)
    void this.pumpOutbox(session)
  }

  private async pumpOutbox(session: HostPeerSession): Promise<void> {
    if (session.outboxRunning) return
    session.outboxRunning = true
    try {
      while (!session.closed && session.outbox.length > 0) {
        const payload = session.outbox.shift()!
        if (!session.chunking || payload.length <= RELAY_CHUNK_SIZE) {
          this.sendRawInner(session, payload)
          continue
        }
        await this.sendChunked(session, payload)
      }
    } catch {
      // 分片确认超时或会话关闭：丢弃该会话剩余大帧，避免队列永久卡死。
      session.outbox = []
    } finally {
      session.outboxRunning = false
      if (!session.closed && session.outbox.length > 0) void this.pumpOutbox(session)
    }
  }

  private async sendChunked(session: HostPeerSession, payload: Buffer): Promise<void> {
    const transferId = `h${Date.now().toString(36)}-${String(++session.transferSeq)}`
    const total = Math.ceil(payload.length / RELAY_CHUNK_SIZE)
    if (total <= 0 || total > RELAY_CHUNK_MAX_TOTAL) throw new Error('chunk_too_large')
    const transfer = { id: transferId, total, acked: 0, wake: undefined as (() => void) | undefined }
    session.chunkTransfer = transfer
    try {
      for (let index = 0; index < total; index += 1) {
        while (index - transfer.acked >= RELAY_CHUNK_WINDOW) {
          await this.waitChunkAck(session, transfer, index - RELAY_CHUNK_WINDOW + 1)
        }
        if (session.closed) throw new Error('session_closed')
        const start = index * RELAY_CHUNK_SIZE
        const chunk = payload.subarray(start, Math.min(payload.length, start + RELAY_CHUNK_SIZE))
        this.sendControl(session, {
          type: 'chunk', transferId, index, total,
          data: chunk.toString('base64'), last: index === total - 1,
        })
      }
      await this.waitChunkAck(session, transfer, total)
    } finally {
      if (session.chunkTransfer === transfer) session.chunkTransfer = undefined
    }
  }

  private waitChunkAck(session: HostPeerSession, transfer: { id: string; total: number; acked: number; wake: (() => void) | undefined }, target: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        if (transfer.wake === onAck) transfer.wake = undefined
      }
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        if (error === undefined) resolve()
        else reject(error)
      }
      const onAck = (): void => {
        if (settled) return
        if (session.closed) { finish(new Error('session_closed')); return }
        if (transfer.acked >= target) { finish(); return }
        // 被提前唤醒但目标尚未达到时，继续等待下一次 ACK 并重新计时。
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => finish(new Error('chunk_ack_timeout')), RELAY_CHUNK_ACK_TIMEOUT_MS)
        transfer.wake = onAck
      }
      if (session.closed) { finish(new Error('session_closed')); return }
      if (transfer.acked >= target) { finish(); return }
      timer = setTimeout(() => finish(new Error('chunk_ack_timeout')), RELAY_CHUNK_ACK_TIMEOUT_MS)
      transfer.wake = onAck
    })
  }

  private onChunkAck(session: HostPeerSession, frame: Record<string, unknown>): void {
    const transferId = typeof frame.transferId === 'string' ? frame.transferId : ''
    const index = typeof frame.index === 'number' && Number.isInteger(frame.index) ? frame.index : -1
    const transfer = session.chunkTransfer
    if (transfer === undefined || transfer.id !== transferId || index < 0 || index >= transfer.total) return
    if (index + 1 > transfer.acked) transfer.acked = index + 1
    const wake = transfer.wake
    transfer.wake = undefined
    wake?.()
  }

  private onChunk(session: HostPeerSession, frame: Record<string, unknown>): void {
    const transferId = typeof frame.transferId === 'string' ? frame.transferId : ''
    const index = typeof frame.index === 'number' && Number.isInteger(frame.index) ? frame.index : -1
    const total = typeof frame.total === 'number' && Number.isInteger(frame.total) ? frame.total : -1
    const encoded = typeof frame.data === 'string' ? frame.data : ''
    if (transferId === '' || index < 0 || total <= 0 || total > RELAY_CHUNK_MAX_TOTAL || index >= total) return
    let entry = session.incomingChunks.get(transferId)
    if (entry === undefined) {
      if (session.incomingChunks.size >= RELAY_CHUNK_MAX_INCOMING_TRANSFERS) return
      entry = { total, parts: new Array<Buffer | undefined>(total), received: 0 }
      session.incomingChunks.set(transferId, entry)
    } else if (entry.total !== total || index >= entry.total) {
      return
    }
    if (entry.parts[index] === undefined) {
      entry.parts[index] = Buffer.from(encoded, 'base64')
      entry.received += 1
    }
    this.sendControl(session, { type: 'chunk.ack', transferId, index })
    if (entry.received < entry.total) return
    session.incomingChunks.delete(transferId)
    const parts = entry.parts
    if (parts.some(part => part === undefined)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(parts as Buffer[]).toString('utf8'))
    } catch {
      this.sendControl(session, { type: 'error', message: 'invalid_chunk' })
      return
    }
    if (typeof parsed === 'object' && parsed !== null) void this.handleFrame(session, parsed as Record<string, unknown>)
  }

  private closePeer(session: HostPeerSession): void {
    session.closed = true
    const wake = session.chunkTransfer?.wake
    session.chunkTransfer = undefined
    wake?.()
    session.outbox = []
    session.incomingChunks.clear()
    session.localWs?.close(1000, 'session closed')
    session.localWs = undefined
    session.dc?.close()
    if (session.pc !== undefined) void session.pc.close().catch(() => undefined)
  }

  private send(value: unknown): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return
    this.socket.send(JSON.stringify(value))
  }
}

function normalizeIceServers(raw: readonly unknown[] | undefined): Array<{ urls: string; username?: string; credential?: string }> {
  if (raw === undefined) return []
  const result: Array<{ urls: string; username?: string; credential?: string }> = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const urls = Array.isArray(record.urls) ? record.urls.filter((value): value is string => typeof value === 'string') : typeof record.urls === 'string' ? [record.urls] : []
    const username = typeof record.username === 'string' ? record.username : undefined
    const credential = typeof record.credential === 'string' ? record.credential : undefined
    for (const url of urls) {
      result.push({ urls: url, ...(username === undefined ? {} : { username }), ...(credential === undefined ? {} : { credential }) })
    }
  }
  return result
}

function parseOffer(value: unknown): { type: 'offer'; sdp: string } | undefined {
  if (typeof value === 'string') return { type: 'offer', sdp: value }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.type !== 'offer' || typeof record.sdp !== 'string') return undefined
  return { type: 'offer', sdp: record.sdp }
}

function readHeaderCaseInsensitive(value: unknown, target: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key.toLowerCase() !== target) continue
    if (typeof item === 'string') return item
    if (Array.isArray(item) && item.every(entry => typeof entry === 'string')) {
      return (item as string[]).join('; ')
    }
    return undefined
  }
  return undefined
}

function sanitizeRequestHeaders(value: unknown): Record<string, string> {
  const blocked = new Set(['host', 'cookie', 'content-length', 'connection', 'transfer-encoding'])
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    const name = key.toLowerCase()
    if (blocked.has(name) || typeof item !== 'string' || item.length > 4096) continue
    out[name] = item
  }
  return out
}

function sanitizeResponseHeaders(headers: Headers): Record<string, string> {
  const blocked = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie'])
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    const name = key.toLowerCase()
    if (!blocked.has(name) && value.length <= 4096) out[name] = value
  })
  return out
}
async function requestJSON<T>(stateFile: string, serverUrl: string, path: string, init: AccountRequestInit): Promise<T> {
  const url = serverUrl + path
  let result
  try {
    result = await accountRequest(stateFile, url, init)
  } catch (error) {
    if (isTlsTrustError(error)) {
      throw new MetasteerAccountError('tls_untrusted', `账号服务端证书不受信任：${serverUrl}`, 0)
    }
    const code = accountNetworkErrorCode(error)
    throw new MetasteerAccountError('network_error', `无法连接 ${serverUrl}（${code}）`, 0)
  }
  let payload: unknown
  try { payload = JSON.parse(result.text) } catch { payload = undefined }
  if (result.status < 200 || result.status >= 300) {
    const record = typeof payload === 'object' && payload !== null ? payload as Record<string, unknown> : {}
    const error = typeof record.error === 'object' && record.error !== null ? record.error as Record<string, unknown> : {}
    const code = typeof error.code === 'string' ? error.code : 'request_failed'
    const message = typeof error.message === 'string' ? error.message : `请求失败（HTTP ${result.status}）`
    throw new MetasteerAccountError(code, message, result.status)
  }
  if (typeof payload !== 'object' || payload === null || (payload as Record<string, unknown>).ok !== true) {
    throw new MetasteerAccountError('invalid_response', '服务端返回格式不正确', result.status)
  }
  return (payload as Record<string, unknown>).data as T
}

function normalizeServerUrl(input: string): string {
  const raw = input.trim()
  if (raw === '') throw new MetasteerAccountError('invalid_server_url', '内置 Metasteer 服务端配置为空', 400)
  let url: URL
  try { url = new URL(raw) } catch {
    throw new MetasteerAccountError('invalid_server_url', '服务端地址必须是完整的 http(s) 地址', 400)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new MetasteerAccountError('invalid_server_url', '服务端地址只支持 http 或 https', 400)
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new MetasteerAccountError('invalid_server_url', '服务端地址不能包含账号、查询参数或片段', 400)
  }
  return url.origin
}

function sanitizeHostName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
  return cleaned === '' ? '我的 Host' : cleaned
}

function normalizeUser(value: MetasteerAccountUser): MetasteerAccountUser {
  return {
    id: String(value.id),
    email: String(value.email),
    displayName: String(value.displayName),
    ...(value.role === undefined ? {} : { role: String(value.role) }),
    ...(value.planId === undefined ? {} : { planId: String(value.planId) }),
  }
}

function normalizeHost(value: MetasteerAccountHost): MetasteerAccountHost {
  return {
    id: String(value.id),
    name: String(value.name),
    ...(value.instanceId === undefined ? {} : { instanceId: String(value.instanceId) }),
    ...(value.status === undefined ? {} : { status: String(value.status) }),
    ...(value.online === undefined ? {} : { online: Boolean(value.online) }),
    ...(value.platform === undefined ? {} : { platform: String(value.platform) }),
    ...(value.version === undefined ? {} : { version: String(value.version) }),
    ...(value.tokenMasked === undefined ? {} : { tokenMasked: String(value.tokenMasked) }),
  }
}

async function readAccountState(file: string): Promise<MetasteerAccountState | undefined> {
  let raw: string
  try { raw = await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let value: unknown
  try { value = JSON.parse(raw) } catch { return undefined }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1 || typeof record.serverUrl !== 'string'
    || typeof record.accessToken !== 'string' || typeof record.refreshToken !== 'string'
    || typeof record.user !== 'object' || record.user === null) return undefined
  const user = record.user as Record<string, unknown>
  if (typeof user.id !== 'string' || typeof user.email !== 'string' || typeof user.displayName !== 'string') return undefined
  const accessExpiresAt = typeof record.accessExpiresAt === 'number' ? record.accessExpiresAt : 0
  return {
    version: 1,
    serverUrl: normalizeServerUrl(record.serverUrl),
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    accessExpiresAt,
    user: normalizeUser(user as unknown as MetasteerAccountUser),
    ...(typeof record.host === 'object' && record.host !== null ? { host: normalizeHost(record.host as MetasteerAccountHost) } : {}),
    ...(typeof record.hostToken === 'string' ? { hostToken: record.hostToken } : {}),
    ...(typeof record.wsUrl === 'string' ? { wsUrl: record.wsUrl } : {}),
    ...(typeof record.protocol === 'string' ? { protocol: record.protocol } : {}),
    ...(Array.isArray(record.iceServers) ? { iceServers: record.iceServers } : {}),
    ...(record.p2p === undefined ? {} : { p2p: record.p2p }),
    savedAt: typeof record.savedAt === 'number' ? record.savedAt : Date.now(),
  }
}
