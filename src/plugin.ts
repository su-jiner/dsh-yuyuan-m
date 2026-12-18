// Cordis 插件入口：装配网关、访问控制、局域网/远程/FRP/云隧道和客户端注入。

import type { Context } from '@deepseek-ai/cordis'
import { assertManagedParents } from './managed-files.js'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:dsh-mobile': {
      kind: 'plugin:dsh-mobile'
      form: 'notice'
      summary: string
    }
  }
}
// Side-effect type import: activates dsh-commands' Context augmentation so
// `ctx.commands` and its handler types resolve without a runtime dependency.
import type {} from '@deepseek-ai/dsh-commands'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { X509Certificate } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { collectHostEntries, hostEntryOrigins, type HostEntry } from './host-entries.js'
import { DEFAULT_LISTEN_PORT, parseControlFile, parseGatewayConfig, type PluginConfig, type ResolvedGatewayConfig } from './config.js'
import { collectConnectionDiagnostics, hasCompetingRemoteChannelBoot } from './diagnostics.js'
import { buildMobileGuide, type MobileGuideState } from './mobile-guide.js'
import { createVpsUninstallScript, deployVps, fetchVpsHostKeys, parseVpsDeploymentInput, uninstallVps } from './vps-deploy.js'
import { TaskEventHub, watchTaskCompletions } from './task-events.js'
import { MetasteerAccountError, MetasteerAccountManager } from './metasteer-account.js'
import {
  importAccountCa,
  listAccountCa,
  probeAccountEndpoints,
  removeAccountCa,
  clearAccountProbeCache,
} from './account-server.js'
import { bundledAccountServerUrls } from './bundled-server.js'
import { readConnectPolicy, writeConnectPolicy } from './connect-policy.js'

/**
 * 把账号视图补成可渲染的二维码：轮询和自动换码同样要带新的 qrSvg，
 * 否则手机上的码会停在旧值，扫码后提示“授权码无效”。
 */
async function accountViewWithQr<T extends { status?: string; qrPayload?: string }>(view: T): Promise<T & { qrSvg?: string }> {
  if (view.status !== 'pending' || typeof view.qrPayload !== 'string') return view
  const qrSvg = await QRCode.toString(view.qrPayload, {
    type: 'svg', margin: 1, width: 220, errorCorrectionLevel: 'M', color: { dark: '#101613', light: '#00000000' },
  })
  return { ...view, qrSvg }
}
import { DSH_MOBILE_VERSION } from './version.js'
import * as QRCode from 'qrcode'
import {
  FollowingMobileAccessRuntime,
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  type MobileAccessRuntime,
} from './control.js'
import { MobileAccessGateway, ClientModuleConflictError } from './gateway.js'
import { AccessController } from './access.js'
import { ClientModulePreferenceStore } from './client-module-preferences.js'
import { createMobileAccessService, MobileExtensionError, type MobileAccessService } from './extensions.js'
import { installControlBridge } from './control-bridge.js'
import { installIntegrations } from './integration-bridge.js'
import { listComputerImages, readComputerImage } from './computer-images.js'
import {
  HttpError,
  LOCAL_ADMIN_PREFIX,
  assertLocalAdminTrust,
  parseRequestTarget,
  readJsonObject,
  sendFailure,
  sendJson,
} from './http-security.js'
import { JsonDeviceStore, UnionDeviceStore } from './storage.js'
import { DESKTOP_ADMIN_HEADER, DESKTOP_ADMIN_MARKER } from './local-admin-host.js'
import { BlockedUpgradePathLog, WebSocketPathStore } from './websocket-paths.js'
import { FunnelController, funnelExecutable } from './funnel.js'
import { CpolarController } from './cpolar.js'
import { CpolarComponentManager, type CpolarComponentStatus } from './cpolar-component.js'
import { CloudflaredComponentManager, type CloudflaredComponentStatus } from './cloudflared-component.js'
import { CloudflaredController } from './cloudflared.js'
import {
  CloudflaredTunnelStore,
  mergeSavedCloudflaredTunnelSettings,
  type CloudflaredTunnelStatus,
} from './cloudflared-tunnel.js'
import { FrpComponentManager, type FrpComponentStatus } from './frp-component.js'
import {
  FrpConfigStore,
  frpProxyName,
  isFrpSelfSignedIngress,
  mergeSavedFrpSettings,
  mergeSavedFrpTarget,
  resolveFrpPublicPort,
  resolveFrpEntryProbe,
  resolveFrpVhostHttpPort,
  buildSimpleFrpSettings,
  type FrpConfigurationStatus,
  type FrpSettings,
} from './frp-config.js'
import { createFrpAttachTemplate } from './frp-attach.js'
import { createFrpAttachPlan } from './frp-attach-plan.js'
import { defaultProbeDiscovery, FrpController } from './frp.js'
import { ensureFrpIngressCertificate, frpIngressPaths, frpIngressSelfCheck, purgeFrpIngressCertificates, type FrpIngressCertificate } from './frp-ingress.js'
import { CaddyComponentManager, type CaddyComponentStatus } from './caddy-component.js'
import { CaddyConfigStore } from './caddy-config.js'
import { CaddyController } from './caddy.js'
import { ManagedOriginController, JsonOriginModeStore, createVolatileRemoteControlStore } from './managed-origin.js'
import { OriginConfigStore, parseOriginSettings, validateOriginListenPort, type OriginConfigurationStatus, type OriginSettings } from './origin-proxy-config.js'
import { OriginController } from './origin-proxy.js'
import { PluginReleaseManager, releaseProfileDirectory } from './release-update.js'
import { installMobileFileLogger } from './file-logger.js'
import { loadOrCreateInstallationId } from './installation-id.js'
import { migrateLegacyStateDirectory } from './state-migration.js'
import { withInstallationIdentity } from './gateway-identity.js'
import {
  configuredRemoteProvider,
  JsonRemoteProviderStore,
  prepareDisabledRemoteProviders,
  RemoteProviderCoordinator,
  REMOTE_PROVIDERS,
  type RemoteProvider,
  type RemoteProviderController,
  type RemoteProviderStatus,
} from './remote.js'
import { parseAuthority, parseCidr, probeTcpReachable } from './network.js'
import {
  availableLanNetworks,
  ensureManagedCa,
  isNetworkSelectionError,
  issueServerCertificate,
  materializeManagedSetup,
  parseAdditionalTrustedNetworks,
  parseManagedSetup,
  saveManagedTrustedNetworks,
  preferredLanInterfaceNames,
  selectLanNetwork,
  type ManagedSetup,
} from './managed-setup.js'
import { prepareManagedLanSetup, type ManagedLanSetupResult } from './lan-setup.js'

/** Stable Cordis plugin name. Independent from the stock plugin so both can load without duplicate factory registration. */
export const name = 'dsh-yuyuan-m'

/** The stock WebServer serves the control card; Connection authenticates the loopback DSH origin. Integration services power the built-in dsh-context + dsh-agent-teams plugins. */
export const inject = ['webServer', 'commands', 'connection', 'tools', 'llm', 'subagents', 'systemPrompt', 'agents', 'sessionProjections', 'workspaceRegistry']

/** Run cleanup steps in ownership order and report every failure after all steps settle. */
export async function settleCleanupSteps(steps: readonly (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try { await step() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1 && errors[0] instanceof Error) throw errors[0]
  if (errors.length > 0) throw new AggregateError(errors, 'DSH Mobile cleanup failed')
}

interface BrowserAuthenticatedConnection {
  authenticatedUrl?: (baseUrl: string) => string
  requestRejection?: (request: IncomingMessage) => 401 | 403 | undefined
}

/**
 * Resolve the DSH launch-token URL the gateway exchanges for its upstream cookie.
 *
 * A layer that disables DSH browser authentication — dsh-lan-access with
 * `noAuth: true` replaces `authenticatedUrl` with one returning the bare origin
 * — produces a URL with no query string, so it cannot carry a launch token. That
 * is a legitimate "this upstream needs no browser auth" signal: report no URL and
 * the gateway proxies without a cookie instead of failing every route with
 * `upstream_unavailable`. A token-bearing URL keeps the existing exchange, and a
 * connection service that is absent or returns a malformed URL keeps failing
 * closed. Only parsing is guarded: a connection service that throws still fails
 * plugin activation loudly rather than silently proxying without authentication.
 */
export function upstreamAuthenticatedUrl(ctx: Context, upstreamOrigin: URL): string | undefined {
  const connection = (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
  if (typeof connection?.authenticatedUrl === 'function') {
    try {
      const authenticatedUrl = connection.authenticatedUrl(upstreamOrigin.origin)
      if (new URL(authenticatedUrl).search !== '') return authenticatedUrl
    } catch {
      // Connection service is absent or does not expose a launch-token URL on this DSH build.
    }
  }
  // DSH Desktop (0.3.x) exposes the process-local launch token through the standard
  // `webserver/entry-url` event instead of decorating `ctx.connection`. Collect the
  // event entries exactly like dsh-web-app does; this is the only supported way for
  // a plugin to receive the token-bearing local origin, and it must keep working for
  // every upstream listener (main LAN gateway + P2P loopback gateway + FRP ingress).
  try {
    const entries: Array<{ url?: unknown }> = []
    const webServer = ctx.webServer as unknown
    const emit = (ctx as unknown as {
      emit?: (thisArg: unknown, event: string, ...args: unknown[]) => void
    }).emit
    if (typeof emit === 'function') {
      emit.call(ctx, webServer, 'webserver/entry-url', upstreamOrigin.origin, entries)
    }
    for (const entry of entries) {
      if (typeof entry.url !== 'string') continue
      try {
        const candidate = new URL(entry.url)
        if (candidate.origin === upstreamOrigin.origin && candidate.search !== '' && candidate.hash === '') {
          return candidate.href
        }
      } catch {
        continue
      }
    }
  } catch {
    // Never let diagnostics break plugin activation; caller fails closed and retries lazily.
  }
  return undefined
}

function installedDshVersion(): string {
  try {
    const manifest = createRequire(import.meta.url)('@deepseek-ai/dsh-host-webserver/package.json') as unknown
    if (manifest === null || typeof manifest !== 'object') return 'unknown'
    const version = (manifest as { readonly version?: unknown }).version
    return typeof version === 'string' && version !== '' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(label + ' timeout after ' + ms + 'ms')), ms)
    )
  ])
}

function mapAdminError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  if (error instanceof MobileExtensionError) return new HttpError(error.status, error.code)
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof Error && error.message.includes('spawn UNKNOWN')) {
    return new HttpError(409, 'frp_component_launch_failed')
  }
  if (code === 'EADDRNOTAVAIL') return new HttpError(409, 'network_address_changed')
  if (code === 'EADDRINUSE') return new HttpError(409, 'listen_port_in_use')
  if (error instanceof Error && error.message.startsWith('saved LAN interface ')) {
    return new HttpError(409, 'network_interface_unavailable')
  }
  if (error instanceof Error && error.message === 'cpolar_authtoken_invalid') {
    return new HttpError(400, 'cpolar_authtoken_invalid')
  }
  if (error instanceof Error && error.message.startsWith('cpolar_')) {
    return new HttpError(409, error.message)
  }
  // Component download and hash failures carry their own stable code, so the panel can show why an
  // install failed instead of a generic server error.
  if (error instanceof Error && error.message.startsWith('cloudflared_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && [
    'frp_server_address_invalid',
    'frp_server_port_invalid',
    'frp_token_invalid',
    'frp_public_origin_invalid',
    'frp_settings_invalid',
  ].includes(error.message)) return new HttpError(400, error.message)
  // Attach-mode codes are environment/precondition conflicts by design:
  // `frp_attach_mode_requires_vhost_port` (the user's frps port is unknown),
  // `frp_attach_cert_unknown` (the ingress certificate is missing or unusable),
  // and `frp_entry_tls_invalid` (the requested entry mode cannot be provisioned)
  // all map to 409 here, while a reachable plaintext vhost keeps the upstream
  // `frp_vhost_publicly_reachable` / `frp_vhost_probe_failed` codes.
  if (error instanceof Error && error.message.startsWith('frp_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && [
    'origin_settings_invalid', 'origin_public_origin_invalid', 'origin_listen_host_invalid',
    'origin_listen_port_invalid', 'origin_listen_port_reserved', 'origin_allowed_cidrs_invalid',
  ].includes(error.message)) return new HttpError(400, error.message)
  if (error instanceof Error && error.message.startsWith('origin_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('vps_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message === 'plugin_update_failed') {
    return new HttpError(500, error.message)
  }
  if (error instanceof Error && error.message.startsWith('plugin_update_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('lan_setup_')) {
    return new HttpError(409, error.message)
  }
  return new HttpError(500, 'internal_error')
}

const SETUP_KEYS = new Set([
  'version', 'publicOrigin', 'listenHost', 'listenPort', 'upstreamOrigin',
  'publicAuthorities', 'allowedCidrs', 'instanceId', 'pairingCaFile', 'tls',
])

/** True when path names a regular file (not a directory or symlink). */
async function existsRegularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

type LoadedSetup = {
  readonly kind: 'fixed'
  readonly config: PluginConfig
} | {
  readonly kind: 'unconfigured'
  readonly config: PluginConfig
  readonly setupFile: string
} | {
  readonly kind: 'managed'
  readonly config: PluginConfig
  readonly setup: ManagedSetup
  readonly setupFile: string
}

function withoutSetupKeys(config: PluginConfig): PluginConfig {
  const merged = { ...config } as Record<string, unknown>
  for (const key of SETUP_KEYS) if (key !== 'version') delete merged[key]
  return merged as unknown as PluginConfig
}

async function loadSetup(config: PluginConfig): Promise<LoadedSetup> {
  if (config.setupFile === undefined) return { kind: 'fixed', config }
  if (!isAbsolute(config.setupFile)) throw new Error('setupFile must be an absolute file path')
  let source: string
  try {
    source = await readFile(resolve(config.setupFile), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'unconfigured', config, setupFile: resolve(config.setupFile) }
    }
    throw error
  }
  let parsed: unknown
  try { parsed = JSON.parse(source) as unknown }
  catch (error) { throw new Error('mobile setup file is not valid JSON', { cause: error }) }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mobile setup file must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version === 2) {
    return { kind: 'managed', config: withoutSetupKeys(config), setup: parseManagedSetup(record), setupFile: resolve(config.setupFile) }
  }
  if (record.version !== 1 || Reflect.ownKeys(record).some(key => typeof key !== 'string' || !SETUP_KEYS.has(key))) {
    throw new Error('mobile setup file has an unsupported format')
  }
  const { version: _version, ...setup } = record
  delete setup.upstreamOrigin
  return {
    kind: 'fixed',
    config: { ...withoutSetupKeys(config), ...setup } as unknown as PluginConfig,
  }
}

function loopbackTemplate(loaded: LoadedSetup, webServerPort: number): ResolvedGatewayConfig {
  const base = withoutSetupKeys(loaded.config)
  const activeUpstreamOrigin = `http://127.0.0.1:${String(webServerPort)}`
  return parseGatewayConfig({
    ...base,
    ...(loaded.kind === 'managed'
      ? { upstreamOrigin: activeUpstreamOrigin }
      : { upstreamOrigin: loaded.config.upstreamOrigin ?? activeUpstreamOrigin }),
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicAuthorities: ['127.0.0.1'],
    allowedCidrs: ['127.0.0.0/8'],
    tls: { mode: 'disabled' },
  })
}

async function stableInstanceId(loaded: LoadedSetup, template: ResolvedGatewayConfig): Promise<string> {
  if (loaded.kind !== 'managed') return loaded.config.instanceId ?? template.instanceId
  const certificate = new X509Certificate(await readFile(loaded.setup.tls.caCertFile))
  return certificate.fingerprint256.replaceAll(':', '').toLowerCase()
}

export function remoteGatewayConfig(
  template: ResolvedGatewayConfig,
  publicOrigin: string,
  stateFile: string,
  instanceId: string,
  listenPort = 0,
  legacyInstanceId?: string,
): ResolvedGatewayConfig {
  const origin = new URL(publicOrigin)
  if (origin.protocol !== 'https:' || origin.username !== '' || origin.password !== ''
    || origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
    throw new Error('remote public origin must be an HTTPS origin')
  }
  // The gateway listens on an ephemeral loopback port behind Funnel, while the
  // public authority is HTTPS on 443. Keep that external port explicit so the
  // trust policy never substitutes the private listener port into QR URLs.
  const publicAuthority = origin.port === '' ? `${origin.hostname}:443` : origin.host
  const { pairingCaFile: _pairingCaFile, ...shared } = template
  return Object.freeze({
    ...shared,
    listenHost: '127.0.0.1',
    listenPort,
    authorities: Object.freeze([parseAuthority(publicAuthority)]),
    allowedCidrs: Object.freeze([parseCidr('127.0.0.0/8')]),
    stateFile,
    instanceId,
    ...(legacyInstanceId === undefined ? {} : { legacyInstanceId }),
    tls: Object.freeze({ mode: 'disabled' }),
    publicTls: true,
    discovery: false,
  })
}

/**
 * Gateway config for the self-signed FRP ingress.
 *
 * Unlike {@link remoteGatewayConfig}, the gateway itself is the TLS endpoint:
 * frps only forwards raw TCP, so the listener speaks HTTPS with the leaf that
 * `pairingCaFile` signed, and the pairing CA is deliberately retained so the
 * gateway can serve `GET /mobile-access/ca.cer` for the app to pin. The listener
 * stays on loopback because the public entry is the frps TCP proxy, never a
 * direct bind.
 */
export function frpIngressGatewayConfig(
  template: ResolvedGatewayConfig,
  settings: FrpSettings,
  stateFile: string,
  ingress: Pick<FrpIngressCertificate, 'paths' | 'caFingerprint'>,
  listenPort = 0,
  identity: string = ingress.caFingerprint,
): ResolvedGatewayConfig {
  if (!isFrpSelfSignedIngress(settings)) throw new Error('frp_entry_tls_invalid')
  const publicHost = new URL(settings.publicOrigin).hostname
  const publicAuthority = `${publicHost}:${String(resolveFrpPublicPort(settings))}`
  const { pairingCaFile: _templateCaFile, ...shared } = template
  return Object.freeze({
    ...shared,
    listenHost: '127.0.0.1',
    listenPort,
    authorities: Object.freeze([parseAuthority(publicAuthority)]),
    // Only frpc originates the connection, from the same computer.
    allowedCidrs: Object.freeze([parseCidr('127.0.0.0/8')]),
    stateFile,
    // 入口 CA 只用于 TLS 钉扎；手机看到的 Host 身份必须和局域网入口一致，
    // 否则同一次配对在远程入口会被当成另一台电脑，直接判定不可用。
    instanceId: identity,
    pairingCaFile: ingress.paths.caCertFile,
    pairingCaFingerprint: ingress.caFingerprint,
    tls: Object.freeze({ mode: 'provided', certFile: ingress.paths.certFile, keyFile: ingress.paths.keyFile }),
    publicTls: true,
    discovery: false,
  })
}

/**
 * CA the FRP start-up self-check must pin, read from the ingress directory.
 *
 * The self-signed entry presents a leaf signed by this CA, which is absent from
 * the system trust store, so the probe must anchor it exactly as the app does
 * when it pins `pairingCaFile`. The public-CA entry answers with a publicly
 * trusted certificate and therefore returns `undefined` (system trust store).
 * An unreadable self-signed CA fails explicitly: falling back to the system
 * trust store would hide a broken pairing identity behind a start timeout.
 */
export async function readFrpIngressTrustAnchor(settings: FrpSettings, stateFile: string, ownedRoot: string = dirname(stateFile)): Promise<string | undefined> {
  if (!isFrpSelfSignedIngress(settings)) return undefined
  try {
    const file = frpIngressPaths(stateFile).caCertFile
    await assertManagedParents(ownedRoot, file, 'frp_ingress')
    const entry = await lstat(file)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('frp_ingress_file_invalid')
    return await readFile(file, 'utf8')
  } catch (error) {
    throw new Error('frp_ingress_ca_invalid', { cause: error })
  }
}

/** Reuse remote HTTPS policy while binding a separately validated private HTTP origin. */
export function originGatewayConfig(
  template: ResolvedGatewayConfig,
  settings: OriginSettings,
  stateFile: string,
  instanceId: string,
  listenPort = settings.listenPort,
  legacyInstanceId?: string,
): ResolvedGatewayConfig {
  const validated = parseOriginSettings(settings)
  // Port zero is available only to in-process tests, never to saved settings.
  if (listenPort !== 0) validateOriginListenPort(listenPort)
  return Object.freeze({
    ...remoteGatewayConfig(template, validated.publicOrigin, stateFile, instanceId, listenPort, legacyInstanceId),
    listenHost: validated.listenHost,
    allowedCidrs: Object.freeze(validated.allowedCidrs.map(parseCidr)),
  })
}

function remoteControlPayload(
  provider: RemoteProvider,
  status: RemoteProviderStatus,
  gateway: MobileAccessGateway | undefined,
  providerStatuses: Readonly<Record<RemoteProvider, RemoteProviderStatus>>,
  cpolarComponent: CpolarComponentStatus,
  cloudflaredComponent: CloudflaredComponentStatus,
  cloudflaredConfiguration: CloudflaredTunnelStatus,
  frpComponent: FrpComponentStatus,
  frpConfiguration: FrpConfigurationStatus,
  originConfiguration: OriginConfigurationStatus,
  caddyComponentStatus: CaddyComponentStatus,
): Record<string, unknown> {
  return {
    provider,
    running: status.enabled,
    state: status.state,
    ...(status.origin === undefined ? {} : { origin: status.origin }),
    ...(status.backendOrigin === undefined ? {} : { backendOrigin: status.backendOrigin }),
    ...(status.loginUrl === undefined ? {} : { loginUrl: status.loginUrl }),
    ...(status.setupUrl === undefined ? {} : { setupUrl: status.setupUrl }),
    ...(status.errorCode === undefined ? {} : { errorCode: status.errorCode }),
    ...(gateway === undefined ? {} : { extensions: gateway.extensionStatus() }),
    providers: {
      tailscale: { bundled: true, running: providerStatuses.tailscale.enabled, state: providerStatuses.tailscale.state },
      cpolar: {
        bundled: false,
        running: providerStatuses.cpolar.enabled,
        state: providerStatuses.cpolar.state,
        component: cpolarComponent,
      },
      cloudflared: {
        bundled: false,
        running: providerStatuses.cloudflared.enabled,
        state: providerStatuses.cloudflared.state,
        component: cloudflaredComponent,
        configuration: cloudflaredConfiguration,
      },
      frp: {
        bundled: false,
        running: providerStatuses.frp.enabled,
        state: providerStatuses.frp.state,
        component: frpComponent,
        configuration: frpConfiguration,
      },
      origin: {
        bundled: true,
        running: providerStatuses.origin.enabled,
        state: providerStatuses.origin.state,
        configuration: originConfiguration,
        component: caddyComponentStatus,
      },
    },
  }
}

/** Mount the resident control route and its optional authenticated LAN gateway. */
async function applyImpl(ctx: Context, config: PluginConfig): Promise<void> {
  // 0.1 renamed the package and moved its state to `~/.dsh/yuyuan-host`.
  // Copy the pre-0.1 directory before anything reads setup/devices from it,
  // otherwise every already-paired phone would silently disappear. The path is
  // optional in embedders, so skip rather than crash when it is absent.
  const configuredStateFile = typeof config.stateFile === 'string' && config.stateFile !== '' ? config.stateFile : undefined
  const stateMigration = configuredStateFile === undefined
    ? { migrated: false as const }
    : await migrateLegacyStateDirectory(dirname(configuredStateFile)).catch(error => {
      ctx.logger('dsh-mobile').error('state directory migration failed: %o', error)
      return { migrated: false as const }
    })
  const dshVersion = installedDshVersion()
  const loaded = await loadSetup(config)
  const mobileAccess: MobileAccessService = createMobileAccessService(ctx)
  const template = loopbackTemplate(loaded, ctx.webServer.port)
  const upstreamLoginUrl = () => upstreamAuthenticatedUrl(ctx, template.upstreamOrigin)
  const instanceId = await stableInstanceId(loaded, template)
  const stateDirectory = dirname(template.stateFile)
  let connectPolicy = await readConnectPolicy(stateDirectory)
  const logFile = await installMobileFileLogger(ctx, stateDirectory)
  const logger = ctx.logger('dsh-mobile')
  logger.info('logging initialized file=%s', logFile)
  if (stateMigration.migrated) logger.info('state migrated from %s', stateMigration.from)
  // 内置 dsh-context + dsh-agent-teams 插件（完整融入，功能和效果与独立安装一致）
  const installedIntegrations = await installIntegrations(ctx, logger)
  if (installedIntegrations.length > 0) {
    logger.info('built-in integrations active: %o', installedIntegrations)
  }
  // Completed root turns fan out to every live mobile gateway, whose phones
  // render the notification text locally. One subscription serves all paths.
  const taskEventHub = new TaskEventHub()
  const disposeTaskEvents = watchTaskCompletions(ctx, {
    onTaskCompleted: event => taskEventHub.broadcast(event),
    log(event, fields) { logger.info('task event=%s fields=%o', event, fields) },
  })
  const remoteDirectory = join(stateDirectory, 'remote')
  const remoteDeviceFile = join(remoteDirectory, 'devices.json')
  // LAN and remote pairings used to live in separate files, so a phone paired
  // over Wi-Fi was rejected by FRP/remote gateways (and P2P). One union store
  // mirrors every pairing to both files and lets all gateways share devices.
  const sharedDeviceStore = new UnionDeviceStore([
    new JsonDeviceStore(template.stateFile, template.maxDevices),
    new JsonDeviceStore(remoteDeviceFile, template.maxDevices),
  ], template.maxDevices)
  // LAN/FRP/remote/P2P are separate TLS listeners but represent one Host. Share
  // one AccessController so a phone session minted on one entry is accepted by
  // every entry after LAN/Wi-Fi switching (P2P loopback included), while device
  // revocation/logout still fans out to all attached gateways.
  const sharedAccess = new AccessController(sharedDeviceStore, {
    pairingInstanceId: instanceId,
    ...(template.legacyInstanceId === undefined ? {} : { legacyInstanceId: template.legacyInstanceId }),
    pairingTtlMs: template.pairingTtlMs,
    deviceTtlMs: template.deviceTtlMs,
    sessionTtlMs: template.sessionTtlMs,
    maxDevices: template.maxDevices,
    maxSessions: template.maxSessions,
    rateLimitWindowMs: template.rateLimitWindowMs,
    maxPairingAttempts: template.maxPairingAttempts,
    maxRateLimitKeys: template.maxRateLimitKeys,
  })
  await sharedAccess.initialize()
  // 统一入口表的延迟引用：局域网 / FRP / Cloudflared / CPolar / Tailscale / 自建源站
  // 都是同一台 Host 的入口，任何网关在任意时刻都按这份表校验 Host 与 Origin。
  let hostEntryTableSource: (() => readonly HostEntry[]) | undefined
  const currentHostEntries = (): readonly HostEntry[] => hostEntryTableSource?.() ?? []
  const currentHostEntryOrigins = (): readonly string[] => hostEntryOrigins(currentHostEntries())
  const configuredDshHome = process.env.DSH_HOME?.trim()
  const dshHome = configuredDshHome === undefined || configuredDshHome === ''
    ? dirname(stateDirectory)
    : resolve(configuredDshHome)
  const releaseManager = new PluginReleaseManager({
    profileDirectory: releaseProfileDirectory(ctx, dshHome, process.argv.slice(2)),
  })
  const remoteProviderStore = new JsonRemoteProviderStore(
    join(remoteDirectory, 'provider.json'),
    configuredRemoteProvider(process.env),
  )
  const initialRemoteProvider = (await remoteProviderStore.load()).provider
  const cpolarComponent = new CpolarComponentManager({ stateDirectory })
  await cpolarComponent.initialize()
  const cloudflaredComponent = new CloudflaredComponentManager({ stateDirectory })
  await cloudflaredComponent.initialize()
  const frpComponent = new FrpComponentManager({ stateDirectory })
  await frpComponent.initialize()
  // FRP registration and unpinned public pairing share the persisted installation
  // identity; CA-backed entries keep their certificate fingerprint.
  const frpIdentity = await loadOrCreateInstallationId(join(stateDirectory, 'installation-id'))
  const p2pLocalOrigin = `http://127.0.0.1:${String(ctx.webServer.port)}`
  const p2pUpstreamAuthUrl = () => upstreamAuthenticatedUrl(ctx, new URL(p2pLocalOrigin))
  // 网关在账号管理器之后创建；这里用 getter，保证 P2P 帧到达时拿到当前真实监听端口。
  let p2pMobileGateway: (() => { readonly origin: string; readonly caFile: string } | undefined) | undefined
  const metasteerAccountServerUrls = (): readonly string[] => {
    const override = process.env.MST_SERVER_URL?.trim() ?? ''
    return override === '' ? bundledAccountServerUrls() : [override]
  }
  const metasteerAccount = new MetasteerAccountManager({
    stateFile: join(stateDirectory, 'metasteer-account.json'),
    // 与网关 CA 指纹（stableInstanceId）对齐：手机端配对时记录的 instanceId 即 CA 指纹，
    // 这样账号名下多台 Host 时 P2P 会话能精确匹配到当前这台电脑；旧账号记录仍可按主机名匹配。
    instanceId,
    version: DSH_MOBILE_VERSION,
    localOrigin: p2pLocalOrigin,
    mobileGateway: () => p2pMobileGateway?.(),
    serverUrls: metasteerAccountServerUrls(),
    upstreamAuthenticatedUrl: p2pUpstreamAuthUrl,
  })
  try {
    await metasteerAccount.initialize()
  } catch (error) {
    logger.warn('Metasteer account state could not be restored: %s', error instanceof Error ? error.message : String(error))
  }
  // 局域网入口和每一个远程入口（FRP / Cloudflared / CPolar / Tailscale / 自建源站）
  // 都是同一台 Host 的不同连接方式，因此对外报告的 identity 必须完全一致：
  // 手机据此判断“还是同一台电脑”，才可能凭一次配对在任意入口续期与同步。
  const remoteInstanceId = instanceId
  const frpConfig = new FrpConfigStore(join(remoteDirectory, 'frp', 'config'), frpProxyName(frpIdentity), stateDirectory)
  await frpConfig.initialize()
  const originConfig = new OriginConfigStore(join(remoteDirectory, 'origin', 'config'), stateDirectory)
  await originConfig.initialize()
  const caddyComponent = new CaddyComponentManager({ stateDirectory })
  await caddyComponent.initialize()
  const caddyConfig = new CaddyConfigStore(stateDirectory)
  await caddyConfig.initialize()
  const cloudflaredTunnel = new CloudflaredTunnelStore(join(remoteDirectory, 'cloudflared'), stateDirectory)
  await cloudflaredTunnel.initialize()
  // The LAN gateway is started later in this function; keep a lazy snapshot so
  // `remote/status` can report both channels truthfully without coupling the
  // remote controllers to the LAN lifecycle.
  let lanSnapshot: () => Record<string, unknown> = () => ({ running: false })
  const disposeControlBridge = installControlBridge(ctx, stateDirectory, mobileAccess, async () => {
    // 手机端的「外出继续连接」必须先问电脑：FRP/远程通道是否真的 ready，
    // 账号是否下发了可用的 P2P 能力。没就绪就不弹，不再凭本地状态假设。
    const account = await metasteerAccount.status().catch(() => undefined)
    const frp = remoteControllers.frp.status()
    return {
      // 账号 P2P Host 在服务端登记的就是这个局域网实例 ID；手机经 FRP 连接时
      // 需要它把当前入口实例映射回同一台 Host，才能在无局域网时自动改走 P2P。
      hostInstanceId: instanceId,
      // 手机端可读的连接偏好；缺字段的旧 App 会继续使用本地默认值。
      connect: { preferLan: connectPolicy.preferLan, autoReconnect: connectPolicy.autoReconnect },
      ...(frp === undefined ? {} : {
        frp: {
          enabled: (frp as { enabled?: boolean }).enabled === true,
          state: String((frp as { state?: string }).state ?? 'off'),
          ...((frp as { origin?: string }).origin === undefined ? {} : { origin: (frp as { origin?: string }).origin }),
          ...((frp as { verified?: boolean }).verified === undefined ? {} : { verified: (frp as { verified?: boolean }).verified }),
          ...((frp as { errorCode?: string }).errorCode === undefined ? {} : { errorCode: (frp as { errorCode?: string }).errorCode }),
        },
      }),
      ...((account as { p2p?: unknown } | undefined)?.p2p === undefined ? {} : { p2p: (account as { p2p?: unknown }).p2p }),
      ...(() => {
        try {
          const status = remoteController().status() as { enabled?: boolean; state?: string }
          return {
            remoteAccess: {
              authorized: status.enabled === true,
              ready: status.enabled === true && String(status.state ?? '') === 'ready',
              provider: remoteProviders.selected,
            },
          }
        } catch {
          return {}
        }
      })(),
      // 同一台 Host 的全部可用入口（局域网 + 已就绪的远程通道）。手机据此在同一
      // 份配对里自动切换连接方式，而不是把远程地址当成另一台电脑重新配对。
      entries: currentHostEntries().map(entry => ({ origin: entry.origin, kind: entry.kind, verified: entry.verified })),
      lan: (() => {
        let snapshot: Record<string, unknown>
        try {
          snapshot = lanSnapshot()
        } catch {
          return { enabled: false }
        }
        const origin = typeof snapshot.lanOrigin === 'string' ? snapshot.lanOrigin : undefined
        let port: number | undefined
        if (origin !== undefined) {
          try {
            const parsed = Number(new URL(origin).port)
            if (Number.isSafeInteger(parsed) && parsed > 0) port = parsed
          } catch { /* a malformed origin is reported as enabled without a port */ }
        }
        return {
          enabled: snapshot.running === true,
          ...(origin === undefined ? {} : { origin }),
          ...(port === undefined ? {} : { port }),
        }
      })(),
    }
  })
  const unregisterBuiltin = mobileAccess.registerExtension({
    schemaVersion: 1,
    id: 'computer-images',
    name: 'Computer images',
    version: '1.0.0',
    description: 'Authenticated computer-side image browser',
    routes: [
      {
        method: 'GET', path: 'list',
        async handle(request) {
          return { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(await listComputerImages(request.query.get('path'))) }
        },
      },
      {
        method: 'GET', path: 'image',
        async handle(request) {
          const image = await readComputerImage(request.query.get('path'))
          return { status: 200, contentType: image.contentType, headers: { 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}` }, body: image.body }
        },
      },
    ],
  })
  // One upgrade-path policy shared by the LAN gateway and every remote
  // gateway: admin approvals apply immediately, no restart required.
  const webSocketPaths = new WebSocketPathStore(join(stateDirectory, 'websocket-paths.json'))
  await webSocketPaths.load()
  const blockedUpgradePaths = new BlockedUpgradePathLog()
  const clientModulePreferences = new ClientModulePreferenceStore(join(stateDirectory, 'client-modules.json'), template.excludedClientModules)
  await clientModulePreferences.initialize()
  // Dedicated loopback P2P gateway. It stays up regardless of LAN setup state
  // or network interface changes, so an account-bound Host keeps serving
  // external P2P requests even after Wi-Fi/LAN disconnects.
  let p2pGateway: MobileAccessGateway | undefined
  let p2pCaFile: string | undefined
  try {
    const p2pTlsDirectory = join(stateDirectory, 'p2p-tls')
    await mkdir(p2pTlsDirectory, { recursive: true, mode: 0o700 })
    const caCertFile = join(p2pTlsDirectory, 'ca.pem')
    const caKeyFile = join(p2pTlsDirectory, 'ca-key.pem')
    const certFile = join(p2pTlsDirectory, 'server-cert.pem')
    const keyFile = join(p2pTlsDirectory, 'server-key.pem')
    await ensureManagedCa({ mode: 'managed', caCertFile, caKeyFile, certFile, keyFile })
    await issueServerCertificate(
      { caCertFile, caKeyFile },
      { commonName: 'Yuyuan Host P2P', ipAddresses: ['127.0.0.1'], dnsNames: ['localhost'] },
      { certFile, keyFile },
    )
    const resolved = parseGatewayConfig({
      ...withoutSetupKeys(loaded.config),
      upstreamOrigin: template.upstreamOrigin.origin,
      listenHost: '127.0.0.1',
      listenPort: 0,
      publicAuthorities: ['127.0.0.1'],
      allowedCidrs: ['127.0.0.0/8'],
      stateFile: template.stateFile,
      instanceId,
      // No pairingCaFile: native-renew must report the paired device's own
      // instance identity (managed CA fingerprint or FRP installation id) so a
      // phone paired over LAN or FRP both accept the P2P renewal response.
      tls: { mode: 'provided', certFile, keyFile },
    })
    const candidate = new MobileAccessGateway(
      resolved,
      sharedDeviceStore,
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      undefined,
      clientModulePreferences,
      entry => { logger.warn('p2p auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('p2p http failure %s', JSON.stringify(entry)) },
      sharedAccess,
    )
    candidate.setDynamicPublicEntries(currentHostEntryOrigins)
    await candidate.start()
    p2pGateway = candidate
    p2pCaFile = caCertFile
    logger.info('P2P loopback gateway ready at %s', candidate.address().origin)
  } catch (error) {
    logger.warn('P2P loopback gateway unavailable: %s', error instanceof Error ? error.message : String(error))
  }
  let lanGateway: MobileAccessGateway | undefined
  p2pMobileGateway = () => {
    if (p2pGateway !== undefined && p2pCaFile !== undefined) {
      try {
        const port = p2pGateway.address().port
        return { origin: `https://127.0.0.1:${String(port)}`, caFile: p2pCaFile }
      } catch { /* fall through to the LAN gateway */ }
    }
    if (lanGateway === undefined) return undefined
    try {
      const port = lanGateway.address().port
      if (lanGateway.config.tls.mode !== 'provided') return undefined
      const caFile = lanGateway.config.tls.caFile
        ?? (loaded.kind === 'managed' ? loaded.setup.tls.caCertFile : undefined)
        ?? lanGateway.config.tls.certFile
      return { origin: `https://127.0.0.1:${String(port)}`, caFile }
    } catch {
      return undefined
    }
  }
  let preparedLanSetup: ManagedLanSetupResult | undefined
  let trustedNetworksRestartRequired = false
  let trustedNetworksWrite: Promise<void> = Promise.resolve()
  let adminClosing = false
  const startGateway = async (candidateConfig: PluginConfig): Promise<MobileAccessRuntime> => {
    const resolved = withInstallationIdentity(parseGatewayConfig({
      ...candidateConfig,
      upstreamOrigin: template.upstreamOrigin.origin,
    }), frpIdentity, candidateConfig.instanceId !== undefined)
    const candidate = new MobileAccessGateway(
      resolved,
      sharedDeviceStore,
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      (source, code) => { logger.warn('%s discovery degraded while DSH remains available: %s', source, code) },
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      sharedAccess,
    )
    candidate.setDynamicPublicEntries(currentHostEntryOrigins)
    await candidate.start()
    lanGateway = candidate
    const removeTaskSink = taskEventHub.add(candidate)
    return {
      close: async () => {
        if (lanGateway === candidate) lanGateway = undefined
        removeTaskSink()
        await candidate.close()
      },
    }
  }
  const startRuntime = async (): Promise<MobileAccessRuntime> => {
    if (loaded.kind === 'unconfigured') throw new Error(preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
    if (loaded.kind === 'fixed') return startGateway(loaded.config)
    const following = new FollowingMobileAccessRuntime(async () => {
      const network = selectLanNetwork(undefined, loaded.setup.networkInterface)
      return {
        key: `${network.name}\0${network.address}\0${network.cidr}`,
        start: async () => startGateway({
          ...loaded.config,
          ...await materializeManagedSetup(loaded.setup),
        }),
      }
    }, (error) => {
      process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'DSH_MOBILE_NETWORK_REFRESH',
      })
    })
    try {
      await following.initialize(2_000)
    } catch (error) {
      // A missing saved interface (Wi-Fi/Ethernet switch, docked laptop…)
      // must not take down all of DSH: stay dormant with the poller armed so
      // a returning network recovers on its own. Anything else is a real
      // failure and still fails boot loudly.
      if (!isNetworkSelectionError(error)) throw error
      const detail = error instanceof Error ? error.message : String(error)
      process.emitWarning(
        `DSH Mobile: ${detail}; mobile access stays dormant until the network returns or setup is re-run — DSH itself keeps running.`,
        { code: 'DSH_MOBILE_NETWORK_UNAVAILABLE' },
      )
      following.beginPolling(2_000)
    }
    return following
  }
  const lanControlFile = parseControlFile(config.controlFile)
  const lanControlStore = new JsonMobileAccessControlStore(lanControlFile, config.initiallyEnabled)
  if (loaded.kind === 'unconfigured' && (await lanControlStore.load()).enabled) {
    await lanControlStore.save({ version: 1, enabled: false })
  }
  const lanController = new MobileAccessGatewayController(lanControlStore, startRuntime)
  const legacyCpolarDeviceFile = join(remoteDirectory, 'cpolar', 'devices.json')
  if (initialRemoteProvider === 'cpolar') {
    try {
      await lstat(remoteDeviceFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try { await copyFile(legacyCpolarDeviceFile, remoteDeviceFile) } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code !== 'ENOENT') throw copyError
      }
    }
  }
  const createRemoteGateway = async (publicOrigin: string, listenPort = 0): Promise<MobileAccessGateway> => {
      const resolved = remoteGatewayConfig(
        template,
        publicOrigin,
        remoteDeviceFile,
        remoteInstanceId,
        listenPort,
        instanceId,
      )
      const candidate = new MobileAccessGateway(
        resolved,
        sharedDeviceStore,
        mobileAccess,
        upstreamLoginUrl,
        webSocketPaths,
        blockedUpgradePaths,
        undefined,
        clientModulePreferences,
        entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
        entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
        sharedAccess,
      )
      candidate.setDynamicPublicEntries(currentHostEntryOrigins)
      await candidate.start()
      return candidate
  }
  /**
   * Gateway factory for the FRP provider.
   *
   * The public-CA entry keeps the ordinary Caddy-fronted remote gateway. The
   * self-signed entry terminates TLS inside the gateway, so it first materializes
   * a leaf the pairing CA signed for the public IPv4 and then binds the ingress
   * configuration that keeps that CA pinned.
   */
  const createFrpGateway = async (publicOrigin: string, settings: FrpSettings): Promise<MobileAccessGateway> => {
    if (!isFrpSelfSignedIngress(settings)) return createRemoteGateway(publicOrigin)
    const ingress = await ensureFrpIngressCertificate(settings, remoteDeviceFile, Date.now(), undefined, stateDirectory)
    const resolved = frpIngressGatewayConfig(template, settings, remoteDeviceFile, ingress, 0, remoteInstanceId)
    const candidate = new MobileAccessGateway(
      resolved,
      sharedDeviceStore,
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      undefined,
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      sharedAccess,
    )
    candidate.setDynamicPublicEntries(currentHostEntryOrigins)
    try { await candidate.start() } catch (error) {
      await candidate.close()
      throw error
    }
    return candidate
  }
  const createOriginGateway = async (settings: OriginSettings): Promise<MobileAccessGateway> => {
    const resolved = originGatewayConfig(template, settings, remoteDeviceFile, remoteInstanceId, settings.listenPort, instanceId)
    const candidate = new MobileAccessGateway(
      resolved, sharedDeviceStore, mobileAccess,
      upstreamLoginUrl, webSocketPaths, blockedUpgradePaths, undefined, clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      sharedAccess,
    )
    candidate.setDynamicPublicEntries(currentHostEntryOrigins)
    try { await candidate.start() } catch (error) {
      await candidate.close()
      throw error
    }
    return candidate
  }
  const tailscaleStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'control.json'), false)
  const cpolarStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'cpolar', 'control.json'), false)
  const cloudflaredStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'cloudflared', 'control.json'), false)
  const frpStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'frp', 'control.json'), false)
  const originStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'origin', 'control.json'), false)
  const caddyController = new CaddyController({
    store: createVolatileRemoteControlStore(),
    component: caddyComponent,
    config: caddyConfig,
    instanceId: remoteInstanceId,
    createGateway: settings => createRemoteGateway(settings.publicOrigin),
  })
  const originController = new ManagedOriginController({
    store: originStore,
    modeStore: new JsonOriginModeStore(join(remoteDirectory, 'origin', 'upstream.json')),
    external: new OriginController({ store: createVolatileRemoteControlStore(), config: originConfig, createGateway: createOriginGateway }),
    managed: caddyController,
  })
  const remoteControllers: Record<RemoteProvider, RemoteProviderController> = {
    tailscale: new FunnelController({
      store: tailscaleStore,
      executable: funnelExecutable(import.meta.url),
      stateDirectory: join(remoteDirectory, 'tailscale'),
      ownedRoot: stateDirectory,
      hostname: `dsh-${instanceId.slice(0, 12)}`,
      createGateway: createRemoteGateway,
    }),
    cpolar: new CpolarController({
      store: cpolarStore,
      executable: cpolarComponent.executable,
      configFile: cpolarComponent.configFile,
      // Read from the loader config rather than a packaged setup file: a reserved
      // subdomain is a user preference, and the setup file only carries managed
      // gateway settings.
      ...(config.cpolarSubdomain === undefined ? {} : { subdomain: config.cpolarSubdomain }),
      ...(config.cpolarRegion === undefined ? {} : { region: config.cpolarRegion }),
      createGateway: createRemoteGateway,
    }),
    cloudflared: new CloudflaredController({
      store: cloudflaredStore,
      executable: cloudflaredComponent.executable,
      tunnel: cloudflaredTunnel,
      createGateway: createRemoteGateway,
    }),
    frp: new FrpController({
      store: frpStore,
      executable: frpComponent.executable,
      config: frpConfig,
      instanceId: remoteInstanceId,
      createGateway: createFrpGateway,
      /**
       * Hand the start-up self-check the CA the app itself pins.
       *
       * Only this module knows where the ingress material lives, so the anchor is
       * read here from the ingress directory instead of being guessed downstream.
       */
      autoReconnect: () => connectPolicy.autoReconnect,
      resolveDiscoveryTrustAnchor: settings => readFrpIngressTrustAnchor(settings, remoteDeviceFile, stateDirectory),
      maintainIngressCertificate: async (settings, gateway) => {
        await ensureFrpIngressCertificate(
          settings,
          remoteDeviceFile,
          Date.now(),
          gateway.config.pairingCaFingerprint ?? gateway.config.instanceId,
          stateDirectory,
        )
        await gateway.refreshProvidedTls()
      },
    }),
    origin: originController,
  }
  const remoteProviders = new RemoteProviderCoordinator(initialRemoteProvider, remoteControllers, remoteProviderStore)
  const remoteController = () => remoteProviders.controller()
  // 把电脑端远程开关状态实时同步给账号 P2P 控制面：客户端据此识别“未开启远程访问”并自动重连。
  /**
   * 汇总当前所有可用入口。
   *
   * 只包含已经 ready 的通道：`starting`/`connecting` 阶段的地址此刻连不上，
   * 提前登记会让手机在错误地址上超时，反而像“远程入口不可用”。
   */
  const hostEntryTable = (): readonly HostEntry[] => {
    const lanOrigins: string[] = []
    if (lanGateway !== undefined) {
      try { lanOrigins.push(lanGateway.address().origin) } catch { /* listener is closing */ }
    }
    const providers: Record<string, { enabled: boolean; state: string; origin?: string } | undefined> = {}
    for (const provider of REMOTE_PROVIDERS) {
      try {
        const status = remoteControllers[provider].status()
        providers[provider] = {
          enabled: status.enabled === true,
          state: String(status.state ?? 'off'),
          ...(status.origin === undefined ? {} : { origin: status.origin }),
        }
      } catch { /* provider may still be initializing; retried on the next tick */ }
    }
    return collectHostEntries({ lan: lanOrigins, providers })
  }
  hostEntryTableSource = hostEntryTable
  /** Push the entry table into every listener that is live right now. */
  const publishHostEntries = (): readonly HostEntry[] => {
    const entries = hostEntryTable()
    const origins = hostEntryOrigins(entries)
    for (const gateway of [p2pGateway, lanGateway]) {
      try { gateway?.setPublicEntries(origins) } catch { /* listener is closing */ }
    }
    for (const provider of REMOTE_PROVIDERS) {
      try { remoteControllers[provider].gateway()?.setPublicEntries(origins) } catch { /* provider rotating */ }
    }
    return entries
  }
  const syncHostRemoteAccess = (): void => {
    try {
      const status = remoteController().status()
      const enabled = (status as { enabled?: boolean }).enabled === true
      metasteerAccount.setRemoteAccess({
        authorized: enabled,
        ready: enabled && String((status as { state?: string }).state ?? '') === 'ready',
        provider: remoteProviders.selected,
      })
    } catch { /* provider may still be initializing; next tick retries */ }
    // 入口表每轮都重新汇总：远程通道刚 ready 的那一刻，所有监听器就能接受新地址。
    try { publishHostEntries() } catch { /* listeners rotate with their providers */ }
  }
  syncHostRemoteAccess()
  // Remote gateways rotate inside their controllers; forward through the
  // current instance so stale gateways never receive events.
  for (const provider of REMOTE_PROVIDERS) {
    const controller = remoteControllers[provider]
    taskEventHub.add({ broadcastTaskEvent: event => { controller.gateway()?.broadcastTaskEvent(event) } })
  }
  // Keep every live gateway's in-memory device table aligned with the shared
  // union store so a pairing made on one channel works on LAN, FRP and P2P.
  const deviceRefreshTimer = setInterval(() => {
    syncHostRemoteAccess()
    void p2pGateway?.reloadDevices().catch(() => undefined)
    void lanGateway?.reloadDevices().catch(() => undefined)
    try {
      void remoteController().gateway()?.reloadDevices().catch(() => undefined)
    } catch { /* provider may still be initializing */ }
  }, 6_000)
  deviceRefreshTimer.unref?.()
  const remotePayload = (): Record<string, unknown> => ({ ...remoteControlPayload(
    remoteProviders.selected,
    remoteController().status(),
    remoteController().gateway(),
    {
      tailscale: remoteControllers.tailscale.status(),
      cpolar: remoteControllers.cpolar.status(),
      cloudflared: remoteControllers.cloudflared.status(),
      frp: remoteControllers.frp.status(),
      origin: remoteControllers.origin.status(),
    },
    cpolarComponent.status(),
    cloudflaredComponent.status(),
    cloudflaredTunnel.status(),
    frpComponent.status(),
    frpConfig.status(),
    originConfig.status(),
    caddyComponent.status(),
  ), originMode: originController.mode(), caddyConfiguration: caddyConfig.status(), caddyState: caddyController.status() })
  const lanPayload = (): Record<string, unknown> => {
    const gatewayAddress = lanGateway?.address()
    const port = gatewayAddress?.port
    const primaryOrigin = gatewayAddress?.origin
    const localOrigin = port === undefined ? undefined : `https://127.0.0.1:${String(port)}`
    let lanOrigin: string | undefined
    if (primaryOrigin !== undefined) {
      try {
        const host = new URL(primaryOrigin).hostname
        if (host !== '127.0.0.1' && host !== 'localhost' && host !== '0.0.0.0' && host !== '[::1]') {
          lanOrigin = primaryOrigin
        } else if (loaded.kind === 'managed' && port !== undefined) {
          const network = selectLanNetwork(undefined, loaded.setup.networkInterface)
          lanOrigin = `https://${network.address}:${String(port)}`
        }
      } catch {
        // A malformed/absent origin must never break the status card.
      }
    }
    return {
      ...(loaded.kind === 'unconfigured' ? {
        configured: preparedLanSetup !== undefined,
        restartRequired: preparedLanSetup !== undefined,
      } : {}),
      running: lanController.isRunning(),
      ...(primaryOrigin === undefined ? {} : { origin: primaryOrigin }),
      ...(localOrigin === undefined ? {} : { localOrigin }),
      ...(lanOrigin === undefined ? {} : { lanOrigin }),
      ...(preparedLanSetup === undefined ? {} : { pendingOrigin: preparedLanSetup.origin }),
      ...(lanGateway === undefined ? {} : { extensions: lanGateway.extensionStatus() }),
    }
  }
  lanSnapshot = lanPayload
  const lanSetupPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined) return lanPayload()
    const networks = availableLanNetworks()
    const preferred = await preferredLanInterfaceNames()
    let recommendedAddress: string | undefined
    try { recommendedAddress = selectLanNetwork(undefined, undefined, undefined, preferred).address } catch { /* user chooses when selection is ambiguous */ }
    return {
      ...lanPayload(),
      networks: networks.map(network => ({
        name: network.name,
        address: network.address,
        cidr: network.cidr,
        recommended: network.address === recommendedAddress,
      })),
      listenPort: DEFAULT_LISTEN_PORT,
      windowsFirewall: process.platform === 'win32',
    }
  }

  const trustedNetworksPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    const saved = parseManagedSetup(JSON.parse(await readFile(loaded.setupFile, 'utf8')))
    return {
      supported: true,
      extraAllowedCidrs: saved.extraAllowedCidrs ?? [],
      restartRequired: trustedNetworksRestartRequired,
      windowsFirewall: process.platform === 'win32',
    }
  }
  const diagnosticsPayload = async (): Promise<Record<string, unknown>> => {
    let interfaceName: string | undefined
    let networkError: string | undefined
    if (loaded.kind === 'managed') {
      try { interfaceName = selectLanNetwork(undefined, loaded.setup.networkInterface).name }
      catch { networkError = 'network_interface_unavailable' }
    }
    const remote = remoteController().status()
    const frpOrigin = remote.origin
    const frpSettings = remoteProviders.selected === 'frp' ? frpConfig.settings() : undefined
    const frpGateway = remoteControllers.frp.gateway()
    const pinnedFrpProbe = frpSettings !== undefined && isFrpSelfSignedIngress(frpSettings)
      && frpGateway !== undefined && frpOrigin !== undefined
      ? async (): Promise<{ state: 'ready' | 'unreachable'; latencyMs?: number }> => {
          try {
            const trustAnchorPem = await readFrpIngressTrustAnchor(frpSettings, remoteDeviceFile, stateDirectory)
            if (trustAnchorPem === undefined) return { state: 'unreachable' }
            const started = performance.now()
            const reachable = await defaultProbeDiscovery(
              { origin: frpOrigin, trustAnchorPem },
              frpGateway.config.instanceId,
              AbortSignal.timeout(5_500),
            )
            return reachable
              ? { state: 'ready', latencyMs: Math.max(0, Math.round(performance.now() - started)) }
              : { state: 'unreachable' }
          } catch {
            return { state: 'unreachable' }
          }
        }
      : undefined
    const accountView = await metasteerAccount.status().catch(() => undefined)
    // A third-party index-injection listener can fail without breaking the app;
    // diagnostics must still load instead of surfacing an opaque 500.
    let indexInjections: ReturnType<typeof ctx.webServer.collectIndexInjections> | undefined
    try { indexInjections = ctx.webServer.collectIndexInjections() } catch { indexInjections = undefined }
    return collectConnectionDiagnostics({
      dshVersion,
      ...(indexInjections === undefined ? {} : { competingRemoteChannelBoot: hasCompetingRemoteChannelBoot(indexInjections) }),
      lan: {
        configured: loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined,
        running: lanController.isRunning(),
        ...(lanGateway === undefined ? {} : { origin: lanGateway.address().origin, port: lanGateway.address().port }),
        ...(loaded.kind === 'managed' ? { configuredInterface: loaded.setup.networkInterface, port: loaded.setup.listenPort } : {}),
        ...(interfaceName === undefined ? {} : { interfaceName }),
        ...(networkError === undefined ? {} : { networkError }),
      },
      remote: {
        provider: remoteProviders.selected,
        running: remote.enabled,
        state: remote.state,
        ...(remote.origin === undefined ? {} : { origin: remote.origin }),
        ...(remote.errorCode === undefined ? {} : { errorCode: remote.errorCode }),
      },
      ...(accountView === undefined ? {} : {
        account: {
          status: accountView.status,
          hostOnline: accountView.hostOnline,
          sessions: accountView.connection?.sessions ?? 0,
          relaySessions: accountView.connection?.relaySessions ?? 0,
        },
      }),
    }, pinnedFrpProbe === undefined ? {} : { remote: pinnedFrpProbe }) as unknown as Record<string, unknown>
  }

  const authenticateDesktopAdmin = (request: IncomingMessage): boolean => {
    // DSH Desktop 0.3 no longer exposes the old requestRejection() answer for
    // this loopback admin surface. The renderer still proves itself with the
    // non-simple desktop header; browsers cannot attach it cross-origin
    // without a CORS preflight, which this route never grants.
    if (request.headers[DESKTOP_ADMIN_HEADER] === DESKTOP_ADMIN_MARKER) return true
    const connection = (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
    return typeof connection?.requestRejection === 'function'
      && connection.requestRejection(request) === undefined
  }

  const adminRoute: WebRoute = {
    kind: 'prefix',
    path: LOCAL_ADMIN_PREFIX,
    handler: async (request, response) => {
      try {
        const target = parseRequestTarget(request.url)
        assertLocalAdminTrust(request, request.method === 'POST', () => authenticateDesktopAdmin(request))
        if (adminClosing) throw new HttpError(503, 'unavailable')
        if (target.search !== '') throw new HttpError(400, 'bad_request')
        const lanControl = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/control`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/control`
        if (request.method === 'GET' && lanControl) {
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/client-modules`) {
          const gateway = lanGateway ?? remoteController().gateway()
          if (gateway === undefined) throw new HttpError(409, 'mobile_access_not_running')
          const operation = new AbortController()
          const abort = (): void => { operation.abort() }
          response.once('close', abort)
          try {
            if (request.method === 'GET') {
              sendJson(response, 200, await gateway.describeClientModules(undefined, operation.signal), false)
              return
            }
            if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
            const body = await readJsonObject(request, template.maxBodyBytes)
            if (Object.keys(body).length !== 1 || Object.keys(body).some(key => key !== 'reset' && key !== 'excludedClientModules')) throw new HttpError(400, 'bad_request')
            const view = body.reset === true
              ? await gateway.resetClientModules(undefined, operation.signal)
              : await gateway.configureClientModules(body.excludedClientModules, undefined, operation.signal)
            sendJson(response, 200, view, false)
          } catch (error) {
            if (!(error instanceof ClientModuleConflictError)) throw error
            sendJson(response, 409, { error: 'excluded_client_modules_invalid', detail: error.detail }, false)
          } finally {
            response.removeListener('close', abort)
            operation.abort()
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/trusted-networks`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await trustedNetworksPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_trusted_networks_unavailable')
          const body = await readJsonObject(request, 4096)
          let values: readonly string[]
          try { values = parseAdditionalTrustedNetworks(body.extraAllowedCidrs) }
          catch { throw new HttpError(400, 'lan_trusted_networks_invalid') }
          const write = trustedNetworksWrite.then(async () => {
            if (adminClosing) throw new HttpError(503, 'unavailable')
            await saveManagedTrustedNetworks(loaded.setupFile, values)
            trustedNetworksRestartRequired = true
          })
          trustedNetworksWrite = write.catch(() => undefined)
          await write
          sendJson(response, 200, await trustedNetworksPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`) {
          sendJson(response, 200, await diagnosticsPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release`) {
          sendJson(response, 200, await releaseManager.status(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/extensions/hosts`) {
          sendJson(response, 200, mobileAccess.hostStatus(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/extensions/recover`) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.id !== 'string' || body.confirm !== true) throw new HttpError(400, 'bad_request')
          await mobileAccess.recoverExtension(body.id)
          sendJson(response, 200, mobileAccess.hostStatus(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update`) {
          await readJsonObject(request, 4096)
          sendJson(response, 200, await releaseManager.update(), false)
          return
        }
        if (request.method === 'POST' && lanControl) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.running !== 'boolean') throw new HttpError(400, 'bad_request')
          if (body.running && loaded.kind === 'unconfigured') {
            throw new HttpError(409, preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
          }
          await lanController.setRunning(body.running)
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          const body = await readJsonObject(request, 4096)
          if (loaded.kind !== 'unconfigured') throw new HttpError(409, 'lan_setup_already_configured')
          if (preparedLanSetup !== undefined) {
            sendJson(response, 200, await lanSetupPayload(), false)
            return
          }
          if (body.confirm !== true || typeof body.address !== 'string') throw new HttpError(400, 'bad_request')
          const network = availableLanNetworks().find(candidate => candidate.address === body.address)
          if (network === undefined) throw new HttpError(409, 'lan_setup_network_unavailable')
          try {
            preparedLanSetup = await prepareManagedLanSetup({
              setupFile: loaded.setupFile,
              controlFile: lanControlFile,
              network,
              listenPort: DEFAULT_LISTEN_PORT,
              dshPort: ctx.webServer.port,
              configureFirewall: body.configureFirewall !== false,
            })
          } catch (error) {
            logger.error('managed LAN setup failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
            throw new HttpError(409, 'lan_setup_failed')
          }
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/status` && request.method === 'GET') {
          sendJson(response, 200, await accountViewWithQr(await metasteerAccount.status()), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/start` && request.method === 'POST') {
          // Endpoint resolution is sealed inside the plugin package. The request
          // body no longer carries a user-editable account-server address.
          await readJsonObject(request, 4096)
          try {
            const started = await metasteerAccount.start()
            sendJson(response, 200, await accountViewWithQr(started), false)
          } catch (error) {
            if (error instanceof MetasteerAccountError) throw new HttpError(error.status >= 400 && error.status <= 599 ? error.status : 400, error.code)
            throw error
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/poll` && request.method === 'POST') {
          try {
            sendJson(response, 200, await accountViewWithQr(await metasteerAccount.poll()), false)
          } catch (error) {
            if (error instanceof MetasteerAccountError) throw new HttpError(error.status >= 400 && error.status <= 599 ? error.status : 400, error.code)
            throw error
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/cancel` && request.method === 'POST') {
          await readJsonObject(request, 1024)
          sendJson(response, 200, await metasteerAccount.cancel(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/logout` && request.method === 'POST') {
          await readJsonObject(request, 1024)
          sendJson(response, 200, await metasteerAccount.logout(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/server` && request.method === 'GET') {
          const [probes, ca] = await Promise.all([
            probeAccountEndpoints(stateDirectory, metasteerAccountServerUrls(), { force: true }),
            listAccountCa(stateDirectory),
          ])
          sendJson(response, 200, {
            endpoints: probes.map(probe => ({
              phoneReachable: probe.phoneReachable,
              reachable: probe.reachable,
              ...(probe.latencyMs === undefined ? {} : { latencyMs: probe.latencyMs }),
              ...(probe.detail === undefined ? {} : { detail: probe.detail }),
              ...(probe.tlsTrusted === undefined ? {} : { tlsTrusted: probe.tlsTrusted }),
            })),
            ca: ca.map(entry => ({ id: entry.id, label: entry.label, fingerprint: entry.fingerprint, createdAt: entry.createdAt })),
          }, false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/server/ca` && request.method === 'POST') {
          const body = await readJsonObject(request, 32 * 1024)
          if (typeof body.pem !== 'string') throw new HttpError(400, 'bad_request')
          try {
            const entry = await importAccountCa(stateDirectory, body.pem, typeof body.label === 'string' ? body.label : undefined)
            clearAccountProbeCache()
            sendJson(response, 200, { id: entry.id, label: entry.label, fingerprint: entry.fingerprint, createdAt: entry.createdAt }, false)
          } catch (error) {
            if (error instanceof Error && error.message === 'account_ca_invalid') throw new HttpError(400, 'account_ca_invalid')
            throw error
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/metasteer/server/ca/remove` && request.method === 'POST') {
          const body = await readJsonObject(request, 4096)
          if (typeof body.id !== 'string') throw new HttpError(400, 'bad_request')
          const removed = await removeAccountCa(stateDirectory, body.id)
          clearAccountProbeCache()
          sendJson(response, 200, { removed }, false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/connect/policy` && request.method === 'GET') {
          sendJson(response, 200, connectPolicy, false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/connect/policy` && request.method === 'POST') {
          const body = await readJsonObject(request, 4096)
          if (body.preferLan !== undefined && typeof body.preferLan !== 'boolean') throw new HttpError(400, 'bad_request')
          if (body.autoReconnect !== undefined && typeof body.autoReconnect !== 'boolean') throw new HttpError(400, 'bad_request')
          connectPolicy = await writeConnectPolicy(stateDirectory, {
            ...(typeof body.preferLan === 'boolean' ? { preferLan: body.preferLan } : {}),
            ...(typeof body.autoReconnect === 'boolean' ? { autoReconnect: body.autoReconnect } : {}),
          })
          sendJson(response, 200, connectPolicy, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/provider`) {
          const body = await readJsonObject(request, 4096)
          if (body.provider !== 'tailscale' && body.provider !== 'cpolar' && body.provider !== 'cloudflared'
            && body.provider !== 'frp' && body.provider !== 'origin') {
            throw new HttpError(400, 'bad_request')
          }
          await remoteProviders.select(body.provider)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/configure`) {
          const body = await readJsonObject(request, 8192)
          await remoteProviders.mutate(async () => {
            await originConfig.configure(body)
            if (remoteControllers.origin.status().enabled) await remoteControllers.origin.reconnect()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.origin.setEnabled(false)
            await originConfig.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('cpolar component install started')
          try {
            await remoteProviders.mutate(async () => cpolarComponent.install())
            logger.info('cpolar component install completed')
          } catch (error) {
            const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
            logger.error('cpolar component install failed: %s%s',
              error instanceof Error ? error.stack ?? error.message : String(error),
              cause === undefined ? '' : `; cause: ${cause.message}`)
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/configure`) {
          const body = await readJsonObject(request, 4096)
          await remoteProviders.mutate(async () => cpolarComponent.configure(body.authtoken))
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cpolar.setEnabled(false)
            await cpolarComponent.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('cloudflared component install started')
          try {
            await remoteProviders.mutate(async () => cloudflaredComponent.install())
            logger.info('cloudflared component install completed')
          } catch (error) {
            logger.error('cloudflared component install failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cloudflared.setEnabled(false)
            await cloudflaredComponent.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('caddy component install started')
          try {
            await remoteProviders.mutate(async () => caddyComponent.install())
            logger.info('caddy component install completed')
          } catch (error) {
            logger.error('caddy component install failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/settings`) {
          const body = await readJsonObject(request, 8192)
          if (body.connect !== undefined && typeof body.connect !== 'boolean') throw new HttpError(400, 'bad_request')
          const configure = async (): Promise<void> => {
            if (body.connect === true && !caddyComponent.status().installed) throw new HttpError(409, 'caddy_component_unavailable')
            await caddyConfig.configure(body.settings, { secretId: body.secretId ?? '', secretKey: body.secretKey ?? '' })
            if (body.connect === true) {
              await originController.setEnabled(false)
              await originController.selectMode('managed')
              await originController.reconnect()
            } else if (originController.mode() === 'managed' && originController.status().enabled) await originController.reconnect()
          }
          if (body.connect === true) await remoteProviders.mutateSelected('origin', configure)
          else await remoteProviders.mutate(configure)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/origin/mode`) {
          const body = await readJsonObject(request, 4096)
          if (body.mode !== 'external' && body.mode !== 'managed') throw new HttpError(400, 'bad_request')
          const mode = body.mode
          if (mode === 'managed' && !caddyComponent.status().installed) throw new HttpError(409, 'caddy_component_unavailable')
          await remoteProviders.mutate(async () => { await originController.selectMode(mode) })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/caddy/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            if (originController.mode() === 'managed') {
              await originController.setEnabled(false)
              await originController.selectMode('external')
            }
            await caddyComponent.purge()
            await caddyConfig.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/tunnel`) {
          const body = await readJsonObject(request, 8192)
          await remoteProviders.mutate(async () => {
            await cloudflaredTunnel.configure(mergeSavedCloudflaredTunnelSettings(body, cloudflaredTunnel.settings()))
            // A live connector is bound to the previous hostname, port and token, so
            // the new configuration only takes effect through a restart.
            if (remoteControllers.cloudflared.status().enabled) await remoteControllers.cloudflared.reconnect()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cloudflared/tunnel/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.cloudflared.setEnabled(false)
            await cloudflaredTunnel.purge()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('frpc component install started')
          try {
            await remoteProviders.mutate(async () => frpComponent.install())
            logger.info('frpc component install completed')
          } catch (error) {
            logger.error('frpc component install failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
            throw error
          }
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/logs`) {
          sendJson(response, 200, { logs: (remoteControllers.frp as FrpController).logs() }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/configure`) {
          const body = await readJsonObject(request, 4096) as Record<string, unknown>
          await remoteProviders.mutate(async () => {
            // This build: the UI posts only serverAddress/serverPort/token/
            // remotePort with __simple=true; derive attach + self-signed TLS.
            await frpConfig.configure(body.__simple === true ? buildSimpleFrpSettings(body) : body)
            if (remoteControllers.frp.status().enabled) await remoteControllers.frp.reconnect()
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/attach-plan`) {
          const body = await readJsonObject(request, 8192)
          // Read-only preview: blank fields keep their saved values, and nothing
          // on the VPS or the local filesystem is touched.
          const settings = mergeSavedFrpSettings(body, frpConfig.settings())
          // This route is callable by any same-origin client script. Never return
          // the saved token, even if a caller asks for an unmasked preview.
          // The preview must carry the same proxy name the provider writes, so a
          // copied frpc.toml registers exactly like the managed one.
          const options = { configFile: frpConfig.runtimeConfigFile, proxyName: frpConfig.proxyName }
          logger.info('frp attach plan requested mode=%s entryTls=%s vhostHttpPort=%d',
            settings.mode ?? 'deploy', settings.entryTls ?? 'public-ip-cert', resolveFrpVhostHttpPort(settings))
          sendJson(response, 200, {
            ...remotePayload(),
            frpAttachPlan: createFrpAttachPlan(settings, options),
            frpAttachTemplate: createFrpAttachTemplate(settings, options),
          }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/self-check`) {
          const settings = frpConfig.settings()
          if (settings === undefined) throw new HttpError(409, 'frp_config_missing')
          const check = await frpIngressSelfCheck(settings, remoteDeviceFile, stateDirectory)
          // TCP reachability is advisory; only authenticated discovery verifies
          // that the public tunnel reaches this DSH instance.
          const entry = resolveFrpEntryProbe(settings)
          const [frpsReachable, entryReachable] = await Promise.all([
            probeTcpReachable(settings.serverAddress, settings.serverPort),
            probeTcpReachable(entry.host, entry.port),
          ])
          sendJson(response, 200, {
            ...remotePayload(),
            frpSelfCheck: {
              ...check,
              // Only stable booleans and the CA fingerprint leave this route: no
              // token, no key material, and no private file paths.
              frpsReachable,
              entryReachable,
              frpc: remoteController().status(),
              component: frpComponent.status(),
            },
          }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          sendJson(response, 200, { paths: webSocketPaths.list() }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths/blocked`) {
          sendJson(response, 200, { blocked: blockedUpgradePaths.report() }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          const body = await readJsonObject(request, 4096)
          if (!Array.isArray(body.paths)) throw new HttpError(400, 'bad_request')
          const paths = await webSocketPaths.replace(body.paths)
          logger.info('websocket upgrade paths updated count=%d paths=%o', paths.length, paths)
          sendJson(response, 200, { paths }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/host-keys`) {
          const body = await readJsonObject(request, 8192)
          const serverAddress = typeof body.serverAddress === 'string' ? body.serverAddress : ''
          logger.info('vps host keys requested host=%s sshUser=%s sshPort=%d',
            serverAddress, String(body.sshUser), Number(body.sshPort))
          const hostKeys = await fetchVpsHostKeys(serverAddress, {
            sshUser: body.sshUser,
            sshPort: body.sshPort,
            ...(body.sshKeyPath === undefined || body.sshKeyPath === '' ? {} : { sshKeyPath: body.sshKeyPath }),
          }, {
            log(event, fields) { logger.info('vps host keys event=%s fields=%o', event, fields) },
          })
          for (const key of hostKeys) logger.info('vps host key host=%s type=%s fingerprint=%s', serverAddress, key.keyType, key.fingerprint)
          sendJson(response, 200, { ...remotePayload(), vpsHostKeys: hostKeys }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/deploy`) {
          const body = await readJsonObject(request, 8192)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('vps deploy requested host=%s port=%d sshUser=%s sshPort=%d keyProvided=%s fingerprints=%s',
            String(body.serverAddress), Number(body.serverPort), String(body.sshUser), Number(body.sshPort), body.sshKeyPath === undefined ? 'false' : 'true',
            Array.isArray(body.hostFingerprints) ? String(body.hostFingerprints.length) : 'none')
          const deployment = await remoteProviders.mutate(async () => {
            // Blank fields keep their saved values so a saved token can stay empty.
            const settings = mergeSavedFrpSettings(body, frpConfig.settings())
            const result = await deployVps(settings, parseVpsDeploymentInput({
              sshUser: body.sshUser,
              sshPort: body.sshPort,
              ...(body.sshKeyPath === undefined ? {} : { sshKeyPath: body.sshKeyPath }),
              hostFingerprints: body.hostFingerprints,
            }), {
              log(event, fields) { logger.info('vps deploy event=%s fields=%o', event, fields) },
            })
            await frpConfig.configure(settings)
            logger.info('vps deploy completed host=%s origin=%s checks=%d', settings.serverAddress, settings.publicOrigin, result.checks.length)
            return result
          })
          sendJson(response, 200, { ...remotePayload(), vpsDeployment: deployment }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/uninstall-script`) {
          const body = await readJsonObject(request, 4096)
          const savedTarget = mergeSavedFrpTarget(body, frpConfig.settings())
          const script = createVpsUninstallScript({
            serverPort: savedTarget.serverPort,
            ...(body.certName === undefined || body.certName === '' ? {} : { certName: body.certName }),
          })
          sendJson(response, 200, { ...remotePayload(), vpsUninstallScript: script }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/vps/uninstall`) {
          const body = await readJsonObject(request, 8192)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          logger.info('vps uninstall requested host=%s sshUser=%s sshPort=%d',
            String(body.serverAddress), String(body.sshUser), Number(body.sshPort))
          const removal = await remoteProviders.mutate(async () => {
            const savedTarget = mergeSavedFrpTarget(body, frpConfig.settings())
            const result = await uninstallVps(savedTarget.serverAddress, {
              serverPort: savedTarget.serverPort,
              ...(body.certName === undefined || body.certName === '' ? {} : { certName: body.certName }),
            }, parseVpsDeploymentInput({
              sshUser: body.sshUser,
              sshPort: body.sshPort,
              ...(body.sshKeyPath === undefined ? {} : { sshKeyPath: body.sshKeyPath }),
              hostFingerprints: body.hostFingerprints,
            }), {
              log(event, fields) { logger.info('vps uninstall event=%s fields=%o', event, fields) },
            })
            logger.info('vps uninstall completed host=%s checks=%d', result.serverAddress, result.checks.length)
            return result
          })
          sendJson(response, 200, { ...remotePayload(), vpsUninstall: removal }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/frp/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async () => {
            await remoteControllers.frp.setEnabled(false)
            await settleCleanupSteps([
              () => frpComponent.purge().then(() => undefined),
              () => frpConfig.purge().then(() => undefined),
              () => purgeFrpIngressCertificates(remoteDeviceFile, stateDirectory),
            ])
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          const body = await readJsonObject(request, 4096)
          const running = body.running
          if (typeof running !== 'boolean') throw new HttpError(400, 'bad_request')
          // 远程开关必须在所选通道完成配置后开启；后端按通道强制校验，避免绕过 UI。
          if (running) {
            const selected = remoteProviders.selected
            if (selected === 'frp') {
              if (frpConfig.status().configured !== true) throw new HttpError(409, 'remote_config_required')
              if (frpComponent.status().installed !== true) throw new HttpError(409, 'frp_component_missing')
            } else if (selected === 'cpolar') {
              if (cpolarComponent.status().installed !== true) throw new HttpError(409, 'cpolar_component_missing')
              if (cpolarComponent.status().configured !== true) throw new HttpError(409, 'cpolar_config_missing')
            } else if (selected === 'cloudflared') {
              if (cloudflaredComponent.status().installed !== true) throw new HttpError(409, 'cloudflared_component_missing')
            } else if (selected === 'origin') {
              if (originController.mode() === 'managed') {
                if (caddyComponent.status().installed !== true) throw new HttpError(409, 'caddy_component_unavailable')
                if (caddyConfig.status().configured !== true) throw new HttpError(409, 'origin_config_missing')
              } else if (originConfig.status().configured !== true) {
                throw new HttpError(409, 'origin_config_missing')
              }
            }
          }
          await remoteProviders.mutate(async controller => controller.setEnabled(running))
          syncHostRemoteAccess()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reconnect`) {
          await readJsonObject(request, 4096)
          await remoteProviders.mutate(async controller => controller.reconnect())
          syncHostRemoteAccess()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reset`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteProviders.mutate(async controller => {
            await controller.reset()
            await rm(remoteDeviceFile, { force: true })
          })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/remote/`)) {
          const active = remoteController().gateway()
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/remote`, authenticateDesktopAdmin).handler(request, response)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/lan/`)) {
          const active = lanGateway
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/lan`, authenticateDesktopAdmin).handler(request, response)
          return
        }
        const active = lanGateway
        if (active === undefined) throw new HttpError(409, 'gateway_stopped')
        await active.localAdminRoute(LOCAL_ADMIN_PREFIX, authenticateDesktopAdmin).handler(request, response)
      } catch (error) {
        logger.warn('admin route %s %s denied origin=%s host=%s site=%s desktop=%s error=%s', request.method ?? '', request.url ?? '', String(request.headers.origin ?? ''), String(request.headers.host ?? ''), String(request.headers['sec-fetch-site'] ?? ''), String(authenticateDesktopAdmin(request)), String(error))
        const mapped = mapAdminError(error)
        if (response.headersSent) response.destroy()
        else sendFailure(response, mapped.status, mapped.code, false)
      }
    },
  }

  await ctx.effect(async () => {
    const unregister = ctx.webServer.register(adminRoute)
    const stopAdmin = (): void => { adminClosing = true; unregister() }
    const drainRemoteWork = async (): Promise<void> => {
      const draining = remoteProviders.close()
      caddyController.cancelPendingStart()
      await settleCleanupSteps([
        () => caddyComponent.close(),
        () => draining,
      ])
    }
    const disposeMobileCommand = ctx.commands.register({
      name: 'yym',
      description: '定制手机界面或添加电脑能力',
      input: { hint: '<要做什么>' },
      handler: async ({ agent, rawInput }) => {
        const task = rawInput.trim()
        if (task === '') return { kind: 'error', text: '请带上需求，例如：/yym 把手机端改成深色主题' }
        // Collect the current customization state so the guide does not
        // overwrite earlier /yym work blindly.
        const hostStates = new Map(mobileAccess.hostStatus().hosts.map(host => [host.id, host]))
        const state: MobileGuideState = {
          directory: stateDirectory,
          hasCustomCss: await existsRegularFile(template.customCssFile),
          hasCustomJs: await existsRegularFile(template.customScriptFile),
          extensions: mobileAccess.manifest().map(entry => {
            const host = hostStates.get(entry.id)
            return { id: entry.id, name: entry.name, version: entry.version,
              ...(host === undefined ? {} : { executionMode: host.mode, executionState: host.state }) }
          }),
          failedExtensionCount: mobileAccess.status().failed,
        }
        const guide = buildMobileGuide(state)
        // A plugin-source message renders as a collapsed context-injection row
        // (label "dsh-mobile", one-line notice summary) instead of a user bubble,
        // while steering still wakes the agent with the full guide as input.
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: `${guide}\n\n用户需求：${task}` }],
          source: {
            kind: 'plugin:dsh-mobile',
            form: 'notice',
            summary: boundContextSummary(`/yym ${task}`),
          },
        }))
        return { kind: 'success', text: '已把需求交给 DSH 处理，改动会在手机端几秒内生效。' }
      },
    })
    try {
      await withTimeout(mobileAccess.startLocal(template.extensionsDir, ctx, { hostExecution: template.hostExecution }), 5000, "startLocal")
      await withTimeout(lanController.initialize(), 5000, "lanController.initialize")
      const stores: Record<RemoteProvider, JsonMobileAccessControlStore> = {
        tailscale: tailscaleStore,
        cpolar: cpolarStore,
        cloudflared: cloudflaredStore,
        frp: frpStore,
        origin: originStore,
      }
      const prepared = await prepareDisabledRemoteProviders(remoteProviders.selected, stores)
      for (const provider of REMOTE_PROVIDERS) {
        if (provider === remoteProviders.selected) await remoteControllers[provider].initialize()
        else await remoteControllers[provider].initialize(prepared.get(provider))
      }
      // Broadcast discovery degrades silently when its UDP port cannot be bound, which
      // otherwise leaves "the phone cannot find this computer" with no visible cause.
      const lanDiscovery = lanGateway?.discoveryStatus()
      if (lanDiscovery !== undefined && !lanDiscovery.broadcast) {
        logger.warn(
          'broadcast discovery is unavailable (%s); mDNS is still published, so pair manually or free the UDP port',
          lanDiscovery.errorCode ?? 'unknown_cause',
        )
      }
      if (lanDiscovery?.mobileAssetsErrorCode !== undefined) {
        logger.warn(
          'a bundled mobile asset is missing (%s); the phone frontend will serve without it',
          lanDiscovery.mobileAssetsErrorCode,
        )
      }
    } catch (error) {
      try {
        await settleCleanupSteps([
          stopAdmin,
          drainRemoteWork,
          () => trustedNetworksWrite,
          disposeMobileCommand,
          disposeTaskEvents,
          async () => {
            const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
            const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
            if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
          },
          () => {
            clearInterval(deviceRefreshTimer)
            return p2pGateway?.close()
          },
          () => lanController.close(),
          () => metasteerAccount.close(),
          () => sharedAccess.close(),
          () => mobileAccess.stopLocal(),
          unregisterBuiltin,
        ])
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'DSH Mobile initialization and cleanup failed')
      }
      throw error
    }
    return async () => {
      await settleCleanupSteps([
        stopAdmin,
        drainRemoteWork,
        () => trustedNetworksWrite,
        disposeMobileCommand,
        disposeTaskEvents,
        async () => {
          const results = await Promise.allSettled(Object.values(remoteControllers).map(controller => controller.close()))
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown)
          if (failures.length > 0) throw new AggregateError(failures, 'remote provider cleanup failed')
        },
        async () => {
          clearInterval(deviceRefreshTimer)
          await p2pGateway?.close()
        },
        () => lanController.close(),
        () => metasteerAccount.close(),
        () => sharedAccess.close(),
        () => mobileAccess.stopLocal(),
        unregisterBuiltin,
      ])
    }
  }, 'dsh-mobile: independent LAN and selectable remote providers with /yym command')
}

/** Diagnostic wrapper: surface any activation-time failure with a stack trace. */
export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  const started = Date.now()
  try {
    await applyImpl(ctx, config)
  } catch (error) {
    ctx.logger('dsh-mobile').error('apply failed after %d ms: %o', Date.now() - started, error)
    throw error
  }
}
