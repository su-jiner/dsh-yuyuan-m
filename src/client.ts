// 浏览器端控制面板的 React 实现（配对、局域网、远程访问、设备管理、设置等）。
// 文件很长，按卡片区块阅读即可。

import { createElement, useEffect, useState, useSyncExternalStore } from 'react'
import {
  DIAGNOSTIC_REASON_MESSAGES,
  LOCALIZED_DIAGNOSTIC_COPY,
  MOBILE_CONTROL_MESSAGES,
  type MobileControlLocale,
} from './client-messages.js'
import { createRestrictedFrpServerTemplate } from './frp-template.js'
import { createFrpAttachFrpcToml, createFrpAttachTemplate } from './frp-attach.js'
import { parseFrpSettings, type FrpSettings } from './frp-config.js'
import { installNativeMobileSurface, NATIVE_MOBILE_STYLES, resolveNativeMobileLanguage } from './native-mobile.js'
import { installVoiceSession } from './voice-session.js'
import { installMobileFontPreference, MobileFontSizeRow } from './mobile-font.js'
import { MobileDisplayScaleRow } from './mobile-display-scale.js'
import { MobileNativeSettingsActionController, type MobileNativeSettingsAction } from './mobile-native-settings-action.js'
import { CLIENT_MODULE_STYLES, ClientModuleSettingsRow, closeClientModuleDialog, disposeClientModuleDialogs } from './client-module-ui.js'
import { isDesktopAdminSurface, localAdminRequestHeaders } from './local-admin-host.js'
import { fireDeviceRevoked, fireTaskNotifyEvent, isDeviceRevokedPayload, parseTaskNotifyPayload, taskCompletionTag } from './task-notify.js'
import { EXTENSION_RECOVERY_STYLES, installExtensionRecoveryControl } from './extension-recovery-ui.js'
import { invokeBoundNativeCapability } from './native-capability.js'
import { pickBrowserFiles } from './browser-file-picker.js'
import { createMobileAssetLoadReporter, ownsMobileCustomization, readMobileAssetText, type MobileAssetLoadFailure } from './mobile-custom-assets.js'
import { EXTENSION_LIMITS, LEGACY_CUSTOM_ASSET_LIMIT } from './extension-limits.js'
import { HOST_BRAND_DATA_URI } from './brand-asset.js'
import { MASCOT_DATA_URI } from './mascot-asset.js'
import { HOST_AVATAR_DATA_URIS } from './account-avatars.js'

export { DIAGNOSTIC_REASON_MESSAGES, LOCALIZED_DIAGNOSTIC_COPY, MOBILE_CONTROL_MESSAGES } from './client-messages.js'
export type { MobileControlLocale } from './client-messages.js'

/**
 * Remote provider names the control UI knows about.
 *
 * This mirrors the server-side union in `src/remote.ts`, which cannot be imported
 * here because it pulls in Node-only modules. An unrecognized value from the
 * host falls back to the built-in provider, so a missing name would silently
 * render another provider's wording instead of failing loudly.
 */
export type MobileRemoteProvider = 'tailscale' | 'cpolar' | 'cloudflared' | 'frp' | 'origin'

/** Map a host-reported provider onto the UI union, defaulting to the built-in one. */
export function parseMobileRemoteProvider(value: unknown): MobileRemoteProvider {
  return value === 'cpolar' || value === 'cloudflared' || value === 'frp' || value === 'origin'
    ? value
    : 'tailscale'
}

interface ClientContext {
  effect(effect: () => void | (() => void), label?: string): void
  get(name: 'connection'): MobileConnectionHandle
  get(name: string): unknown
  slots: {
    inject(key: string, callback: () => (() => void)): () => void
    register<Props>(options: { name: string; id: string; order?: number; priority?: number; label?: string }, component: (props: Props) => unknown): () => void
  }
}

interface MobileConnectionHandle {
  isLoopback: boolean
}

interface MobileExtensionContext {
  readonly document: Document
  readonly request: (path: string, init?: RequestInit) => Promise<Response>
  readonly root: HTMLElement
  readonly window: Window
}

type MobileExtensionMount = (context: MobileExtensionContext) => void | (() => void)
type MobileSurfacePlacement = 'page' | 'sidebar-action' | 'header-action' | 'composer-dock' | 'settings-section' | 'overlay'

/**
 * Set a surface's visibility; opening a page or overlay brings it to the front.
 * @param container - the registered surface element.
 * @param open - whether to show it.
 */
export function setMobileSurfaceOpen(container: HTMLElement, open: boolean): void {
  container.hidden = !open
  if (open && container.isConnected
    && (container.dataset.dshMobileSurfacePlacement === 'page' || container.dataset.dshMobileSurfacePlacement === 'overlay')) {
    container.parentElement?.append(container)
  }
}

function visibleBackLayer(view: Window, element: HTMLElement): boolean {
  if (!element.isConnected || element.hidden || element.closest('[hidden],[inert],[aria-hidden="true"]') !== null) return false
  const style = view.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
}

/**
 * Consume page-level surfaces and dismissible DSH overlays before layout navigation.
 * Composer model popups use DSH's Escape handling to return from a pane before closing.
 * @param view - the page window receiving the native Back request.
 * @param page - the current DSH document.
 * @param blocked - feedback for a foreground layer without a safe close action.
 * @returns a disposer for the capture listener.
 */
export function installMobileNativeBack(view: Window, page: Document, blocked: () => void): () => void {
  const onBack = (event: Event): void => {
    if (!event.cancelable || event.defaultPrevented) return
    const claim = (): void => { event.preventDefault(); event.stopImmediatePropagation() }
    if (closeClientModuleDialog()) { claim(); return }
    const surfaces = [...page.querySelectorAll<HTMLElement>('[data-dsh-mobile-surface-placement="page"], [data-dsh-mobile-surface-placement="overlay"]')]
    const surface = surfaces.filter(element => visibleBackLayer(view, element)).at(-1)
    if (surface !== undefined) {
      setMobileSurfaceOpen(surface, false)
      claim()
      return
    }

    const modelPopups = new Map<HTMLElement, HTMLElement>()
    for (const trigger of page.querySelectorAll<HTMLElement>('[data-dsh-mobile-composer-model-trigger][aria-expanded="true"]')) {
      const popupId = trigger.getAttribute('aria-controls')
      const popup = popupId === null ? null : page.getElementById(popupId)
      if (popup !== null && visibleBackLayer(view, trigger) && visibleBackLayer(view, popup)
        && (popup.getAttribute('role') === 'menu' || popup.getAttribute('role') === 'group')) {
        modelPopups.set(popup, trigger)
      }
    }
    const modalSelector = '[role="dialog"][aria-modal="true"], [role="menu"], [role="group"][id]'
    const layers = [...page.querySelectorAll<HTMLElement>(modalSelector)].filter(element => visibleBackLayer(view, element)
      && (element.getAttribute('role') !== 'group' || modelPopups.has(element)))
    const top = layers.at(-1)
    if (top === undefined) return
    claim()
    const modelEntry = [...modelPopups].find(([popup]) => popup.contains(top))
    if (modelEntry !== undefined) {
      const [modelPopup, trigger] = modelEntry
      // Overlapping foreign layers do not establish that the model popup is foreground.
      if (layers.some(layer => !modelPopup.contains(layer))) { blocked(); return }
      const focused = page.activeElement
      const target = focused !== null && modelPopup.contains(focused) ? focused : trigger
      const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
      target.dispatchEvent(escape)
      if (!escape.defaultPrevented) blocked()
      return
    }
    if (top.getAttribute('role') === 'dialog') {
      const wrapper = top.parentElement
      const mask = wrapper?.firstElementChild as HTMLElement | null | undefined
      const maskStyle = mask === undefined || mask === null ? undefined : view.getComputedStyle(mask)
      if (wrapper?.getAttribute('role') === 'presentation' && wrapper.children.length === 2
        && wrapper.lastElementChild === top && mask?.tagName === 'DIV'
        && mask.getAttribute('aria-hidden') === 'true' && mask.isConnected && !mask.hidden
        && maskStyle?.display !== 'none' && maskStyle?.visibility !== 'hidden' && mask.getClientRects().length > 0) {
        mask.click()
        return
      }
    } else if (top.getAttribute('data-menu-material') === 'translucent'
      && layers.filter(layer => layer.getAttribute('role') === 'menu').length === 1) {
      // DSH Menu closes on an outside pointerdown. Dispatch on the document,
      // never on an arbitrary menu item or third-party action.
      page.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      return
    }
    blocked()
  }
  const capture = { capture: true }
  view.addEventListener('dsh-mobile:native-back', onBack, capture)
  return () => { view.removeEventListener('dsh-mobile:native-back', onBack, capture) }
}

interface MobileSurface {
  readonly id: string
  readonly placement: MobileSurfacePlacement
  readonly label: string
  mount(container: HTMLElement): void | (() => void)
}
interface MobileClientApi {
  readonly host: {
    invoke(action: string, input: unknown): Promise<unknown>
    fetch(path: string, init?: RequestInit): Promise<Response>
    assetUrl(path: string): string
  }
  readonly ui: {
    registerSurface(surface: MobileSurface): () => void
    open(surfaceId: string): void
    close(surfaceId: string): void
    toast(message: string): void
  }
  readonly native: {
    capabilities(): Promise<readonly string[]>
    invoke(action: string, input?: unknown): Promise<unknown>
  }
  readonly signal: AbortSignal
  readonly document: Document
  readonly window: Window
}
interface MobileClientDefinition {
  readonly apiVersion: 1
  readonly id: string
  activate(api: MobileClientApi): void | (() => void) | Promise<void | (() => void)>
}

declare global {
  interface Window {
    dshMobile?: {
      register(mount: MobileExtensionMount): void
      define(definition: MobileClientDefinition): void
    }
    __DSH_MOBILE_FRONTEND__?: 'dedicated'
    __DSH_MOBILE_NATIVE__?: {
      capabilities(): Promise<readonly string[]> | readonly string[]
      invoke(action: string, input?: unknown): Promise<unknown>
    }
    __DSH_MOBILE_KEYBOARD_STATE__?: { readonly imeVisible: boolean; readonly noHardwareKeyboard: boolean } | null
  }
}

const queuedDefinitions: MobileClientDefinition[] = []
let queuedLegacyMount: MobileExtensionMount | undefined
if (typeof window !== 'undefined' && window.dshMobile === undefined) {
  window.dshMobile = {
    register: mount => { queuedLegacyMount = mount },
    define: definition => { queuedDefinitions.push(definition) },
  }
}

export function selectMobileControlLocale(documentLanguage = '', navigatorLanguages: readonly string[] = []): MobileControlLocale {
  for (const value of [documentLanguage, ...navigatorLanguages]) {
    const language = value.trim().toLowerCase().split(/[-_]/u)[0]
    if (language === 'it' || language === 'en' || language === 'zh') return language
  }
  return 'en'
}

export function selectedMobileControlLocale(): MobileControlLocale {
  return selectMobileControlLocale(document.documentElement.lang, navigator.languages?.length ? navigator.languages : [navigator.language])
}

/**
 * Guidance when an open third-party layer has no safe close action.
 * @param locale - current Mobile UI language.
 * @returns localized guidance.
 */
export function mobileBackBlockedMessage(locale: MobileControlLocale): string {
  const messages: Record<MobileControlLocale, string> = {
    en: 'Close the open panel first.',
    it: 'Chiudi prima il pannello aperto.',
    zh: '请先关闭当前弹层。',
  }
  return messages[locale]
}

/** Remount one plugin-owned surface when DSH changes the document language. */
export function installDshLanguageBoundSurface(install: () => () => void): () => void {
  let locale = selectedMobileControlLocale()
  let dispose = install()
  const observer = new MutationObserver(() => {
    const next = selectedMobileControlLocale()
    if (next === locale) return
    dispose()
    locale = next
    dispose = install()
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  return () => {
    observer.disconnect()
    dispose()
  }
}

function controlTranslator(locale = selectedMobileControlLocale()): (key: string, values?: Readonly<Record<string, string | number>>) => string {
  const messages = MOBILE_CONTROL_MESSAGES as Record<MobileControlLocale, Record<string, string>>
  return (key, values = {}) => {
    const template = messages[locale][key] ?? messages.en[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (_match: string, name: string) => String(values[name] ?? `{${name}}`))
  }
}

export function normalizeDiagnosticOverall(value: unknown): 'ok' | 'attention' | 'error' {
  return value === 'ok' ? 'ok' : value === 'attention' ? 'attention' : 'error'
}

export function normalizeDiagnosticStatus(value: unknown): 'ok' | 'warning' | 'error' | 'info' {
  return value === 'ok' || value === 'warning' || value === 'error' || value === 'info' ? value : 'error'
}

export function diagnosticOverallForChecks(value: unknown, statuses: readonly unknown[]): 'ok' | 'attention' | 'error' {
  const normalized = statuses.map(normalizeDiagnosticStatus)
  const payloadOverall = normalizeDiagnosticOverall(value)
  if (payloadOverall === 'error' || normalized.includes('error')) return 'error'
  if (payloadOverall === 'attention' || normalized.includes('warning')) return 'attention'
  return 'ok'
}

export function validateDiagnosticChecks(value: unknown): { readonly entries: readonly Record<string, unknown>[]; readonly malformed: boolean } {
  if (!Array.isArray(value)) return { entries: [], malformed: true }
  const entries: Record<string, unknown>[] = []
  let malformed = false
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) { malformed = true; continue }
    entries.push(candidate as Record<string, unknown>)
  }
  return { entries, malformed }
}

export function diagnosticEntriesForRender(data: Readonly<Record<string, unknown>>): readonly Record<string, unknown>[] {
  const overallKnown = data.overall === 'ok' || data.overall === 'attention' || data.overall === 'error'
  const validated = validateDiagnosticChecks(data.checks)
  const statusesKnown = validated.entries.every(entry => entry.status === 'ok' || entry.status === 'warning' || entry.status === 'error' || entry.status === 'info')
  if (!overallKnown || validated.malformed || validated.entries.length === 0 || !statusesKnown) {
    throw new TypeError('diagnostics envelope is unavailable')
  }
  return validated.entries
}

export function renderDiagnosticPayloadSafely(
  data: Record<string, unknown>,
  render: (data: Record<string, unknown>) => void,
  onFailure: (error: unknown) => void,
): void {
  try { render(data) } catch (error) { onFailure(error) }
}

export function diagnosticServerCopy(entry: Readonly<Record<string, unknown>>): { readonly label: string; readonly detail: string; readonly action: string } {
  return {
    label: typeof entry.label === 'string' ? entry.label : '',
    detail: typeof entry.detail === 'string' ? entry.detail : '',
    action: typeof entry.action === 'string' ? entry.action : '',
  }
}

/**
 * Match DSH's client-side privilege hint to the authenticated mobile gateway.
 * The gateway authenticates the paired device and forwards allowed requests to
 * DSH's loopback listener, so settings RPCs receive the same Host-side checks
 * as the desktop page even though the phone's visible URL is a LAN address.
 */
export function trustAuthenticatedGatewayConnection(connection: MobileConnectionHandle): () => void {
  const previous = connection.isLoopback
  connection.isLoopback = true
  return () => { connection.isLoopback = previous }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  return node
}

interface MobileSwitchComputerCopy {
  readonly title: string
  readonly description: string
  readonly action: string
  readonly busy: string
  readonly retry: string
  readonly error: string
}

function mobileSwitchComputerCopy(locale: MobileControlLocale): MobileSwitchComputerCopy {
  if (locale === 'zh') return {
    title: '切换电脑',
    description: '返回已配对设备列表，选择要打开的电脑。',
    action: '切换电脑',
    busy: '正在切换…',
    retry: '重试',
    error: '切换失败，请重试。',
  }
  if (locale === 'it') return {
    title: 'Cambia computer',
    description: 'Torna all’elenco dei computer associati e scegli quale aprire.',
    action: 'Cambia computer',
    busy: 'Cambio in corso…',
    retry: 'Riprova',
    error: 'Cambio non riuscito. Riprova.',
  }
  return {
    title: 'Switch computer',
    description: 'Return to the paired-device list and choose a computer to open.',
    action: 'Switch computer',
    busy: 'Switching…',
    retry: 'Retry',
    error: 'Could not switch computers. Try again.',
  }
}

function useMobileNativeSettingsAction(action: MobileNativeSettingsAction) {
  const [controller] = useState(() => new MobileNativeSettingsActionController(action, () => window.__DSH_MOBILE_NATIVE__))
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    controller.start()
    window.addEventListener('dsh-mobile-native-ready', controller.refresh)
    return () => {
      window.removeEventListener('dsh-mobile-native-ready', controller.refresh)
      controller.stop()
    }
  }, [controller])
  return { ...snapshot, invoke: controller.invoke }
}

/** Render the native-app-only action in DSH's General settings row style. */
function MobileSwitchComputerRow(): unknown {
  const { supported, state, invoke } = useMobileNativeSettingsAction('mobile.switch-computer')
  if (!supported) return null
  const locale = selectedMobileControlLocale()
  const copy = mobileSwitchComputerCopy(locale)
  // Native navigation owns the successful WebView replacement.
  const busy = state === 'busy' || state === 'success'
  return createElement('div', { className: 'dsh-mobile-settings_row', lang: locale },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, state === 'error' ? copy.error : copy.description),
    ),
    createElement('button', {
      type: 'button',
      className: 'dsh-mobile-settings_selector',
      disabled: busy,
      'aria-busy': busy ? 'true' : undefined,
      onClick: invoke,
    }, busy ? copy.busy : state === 'error' ? copy.retry : copy.action),
  )
}

interface MobileTaskNotificationCopy {
  readonly title: string
  readonly description: string
  readonly action: string
  readonly busy: string
  readonly success: string
  readonly reopen: string
  readonly error: string
  readonly retry: string
}

function mobileTaskNotificationCopy(locale: MobileControlLocale): MobileTaskNotificationCopy {
  if (locale === 'zh') return {
    title: '任务通知',
    description: '在 Android 系统中开启任务完成和待确认提醒。',
    action: '通知设置',
    busy: '正在打开…',
    success: '请在系统提示或设置中确认任务通知权限。',
    reopen: '重新打开',
    error: '无法打开通知设置，请重试。',
    retry: '重试',
  }
  if (locale === 'it') return {
    title: 'Notifiche delle attività',
    description: 'Attiva gli avvisi Android per le attività completate o in attesa di conferma.',
    action: 'Impostazioni notifiche',
    busy: 'Apertura…',
    success: 'Conferma il permesso nella richiesta o nelle impostazioni di sistema.',
    reopen: 'Riapri',
    error: 'Impossibile aprire le impostazioni delle notifiche. Riprova.',
    retry: 'Riprova',
  }
  return {
    title: 'Task notifications',
    description: 'Enable Android reminders for completed tasks and pending confirmation.',
    action: 'Notification settings',
    busy: 'Opening…',
    success: 'Confirm notification access in the system prompt or settings.',
    reopen: 'Open again',
    error: 'Could not open notification settings. Try again.',
    retry: 'Retry',
  }
}

/** Render the Android-only notification permission entry in DSH General settings. */
function MobileTaskNotificationRow(): unknown {
  const { supported, state, invoke } = useMobileNativeSettingsAction('notification.settings')
  if (!supported) return null
  const locale = selectedMobileControlLocale()
  const copy = mobileTaskNotificationCopy(locale)
  return createElement('div', { className: 'dsh-mobile-settings_row', lang: locale },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' },
        state === 'success' ? copy.success : state === 'error' ? copy.error : copy.description),
    ),
    createElement('button', {
      type: 'button',
      className: 'dsh-mobile-settings_selector',
      disabled: state === 'busy',
      'aria-busy': state === 'busy' ? 'true' : undefined,
      onClick: invoke,
    }, state === 'busy' ? copy.busy : state === 'success' ? copy.reopen : state === 'error' ? copy.retry : copy.action),
  )
}

const CONTROL_REQUEST_TIMEOUT_MS = 15_000
const LONG_CONTROL_REQUEST_TIMEOUT_MS = 210_000
const GITHUB_RELEASES_URL = 'https://github.com/saya-ch/dsh-mobile/releases'
const CONTROL_PANEL_ID = 'dsh-mobile-control-panel'

export interface ClientReleaseInfo {
  readonly updateAvailable: boolean
  readonly latestVersion?: string
  readonly androidVersion?: string
  readonly androidDownloadUrl: string
  /** Trimmed release notes body for the preview card (best effort). */
  readonly releaseNotes?: string
}

function releaseVersion(value: unknown): string | undefined {
  return typeof value === 'string'
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)
    ? value
    : undefined
}

/** Reduce the loopback release response to trusted text and download metadata. */
export function clientReleaseInfo(data: Readonly<Record<string, unknown>>): ClientReleaseInfo {
  const latestVersion = releaseVersion(data.latestVersion)
  const androidVersion = releaseVersion(data.androidVersion)
  const expectedAndroidDownloadUrls = androidVersion === undefined
    ? []
    : ['v', 'android-v'].map(prefix => `${GITHUB_RELEASES_URL}/download/${prefix}${androidVersion}/dsh-mobile-android-v${androidVersion}.apk`)
  const androidDownloadUrl = typeof data.androidDownloadUrl === 'string' && expectedAndroidDownloadUrls.includes(data.androidDownloadUrl)
    ? data.androidDownloadUrl
    : GITHUB_RELEASES_URL
  return {
    updateAvailable: data.updateAvailable === true && latestVersion !== undefined,
    ...(latestVersion === undefined ? {} : { latestVersion }),
    ...(androidVersion === undefined ? {} : { androidVersion }),
    androidDownloadUrl,
    ...(typeof data.releaseNotes === 'string' && data.releaseNotes !== '' ? { releaseNotes: data.releaseNotes.slice(0, 4000) } : {}),
  }
}

async function requestJson(
  path: string,
  init?: RequestInit,
  timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  const upstreamSignal = init?.signal
  const abortFromUpstream = (): void => { controller.abort(upstreamSignal?.reason) }
  if (upstreamSignal?.aborted === true) abortFromUpstream()
  else upstreamSignal?.addEventListener('abort', abortFromUpstream, { once: true })
  const timer = window.setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(path, {
      ...init,
      signal: controller.signal,
      headers: localAdminRequestHeaders(init, location),
    })
    const body = await response.json() as Record<string, unknown>
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`)
    return body
  } catch (error) {
    if (controller.signal.aborted && upstreamSignal?.aborted !== true) {
      throw new Error(controlTranslator()('requestTimeout'))
    }
    throw error
  } finally {
    clearTimeout(timer)
    upstreamSignal?.removeEventListener('abort', abortFromUpstream)
  }
}

function officialFunnelSetupUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) return ''
  let url: URL
  try { url = new URL(value) } catch { return '' }
  const normalized = url.toString().replace(/\/$/u, '')
  if (normalized === 'https://tailscale.com/s/no-funnel' || normalized === 'https://tailscale.com/s/https') return normalized
  if (url.protocol !== 'https:' || url.hostname !== 'login.tailscale.com' || url.port !== ''
    || url.username !== '' || url.password !== '') return ''
  return url.toString()
}

/** Build the copy-only restricted VPS template without sending the token to the host API. */
export function createFrpServerTemplateForClipboard(serverPort: number, token: string, publicOrigin: string): string {
  return createRestrictedFrpServerTemplate(serverPort, token, publicOrigin)
}

/** Raw attach form values exactly as typed in the panel. */
export interface FrpAttachClipboardForm {
  readonly serverAddress: string
  readonly serverPort: number
  readonly token: string
  readonly publicOrigin: string
  readonly entryTls: 'public-ip-cert' | 'self-signed'
  readonly vhostHttpPort?: number
  readonly publicPort?: number
}

/**
 * Options of the two attach artefacts the panel builds locally.
 *
 * `revealToken` defaults to false, so the ordinary copy button always produces
 * masked text. Only the dedicated reveal action sets it, and its result goes
 * straight to the clipboard — never into a stored state, a log, or localStorage.
 */
export interface FrpAttachClipboardOptions {
  readonly revealToken?: boolean
  /**
   * Installation-derived proxy name reported by the host's FRP configuration.
   *
   * The panel rebuilds the token-bearing frpc.toml locally (the saved token never
   * leaves the host), so it needs the same name the provider writes; without it
   * the copied file would register the legacy fixed name and collide on a shared
   * frps. Omitted only by legacy callers.
   */
  readonly proxyName?: string
}

/**
 * Validate the panel form with the same parser the host uses, so a runbook can
 * never describe a topology the provider would later refuse to start.
 */
function attachClipboardSettings(form: FrpAttachClipboardForm): FrpSettings {
  return parseFrpSettings({
    serverAddress: form.serverAddress,
    serverPort: form.serverPort,
    token: form.token,
    publicOrigin: form.publicOrigin,
    mode: 'attach',
    entryTls: form.entryTls,
    ...(form.entryTls === 'self-signed' || form.vhostHttpPort === undefined
      ? {}
      : { vhostHttpPort: form.vhostHttpPort }),
    ...(form.publicPort === undefined ? {} : { publicPort: form.publicPort }),
  })
}

/**
 * Build the copy-only attach runbook locally, so the shared token never leaves
 * the browser: the panel only ever copies text out. The text is masked by
 * default; `options.revealToken` is the explicit opt-in.
 */
export function createFrpAttachTemplateForClipboard(
  form: FrpAttachClipboardForm,
  options: FrpAttachClipboardOptions = {},
): string {
  return createFrpAttachTemplate(attachClipboardSettings(form), options)
}

/**
 * The frpc.toml exactly as the plugin writes it (0600), for the panel's explicit
 * reveal action only. Every other path keeps the token masked.
 */
export function createFrpAttachFrpcTomlForClipboard(
  form: FrpAttachClipboardForm,
  options: FrpAttachClipboardOptions = {},
): string {
  return createFrpAttachFrpcToml(attachClipboardSettings(form), options)
}

/**
 * Attach-mode validation for the panel. The parser is the single source of
 * truth, so the panel reports exactly the codes the host would return instead of
 * duplicating the rules (and drifting from them).
 */
export function frpAttachFormErrorCode(form: FrpAttachClipboardForm): string | undefined {
  try {
    createFrpAttachTemplateForClipboard(form)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : 'frp_settings_invalid'
  }
}

const ORIGIN_ERROR_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  origin_public_origin_invalid: 'originPublicOriginInvalid',
  origin_listen_host_invalid: 'originListenHostInvalid',
  origin_listen_port_invalid: 'originListenPortInvalid',
  origin_listen_port_reserved: 'originListenPortReserved',
  origin_allowed_cidrs_invalid: 'originAllowedCidrsInvalid',
  origin_settings_invalid: 'originSettingsInvalid',
  origin_config_missing: 'originConfigMissing',
  origin_config_invalid: 'originConfigInvalid',
  origin_config_target_invalid: 'originConfigTargetInvalid',
  origin_controller_unavailable: 'originControllerUnavailable',
  origin_listen_port_in_use: 'originPortInUse',
  origin_listen_address_unavailable: 'originAddressUnavailable',
  origin_gateway_start_failed: 'originStartFailed',
}

/** Provider failure codes shared by status, failed requests, and diagnostics. */
const REMOTE_ERROR_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  funnel_permission_required: 'funnelPermission',
  funnel_https_required: 'funnelHttps',
  funnel_start_failed: 'funnelStart',
  funnel_start_timeout: 'funnelTimeout',
  funnel_state_invalid: 'funnelStateInvalid',
  cpolar_path_invalid: 'componentPathUnsafe',
  cloudflared_path_invalid: 'componentPathUnsafe',
  cloudflared_tunnel_path_invalid: 'componentPathUnsafe',
  frp_path_invalid: 'componentPathUnsafe',
  frp_config_path_invalid: 'componentPathUnsafe',
  frp_ingress_path_invalid: 'componentPathUnsafe',
  caddy_path_invalid: 'componentPathUnsafe',
  caddy_component_unavailable: 'caddyUnavailable',
  tailscale_dns_missing: 'tailscaleDnsMissing',
  gateway_start_failed: 'gatewayStartFailed',
  control_channel_failed: 'controlChannelFailed',
  cpolar_component_missing: 'cpolarMissing',
  cpolar_component_invalid: 'cpolarInvalid',
  cpolar_download_failed: 'cpolarDownloadFailed',
  cpolar_download_timeout: 'cpolarDownloadTimeout',
  cpolar_download_size_mismatch: 'cpolarIntegrityFailed',
  cpolar_download_hash_mismatch: 'cpolarIntegrityFailed',
  cpolar_executable_hash_mismatch: 'cpolarIntegrityFailed',
  cpolar_download_redirect_missing: 'cpolarDownloadFailed',
  cpolar_download_redirect_invalid: 'cpolarDownloadFailed',
  cpolar_download_redirect_rejected: 'cpolarDownloadFailed',
  cpolar_installer_missing: 'cpolarExtractFailed',
  cpolar_executable_missing: 'cpolarExtractFailed',
  cpolar_extract_failed: 'cpolarExtractFailed',
  cpolar_extract_tools_failed: 'cpolarExtractToolsFailed',
  cpolar_extract_archive_failed: 'cpolarExtractArchiveFailed',
  cpolar_extract_database_failed: 'cpolarExtractDatabaseFailed',
  cpolar_extract_cabinet_failed: 'cpolarExtractCabinetFailed',
  cpolar_extract_file_failed: 'cpolarExtractFileFailed',
  cpolar_storage_failed: 'cpolarStorageFailed',
  cpolar_config_missing: 'cpolarConfigMissing',
  cpolar_config_invalid: 'cpolarConfigInvalid',
  cpolar_port_unavailable: 'cpolarPortUnavailable',
  cpolar_launch_failed: 'cpolarLaunchFailed',
  cpolar_start_timeout: 'cpolarTimeout',
  cpolar_stopped: 'cpolarStopped',
  cpolar_exited: 'cpolarExited',
  cpolar_invalid_output: 'cpolarOutputInvalid',
  cpolar_invalid_origin: 'cpolarOriginInvalid',
  cloudflared_component_missing: 'cloudflaredMissing',
  cloudflared_component_invalid: 'cloudflaredInvalid',
  cloudflared_port_unavailable: 'cloudflaredPortUnavailable',
  cloudflared_launch_failed: 'cloudflaredLaunchFailed',
  cloudflared_start_timeout: 'cloudflaredTimeout',
  cloudflared_stopped: 'cloudflaredStopped',
  cloudflared_exited: 'cloudflaredExited',
  cloudflared_invalid_output: 'cloudflaredOutputInvalid',
  cloudflared_invalid_origin: 'cloudflaredOriginInvalid',
  cloudflared_tunnel_port_unavailable: 'cloudflaredTunnelPortUnavailable',
  cloudflared_tunnel_hostname_invalid: 'cloudflaredTunnelHostnameInvalid',
  cloudflared_tunnel_port_invalid: 'cloudflaredTunnelPortInvalid',
  cloudflared_tunnel_port_reserved: 'cloudflaredTunnelPortReserved',
  cloudflared_tunnel_token_invalid: 'cloudflaredTunnelTokenInvalid',
  cloudflared_tunnel_settings_invalid: 'cloudflaredTunnelSettingsInvalid',
  cloudflared_tunnel_config_missing: 'cloudflaredTunnelConfigMissing',
  cloudflared_tunnel_config_invalid: 'cloudflaredTunnelInvalid',
  cloudflared_tunnel_target_invalid: 'cloudflaredTunnelTargetInvalid',
  cloudflared_component_unsupported: 'cloudflaredComponentUnsupported',
  cloudflared_download_hash_mismatch: 'cloudflaredDownloadHashMismatch',
  cloudflared_download_size_mismatch: 'cloudflaredDownloadSizeMismatch',
  cloudflared_executable_hash_mismatch: 'cloudflaredExecutableHashMismatch',
  cloudflared_download_redirect_missing: 'cloudflaredDownloadRedirectMissing',
  cloudflared_download_redirect_invalid: 'cloudflaredDownloadRedirectInvalid',
  cloudflared_download_redirect_rejected: 'cloudflaredDownloadRedirectRejected',
  cloudflared_port_reservation_failed: 'cloudflaredPortReservationFailed',
  frp_component_missing: 'frpMissing',
  frp_component_invalid: 'frpInvalid',
  frp_config_missing: 'frpConfigMissing',
  frp_config_verify_failed: 'frpConfigVerifyFailed',
  frp_vhost_publicly_reachable: 'frpVhostPublic',
  frp_vhost_probe_failed: 'frpVhostProbeFailed',
  frp_launch_failed: 'frpLaunchFailed',
  frp_start_timeout: 'frpTimeout',
  frp_proxy_name_in_use: 'frpProxyNameInUse',
  frp_remote_port_in_use: 'frpRemotePortInUse',
  frp_proxy_start_failed: 'frpProxyStartFailed',
  frp_discovery_mismatch: 'frpDiscoveryMismatch',
  frp_discovery_invalid: 'frpDiscoveryInvalid',
  frp_stopped: 'frpStopped',
  frp_exited: 'frpExited',
  frp_attach_mode_requires_vhost_port: 'frpAttachModeRequiresVhostPort',
  frp_attach_cert_unknown: 'frpAttachCertUnknownError',
  frp_entry_tls_invalid: 'frpEntryTlsInvalid',
  frp_self_signed_requires_public_ipv4: 'frpSelfSignedRequiresPublicIpv4',
  frp_ingress_ca_expired: 'frpIngressCaExpired',
  frp_ingress_ca_invalid: 'frpIngressCaInvalid',
  frp_ingress_ca_changed: 'frpIngressCaChanged',
  frp_ingress_renewal_failed: 'frpIngressRenewalFailed',
  ...ORIGIN_ERROR_MESSAGE_KEYS,
}

const DIAGNOSTIC_CONTROLLER_ACTION_OVERRIDES: Readonly<Record<string, string>> = {
  component_missing: 'remoteUnavailableTailscale',
  sidecar_launch_failed: 'remoteUnavailableTailscale',
  sidecar_stopped: 'controlChannelFailed',
  sidecar_exited: 'controlChannelFailed',
}

/** Only codes with a specific diagnostic action use the status message key. */
const DIAGNOSTIC_CONTROLLER_ACTION_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(ORIGIN_ERROR_MESSAGE_KEYS),
  'funnel_permission_required', 'funnel_https_required', 'funnel_start_failed', 'funnel_start_timeout',
  'tailscale_dns_missing', 'control_channel_failed', 'gateway_start_failed',
  'cpolar_component_missing', 'cpolar_component_invalid', 'cpolar_config_missing', 'cpolar_config_invalid',
  'cpolar_extract_tools_failed', 'cpolar_extract_archive_failed', 'cpolar_extract_database_failed',
  'cpolar_extract_cabinet_failed', 'cpolar_extract_file_failed',
  'funnel_state_invalid',
  'cpolar_start_timeout', 'cpolar_stopped', 'cpolar_exited',
  'cloudflared_component_missing', 'cloudflared_component_invalid', 'cloudflared_component_unsupported',
  'cloudflared_port_unavailable', 'cloudflared_port_reservation_failed', 'cloudflared_launch_failed',
  'cloudflared_start_timeout', 'cloudflared_stopped', 'cloudflared_exited', 'cloudflared_invalid_origin',
  'cloudflared_tunnel_port_unavailable', 'cloudflared_tunnel_config_invalid', 'cloudflared_tunnel_target_invalid',
  'cloudflared_download_hash_mismatch', 'cloudflared_download_size_mismatch', 'cloudflared_executable_hash_mismatch',
  'frp_component_missing', 'frp_component_invalid', 'frp_config_missing', 'frp_config_verify_failed',
  'frp_vhost_publicly_reachable', 'frp_vhost_probe_failed', 'frp_launch_failed', 'frp_start_timeout',
  'frp_proxy_name_in_use', 'frp_remote_port_in_use', 'frp_proxy_start_failed',
  'frp_discovery_mismatch', 'frp_discovery_invalid', 'frp_stopped', 'frp_exited',
  'frp_attach_mode_requires_vhost_port', 'frp_attach_cert_unknown', 'frp_entry_tls_invalid',
  'frp_self_signed_requires_public_ipv4', 'frp_ingress_ca_expired', 'frp_ingress_ca_invalid',
  'frp_ingress_ca_changed', 'frp_ingress_renewal_failed',
])

/** Resolve the next-step text for a remote-controller diagnostic. */
export function diagnosticControllerAction(code: unknown, locale: MobileControlLocale, fallback: string): string {
  if (typeof code !== 'string') return fallback
  const key = (Object.prototype.hasOwnProperty.call(DIAGNOSTIC_CONTROLLER_ACTION_OVERRIDES, code)
    ? DIAGNOSTIC_CONTROLLER_ACTION_OVERRIDES[code] : undefined)
    ?? (DIAGNOSTIC_CONTROLLER_ACTION_CODES.has(code) ? REMOTE_ERROR_MESSAGE_KEYS[code] : undefined)
  return key === undefined ? fallback : controlTranslator(locale)(key)
}

/**
 * Localize a diagnostic entry, retaining Host text for unknown diagnostic reasons.
 * @param entry Diagnostic fields received from the control API.
 * @param locale Language of the mounted control panel.
 * @param versions Optional version fields from the diagnostic response.
 * @returns Detail and next-step text shared by the visible card and copied report.
 */
export function localizedDiagnosticEntryCopy(
  entry: Readonly<Record<string, unknown>>,
  locale: MobileControlLocale,
  versions?: unknown,
): { readonly detail: string; readonly action: string } {
  const t = controlTranslator(locale)
  const localeTag = locale === 'it' ? 'it-IT' : locale === 'zh' ? 'zh-CN' : 'en-US'
  const serverCopy = diagnosticServerCopy(entry)
  const reason = typeof entry.reason === 'string' ? entry.reason : ''
  const facts = entry.facts !== null && typeof entry.facts === 'object' ? entry.facts as Record<string, unknown> : {}
  const copyReason = facts.viaProxy === true && (reason === 'remote-ready' || reason === 'remote-rate-limited')
    ? `${reason}-via-proxy` : reason
  const catalog = DIAGNOSTIC_REASON_MESSAGES[locale] as Readonly<Record<string, readonly [string, string]>>
  const templates = Object.prototype.hasOwnProperty.call(catalog, copyReason) ? catalog[copyReason] : undefined
  if (templates === undefined) return serverCopy
  const providerNames: Record<string, string> = {
    tailscale: 'Tailscale Funnel', cpolar: 'cpolar', cloudflared: 'cloudflared',
    frp: t('frpName'), origin: t('originName'),
  }
  const providerId = typeof facts.provider === 'string' ? facts.provider : ''
  const controllerCode = typeof facts.controllerCode === 'string' ? facts.controllerCode : ''
  const controllerKey = Object.prototype.hasOwnProperty.call(REMOTE_ERROR_MESSAGE_KEYS, controllerCode)
    ? REMOTE_ERROR_MESSAGE_KEYS[controllerCode] : undefined
  const values: Record<string, string> = {
    provider: providerNames[providerId] ?? '',
    latencyMs: typeof facts.latencyMs === 'number' && Number.isFinite(facts.latencyMs) ? new Intl.NumberFormat(localeTag).format(facts.latencyMs) : '',
    interfaceName: typeof facts.interfaceName === 'string' ? facts.interfaceName : '',
    endpointSuffix: typeof facts.endpointSuffix === 'string' ? facts.endpointSuffix : '',
    controllerCode,
    sessions: typeof facts.sessions === 'number' && Number.isFinite(facts.sessions) ? String(facts.sessions) : '0',
  }
  const interpolate = (template: string): string => template.replace(/\{(\w+)\}/gu, (_match, key: string) => values[key] ?? '')
  let detail = reason === 'remote-controller-error' && controllerCode === '' ? t('remoteError') : interpolate(templates[0])
  let action = interpolate(templates[1])
  if (reason === 'versions-current') {
    const fields = versions !== null && typeof versions === 'object' ? versions as Record<string, unknown> : {}
    if ([fields.plugin, fields.dsh, fields.minimumAndroidApp].every(value => typeof value === 'string')) {
      detail += ` plugin ${String(fields.plugin)}, DSH ${String(fields.dsh)}, client ${String(fields.minimumAndroidApp)}.`
    }
  }
  if (reason === 'remote-controller-error') {
    action = diagnosticControllerAction(controllerCode, locale, controllerKey === undefined ? action : t(controllerKey))
  }
  return { detail, action }
}

function installControl(): { remove: () => void; toggle: () => void; isOpen: () => boolean } {

  /** The table above, translated, for the status repaint. */
  const translatedRemoteErrors = (): Record<string, string> =>
    Object.fromEntries(Object.entries(REMOTE_ERROR_MESSAGE_KEYS).map(([code, key]) => [code, t(key)]))

  /**
   * Text for a failed control request.
   *
   * A rejection carries its code in `error.message`, so a known code renders its
   * translated sentence; only an unrecognized one falls back to the generic message,
   * and it shows the bare message rather than a stringified Error.
   */
  const remoteFailureTextFor = (error: unknown, fallbackKey: string): string => {
    const message = error instanceof Error ? error.message : String(error)
    const cpolarHttpStatus = /^cpolar_download_http_(\d{3})$/u.exec(message)?.[1]
    if (cpolarHttpStatus !== undefined) return t('cpolarDownloadHttp', { status: cpolarHttpStatus })
    const key = REMOTE_ERROR_MESSAGE_KEYS[message]
    return key === undefined ? t(fallbackKey, { error: message }) : t(key)
  }
  const locale = selectedMobileControlLocale()
  const localeTag = locale === 'it' ? 'it-IT' : locale === 'zh' ? 'zh-CN' : 'en-US'
  const t = controlTranslator(locale)
  const lifecycle = new AbortController()
  const controlRequestJson = (path: string, init?: RequestInit, timeoutMs?: number): Promise<Record<string, unknown>> => requestJson(path, { ...init, signal: lifecycle.signal }, timeoutMs)
  const extensionRecovery = installExtensionRecoveryControl({ document, signal: lifecycle.signal, request: controlRequestJson, confirm: message => window.confirm(message), translate: t })
  const root = element('div', 'dsh-mobile-control'); root.lang = locale
  const panel = element('section', 'dsh-mobile-control__panel'); panel.id = CONTROL_PANEL_ID; panel.hidden = true; panel.lang = locale
  panel.setAttribute('aria-label', t('mobileAccess'))
  const syncPanelTheme = (): void => { panel.dataset.mstTheme = 'light' }
  syncPanelTheme()
  const panelThemeObserver = new MutationObserver(syncPanelTheme)
  panelThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
  const icon = (name: 'home' | 'globe' | 'user' | 'refresh' | 'copy' | 'check' | 'external' | 'link' | 'shield'): HTMLSpanElement => {
    const paths: Record<typeof name, string> = {
      home: '<path d="M3.5 10.8 12 3.5l8.5 7.3"/><path d="M5.5 9.8V20h13V9.8"/><path d="M9.5 20v-6h5v6"/>',
      globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.4 2.7 3.7 5.4 3.7 8.5s-1.3 5.8-3.7 8.5"/><path d="M12 3.5C9.6 6.2 8.3 8.9 8.3 12s1.3 5.8 3.7 8.5"/>',
      user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c1.4-4.6 4.2-6.7 7.5-6.7s6.1 2.1 7.5 6.7"/>',
      refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v4h-4"/>',
      copy: '<rect x="8" y="8" width="11" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
      check: '<path d="m5 12 4.5 4.5L19 7"/>',
      external: '<path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M10 6H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/>',
      link: '<path d="M10 13a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7L11 6.3"/><path d="M14 11a4 4 0 0 0-5.7 0L6 13.3a4 4 0 0 0 5.7 5.7l1.3-1.3"/>',
      shield: '<path d="M12 3l7 3v5c0 4.2-3 7.4-7 9-4-1.6-7-4.8-7-9V6z"/><path d="m9 12 2 2 4-4"/>',
    }
    const span = element('span', 'dsh-mobile-control__icon')
    span.setAttribute('aria-hidden', 'true')
    span.innerHTML = `<svg viewBox="0 0 24 24" focusable="false">${paths[name]}</svg>`
    return span
  }
  const header = element('header', 'dsh-mobile-control__header')
  const brandMark = element('span', 'dsh-mobile-control__brand-mark')
  brandMark.setAttribute('aria-hidden', 'true')
  const brandMarkImage = element('img', 'dsh-mobile-control__brand-image')
  brandMarkImage.src = HOST_BRAND_DATA_URI; brandMarkImage.alt = ''; brandMarkImage.draggable = false; brandMarkImage.decoding = 'async'
  const brandMarkTerminal = element('span', 'dsh-mobile-control__brand-terminal'); brandMarkTerminal.textContent = '>_'
  brandMark.append(brandMarkImage, brandMarkTerminal)
  const headerCopy = element('div', 'dsh-mobile-control__header-copy')
  const title = element('h2'); title.textContent = t('mobileAccess')
  const headerSubtitle = element('p', 'dsh-mobile-control__header-subtitle'); headerSubtitle.textContent = t('headerSubtitle')
  const headerMeta = element('p', 'dsh-mobile-control__header-meta'); headerMeta.textContent = 'MOBILE ACCESS · 本地优先'
  headerCopy.append(title, headerSubtitle, headerMeta)
  const headerActions = element('div', 'dsh-mobile-control__header-actions')
  const updatePlugin = element('button', 'dsh-mobile-control__update-plugin'); updatePlugin.type = 'button'; updatePlugin.textContent = t('updatePlugin'); updatePlugin.hidden = true
  // Preview card shown before applying an update: what’s new + notices, then confirm.
  const updateCard = element('div', 'dsh-mobile-control__update-card'); updateCard.hidden = true
  const updateCardTitle = element('div', 'dsh-mobile-control__update-card-title')
  const updateCardNotes = element('pre', 'dsh-mobile-control__update-notes'); updateCardNotes.setAttribute('tabindex', '0')
  const updateCardNotice = element('p', 'dsh-mobile-control__update-notice'); updateCardNotice.textContent = t('updateNotice')
  const updateActions = element('div', 'dsh-mobile-control__update-actions')
  const updateNow = element('button', 'dsh-mobile-control__primary'); updateNow.type = 'button'; updateNow.textContent = t('updateNow')
  const updateLater = element('button', 'dsh-mobile-control__secondary'); updateLater.type = 'button'; updateLater.textContent = t('updateLater')
  updateActions.append(updateLater, updateNow); updateCard.append(updateCardTitle, updateCardNotes, updateCardNotice, updateActions)
  const diagnosticsEntry = element('button', 'dsh-mobile-control__diagnostic-entry'); diagnosticsEntry.type = 'button'; diagnosticsEntry.textContent = t('diagnostics'); diagnosticsEntry.setAttribute('aria-label', t('openDiagnostics')); diagnosticsEntry.setAttribute('aria-pressed', 'false')
  const close = element('button', 'dsh-mobile-control__close'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', t('collapseMobileAccess'))
  headerActions.append(updatePlugin, diagnosticsEntry, close)
  header.append(brandMark, headerCopy, headerActions)
  const releaseNotice = element('p', 'dsh-mobile-control__release-notice'); releaseNotice.hidden = true; releaseNotice.setAttribute('role', 'status'); releaseNotice.setAttribute('aria-live', 'polite')
  const overview = element('section', 'dsh-mobile-control__overview'); overview.setAttribute('aria-label', t('overviewTitle'))
  const overviewHead = element('div', 'dsh-mobile-control__overview-head')
  const overviewHeading = element('div', 'dsh-mobile-control__overview-heading')
  const overviewEyebrow = element('span', 'dsh-mobile-control__overview-eyebrow'); overviewEyebrow.textContent = t('overviewEyebrow')
  const overviewTitle = element('strong', 'dsh-mobile-control__overview-title'); overviewTitle.textContent = t('overviewTitle')
  overviewHeading.append(overviewEyebrow, overviewTitle)
  const overviewRefresh = element('button', 'dsh-mobile-control__overview-refresh'); overviewRefresh.type = 'button'; overviewRefresh.setAttribute('aria-label', t('overviewRefresh')); overviewRefresh.title = t('overviewRefresh')
  overviewRefresh.append(icon('refresh'))
  overviewHead.append(overviewHeading, overviewRefresh)
  const overviewGrid = element('div', 'dsh-mobile-control__overview-grid')
  const overviewLan = element('button', 'dsh-mobile-control__overview-tile is-current'); overviewLan.type = 'button'; overviewLan.dataset.view = 'lan'; overviewLan.setAttribute('aria-label', t('overviewLan'))
  const overviewLanHead = element('span', 'dsh-mobile-control__overview-tile-head')
  const overviewLanLabel = element('span', 'dsh-mobile-control__overview-label'); overviewLanLabel.textContent = t('overviewLan')
  const overviewLanDot = element('span', 'dsh-mobile-control__overview-dot'); overviewLanDot.setAttribute('aria-hidden', 'true')
  const overviewLanValue = element('strong', 'dsh-mobile-control__overview-value'); overviewLanValue.textContent = t('overviewOff')
  const overviewLanMeta = element('small', 'dsh-mobile-control__overview-meta'); overviewLanMeta.textContent = t('overviewLanHint')
  overviewLanHead.append(icon('home'), overviewLanLabel, overviewLanDot); overviewLan.append(overviewLanHead, overviewLanValue, overviewLanMeta)
  const overviewRemote = element('button', 'dsh-mobile-control__overview-tile'); overviewRemote.type = 'button'; overviewRemote.dataset.view = 'remote'; overviewRemote.setAttribute('aria-label', t('overviewRemote'))
  const overviewRemoteHead = element('span', 'dsh-mobile-control__overview-tile-head')
  const overviewRemoteLabel = element('span', 'dsh-mobile-control__overview-label'); overviewRemoteLabel.textContent = t('overviewRemote')
  const overviewRemoteDot = element('span', 'dsh-mobile-control__overview-dot'); overviewRemoteDot.setAttribute('aria-hidden', 'true')
  const overviewRemoteValue = element('strong', 'dsh-mobile-control__overview-value'); overviewRemoteValue.textContent = t('overviewNotRunning')
  const overviewRemoteMeta = element('small', 'dsh-mobile-control__overview-meta'); overviewRemoteMeta.textContent = 'Tailscale Funnel'
  overviewRemoteHead.append(icon('globe'), overviewRemoteLabel, overviewRemoteDot); overviewRemote.append(overviewRemoteHead, overviewRemoteValue, overviewRemoteMeta)
  const overviewAccount = element('button', 'dsh-mobile-control__overview-tile'); overviewAccount.type = 'button'; overviewAccount.dataset.view = 'account'; overviewAccount.setAttribute('aria-label', t('overviewAccount'))
  const overviewAccountHead = element('span', 'dsh-mobile-control__overview-tile-head')
  const overviewAccountLabel = element('span', 'dsh-mobile-control__overview-label'); overviewAccountLabel.textContent = t('overviewAccount')
  const overviewAccountDot = element('span', 'dsh-mobile-control__overview-dot'); overviewAccountDot.setAttribute('aria-hidden', 'true')
  const overviewAccountValue = element('strong', 'dsh-mobile-control__overview-value'); overviewAccountValue.textContent = t('overviewNoAccount')
  const overviewAccountMeta = element('small', 'dsh-mobile-control__overview-meta'); overviewAccountMeta.textContent = t('overviewAccountHint')
  overviewAccountHead.append(icon('user'), overviewAccountLabel, overviewAccountDot); overviewAccount.append(overviewAccountHead, overviewAccountValue, overviewAccountMeta)
  overviewGrid.append(overviewLan, overviewRemote, overviewAccount)
  overview.append(overviewHead, overviewGrid)
  const switcher = element('div', 'dsh-mobile-control__switcher')
  // The primary rail stays deliberately short: connection and account. Remote
  // access lives one level down, beside the local-network view, so it does not
  // compete with the everyday pairing flow.
  const connectTab = element('button', 'dsh-mobile-control__tab is-active'); connectTab.type = 'button'; connectTab.textContent = t('connect')
  const accountTab = element('button', 'dsh-mobile-control__tab'); accountTab.type = 'button'; accountTab.textContent = t('account')
  connectTab.setAttribute('aria-pressed', 'true'); accountTab.setAttribute('aria-pressed', 'false'); switcher.append(connectTab, accountTab)
  const lanView = element('div', 'dsh-mobile-control__view')
  const lanSetup = element('section', 'dsh-mobile-control__lan-setup'); lanSetup.hidden = true
  const lanSetupTitle = element('h3', 'dsh-mobile-control__section-title'); lanSetupTitle.textContent = t('lanSetupTitle')
  const lanSetupIntro = element('p', 'dsh-mobile-control__intro'); lanSetupIntro.textContent = t('lanSetupIntro')
  const lanSetupForm = element('div', 'dsh-mobile-control__lan-setup-form')
  const lanSetupLabel = element('label', 'dsh-mobile-control__field'); lanSetupLabel.textContent = t('lanSetupNetwork')
  const lanSetupSelect = element('select'); lanSetupSelect.setAttribute('aria-label', t('lanSetupNetwork'))
  const lanSetupNote = element('p', 'dsh-mobile-control__component-note'); lanSetupNote.textContent = t('lanSetupFirewallNote')
  const lanSetupActions = element('div', 'dsh-mobile-control__lan-setup-actions')
  const lanSetupRefresh = element('button', 'dsh-mobile-control__secondary'); lanSetupRefresh.type = 'button'; lanSetupRefresh.textContent = t('lanSetupRefresh')
  const lanSetupConfigure = element('button', 'dsh-mobile-control__primary'); lanSetupConfigure.type = 'button'; lanSetupConfigure.textContent = t('lanSetupConfigure')
  const lanSetupStatus = element('p', 'dsh-mobile-control__status'); lanSetupStatus.setAttribute('role', 'status'); lanSetupStatus.setAttribute('aria-live', 'polite')
  const trustedNetworks = element('details', 'dsh-mobile-control__details')
  const trustedNetworksSummary = element('summary'); trustedNetworksSummary.textContent = t('trustedNetworksTitle')
  const trustedNetworksHelp = element('p', 'dsh-mobile-control__component-note'); trustedNetworksHelp.textContent = t('trustedNetworksHelp')
  const trustedNetworksLabel = element('label', 'dsh-mobile-control__field'); trustedNetworksLabel.textContent = t('trustedNetworksLabel')
  const trustedNetworksInput = element('textarea'); trustedNetworksInput.rows = 2; trustedNetworksInput.placeholder = '11.24.0.0/24\n2001:db8::/32'; trustedNetworksInput.autocomplete = 'off'; trustedNetworksInput.spellcheck = false
  const trustedNetworksSave = element('button', 'dsh-mobile-control__secondary'); trustedNetworksSave.type = 'button'; trustedNetworksSave.textContent = t('trustedNetworksSave')
  const trustedNetworksStatus = element('p', 'dsh-mobile-control__status'); trustedNetworksStatus.setAttribute('role', 'status'); trustedNetworksStatus.setAttribute('aria-live', 'polite')
  trustedNetworksLabel.append(trustedNetworksInput); trustedNetworks.append(trustedNetworksSummary, trustedNetworksHelp, trustedNetworksLabel, trustedNetworksSave, trustedNetworksStatus)
  let trustedNetworksLoaded = false
  let trustedNetworksLoading = false
  let trustedNetworksSupported = false
  let trustedNetworksDirty = false
  let trustedNetworksBusy = false
  const syncTrustedNetworksControls = (): void => {
    const enabled = trustedNetworksLoaded && trustedNetworksSupported && !trustedNetworksLoading && !trustedNetworksBusy
    trustedNetworksInput.disabled = !enabled
    trustedNetworksSave.disabled = !enabled
    trustedNetworks.setAttribute('aria-busy', String(trustedNetworksLoading || trustedNetworksBusy))
  }
  syncTrustedNetworksControls()
  const renderTrustedNetworks = (data: Record<string, unknown>): void => {
    trustedNetworksLoaded = true
    trustedNetworksSupported = data.supported === true
    syncTrustedNetworksControls()
    if (!trustedNetworksDirty) trustedNetworksInput.value = Array.isArray(data.extraAllowedCidrs) ? data.extraAllowedCidrs.filter(value => typeof value === 'string').join('\n') : ''
    trustedNetworksStatus.textContent = !trustedNetworksSupported ? t('trustedNetworksUnavailable') : data.restartRequired === true ? t('trustedNetworksRestart') : ''
    trustedNetworksHelp.textContent = `${t('trustedNetworksHelp')}${data.windowsFirewall === true ? ` ${t('trustedNetworksWindows')}` : ''}`
  }
  trustedNetworks.addEventListener('toggle', () => {
    if (!trustedNetworks.open || trustedNetworksLoaded || trustedNetworksLoading) return
    trustedNetworksLoading = true
    syncTrustedNetworksControls()
    trustedNetworksStatus.textContent = t('loadingStatus')
    void controlRequestJson('/api/mobile-access/lan/trusted-networks').then(renderTrustedNetworks, () => {
      trustedNetworksLoaded = false; trustedNetworksSupported = false; trustedNetworksStatus.textContent = t('trustedNetworksFailed')
    }).finally(() => { trustedNetworksLoading = false; syncTrustedNetworksControls() })
  })
  trustedNetworksInput.addEventListener('input', () => { trustedNetworksDirty = true; trustedNetworksInput.removeAttribute('aria-invalid') })
  trustedNetworksSave.addEventListener('click', () => {
    if (trustedNetworksBusy || !trustedNetworksLoaded || !trustedNetworksSupported) return
    trustedNetworksBusy = true; syncTrustedNetworksControls()
    const extraAllowedCidrs = trustedNetworksInput.value.trim().split(/[\s,]+/u).filter(Boolean)
    void controlRequestJson('/api/mobile-access/lan/trusted-networks', { method: 'POST', body: JSON.stringify({ extraAllowedCidrs }) }).then(data => {
      trustedNetworksDirty = false; renderTrustedNetworks(data)
    }, () => { trustedNetworksStatus.textContent = t('trustedNetworksInvalid'); trustedNetworksInput.setAttribute('aria-invalid', 'true') }).finally(() => {
      trustedNetworksBusy = false; syncTrustedNetworksControls()
    })
  })
  lanSetupLabel.append(lanSetupSelect); lanSetupActions.append(lanSetupRefresh, lanSetupConfigure); lanSetupForm.append(lanSetupLabel, lanSetupNote, lanSetupActions); lanSetup.append(lanSetupTitle, lanSetupIntro, lanSetupForm, lanSetupStatus)
  const lanIntro = element('p', 'dsh-mobile-control__intro'); lanIntro.textContent = t('lanIntro'); lanIntro.hidden = true
  const access = element('div', 'dsh-mobile-control__access-list'); access.hidden = true
  const localAccess = element('div', 'dsh-mobile-control__access'); localAccess.hidden = true
  const accessLabel = element('span', 'dsh-mobile-control__access-label'); accessLabel.textContent = t('localAddress')
  const accessLink = element('a', 'dsh-mobile-control__access-link'); accessLink.target = '_blank'; accessLink.rel = 'noreferrer'
  const accessCopy = element('button', 'dsh-mobile-control__icon-button dsh-mobile-control__access-copy'); accessCopy.type = 'button'; accessCopy.setAttribute('aria-label', t('copyLocalAddress')); accessCopy.title = t('copyLocalAddress'); accessCopy.append(icon('copy'))
  localAccess.append(accessLabel, accessLink, accessCopy)
  const lanAccessRow = element('div', 'dsh-mobile-control__access'); lanAccessRow.hidden = true
  const lanAccessLabel = element('span', 'dsh-mobile-control__access-label'); lanAccessLabel.textContent = t('lanAddress')
  const lanAccessLink = element('a', 'dsh-mobile-control__access-link'); lanAccessLink.target = '_blank'; lanAccessLink.rel = 'noreferrer'
  const lanAccessCopy = element('button', 'dsh-mobile-control__icon-button dsh-mobile-control__access-copy'); lanAccessCopy.type = 'button'; lanAccessCopy.setAttribute('aria-label', t('copyLanAddress')); lanAccessCopy.title = t('copyLanAddress'); lanAccessCopy.append(icon('copy'))
  lanAccessRow.append(lanAccessLabel, lanAccessLink, lanAccessCopy)
  access.append(lanAccessRow)
  const extensionStatus = element('p', 'dsh-mobile-control__extensions'); extensionStatus.hidden = true
  const manageRow = element('div', 'dsh-mobile-control__manage-row')
  const manageDevices = element('button', 'dsh-mobile-control__manage'); manageDevices.type = 'button'; manageDevices.textContent = t('managePairedDevices')
  const resetAll = element('button', 'dsh-mobile-control__manage'); resetAll.type = 'button'; resetAll.textContent = t('clearAllDevices')
  manageRow.append(manageDevices, resetAll)
  const devicePanel = element('div', 'dsh-mobile-control__devices'); devicePanel.hidden = false
  const httpFrameWarning = element('p', 'dsh-mobile-control__http-frame-warning'); httpFrameWarning.textContent = t('httpFrameWarning'); httpFrameWarning.hidden = location.protocol !== 'https:'; httpFrameWarning.setAttribute('role', 'note')
  const providerSection = element('section', 'dsh-mobile-control__provider-section')
  const providerHeading = element('h3', 'dsh-mobile-control__section-title'); providerHeading.textContent = '选择通道'
  const providerInfo = element('div', 'dsh-mobile-control__provider-info')
  const providerInfoButton = element('button', 'dsh-mobile-control__provider-info-button'); providerInfoButton.type = 'button'; providerInfoButton.setAttribute('aria-label', t('providerInfoAria')); providerInfoButton.setAttribute('aria-expanded', 'false'); providerInfoButton.setAttribute('aria-controls', 'dsh-mobile-provider-info'); providerInfoButton.setAttribute('aria-describedby', 'dsh-mobile-provider-info')
  const providerInfoGlyph = element('span', 'dsh-mobile-control__provider-info-glyph'); providerInfoGlyph.textContent = 'i'; providerInfoGlyph.setAttribute('aria-hidden', 'true')
  const providerInfoPopover = element('div', 'dsh-mobile-control__provider-info-popover'); providerInfoPopover.id = 'dsh-mobile-provider-info'; providerInfoPopover.setAttribute('role', 'tooltip'); providerInfoPopover.hidden = true
  const providerInfoTitle = element('strong'); providerInfoTitle.textContent = t('providerSafeTitle')
  const providerInfoText = element('span'); providerInfoText.textContent = t('providerSafeText')
  providerInfoButton.append(providerInfoGlyph); providerInfoPopover.append(providerInfoTitle, providerInfoText); providerInfo.append(providerInfoButton, providerInfoPopover)
  const providerChoices = element('div', 'dsh-mobile-control__provider-choices'); providerChoices.setAttribute('role', 'radiogroup'); providerChoices.setAttribute('aria-label', t('providerGroupAria'))
  const tailscaleChoice = element('button', 'dsh-mobile-control__provider'); tailscaleChoice.type = 'button'; tailscaleChoice.setAttribute('role', 'radio'); tailscaleChoice.setAttribute('aria-checked', 'true')
  const tailscaleChoiceTop = element('span', 'dsh-mobile-control__provider-top')
  const tailscaleChoiceName = element('strong'); tailscaleChoiceName.textContent = 'Tailscale Funnel'
  const tailscaleChoiceBadge = element('span', 'dsh-mobile-control__provider-badge'); tailscaleChoiceBadge.textContent = t('builtIn')
  const tailscaleChoiceDescription = element('span', 'dsh-mobile-control__provider-description'); tailscaleChoiceDescription.textContent = t('tailscaleDescription')
  tailscaleChoiceTop.append(tailscaleChoiceName, tailscaleChoiceBadge); tailscaleChoice.append(tailscaleChoiceTop, tailscaleChoiceDescription)
  const cpolarChoice = element('button', 'dsh-mobile-control__provider'); cpolarChoice.type = 'button'; cpolarChoice.setAttribute('role', 'radio'); cpolarChoice.setAttribute('aria-checked', 'false')
  const cpolarChoiceTop = element('span', 'dsh-mobile-control__provider-top')
  const cpolarChoiceName = element('strong'); cpolarChoiceName.textContent = 'cpolar'
  const cpolarChoiceBadge = element('span', 'dsh-mobile-control__provider-badge is-cpolar'); cpolarChoiceBadge.textContent = t('mainlandPreferred')
  const cpolarChoiceDescription = element('span', 'dsh-mobile-control__provider-description'); cpolarChoiceDescription.textContent = t('cpolarDescription')
  cpolarChoiceTop.append(cpolarChoiceName, cpolarChoiceBadge); cpolarChoice.append(cpolarChoiceTop, cpolarChoiceDescription)
  const cloudflaredChoice = element('button', 'dsh-mobile-control__provider'); cloudflaredChoice.type = 'button'; cloudflaredChoice.setAttribute('role', 'radio'); cloudflaredChoice.setAttribute('aria-checked', 'false')
  const cloudflaredChoiceTop = element('span', 'dsh-mobile-control__provider-top')
  const cloudflaredChoiceName = element('strong'); cloudflaredChoiceName.textContent = 'cloudflared'
  const cloudflaredChoiceBadge = element('span', 'dsh-mobile-control__provider-badge'); cloudflaredChoiceBadge.textContent = t('cloudflaredBadge')
  const cloudflaredChoiceDescription = element('span', 'dsh-mobile-control__provider-description'); cloudflaredChoiceDescription.textContent = t('cloudflaredDescription')
  cloudflaredChoiceTop.append(cloudflaredChoiceName, cloudflaredChoiceBadge); cloudflaredChoice.append(cloudflaredChoiceTop, cloudflaredChoiceDescription)
  // All remote channels are offered on every desktop platform; the backend
  // reports per-platform component support and the cards surface that state.
  // Tailscale needs no component, cpolar / cloudflared install their own, and
  // the self-hosted group carries FRP plus the own-reverse-proxy entry.
  providerChoices.append(tailscaleChoice, cpolarChoice, cloudflaredChoice)
  providerHeading.hidden = false
  providerInfo.hidden = false
  providerChoices.hidden = false
  // ARIA radios normally move focus and selection together, but choosing a provider switches
  // the remote channel behind a confirmation. The arrow keys therefore move focus only, Enter
  // or Space performs the guarded selection, and the group keeps a single tab stop.
  const providerCardOrder = [tailscaleChoice, cpolarChoice, cloudflaredChoice]
  providerChoices.addEventListener('keydown', event => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    const jump = event.key === 'Home' ? 0 : event.key === 'End' ? providerCardOrder.length - 1 : undefined
    if (step === 0 && jump === undefined) return
    const current = providerCardOrder.indexOf(document.activeElement as HTMLButtonElement)
    if (current < 0) return
    const next = jump ?? (current + step + providerCardOrder.length) % providerCardOrder.length
    event.preventDefault()
    providerCardOrder[next]?.focus()
  })
  const cpolarSetup = element('section', 'dsh-mobile-control__cpolar-setup'); cpolarSetup.hidden = true
  const cpolarSetupTitle = element('h3', 'dsh-mobile-control__section-title'); cpolarSetupTitle.textContent = t('prepareCpolar')
  const cpolarComponentStatus = element('p', 'dsh-mobile-control__component-status'); cpolarComponentStatus.textContent = t('checkingComponent')
  const cpolarInstall = element('button', 'dsh-mobile-control__primary'); cpolarInstall.type = 'button'; cpolarInstall.textContent = t('installOfficial')
  const cpolarAccount = element('div', 'dsh-mobile-control__cpolar-account'); cpolarAccount.hidden = true
  const cpolarAccountText = element('p', 'dsh-mobile-control__component-note'); cpolarAccountText.textContent = t('cpolarAccountNote')
  const cpolarAccountLinks = element('div', 'dsh-mobile-control__link-row')
  const cpolarSignup = element('a', 'dsh-mobile-control__text-link'); cpolarSignup.href = 'https://dashboard.cpolar.com/signup'; cpolarSignup.target = '_blank'; cpolarSignup.rel = 'noopener noreferrer'; cpolarSignup.textContent = t('registerCpolar')
  const cpolarDashboard = element('a', 'dsh-mobile-control__text-link'); cpolarDashboard.href = 'https://dashboard.cpolar.com/auth'; cpolarDashboard.target = '_blank'; cpolarDashboard.rel = 'noopener noreferrer'; cpolarDashboard.textContent = t('openDashboard')
  cpolarAccountLinks.append(cpolarSignup, cpolarDashboard)
  const cpolarTokenLabel = element('label', 'dsh-mobile-control__token-label'); cpolarTokenLabel.textContent = 'Authtoken'
  const cpolarToken = element('input', 'dsh-mobile-control__token'); cpolarToken.type = 'password'; cpolarToken.autocomplete = 'off'; cpolarToken.spellcheck = false; cpolarToken.placeholder = t('tokenPlaceholder'); cpolarTokenLabel.append(cpolarToken)
  const cpolarConfigure = element('button', 'dsh-mobile-control__primary dsh-mobile-control__cpolar-connect'); cpolarConfigure.type = 'button'; cpolarConfigure.textContent = t('saveConnect')
  cpolarAccount.append(cpolarAccountText, cpolarAccountLinks, cpolarTokenLabel, cpolarConfigure)
  const cpolarDetails = element('details', 'dsh-mobile-control__details')
  const cpolarDetailsSummary = element('summary'); cpolarDetailsSummary.textContent = t('componentDetails')
  const cpolarDetailsBody = element('div', 'dsh-mobile-control__details-body')
  const cpolarDetailsText = element('p'); cpolarDetailsText.textContent = t('componentDetailsText')
  const cpolarStorage = element('code', 'dsh-mobile-control__storage'); cpolarStorage.textContent = t('pluginPrivateDirectory')
  const cpolarOfficial = element('a', 'dsh-mobile-control__text-link'); cpolarOfficial.href = 'https://www.cpolar.com/download'; cpolarOfficial.target = '_blank'; cpolarOfficial.rel = 'noopener noreferrer'; cpolarOfficial.textContent = t('officialDownload')
  const cpolarTerms = element('a', 'dsh-mobile-control__text-link'); cpolarTerms.href = 'https://www.cpolar.com/tos'; cpolarTerms.target = '_blank'; cpolarTerms.rel = 'noopener noreferrer'; cpolarTerms.textContent = t('terms')
  const cpolarPurge = element('button', 'dsh-mobile-control__danger'); cpolarPurge.type = 'button'; cpolarPurge.textContent = t('purgeCpolar')
  cpolarDetailsBody.append(cpolarDetailsText, cpolarStorage, cpolarOfficial, cpolarTerms, cpolarPurge); cpolarDetails.append(cpolarDetailsSummary, cpolarDetailsBody)
  cpolarSetup.append(cpolarSetupTitle, cpolarComponentStatus, cpolarInstall, cpolarAccount, cpolarDetails)
  // Share the managed-component setup layout: a quick tunnel has no account
  // section, so only the install action, the temporary-address warning, and the
  // component source/cleanup disclosure remain.
  const cloudflaredSetup = element('section', 'dsh-mobile-control__cpolar-setup dsh-mobile-control__cloudflared-setup'); cloudflaredSetup.hidden = true
  const cloudflaredSetupTitle = element('h3', 'dsh-mobile-control__section-title'); cloudflaredSetupTitle.textContent = t('prepareCloudflared')
  // Tunnel type comes first: it decides whether an account token is needed at all,
  // while the component below is required either way.
  const cloudflaredTunnelTitle = element('h3', 'dsh-mobile-control__section-title'); cloudflaredTunnelTitle.textContent = t('cloudflaredTunnelTitle')
  const cloudflaredMode = element('div', 'dsh-mobile-control__switcher')
  const cloudflaredModeQuick = element('button', 'dsh-mobile-control__tab is-active'); cloudflaredModeQuick.type = 'button'; cloudflaredModeQuick.textContent = t('cloudflaredTunnelQuick')
  const cloudflaredModeNamed = element('button', 'dsh-mobile-control__tab'); cloudflaredModeNamed.type = 'button'; cloudflaredModeNamed.textContent = t('cloudflaredTunnelNamed')
  cloudflaredMode.append(cloudflaredModeQuick, cloudflaredModeNamed)
  const cloudflaredModeHint = element('p', 'dsh-mobile-control__component-status'); cloudflaredModeHint.textContent = t('cloudflaredTunnelQuickHint')
  const cloudflaredTunnel = element('div', 'dsh-mobile-control__tunnel'); cloudflaredTunnel.hidden = true
  const cloudflaredTunnelFields = element('div', 'dsh-mobile-control__frp-fields')
  const cloudflaredHostnameLabel = element('label', 'dsh-mobile-control__field'); cloudflaredHostnameLabel.textContent = t('cloudflaredTunnelHostname')
  const cloudflaredHostname = element('input'); cloudflaredHostname.type = 'text'; cloudflaredHostname.autocomplete = 'off'; cloudflaredHostname.spellcheck = false; cloudflaredHostname.placeholder = t('cloudflaredTunnelHostnamePlaceholder')
  const cloudflaredPortLabel = element('label', 'dsh-mobile-control__field'); cloudflaredPortLabel.textContent = t('cloudflaredTunnelPort')
  const cloudflaredPort = element('input'); cloudflaredPort.type = 'number'; cloudflaredPort.inputMode = 'numeric'; cloudflaredPort.min = '1024'; cloudflaredPort.max = '65535'; cloudflaredPort.value = '3444'
  const cloudflaredTokenLabel = element('label', 'dsh-mobile-control__field'); cloudflaredTokenLabel.textContent = t('cloudflaredTunnelToken')
  const cloudflaredToken = element('input'); cloudflaredToken.type = 'password'; cloudflaredToken.autocomplete = 'off'; cloudflaredToken.spellcheck = false; cloudflaredToken.placeholder = t('cloudflaredTunnelTokenPlaceholder')
  cloudflaredHostnameLabel.append(cloudflaredHostname); cloudflaredPortLabel.append(cloudflaredPort); cloudflaredTokenLabel.append(cloudflaredToken)
  cloudflaredTunnelFields.append(cloudflaredHostnameLabel, cloudflaredPortLabel, cloudflaredTokenLabel)
  const cloudflaredTunnelStatus = element('p', 'dsh-mobile-control__component-status'); cloudflaredTunnelStatus.textContent = t('cloudflaredTunnelMissing')
  const cloudflaredTunnelHint = element('p', 'dsh-mobile-control__component-status'); cloudflaredTunnelHint.textContent = t('cloudflaredTunnelHint', { port: '3444' })
  const cloudflaredTunnelSave = element('button', 'dsh-mobile-control__primary dsh-mobile-control__frp-action'); cloudflaredTunnelSave.type = 'button'; cloudflaredTunnelSave.textContent = t('cloudflaredTunnelSave')
  /** The button commits the shown mode, so quick mode must not promise to save settings. */
  const cloudflaredSaveLabel = (): string => (cloudflaredModeDraft ?? cloudflaredTunnelMode) === 'named'
    ? t('cloudflaredTunnelSave') : t('cloudflaredTunnelSaveQuick')
  const cloudflaredTunnelForget = element('button', 'dsh-mobile-control__danger dsh-mobile-control__frp-action'); cloudflaredTunnelForget.type = 'button'; cloudflaredTunnelForget.textContent = t('cloudflaredTunnelForget'); cloudflaredTunnelForget.hidden = true
  // Only the named-tunnel inputs live in this container. Save and Forget stay
  // outside it: Save is also how a quick tunnel is committed, so hiding the
  // container must never take the only way to submit the form with it.
  cloudflaredTunnel.append(cloudflaredTunnelFields, cloudflaredTunnelStatus, cloudflaredTunnelHint)
  const cloudflaredComponentStatus = element('p', 'dsh-mobile-control__component-status'); cloudflaredComponentStatus.textContent = t('checkingComponent')
  const cloudflaredInstall = element('button', 'dsh-mobile-control__primary'); cloudflaredInstall.type = 'button'; cloudflaredInstall.textContent = t('installOfficial')
  const cloudflaredNote = element('p', 'dsh-mobile-control__origin-warning'); cloudflaredNote.textContent = t('cloudflaredQuickNote')
  const cloudflaredDetails = element('details', 'dsh-mobile-control__details')
  const cloudflaredDetailsSummary = element('summary'); cloudflaredDetailsSummary.textContent = t('componentDetails')
  const cloudflaredDetailsBody = element('div', 'dsh-mobile-control__details-body')
  const cloudflaredDetailsText = element('p'); cloudflaredDetailsText.textContent = t('cloudflaredComponentNote')
  const cloudflaredStorage = element('code', 'dsh-mobile-control__storage'); cloudflaredStorage.textContent = t('pluginPrivateDirectory')
  const cloudflaredOfficial = element('a', 'dsh-mobile-control__text-link'); cloudflaredOfficial.href = 'https://github.com/cloudflare/cloudflared/releases'; cloudflaredOfficial.target = '_blank'; cloudflaredOfficial.rel = 'noopener noreferrer'; cloudflaredOfficial.textContent = t('officialDownload')
  const cloudflaredTerms = element('a', 'dsh-mobile-control__text-link'); cloudflaredTerms.href = 'https://www.cloudflare.com/website-terms/'; cloudflaredTerms.target = '_blank'; cloudflaredTerms.rel = 'noopener noreferrer'; cloudflaredTerms.textContent = t('terms')
  const cloudflaredPurge = element('button', 'dsh-mobile-control__danger'); cloudflaredPurge.type = 'button'; cloudflaredPurge.textContent = t('purgeCloudflared')
  cloudflaredDetailsBody.append(cloudflaredDetailsText, cloudflaredStorage, cloudflaredOfficial, cloudflaredTerms, cloudflaredPurge); cloudflaredDetails.append(cloudflaredDetailsSummary, cloudflaredDetailsBody)
  cloudflaredSetup.append(cloudflaredSetupTitle, cloudflaredTunnelTitle, cloudflaredMode, cloudflaredModeHint, cloudflaredTunnel, cloudflaredTunnelSave, cloudflaredTunnelForget, cloudflaredComponentStatus, cloudflaredInstall, cloudflaredNote, cloudflaredDetails)
  const selfHosted = element('details', 'dsh-mobile-control__self-hosted')
  const selfHostedSummary = element('summary', 'dsh-mobile-control__self-hosted-summary')
  const selfHostedSummaryText = element('span')
  const selfHostedSummaryTitle = element('strong'); selfHostedSummaryTitle.textContent = '自建通道'
  const selfHostedSummaryDescription = element('span'); selfHostedSummaryDescription.textContent = t('selfHostedDescription')
  const selfHostedBadge = element('span', 'dsh-mobile-control__provider-badge is-frp'); selfHostedBadge.textContent = t('advanced')
  selfHostedSummaryText.append(selfHostedSummaryTitle, selfHostedSummaryDescription); selfHostedSummary.append(selfHostedSummaryText, selfHostedBadge)
  const selfHostedBody = element('div', 'dsh-mobile-control__self-hosted-body')
  const frpChoice = element('button', 'dsh-mobile-control__provider is-frp'); frpChoice.type = 'button'; frpChoice.setAttribute('aria-pressed', 'false')
  const frpChoiceTop = element('span', 'dsh-mobile-control__provider-top')
  const frpChoiceName = element('strong'); frpChoiceName.textContent = t('frpName')
  const frpChoiceDescription = element('span', 'dsh-mobile-control__provider-description'); frpChoiceDescription.textContent = t('frpDescription')
  frpChoiceTop.append(frpChoiceName); frpChoice.append(frpChoiceTop, frpChoiceDescription)
  const originChoice = element('button', 'dsh-mobile-control__provider is-origin'); originChoice.type = 'button'; originChoice.setAttribute('aria-pressed', 'false')
  const originChoiceTop = element('span', 'dsh-mobile-control__provider-top')
  const originChoiceName = element('strong'); originChoiceName.textContent = t('originName')
  const originChoiceDescription = element('span', 'dsh-mobile-control__provider-description'); originChoiceDescription.textContent = t('originDescription')
  originChoiceTop.append(originChoiceName); originChoice.append(originChoiceTop, originChoiceDescription)
  // Self-hosted group: FRP and the own-reverse-proxy / Caddy entry sit side by
  // side so a Mac, Windows or Linux host can pick either path.
  selfHostedBody.append(frpChoice, originChoice); selfHosted.append(selfHostedSummary, selfHostedBody)
  providerSection.append(providerHeading, providerInfo, providerChoices, selfHosted)
  const frpSetup = element('section', 'dsh-mobile-control__frp-setup'); frpSetup.hidden = true
  const frpSetupTitle = element('h3', 'dsh-mobile-control__section-title'); frpSetupTitle.textContent = t('prepareFrp')
  const frpStep1 = element('section', 'dsh-mobile-control__frp-step')
  const frpStep1Title = element('strong'); frpStep1Title.textContent = t('frpStep1Title')
  const frpStep1Text = element('p'); frpStep1Text.textContent = t('frpStep1Text')
  const frpFields = element('div', 'dsh-mobile-control__frp-fields')
  const frpServerLabel = element('label', 'dsh-mobile-control__field'); frpServerLabel.textContent = t('frpServerAddress')
  const frpServer = element('input'); frpServer.type = 'text'; frpServer.autocomplete = 'off'; frpServer.spellcheck = false; frpServer.placeholder = t('frpServerAddressPlaceholder')
  const frpPortLabel = element('label', 'dsh-mobile-control__field'); frpPortLabel.textContent = t('frpServerPort')
  const frpPort = element('input'); frpPort.type = 'number'; frpPort.inputMode = 'numeric'; frpPort.min = '1'; frpPort.max = '65535'; frpPort.value = '7000'
  const frpTokenLabel = element('label', 'dsh-mobile-control__field'); frpTokenLabel.textContent = t('frpToken')
  const frpToken = element('input'); frpToken.type = 'password'; frpToken.autocomplete = 'off'; frpToken.spellcheck = false; frpToken.placeholder = t('frpTokenPlaceholder')
  const frpOriginLabel = element('label', 'dsh-mobile-control__field'); frpOriginLabel.textContent = t('frpPublicOrigin')
  const frpOrigin = element('input'); frpOrigin.type = 'url'; frpOrigin.autocomplete = 'off'; frpOrigin.spellcheck = false; frpOrigin.placeholder = t('frpPublicOriginPlaceholder')
  const frpModeLabel = element('label', 'dsh-mobile-control__field'); frpModeLabel.textContent = t('frpMode')
  const frpMode = element('select')
  for (const [value, label] of [['deploy', t('frpModeDeploy')], ['attach', t('frpModeAttach')]] as const) {
    const option = element('option'); option.value = value; option.textContent = label; frpMode.append(option)
  }
  const frpModeHint = element('p', 'dsh-mobile-control__frp-hint'); frpModeHint.textContent = t('frpModeHint')
  frpModeLabel.append(frpMode, frpModeHint)
  const frpEntryTlsLabel = element('label', 'dsh-mobile-control__field'); frpEntryTlsLabel.textContent = t('frpEntryTls')
  const frpEntryTls = element('select')
  for (const [value, label] of [['public-ip-cert', t('frpEntryTlsPublic')], ['self-signed', t('frpEntryTlsSelfSigned')]] as const) {
    const option = element('option'); option.value = value; option.textContent = label; frpEntryTls.append(option)
  }
  frpEntryTlsLabel.append(frpEntryTls)
  // This build: the backend always runs attach + self-signed TCP passthrough.
  // Force the hidden selectors to those values so the public-port field shows
  // and the vhost field hides, matching what the server actually does.
  frpMode.value = 'attach'
  frpEntryTls.value = 'self-signed'
  const frpVhostLabel = element('label', 'dsh-mobile-control__field'); frpVhostLabel.textContent = t('frpVhostHttpPort')
  const frpVhostPort = element('input'); frpVhostPort.type = 'number'; frpVhostPort.inputMode = 'numeric'; frpVhostPort.min = '1'; frpVhostPort.max = '65535'; frpVhostPort.placeholder = '7080'
  const frpVhostHint = element('p', 'dsh-mobile-control__frp-hint'); frpVhostHint.id = 'dsh-mobile-frp-vhost-hint'; frpVhostHint.textContent = t('frpVhostHttpPortHint')
  frpVhostPort.setAttribute('aria-describedby', frpVhostHint.id)
  frpVhostLabel.append(frpVhostPort, frpVhostHint)
  const frpPublicPortLabel = element('label', 'dsh-mobile-control__field'); frpPublicPortLabel.textContent = t('frpPublicPort')
  const frpPublicPort = element('input'); frpPublicPort.type = 'number'; frpPublicPort.inputMode = 'numeric'; frpPublicPort.min = '1'; frpPublicPort.max = '65535'; frpPublicPort.placeholder = t('frpPublicPortAutoPlaceholder')
  const frpPublicPortHint = element('p', 'dsh-mobile-control__frp-hint'); frpPublicPortHint.textContent = t('frpPublicPortHint')
  frpPublicPortLabel.append(frpPublicPort, frpPublicPortHint)
  frpServerLabel.append(frpServer); frpPortLabel.append(frpPort); frpTokenLabel.append(frpToken); frpOriginLabel.append(frpOrigin)
  // This build: only server address / control port / token / public port are
  // shown. The public-origin, mode, entry-TLS and vhost fields stay constructed
  // for state wiring but are hidden; the backend derives attach + self-signed TLS.
  frpFields.append(frpServerLabel, frpPortLabel, frpTokenLabel, frpPublicPortLabel)
  frpStep1.append(frpStep1Title, frpStep1Text, frpFields)
  const frpStep2 = element('section', 'dsh-mobile-control__frp-step')
  const frpStep2Title = element('strong'); frpStep2Title.textContent = t('frpStep2Title')
  const frpStep2Text = element('p'); frpStep2Text.textContent = t('frpStep2Text')
  const frpCopyTemplate = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__frp-action'); frpCopyTemplate.type = 'button'; frpCopyTemplate.textContent = t('copyServerTemplate')
  const frpCopyAttachPlan = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__frp-action'); frpCopyAttachPlan.type = 'button'; frpCopyAttachPlan.textContent = t('frpAttachPlan'); frpCopyAttachPlan.hidden = true; frpCopyAttachPlan.disabled = true
  // The only path that puts a plaintext token on the clipboard, and only after a
  // deliberate click; the default copy button above always stays masked.
  const frpCopyAttachToken = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__frp-action'); frpCopyAttachToken.type = 'button'; frpCopyAttachToken.textContent = t('frpAttachToken'); frpCopyAttachToken.hidden = true; frpCopyAttachToken.disabled = true
  const frpSelfCheckButton = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__frp-action'); frpSelfCheckButton.type = 'button'; frpSelfCheckButton.textContent = t('frpAttachSelfCheck'); frpSelfCheckButton.hidden = true
  const frpSelfCheckStatus = element('p', 'dsh-mobile-control__component-status'); frpSelfCheckStatus.textContent = ''; frpSelfCheckStatus.hidden = true
  const vpsDeployText = element('p'); vpsDeployText.textContent = t('vpsDeployText')
  const vpsChangesTitle = element('p'); vpsChangesTitle.textContent = t('vpsDeployChangesTitle')
  const vpsChanges = element('ul', 'dsh-mobile-control__frp-changes')
  for (const key of ['vpsDeployChangePackages', 'vpsDeployChangeServices', 'vpsDeployChangeFirewall', 'vpsDeployChangeManual'] as const) {
    const item = element('li'); item.textContent = t(key); vpsChanges.append(item)
  }
  const vpsDeployFields = element('div', 'dsh-mobile-control__frp-fields')
  const vpsSshUserLabel = element('label', 'dsh-mobile-control__field'); vpsSshUserLabel.textContent = t('vpsSshUser')
  const vpsSshUser = element('input'); vpsSshUser.type = 'text'; vpsSshUser.autocomplete = 'username'; vpsSshUser.value = 'ubuntu'; vpsSshUser.spellcheck = false
  const vpsSshPortLabel = element('label', 'dsh-mobile-control__field'); vpsSshPortLabel.textContent = t('vpsSshPort')
  const vpsSshPort = element('input'); vpsSshPort.type = 'number'; vpsSshPort.inputMode = 'numeric'; vpsSshPort.min = '1'; vpsSshPort.max = '65535'; vpsSshPort.value = '22'
  const vpsSshKeyLabel = element('label', 'dsh-mobile-control__field'); vpsSshKeyLabel.textContent = t('vpsSshKey')
  const vpsSshKey = element('input'); vpsSshKey.type = 'text'; vpsSshKey.autocomplete = 'off'; vpsSshKey.spellcheck = false; vpsSshKey.placeholder = t('vpsSshKeyPlaceholder')
  vpsSshUserLabel.append(vpsSshUser); vpsSshPortLabel.append(vpsSshPort); vpsSshKeyLabel.append(vpsSshKey)
  vpsDeployFields.append(vpsSshUserLabel, vpsSshPortLabel, vpsSshKeyLabel)
  const vpsDeploy = element('button', 'dsh-mobile-control__primary dsh-mobile-control__frp-action'); vpsDeploy.type = 'button'; vpsDeploy.textContent = t('vpsDeploy')
  const vpsDeployStatus = element('p', 'dsh-mobile-control__component-status'); vpsDeployStatus.textContent = ''
  const vpsCopyUninstall = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__frp-action'); vpsCopyUninstall.type = 'button'; vpsCopyUninstall.textContent = t('vpsCopyUninstall')
  const vpsUninstall = element('button', 'dsh-mobile-control__danger dsh-mobile-control__frp-action'); vpsUninstall.type = 'button'; vpsUninstall.textContent = t('vpsUninstall')
  frpStep2.append(frpStep2Title, frpStep2Text, frpCopyTemplate, frpCopyAttachPlan, frpCopyAttachToken, frpSelfCheckButton, frpSelfCheckStatus, vpsDeployText, vpsChangesTitle, vpsChanges, vpsDeployFields, vpsDeploy, vpsDeployStatus, vpsCopyUninstall, vpsUninstall)
  const frpStep3 = element('section', 'dsh-mobile-control__frp-step')
  const frpStep3Title = element('strong'); frpStep3Title.textContent = t('frpStep3Title')
  const frpStep3Text = element('p'); frpStep3Text.textContent = t('frpStep3Text')
  const frpComponentStatus = element('p', 'dsh-mobile-control__component-status'); frpComponentStatus.textContent = t('checkingComponent')
  const frpInstall = element('button', 'dsh-mobile-control__primary dsh-mobile-control__frp-action'); frpInstall.type = 'button'; frpInstall.textContent = t('installFrpc')
  frpStep3.append(frpStep3Title, frpStep3Text, frpComponentStatus, frpInstall)
  const frpStep4 = element('section', 'dsh-mobile-control__frp-step')
  const frpStep4Title = element('strong'); frpStep4Title.textContent = t('frpStep4Title')
  const frpStep4Text = element('p'); frpStep4Text.textContent = t('frpStep4Text')
  const frpAppRequirement = element('p', 'dsh-mobile-control__frp-requirement'); frpAppRequirement.textContent = t('frpAppRequirement')
  const frpConfigurationStatus = element('p', 'dsh-mobile-control__component-status'); frpConfigurationStatus.textContent = t('frpConfigurationMissing')
  const frpConfigure = element('button', 'dsh-mobile-control__primary dsh-mobile-control__frp-action'); frpConfigure.type = 'button'; frpConfigure.textContent = t('frpSaveConfig')
  // This build: a real-time frpc log terminal below the action buttons.
  const frpLogTitle = element('strong', 'dsh-mobile-control__frp-log-title'); frpLogTitle.textContent = t('frpLogTitle'); frpLogTitle.hidden = true
  const frpLog = element('pre', 'dsh-mobile-control__frp-log'); frpLog.setAttribute('aria-live', 'off'); frpLog.textContent = ''
  // This build: component install lives inline in the status section (no
  // separate step), so the user always sees "install frpc" when it is missing.
  frpStep4.append(frpStep4Title, frpStep4Text, frpAppRequirement, frpComponentStatus, frpInstall, frpConfigurationStatus, frpConfigure, frpLogTitle, frpLog)
  const frpDetails = element('details', 'dsh-mobile-control__details')
  const frpDetailsSummary = element('summary'); frpDetailsSummary.textContent = t('frpComponentDetails')
  const frpDetailsBody = element('div', 'dsh-mobile-control__details-body')
  const frpDetailsText = element('p'); frpDetailsText.textContent = t('frpComponentDetailsText')
  const frpStorage = element('code', 'dsh-mobile-control__storage'); frpStorage.textContent = t('pluginPrivateDirectory')
  const frpOfficial = element('a', 'dsh-mobile-control__text-link'); frpOfficial.href = 'https://github.com/fatedier/frp/releases/tag/v0.70.1'; frpOfficial.target = '_blank'; frpOfficial.rel = 'noopener noreferrer'; frpOfficial.textContent = t('frpOfficialRelease')
  const frpPurge = element('button', 'dsh-mobile-control__danger'); frpPurge.type = 'button'; frpPurge.textContent = t('purgeFrp')
  frpDetailsBody.append(frpDetailsText, frpStorage, frpOfficial, frpPurge); frpDetails.append(frpDetailsSummary, frpDetailsBody)
  const frpOverview = element('section', 'dsh-mobile-control__frp-overview'); frpOverview.hidden = true
  const frpOverviewMark = element('span', 'dsh-mobile-control__frp-overview-mark'); frpOverviewMark.textContent = '✓'
  const frpOverviewBody = element('div', 'dsh-mobile-control__frp-overview-body')
  const frpOverviewTitle = element('strong'); frpOverviewTitle.textContent = t('frpConfigurationReady')
  const frpOverviewEndpoint = element('span'); frpOverviewEndpoint.textContent = ''
  frpOverviewBody.append(frpOverviewTitle, frpOverviewEndpoint); frpOverview.append(frpOverviewMark, frpOverviewBody)
  const frpConnectionGroup = element('details', 'dsh-mobile-control__frp-group'); frpConnectionGroup.open = true
  const frpConnectionSummary = element('summary'); frpConnectionSummary.textContent = t('frpStep1Title')
  frpConnectionGroup.append(frpConnectionSummary, frpStep1)
  const frpVpsGroup = element('details', 'dsh-mobile-control__frp-group')
  const frpVpsSummary = element('summary'); frpVpsSummary.textContent = t('frpStep2Title')
  frpVpsGroup.append(frpVpsSummary, frpStep2)
  const frpComponentGroup = element('details', 'dsh-mobile-control__frp-group')
  const frpComponentSummary = element('summary'); frpComponentSummary.textContent = t('frpStep3Title')
  frpComponentGroup.append(frpComponentSummary, frpStep3)
  const frpVerifyGroup = element('details', 'dsh-mobile-control__frp-group'); frpVerifyGroup.open = false
  const frpVerifySummary = element('summary'); frpVerifySummary.textContent = t('frpStep4Title')
  frpVerifyGroup.append(frpVerifySummary, frpStep4)
  // This build: VPS deploy (step2) and local frpc component install (step3)
  // are not offered — the user supplies their own already-running frps.
  // Save/connect is the primary action for the selected provider, so keep it
  // outside the collapsed runtime disclosure and always within reach.
  const frpActionBar = element('div', 'dsh-mobile-control__frp-action-bar')
  frpActionBar.append(frpConfigurationStatus, frpConfigure)
  frpSetup.append(frpSetupTitle, frpOverview, frpConnectionGroup, frpVerifyGroup, frpActionBar, frpDetails)
  const originSetup = element('section', 'dsh-mobile-control__origin-setup'); originSetup.hidden = true
  const originSetupTitle = element('h3', 'dsh-mobile-control__section-title'); originSetupTitle.textContent = t('originHttpsTitle')
  const originHelp = element('p', 'dsh-mobile-control__component-note'); originHelp.id = 'dsh-mobile-origin-help'; originHelp.textContent = t('originHelp')
  const originWarning = element('p', 'dsh-mobile-control__origin-warning'); originWarning.textContent = t('originWarning')
  const originFields = element('div', 'dsh-mobile-control__origin-fields')
  const originPublicLabel = element('label', 'dsh-mobile-control__field dsh-mobile-control__field--full'); originPublicLabel.textContent = t('originPublicOrigin')
  const originPublic = element('input'); originPublic.type = 'url'; originPublic.placeholder = 'https://phone.example.com:8815'; originPublic.maxLength = 512
  const originHostLabel = element('label', 'dsh-mobile-control__field'); originHostLabel.textContent = t('originListenHost')
  const originHost = element('input'); originHost.type = 'text'; originHost.value = '127.0.0.1'; originHost.maxLength = 15
  const originPortLabel = element('label', 'dsh-mobile-control__field'); originPortLabel.textContent = t('originListenPort')
  const originPort = element('input'); originPort.type = 'number'; originPort.inputMode = 'numeric'; originPort.min = '1024'; originPort.max = '65535'; originPort.step = '1'; originPort.value = '3444'
  const originCidrsLabel = element('label', 'dsh-mobile-control__field dsh-mobile-control__field--full'); originCidrsLabel.textContent = t('originAllowedCidrs')
  const originCidrs = element('input'); originCidrs.type = 'text'; originCidrs.value = '127.0.0.0/8'; originCidrs.maxLength = 1040
  for (const input of [originPublic, originHost, originPort, originCidrs]) {
    input.required = true; input.autocomplete = 'off'; input.spellcheck = false
    input.setAttribute('aria-describedby', 'dsh-mobile-origin-help dsh-mobile-origin-feedback')
  }
  originPublicLabel.append(originPublic); originHostLabel.append(originHost); originPortLabel.append(originPort); originCidrsLabel.append(originCidrs)
  originFields.append(originPublicLabel, originHostLabel, originPortLabel, originCidrsLabel)
  const originFeedback = element('p', 'dsh-mobile-control__origin-feedback'); originFeedback.id = 'dsh-mobile-origin-feedback'; originFeedback.setAttribute('role', 'status'); originFeedback.setAttribute('aria-live', 'polite'); originFeedback.hidden = true
  const originConfigure = element('button', 'dsh-mobile-control__primary'); originConfigure.type = 'button'; originConfigure.textContent = t('originSaveStart')
  const originPurge = element('button', 'dsh-mobile-control__danger'); originPurge.type = 'button'; originPurge.textContent = t('originPurge'); originPurge.hidden = true
  const originFormActions = element('div', 'dsh-mobile-control__actions'); originFormActions.append(originConfigure, originPurge)
  const originBackend = element('div', 'dsh-mobile-control__origin-backend'); originBackend.hidden = true
  const originBackendLabel = element('span', 'dsh-mobile-control__access-label')
  const originBackendAddress = element('code', 'dsh-mobile-control__storage')
  const originCopyBackend = element('button', 'dsh-mobile-control__secondary'); originCopyBackend.type = 'button'; originCopyBackend.textContent = t('originCopyBackend')
  originBackend.append(originBackendLabel, originBackendAddress, originCopyBackend)
  const caddyModeRow = element('fieldset', 'dsh-mobile-control__origin-modes')
  const caddyModeLegend = element('legend'); caddyModeLegend.textContent = t('originHttpsMode')
  const caddyModeManagedLabel = element('label', 'dsh-mobile-control__origin-mode')
  const caddyModeManaged = element('input'); caddyModeManaged.type = 'radio'; caddyModeManaged.name = 'caddy-mode'; caddyModeManaged.value = 'managed'
  const caddyModeExternalLabel = element('label', 'dsh-mobile-control__origin-mode')
  const caddyModeExternal = element('input'); caddyModeExternal.type = 'radio'; caddyModeExternal.name = 'caddy-mode'; caddyModeExternal.value = 'external'
  const caddyManagedText = element('span'); caddyManagedText.textContent = t('caddyModeManaged')
  const caddyExternalText = element('span'); caddyExternalText.textContent = t('caddyModeExternal')
  caddyModeManagedLabel.append(caddyModeManaged, caddyManagedText)
  caddyModeExternalLabel.append(caddyModeExternal, caddyExternalText)
  caddyModeRow.append(caddyModeLegend, caddyModeExternalLabel, caddyModeManagedLabel)
  const caddyModePreviewNote = element('p', 'dsh-mobile-control__component-note'); caddyModePreviewNote.textContent = t('caddyModePreviewNote'); caddyModePreviewNote.hidden = true
  const caddyForm = element('div', 'dsh-mobile-control__caddy-form'); caddyForm.hidden = true
  const caddyFields = element('div', 'dsh-mobile-control__origin-fields')
  const caddyDomainLabel = element('label', 'dsh-mobile-control__field dsh-mobile-control__field--full'); caddyDomainLabel.textContent = t('caddyDomain')
  const caddyDomain = element('input'); caddyDomain.type = 'url'; caddyDomain.placeholder = 'https://phone.example.com:8443'; caddyDomain.maxLength = 512; caddyDomain.autocomplete = 'off'; caddyDomain.spellcheck = false
  const caddyProviderLabel = element('label', 'dsh-mobile-control__field dsh-mobile-control__field--full'); caddyProviderLabel.textContent = t('caddyDnsProvider')
  const caddyProvider = element('select')
  const caddyProviderOption = document.createElement('option'); caddyProviderOption.value = 'tencentcloud'; caddyProviderOption.textContent = 'Tencent Cloud DNSPod'
  caddyProvider.append(caddyProviderOption)
  const caddySecretIdLabel = element('label', 'dsh-mobile-control__field'); caddySecretIdLabel.textContent = t('caddySecretId')
  const caddySecretId = element('input'); caddySecretId.type = 'password'; caddySecretId.autocomplete = 'off'; caddySecretId.spellcheck = false
  const caddySecretKeyLabel = element('label', 'dsh-mobile-control__field'); caddySecretKeyLabel.textContent = t('caddySecretKey')
  const caddySecretKey = element('input'); caddySecretKey.type = 'password'; caddySecretKey.autocomplete = 'off'; caddySecretKey.spellcheck = false
  const caddyPortLabel = element('label', 'dsh-mobile-control__field dsh-mobile-control__field--full'); caddyPortLabel.textContent = t('caddyListenPort')
  const caddyPort = element('input'); caddyPort.type = 'number'; caddyPort.inputMode = 'numeric'; caddyPort.min = '1024'; caddyPort.max = '65535'; caddyPort.step = '1'; caddyPort.value = '8443'
  caddyDomainLabel.append(caddyDomain); caddyProviderLabel.append(caddyProvider); caddySecretIdLabel.append(caddySecretId); caddySecretKeyLabel.append(caddySecretKey); caddyPortLabel.append(caddyPort)
  caddyFields.append(caddyDomainLabel, caddyProviderLabel, caddySecretIdLabel, caddySecretKeyLabel, caddyPortLabel)
  const caddyInstall = element('button', 'dsh-mobile-control__primary'); caddyInstall.type = 'button'; caddyInstall.textContent = t('caddyInstall')
  const caddyInstallNote = element('p', 'dsh-mobile-control__component-note'); caddyInstallNote.textContent = t('caddyInstallNote')
  const caddyStatus = element('p', 'dsh-mobile-control__component-status'); caddyStatus.hidden = true
  const caddySave = element('button', 'dsh-mobile-control__primary'); caddySave.type = 'button'; caddySave.textContent = t('caddySaveConnect'); caddySave.hidden = true
  const caddyPurgeButton = element('button', 'dsh-mobile-control__danger'); caddyPurgeButton.type = 'button'; caddyPurgeButton.textContent = t('caddyPurge'); caddyPurgeButton.hidden = true
  const caddyFeedback = element('p', 'dsh-mobile-control__origin-feedback'); caddyFeedback.setAttribute('role', 'status'); caddyFeedback.setAttribute('aria-live', 'polite'); caddyFeedback.hidden = true
  const caddyActions = element('div', 'dsh-mobile-control__actions dsh-mobile-control__caddy-actions')
  caddyActions.append(caddyInstall, caddySave, caddyPurgeButton)
  caddyForm.append(caddyFields, caddyInstallNote, caddyStatus, caddyActions, caddyFeedback)
  originSetup.append(originSetupTitle, caddyModeRow, caddyModePreviewNote, originHelp, originWarning, originFields, originFeedback, originFormActions, caddyForm, originBackend)
  const tailscaleInfo = element('details', 'dsh-mobile-control__details')
  const tailscaleInfoSummary = element('summary'); tailscaleInfoSummary.textContent = t('tailscaleHelp')
  const tailscaleInfoBody = element('div', 'dsh-mobile-control__details-body')
  const tailscaleInfoText = element('p'); tailscaleInfoText.textContent = t('tailscaleHelpText')
  tailscaleInfoBody.append(tailscaleInfoText); tailscaleInfo.append(tailscaleInfoSummary, tailscaleInfoBody)
  const providerSetupBody = element('div', 'dsh-mobile-control__provider-setup-body')
  providerSetupBody.append(cpolarSetup, cloudflaredSetup, frpSetup, originSetup, tailscaleInfo)
  const remoteAccess = element('div', 'dsh-mobile-control__access'); remoteAccess.hidden = true
  const remoteAccessLabel = element('span', 'dsh-mobile-control__access-label'); remoteAccessLabel.textContent = t('remoteAddress')
  const remoteAccessLink = element('a', 'dsh-mobile-control__access-link'); remoteAccessLink.target = '_blank'; remoteAccessLink.rel = 'noreferrer'
  const remoteAccessCopy = element('button', 'dsh-mobile-control__icon-button dsh-mobile-control__access-copy'); remoteAccessCopy.type = 'button'; remoteAccessCopy.setAttribute('aria-label', t('copyAddress')); remoteAccessCopy.title = t('copyAddress'); remoteAccessCopy.append(icon('copy'))
  remoteAccess.append(remoteAccessLabel, remoteAccessLink, remoteAccessCopy)
  const remoteStatus = element('p', 'dsh-mobile-control__status'); remoteStatus.textContent = t('loadingRemoteStatus'); remoteStatus.setAttribute('aria-live', 'polite')
  const remoteGuide = element('section', 'dsh-mobile-control__guide'); remoteGuide.hidden = true; remoteGuide.setAttribute('aria-label', t('funnelGuideAria'))
  const remoteGuideTitle = element('h3', 'dsh-mobile-control__guide-title'); remoteGuideTitle.textContent = t('funnelGuideTitle')
  const remoteGuideSummary = element('p', 'dsh-mobile-control__guide-summary'); remoteGuideSummary.textContent = t('funnelGuideSummary')
  const remoteGuideSteps = element('ol', 'dsh-mobile-control__guide-steps')
  for (const text of [t('funnelStep1'), t('funnelStep2'), t('funnelStep3')]) {
    const item = element('li'); item.textContent = text; remoteGuideSteps.append(item)
  }
  const remoteGuideNote = element('p', 'dsh-mobile-control__guide-note'); remoteGuideNote.textContent = t('funnelGuideNote')
  const remoteGuideActions = element('div', 'dsh-mobile-control__guide-actions')
  const remoteSetup = element('button', 'dsh-mobile-control__primary'); remoteSetup.type = 'button'; remoteSetup.textContent = t('continueFunnel')
  const remoteSetupRetry = element('button', 'dsh-mobile-control__secondary'); remoteSetupRetry.type = 'button'; remoteSetupRetry.textContent = t('retryNow')
  remoteGuideActions.append(remoteSetup, remoteSetupRetry); remoteGuide.append(remoteGuideTitle, remoteGuideSummary, remoteGuideSteps, remoteGuideNote, remoteGuideActions)
  const remoteLogin = element('button', 'dsh-mobile-control__primary'); remoteLogin.type = 'button'; remoteLogin.textContent = t('continueLogin'); remoteLogin.hidden = true
  const remoteReconnect = element('button', 'dsh-mobile-control__secondary'); remoteReconnect.type = 'button'; remoteReconnect.textContent = t('reconnect'); remoteReconnect.hidden = true
  const remoteManageRow = element('div', 'dsh-mobile-control__manage-row')
  const remoteDevices = element('button', 'dsh-mobile-control__manage'); remoteDevices.type = 'button'; remoteDevices.textContent = t('manageRemoteDevices'); remoteDevices.disabled = true
  const remoteReset = element('button', 'dsh-mobile-control__manage'); remoteReset.type = 'button'; remoteReset.textContent = t('resetRemoteLogin')
  remoteManageRow.append(remoteDevices, remoteReset)
  const remoteDevicePanel = element('div', 'dsh-mobile-control__devices'); remoteDevicePanel.hidden = true
  const wsPathsSection = element('section', 'dsh-mobile-control__ws-paths')
  const wsPathsTitle = element('h3', 'dsh-mobile-control__section-title'); wsPathsTitle.textContent = t('wsPathsTitle')
  const wsPathsIntro = element('p', 'dsh-mobile-control__intro'); wsPathsIntro.textContent = t('wsPathsIntro')
  const wsPathsDetected = element('div', 'dsh-mobile-control__ws-paths-detected'); wsPathsDetected.hidden = true
  const wsPathsDetectedTitle = element('p', 'dsh-mobile-control__ws-paths-detected-title'); wsPathsDetectedTitle.textContent = t('wsPathsDetected')
  const wsPathsDetectedList = element('ul', 'dsh-mobile-control__ws-paths-list')
  wsPathsDetected.append(wsPathsDetectedTitle, wsPathsDetectedList)
  const wsPathsList = element('ul', 'dsh-mobile-control__ws-paths-list')
  const wsPathsAdvanced = element('details', 'dsh-mobile-control__ws-paths-advanced')
  const wsPathsAdvancedSummary = element('summary'); wsPathsAdvancedSummary.textContent = t('wsPathsAdvancedToggle')
  const wsPathsAdvancedHint = element('p', 'dsh-mobile-control__intro'); wsPathsAdvancedHint.textContent = t('wsPathsAdvancedHint')
  const wsPathsRow = element('div', 'dsh-mobile-control__ws-paths-row')
  const wsPathsInput = element('input', 'dsh-mobile-control__ws-paths-input'); wsPathsInput.type = 'text'; wsPathsInput.placeholder = t('wsPathsPlaceholder'); wsPathsInput.setAttribute('aria-label', t('wsPathsTitle'))
  const wsPathsAdd = element('button', 'dsh-mobile-control__primary'); wsPathsAdd.type = 'button'; wsPathsAdd.textContent = t('wsPathsAdd')
  const wsPathsStatus = element('p', 'dsh-mobile-control__status'); wsPathsStatus.hidden = true; wsPathsStatus.setAttribute('aria-live', 'polite')
  wsPathsRow.append(wsPathsInput, wsPathsAdd)
  wsPathsAdvanced.append(wsPathsAdvancedSummary, wsPathsAdvancedHint, wsPathsRow, wsPathsStatus)
  wsPathsSection.append(wsPathsTitle, wsPathsIntro, wsPathsDetected, wsPathsList, wsPathsAdvanced)
  let wsPathsCurrent: string[] = []
  let wsPathsBlocked: { readonly path: string; readonly attempts: number }[] = []
  let wsPathsLoaded = false
  const renderWsPaths = (paths: readonly string[]): void => {
    wsPathsCurrent = [...paths]
    wsPathsList.replaceChildren()
    if (paths.length === 0) {
      const empty = element('li', 'dsh-mobile-control__ws-paths-empty'); empty.textContent = t('wsPathsEmpty'); wsPathsList.append(empty)
    }
    for (const path of paths) {
      const item = element('li', 'dsh-mobile-control__ws-paths-item')
      const label = element('code'); label.textContent = path
      const remove = element('button', 'dsh-mobile-control__ws-paths-remove'); remove.type = 'button'; remove.textContent = t('wsPathsRemove'); remove.setAttribute('aria-label', `${t('wsPathsRemove')}: ${path}`)
      remove.addEventListener('click', () => { void saveWsPaths(wsPathsCurrent.filter(entry => entry !== path)) })
      item.append(label, remove)
      wsPathsList.append(item)
    }
  }
  const wsGroupOf = (path: string): string => {
    const slash = path.lastIndexOf('/')
    return slash > 0 ? path.slice(0, slash) : '/'
  }
  let wsPathsSeenAttempts = 0
  let wsDotAnnounced = 0
  const wsDotStatus = element('p', 'dsh-mobile-control__ws-sr-status')
  wsDotStatus.setAttribute('role', 'status'); wsDotStatus.setAttribute('aria-atomic', 'true')
  const wsBlockedTotal = (blocked: readonly { readonly attempts: number }[]): number =>
    blocked.reduce((sum, entry) => sum + entry.attempts, 0)
  const renderWsDot = (): void => {
    for (const stale of document.querySelectorAll('.dsh-mobile-control__ws-dot')) stale.remove()
    if (!wsDotStatus.isConnected) root.append(wsDotStatus)
    const pending = wsPathsBlocked.filter(entry => !wsPathsCurrent.includes(entry.path))
    const pendingCount = pending.length
    if (pendingCount === 0 || wsBlockedTotal(wsPathsBlocked) <= wsPathsSeenAttempts) {
      if (pendingCount === 0 && wsDotAnnounced !== 0) { wsDotAnnounced = 0; wsDotStatus.textContent = '' }
      return
    }
    if (wsDotAnnounced !== pendingCount) {
      wsDotAnnounced = pendingCount
      wsDotStatus.textContent = t('wsPathsAnnounce', { n: String(pendingCount) })
    }
    for (const trigger of document.querySelectorAll('.dsh-mobile-control__trigger, .dsh-mobile-control__diagnostic-entry')) {
      const dot = element('span', 'dsh-mobile-control__ws-dot'); dot.textContent = String(pendingCount); dot.title = t('wsPathsNewBlocked'); dot.setAttribute('aria-hidden', 'true')
      dot.addEventListener('click', event => { event.stopPropagation(); setOpen(true); selectView('diagnostics') })
      trigger.append(dot)
    }
  }
  const renderWsBlocked = (blocked: readonly { readonly path: string; readonly attempts: number }[]): void => {
    wsPathsDetectedList.replaceChildren()
    const pending = blocked.filter(entry => !wsPathsCurrent.includes(entry.path))
    wsPathsDetected.hidden = pending.length === 0
    const groups = new Map<string, { readonly path: string; readonly attempts: number }[]>()
    for (const entry of pending) {
      const group = wsGroupOf(entry.path)
      const list = groups.get(group)
      if (list) list.push(entry); else groups.set(group, [entry])
    }
    for (const [group, entries] of groups) {
      const groupItem = element('li', 'dsh-mobile-control__ws-paths-group')
      const groupHead = element('div', 'dsh-mobile-control__ws-paths-group-head')
      const groupLabel = element('code'); groupLabel.textContent = `${group}/*`
      const groupCount = element('span', 'dsh-mobile-control__ws-count')
      groupCount.textContent = t('wsPathsGroupMeta', { n: entries.length, m: entries.reduce((sum, entry) => sum + entry.attempts, 0) })
      groupHead.append(groupLabel, groupCount)
      if (entries.length > 1) {
        const allowAll = element('button', 'dsh-mobile-control__primary'); allowAll.type = 'button'; allowAll.textContent = t('wsPathsAllowAll')
        allowAll.addEventListener('click', () => { saveWsPaths([...wsPathsCurrent, ...entries.map(entry => entry.path)]) })
        groupHead.append(allowAll)
      }
      groupItem.append(groupHead)
      for (const entry of entries) {
        const item = element('div', 'dsh-mobile-control__ws-paths-item is-child')
        const label = element('code'); label.textContent = `${entry.path} ×${String(entry.attempts)}`
        const allow = element('button', 'dsh-mobile-control__primary'); allow.type = 'button'; allow.textContent = t('wsPathsAllow'); allow.setAttribute('aria-label', `${t('wsPathsAllow')}: ${entry.path}`)
        allow.addEventListener('click', () => { saveWsPaths([...wsPathsCurrent, entry.path]) })
        item.append(label, allow)
        groupItem.append(item)
      }
      wsPathsDetectedList.append(groupItem)
    }
    renderWsDot()
  }
  const loadWsPaths = (): void => {
    void controlRequestJson('/api/mobile-access/remote/websocket-paths').then(data => {
      wsPathsLoaded = true
      wsPathsStatus.hidden = true
      renderWsPaths(Array.isArray(data.paths) ? data.paths.filter((entry): entry is string => typeof entry === 'string') : [])
      void controlRequestJson('/api/mobile-access/remote/websocket-paths/blocked').then(blocked => {
        const entries = Array.isArray(blocked.blocked) ? blocked.blocked : []
        wsPathsBlocked = entries.filter((entry): entry is { path: string; attempts: number } =>
          typeof entry === 'object' && entry !== null
          && typeof (entry as { path?: unknown }).path === 'string'
          && typeof (entry as { attempts?: unknown }).attempts === 'number')
        renderWsBlocked(wsPathsBlocked)
      }, () => { /* approved list already rendered; detected list stays hidden */ })
    }, error => {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('requestFailed', { error: String(error) })
    })
  }
  const saveWsPaths = (paths: readonly string[]): void => {
    wsPathsStatus.hidden = true
    void controlRequestJson('/api/mobile-access/remote/websocket-paths', { method: 'POST', body: JSON.stringify({ paths }) }).then(data => {
      wsPathsLoaded = true
      renderWsPaths(Array.isArray(data.paths) ? data.paths.filter((entry): entry is string => typeof entry === 'string') : [])
      renderWsBlocked(wsPathsBlocked)
    }, error => {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('requestFailed', { error: String(error) })
    })
  }
  wsPathsAdd.addEventListener('click', () => {
    const value = wsPathsInput.value.trim()
    if (value === '') {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('wsPathsInvalid')
      return
    }
    wsPathsInput.value = ''
    saveWsPaths([...wsPathsCurrent, value])
  })
  // 账号扫码直连：与下方远程通道独立，不依赖 frpc/cloudflared/配对密钥。
  const accountSection = element('section', 'dsh-mobile-control__account-card')
  const accountHeader = element('div', 'dsh-mobile-control__account-head')
  const accountAvatar = element('span', 'dsh-mobile-control__account-avatar'); accountAvatar.setAttribute('aria-hidden', 'true')
  const accountAvatarImage = element('img', 'dsh-mobile-control__account-avatar-image'); accountAvatarImage.alt = ''; accountAvatarImage.draggable = false; accountAvatarImage.decoding = 'async'; accountAvatar.append(accountAvatarImage)
  const accountHeadCopy = element('div', 'dsh-mobile-control__account-head-copy')
  const accountHeading = element('h3', 'dsh-mobile-control__account-title'); accountHeading.textContent = t('accountTitle')
  const accountSubtitle = element('p', 'dsh-mobile-control__account-subtitle'); accountSubtitle.textContent = t('accountSubtitle')
  accountHeadCopy.append(accountHeading, accountSubtitle)
  const accountBadge = element('span', 'dsh-mobile-control__account-badge is-off'); accountBadge.textContent = t('accountBadgeDisconnected')
  accountHeader.append(accountAvatar, accountHeadCopy, accountBadge)
  const accountStatus = element('p', 'dsh-mobile-control__status dsh-mobile-control__account-status'); accountStatus.setAttribute('role', 'status'); accountStatus.setAttribute('aria-live', 'polite'); accountStatus.textContent = t('loadingStatus')
  const accountForm = element('div', 'dsh-mobile-control__account-form')
  const accountStart = element('button', 'dsh-mobile-control__primary dsh-mobile-control__account-start'); accountStart.type = 'button'; accountStart.textContent = t('accountStart')
  accountForm.append(accountStart)
  const accountActionLine = element('div', 'dsh-mobile-control__account-action-line')
  accountActionLine.append(accountStatus, accountForm)
  // 账号服务健康条：二维码失效时用户先看到“服务端通不通”，而不是一串 Error。
  const accountServerStrip = element('div', 'dsh-mobile-control__account-server')
  accountServerStrip.setAttribute('role', 'status'); accountServerStrip.setAttribute('aria-live', 'polite')
  const accountServerDot = element('span', 'dsh-mobile-control__account-server-dot'); accountServerDot.setAttribute('aria-hidden', 'true')
  const accountServerName = element('span', 'dsh-mobile-control__account-server-name'); accountServerName.textContent = t('accountServerTitle')
  const accountServerEndpoint = element('span', 'dsh-mobile-control__account-server-endpoint'); accountServerEndpoint.textContent = t('accountServerChecking')
  const accountServerActions = element('div', 'dsh-mobile-control__account-server-actions')
  const accountServerRetry = element('button', 'dsh-mobile-control__account-server-button'); accountServerRetry.type = 'button'; accountServerRetry.textContent = t('accountServerRetry')
  const accountServerCaToggle = element('button', 'dsh-mobile-control__account-server-button'); accountServerCaToggle.type = 'button'; accountServerCaToggle.textContent = t('accountServerCaManage'); accountServerCaToggle.setAttribute('aria-expanded', 'false')
  accountServerActions.append(accountServerRetry, accountServerCaToggle)
  accountServerStrip.append(accountServerDot, accountServerName, accountServerEndpoint, accountServerActions)
  const accountServerHint = element('p', 'dsh-mobile-control__account-server-hint'); accountServerHint.hidden = true
  const accountPairing = element('div', 'dsh-mobile-control__account-pairing'); accountPairing.hidden = true
  const accountQrFrame = element('div', 'dsh-mobile-control__account-qr-frame')
  const accountQr = element('div', 'dsh-mobile-control__qr dsh-mobile-control__account-qr'); accountQr.hidden = true
  accountQrFrame.append(accountQr)
  const accountPairBody = element('div', 'dsh-mobile-control__account-pair-body')
  const accountScanTitle = element('h4', 'dsh-mobile-control__account-pair-title'); accountScanTitle.textContent = t('accountScanTitle')
  const accountScanStep1 = element('p', 'dsh-mobile-control__account-step'); accountScanStep1.textContent = t('accountScanStep1')
  const accountScanStep2 = element('p', 'dsh-mobile-control__account-step'); accountScanStep2.textContent = t('accountScanStep2')
  const accountCodeCard = element('div', 'dsh-mobile-control__account-code-card')
  const accountCodeLabel = element('span', 'dsh-mobile-control__account-code-label'); accountCodeLabel.textContent = t('accountCodeLabel')
  const accountCodeValue = element('strong', 'dsh-mobile-control__account-code-value'); accountCodeValue.textContent = '—'
  accountCodeCard.append(accountCodeLabel, accountCodeValue)
  const accountCodeActions = element('div', 'dsh-mobile-control__account-code-actions')
  const accountCopyCode = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__account-mini'); accountCopyCode.type = 'button'; accountCopyCode.textContent = t('accountCopyCode'); accountCopyCode.disabled = true
  const accountOpenApproval = element('a', 'dsh-mobile-control__secondary dsh-mobile-control__account-mini'); accountOpenApproval.target = '_blank'; accountOpenApproval.rel = 'noopener noreferrer'; accountOpenApproval.textContent = t('accountOpenApproval'); accountOpenApproval.hidden = true
  const accountCancel = element('button', 'dsh-mobile-control__account-cancel'); accountCancel.type = 'button'; accountCancel.textContent = t('accountCancel')
  accountCodeActions.append(accountCopyCode, accountOpenApproval)
  const accountExpiry = element('p', 'dsh-mobile-control__account-expiry'); accountExpiry.textContent = t('accountWaiting')
  accountPairBody.append(accountScanTitle, accountScanStep1, accountScanStep2, accountCodeCard, accountCodeActions, accountExpiry, accountCancel)
  accountPairing.append(accountQrFrame, accountPairBody)
  const accountProfile = element('div', 'dsh-mobile-control__account-profile'); accountProfile.hidden = true
  const accountProfileHead = element('div', 'dsh-mobile-control__account-profile-head')
  const accountAvatarLarge = element('span', 'dsh-mobile-control__account-avatar is-large'); accountAvatarLarge.setAttribute('aria-hidden', 'true')
  const accountAvatarLargeImage = element('img', 'dsh-mobile-control__account-avatar-image'); accountAvatarLargeImage.alt = ''; accountAvatarLargeImage.draggable = false; accountAvatarLargeImage.decoding = 'async'; accountAvatarLarge.append(accountAvatarLargeImage)
  const accountIdentity = element('div', 'dsh-mobile-control__account-identity')
  const accountEmail = element('strong', 'dsh-mobile-control__account-email'); accountEmail.textContent = ''
  const accountRole = element('span', 'dsh-mobile-control__account-role'); accountRole.textContent = ''
  accountIdentity.append(accountEmail, accountRole)
  accountProfileHead.append(accountAvatarLarge, accountIdentity)
  const accountProfileNote = element('p', 'dsh-mobile-control__component-note dsh-mobile-control__account-note'); accountProfileNote.hidden = true
  const accountProfileActions = element('div', 'dsh-mobile-control__account-profile-actions')
  const accountRefresh = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__account-action'); accountRefresh.type = 'button'; accountRefresh.append(icon('refresh'))
  const accountRefreshLabel = element('span'); accountRefreshLabel.textContent = t('accountRefresh'); accountRefresh.append(accountRefreshLabel)
  const accountLogout = element('button', 'dsh-mobile-control__account-logout'); accountLogout.type = 'button'; accountLogout.textContent = t('accountLogout'); accountLogout.hidden = true
  accountProfileActions.append(accountRefresh, accountLogout)
  accountProfile.append(accountProfileHead, accountProfileNote, accountProfileActions)
  const accountCaPanel = element('section', 'dsh-mobile-control__account-ca'); accountCaPanel.hidden = true
  const accountCaTitle = element('h4', 'dsh-mobile-control__account-ca-title'); accountCaTitle.textContent = t('accountCaTitle')
  const accountCaIntro = element('p', 'dsh-mobile-control__account-ca-intro'); accountCaIntro.textContent = t('accountCaIntro')
  const accountCaInput = element('textarea', 'dsh-mobile-control__account-ca-input')
  accountCaInput.rows = 4; accountCaInput.spellcheck = false; accountCaInput.placeholder = '-----BEGIN CERTIFICATE-----'
  const accountCaRow = element('div', 'dsh-mobile-control__account-ca-row')
  const accountCaFileLabel = element('label', 'dsh-mobile-control__account-server-button'); accountCaFileLabel.textContent = '选择 .pem'
  const accountCaFile = element('input', 'dsh-mobile-control__account-ca-file'); accountCaFile.type = 'file'; accountCaFile.accept = '.pem,.crt,.cer,text/plain'
  accountCaFileLabel.append(accountCaFile)
  const accountCaImport = element('button', 'dsh-mobile-control__primary dsh-mobile-control__account-ca-import'); accountCaImport.type = 'button'; accountCaImport.textContent = t('accountCaImport')
  accountCaRow.append(accountCaFileLabel, accountCaImport)
  const accountCaStatus = element('p', 'dsh-mobile-control__account-ca-status'); accountCaStatus.hidden = true; accountCaStatus.setAttribute('role', 'status')
  const accountCaList = element('div', 'dsh-mobile-control__account-ca-list')
  accountCaPanel.append(accountCaTitle, accountCaIntro, accountCaInput, accountCaRow, accountCaStatus, accountCaList)
  const accountCardBody = element('div', 'dsh-mobile-control__account-card-body')
  accountCardBody.append(accountHeader, accountServerStrip, accountServerHint, accountActionLine, accountPairing, accountProfile, accountCaPanel)
  accountSection.append(accountCardBody)
  const accountBenefits = element('section', 'dsh-mobile-control__account-benefits')
  for (const [iconName, titleText, detailText] of [
    ['globe', '跨设备同步', '对话、工作区与模型设置跟着账号走。'],
    ['shield', '安全登录', '支持两步验证，登录设备可随时撤销。'],
    ['link', '账号直连', '不开放公网端口，也能通过服务端 P2P 回到这台电脑。'],
  ] as const) {
    const row = element('div', 'dsh-mobile-control__account-benefit')
    const glyph = element('span', 'dsh-mobile-control__account-benefit-icon'); glyph.append(icon(iconName))
    const copy = element('div', 'dsh-mobile-control__account-benefit-copy')
    const name = element('strong'); name.textContent = titleText
    const detail = element('span'); detail.textContent = detailText
    copy.append(name, detail); row.append(glyph, copy); accountBenefits.append(row)
  }
  const accountPrivacy = element('p', 'dsh-mobile-control__account-privacy')
  accountPrivacy.textContent = '登录由驭元账号服务完成；配对密钥只保存在本机，不上传。'
  const accountFooter = element('div', 'dsh-mobile-control__account-footer')
  const accountFooterNote = element('p', 'dsh-mobile-control__account-footer-note'); accountFooterNote.textContent = '手机扫码后，账号绑定这台电脑。'
  accountFooter.append(accountFooterNote, accountPrivacy)
  const accountAvatarKeys = Object.keys(HOST_AVATAR_DATA_URIS) as Array<keyof typeof HOST_AVATAR_DATA_URIS>
  let accountAvatarVariant = Math.floor(Math.random() * accountAvatarKeys.length)
  const applyAccountAvatar = (index: number): void => {
    const key = accountAvatarKeys[index % accountAvatarKeys.length] ?? accountAvatarKeys[0]
    if (key === undefined) return
    const source = HOST_AVATAR_DATA_URIS[key]
    accountAvatarImage.src = source
    accountAvatarLargeImage.src = source
  }
  const randomizeAccountAvatar = (): void => {
    accountAvatarVariant = (accountAvatarVariant + 1 + Math.floor(Math.random() * Math.max(1, accountAvatarKeys.length - 1))) % accountAvatarKeys.length
    applyAccountAvatar(accountAvatarVariant)
  }
  applyAccountAvatar(accountAvatarVariant)
  const accountCompanion = element('section', 'dsh-mobile-control__account-companion')
  const accountCompanionCopy = element('div', 'dsh-mobile-control__account-companion-copy')
  const accountCompanionEyebrow = element('span', 'dsh-mobile-control__account-companion-eyebrow'); accountCompanionEyebrow.textContent = '账号外网直连'
  const accountCompanionTitle = element('strong'); accountCompanionTitle.textContent = '登录账号即绑定外网，不依赖局域网'
  const accountCompanionHint = element('span'); accountCompanionHint.textContent = '绑定后优先经服务端 P2P 外网通道连接；离开 Wi-Fi 或局域网断开会自动续期重连，回到同一网络时再自动切回局域网直连。'
  accountCompanionCopy.append(accountCompanionEyebrow, accountCompanionTitle, accountCompanionHint)
  const accountCompanionArt = element('img', 'dsh-mobile-control__account-companion-art')
  accountCompanionArt.src = MASCOT_DATA_URI; accountCompanionArt.alt = ''; accountCompanionArt.draggable = false; accountCompanionArt.decoding = 'async'; accountCompanionArt.setAttribute('aria-hidden', 'true')
  accountCompanion.append(accountCompanionCopy, accountCompanionArt)
  const accountView = element('div', 'dsh-mobile-control__view is-account is-stack'); accountView.hidden = true
  const accountWatermark = element('img', 'dsh-mobile-control__account-watermark')
  accountWatermark.src = MASCOT_DATA_URI; accountWatermark.alt = ''; accountWatermark.draggable = false; accountWatermark.decoding = 'async'; accountWatermark.setAttribute('aria-hidden', 'true')
  accountView.append(accountSection, accountBenefits, accountCompanion, accountFooter, accountWatermark)
  const diagnosticsView = element('div', 'dsh-mobile-control__view is-diagnostics is-stack'); diagnosticsView.hidden = true
  const diagnosticsIntro = element('p', 'dsh-mobile-control__intro'); diagnosticsIntro.textContent = t('diagnosticsIntro')
  const diagnosticsSummary = element('section', 'dsh-mobile-control__diagnostic-summary is-idle'); diagnosticsSummary.setAttribute('aria-live', 'polite')
  const diagnosticsSummaryMain = element('div', 'dsh-mobile-control__diagnostic-summary-main')
  const diagnosticsSummaryIcon = element('span', 'dsh-mobile-control__diagnostic-summary-icon'); diagnosticsSummaryIcon.setAttribute('aria-hidden', 'true')
  const diagnosticsSummaryBody = element('div', 'dsh-mobile-control__diagnostic-summary-body')
  const diagnosticsSummaryTitle = element('strong'); diagnosticsSummaryTitle.textContent = t('diagnosticsNotRun')
  const diagnosticsSummaryText = element('span'); diagnosticsSummaryText.textContent = t('diagnosticsStartHint')
  const diagnosticsSummaryMeta = element('span', 'dsh-mobile-control__diagnostic-summary-meta'); diagnosticsSummaryMeta.textContent = t('diagnosticsIdleMeta')
  diagnosticsSummaryBody.append(diagnosticsSummaryTitle, diagnosticsSummaryText)
  diagnosticsSummaryMain.append(diagnosticsSummaryIcon, diagnosticsSummaryBody)
  diagnosticsSummary.append(diagnosticsSummaryMain, diagnosticsSummaryMeta)
  const diagnosticsToolbar = element('div', 'dsh-mobile-control__diagnostic-toolbar')
  const diagnosticsRun = element('button', 'dsh-mobile-control__primary dsh-mobile-control__diagnostic-run'); diagnosticsRun.type = 'button'; diagnosticsRun.textContent = t('diagnosticsStart')
  const diagnosticsCopy = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__diagnostic-copy'); diagnosticsCopy.type = 'button'; diagnosticsCopy.textContent = t('diagnosticsCopy'); diagnosticsCopy.disabled = true; diagnosticsCopy.hidden = true
  diagnosticsToolbar.append(diagnosticsRun, diagnosticsCopy)
  const diagnosticsFeedback = element('p', 'dsh-mobile-control__diagnostic-feedback'); diagnosticsFeedback.hidden = true; diagnosticsFeedback.setAttribute('role', 'status'); diagnosticsFeedback.setAttribute('aria-live', 'polite')
  const diagnosticsChecks = element('div', 'dsh-mobile-control__diagnostic-checks'); diagnosticsChecks.hidden = true
  const diagnosticsDetails = element('details', 'dsh-mobile-control__details dsh-mobile-control__diagnostic-details'); diagnosticsDetails.hidden = true
  const diagnosticsDetailsSummary = element('summary'); diagnosticsDetailsSummary.textContent = t('diagnosticsAdvanced')
  const diagnosticsReport = element('pre', 'dsh-mobile-control__diagnostic-report')
  diagnosticsDetails.append(diagnosticsDetailsSummary, diagnosticsReport)
  // Single-page layout: sidebar navigation, paired-device summary, and one
  // unified connection surface carrying the master switch, pair code, LAN
  // details, devices, strategy and the collapsed remote configuration drawer.
  title.textContent = '驭元'
  headerCopy.replaceChildren(title, headerSubtitle, headerMeta)
  header.append(brandMark, headerCopy, headerActions)
  lanView.classList.add('is-stack', 'is-lan')
  const lanMainHead = element('div', 'dsh-mobile-control__pane-head')
  const lanMainTitle = element('h3', 'dsh-mobile-control__pane-title'); lanMainTitle.textContent = '连接与配对'
  const lanMainHint = element('p', 'dsh-mobile-control__pane-hint'); lanMainHint.textContent = '局域网与远程访问合并为一个入口：只需配对一次，同一 Wi‑Fi 优先局域网，离开后自动切换外网。'
  lanMainHead.append(lanMainTitle, lanMainHint)
  const lanAccessCard = element('section', 'dsh-mobile-control__lan-card')
  const lanAccessTitle = element('h4', 'dsh-mobile-control__lan-card-title'); lanAccessTitle.textContent = t('lanAccess')
  lanAccessCard.append(lanAccessTitle, access)
  const lanMetaRow = element('div', 'dsh-mobile-control__lan-meta-row')
  lanMetaRow.append(extensionStatus, trustedNetworks)
  const lanStrategy = element('section', 'dsh-mobile-control__strategy')
  const strategyHead = element('div', 'dsh-mobile-control__strategy-head')
  const strategyTitle = element('h4', 'dsh-mobile-control__strategy-title'); strategyTitle.textContent = '连接策略'
  const strategyBadge = element('span', 'dsh-mobile-control__strategy-badge'); strategyBadge.textContent = '自动'
  strategyHead.append(strategyTitle, strategyBadge)
  const strategyList = element('div', 'dsh-mobile-control__strategy-list')
  for (const [index, item] of [
    ['局域网优先', '同一 Wi‑Fi 下直接连接，速度最快，不经过云端。'],
    ['远程自动接管', '离开局域网后切换到已开启的远程通道，回到同一网络会自动切回。'],
    ['证书固定校验', '每条通道校验固定证书指纹，配对密钥一次有效。'],
  ].entries()) {
    const row = element('div', 'dsh-mobile-control__strategy-row')
    const step = element('span', 'dsh-mobile-control__strategy-step'); step.textContent = String(index + 1).padStart(2, '0')
    const copy = element('div', 'dsh-mobile-control__strategy-copy')
    const name = element('strong'); name.textContent = item[0] ?? ''
    const detail = element('span'); detail.textContent = item[1] ?? ''
    copy.append(name, detail); row.append(step, copy); strategyList.append(row)
  }
  lanStrategy.append(strategyHead, strategyList)
  const deviceSection = element('section', 'dsh-mobile-control__device-section')
  const deviceSectionHead = element('div', 'dsh-mobile-control__device-section-head')
  const deviceSectionTitle = element('h4', 'dsh-mobile-control__device-section-title'); deviceSectionTitle.textContent = '已配对设备'
  deviceSectionHead.append(deviceSectionTitle)
  deviceSection.append(deviceSectionHead, manageRow, devicePanel)
  const remoteSettingsToggle = element('button', 'dsh-mobile-control__remote-settings-toggle')
  remoteSettingsToggle.type = 'button'; remoteSettingsToggle.textContent = '通道设置'
  remoteSettingsToggle.setAttribute('aria-expanded', 'false')
  remoteSettingsToggle.setAttribute('aria-controls', 'dsh-mobile-remote-settings')
  remoteSettingsToggle.classList.add('dsh-mobile-control__config-button')
  const settingsHero = element('section', 'dsh-mobile-control__settings-hero')
  const settingsHeroMain = element('div', 'dsh-mobile-control__settings-hero-main')
  const settingsHeroOverline = element('p', 'dsh-mobile-control__settings-hero-overline'); settingsHeroOverline.textContent = 'REMOTE CONFIG'
  const settingsHeroTitle = element('h3'); settingsHeroTitle.textContent = '远程配置'
  const settingsHeroIntro = element('p'); settingsHeroIntro.textContent = '选择远程通道并完成必要配置；所选通道可用后，连接页的远程访问开关才会解锁。'
  settingsHeroMain.append(settingsHeroOverline, settingsHeroTitle, settingsHeroIntro)
  const settingsHeroNote = element('span', 'dsh-mobile-control__settings-hero-note'); settingsHeroNote.textContent = '仅本机保存'
  const settingsHeroActions = element('div', 'dsh-mobile-control__settings-hero-actions')
  const settingsClose = element('button', 'dsh-mobile-control__settings-close'); settingsClose.type = 'button'; settingsClose.textContent = '收起远程配置'
  settingsHeroActions.append(settingsHeroNote, settingsClose)
  settingsHero.append(settingsHeroMain, settingsHeroActions)
  const settingsBody = element('div', 'dsh-mobile-control__settings-body')
  const settingsChannels = element('div', 'dsh-mobile-control__settings-channels')
  const settingsChannelHint = element('p', 'dsh-mobile-control__settings-channel-hint')
  settingsChannelHint.textContent = '托管通道适合快速开始；自建通道使用自己的服务器或 HTTPS 入口。配置只保存在本机。'
  settingsChannels.append(providerSection, settingsChannelHint)
  const settingsConfig = element('div', 'dsh-mobile-control__settings-config')
  const settingsConfigHead = element('div', 'dsh-mobile-control__settings-config-head')
  const settingsConfigOverline = element('p', 'dsh-mobile-control__settings-config-overline'); settingsConfigOverline.textContent = 'CONFIGURATION'
  const settingsConfigTitle = element('h3'); settingsConfigTitle.textContent = '连接参数'
  const settingsConfigIntro = element('p'); settingsConfigIntro.textContent = '保存配置后会自动重启当前通道；修改只影响本机。'
  settingsConfigHead.append(settingsConfigOverline, settingsConfigTitle, settingsConfigIntro)
  // 连接策略：与通道选择同屏，但只占两行，保存即生效。
  const policyCard = element('section', 'dsh-mobile-control__policy')
  const policyHead = element('div', 'dsh-mobile-control__policy-head')
  const policyCopy = element('div')
  const policyTitle = element('h4'); policyTitle.textContent = t('connectPolicyTitle')
  const policyIntro = element('p'); policyIntro.textContent = t('connectPolicyIntro')
  policyCopy.append(policyTitle, policyIntro)
  const policyBadge = element('span', 'dsh-mobile-control__policy-badge'); policyBadge.textContent = ''; policyBadge.hidden = true
  policyHead.append(policyCopy, policyBadge)
  const policyRows = element('div', 'dsh-mobile-control__policy-rows')
  const policyState = { preferLan: true, autoReconnect: true }
  const policyControls: Array<{ key: 'preferLan' | 'autoReconnect'; button: HTMLButtonElement }> = []
  for (const [key, label, hint] of [
    ['preferLan', t('connectPolicyPreferLan'), t('connectPolicyPreferLanHint')],
    ['autoReconnect', t('connectPolicyAutoReconnect'), t('connectPolicyAutoReconnectHint')],
  ] as const) {
    const row = element('div', 'dsh-mobile-control__policy-row'); row.title = hint
    const text = element('div', 'dsh-mobile-control__policy-copy')
    const name = element('strong'); name.textContent = label
    const detail = element('span'); detail.textContent = hint
    text.append(name, detail)
    const button = element('button', 'dsh-mobile-control__policy-switch'); button.type = 'button'
    button.setAttribute('role', 'switch')
    const knob = element('span', 'dsh-mobile-control__policy-knob')
    button.append(knob)
    policyControls.push({ key, button })
    row.append(text, button)
    policyRows.append(row)
  }
  policyCard.append(policyHead, policyRows)
  settingsConfig.append(policyCard, settingsConfigHead, providerSetupBody)
  let policySaveTimer: number | undefined
  const paintPolicy = (): void => {
    for (const control of policyControls) {
      const on = policyState[control.key]
      control.button.classList.toggle('is-on', on)
      control.button.setAttribute('aria-checked', String(on))
    }
  }
  const flashPolicyBadge = (): void => {
    policyBadge.hidden = false
    policyBadge.textContent = t('connectPolicySaved')
    if (policySaveTimer !== undefined) window.clearTimeout(policySaveTimer)
    policySaveTimer = window.setTimeout(() => { policyBadge.hidden = true }, 1600)
  }
  const savePolicy = (): void => {
    void controlRequestJson('/api/mobile-access/connect/policy', {
      method: 'POST',
      body: JSON.stringify({ preferLan: policyState.preferLan, autoReconnect: policyState.autoReconnect }),
    }).then(data => {
      if (typeof data.preferLan === 'boolean') policyState.preferLan = data.preferLan
      if (typeof data.autoReconnect === 'boolean') policyState.autoReconnect = data.autoReconnect
      paintPolicy()
      flashPolicyBadge()
    }, () => { /* keep the optimistic state; the next open re-reads the file */ })
  }
  const loadPolicy = (): void => {
    void controlRequestJson('/api/mobile-access/connect/policy').then(data => {
      if (typeof data.preferLan === 'boolean') policyState.preferLan = data.preferLan
      if (typeof data.autoReconnect === 'boolean') policyState.autoReconnect = data.autoReconnect
      paintPolicy()
    }, () => {})
  }
  for (const control of policyControls) {
    control.button.addEventListener('click', () => {
      policyState[control.key] = !policyState[control.key]
      paintPolicy()
      savePolicy()
    })
  }
  paintPolicy()
  loadPolicy()
  settingsBody.append(settingsChannels, settingsConfig)
  const remoteSettings = element('section', 'dsh-mobile-control__remote-settings')
  remoteSettings.id = 'dsh-mobile-remote-settings'; remoteSettings.hidden = true
  const settingsMascot = element('img', 'dsh-mobile-control__settings-mascot')
  settingsMascot.src = MASCOT_DATA_URI; settingsMascot.alt = ''; settingsMascot.draggable = false; settingsMascot.decoding = 'async'; settingsMascot.setAttribute('aria-hidden', 'true')
  remoteSettings.append(settingsHero, settingsBody, settingsMascot)
  const setRemoteSettingsOpen = (open: boolean) => {
    remoteSettings.hidden = !open
    lanView.classList.toggle('show-settings', open)
    remoteSettingsToggle.setAttribute('aria-expanded', String(open))
    remoteSettingsToggle.textContent = open ? '收起远程配置' : '远程配置'
    if (open) {
      loadRemote()
      window.requestAnimationFrame(() => remoteSettings.scrollIntoView({ block: 'nearest' }))
    }
  }
  remoteSettingsToggle.addEventListener('click', () => setRemoteSettingsOpen(Boolean(remoteSettings.hidden)))
  settingsClose.addEventListener('click', () => setRemoteSettingsOpen(false))
  // 单一连接页：总开关控制服务，远程开关在远程配置完成后解锁。
  const connectionPanel = element('section', 'dsh-mobile-control__connection-panel')
  const connectionHead = element('div', 'dsh-mobile-control__connection-head')
  const connectionHeadCopy = element('div', 'dsh-mobile-control__connection-head-copy')
  const connectionEyebrow = element('p', 'dsh-mobile-control__connection-eyebrow'); connectionEyebrow.textContent = 'CONNECTION · 局域网与远程'
  const connectionTitle = element('h3', 'dsh-mobile-control__connection-title'); connectionTitle.textContent = '一个开关，管理所有连接'
  const connectionDesc = element('p', 'dsh-mobile-control__connection-desc'); connectionDesc.textContent = '总开关控制本机局域网入口；在「远程配置」里选择并完成远程通道配置后，才能开启远程访问。'
  connectionHeadCopy.append(connectionEyebrow, connectionTitle, connectionDesc)
  connectionHead.append(connectionHeadCopy, remoteSettingsToggle)
  const connectionRows = element('div', 'dsh-mobile-control__connection-rows')
  const masterRow = element('div', 'dsh-mobile-control__connection-row is-master')
  const masterCopy = element('div', 'dsh-mobile-control__connection-row-copy')
  const masterLabel = element('strong', 'dsh-mobile-control__connection-row-title'); masterLabel.textContent = '连接总开关'
  const masterHint = element('p', 'dsh-mobile-control__connection-row-hint'); masterHint.textContent = '开启局域网入口；关闭后同时停止局域网和远程访问。'
  const masterState = element('span', 'dsh-mobile-control__connection-row-state'); masterState.textContent = '已关闭'
  masterCopy.append(masterLabel, masterHint, masterState)
  const masterSwitch = element('button', 'dsh-mobile-control__switch'); masterSwitch.type = 'button'; masterSwitch.setAttribute('role', 'switch'); masterSwitch.setAttribute('aria-checked', 'false'); masterSwitch.setAttribute('aria-label', '连接总开关')
  const masterSwitchKnob = element('span', 'dsh-mobile-control__switch-knob'); masterSwitch.append(masterSwitchKnob)
  masterRow.append(masterCopy, masterSwitch)
  const remoteRow = element('div', 'dsh-mobile-control__connection-row is-remote')
  const remoteRowCopy = element('div', 'dsh-mobile-control__connection-row-copy')
  const remoteRowHead = element('div', 'dsh-mobile-control__connection-row-head')
  const remoteRowTitle = element('strong', 'dsh-mobile-control__connection-row-title'); remoteRowTitle.textContent = '远程访问开关'
  const remoteConfigBadge = element('span', 'dsh-mobile-control__connection-config-badge'); remoteConfigBadge.textContent = '未配置'
  remoteRowHead.append(remoteRowTitle, remoteConfigBadge)
  const remoteRowHint = element('p', 'dsh-mobile-control__connection-row-hint'); remoteRowHint.textContent = '请先在「远程配置」中完成配置。'
  const remoteRowState = element('span', 'dsh-mobile-control__connection-row-state'); remoteRowState.textContent = '已关闭'
  remoteRowCopy.append(remoteRowHead, remoteRowHint, remoteRowState)
  const remoteSwitch = element('button', 'dsh-mobile-control__switch'); remoteSwitch.type = 'button'; remoteSwitch.setAttribute('role', 'switch'); remoteSwitch.setAttribute('aria-checked', 'false'); remoteSwitch.setAttribute('aria-label', '远程访问开关')
  const remoteSwitchKnob = element('span', 'dsh-mobile-control__switch-knob'); remoteSwitch.append(remoteSwitchKnob)
  remoteRow.append(remoteRowCopy, remoteSwitch)
  connectionRows.append(masterRow, remoteRow)
  const connectionStatusLine = element('div', 'dsh-mobile-control__connection-status-line')
  connectionStatusLine.append(remoteStatus)
  const connectionActions = element('div', 'dsh-mobile-control__actions dsh-mobile-control__connection-actions')
  connectionActions.append(remoteLogin, remoteReconnect)
  const connectionNotice = element('p', 'dsh-mobile-control__connection-notice'); connectionNotice.setAttribute('role', 'status'); connectionNotice.setAttribute('aria-live', 'polite'); connectionNotice.hidden = true
  connectionPanel.append(connectionHead, connectionRows, connectionStatusLine, connectionActions, remoteAccess, connectionNotice, remoteGuide)
  let masterBusy = false
  let remoteSwitchBusy = false
  let connectionNoticeTimer: number | undefined
  const showConnectionNotice = (text: string, warning = false): void => {
    connectionNotice.textContent = text
    connectionNotice.classList.toggle('is-warning', warning)
    connectionNotice.hidden = false
    if (connectionNoticeTimer !== undefined) window.clearTimeout(connectionNoticeTimer)
    connectionNoticeTimer = window.setTimeout(() => { connectionNotice.hidden = true }, 6000)
  }
  const remoteDeviceSection = element('section', 'dsh-mobile-control__remote-device-section')
  const remoteDevicesHead = element('div', 'dsh-mobile-control__remote-devices-head')
  const remoteDevicesOverline = element('p', 'dsh-mobile-control__remote-devices-overline'); remoteDevicesOverline.textContent = 'REMOTE DEVICES'
  const remoteDevicesTitle = element('h3', 'dsh-mobile-control__remote-devices-title'); remoteDevicesTitle.textContent = '远程设备'
  const remoteDevicesIntro = element('p', 'dsh-mobile-control__remote-devices-intro'); remoteDevicesIntro.textContent = '这台电脑最近授权的手机。撤销后需要重新扫码配对。'
  remoteDevicesHead.append(remoteDevicesOverline, remoteDevicesTitle, remoteDevicesIntro)
  const remoteDevicesFoot = element('p', 'dsh-mobile-control__remote-devices-foot'); remoteDevicesFoot.textContent = '远程通道授权的设备记录；撤销后对应手机需要重新扫码配对。'
  remoteDeviceSection.append(remoteDevicesHead, remoteManageRow, remoteDevicePanel, remoteDevicesFoot)
  // The self-hosted group is a pair of chips in the single-row channel picker,
  // not a second collapsible layer that hides FRP behind another tap.
  selfHosted.open = true
  const diagnosticsTitle = element('h3', 'dsh-mobile-control__pane-title dsh-mobile-control__diagnostics-title'); diagnosticsTitle.textContent = '连接诊断'
  diagnosticsView.append(diagnosticsTitle, diagnosticsIntro, diagnosticsSummary, diagnosticsToolbar, diagnosticsFeedback, diagnosticsChecks, wsPathsSection, diagnosticsDetails)
  const topbar = element('div', 'dsh-mobile-control__topbar')
  topbar.append(switcher, overview)
  const sidebarLabel = element('p', 'dsh-mobile-control__sidebar-label'); sidebarLabel.textContent = '控制台'
  const sidebarFoot = element('div', 'dsh-mobile-control__sidebar-foot')
  const sidebarFootLocal = element('span'); sidebarFootLocal.textContent = '局域网优先'
  const sidebarFootMark = element('span'); sidebarFootMark.textContent = 'DSH RELAY'
  sidebarFoot.append(sidebarFootLocal, sidebarFootMark)
  const sidebarArt = element('div', 'dsh-mobile-control__sidebar-art')
  const sidebarNote = element('span', 'dsh-mobile-control__sidebar-note'); sidebarNote.textContent = '我在这台电脑里'; sidebarNote.setAttribute('aria-hidden', 'true')
  const sidebarMascot = element('img', 'dsh-mobile-control__sidebar-mascot')
  sidebarMascot.src = MASCOT_DATA_URI; sidebarMascot.alt = ''; sidebarMascot.draggable = false; sidebarMascot.decoding = 'async'
  sidebarArt.append(sidebarNote, sidebarMascot)
  const sidebar = element('aside', 'dsh-mobile-control__sidebar')
  sidebar.append(sidebarLabel, topbar, sidebarArt, sidebarFoot)
  // ── 配对码（唯一配对入口；沿用旧标识 ONE CODE · 一码协同 作为兼容注释）────────────
  // The pairing store is already unified across LAN / FRP / P2P, so one code can
  // pair the phone once and let the App pick the best reachable channel. The
  // dedicated LAN/remote QR stations stay in the DOM for advanced channels, but
  // the primary surface shows a single collaboration QR.
  let onecodeLastChannel = ''
  let onecodePairUrl = ''
  let onecodeAppKey = ''
  let onecodeExpiresAt = 0
  let onecodeBusy = false
  const onecodeCard = element('section', 'dsh-mobile-control__onecode')
  const onecodeCopy = element('div', 'dsh-mobile-control__onecode-copy')
  const onecodeEyebrow = element('p', 'dsh-mobile-control__onecode-eyebrow'); onecodeEyebrow.textContent = 'PAIR CODE · 配对码'
  const onecodeTitle = element('h3', 'dsh-mobile-control__onecode-title'); onecodeTitle.textContent = '扫一次码，局域网和外网都能连'
  const onecodeDesc = element('p', 'dsh-mobile-control__onecode-desc'); onecodeDesc.textContent = '只保留这一个配对码：同一 Wi‑Fi 自动走局域网直连；远程访问开启后，离开局域网会自动切换外网连接，无需再次扫码。'
  const onecodeChannels = element('div', 'dsh-mobile-control__onecode-channels')
  const onecodeLanChip = element('span', 'dsh-mobile-control__onecode-chip')
  const onecodeLanDot = element('i', 'dsh-mobile-control__onecode-dot')
  const onecodeLanText = element('b'); onecodeLanText.textContent = '局域网'
  const onecodeLanState = element('em'); onecodeLanState.textContent = '正在读取'
  onecodeLanChip.append(onecodeLanDot, onecodeLanText, onecodeLanState)
  const onecodeRemoteChip = element('span', 'dsh-mobile-control__onecode-chip')
  const onecodeRemoteDot = element('i', 'dsh-mobile-control__onecode-dot')
  const onecodeRemoteText = element('b'); onecodeRemoteText.textContent = '远程访问'
  const onecodeRemoteState = element('em'); onecodeRemoteState.textContent = '正在读取'
  onecodeRemoteChip.append(onecodeRemoteDot, onecodeRemoteText, onecodeRemoteState)
  const onecodeSwitchChip = element('span', 'dsh-mobile-control__onecode-chip is-auto')
  const onecodeSwitchDot = element('i', 'dsh-mobile-control__onecode-dot')
  const onecodeSwitchText = element('b'); onecodeSwitchText.textContent = '自动切换'
  const onecodeSwitchState = element('em'); onecodeSwitchState.textContent = '已启用'
  onecodeSwitchChip.append(onecodeSwitchDot, onecodeSwitchText, onecodeSwitchState)
  onecodeChannels.append(onecodeLanChip, onecodeRemoteChip, onecodeSwitchChip)
  const onecodeActions = element('div', 'dsh-mobile-control__onecode-actions')
  const onecodeRefresh = element('button', 'dsh-mobile-control__onecode-primary'); onecodeRefresh.type = 'button'; onecodeRefresh.textContent = '刷新配对码'
  const onecodeCopyLink = element('button', 'dsh-mobile-control__onecode-secondary'); onecodeCopyLink.type = 'button'; onecodeCopyLink.textContent = '复制配对链接'
  const onecodeCopyKey = element('button', 'dsh-mobile-control__onecode-secondary'); onecodeCopyKey.type = 'button'; onecodeCopyKey.textContent = '复制密钥'
  onecodeActions.append(onecodeRefresh, onecodeCopyLink, onecodeCopyKey)
  const onecodeHint = element('p', 'dsh-mobile-control__onecode-hint'); onecodeHint.textContent = '开启连接总开关后自动生成配对码…'
  const onecodeStatus = element('p', 'dsh-mobile-control__onecode-status'); onecodeStatus.setAttribute('role', 'status'); onecodeStatus.setAttribute('aria-live', 'polite')
  const onecodeSecret = element('input', 'dsh-mobile-control__pair-secret'); onecodeSecret.type = 'text'; onecodeSecret.readOnly = true; onecodeSecret.hidden = true; onecodeSecret.setAttribute('aria-label', '配对码密钥')
  onecodeCopy.append(onecodeEyebrow, onecodeTitle, onecodeDesc, onecodeChannels, onecodeActions, onecodeHint, onecodeStatus, onecodeSecret)
  const onecodeQrWrap = element('div', 'dsh-mobile-control__onecode-qr-wrap')
  const onecodeQr = element('div', 'dsh-mobile-control__onecode-qr'); onecodeQr.hidden = true
  const onecodeQrEmpty = element('div', 'dsh-mobile-control__onecode-qr-empty')
  const onecodeQrEmptyTitle = element('strong'); onecodeQrEmptyTitle.textContent = '开启总开关后生成配对码'
  const onecodeQrEmptyHint = element('span'); onecodeQrEmptyHint.textContent = '只需配对一次，局域网与外网自动切换'
  onecodeQrEmpty.append(onecodeQrEmptyTitle, onecodeQrEmptyHint)
  const onecodeQrBadge = element('span', 'dsh-mobile-control__onecode-badge'); onecodeQrBadge.textContent = '1×'
  onecodeQrWrap.append(onecodeQrBadge, onecodeQr, onecodeQrEmpty)
  onecodeCard.append(onecodeCopy, onecodeQrWrap)
  panel.classList.add('is-onecode')
  // 合并后的单一连接页顺序：总开关 → 唯一配对码 → 局域网信息 → 设备 → 远程配置。
  lanView.replaceChildren(lanMainHead, connectionPanel, onecodeCard, httpFrameWarning, lanSetup, lanIntro, lanAccessCard, lanMetaRow, deviceSection, remoteDeviceSection, lanStrategy, remoteSettings)

  const onecodeHasRemote = (): boolean => remoteReady
  const onecodeEnabled = (): boolean => running || onecodeHasRemote()
  const paintOnecodeChannels = (): void => {
    onecodeLanState.textContent = running ? '已开启' : '未开启'
    onecodeLanChip.classList.toggle('is-on', running)
    const configured = remoteConfigReady()
    onecodeRemoteState.textContent = remoteReady
      ? '已就绪'
      : remoteRunning
        ? '连接中'
        : accountP2PReady
          ? '账号 P2P 就绪'
          : configured ? '未开启' : '未配置'
    onecodeRemoteChip.classList.toggle('is-on', remoteReady || accountP2PReady)
    onecodeRemoteChip.classList.toggle('is-busy', !remoteReady && !accountP2PReady && remoteRunning)
    const enabled = onecodeEnabled()
    onecodeRefresh.disabled = onecodeBusy || !enabled
    onecodeCopyLink.disabled = onecodeBusy || !enabled || onecodePairUrl === ''
    onecodeCopyKey.disabled = onecodeBusy || !enabled || onecodeAppKey === ''
    if (!enabled && !onecodeBusy) {
      onecodeQrEmptyTitle.textContent = '开启总开关后生成配对码'
      onecodeQrEmptyHint.textContent = '只需配对一次，局域网与外网自动切换'
    }
  }
  const renderOnecodeQr = (svg: string, variants?: Record<string, string>): void => {
    if (svg === '') { onecodeQr.hidden = true; onecodeQrEmpty.hidden = false; return }
    const image = element('img')
    image.alt = t('pairingQr'); image.width = 188; image.height = 188
    const chosenSvg = variants?.plain ?? svg
    // Gateway QR ink is light mint (#eef7f0) for dark panels; recolor it to the
    // brand deep green so it stays crisp on the warm paper surface.
    const renderedSvg = chosenSvg
      .replace(/fill="#ffffff"/giu, 'fill="none"').replace(/fill="#fff"/giu, 'fill="none"').replace(/fill="white"/giu, 'fill="none"')
      .replace(/#eef7f0/giu, '#143f31')
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderedSvg)}`
    onecodeQr.replaceChildren(image)
    onecodeQr.hidden = false
    onecodeQrEmpty.hidden = true
  }
  const refreshOnecode = async (): Promise<void> => {
    if (onecodeBusy) return
    if (!onecodeEnabled()) {
      onecodeLastChannel = ''
      onecodePairUrl = ''
      onecodeAppKey = ''
      onecodeExpiresAt = 0
      renderOnecodeQr('')
      onecodeQrEmptyTitle.textContent = '开启总开关后生成配对码'
      onecodeQrEmptyHint.textContent = '只需配对一次，局域网与外网自动切换'
      onecodeHint.textContent = '配对码已暂停 · 请先开启连接总开关'
      onecodeStatus.textContent = ''
      paintOnecodeChannels()
      return
    }
    onecodeBusy = true
    onecodeRefresh.disabled = true
    const endpoint = onecodeHasRemote() ? '/api/mobile-access/remote/pairing/open' : '/api/mobile-access/lan/pairing/open'
    onecodeLastChannel = onecodeHasRemote() ? 'remote' : 'lan'
    try {
      const data = await controlRequestJson(endpoint, { method: 'POST', body: '{}' })
      const svg = typeof data.qrSvg === 'string' ? data.qrSvg : ''
      if (svg === '') throw new Error('qr_missing')
      onecodePairUrl = typeof data.pairUrl === 'string' ? data.pairUrl : ''
      onecodeAppKey = typeof data.appKey === 'string' ? data.appKey : ''
      onecodeExpiresAt = typeof data.expiresAt === 'number' && data.expiresAt > Date.now() ? data.expiresAt : Date.now() + 90_000
      const variants = typeof data.qrStyles === 'object' && data.qrStyles !== null ? data.qrStyles as Record<string, string> : undefined
      renderOnecodeQr(svg, variants)
      onecodeStatus.textContent = ''
      onecodeHint.textContent = onecodeHasRemote()
        ? '已生成全域配对码 · 同一 Wi‑Fi 走局域网，离开后自动切换外网'
        : accountP2PReady
          ? '已生成配对码 · 账号 P2P 可外网连接，离开局域网自动切换'
          : '已生成局域网配对码 · 开启远程访问后自动升级为外网连接'
      paintOnecodeChannels()
    } catch {
      onecodeStatus.textContent = '生成配对码失败，请确认连接总开关已开启后重试'
      onecodeExpiresAt = Date.now() + 6_000
    } finally {
      onecodeBusy = false
      paintOnecodeChannels()
    }
  }
  const ensureFreshOnecode = (): void => {
    if (panel.hidden || onecodeCard.hidden) return
    if (!onecodeEnabled()) { paintOnecodeChannels(); return }
    if (!onecodeQr.hidden && onecodeExpiresAt > Date.now() + 5_000) return
    void refreshOnecode()
  }
  const clearOnecode = (): void => {
    onecodeLastChannel = ''
    onecodePairUrl = ''
    onecodeAppKey = ''
    onecodeExpiresAt = 0
    renderOnecodeQr('')
    onecodeSecret.hidden = true
    onecodeStatus.textContent = ''
    onecodeQrEmptyTitle.textContent = '开启总开关后生成配对码'
    onecodeQrEmptyHint.textContent = '只需配对一次，局域网与外网自动切换'
    onecodeHint.textContent = '配对码已暂停 · 请先开启连接总开关'
    paintOnecodeChannels()
  }
  const copyOnecodeValue = async (value: string, okText: string): Promise<void> => {
    if (value === '') { onecodeStatus.textContent = '请先开启总开关并生成配对码'; return }
    try {
      await navigator.clipboard.writeText(value)
      onecodeStatus.textContent = okText
    } catch {
      onecodeSecret.value = value
      onecodeSecret.hidden = false
      onecodeSecret.focus(); onecodeSecret.select()
      onecodeStatus.textContent = '已展开内容，请按 ⌘C / Ctrl+C 复制'
    }
  }
  onecodeRefresh.addEventListener('click', () => { void refreshOnecode() })
  onecodeCopyLink.addEventListener('click', () => { void copyOnecodeValue(onecodePairUrl, '配对链接已复制') })
  onecodeCopyKey.addEventListener('click', () => { void copyOnecodeValue(onecodeAppKey, '配对密钥已复制') })
  window.setInterval(() => {
    if (panel.hidden || onecodeCard.hidden) return
    if (!onecodeEnabled()) { paintOnecodeChannels(); return }
    if (onecodeExpiresAt > 0) {
      const remaining = Math.max(0, Math.ceil((onecodeExpiresAt - Date.now()) / 1000))
      if (!onecodeBusy) onecodeHint.textContent = remaining > 0 ? `配对码 ${remaining} 秒后自动刷新 · 配对一次，局域网与外网自动切换` : '配对码已到期，正在刷新…'
      if (remaining === 0 && !onecodeBusy && !onecodeQr.hidden) void refreshOnecode()
    }
    paintOnecodeChannels()
  }, 1000)

  const workspace = element('div', 'dsh-mobile-control__workspace')
  workspace.append(releaseNotice, updateCard, extensionRecovery.section, lanView, accountView, diagnosticsView)
  const panelArt = element('img', 'dsh-mobile-control__panel-art')
  panelArt.src = MASCOT_DATA_URI; panelArt.alt = ''; panelArt.draggable = false; panelArt.decoding = 'async'; panelArt.setAttribute('aria-hidden', 'true')
  const shell = element('div', 'dsh-mobile-control__shell')
  shell.append(sidebar, workspace, panelArt)
  panel.append(header, shell); root.append(panel)
  // DSH 的“解除卡顿”会重建插件客户端；旧实例可能没走 dispose，直接 append 会留下
  // 两个可交互的驭元面板（重复按钮、重复轮询）。挂载前先清掉同类的旧根节点。
  for (const stale of document.querySelectorAll('.dsh-mobile-control')) stale.remove()
  document.body.append(root)
  let running = false
  var panelOpen = !panel.hidden
  let localOrigin = ''
  let lanOrigin = ''
  let lanConfigured = true
  let lanRestartRequired = false
  let lanSetupLoaded = false
  let remoteRunning = false
  let remoteReady = false
  // 设备连接总览需要同时知道“远程访问提供方”和“账号 P2P”两条远程路径：
  // 只登录账号 P2P 也必须显示为远程就绪，而不能退回“未运行”。
  let accountP2PReady = false
  let providerRemoteReady = false
  let providerRemoteRunning = false
  let providerRemoteState = 'off'
  let providerRemoteMeta = ''
  let providerRemoteOrigin = ''
  let providerRemoteStatusText = ''
  const p2pReadyFrom = (value: unknown): boolean => {
    if (value === null || typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    return record.available === true || record.ready === true
  }
  function paintOverviewRemote(): void {
    const providerPending = !providerRemoteReady && providerRemoteRunning
      && (providerRemoteState === 'starting' || providerRemoteState === 'connecting' || providerRemoteState === 'needs-login')
    const providerAttention = providerRemoteState === 'error' || providerRemoteState === 'unavailable'
    if (providerRemoteReady) {
      overviewRemoteValue.textContent = t('overviewReady')
      overviewRemoteMeta.textContent = providerRemoteMeta
      overviewRemoteMeta.title = providerRemoteOrigin !== '' ? providerRemoteOrigin : providerRemoteStatusText
      overviewRemote.classList.add('is-on')
      overviewRemote.classList.remove('is-pending', 'is-attention')
    } else if (accountP2PReady) {
      overviewRemoteValue.textContent = t('overviewReady')
      overviewRemoteMeta.textContent = t('overviewP2PMeta')
      overviewRemoteMeta.title = t('remoteP2PReadyNote')
      overviewRemote.classList.add('is-on')
      overviewRemote.classList.remove('is-pending', 'is-attention')
    } else {
      overviewRemoteValue.textContent = providerPending
        ? t('overviewConnecting')
        : providerAttention ? t('overviewAttention') : t('overviewNotRunning')
      overviewRemoteMeta.textContent = providerRemoteMeta
      overviewRemoteMeta.title = providerRemoteOrigin !== '' ? providerRemoteOrigin : providerRemoteStatusText
      overviewRemote.classList.remove('is-on')
      overviewRemote.classList.toggle('is-pending', providerPending)
      overviewRemote.classList.toggle('is-attention', providerAttention)
    }
  }
  let remoteProvider: MobileRemoteProvider = 'tailscale'
  let remoteLoginUrl = ''
  let remoteSetupUrl = ''
  let remoteSetupPending = false
  let remoteSetupOpenedAt = 0
  let remoteReconnectBusy = false
  let remoteProviderBusy = false
  let accountBusy = false
  let accountPending = false
  let accountPollTimer: number | undefined
  let accountCountdownTimer: number | undefined
  let accountCurrentCode = ''
  let accountQrPayload = ''
  let accountApprovalUrl = ''
  let accountExpiresAt = 0
  // A failed control action stores its message here so the repaint that loadRemote() runs in the
  // action's finally cannot replace it before the user reads it. The repaint that would have
  // erased it consumes the value instead, so it never lingers over a later state.
  let remoteFailureText: string | undefined
  let cpolarInstalled = false
  let cpolarConfigured = false
  let cloudflaredInstalled = false
  let cloudflaredDownloadSize = ''
  let cloudflaredTunnelMode: 'quick' | 'named' = 'quick'
  let cloudflaredModeDraft: 'quick' | 'named' | null = null
  let cloudflaredTunnelConfigured = false
  let configuredCloudflaredHostname = ''
  let configuredCloudflaredPort = 3444
  // Once the user types in a field, polls must stop writing to it, or a stale
  // value the user is mid-edit would be silently replaced by the saved one.
  let cloudflaredHostnameDirty = false
  let cloudflaredPortDirty = false
  let originConfigured = false
  let originFormDirty = false
  let originFormBusy = false
  let caddyFormBusy = false
  let caddyModeManagedSelected = false
  let caddyFormDirty = false
  let caddyModePreviewDirty = false
  const showCaddyFeedback = (message: string, isError = false): void => {
    caddyFeedback.textContent = message
    caddyFeedback.classList.toggle('is-error', isError)
    caddyFeedback.hidden = false
  }
  const setCaddyFormBusy = (busy: boolean): void => {
    caddyFormBusy = busy
    remoteProviderBusy = busy
    remoteSnapshotEpoch += 1
    caddyInstall.setAttribute('aria-busy', String(busy))
    caddySave.setAttribute('aria-busy', String(busy))
    renderRemote(latestRemoteState)
  }
  let remoteSnapshotEpoch = 0
  let latestRemoteState: Record<string, unknown> = {}
  let frpInstalled = false
  let frpConfigured = false
  let selectedProviderPrepared = true
  let selectedProviderBadge = '内置 · 无需配置'
  let selectedProviderLockReason = ''
  let frpLayoutInitialized = false
  let frpDownloadSize = '14.0'
  let configuredFrpServer = ''
  let configuredFrpPort = 7000
  let configuredFrpOrigin = ''
  let configuredFrpVhostPort = 7080
  let configuredFrpPublicPort = 38_080
  /** Proxy name the host writes into its frpc.toml; the local clipboard copy must match. */
  let configuredFrpProxyName: string | undefined
  let frpConfiguredMode: 'deploy' | 'attach' = 'deploy'
  let frpConfiguredEntryTls: 'public-ip-cert' | 'self-signed' = 'public-ip-cert'
  let frpModeDraft = false
  let frpEntryTlsDraft = false
  let frpVhostDraft = false
  let frpAttachVhostExplicit = false
  let providerInfoPinned = false
  let providerInfoHovered = false
  let previousAccessView: 'lan' | 'remote' | 'account' = 'lan'
  let diagnosticsBusy = false
  let copiedDiagnosticReport = ''
  let pluginUpdateAvailable = false
  let pluginLatestVersion = ''
  let pluginReleaseNotes = ''
  let updateInFlight = false
  const renderRelease = (data: Record<string, unknown>): void => {
    const release = clientReleaseInfo(data)
    pluginUpdateAvailable = release.updateAvailable
    pluginLatestVersion = release.latestVersion ?? ''
    pluginReleaseNotes = release.releaseNotes ?? ''
    updatePlugin.hidden = !pluginUpdateAvailable || !diagnosticsView.hidden || !updateCard.hidden
    updatePlugin.textContent = t('updatePlugin')
    if (pluginLatestVersion !== '') updatePlugin.setAttribute('aria-label', t('updatePluginAria', { version: pluginLatestVersion }))
  }
  const syncProviderInfo = (): void => {
    const open = providerInfoPinned || providerInfoHovered || providerInfo.contains(document.activeElement)
    providerInfoPopover.hidden = !open
    providerInfoButton.setAttribute('aria-expanded', String(open))
  }
  providerInfo.addEventListener('pointerenter', () => { providerInfoHovered = true; syncProviderInfo() })
  providerInfo.addEventListener('pointerleave', () => { providerInfoHovered = false; syncProviderInfo() })
  providerInfo.addEventListener('focusin', syncProviderInfo)
  providerInfo.addEventListener('focusout', () => { window.setTimeout(syncProviderInfo, 0) })
  providerInfoButton.addEventListener('click', () => { providerInfoPinned = !providerInfoPinned; syncProviderInfo() })
  providerInfoButton.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    providerInfoPinned = false
    providerInfoHovered = false
    providerInfoPopover.hidden = true
    providerInfoButton.setAttribute('aria-expanded', 'false')
  })
  const selectView = (requested: 'lan' | 'remote' | 'account' | 'diagnostics'): void => {
    const view: 'lan' | 'account' | 'diagnostics' = requested === 'remote' ? 'lan' : requested
    if (!panel.hidden) void extensionRecovery.refresh()
    if (view !== 'diagnostics') previousAccessView = view
    lanView.hidden = view !== 'lan'
    accountView.hidden = view !== 'account'
    diagnosticsView.hidden = view !== 'diagnostics'
    connectTab.setAttribute('aria-pressed', String(view === 'lan'))
    accountTab.setAttribute('aria-pressed', String(view === 'account'))
    connectTab.classList.toggle('is-active', view === 'lan')
    accountTab.classList.toggle('is-active', view === 'account')
    if (view === 'lan') {
      onecodeCard.hidden = false
      void ensureFreshOnecode()
      loadRemote()
    } else {
      onecodeCard.hidden = true
    }
    diagnosticsEntry.setAttribute('aria-pressed', String(view === 'diagnostics'))
    diagnosticsEntry.textContent = view === 'diagnostics' ? t('back') : t('diagnostics')
    diagnosticsEntry.setAttribute('aria-label', view === 'diagnostics' ? t('backToMobile') : t('openDiagnostics'))
    overview.hidden = view === 'diagnostics'
    overviewLan.classList.toggle('is-current', view === 'lan')
    overviewRemote.classList.toggle('is-current', view === 'lan' && remoteRunning)
    overviewAccount.classList.toggle('is-current', view === 'account')
    if (view !== 'lan' && !remoteSettings.hidden) setRemoteSettingsOpen(false)
    if (view === 'account') { randomizeAccountAvatar(); void loadAccountStatus() }
    if (view === 'diagnostics') {
      wsPathsSeenAttempts = wsBlockedTotal(wsPathsBlocked)
      renderWsDot()
      if (!wsPathsLoaded) loadWsPaths()
    }
    updatePlugin.hidden = view === 'diagnostics' || !pluginUpdateAvailable
    switcher.hidden = view === 'diagnostics'
    title.textContent = '驭元'
    workspace.scrollTop = 0
  }
  connectTab.addEventListener('click', () => {
    selectView('lan')
  })
  accountTab.addEventListener('click', () => { selectView('account'); void loadAccountStatus() })
  const openAccountView = (): void => {
    selectView('account')
    void loadAccountStatus()
    accountStart.focus({ preventScroll: true })
  }
  overviewLan.addEventListener('click', () => { selectView('lan') })
  overviewRemote.addEventListener('click', () => {
    selectView('lan')
    if (!remoteConfigReady()) setRemoteSettingsOpen(true)
  })
  overviewAccount.addEventListener('click', openAccountView)
  const setOpen = (open: boolean): void => {
    panel.hidden = !open
    panelOpen = open
    if (open) syncPanelTheme()
    if (open) void extensionRecovery.refresh()
    if (open) void ensureFreshOnecode()
    if (open) loadRemote()
    if (open) loadDevicesWhenReady()
    if (open) {
      workspace.scrollTop = 0
      pollPairingOutcome()
      if (qrDevicePollTimer === undefined) {
        const once = window.setInterval(pollPairingOutcome, 8_000)
        qrDevicePollTimer = once
      }
    } else if (qrDevicePollTimer !== undefined) {
      window.clearInterval(qrDevicePollTimer)
      qrDevicePollTimer = undefined
    }
    for (const trigger of document.querySelectorAll('.dsh-mobile-control__trigger')) trigger.setAttribute('aria-expanded', String(open))
  }
  const render = (data: Record<string, unknown>): void => {
    lanConfigured = data.configured !== false
    lanRestartRequired = data.restartRequired === true
    running = data.running === true
    localOrigin = running && typeof data.localOrigin === 'string' ? data.localOrigin : ''
    lanOrigin = running && typeof data.lanOrigin === 'string' ? data.lanOrigin : ''
    lanSetup.hidden = lanConfigured && !lanRestartRequired
    lanSetupForm.hidden = lanRestartRequired
    lanSetupIntro.hidden = lanRestartRequired
    lanIntro.hidden = !lanConfigured || lanRestartRequired || !running
    lanIntro.textContent = lanOrigin !== '' ? t('lanIntro') : t('lanIntroLocalOnly')
    if (!lanConfigured && !lanSetupLoaded) loadLanSetup()
    if (lanRestartRequired) {
      const pendingOrigin = typeof data.pendingOrigin === 'string' ? data.pendingOrigin : ''
      lanSetupStatus.textContent = t('lanSetupRestart', { origin: pendingOrigin })
    } else if (!lanConfigured && lanSetupStatus.textContent === '') {
      lanSetupStatus.textContent = t('lanSetupRequired')
    }
    localAccess.hidden = localOrigin === ''
    accessLink.href = localOrigin
    accessLink.textContent = localOrigin
    accessLink.title = localOrigin
    accessCopy.hidden = localOrigin === ''
    lanAccessRow.hidden = lanOrigin === ''
    lanAccessLink.href = lanOrigin
    lanAccessLink.textContent = lanOrigin
    lanAccessLink.title = lanOrigin
    lanAccessCopy.hidden = lanOrigin === ''
    access.hidden = localOrigin === '' && lanOrigin === ''
    overviewLanValue.textContent = running ? t('overviewOn') : t('overviewOff')
    overviewLanMeta.textContent = lanOrigin !== '' ? lanOrigin : localOrigin !== '' ? localOrigin : t('overviewLanHint')
    overviewLanMeta.title = lanOrigin !== '' ? lanOrigin : localOrigin
    overviewLan.classList.toggle('is-on', running)
    overviewLan.classList.toggle('is-attention', !lanConfigured || lanRestartRequired)
    const extensionData = data.extensions
    if (extensionData !== null && typeof extensionData === 'object') {
      const loaded = typeof (extensionData as { loaded?: unknown }).loaded === 'number' ? (extensionData as { loaded: number }).loaded : 0
      const failed = typeof (extensionData as { failed?: unknown }).failed === 'number' ? (extensionData as { failed: number }).failed : 0
      extensionStatus.hidden = false
      extensionStatus.textContent = failed === 0 ? t('extensionsLoaded', { loaded }) : t('extensionsFailed', { loaded, failed })
    } else extensionStatus.hidden = true
    if (panelOpen && devicePanel.childElementCount === 0) loadDevices()
    if (running) { ensureFreshOnecode() } else if (!remoteReady) { clearOnecode() }
    paintConnectionControls()
    paintOnecodeChannels()
    manageRow.hidden = !lanConfigured || lanRestartRequired
    manageDevices.disabled = !running
    resetAll.disabled = !running
  }

  const activeProviderLabel = (): string => remoteProvider === 'cpolar' ? 'cpolar'
    : remoteProvider === 'cloudflared' ? 'cloudflared'
      : remoteProvider === 'frp' ? t('frpName')
        : remoteProvider === 'origin' ? t(caddyModeManagedSelected ? 'caddyName' : 'originName')
          : 'Tailscale Funnel'
  const remoteConfigReady = (): boolean => selectedProviderPrepared
  const remoteConfigButtonLabel = (closed: boolean): void => {
    remoteSettingsToggle.textContent = closed ? '远程配置' : '收起远程配置'
    remoteSettingsToggle.classList.toggle('needs-config', !remoteConfigReady())
  }
  const paintConnectionControls = (): void => {
    const masterOn = running || remoteRunning || remoteReady
    const configReady = remoteConfigReady()
    const providerLabel = activeProviderLabel()
    const remoteLockReason = !configReady ? selectedProviderLockReason : !masterOn ? '请先开启连接总开关，再开启远程访问。' : ''
    const remoteLocked = remoteLockReason !== '' && !remoteRunning
    masterSwitch.classList.toggle('is-on', masterOn)
    masterSwitch.setAttribute('aria-checked', String(masterOn))
    masterSwitch.disabled = masterBusy
    masterSwitch.setAttribute('aria-busy', String(masterBusy))
    masterState.textContent = masterBusy ? '正在切换…' : masterOn ? (running ? '已开启 · 局域网入口运行中' : '已开启') : '已关闭'
    masterState.classList.toggle('is-on', masterOn)
    remoteSwitch.classList.toggle('is-on', remoteRunning)
    remoteSwitch.classList.toggle('is-locked', remoteLocked)
    remoteSwitch.setAttribute('aria-checked', String(remoteRunning))
    remoteSwitch.setAttribute('aria-disabled', String(remoteLocked))
    remoteSwitch.disabled = remoteProviderBusy || remoteSwitchBusy
    remoteSwitch.setAttribute('aria-busy', String(remoteSwitchBusy))
    remoteConfigBadge.textContent = selectedProviderBadge
    remoteConfigBadge.classList.toggle('is-ready', configReady)
    remoteRowHint.textContent = remoteLocked
      ? `${remoteLockReason}解锁后才能开启远程访问。`
      : remoteRunning
        ? (remoteReady ? `远程访问已开启（${providerLabel}）；已配对设备离开局域网后会自动经外网连接。` : `正在启动 ${providerLabel} 通道；就绪后已配对设备可自动经外网连接。`)
        : accountP2PReady ? `账号 P2P 已就绪；远程开关用于 ${providerLabel} 通道，开启后已配对设备离开局域网即可外网连接。` : '开启后，已配对设备离开局域网会自动经外网连接，无需重新扫码。'
    remoteRowHint.classList.toggle('is-warning', remoteLocked)
    remoteRowState.textContent = remoteSwitchBusy ? '正在切换…' : remoteRunning ? (remoteReady ? '已开启 · 外网入口就绪' : '已开启 · 正在验证通道') : '已关闭'
    remoteRowState.classList.toggle('is-on', remoteRunning)
    remoteRowState.classList.toggle('is-warning', remoteLocked)
    remoteConfigBadge.title = remoteLockReason
    remoteRow.classList.toggle('is-locked', remoteLocked)
    if (!remoteRunning) {
      overviewRemoteValue.textContent = configReady ? '未开启' : '未配置'
      overviewRemoteMeta.textContent = configReady ? `${providerLabel} · 等待开启` : `${providerLabel} · 待配置`
    }
    remoteConfigButtonLabel(Boolean(remoteSettings.hidden))
  }
  const setMaster = async (next: boolean): Promise<void> => {
    if (masterBusy) return
    if (!next && !(running || remoteRunning || remoteReady)) return
    masterBusy = true
    paintConnectionControls()
    try {
      if (!next) {
        let remoteStopped = false
        if (remoteRunning) {
          try {
            const stopped = await controlRequestJson('/api/mobile-access/remote/control', { method: 'POST', body: JSON.stringify({ running: false }) })
            renderRemote(stopped)
            remoteStopped = true
          } catch (error) {
            showConnectionNotice(`远程通道停止失败：${String(error)}`, true)
          }
        }
        try {
          const data = await controlRequestJson('/api/mobile-access/lan/control', { method: 'POST', body: JSON.stringify({ running: false }) })
          render(data)
          clearOnecode()
          showConnectionNotice(remoteStopped ? '总开关已关闭，局域网与远程访问均已停止。' : '总开关已关闭，局域网入口已停止。')
        } catch (error) {
          showConnectionNotice(`关闭失败：${String(error)}`, true)
        }
      } else {
        try {
          const data = await controlRequestJson('/api/mobile-access/lan/control', { method: 'POST', body: JSON.stringify({ running: true }) })
          render(data)
          showConnectionNotice(remoteConfigReady()
            ? '总开关已开启，可扫码配对；需要外网时再开启远程访问。'
            : '总开关已开启，可扫码配对；完成远程配置后可在外网继续连接。')
        } catch (error) {
          const code = String(error)
          if (code.includes('lan_setup_required') || code.includes('lan_setup_restart_required') || !lanConfigured) {
            lanSetup.hidden = false
            loadLanSetup()
            lanSetup.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
            showConnectionNotice('请先在下方完成局域网配置，再开启连接总开关。', true)
          } else {
            showConnectionNotice(`开启失败：${code}`, true)
          }
        }
      }
    } finally {
      masterBusy = false
      paintConnectionControls()
      loadRemote()
    }
  }
  const setRemoteEnabled = async (next: boolean): Promise<void> => {
    if (remoteSwitchBusy || remoteProviderBusy) return
    const configReady = remoteConfigReady()
    const masterOn = running || remoteRunning || remoteReady
    if (next && !configReady) {
      showConnectionNotice(selectedProviderLockReason || '请先在「远程配置」页面完成所选通道配置，然后再开启远程访问。', true)
      remoteRowHint.classList.add('is-warning')
      return
    }
    if (next && !masterOn) {
      showConnectionNotice('请先开启连接总开关，再开启远程访问。', true)
      return
    }
    remoteSwitchBusy = true
    paintConnectionControls()
    try {
      const data = await controlRequestJson('/api/mobile-access/remote/control', { method: 'POST', body: JSON.stringify({ running: next }) })
      if (next) startFrpLogPolling()
      renderRemote(data)
      if (next) showConnectionNotice(`远程访问开关已开启（${activeProviderLabel()}）；已配对设备离开局域网后会自动经外网连接，无需重新配对。`)
      else showConnectionNotice('远程访问开关已关闭，局域网连接不受影响。')
    } catch (error) {
      remoteFailureText = remoteFailureTextFor(error, 'requestFailed')
      remoteStatus.textContent = remoteFailureText
      showConnectionNotice(`远程访问切换失败：${String(error)}`, true)
    } finally {
      remoteSwitchBusy = false
      paintConnectionControls()
    }
  }
  masterSwitch.addEventListener('click', () => { void setMaster(!(running || remoteRunning || remoteReady)) })
  remoteSwitch.addEventListener('click', () => { void setRemoteEnabled(!remoteRunning) })
  const renderLanSetup = (data: Record<string, unknown>): void => {
    if (data.restartRequired === true || data.configured === true) {
      render(data)
      return
    }
    const networks = Array.isArray(data.networks) ? data.networks.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : []
    lanSetupSelect.replaceChildren()
    const hasRecommended = networks.some(network => network.recommended === true)
    if (!hasRecommended && networks.length > 1) {
      const placeholder = element('option'); placeholder.value = ''; placeholder.textContent = t('lanSetupChooseNetwork'); placeholder.disabled = true; placeholder.selected = true
      lanSetupSelect.append(placeholder)
    }
    for (const network of networks) {
      if (typeof network.address !== 'string' || typeof network.name !== 'string') continue
      const option = element('option'); option.value = network.address
      option.textContent = `${network.name} · ${network.address}${network.recommended === true ? ` · ${t('lanSetupRecommended')}` : ''}`
      option.selected = network.recommended === true || (!hasRecommended && networks.length === 1)
      lanSetupSelect.append(option)
    }
    const available = networks.some(network => typeof network.address === 'string' && typeof network.name === 'string')
    lanSetupConfigure.disabled = lanSetupSelect.value === ''
    lanSetupStatus.textContent = available ? t('lanSetupRequired') : t('lanSetupNoNetworks')
    lanSetupNote.hidden = data.windowsFirewall !== true
  }
  lanSetupSelect.addEventListener('change', () => { lanSetupConfigure.disabled = lanSetupSelect.value === '' })
  const loadLanSetup = (): void => {
    lanSetupLoaded = true
    lanSetupRefresh.disabled = true
    void controlRequestJson('/api/mobile-access/lan/setup').then(renderLanSetup, () => {
      lanSetupStatus.textContent = t('lanSetupFailed')
    }).finally(() => { lanSetupRefresh.disabled = false })
  }
  lanSetupRefresh.addEventListener('click', () => { loadLanSetup() })
  lanSetupConfigure.addEventListener('click', () => {
    if (lanSetupSelect.value === '') return
    lanSetupConfigure.disabled = true
    lanSetupRefresh.disabled = true
    lanSetupConfigure.textContent = t('lanSetupConfiguring')
    lanSetupStatus.textContent = t('lanSetupConfiguring')
    void controlRequestJson('/api/mobile-access/lan/setup', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, address: lanSetupSelect.value, configureFirewall: true }),
    }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(renderLanSetup, () => {
      lanSetupStatus.textContent = t('lanSetupFailed')
    }).finally(() => {
      lanSetupConfigure.textContent = t('lanSetupConfigure')
      lanSetupRefresh.disabled = false
      lanSetupConfigure.disabled = lanRestartRequired || lanSetupSelect.options.length === 0
    })
  })
  const showQr = (svg: string, target: HTMLDivElement): void => {
    target.replaceChildren()
    delete target.dataset.qrStyle
    if (svg === '') {
      target.hidden = true
      return
    }
    // Pairing codes come from the gateway already in a light-mint ink so they
    // can float on the dark panel without a white plate. Strip any plate the
    // renderer still emits; account codes keep their dark ink on white.
    const qrStyles = ['plain', 'anime', 'manga'] as const
    const qrStyle = qrStyles[Math.floor(Math.random() * qrStyles.length)] ?? 'plain'
    target.dataset.qrStyle = qrStyle
    const transparentSvg = svg
      .replace(/fill="#ffffff"/giu, 'fill="none"')
      .replace(/fill="#fff"/giu, 'fill="none"')
      .replace(/fill="white"/giu, 'fill="none"')
    const qrInk = qrStyle === 'anime' ? '#8a3554' : qrStyle === 'manga' ? '#6e4a1f' : '#155b43'
    const renderedSvg = transparentSvg.replace(/#eef7f0/giu, qrInk)
    const image = element('img')
    image.alt = t('pairingQr')
    image.width = 176
    image.height = 176
    // btoa() throws on non-Latin1 SVG labels; encodeURIComponent keeps every
    // QR payload (including Chinese device names) renderable in the panel.
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderedSvg)}`
    image.addEventListener('error', () => { target.hidden = true }, { once: true })
    target.hidden = false
    target.append(image)
  }
  let qrDevicePollTimer: number | undefined
  let knownDeviceIds = ''
  const pollPairingOutcome = (): void => {
    if (!panelOpen || !running) return
    void controlRequestJson('/api/mobile-access/lan/devices').then(data => {
      const devices = Array.isArray(data.devices) ? data.devices as Record<string, unknown>[] : []
      const ids = devices.map(entry => typeof entry.deviceId === 'string' ? entry.deviceId : typeof entry.id === 'string' ? entry.id : '').join(',')
      // The list must follow the Host's real records, not only fill an empty
      // placeholder. Without this, a phone that pairs while the panel is open
      // never appears until the whole panel is reopened — the "fake history"
      // symptom users see after a successful scan.
      if (ids !== knownDeviceIds) {
        const previous = knownDeviceIds === '' ? [] : knownDeviceIds.split(',')
        const added = previous.length > 0 && ids.split(',').some(id => id !== '' && !previous.includes(id))
        knownDeviceIds = ids
        renderDevices(data)
        if (added) {
          void refreshOnecode()
          return
        }
      }
    }, () => {})
  }
  const formatMoment = (ms: unknown): string => typeof ms === 'number'
    ? new Date(ms).toLocaleString(localeTag, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    : ''
  /** Hardware line for a paired device: model (or platform) · first paired · expires. */
  const deviceMetaText = (device: Record<string, unknown>, label = ''): string => {
    const model = typeof device.model === 'string' ? device.model.trim() : ''
    const platform = typeof device.platform === 'string' ? device.platform.trim() : ''
    const platformNames: Record<string, string> = { ios: 'iPhone', ipados: 'iPad', android: 'Android', harmony: 'HarmonyOS', harmonyos: 'HarmonyOS', openharmony: 'HarmonyOS', web: t('platformWeb'), macos: 'Mac', windows: 'Windows', linux: 'Linux' }
    let hardware = model !== '' ? model.replace(/^(iPhone|iPad)\s*·\s*/u, '') : platformNames[platform] ?? ''
    // DeviceIdentity falls back to the raw hardware identifier for models the
    // OS does not name (e.g. iPhone19,2). Never show that code in the product UI.
    if (/^(?:iPhone|iPad)\d+,\d+$/u.test(hardware)) hardware = hardware.startsWith('iPad') ? 'iPad' : 'iPhone'
    const identity = hardware !== '' ? hardware : t('deviceModelUnknown')
    const parts: string[] = []
    if (identity !== label.trim() && !label.trim().includes(identity)) parts.push(identity)
    const lastSeenAt = formatMoment(device.lastSeenAt)
    if (lastSeenAt !== '') parts.push(t('deviceLastSeen', { time: lastSeenAt }))
    const createdAt = formatMoment(device.createdAt)
    if (createdAt !== '' && lastSeenAt === '') parts.push(t('deviceFirstSeen', { time: createdAt }))
    return parts.join(' · ')
  }
  /** Prefer the concrete model when the App only sent a generic "iPhone" label. */
  const deviceDisplayLabel = (device: Record<string, unknown>): string => {
    const raw = typeof device.label === 'string' ? device.label.trim() : ''
    const model = typeof device.model === 'string' ? device.model.trim().replace(/^(iPhone|iPad)\s*·\s*/u, '') : ''
    const generic = raw === '' || /^(?:iPhone|iPad|Android|手机|设备)$/iu.test(raw)
    if (generic && model !== '' && !/^(?:iPhone|iPad)\d+,\d+$/u.test(model)) return model
    return raw !== '' ? raw : t('device')
  }
  const devicePlatformIcon = (device: Record<string, unknown>): HTMLSpanElement => {
    const platform = typeof device.platform === 'string' ? device.platform.trim().toLowerCase() : ''
    const model = typeof device.model === 'string' ? device.model.toLowerCase() : ''
    const kind = /ipad/.test(platform + model) ? 'tablet'
      : platform === 'ios' ? 'phone'
      : platform === 'android' || platform.startsWith('harmony') ? 'android'
      : platform === 'macos' ? 'laptop'
      : platform === 'windows' ? 'desktop'
      : platform === 'linux' ? 'linux'
      : platform === 'web' ? 'web' : 'device'
    const paths: Record<string, string> = {
      phone: '<rect x="7" y="3" width="10" height="18" rx="2.4"/><path d="M10.2 18.4h3.6"/>',
      tablet: '<rect x="4.5" y="3.5" width="15" height="17" rx="2.4"/><path d="M10.4 17.8h3.2"/>',
      android: '<rect x="6.3" y="6.2" width="11.4" height="14.6" rx="2.2"/><path d="M9.2 3.5 10.8 6M14.8 3.5 13.2 6"/><path d="M9.4 10.4v1.8M14.6 10.4v1.8"/>',
      laptop: '<rect x="4" y="5" width="16" height="11" rx="1.6"/><path d="M2.5 18.5h19"/>',
      desktop: '<rect x="3" y="4" width="18" height="12" rx="1.6"/><path d="M8 20h8M12 16v4"/>',
      linux: '<path d="M12 3.5c-2.2 0-3.4 2.2-3.4 5.1 0 2.2-1.2 3.8-2.3 5.5-.8 1.3-.3 3 1.3 3.4 1.2.3 2.6.5 4.4.5s3.2-.2 4.4-.5c1.6-.4 2.1-2.1 1.3-3.4-1.1-1.7-2.3-3.3-2.3-5.5 0-2.9-1.2-5.1-3.4-5.1Z"/><path d="M10.2 9.6h.1M13.7 9.6h.1"/><path d="M10.8 12.2c.8.5 1.6.5 2.4 0"/>',
      web: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.7 3.5 5.4 3.5 8.5s-1.2 5.8-3.5 8.5"/>',
      device: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12h8"/>',
    }
    const box = element('span', `dsh-mobile-control__device-icon is-${kind}`)
    box.setAttribute('aria-hidden', 'true')
    box.innerHTML = `<svg viewBox="0 0 24 24" focusable="false">${paths[kind]}</svg>`
    return box
  }
  const formatMegabytes = (bytes: number): string => new Intl.NumberFormat(localeTag, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)
  const copyText = async (value: string): Promise<boolean> => {
    if (value === '') return false
    try {
      if (navigator.clipboard !== undefined) {
        await navigator.clipboard.writeText(value)
        return true
      }
    } catch {}
    try {
      const area = element('textarea')
      area.value = value
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '0'
      area.style.left = '0'
      area.style.width = '1px'
      area.style.height = '1px'
      area.style.padding = '0'
      area.style.border = '0'
      area.style.opacity = '0'
      area.style.pointerEvents = 'none'
      document.body.append(area)
      area.focus({ preventScroll: true })
      area.select()
      area.setSelectionRange(0, area.value.length)
      const copied = document.execCommand('copy')
      area.remove()
      return copied
    } catch {
      return false
    }
  }
  const flashCopy = async (button: HTMLButtonElement, value: string, label: HTMLElement | undefined = undefined): Promise<void> => {
    const copied = await copyText(value)
    const previous = label?.textContent
    if (label !== undefined && copied) label.textContent = t('copied')
    button.classList.toggle('is-copied', copied)
    window.setTimeout(() => {
      if (label !== undefined && previous !== undefined) label.textContent = previous
      button.classList.remove('is-copied')
    }, 1600)
  }
  const renderDevices = (data: Record<string, unknown>): void => {
    const devices = Array.isArray(data.devices) ? data.devices as Record<string, unknown>[] : []
    deviceSectionTitle.textContent = devices.length > 0 ? `${t('pairedDevicesTitle')} · ${devices.length}` : t('pairedDevicesTitle')
    devicePanel.replaceChildren()
    if (devices.length === 0) {
      const empty = element('p', 'dsh-mobile-control__device-empty'); empty.textContent = t('noDevices')
      devicePanel.append(empty)
      return
    }
    for (const device of devices) {
      const row = element('div', 'dsh-mobile-control__device')
      const info = element('div', 'dsh-mobile-control__device-info')
      const label = element('span', 'dsh-mobile-control__device-label')
      const labelText = deviceDisplayLabel(device)
      label.textContent = labelText
      const meta = element('span', 'dsh-mobile-control__device-meta'); meta.textContent = deviceMetaText(device, labelText)
      info.append(label, meta)
      const revoke = element('button', 'dsh-mobile-control__device-revoke'); revoke.type = 'button'; revoke.textContent = t('revoke')
      const id = typeof device.id === 'string' ? device.id : ''
      revoke.addEventListener('click', () => {
        void controlRequestJson('/api/mobile-access/lan/devices/revoke', { method: 'POST', body: JSON.stringify({ deviceId: id }) })
          .then(() => loadDevices(), error => { showConnectionNotice(t('requestFailed', { error: String(error) }), true) })
      })
      row.append(devicePlatformIcon(device), info, revoke)
      devicePanel.append(row)
    }
  }
  let deviceLoadGeneration = 0
  const loadDevices = (quiet = false): void => {
    const generation = ++deviceLoadGeneration
    void controlRequestJson('/api/mobile-access/lan/devices').then(
      data => { if (generation === deviceLoadGeneration) renderDevices(data) },
      error => {
        if (generation !== deviceLoadGeneration) return
        if (!quiet) showConnectionNotice(t('requestFailed', { error: String(error) }), true)
      },
    )
  }
  const loadDevicesWhenReady = (attempt = 0): void => {
    if (!panelOpen || devicePanel.querySelector('.dsh-mobile-control__device') !== null) return
    loadDevices(true)
    if (attempt < 14) window.setTimeout(() => loadDevicesWhenReady(attempt + 1), 700 + attempt * 250)
  }
  manageDevices.addEventListener('click', () => {
    devicePanel.hidden = false
    loadDevices()
    devicePanel.scrollIntoView({ block: 'nearest' })
  })
  resetAll.addEventListener('click', () => {
    if (!window.confirm(t('confirmResetDevices'))) return
    void controlRequestJson('/api/mobile-access/lan/devices/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(() => loadDevices(), error => { showConnectionNotice(t('requestFailed', { error: String(error) }), true) })
  })
  const renderRemote = (data: Record<string, unknown>): void => {
    latestRemoteState = data
    remoteRunning = data.running === true
    remoteProvider = parseMobileRemoteProvider(data.provider)
    const cpolar = remoteProvider === 'cpolar'
    const cloudflared = remoteProvider === 'cloudflared'
    const frp = remoteProvider === 'frp'
    const origin = remoteProvider === 'origin'
    // Current-connection copy follows the controller, never the unsaved form mode.
    const managedOrigin = origin && data.originMode === 'managed'
    const tailscale = remoteProvider === 'tailscale'
    tailscaleChoice.classList.toggle('is-selected', tailscale)
    cpolarChoice.classList.toggle('is-selected', cpolar)
    cloudflaredChoice.classList.toggle('is-selected', cloudflared)
    frpChoice.classList.toggle('is-selected', frp)
    originChoice.classList.toggle('is-selected', origin)
    tailscaleChoice.setAttribute('aria-checked', String(tailscale))
    cpolarChoice.setAttribute('aria-checked', String(cpolar))
    cloudflaredChoice.setAttribute('aria-checked', String(cloudflared))
    // One tab stop for the group: only the checked card is reachable with Tab.
    tailscaleChoice.tabIndex = tailscale ? 0 : -1
    cpolarChoice.tabIndex = cpolar ? 0 : -1
    cloudflaredChoice.tabIndex = cloudflared ? 0 : -1
    frpChoice.setAttribute('aria-pressed', String(frp))
    originChoice.setAttribute('aria-pressed', String(origin))
    tailscaleChoice.disabled = remoteProviderBusy
    cpolarChoice.disabled = remoteProviderBusy
    cloudflaredChoice.disabled = remoteProviderBusy
    frpChoice.disabled = remoteProviderBusy
    originChoice.disabled = remoteProviderBusy
    cpolarSetup.hidden = !cpolar
    cloudflaredSetup.hidden = !cloudflared
    frpSetup.hidden = !frp
    originSetup.hidden = !origin
    if (frp || origin) selfHosted.open = true
    tailscaleInfo.hidden = !tailscale
    remoteReset.textContent = tailscale ? t('resetRemoteLogin') : t('resetRemoteDevices')
    const providers = data.providers !== null && typeof data.providers === 'object' ? data.providers as Record<string, unknown> : {}
    const cpolarProvider = providers.cpolar !== null && typeof providers.cpolar === 'object' ? providers.cpolar as Record<string, unknown> : {}
    const component = cpolarProvider.component !== null && typeof cpolarProvider.component === 'object'
      ? cpolarProvider.component as Record<string, unknown>
      : {}
    cpolarInstalled = component.installed === true
    cpolarConfigured = component.configured === true
    cpolarChoiceBadge.textContent = cpolarConfigured ? t('ready') : cpolarInstalled ? t('installed') : t('mainlandPreferred')
    const cpolarSupported = component.supported !== false
    const componentVersion = typeof component.version === 'string' ? component.version : ''
    const componentDownloadBytes = typeof component.downloadBytes === 'number' ? component.downloadBytes : 0
    const componentStorage = typeof component.storagePath === 'string' ? component.storagePath : `${t('brandName')} ${t('pluginPrivateDirectory')}`
    cpolarStorage.textContent = componentStorage
    cpolarStorage.title = componentStorage
    cpolarInstall.hidden = cpolarInstalled || !cpolarSupported
    cpolarInstall.textContent = componentDownloadBytes > 0
      ? t('installWithSize', { size: formatMegabytes(componentDownloadBytes) })
      : t('installOfficial')
    cpolarInstall.disabled = remoteProviderBusy
    cpolarAccount.hidden = !cpolarInstalled || cpolarConfigured
    cpolarConfigure.disabled = remoteProviderBusy
    cpolarPurge.hidden = !cpolarInstalled && !cpolarConfigured
    cpolarComponentStatus.textContent = !cpolarSupported
      ? t('cpolarUnsupported')
      : !cpolarInstalled
        ? t('cpolarNotInstalled')
        : !cpolarConfigured
          ? t('cpolarNeedsToken', { version: componentVersion })
          : t('cpolarReady', { version: componentVersion })
    const cloudflaredProvider = providers.cloudflared !== null && typeof providers.cloudflared === 'object' ? providers.cloudflared as Record<string, unknown> : {}
    const cloudflaredComponent = cloudflaredProvider.component !== null && typeof cloudflaredProvider.component === 'object'
      ? cloudflaredProvider.component as Record<string, unknown>
      : {}
    cloudflaredInstalled = cloudflaredComponent.installed === true
    const cloudflaredSupported = cloudflaredComponent.supported !== false
    const cloudflaredComponentError = typeof cloudflaredComponent.errorCode === 'string' ? cloudflaredComponent.errorCode : ''
    const cloudflaredVersion = typeof cloudflaredComponent.version === 'string' ? cloudflaredComponent.version : ''
    const cloudflaredDownloadBytes = typeof cloudflaredComponent.downloadBytes === 'number' ? cloudflaredComponent.downloadBytes : 0
    if (cloudflaredDownloadBytes > 0) cloudflaredDownloadSize = formatMegabytes(cloudflaredDownloadBytes)
    const cloudflaredStoragePath = typeof cloudflaredComponent.storagePath === 'string'
      ? cloudflaredComponent.storagePath
      : `${t('brandName')} ${t('pluginPrivateDirectory')}`
    cloudflaredStorage.textContent = cloudflaredStoragePath
    cloudflaredStorage.title = cloudflaredStoragePath
    cloudflaredChoiceBadge.textContent = cloudflaredInstalled ? t('ready') : t('cloudflaredBadge')
    // A quick tunnel needs no account, so installation is the only precondition.
    cloudflaredInstall.hidden = cloudflaredInstalled || !cloudflaredSupported
    cloudflaredInstall.textContent = cloudflaredDownloadBytes > 0
      ? t('installWithSize', { size: formatMegabytes(cloudflaredDownloadBytes) })
      : t('installOfficial')
    cloudflaredInstall.disabled = remoteProviderBusy
    cloudflaredPurge.hidden = !cloudflaredInstalled
    cloudflaredComponentStatus.textContent = !cloudflaredSupported
      ? t('cloudflaredUnsupported')
      : !cloudflaredInstalled
        // A component that exists but failed verification must not be reported as
        // absent: that sends the user to reinstall something already installed.
        ? (cloudflaredComponentError === 'cloudflared_component_invalid' ? t('cloudflaredInvalid') : t('cloudflaredNotInstalled'))
        : t('cloudflaredReady', { version: cloudflaredVersion })
    const cloudflaredTunnelConfiguration = cloudflaredProvider.configuration !== null
      && typeof cloudflaredProvider.configuration === 'object'
      ? cloudflaredProvider.configuration as Record<string, unknown>
      : {}
    cloudflaredTunnelMode = cloudflaredTunnelConfiguration.mode === 'named' ? 'named' : 'quick'
    cloudflaredTunnelConfigured = cloudflaredTunnelConfiguration.configured === true
    configuredCloudflaredHostname = typeof cloudflaredTunnelConfiguration.hostname === 'string' ? cloudflaredTunnelConfiguration.hostname : ''
    configuredCloudflaredPort = typeof cloudflaredTunnelConfiguration.port === 'number' ? cloudflaredTunnelConfiguration.port : 3444
    const cloudflaredTunnelError = typeof cloudflaredTunnelConfiguration.errorCode === 'string' ? cloudflaredTunnelConfiguration.errorCode : ''
    // A staged choice survives polls until the saved configuration agrees with it.
    if (cloudflaredModeDraft !== null && cloudflaredModeDraft === cloudflaredTunnelMode) cloudflaredModeDraft = null
    const cloudflaredShownMode = cloudflaredModeDraft ?? cloudflaredTunnelMode
    cloudflaredModeQuick.classList.toggle('is-active', cloudflaredShownMode === 'quick')
    cloudflaredModeNamed.classList.toggle('is-active', cloudflaredShownMode === 'named')
    cloudflaredModeQuick.setAttribute('aria-pressed', String(cloudflaredShownMode === 'quick'))
    cloudflaredModeNamed.setAttribute('aria-pressed', String(cloudflaredShownMode === 'named'))
    cloudflaredModeQuick.disabled = remoteProviderBusy
    cloudflaredModeNamed.disabled = remoteProviderBusy
    cloudflaredModeHint.textContent = cloudflaredShownMode === 'named' ? t('cloudflaredTunnelNamedHint') : t('cloudflaredTunnelQuickHint')
    // The component note describes whichever tunnel is about to run, so a
    // quick-tunnel warning never sits next to named-tunnel settings.
    cloudflaredNote.textContent = cloudflaredShownMode === 'named' ? t('cloudflaredNamedNote') : t('cloudflaredQuickNote')
    cloudflaredTunnel.hidden = cloudflaredShownMode !== 'named'
    cloudflaredTunnelSave.textContent = cloudflaredSaveLabel()
    // Untouched fields always mirror the saved configuration, so a field can never
    // keep showing a value that is no longer in effect.
    if (!cloudflaredHostnameDirty) cloudflaredHostname.value = configuredCloudflaredHostname
    if (!cloudflaredPortDirty) cloudflaredPort.value = String(configuredCloudflaredPort)
    cloudflaredToken.placeholder = cloudflaredTunnelConfigured ? t('cloudflaredTunnelTokenSaved') : t('cloudflaredTunnelTokenPlaceholder')
    // The hint must describe the port Cloudflare will actually be pointed at, which
    // is the one in the field, not the last saved value.
    const cloudflaredFieldPort = String(cloudflaredPort.value ?? '').trim()
    cloudflaredTunnelHint.textContent = t('cloudflaredTunnelHint', {
      port: cloudflaredFieldPort === '' ? String(configuredCloudflaredPort) : cloudflaredFieldPort,
    })
    cloudflaredTunnelStatus.textContent = cloudflaredTunnelError !== ''
      ? t('cloudflaredTunnelInvalid')
      : cloudflaredTunnelConfigured
        ? t('cloudflaredTunnelConfigured', { hostname: configuredCloudflaredHostname, port: String(configuredCloudflaredPort) })
        : t('cloudflaredTunnelMissing')
    cloudflaredTunnelSave.disabled = remoteProviderBusy || !cloudflaredInstalled
    cloudflaredTunnelForget.hidden = !cloudflaredTunnelConfigured
    const frpProvider = providers.frp !== null && typeof providers.frp === 'object' ? providers.frp as Record<string, unknown> : {}
    const frpComponent = frpProvider.component !== null && typeof frpProvider.component === 'object'
      ? frpProvider.component as Record<string, unknown>
      : {}
    const frpConfiguration = frpProvider.configuration !== null && typeof frpProvider.configuration === 'object'
      ? frpProvider.configuration as Record<string, unknown>
      : {}
    frpInstalled = frpComponent.installed === true
    frpConfigured = frpConfiguration.configured === true
    const frpSupported = frpComponent.supported !== false
    const frpVersion = typeof frpComponent.version === 'string' ? frpComponent.version : ''
    const frpDownloadBytes = typeof frpComponent.downloadBytes === 'number' ? frpComponent.downloadBytes : 0
    if (frpDownloadBytes > 0) frpDownloadSize = formatMegabytes(frpDownloadBytes)
    const frpStoragePath = typeof frpComponent.storagePath === 'string' ? frpComponent.storagePath : `${t('brandName')} ${t('pluginPrivateDirectory')}`
    configuredFrpServer = typeof frpConfiguration.serverAddress === 'string' ? frpConfiguration.serverAddress : ''
    configuredFrpPort = typeof frpConfiguration.serverPort === 'number' ? frpConfiguration.serverPort : 7000
    configuredFrpOrigin = typeof frpConfiguration.publicOrigin === 'string' ? frpConfiguration.publicOrigin : ''
    if (frpServer.value === '' && configuredFrpServer !== '') frpServer.value = configuredFrpServer
    if ((frpPort.value === '' || frpPort.value === '7000') && configuredFrpPort !== 7000) frpPort.value = String(configuredFrpPort)
    if (frpOrigin.value === '' && configuredFrpOrigin !== '') frpOrigin.value = configuredFrpOrigin
    frpStorage.textContent = frpStoragePath
    frpStorage.title = frpStoragePath
    // Provisioning mode and entry certificate hydrate from the saved status only
    // while the form is untouched, exactly like the other saved fields.
    const configuredFrpMode = frpConfiguration.mode === 'attach' ? 'attach' : 'deploy'
    const configuredFrpEntryTls = frpConfiguration.entryTls === 'self-signed' ? 'self-signed' : 'public-ip-cert'
    if (frpConfigured) {
      frpConfiguredMode = configuredFrpMode
      frpConfiguredEntryTls = configuredFrpEntryTls
    }
    if (frpConfigured && !frpModeDraft) frpMode.value = configuredFrpMode
    if (frpConfigured && !frpEntryTlsDraft) frpEntryTls.value = configuredFrpEntryTls
    if (typeof frpConfiguration.vhostHttpPort === 'number') configuredFrpVhostPort = frpConfiguration.vhostHttpPort
    if (typeof frpConfiguration.publicPort === 'number') configuredFrpPublicPort = frpConfiguration.publicPort
    configuredFrpProxyName = typeof frpConfiguration.proxyName === 'string' && frpConfiguration.proxyName !== ''
      ? frpConfiguration.proxyName
      : undefined
    if (!frpVhostDraft) {
      if (frpMode.value === 'attach' && configuredFrpMode === 'attach' && configuredFrpEntryTls === 'public-ip-cert') {
        frpVhostPort.value = String(configuredFrpVhostPort)
        frpAttachVhostExplicit = true
      } else {
        frpVhostPort.value = frpMode.value === 'deploy' ? String(configuredFrpVhostPort) : ''
      }
    }
    if (frpPublicPort.value === '' || frpPublicPort.value === '38080') frpPublicPort.value = String(configuredFrpPublicPort)
    // Attach mode never installs or deploys anything on the VPS: the runbook is
    // the whole deliverable, so the SSH/deploy controls disappear.
    const attachSelected = frpMode.value === 'attach'
    const selfSignedSelected = attachSelected && frpEntryTls.value === 'self-signed'
    frpStep2Title.textContent = t(attachSelected ? 'frpStep2TitleAttach' : 'frpStep2Title')
    frpStep2Text.textContent = attachSelected && configuredFrpProxyName === undefined
      ? t('loadingRemoteStatus') : t(attachSelected ? 'frpStep2TextAttach' : 'frpStep2Text')
    frpStep4Text.textContent = t(attachSelected ? 'frpStep4TextAttach' : 'frpStep4Text')
    frpAppRequirement.textContent = t(selfSignedSelected ? 'frpAppRequirementSelfSigned' : 'frpAppRequirement')
    frpCopyTemplate.hidden = attachSelected
    frpCopyAttachPlan.hidden = !attachSelected
    frpCopyAttachToken.hidden = !attachSelected
    frpCopyAttachPlan.disabled = remoteProviderBusy || configuredFrpProxyName === undefined
    frpCopyAttachToken.disabled = remoteProviderBusy || configuredFrpProxyName === undefined
    frpSelfCheckButton.hidden = !frpConfigured
    frpVhostPort.disabled = selfSignedSelected
    frpVhostLabel.hidden = selfSignedSelected
    frpVhostPort.required = attachSelected && !selfSignedSelected
    frpVhostHint.textContent = frpVhostPort.required ? t('frpAttachModeRequiresVhostPort') : t('frpVhostHttpPortHint')
    frpEntryTls.disabled = !attachSelected
    frpEntryTlsLabel.hidden = !attachSelected
    frpPublicPortLabel.hidden = !selfSignedSelected
    vpsDeployText.hidden = attachSelected
    vpsChangesTitle.hidden = attachSelected
    vpsChanges.hidden = attachSelected
    vpsDeployFields.hidden = attachSelected
    vpsDeploy.hidden = attachSelected
    vpsDeployStatus.hidden = attachSelected
    vpsCopyUninstall.hidden = attachSelected
    vpsUninstall.hidden = attachSelected
    frpInstall.hidden = frpInstalled || !frpSupported
    frpInstall.textContent = frpDownloadBytes > 0
      ? t('installWithSize', { size: formatMegabytes(frpDownloadBytes) })
      : t('installFrpc')
    frpInstall.disabled = remoteProviderBusy
    // This build: saving config never requires the frpc binary; install and
    // start are separate explicit steps.
    frpConfigure.disabled = remoteProviderBusy
    vpsDeploy.disabled = remoteProviderBusy || !validVpsDeploymentForm()
    vpsCopyUninstall.disabled = vpsDeploy.disabled
    vpsUninstall.disabled = vpsDeploy.disabled
    frpPurge.hidden = !frpInstalled && !frpConfigured
    frpComponentStatus.textContent = !frpSupported
      ? t('frpUnsupported')
      : frpInstalled ? t('frpComponentReady', { version: frpVersion }) : t('frpNotInstalled')
    frpConfigurationStatus.textContent = frpConfigured
      ? t('frpConfigurationReady') : t(attachSelected ? 'frpConfigurationMissingAttach' : 'frpConfigurationMissing')
    frpOverview.hidden = !frpConfigured
    frpOverviewEndpoint.textContent = configuredFrpOrigin === ''
      ? configuredFrpServer
      : `${configuredFrpOrigin} · ${configuredFrpServer}:${String(configuredFrpPort)}`
    frpToken.placeholder = frpConfigured
      ? (locale === 'zh' ? '已安全保存；留空保持不变' : locale === 'it' ? 'Salvato; lascia vuoto per mantenerlo' : 'Saved securely; leave blank to keep it')
      : t('frpTokenPlaceholder')
    vpsDeploy.textContent = frpConfigured
      ? (locale === 'zh' ? '修复或重新部署 VPS' : locale === 'it' ? 'Ripara o ridistribuisci VPS' : 'Repair or redeploy VPS')
      : t('vpsDeploy')
    frpConnectionSummary.textContent = `${frpConfigured ? '✓ ' : ''}${t('frpStep1Title')}`
    frpComponentSummary.textContent = `${frpInstalled ? '✓ ' : ''}${t('frpStep3Title')}`
    if (!frpLayoutInitialized) {
      frpConnectionGroup.open = !frpConfigured
      frpComponentGroup.open = !frpInstalled
      frpVpsGroup.open = !frpConfigured
      frpLayoutInitialized = true
    }
    const originProvider = providers.origin !== null && typeof providers.origin === 'object' ? providers.origin as Record<string, unknown> : {}
    const originConfiguration = originProvider.configuration !== null && typeof originProvider.configuration === 'object'
      ? originProvider.configuration as Record<string, unknown> : {}
    originConfigured = originConfiguration.configured === true
    if (!originFormDirty && !originFormBusy) {
      originPublic.value = typeof originConfiguration.publicOrigin === 'string' ? originConfiguration.publicOrigin : ''
      originHost.value = typeof originConfiguration.listenHost === 'string' ? originConfiguration.listenHost : '127.0.0.1'
      originPort.value = typeof originConfiguration.listenPort === 'number' ? String(originConfiguration.listenPort) : '3444'
      originCidrs.value = Array.isArray(originConfiguration.allowedCidrs) ? originConfiguration.allowedCidrs.filter(value => typeof value === 'string').join(', ') : '127.0.0.0/8'
    }
    originSetup.setAttribute('aria-busy', String(originFormBusy))
    originConfigure.setAttribute('aria-busy', String(originFormBusy))
    originConfigure.textContent = originFormBusy ? t('saving') : t('originSaveStart')
    for (const input of [originPublic, originHost, originPort, originCidrs]) input.disabled = remoteProviderBusy
    originConfigure.disabled = remoteProviderBusy
    originPurge.disabled = remoteProviderBusy
    originPurge.hidden = !originConfigured && originConfiguration.errorCode !== 'origin_config_invalid' && originProvider.running !== true
    const originListening = origin && originProvider.state === 'ready' && originProvider.running === true
    const backendOrigin = originListening && typeof data.backendOrigin === 'string' ? data.backendOrigin
      : typeof originConfiguration.backendOrigin === 'string' ? originConfiguration.backendOrigin : ''
    originBackend.hidden = backendOrigin === ''
    originBackendLabel.textContent = originListening ? t('originBackendListening') : t('originBackendSaved')
    originBackendAddress.textContent = backendOrigin
    originCopyBackend.disabled = remoteProviderBusy || backendOrigin === ''
    const caddyComponentInfo = originProvider.component as Record<string, unknown> | undefined
    const caddyInstalled = caddyComponentInfo !== undefined && caddyComponentInfo.installed === true
    const caddySupported = caddyComponentInfo !== undefined && caddyComponentInfo.supported === true
    if (!caddyModePreviewDirty) caddyModeManagedSelected = data.originMode === 'managed'
    const showManaged = origin && caddyModeManagedSelected
    caddyModePreviewNote.hidden = !origin || !caddyModePreviewDirty || caddyModeManagedSelected === managedOrigin
    const caddyConfiguration = typeof data.caddyConfiguration === 'object' && data.caddyConfiguration !== null ? data.caddyConfiguration as Record<string, unknown> : {}
    const caddyState = typeof data.caddyState === 'object' && data.caddyState !== null ? data.caddyState as Record<string, unknown> : {}
    caddyModeRow.hidden = !origin
    caddyForm.hidden = !showManaged
    originFields.hidden = showManaged
    originFormActions.hidden = showManaged
    originHelp.hidden = showManaged
    originWarning.hidden = showManaged
    if (showManaged) originBackend.hidden = true
    caddyInstall.hidden = !showManaged || caddyInstalled
    caddyInstallNote.hidden = !showManaged
    caddySave.hidden = !showManaged || !caddyInstalled
    caddyPurgeButton.hidden = !showManaged || (!caddyInstalled && caddyConfiguration.configured !== true)
    caddyStatus.hidden = !showManaged
    caddyStatus.textContent = !caddySupported && !caddyInstalled ? t('caddyUnavailable')
      : caddyState.enabled === true && caddyState.state === 'ready' ? t('caddyVerified')
        : caddyState.state === 'starting' || caddyState.state === 'connecting' ? t('remoteStateConnecting')
          : caddyState.state === 'error' ? t('caddyConnectionFailed') : caddyInstalled ? t('caddyInstalled') : t('caddyInstallNote')
    caddyModeManaged.checked = caddyModeManagedSelected
    caddyModeExternal.checked = !caddyModeManagedSelected
    caddyModeManaged.disabled = remoteProviderBusy
    caddyModeExternal.disabled = remoteProviderBusy
    if (!caddyFormBusy && !caddyFormDirty) {
      caddyDomain.value = typeof caddyConfiguration.publicOrigin === 'string' ? caddyConfiguration.publicOrigin : ''
      caddyPort.value = typeof caddyConfiguration.listenPort === 'number' ? String(caddyConfiguration.listenPort) : '8443'
    }
    caddyInstall.disabled = remoteProviderBusy || !caddySupported || caddyInstalled
    caddySave.disabled = remoteProviderBusy || !caddySupported || !caddyInstalled
    caddyPurgeButton.disabled = remoteProviderBusy
    for (const input of [caddyDomain, caddyProvider, caddySecretId, caddySecretKey, caddyPort]) input.disabled = remoteProviderBusy || !caddySupported
    const state = typeof data.state === 'string' ? data.state : 'error'
    const errorCode = typeof data.errorCode === 'string' ? data.errorCode : ''
    const remoteOrigin = typeof data.origin === 'string' ? data.origin : ''
    remoteLoginUrl = typeof data.loginUrl === 'string' ? data.loginUrl : ''
    const candidateSetupUrl = tailscale ? officialFunnelSetupUrl(data.setupUrl) : ''
    const fallbackSetupUrls: Record<string, string> = {
      funnel_permission_required: 'https://tailscale.com/s/no-funnel',
      funnel_https_required: 'https://tailscale.com/s/https',
      funnel_start_failed: 'https://tailscale.com/s/no-funnel',
    }
    remoteSetupUrl = candidateSetupUrl !== '' ? candidateSetupUrl : (fallbackSetupUrls[errorCode] ?? '')
    const needsFunnelSetup = state === 'error' && remoteSetupUrl !== ''
    remoteReady = remoteRunning && state === 'ready' && remoteOrigin !== ''
    paintOnecodeChannels()
    if (!panel.hidden && (remoteReady ? 'remote' : 'lan') !== onecodeLastChannel && onecodeLastChannel !== '') void refreshOnecode()
    lanView.classList.toggle('is-ready', remoteReady)
    selfHostedBadge.textContent = origin
      ? managedOrigin ? t(remoteReady ? 'ready' : 'advanced') : originListening ? t('originBackendReady') : t('advanced')
      : frpConfigured && frpInstalled ? t('ready') : t('advanced')
    providerRemoteReady = remoteReady
    providerRemoteRunning = remoteRunning
    providerRemoteState = state
    providerRemoteMeta = activeProviderLabel()
    providerRemoteOrigin = remoteOrigin
    paintOverviewRemote()
    remoteAccess.hidden = !remoteReady || remoteOrigin === ''
    remoteAccessLink.href = remoteOrigin
    remoteAccessLink.textContent = remoteOrigin
    remoteAccessLink.title = remoteOrigin
    remoteStatus.classList.toggle('is-running', remoteReady || accountP2PReady)
    if (!remoteReady && accountP2PReady) remoteStatus.textContent = t('remoteP2PReadyNote')
    const labels: Record<string, string> = {
      off: t('remoteOff'),
      unavailable: cpolar ? t('remoteUnavailableCpolar')
        : cloudflared ? t('remoteUnavailableCloudflared')
          : frp ? t('remoteUnavailableFrp') : origin ? t('originUnavailable') : t('remoteUnavailableTailscale'),
      starting: cpolar ? t('remoteStartingCpolar')
        : cloudflared ? t('remoteStartingCloudflared')
          : frp ? t('remoteStartingFrp') : origin ? t('originStarting') : t('remoteStartingTailscale'),
      'needs-login': t('remoteNeedsLogin'),
      connecting: cpolar ? t('remoteConnectingCpolar')
        : cloudflared ? t('remoteConnectingCloudflared')
          : frp ? t('remoteConnectingFrp') : t('remoteConnectingTailscale'),
      ready: origin ? t(managedOrigin ? 'caddyVerified' : 'originReady') : t('remoteReady'),
      error: t('remoteError'),
    }
    const errorLabels: Record<string, string> = translatedRemoteErrors()
    // A registration-based ready is truthful but not proof that the public entry
    // answers from the internet. Say so instead of claiming a verified endpoint.
    const frpUnverified = state === 'ready' && frp && data.verified === false
    remoteStatus.textContent = remoteSetupPending && needsFunnelSetup
      ? t('setupOpened')
      : frpUnverified
        ? t('frpUnverified')
        : (state === 'error' ? (errorLabels[errorCode] ?? labels.error!) : (labels[state] ?? labels.error!))
    // Keep a just-failed action's message for this one repaint, then release it.
    if (remoteFailureText !== undefined) {
      remoteStatus.textContent = remoteFailureText
      remoteFailureText = undefined
    }
    providerRemoteStatusText = remoteStatus.textContent ?? ''
    paintOverviewRemote()
    remoteGuide.hidden = !needsFunnelSetup
    remoteSetup.disabled = remoteSetupUrl === '' || remoteReconnectBusy
    remoteSetupRetry.disabled = remoteReconnectBusy
    const originPrepared = data.originMode === 'managed' ? caddySupported && caddyInstalled && caddyConfiguration.configured === true : originConfigured && !caddyModeManagedSelected
    const providerPrepared = cpolar ? cpolarInstalled && cpolarConfigured
      : cloudflared ? cloudflaredInstalled
        : frp ? frpInstalled && frpConfigured : origin ? originPrepared : true
    selectedProviderPrepared = providerPrepared
    if (cpolar) {
      selectedProviderBadge = !cpolarInstalled ? '未安装组件' : !cpolarConfigured ? '未配置令牌' : '配置已就绪'
      selectedProviderLockReason = !cpolarInstalled ? '请先在「远程配置」中安装 cpolar 官方组件并保存 Authtoken。' : !cpolarConfigured ? '请先在「远程配置」中为 cpolar 保存 Authtoken。' : ''
    } else if (cloudflared) {
      selectedProviderBadge = cloudflaredInstalled ? '配置已就绪' : '未安装组件'
      selectedProviderLockReason = cloudflaredInstalled ? '' : '请先在「远程配置」中安装 cloudflared 官方组件。'
    } else if (frp) {
      selectedProviderBadge = !frpConfigured ? '未配置' : !frpInstalled ? 'frpc 未安装' : '配置已就绪'
      selectedProviderLockReason = !frpConfigured ? '请先在「远程配置」中保存 FRP 配置并安装 frpc。' : !frpInstalled ? 'FRP 配置已保存，还需在「远程配置」中安装 frpc。' : ''
    } else if (origin) {
      const managed = data.originMode === 'managed'
      selectedProviderBadge = originPrepared ? '配置已就绪'
        : managed ? (!caddySupported ? '当前不可用' : !caddyInstalled ? '未安装 Caddy' : '未配置域名与 DNS') : '未配置入口'
      selectedProviderLockReason = originPrepared ? ''
        : managed ? (!caddySupported ? '当前平台不支持托管 Caddy，请改用其他远程通道或在远程配置中切换为自有反向代理。' : !caddyInstalled ? '请先在「远程配置」中安装 Caddy 组件。' : '请先在「远程配置」中保存域名与 DNS 凭据。')
          : '请先在「远程配置」中填写并保存公网 HTTPS 地址和私有后端。'
    } else {
      selectedProviderBadge = '内置 · 无需配置'
      selectedProviderLockReason = ''
    }
    remoteLogin.hidden = !tailscale || state !== 'needs-login' || remoteLoginUrl === ''
    remoteReconnect.hidden = needsFunnelSetup || (state !== 'error' && state !== 'unavailable')
      || !providerPrepared
    const reconnectIsPrimary = state === 'error' || state === 'unavailable'
    remoteReconnect.classList.toggle('dsh-mobile-control__primary', reconnectIsPrimary)
    remoteReconnect.classList.toggle('dsh-mobile-control__secondary', !reconnectIsPrimary)
    connectionActions.hidden = remoteLogin.hidden && remoteReconnect.hidden
    remoteDevices.disabled = !remoteReady || remoteProviderBusy
    if (origin) { remoteReconnect.disabled = remoteProviderBusy || remoteReconnectBusy; remoteReset.disabled = remoteProviderBusy }
    else remoteReset.disabled = false
    if (!needsFunnelSetup) remoteSetupPending = false
    paintConnectionControls()
    paintOnecodeChannels()
    if (!panel.hidden && onecodeEnabled() && onecodeLastChannel !== '' && (remoteReady ? 'remote' : 'lan') !== onecodeLastChannel && !onecodeBusy) void refreshOnecode()
  }
  frpMode.addEventListener('change', () => {
    frpModeDraft = true
    if (frpMode.value === 'attach') {
      if (!frpAttachVhostExplicit) {
        frpVhostPort.value = ''
        frpVhostDraft = true
      }
    } else {
      frpEntryTls.value = 'public-ip-cert'
      frpEntryTlsDraft = true
      if (frpVhostPort.value === '') frpVhostPort.value = String(configuredFrpVhostPort)
      frpVhostDraft = true
    }
    frpVhostPort.removeAttribute('aria-invalid')
    renderRemote(latestRemoteState)
  })
  frpEntryTls.addEventListener('change', () => {
    frpEntryTlsDraft = true
    if (frpMode.value === 'attach' && frpEntryTls.value === 'public-ip-cert' && !frpAttachVhostExplicit) {
      frpVhostPort.value = ''
      frpVhostDraft = true
    }
    frpVhostPort.removeAttribute('aria-invalid')
    renderRemote(latestRemoteState)
  })
  frpVhostPort.addEventListener('input', () => {
    frpVhostDraft = true
    if (frpMode.value === 'attach') frpAttachVhostExplicit = frpVhostPort.value.trim() !== ''
    frpVhostPort.removeAttribute('aria-invalid')
  })
  let remoteLoadInFlight = false
  const loadRemote = (): void => {
    if (remoteLoadInFlight || originFormBusy || caddyFormBusy) return
    const epoch = remoteSnapshotEpoch
    remoteLoadInFlight = true
    const release = window.setTimeout(() => { remoteLoadInFlight = false }, 10_000)
    void controlRequestJson('/api/mobile-access/remote/control')
      .then(data => { if (epoch === remoteSnapshotEpoch) renderRemote(data) }, error => {
        if (epoch === remoteSnapshotEpoch) remoteStatus.textContent = t('requestFailed', { error: String(error) })
      })
      .finally(() => { window.clearTimeout(release); remoteLoadInFlight = false })
  }
  // This build: poll frpc stdout/stderr lines into the log terminal.
  let frpLogTimer: ReturnType<typeof setInterval> | undefined
  const loadFrpLogs = (): void => {
    void controlRequestJson('/api/mobile-access/remote/frp/logs')
      .then(data => {
        const lines = Array.isArray(data.logs) ? (data.logs as unknown[]).filter((line): line is string => typeof line === 'string') : []
        const text = lines.join('\n')
        frpLogTitle.hidden = text === ''
        if (frpLog.textContent !== text) {
          frpLog.textContent = text
          frpLog.scrollTop = frpLog.scrollHeight
        }
      })
      .catch(() => { /* transient log fetch failure: keep last buffer */ })
  }
  const startFrpLogPolling = (): void => {
    if (frpLogTimer !== undefined) return
    loadFrpLogs()
    frpLogTimer = setInterval(loadFrpLogs, 2000)
  }
  const chooseRemoteProvider = (provider: MobileRemoteProvider): void => {
    if (remoteProviderBusy || provider === remoteProvider) return
    if (remoteRunning && !window.confirm(t('switchProviderConfirm'))) return
    remoteProviderBusy = true
    tailscaleChoice.disabled = true
    cpolarChoice.disabled = true
    cloudflaredChoice.disabled = true
    frpChoice.disabled = true
    originChoice.disabled = true
    remoteStatus.textContent = provider === 'cpolar' ? t('switchingCpolar')
      : provider === 'cloudflared' ? t('switchingCloudflared')
        : provider === 'frp' ? t('switchingFrp') : provider === 'origin' ? t('switchingOrigin') : t('switchingTailscale')
    void controlRequestJson('/api/mobile-access/remote/provider', { method: 'POST', body: JSON.stringify({ provider }) })
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; loadRemote() })
  }
  tailscaleChoice.addEventListener('click', () => { chooseRemoteProvider('tailscale') })
  cpolarChoice.addEventListener('click', () => { chooseRemoteProvider('cpolar') })
  cloudflaredChoice.addEventListener('click', () => { chooseRemoteProvider('cloudflared') })
  frpChoice.addEventListener('click', () => { chooseRemoteProvider('frp') })
  originChoice.addEventListener('click', () => { chooseRemoteProvider('origin') })
  cloudflaredInstall.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const accepted = window.confirm(t('installConfirmCloudflared', { size: cloudflaredDownloadSize }))
    if (!accepted) return
    remoteProviderBusy = true
    cloudflaredInstall.disabled = true
    cloudflaredInstall.textContent = t('downloading')
    remoteStatus.textContent = t('installingCloudflared')
    void controlRequestJson('/api/mobile-access/remote/cloudflared/component/install', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'installFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; loadRemote() })
  })
  cloudflaredPurge.addEventListener('click', () => {
    if (remoteProviderBusy) return
    if (!window.confirm(t('purgeCloudflaredConfirm'))) return
    remoteProviderBusy = true
    cloudflaredPurge.disabled = true
    remoteStatus.textContent = t('purgingCloudflared')
    void controlRequestJson('/api/mobile-access/remote/cloudflared/component/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = t('purgeFailed', { error: String(error) }); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; cloudflaredPurge.disabled = false; loadRemote() })
  })
  // Tunnel type is staged locally and only reaches the provider through Save, so
  // clicking between the two never silently discards a saved token.
  const showCloudflaredMode = (mode: 'quick' | 'named'): void => {
    cloudflaredModeDraft = mode
    cloudflaredModeQuick.classList.toggle('is-active', mode === 'quick')
    cloudflaredModeNamed.classList.toggle('is-active', mode === 'named')
    cloudflaredModeQuick.setAttribute('aria-pressed', String(mode === 'quick'))
    cloudflaredModeNamed.setAttribute('aria-pressed', String(mode === 'named'))
    cloudflaredModeHint.textContent = mode === 'named' ? t('cloudflaredTunnelNamedHint') : t('cloudflaredTunnelQuickHint')
    // The component note follows the same choice immediately. Waiting for the next poll
    // would leave a quick-tunnel warning sitting beside named-tunnel settings.
    cloudflaredNote.textContent = mode === 'named' ? t('cloudflaredNamedNote') : t('cloudflaredQuickNote')
    cloudflaredTunnel.hidden = mode !== 'named'
    cloudflaredTunnelSave.textContent = cloudflaredSaveLabel()
  }
  cloudflaredModeQuick.addEventListener('click', () => { if (!remoteProviderBusy) showCloudflaredMode('quick') })
  cloudflaredModeNamed.addEventListener('click', () => { if (!remoteProviderBusy) showCloudflaredMode('named') })
  cloudflaredHostname.addEventListener('input', () => { cloudflaredHostnameDirty = true })
  cloudflaredPort.addEventListener('input', () => { cloudflaredPortDirty = true })
  cloudflaredTunnelSave.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const mode = cloudflaredModeDraft ?? cloudflaredTunnelMode
    const hostname = String(cloudflaredHostname.value ?? '').trim()
    const portValue = String(cloudflaredPort.value ?? '').trim()
    const port = Number(portValue)
    const token = String(cloudflaredToken.value ?? '')
    // The provider re-validates everything; these checks only keep an obviously
    // incomplete form from costing a round trip.
    if (mode === 'named') {
      if (hostname === '') { remoteStatus.textContent = t('cloudflaredTunnelHostnameInvalid'); return }
      if (portValue === '' || !Number.isSafeInteger(port) || port < 1024 || port > 65535) {
        remoteStatus.textContent = t('cloudflaredTunnelPortInvalid')
        return
      }
      // The LAN gateway owns 3443 for as long as DSH runs, so this is not a
      // transient conflict worth a round trip.
      if (port === 3443) { remoteStatus.textContent = t('cloudflaredTunnelPortReserved'); return }
      if (token === '' && !cloudflaredTunnelConfigured) { remoteStatus.textContent = t('cloudflaredTunnelConfigMissing'); return }
      if (token !== '' && (token.length < 32 || !/^[A-Za-z0-9_=+/-]+$/u.test(token))) {
        remoteStatus.textContent = t('cloudflaredTunnelTokenInvalid')
        return
      }
    }
    remoteProviderBusy = true
    cloudflaredTunnelSave.disabled = true
    cloudflaredTunnelSave.textContent = t('saving')
    remoteStatus.textContent = mode === 'named' ? t('cloudflaredTunnelSaving') : t('switchingCloudflared')
    void controlRequestJson('/api/mobile-access/remote/cloudflared/tunnel', {
      method: 'POST',
      body: JSON.stringify(mode === 'named' ? { mode, hostname, port, token } : { mode: 'quick' }),
    })
      .then(data => {
        // The token is write-only: never keep a copy in the DOM after saving.
        cloudflaredToken.value = ''
        cloudflaredModeDraft = null
        // The saved values are now authoritative, so let the next poll restore them.
        cloudflaredHostnameDirty = false
        cloudflaredPortDirty = false
        remoteFailureText = ''
        renderRemote(data)
      }, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => {
        remoteProviderBusy = false
        cloudflaredTunnelSave.disabled = false
        cloudflaredTunnelSave.textContent = cloudflaredSaveLabel()
        loadRemote()
      })
  })
  cloudflaredTunnelForget.addEventListener('click', () => {
    if (remoteProviderBusy) return
    if (!window.confirm(t('cloudflaredTunnelForgetConfirm'))) return
    remoteProviderBusy = true
    cloudflaredTunnelForget.disabled = true
    remoteStatus.textContent = t('cloudflaredTunnelForgetting')
    void controlRequestJson('/api/mobile-access/remote/cloudflared/tunnel/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(data => {
        cloudflaredToken.value = ''
        cloudflaredHostname.value = ''
        cloudflaredPort.value = '3444'
        cloudflaredModeDraft = null
        cloudflaredHostnameDirty = false
        cloudflaredPortDirty = false
        remoteFailureText = ''
        renderRemote(data)
      }, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; cloudflaredTunnelForget.disabled = false; loadRemote() })
  })
  cpolarInstall.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const accepted = window.confirm(t('installConfirm'))
    if (!accepted) return
    remoteProviderBusy = true
    cpolarInstall.disabled = true
    cpolarInstall.textContent = t('downloading')
    remoteStatus.textContent = t('installingCpolar')
    void controlRequestJson('/api/mobile-access/remote/cpolar/component/install', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'installFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; loadRemote() })
  })
  cpolarConfigure.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const authtoken = cpolarToken.value.trim()
    if (authtoken.length < 20 || /\s/u.test(authtoken)) {
      remoteStatus.textContent = t('invalidToken')
      cpolarToken.focus()
      return
    }
    remoteProviderBusy = true
    cpolarConfigure.disabled = true
    cpolarConfigure.setAttribute('aria-busy', 'true')
    cpolarConfigure.textContent = t('saving')
    void controlRequestJson('/api/mobile-access/remote/cpolar/configure', { method: 'POST', body: JSON.stringify({ authtoken }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(() => {
        cpolarToken.value = ''
        remoteStatus.textContent = t('configuredConnecting')
        return controlRequestJson('/api/mobile-access/remote/control', { method: 'POST', body: JSON.stringify({ running: true }) })
      })
      .then(renderRemote, error => { remoteFailureText = t('configureFailed', { error: String(error) }); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; cpolarConfigure.setAttribute('aria-busy', 'false'); cpolarConfigure.textContent = t('saveConnect'); loadRemote() })
  })
  cpolarPurge.addEventListener('click', () => {
    if (remoteProviderBusy) return
    if (!window.confirm(t('purgeConfirm'))) return
    remoteProviderBusy = true
    cpolarPurge.disabled = true
    remoteStatus.textContent = t('purging')
    void controlRequestJson('/api/mobile-access/remote/cpolar/component/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = t('purgeFailed', { error: String(error) }); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; cpolarPurge.disabled = false; loadRemote() })
  })
  const validFrpServer = (value: string): boolean => value === value.trim() && value.length > 0 && value.length <= 253
    && !/[\s\u0000-\u001f\u007f/\\@?#]/u.test(value)
  const frpForm = (): {
    readonly serverAddress: string
    readonly serverPort: number
    readonly token: string
    readonly publicOrigin: string
    readonly mode: 'deploy' | 'attach'
    readonly entryTls: 'public-ip-cert' | 'self-signed'
    readonly vhostHttpPort?: number
    readonly publicPort?: number
  } => {
    const vhostHttpPort = Number(frpVhostPort.value)
    const publicPort = Number(frpPublicPort.value)
    const mode = frpMode.value === 'attach' ? 'attach' as const : 'deploy' as const
    return {
      serverAddress: String(frpServer.value ?? '').trim(),
      serverPort: Number(frpPort.value),
      token: String(frpToken.value ?? ''),
      publicOrigin: String(frpOrigin.value ?? '').trim(),
      mode,
      entryTls: frpEntryTls.value === 'self-signed' ? 'self-signed' as const : 'public-ip-cert' as const,
      // A blank vhost port in attach mode must stay blank: the host refuses to
      // guess 7080 rather than silently probing the wrong port.
      ...(Number.isSafeInteger(vhostHttpPort) && vhostHttpPort >= 1 ? { vhostHttpPort } : {}),
      ...(Number.isSafeInteger(publicPort) && publicPort >= 1 ? { publicPort } : {}),
    }
  }
  /**
   * Attach-mode artefacts are built locally, so the token never reaches the host
   * API and the runbook can be produced before anything is saved.
   */
  const attachClipboardForm = (form: ReturnType<typeof frpForm>): Parameters<typeof createFrpAttachTemplateForClipboard>[0] => ({
    serverAddress: form.serverAddress,
    serverPort: form.serverPort,
    token: form.token === '' && frpConfigured ? '0123456789abcdef' : form.token,
    publicOrigin: form.publicOrigin,
    entryTls: form.entryTls,
    ...(form.entryTls === 'self-signed' || form.vhostHttpPort === undefined ? {} : { vhostHttpPort: form.vhostHttpPort }),
    ...(form.publicPort === undefined ? {} : { publicPort: form.publicPort }),
  })
  const validFrpForm = (form: ReturnType<typeof frpForm>): boolean => {
    if (!validFrpServer(form.serverAddress)) return false
    try {
      createFrpServerTemplateForClipboard(form.serverPort, form.token, form.publicOrigin)
      return true
    } catch { return false }
  }
  frpCopyTemplate.addEventListener('click', () => {
    const form = frpForm()
    if (!validFrpForm(form)) {
      remoteStatus.textContent = t('frpInputInvalid')
      return
    }
    void navigator.clipboard.writeText(createFrpServerTemplateForClipboard(form.serverPort, form.token, form.publicOrigin))
      .then(() => { remoteStatus.textContent = t('templateCopied') }, () => { remoteStatus.textContent = t('templateCopyFailed') })
  })
  const frpAttachErrorText = (code: string): string => t(REMOTE_ERROR_MESSAGE_KEYS[code] ?? 'frpInputInvalid')
  const showFrpAttachError = (code: string): void => {
    const message = frpAttachErrorText(code)
    if (code === 'frp_attach_mode_requires_vhost_port') {
      frpVhostPort.setAttribute('aria-invalid', 'true')
      frpVhostHint.textContent = message
      frpVhostPort.focus()
    }
    remoteStatus.textContent = message
  }
  const frpClipboardProxyName = (): string | undefined => {
    if (configuredFrpProxyName === undefined) {
      remoteStatus.textContent = t('loadingRemoteStatus')
      loadRemote()
    }
    return configuredFrpProxyName
  }
  frpCopyAttachPlan.addEventListener('click', () => {
    const form = frpForm()
    if (!validFrpServer(form.serverAddress) || !Number.isSafeInteger(form.serverPort)
      || form.serverPort < 1 || form.serverPort > 65_535 || form.publicOrigin === '') {
      remoteStatus.textContent = t('frpInputInvalid')
      return
    }
    if (form.token !== '') {
      // Everything needed is local, so the token stays in the browser.
      const attachForm = attachClipboardForm(form)
      const code = frpAttachFormErrorCode(attachForm)
      if (code !== undefined) {
        showFrpAttachError(code)
        return
      }
      const proxyName = frpClipboardProxyName()
      if (proxyName === undefined) return
      void navigator.clipboard.writeText(createFrpAttachTemplateForClipboard(attachForm, { proxyName }))
        .then(() => { remoteStatus.textContent = t('frpAttachPlanCopied') },
          () => { remoteStatus.textContent = t('frpAttachPlanFailed', { error: t('templateCopyFailed') }) })
      return
    }
    if (!frpConfigured) {
      remoteStatus.textContent = t('frpInputInvalid')
      return
    }
    // The saved token is deliberately unreadable here, so the loopback host
    // merges it and returns the same runbook text.
    remoteProviderBusy = true
    frpCopyAttachPlan.disabled = true
    void controlRequestJson('/api/mobile-access/remote/frp/attach-plan', { method: 'POST', body: JSON.stringify(form) })
      .then(data => {
        const text = typeof data.frpAttachTemplate === 'string' ? data.frpAttachTemplate : ''
        if (text === '') throw new Error('frp_settings_invalid')
        return navigator.clipboard.writeText(text).then(() => { remoteStatus.textContent = t('frpAttachPlanCopied') })
      }, error => { remoteStatus.textContent = frpAttachErrorText(String(error)); return undefined })
      .catch(error => { remoteStatus.textContent = t('frpAttachPlanFailed', { error: String(error) }) })
      .finally(() => { remoteProviderBusy = false; frpCopyAttachPlan.disabled = configuredFrpProxyName === undefined })
  })
  /** Copy a token-bearing frpc.toml only from the token the user just typed. */
  frpCopyAttachToken.addEventListener('click', () => {
    const form = frpForm()
    if (!validFrpServer(form.serverAddress) || !Number.isSafeInteger(form.serverPort)
      || form.serverPort < 1 || form.serverPort > 65_535 || form.publicOrigin === '') {
      remoteStatus.textContent = t('frpInputInvalid')
      return
    }
    if (form.token !== '') {
      // The typed token is already in this browser, so the file is built locally.
      const attachForm = attachClipboardForm(form)
      const code = frpAttachFormErrorCode(attachForm)
      if (code !== undefined) {
        showFrpAttachError(code)
        return
      }
      const proxyName = frpClipboardProxyName()
      if (proxyName === undefined) return
      void navigator.clipboard.writeText(createFrpAttachFrpcTomlForClipboard(attachForm, {
        revealToken: true,
        proxyName,
      }))
        .then(() => { remoteStatus.textContent = t('frpAttachTokenCopied') },
          () => { remoteStatus.textContent = t('frpAttachTokenFailed', { error: t('templateCopyFailed') }) })
      return
    }
    frpToken.focus()
    remoteStatus.textContent = t('frpAttachTokenReenter')
  })
  const certificateStatusText = (status: Record<string, unknown> | undefined): string => {
    if (status === undefined) return ''
    const state = typeof status.state === 'string' ? status.state : 'unknown'
    const days = typeof status.daysRemaining === 'number' ? String(status.daysRemaining) : '0'
    if (state === 'ok') return t('frpAttachCertOk', { days })
    if (state === 'expiring') return t('frpAttachCertExpiring', { days })
    if (state === 'expired') return t('frpAttachCertExpired')
    return t('frpAttachCertUnknown')
  }
  const caStatusText = (status: Record<string, unknown> | undefined): string => {
    if (status === undefined) return ''
    const state = typeof status.state === 'string' ? status.state : 'unknown'
    const days = typeof status.daysRemaining === 'number' ? String(status.daysRemaining) : '0'
    if (state === 'ok') return t('frpAttachCaOk', { days })
    if (state === 'expiring') return t('frpAttachCaExpiring', { days })
    if (state === 'expired') return t('frpIngressCaExpired')
    return t('frpIngressCaInvalid')
  }
  frpSelfCheckButton.addEventListener('click', () => {
    if (remoteProviderBusy) return
    remoteProviderBusy = true
    frpSelfCheckButton.disabled = true
    frpSelfCheckStatus.hidden = false
    frpSelfCheckStatus.textContent = t('loadingStatus')
    void controlRequestJson('/api/mobile-access/remote/frp/self-check')
      .then(data => {
        const check = data.frpSelfCheck !== null && typeof data.frpSelfCheck === 'object'
          ? data.frpSelfCheck as Record<string, unknown> : {}
        const lines: string[] = []
        const caCertificate = check.caCertificate !== null && typeof check.caCertificate === 'object'
          ? check.caCertificate as Record<string, unknown> : undefined
        const caText = caStatusText(caCertificate)
        if (caText !== '') lines.push(caText)
        const certificate = check.certificate !== null && typeof check.certificate === 'object'
          ? check.certificate as Record<string, unknown> : undefined
        const certificateText = certificateStatusText(certificate)
        if (certificateText !== '') lines.push(certificateText)
        lines.push(check.frpsReachable === true ? t('frpAttachFrpsReachable') : t('frpAttachFrpsUnreachable'))
        if (check.entryTls === 'self-signed') {
          lines.push(check.entryReachable === true ? t('frpAttachEntryReachable') : t('frpAttachEntryUnreachable'))
        }
        frpSelfCheckStatus.textContent = lines.join(' · ')
      }, error => { frpSelfCheckStatus.textContent = t('requestFailed', { error: String(error) }) })
      .finally(() => { remoteProviderBusy = false; frpSelfCheckButton.disabled = false })
  })
  const validVpsSshUser = (value: string): boolean => /^[a-z_][a-z0-9_.-]*[$]?$/iu.test(value) && value.length <= 64
  const validVpsSshKey = (value: string): boolean => value === '' || (/^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith('/'))
  const vpsFormStorageKey = 'dsh-mobile.frp-vps-form.v1'
  try {
    const saved = JSON.parse(localStorage.getItem(vpsFormStorageKey) ?? '{}') as Record<string, unknown>
    if (typeof saved.sshUser === 'string' && validVpsSshUser(saved.sshUser)) vpsSshUser.value = saved.sshUser
    if (typeof saved.sshPort === 'number' && Number.isSafeInteger(saved.sshPort) && saved.sshPort >= 1 && saved.sshPort <= 65_535) vpsSshPort.value = String(saved.sshPort)
    if (typeof saved.sshKeyPath === 'string' && validVpsSshKey(saved.sshKeyPath)) vpsSshKey.value = saved.sshKeyPath
  } catch { /* Browser storage is an optional convenience only. */ }
  const saveVpsForm = (): void => {
    try {
      localStorage.setItem(vpsFormStorageKey, JSON.stringify({
        sshUser: String(vpsSshUser.value ?? '').trim(),
        sshPort: Number(vpsSshPort.value),
        sshKeyPath: String(vpsSshKey.value ?? '').trim(),
      }))
    } catch { /* Private browsing or a full quota must not block deployment. */ }
  }
  const validVpsDeploymentForm = (): boolean => {
    const sshPort = Number(vpsSshPort.value)
    return validVpsFrpForm()
      && validVpsSshUser(String(vpsSshUser.value ?? '').trim())
      && Number.isSafeInteger(sshPort) && sshPort >= 1 && sshPort <= 65_535
      && validVpsSshKey(String(vpsSshKey.value ?? '').trim())
  }
  /**
   * VPS actions accept blank connection fields when a configuration is already
   * saved; blanks keep their saved values ("已保存时可留空"). The token itself
   * is never readable here, so a blank token is merged server-side while the
   * remaining fields still pass the regular template check.
   */
  const vpsEffectiveForm = (): ReturnType<typeof frpForm> => {
    const form = frpForm()
    if (!frpConfigured) return form
    return {
      serverAddress: form.serverAddress === '' ? configuredFrpServer : form.serverAddress,
      serverPort: Number.isSafeInteger(form.serverPort) && form.serverPort >= 1 ? form.serverPort : configuredFrpPort,
      token: form.token,
      publicOrigin: form.publicOrigin === '' ? configuredFrpOrigin : form.publicOrigin,
      mode: form.mode,
      entryTls: form.entryTls,
      ...(form.vhostHttpPort === undefined ? {} : { vhostHttpPort: form.vhostHttpPort }),
      ...(form.publicPort === undefined ? {} : { publicPort: form.publicPort }),
    }
  }
  const validVpsFrpForm = (): boolean => {
    const form = vpsEffectiveForm()
    const token = form.token === '' && frpConfigured ? '0123456789abcdef' : form.token
    return validFrpForm({ ...form, token })
  }
  const refreshVpsDeployButton = (): void => {
    const disabled = remoteProviderBusy || !validVpsDeploymentForm()
    vpsDeploy.disabled = disabled
    vpsCopyUninstall.disabled = disabled
    vpsUninstall.disabled = disabled
  }
  for (const input of [frpServer, frpPort, frpToken, frpOrigin, vpsSshUser, vpsSshPort, vpsSshKey]) {
    input.addEventListener('input', refreshVpsDeployButton)
  }
  for (const input of [vpsSshUser, vpsSshPort, vpsSshKey]) input.addEventListener('input', saveVpsForm)
  const vpsCertName = (origin: string): string | undefined => {
    try {
      const host = new URL(origin).hostname
      return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) ? host : undefined
    } catch { return undefined }
  }
  const requestVpsHostKeys = (serverAddress: string, sshUser: string, sshPort: number, sshKeyPath: string): Promise<ReadonlyArray<{ readonly display: string; readonly fingerprint: string }>> => {
    const keyPayload: Record<string, unknown> = { serverAddress, sshUser, sshPort }
    if (sshKeyPath !== '') keyPayload.sshKeyPath = sshKeyPath
    return controlRequestJson('/api/mobile-access/remote/frp/vps/host-keys', { method: 'POST', body: JSON.stringify(keyPayload) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(keys => {
        const hostKeys = Array.isArray(keys.vpsHostKeys) ? keys.vpsHostKeys as Array<Record<string, unknown>> : []
        const confirmed = hostKeys
          .filter(key => typeof key.fingerprint === 'string' && typeof key.keyType === 'string')
          .map(key => ({ display: `${String(key.keyType)} ${String(key.fingerprint)}`, fingerprint: String(key.fingerprint) }))
        if (confirmed.length === 0) throw new Error(String(t('vpsHostKeyFailed', { error: 'empty' })))
        return confirmed
      })
  }
  vpsDeploy.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const form = vpsEffectiveForm()
    if (!validVpsFrpForm()) {
      vpsDeployStatus.textContent = t('vpsDeployNotReady')
      return
    }
    const sshUser = vpsSshUser.value.trim()
    const sshPort = Number(vpsSshPort.value)
    const sshKeyPath = vpsSshKey.value.trim()
    saveVpsForm()
    if (!validVpsSshUser(sshUser) || !Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65535 || !validVpsSshKey(sshKeyPath)) {
      vpsDeployStatus.textContent = t('vpsDeployFailed', { error: t('vpsSshKey') })
      return
    }
    remoteProviderBusy = true
    vpsDeploy.disabled = true
    vpsCopyUninstall.disabled = true
    vpsUninstall.disabled = true
    vpsDeployStatus.textContent = t('vpsHostKeyFetching')
    remoteStatus.textContent = t('vpsHostKeyFetching')
    void requestVpsHostKeys(form.serverAddress, sshUser, sshPort, sshKeyPath)
      .then(hostKeys => {
        const display = hostKeys.map(key => key.display).join('\n')
        if (!window.confirm(t('vpsDeployConfirmWithKeys', { fingerprints: display }))) {
          remoteProviderBusy = false
          refreshVpsDeployButton()
          loadRemote()
          return
        }
        vpsDeployStatus.textContent = t('vpsDeploying')
        remoteStatus.textContent = t('vpsDeploying')
        const payload: Record<string, unknown> = {
          confirm: true,
          ...form,
          sshUser,
          sshPort,
          hostFingerprints: hostKeys.map(key => key.fingerprint),
        }
        if (sshKeyPath !== '') payload.sshKeyPath = sshKeyPath
        return controlRequestJson('/api/mobile-access/remote/frp/vps/deploy', { method: 'POST', body: JSON.stringify(payload) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
          .then(data => {
            const deployment = data.vpsDeployment !== null && typeof data.vpsDeployment === 'object' ? data.vpsDeployment as Record<string, unknown> : {}
            vpsDeployStatus.textContent = deployment.deployed === true ? t('vpsDeploySuccess') : t('vpsDeployFailed', { error: t('vpsDeployFailed', { error: 'unknown result' }) })
            remoteStatus.textContent = vpsDeployStatus.textContent
            renderRemote(data)
          }, error => {
            vpsDeployStatus.textContent = t('vpsDeployFailed', { error: String(error) })
            remoteStatus.textContent = vpsDeployStatus.textContent
          })
          .finally(() => { remoteProviderBusy = false; loadRemote() })
      }, error => {
        vpsDeployStatus.textContent = t('vpsHostKeyFailed', { error: String(error) })
        remoteStatus.textContent = vpsDeployStatus.textContent
        remoteProviderBusy = false
        refreshVpsDeployButton()
        loadRemote()
      })
  })
  const readVpsSshForm = (): { sshUser: string; sshPort: number; sshKeyPath: string } | undefined => {
    const sshUser = vpsSshUser.value.trim()
    const sshPort = Number(vpsSshPort.value)
    const sshKeyPath = vpsSshKey.value.trim()
    saveVpsForm()
    if (!validVpsSshUser(sshUser) || !Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65535 || !validVpsSshKey(sshKeyPath)) {
      vpsDeployStatus.textContent = t('vpsDeployFailed', { error: t('vpsSshKey') })
      return undefined
    }
    return { sshUser, sshPort, sshKeyPath }
  }
  vpsCopyUninstall.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const form = vpsEffectiveForm()
    if (!validVpsFrpForm()) {
      vpsDeployStatus.textContent = t('vpsDeployNotReady')
      return
    }
    remoteProviderBusy = true
    refreshVpsDeployButton()
    const scriptPayload: Record<string, unknown> = { serverPort: form.serverPort }
    const certName = vpsCertName(form.publicOrigin)
    if (certName !== undefined) scriptPayload.certName = certName
    void controlRequestJson('/api/mobile-access/remote/frp/vps/uninstall-script', { method: 'POST', body: JSON.stringify(scriptPayload) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(data => {
        const script = typeof data.vpsUninstallScript === 'string' ? data.vpsUninstallScript : ''
        if (script === '') throw new Error('empty script')
        return navigator.clipboard.writeText(script)
      })
      .then(() => { vpsDeployStatus.textContent = t('vpsUninstallScriptCopied') }, error => {
        vpsDeployStatus.textContent = t('vpsUninstallScriptFailed', { error: String(error) })
      })
      .finally(() => { remoteProviderBusy = false; loadRemote() })
  })
  vpsUninstall.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const form = vpsEffectiveForm()
    if (!validVpsFrpForm()) {
      vpsDeployStatus.textContent = t('vpsDeployNotReady')
      return
    }
    const ssh = readVpsSshForm()
    if (ssh === undefined) return
    remoteProviderBusy = true
    refreshVpsDeployButton()
    vpsDeployStatus.textContent = t('vpsHostKeyFetching')
    remoteStatus.textContent = t('vpsHostKeyFetching')
    void requestVpsHostKeys(form.serverAddress, ssh.sshUser, ssh.sshPort, ssh.sshKeyPath)
      .then(hostKeys => {
        if (!window.confirm(t('vpsUninstallConfirmWithKeys', { fingerprints: hostKeys.map(key => key.display).join('\n') }))) {
          remoteProviderBusy = false
          refreshVpsDeployButton()
          loadRemote()
          return
        }
        vpsDeployStatus.textContent = t('vpsUninstalling')
        remoteStatus.textContent = t('vpsUninstalling')
        const payload: Record<string, unknown> = {
          confirm: true,
          serverAddress: form.serverAddress,
          serverPort: form.serverPort,
          sshUser: ssh.sshUser,
          sshPort: ssh.sshPort,
          hostFingerprints: hostKeys.map(key => key.fingerprint),
        }
        if (ssh.sshKeyPath !== '') payload.sshKeyPath = ssh.sshKeyPath
        const certName = vpsCertName(form.publicOrigin)
        if (certName !== undefined) payload.certName = certName
        return controlRequestJson('/api/mobile-access/remote/frp/vps/uninstall', { method: 'POST', body: JSON.stringify(payload) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
          .then(data => {
            const removal = data.vpsUninstall !== null && typeof data.vpsUninstall === 'object' ? data.vpsUninstall as Record<string, unknown> : {}
            vpsDeployStatus.textContent = removal.removed === true ? t('vpsUninstallSuccess') : t('vpsUninstallFailed', { error: t('vpsUninstallFailed', { error: 'unknown result' }) })
            remoteStatus.textContent = vpsDeployStatus.textContent
            renderRemote(data)
          }, error => {
            vpsDeployStatus.textContent = t('vpsUninstallFailed', { error: String(error) })
            remoteStatus.textContent = vpsDeployStatus.textContent
          })
          .finally(() => { remoteProviderBusy = false; loadRemote() })
      }, error => {
        vpsDeployStatus.textContent = t('vpsHostKeyFailed', { error: String(error) })
        remoteStatus.textContent = vpsDeployStatus.textContent
        remoteProviderBusy = false
        refreshVpsDeployButton()
        loadRemote()
      })
  })
  frpInstall.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const accepted = window.confirm(t('frpInstallConfirm', { size: frpDownloadSize }))
    if (!accepted) return
    remoteProviderBusy = true
    frpInstall.disabled = true
    frpInstall.textContent = t('downloading')
    remoteStatus.textContent = t('installingFrp')
    void controlRequestJson('/api/mobile-access/remote/frp/component/install', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'installFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; loadRemote() })
  })
  frpConfigure.addEventListener('click', () => {
    if (remoteProviderBusy) return
    const form = frpForm()
    const unchanged = frpConfigured && form.token === '' && form.serverAddress === configuredFrpServer
      && form.serverPort === configuredFrpPort && form.publicOrigin === configuredFrpOrigin
      // A mode or entry-certificate change is a real change even when the four
      // connection fields are untouched.
      && form.mode === (frpConfiguredMode === 'attach' ? 'attach' : 'deploy')
      && form.entryTls === (frpConfiguredEntryTls === 'self-signed' ? 'self-signed' : 'public-ip-cert')
      && (form.vhostHttpPort ?? configuredFrpVhostPort) === configuredFrpVhostPort
      && (form.publicPort ?? configuredFrpPublicPort) === configuredFrpPublicPort
    if (!unchanged) {
      // This build: simple TCP form (server/port/token/public port only).
      // The host derives attach + self-signed TLS and runs the strict parser.
      if (!validFrpServer(form.serverAddress) || form.serverPort < 1
        || (form.token === '' && !frpConfigured)) {
        remoteStatus.textContent = t('frpInputInvalid')
        return
      }
    }
    remoteProviderBusy = true
    frpConfigure.disabled = true
    frpConfigure.setAttribute('aria-busy', 'true')
    frpConfigure.textContent = t('saving')
    const simpleBody: Record<string, unknown> = {
      __simple: true,
      serverAddress: form.serverAddress,
      serverPort: form.serverPort,
      token: form.token,
      // Blank public port = let the resolved default entry port be used.
      ...(form.publicPort !== undefined ? { remotePort: form.publicPort } : {}),
    }
    const configure = unchanged
      ? Promise.resolve<Record<string, unknown>>({})
      : controlRequestJson('/api/mobile-access/remote/frp/configure', { method: 'POST', body: JSON.stringify(simpleBody) })
    // This build: saving only persists the config. Start/stop is the global
    // remote toggle, so the user gets an explicit saved confirmation instead of
    // the tunnel silently (and possibly failing) launching on save.
    void configure.then(() => {
      frpToken.value = ''
      remoteStatus.textContent = unchanged ? t('frpSavedUnchanged') : t('frpSaved')
      return renderRemote(latestRemoteState)
    }, error => {
      remoteFailureText = t('configureFailed', { error: String(error) })
      remoteStatus.textContent = remoteFailureText
      return renderRemote(latestRemoteState)
    }).finally(() => {
      remoteProviderBusy = false
      frpConfigure.setAttribute('aria-busy', 'false')
      frpConfigure.textContent = t('frpSaveConfig')
      loadRemote()
    })
  })
  frpPurge.addEventListener('click', () => {
    if (remoteProviderBusy || !window.confirm(t(frpConfiguredMode === 'attach' && frpConfiguredEntryTls === 'self-signed'
      ? 'purgeFrpConfirmSelfSigned' : 'purgeFrpConfirm'))) return
    remoteProviderBusy = true
    frpPurge.disabled = true
    remoteStatus.textContent = t('purgingFrp')
    void controlRequestJson('/api/mobile-access/remote/frp/component/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) }, LONG_CONTROL_REQUEST_TIMEOUT_MS)
      .then(renderRemote, error => { remoteFailureText = t('purgeFailed', { error: String(error) }); remoteStatus.textContent = remoteFailureText })
      .finally(() => { remoteProviderBusy = false; frpPurge.disabled = false; loadRemote() })
  })
  const clearOriginValidation = (): void => {
    for (const input of [originPublic, originHost, originPort, originCidrs]) input.removeAttribute('aria-invalid')
  }
  const showOriginFeedback = (message: string, error = false): void => {
    originFeedback.textContent = message
    originFeedback.hidden = false
    originFeedback.classList.toggle('is-error', error)
  }
  const showOriginError = (error: unknown): void => {
    const code = error instanceof Error ? error.message : String(error)
    const key = ORIGIN_ERROR_MESSAGE_KEYS[code]
    const fields: Record<string, HTMLInputElement> = {
      origin_public_origin_invalid: originPublic, origin_listen_host_invalid: originHost,
      origin_listen_address_unavailable: originHost, origin_listen_port_invalid: originPort,
      origin_listen_port_reserved: originPort, origin_listen_port_in_use: originPort,
      origin_allowed_cidrs_invalid: originCidrs,
    }
    clearOriginValidation()
    const input = fields[code]
    input?.setAttribute('aria-invalid', 'true')
    showOriginFeedback(key === undefined ? t('configureFailed', { error: String(error) }) : t(key), true)
  }
  const setOriginFormBusy = (busy: boolean): void => {
    originFormBusy = busy
    remoteProviderBusy = busy
    remoteSnapshotEpoch += 1
    renderRemote(latestRemoteState)
  }
  for (const input of [originPublic, originHost, originPort, originCidrs]) {
    input.addEventListener('input', () => {
      originFormDirty = true
      clearOriginValidation()
      originFeedback.hidden = true
    })
  }
  const syncCaddyModeVisibility = (): void => {
    caddyModeManagedSelected = caddyModeManaged.checked
    caddyModePreviewDirty = true
    renderRemote(latestRemoteState)
  }
  caddyModeManaged.addEventListener('change', () => {
    if (remoteProviderBusy) return
    originFeedback.hidden = true
    syncCaddyModeVisibility()
  })
  caddyModeExternal.addEventListener('change', () => {
    if (remoteProviderBusy) return
    if (latestRemoteState.originMode === 'managed' && !window.confirm(t('caddyModeChangeConfirm'))) { caddyModeManaged.checked = true; caddyModeExternal.checked = false; return }
    originFeedback.hidden = true
    syncCaddyModeVisibility()
    if (latestRemoteState.originMode !== 'managed') return
    setCaddyFormBusy(true)
    void controlRequestJson('/api/mobile-access/remote/origin/mode', { method: 'POST', body: JSON.stringify({ mode: 'external' }) }).then(data => {
      caddyModePreviewDirty = false; renderRemote(data)
    }, () => {
      caddyModePreviewDirty = false
      renderRemote(latestRemoteState)
      showOriginFeedback(t('caddyConnectionFailed'), true)
    }).finally(() => { setCaddyFormBusy(false); loadRemote() })
  })
  for (const input of [caddyDomain, caddyProvider, caddySecretId, caddySecretKey, caddyPort]) input.addEventListener('input', () => { caddyFormDirty = true })
  caddyProvider.addEventListener('change', () => { caddyFormDirty = true })
  caddyInstall.addEventListener('click', () => {
    if (remoteProviderBusy || caddyInstall.disabled || !window.confirm(t('caddyInstallConfirm'))) return
    setCaddyFormBusy(true)
    showCaddyFeedback(t('checkingComponent'))
    void controlRequestJson('/api/mobile-access/remote/caddy/component/install', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(data => { renderRemote(data); showCaddyFeedback(t('caddyInstalled')) }, () => showCaddyFeedback(t('caddyInstallFailed'), true))
      .finally(() => { setCaddyFormBusy(false); loadRemote() })
  })
  caddySave.addEventListener('click', () => {
    if (remoteProviderBusy || caddySave.disabled || !caddyModeManagedSelected) return
    clearOriginValidation()
    for (const input of [caddyDomain, caddySecretId, caddySecretKey, caddyPort]) {
      if (!input.reportValidity()) return
    }
    const body = {
      settings: {
        version: 1,
        publicOrigin: caddyDomain.value.trim(),
        dnsProvider: caddyProvider.value,
        listenPort: Number(caddyPort.value),
      },
      secretId: caddySecretId.value.trim(),
      secretKey: caddySecretKey.value.trim(),
      connect: true,
    }
    setCaddyFormBusy(true)
    showCaddyFeedback(t('saving'))
    void controlRequestJson('/api/mobile-access/remote/caddy/settings', { method: 'POST', body: JSON.stringify(body) })
      .then(data => {
        caddySecretId.value = ''; caddySecretKey.value = ''; caddyFormDirty = false
        caddyModePreviewDirty = false; renderRemote(data)
        if (data.state === 'error') showCaddyFeedback(t('caddyConnectionFailed'), true)
      }, () => showCaddyFeedback(t('caddyConnectionFailed'), true))
      .finally(() => { setCaddyFormBusy(false); loadRemote() })
  })
  caddyPurgeButton.addEventListener('click', () => {
    if (remoteProviderBusy || !window.confirm(t('caddyPurgeConfirm'))) return
    setCaddyFormBusy(true)
    void controlRequestJson('/api/mobile-access/remote/caddy/component/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(data => { caddySecretId.value = ''; caddySecretKey.value = ''; caddyFormDirty = false; caddyModePreviewDirty = false; renderRemote(data) }, () => showCaddyFeedback(t('caddyPurgeFailed'), true))
      .finally(() => { setCaddyFormBusy(false); loadRemote() })
  })

  originConfigure.addEventListener('click', () => {
    if (remoteProviderBusy || remoteProvider !== 'origin') return
    clearOriginValidation()
    for (const input of [originPublic, originHost, originPort, originCidrs]) {
      if (!input.reportValidity()) return
    }
    const form = {
      publicOrigin: originPublic.value.trim(), listenHost: originHost.value.trim(),
      listenPort: Number(originPort.value), allowedCidrs: originCidrs.value.trim().split(/[\s,]+/u).filter(Boolean),
    }
    setOriginFormBusy(true)
    showOriginFeedback(t('originSaving'))
    void controlRequestJson('/api/mobile-access/remote/origin/configure', { method: 'POST', body: JSON.stringify(form) })
      .then(() => controlRequestJson('/api/mobile-access/remote/origin/mode', { method: 'POST', body: JSON.stringify({ mode: 'external' }) }))
      .then(() => controlRequestJson('/api/mobile-access/remote/control', { method: 'POST', body: JSON.stringify({ running: true }) }))
      .then(data => {
        originFormDirty = false
        renderRemote(data)
        if (data.state === 'error') showOriginError(new Error(typeof data.errorCode === 'string' ? data.errorCode : 'origin_gateway_start_failed'))
        else originFeedback.hidden = true
      }, showOriginError)
      .finally(() => {
        setOriginFormBusy(false)
        const invalidInput = [originPublic, originHost, originPort, originCidrs].find(input => input.getAttribute('aria-invalid') === 'true')
        invalidInput?.focus()
        loadRemote()
      })
  })
  originPurge.addEventListener('click', () => {
    if (remoteProviderBusy || !window.confirm(t('originPurgeConfirm'))) return
    setOriginFormBusy(true)
    showOriginFeedback(t('originPurging'))
    void controlRequestJson('/api/mobile-access/remote/origin/purge', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(data => {
        originFormDirty = false
        clearOriginValidation()
        renderRemote(data)
        showOriginFeedback(t('originPurged'))
      }, showOriginError)
      .finally(() => { setOriginFormBusy(false); loadRemote() })
  })
  originCopyBackend.addEventListener('click', () => {
    const address = originBackendAddress.textContent ?? ''
    if (address === '' || remoteProviderBusy) return
    void Promise.resolve().then(() => navigator.clipboard.writeText(address))
      .then(() => { showOriginFeedback(t('originBackendCopied')) }, error => { showOriginFeedback(t('requestFailed', { error: String(error) }), true) })
  })
  remoteLogin.addEventListener('click', () => {
    if (remoteLoginUrl !== '') window.open(remoteLoginUrl, '_blank', 'noopener,noreferrer')
  })
  const reconnectRemote = (): void => {
    if (remoteReconnectBusy) return
    remoteReconnectBusy = true
    remoteReconnect.disabled = true
    remoteSetup.disabled = true
    remoteSetupRetry.disabled = true
    remoteStatus.textContent = remoteProvider === 'cpolar' ? t('reconnectingCpolar')
      : remoteProvider === 'cloudflared' ? t('reconnectingCloudflared')
        : remoteProvider === 'frp' ? t('reconnectingFrp') : remoteProvider === 'origin' ? t('reconnectingOrigin') : t('reconnectingTailscale')
    void controlRequestJson('/api/mobile-access/remote/reconnect', { method: 'POST', body: '{}' })
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
      .finally(() => {
        remoteReconnectBusy = false
        remoteReconnect.disabled = false
        remoteSetup.disabled = remoteSetupUrl === ''
        remoteSetupRetry.disabled = false
      })
  }
  remoteReconnect.addEventListener('click', reconnectRemote)
  remoteSetupRetry.addEventListener('click', () => { remoteSetupPending = false; reconnectRemote() })
  remoteSetup.addEventListener('click', () => {
    if (remoteSetupUrl === '') return
    remoteSetupPending = true
    remoteSetupOpenedAt = Date.now()
    remoteStatus.textContent = t('setupOpened')
    window.open(remoteSetupUrl, '_blank', 'noopener,noreferrer')
  })
  const retryAfterSetup = (): void => {
    if (!remoteSetupPending || document.visibilityState === 'hidden' || Date.now() - remoteSetupOpenedAt < 800) return
    remoteSetupPending = false
    reconnectRemote()
  }
  window.addEventListener('focus', retryAfterSetup)
  document.addEventListener('visibilitychange', retryAfterSetup)
  const renderRemoteDevices = (data: Record<string, unknown>): void => {
    const devices = Array.isArray(data.devices) ? data.devices as Record<string, unknown>[] : []
    remoteDevicePanel.replaceChildren()
    if (devices.length === 0) {
      const empty = element('p', 'dsh-mobile-control__device-empty'); empty.textContent = t('noRemoteDevices'); remoteDevicePanel.append(empty); return
    }
    for (const device of devices) {
      const row = element('div', 'dsh-mobile-control__device')
      const info = element('div', 'dsh-mobile-control__device-info')
      const label = element('span', 'dsh-mobile-control__device-label'); const labelText = deviceDisplayLabel(device)
      label.textContent = labelText
      const meta = element('span', 'dsh-mobile-control__device-meta'); meta.textContent = deviceMetaText(device, labelText)
      info.append(label, meta)
      const revoke = element('button', 'dsh-mobile-control__device-revoke'); revoke.type = 'button'; revoke.textContent = t('revoke')
      const id = typeof device.id === 'string' ? device.id : ''
      revoke.addEventListener('click', () => {
        void controlRequestJson('/api/mobile-access/remote/devices/revoke', { method: 'POST', body: JSON.stringify({ deviceId: id }) })
          .then(loadRemoteDevices, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
      })
      row.append(devicePlatformIcon(device), info, revoke); remoteDevicePanel.append(row)
    }
  }
  const loadRemoteDevices = (): void => {
    void controlRequestJson('/api/mobile-access/remote/devices').then(renderRemoteDevices, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
  }
  remoteDevices.addEventListener('click', () => {
    const show = Boolean(remoteDevicePanel.hidden)
    remoteDevicePanel.hidden = !show
    remoteDeviceSection.classList.toggle('is-open', show)
    remoteDevices.textContent = show
      ? (locale === 'zh' ? '收起远程设备' : 'Hide remote devices')
      : t('manageRemoteDevices')
    if (show) loadRemoteDevices()
  })
  remoteReset.addEventListener('click', () => {
    const prompt = remoteProvider === 'cpolar'
      ? t('resetCpolarConfirm')
      : remoteProvider === 'cloudflared' ? t('resetCloudflaredConfirm')
        : remoteProvider === 'frp' ? t('resetFrpConfirm') : remoteProvider === 'origin' ? t('resetOriginConfirm') : t('resetTailscaleConfirm')
    if (!window.confirm(prompt)) return
    void controlRequestJson('/api/mobile-access/remote/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(renderRemote, error => { remoteFailureText = remoteFailureTextFor(error, 'requestFailed'); remoteStatus.textContent = remoteFailureText })
  })
  const renderDiagnostics = (data: Record<string, unknown>): void => {
    const entries = [...diagnosticEntriesForRender(data)]
    const overall = diagnosticOverallForChecks(data.overall, entries.map(entry => entry.status))
    diagnosticsSummary.className = `dsh-mobile-control__diagnostic-summary is-${overall}`
    diagnosticsSummaryTitle.textContent = overall === 'ok' ? t('diagnosticsComplete') : overall === 'attention' ? t('diagnosticsAttention') : t('diagnosticsProblem')
    diagnosticsSummaryText.textContent = locale === 'zh' && data.overall === overall && typeof data.summary === 'string' ? data.summary : t('diagnosticsCompleteFallback')
    diagnosticsChecks.replaceChildren()
    const statusLabels: Record<string, string> = { ok: t('diagnosticStatusOk'), warning: t('diagnosticStatusWarning'), error: t('diagnosticStatusError'), info: t('diagnosticStatusInfo') }
    const diagnosticLabelKeys: Record<string, string> = {
      versions: 'diagnosticLabelVersions', network: 'diagnosticLabelNetwork', lan: 'diagnosticLabelLan',
      firewall: 'diagnosticLabelFirewall', remote: 'diagnosticLabelRemote', 'phone-network': 'diagnosticLabelPhone',
    }
    const statusOf = (entry: Record<string, unknown>): 'ok' | 'warning' | 'error' | 'info' => normalizeDiagnosticStatus(entry.status)
    const localizedEntryCopy = (entry: Record<string, unknown>): { readonly detail: string; readonly action: string } =>
      localizedDiagnosticEntryCopy(entry, locale, data.versions)
    const appendGroup = (label: string, groupEntries: Record<string, unknown>[]): void => {
      if (groupEntries.length === 0) return
      const group = element('section', 'dsh-mobile-control__diagnostic-group')
      const groupHeader = element('header', 'dsh-mobile-control__diagnostic-group-header')
      const groupTitle = element('h3'); groupTitle.textContent = label
      const groupCount = element('span'); groupCount.textContent = t('diagnosticItems', { count: groupEntries.length })
      const list = element('div', 'dsh-mobile-control__diagnostic-list'); list.setAttribute('role', 'list')
      groupHeader.append(groupTitle, groupCount)
      for (const entry of groupEntries) {
        const state = statusOf(entry)
        const row = element('section', `dsh-mobile-control__diagnostic-check is-${state}`); row.setAttribute('role', 'listitem')
        const marker = element('span', 'dsh-mobile-control__diagnostic-marker'); marker.setAttribute('aria-hidden', 'true')
        const rowBody = element('div', 'dsh-mobile-control__diagnostic-check-body')
        const rowHeader = element('div', 'dsh-mobile-control__diagnostic-check-header')
        const labelKey = typeof entry.id === 'string' ? diagnosticLabelKeys[entry.id] : undefined
        const rowTitle = element('strong'); rowTitle.textContent = locale !== 'zh' && labelKey !== undefined ? t(labelKey) : typeof entry.label === 'string' ? entry.label : t('diagnosticCheck')
        const badge = element('span', 'dsh-mobile-control__diagnostic-badge'); badge.textContent = statusLabels[state]!
        const localizedCopy = localizedEntryCopy(entry)
        const detail = element('p'); detail.textContent = localizedCopy.detail
        rowHeader.append(rowTitle, badge); rowBody.append(rowHeader, detail)
        if (localizedCopy.action !== '') {
          const action = element('p', 'dsh-mobile-control__diagnostic-action')
          const actionLabel = element('span'); actionLabel.textContent = t('diagnosticAction')
          action.append(actionLabel, document.createTextNode(localizedCopy.action)); rowBody.append(action)
        }
        row.append(marker, rowBody); list.append(row)
      }
      group.append(groupHeader, list); diagnosticsChecks.append(group)
    }
    const issues = entries.filter(entry => statusOf(entry) === 'error' || statusOf(entry) === 'warning')
    const otherChecks = entries.filter(entry => statusOf(entry) !== 'error' && statusOf(entry) !== 'warning')
    appendGroup(t('diagnosticNeedsAction'), issues)
    appendGroup(issues.length === 0 ? t('diagnosticDetails') : t('diagnosticOther'), otherChecks)
    diagnosticsSummaryMeta.textContent = issues.length === 0
      ? t('diagnosticNoBlockers', { count: entries.length })
      : t('diagnosticNeedsCount', { count: entries.length, issues: issues.length })
    diagnosticsChecks.hidden = entries.length === 0
    const reportCopy = LOCALIZED_DIAGNOSTIC_COPY[locale]
    const generatedAt = typeof data.generatedAt === 'number' ? new Date(data.generatedAt).toLocaleString(localeTag) : new Date().toLocaleString(localeTag)
    const lines = entries.map(entry => {
      const state = statusOf(entry)
      const labelKey = typeof entry.id === 'string' ? diagnosticLabelKeys[entry.id] : undefined
      const label = labelKey === undefined && typeof entry.label === 'string' ? entry.label : labelKey === undefined ? t('diagnosticCheck') : t(labelKey)
      const localizedCopy = localizedEntryCopy(entry)
      return `[${statusLabels[state]!}] ${label}: ${localizedCopy.detail}${localizedCopy.action === '' ? '' : ` ${localizedCopy.action}`}`
    })
    copiedDiagnosticReport = [reportCopy.reportTitle, `${reportCopy.generated}: ${generatedAt}`, ...lines].join('\n')
    diagnosticsReport.textContent = copiedDiagnosticReport
    diagnosticsDetails.hidden = copiedDiagnosticReport === ''
    diagnosticsCopy.disabled = copiedDiagnosticReport === ''
    diagnosticsCopy.hidden = copiedDiagnosticReport === ''
    diagnosticsToolbar.classList.toggle('has-report', copiedDiagnosticReport !== '')
  }
  const showDiagnosticsFailure = (error: unknown): void => {
    diagnosticsSummary.className = 'dsh-mobile-control__diagnostic-summary is-error'
    diagnosticsSummaryTitle.textContent = t('diagnosticsIncomplete')
    diagnosticsSummaryText.textContent = t('diagnosticsReadFailed', { error: String(error) })
    diagnosticsSummaryMeta.textContent = t('diagnosticsUnavailable')
    diagnosticsChecks.replaceChildren()
    diagnosticsChecks.hidden = true
    copiedDiagnosticReport = ''
    diagnosticsReport.textContent = ''
    diagnosticsDetails.hidden = true
    diagnosticsCopy.disabled = true
    diagnosticsCopy.hidden = true
    diagnosticsToolbar.classList.remove('has-report')
  }
  const loadDiagnostics = (): void => {
    if (diagnosticsBusy) return
    diagnosticsBusy = true
    diagnosticsRun.disabled = true
    diagnosticsRun.setAttribute('aria-busy', 'true')
    diagnosticsRun.textContent = t('diagnosticsChecking')
    diagnosticsSummary.className = 'dsh-mobile-control__diagnostic-summary is-running'
    diagnosticsSummaryTitle.textContent = t('diagnosticsCheckingTitle')
    diagnosticsSummaryText.textContent = t('diagnosticsCheckingText')
    diagnosticsSummaryMeta.textContent = t('diagnosticsRunningMeta')
    diagnosticsFeedback.hidden = true
    diagnosticsChecks.classList.add('is-refreshing')
    diagnosticsChecks.setAttribute('aria-busy', 'true')
    void controlRequestJson('/api/mobile-access/diagnostics').then(
      data => { renderDiagnosticPayloadSafely(data, renderDiagnostics, showDiagnosticsFailure) },
      showDiagnosticsFailure,
    ).finally(() => {
      diagnosticsBusy = false
      diagnosticsRun.disabled = false
      diagnosticsRun.setAttribute('aria-busy', 'false')
      diagnosticsRun.textContent = t('diagnosticsRetry')
      diagnosticsChecks.classList.remove('is-refreshing')
      diagnosticsChecks.setAttribute('aria-busy', 'false')
    })
  }
  diagnosticsEntry.addEventListener('click', () => {
    if (!diagnosticsView.hidden) { selectView(previousAccessView); return }
    selectView('diagnostics'); loadDiagnostics()
  })
  diagnosticsRun.addEventListener('click', loadDiagnostics)
  diagnosticsRun.addEventListener('click', () => { void extensionRecovery.refresh() })
  const closeUpdateCard = (): void => {
    updateCard.hidden = true
    if (pluginUpdateAvailable && pluginLatestVersion !== '') updatePlugin.hidden = !diagnosticsView.hidden
  }
  const runPluginUpdate = (): void => {
    if (!pluginUpdateAvailable || pluginLatestVersion === '' || updateInFlight) return
    updateInFlight = true
    updateNow.disabled = true
    updateLater.disabled = true
    updateCardTitle.textContent = t('updatingPlugin')
    releaseNotice.hidden = true
    releaseNotice.classList.remove('is-error')
    void controlRequestJson('/api/mobile-access/release/update', { method: 'POST', body: '{}' }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(data => {
      const installedVersion = releaseVersion(data.installedVersion) ?? pluginLatestVersion
      pluginUpdateAvailable = false
      updateCard.hidden = true
      updatePlugin.hidden = true
      releaseNotice.textContent = t('pluginUpdatedRestart', { version: installedVersion })
      releaseNotice.hidden = false
    }, error => {
      updateCard.hidden = true
      updatePlugin.hidden = false
      releaseNotice.textContent = t('pluginUpdateFailed', { error: String(error) })
      releaseNotice.classList.add('is-error')
      releaseNotice.hidden = false
    }).finally(() => {
      updateInFlight = false
      updateNow.disabled = false
      updateLater.disabled = false
    })
  }
  updatePlugin.addEventListener('click', () => {
    if (!pluginUpdateAvailable || pluginLatestVersion === '' || updateInFlight) return
    updatePlugin.hidden = true
    updateCardTitle.textContent = t('updateTo', { version: pluginLatestVersion })
    updateCardNotes.textContent = pluginReleaseNotes === '' ? t('updateNotesEmpty') : pluginReleaseNotes
    updateCardNotes.hidden = pluginReleaseNotes === ''
    updateCard.hidden = false
  })
  updateNow.addEventListener('click', runPluginUpdate)
  updateLater.addEventListener('click', closeUpdateCard)
  diagnosticsCopy.addEventListener('click', () => {
    if (copiedDiagnosticReport === '') return
    void navigator.clipboard.writeText(copiedDiagnosticReport).then(() => {
      diagnosticsFeedback.textContent = t('diagnosticsCopied')
      diagnosticsFeedback.hidden = false
    }, () => {
      diagnosticsDetails.open = true
      diagnosticsFeedback.textContent = t('diagnosticsCopyManual')
      diagnosticsFeedback.hidden = false
    })
  })
  close.addEventListener('click', () => { setOpen(false) })
  const dismiss = (event: PointerEvent): void => {
    if (panel.hidden || !(event.target instanceof Node)) return
    if (!providerInfo.contains(event.target)) {
      providerInfoPinned = false
      providerInfoHovered = false
      syncProviderInfo()
    }
    if (!panel.contains(event.target) && !document.querySelector('.dsh-mobile-control__trigger')?.contains(event.target)) setOpen(false)
  }
  document.addEventListener('pointerdown', dismiss)
  void controlRequestJson('/api/mobile-access/release').then(renderRelease, () => {})
  void controlRequestJson('/api/mobile-access/lan/control').then(render, error => { showConnectionNotice(t('requestFailed', { error: String(error) }), true) })
  loadRemote()
  loadAccountStatus()
  loadAccountServer()
  const clearAccountPoll = (): void => {
    if (accountPollTimer !== undefined) window.clearInterval(accountPollTimer)
    accountPollTimer = undefined
  }
  const clearAccountCountdown = (): void => {
    if (accountCountdownTimer !== undefined) window.clearInterval(accountCountdownTimer)
    accountCountdownTimer = undefined
  }
  const updateAccountExpiry = (): void => {
    if (!accountPending || accountExpiresAt <= 0) {
      accountExpiry.textContent = accountPending ? t('accountWaiting') : ''
      return
    }
    const remaining = Math.max(0, accountExpiresAt - Date.now())
    const minutes = Math.floor(remaining / 60_000)
    const seconds = Math.floor((remaining % 60_000) / 1000)
    const stamp = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    accountExpiry.textContent = `${t('accountExpiresIn', { time: stamp })} · ${t('accountAutoRenew')}`
    accountExpiry.classList.toggle('is-expiring', remaining <= 60_000)
  }
  const startAccountCountdown = (): void => {
    clearAccountCountdown()
    updateAccountExpiry()
    accountCountdownTimer = window.setInterval(updateAccountExpiry, 1_000)
  }
  // ---- 账号服务健康与自定义 CA（后端：/metasteer/server*） ----
  type AccountServerProbe = { phoneReachable?: boolean; reachable?: boolean; latencyMs?: number; detail?: string; tlsTrusted?: boolean }
  type AccountCaEntry = { id: string; label: string; fingerprint: string; createdAt: string }
  let accountServerProbes: AccountServerProbe[] = []
  let accountServerCaEntries: AccountCaEntry[] = []
  const renderAccountServerStrip = (): void => {
    const probe = accountServerProbes.find(entry => entry.reachable === true) ?? accountServerProbes[0]
    accountServerStrip.classList.remove('is-ok', 'is-warn', 'is-bad')
    accountServerHint.hidden = true
    accountServerHint.textContent = ''
    if (probe === undefined) {
      accountServerStrip.classList.add('is-bad')
      accountServerEndpoint.textContent = t('accountServerUnreachable')
      accountServerHint.hidden = false
      accountServerHint.textContent = t('accountServerDeployHint')
      return
    }
    if (probe.reachable !== true) {
      accountServerStrip.classList.add('is-bad')
      accountServerEndpoint.textContent = probe.tlsTrusted === false ? t('accountServerTls') : t('accountServerUnreachable')
      accountServerHint.hidden = false
      accountServerHint.textContent = probe.tlsTrusted === false ? t('accountCaIntro') : t('accountServerDeployHint')
      return
    }
    if (probe.phoneReachable === false) {
      accountServerStrip.classList.add('is-warn')
      accountServerEndpoint.textContent = t('accountServerLocalOnly')
      return
    }
    accountServerStrip.classList.add('is-ok')
    accountServerEndpoint.textContent = t('accountServerReachable', { ms: String(probe.latencyMs ?? 0) })
  }
  const renderAccountCaList = (): void => {
    accountCaList.replaceChildren()
    if (accountServerCaEntries.length === 0) {
      const empty = element('p', 'dsh-mobile-control__account-ca-empty'); empty.textContent = t('accountCaEmpty')
      accountCaList.append(empty)
      return
    }
    for (const entry of accountServerCaEntries) {
      const row = element('div', 'dsh-mobile-control__account-ca-item')
      const copy = element('div', 'dsh-mobile-control__account-ca-item-copy')
      const label = element('strong'); label.textContent = entry.label
      const fingerprint = element('code'); fingerprint.textContent = entry.fingerprint.replace(/(.{2})/g, '$1 ').trim().toUpperCase()
      copy.append(label, fingerprint)
      const remove = element('button', 'dsh-mobile-control__account-server-button'); remove.type = 'button'; remove.textContent = t('accountCaRemove')
      remove.addEventListener('click', () => {
        remove.disabled = true
        void controlRequestJson('/api/mobile-access/metasteer/server/ca/remove', { method: 'POST', body: JSON.stringify({ id: entry.id }) }).then(() => loadAccountServer(), error => {
          remove.disabled = false
          accountCaStatus.hidden = false
          accountCaStatus.textContent = t('requestFailed', { error: String(error) })
        })
      })
      row.append(copy, remove)
      accountCaList.append(row)
    }
  }
  function loadAccountServer(): void {
    accountServerStrip.classList.remove('is-ok', 'is-warn', 'is-bad')
    void controlRequestJson('/api/mobile-access/metasteer/server').then(data => {
      accountServerProbes = Array.isArray(data.endpoints) ? data.endpoints as AccountServerProbe[] : []
      accountServerCaEntries = Array.isArray(data.ca) ? data.ca as AccountCaEntry[] : []
      renderAccountServerStrip()
      renderAccountCaList()
    }, error => {
      accountServerProbes = []
      renderAccountServerStrip()
      accountServerHint.hidden = false
      accountServerHint.textContent = t('requestFailed', { error: String(error) })
    })
  }
  accountServerRetry.addEventListener('click', () => { accountServerRetry.disabled = true; loadAccountServer(); window.setTimeout(() => { accountServerRetry.disabled = false }, 1200) })
  accountServerCaToggle.addEventListener('click', () => {
    accountCaPanel.hidden = !accountCaPanel.hidden
    accountServerCaToggle.setAttribute('aria-expanded', String(!accountCaPanel.hidden))
    if (!accountCaPanel.hidden) accountCaInput.focus()
  })
  accountCaFile.addEventListener('change', () => {
    const file = accountCaFile.files?.[0]
    if (file === undefined) return
    void file.text().then(text => { accountCaInput.value = text })
  })
  accountCaImport.addEventListener('click', () => {
    const pem = accountCaInput.value.trim()
    if (pem === '') { accountCaStatus.hidden = false; accountCaStatus.textContent = t('accountCaInvalid'); return }
    accountCaImport.disabled = true
    accountCaStatus.hidden = true
    void controlRequestJson('/api/mobile-access/metasteer/server/ca', { method: 'POST', body: JSON.stringify({ pem, label: 'account-ca' }) }).then(() => {
      accountCaInput.value = ''
      accountCaStatus.hidden = false
      accountCaStatus.textContent = t('accountCaImported')
      loadAccountServer()
    }, error => {
      accountCaStatus.hidden = false
      accountCaStatus.textContent = String(error).includes('account_ca_invalid') ? t('accountCaInvalid') : t('requestFailed', { error: String(error) })
    }).finally(() => { accountCaImport.disabled = false })
  })
  const accountFailure = (error: unknown): string => {
    const raw = String(error)
    if (raw.includes('network_error')) return t('accountFailed', { error: t('accountServerUnreachable') })
    if (raw.includes('tls_untrusted')) return t('accountFailed', { error: t('accountServerTls') })
    return t('accountFailed', { error: raw })
  }
  const renderAccount = (data: Record<string, unknown>): void => {
    const rawStatus = typeof data.status === 'string' ? data.status : 'disconnected'
    const status: 'disconnected' | 'pending' | 'connected' | 'expired' = rawStatus === 'pending' || rawStatus === 'connected' || rawStatus === 'expired' ? rawStatus : 'disconnected'
    accountPending = status === 'pending'
    const nextAccountP2PReady = status === 'connected' && p2pReadyFrom(data.p2p)
    if (nextAccountP2PReady !== accountP2PReady) {
      accountP2PReady = nextAccountP2PReady
      paintOverviewRemote()
      paintOnecodeChannels()
    }
    const viewServer = typeof data.server === 'object' && data.server !== null ? data.server as { phoneReachable?: boolean } : undefined
    const transient = data.warning === 'network_transient'
    // 掉线时探测失败会留下红色状态条；服务恢复后的第一次成功轮询要把它刷新回来。
    if (transient || (status === 'pending' && accountServerStrip.classList.contains('is-bad'))) loadAccountServer()
    if (!transient && viewServer !== undefined) {
      if (data.warning === 'server_local_only') {
        accountServerStrip.classList.remove('is-ok', 'is-bad')
        accountServerStrip.classList.add('is-warn')
        accountServerEndpoint.textContent = t('accountServerLocalOnly')
      } else if (!accountServerStrip.classList.contains('is-bad')) {
        renderAccountServerStrip()
      }
    }
    if (status === 'connected') { clearAccountPoll(); clearAccountCountdown() }
    accountHeader.hidden = status === 'connected'
    accountStart.hidden = status === 'connected'
    accountLogout.hidden = status !== 'connected'
    accountStart.disabled = accountBusy || accountPending
    accountStart.textContent = status === 'expired' || status === 'pending' ? t('accountRestart') : t('accountStart')
    accountForm.hidden = status === 'connected' || status === 'pending'
    accountActionLine.hidden = status === 'connected' || status === 'pending'
    accountPairing.hidden = status !== 'pending'
    accountProfile.hidden = status !== 'connected'
    accountProfileNote.hidden = true
    accountProfileNote.classList.remove('is-error')
    accountRefresh.disabled = false
    accountRefresh.removeAttribute('aria-busy')
    accountBadge.className = `dsh-mobile-control__account-badge is-${status === 'connected' ? 'on' : status === 'pending' ? 'pending' : status === 'expired' ? 'attention' : 'off'}`
    accountBadge.textContent = status === 'connected' ? t('accountBadgeConnected') : status === 'pending' ? t('accountBadgePending') : status === 'expired' ? t('accountBadgeExpired') : t('accountBadgeDisconnected')
    overviewAccount.classList.remove('is-on', 'is-pending', 'is-attention')
    overviewAccount.classList.toggle('is-on', status === 'connected')
    overviewAccount.classList.toggle('is-pending', status === 'pending')
    overviewAccount.classList.toggle('is-attention', status === 'expired')
    if (status === 'connected') {
      accountQr.hidden = true
      accountPairing.hidden = true
      const user = typeof data.user === 'object' && data.user !== null ? data.user as Record<string, unknown> : {}
      const email = typeof user.email === 'string' ? user.email : ''
      const displayName = typeof user.displayName === 'string' ? user.displayName : ''
      accountEmail.textContent = email !== '' ? email : displayName
      const role = typeof user.role === 'string' ? user.role : ''
      const plan = typeof user.planId === 'string' ? user.planId : ''
      accountRole.textContent = [role, plan].filter(Boolean).join(' · ')
      accountRole.hidden = accountRole.textContent === ''
      accountStatus.hidden = true
      accountStatus.textContent = ''
      accountProfileNote.hidden = true
      if (typeof data.error === 'string' && data.error !== '') {
        accountProfileNote.hidden = false
        accountProfileNote.classList.add('is-error')
        accountProfileNote.textContent = accountFailure(data.error)
      }
      overviewAccount.classList.add('is-on')
      overviewAccount.classList.remove('is-attention', 'is-pending')
      overviewAccountValue.textContent = t('overviewConnected')
      const accountIdentity = email !== '' ? email : displayName
      overviewAccountMeta.textContent = accountP2PReady
        ? `${accountIdentity} · ${t('overviewAccountP2POnline')}`
        : accountIdentity
      overviewAccountMeta.title = overviewAccountMeta.textContent
      return
    }
    if (status === 'pending') {
      const code = typeof data.userCode === 'string' ? data.userCode : ''
      const approvalUrl = typeof data.verificationUriComplete === 'string' ? data.verificationUriComplete : typeof data.verificationUri === 'string' ? data.verificationUri : ''
      accountCurrentCode = code
      accountApprovalUrl = approvalUrl
      accountExpiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : 0
      accountCodeValue.textContent = code !== '' ? code : '—'
      accountCopyCode.disabled = code === ''
      accountOpenApproval.hidden = approvalUrl === ''
      if (approvalUrl !== '') accountOpenApproval.href = approvalUrl
      accountStatus.hidden = !transient
      accountStatus.textContent = transient ? t('accountNetworkTransient') : t('accountPending')
      const qrSvg = typeof data.qrSvg === 'string' ? data.qrSvg : ''
      const qrPayload = typeof data.qrPayload === 'string' ? data.qrPayload : ''
      // 轮询每 3 秒回来一次；同一个码不要重绘，否则二维码会一直闪。
      if (qrSvg !== '' && qrPayload !== accountQrPayload) {
        accountQrPayload = qrPayload
        showQr(qrSvg, accountQr)
      }
      accountExpiry.hidden = false
      startAccountCountdown()
      overviewAccountValue.textContent = t('overviewPending')
      overviewAccountMeta.textContent = code !== '' ? t('overviewCode', { code }) : t('overviewAccountHint')
      overviewAccountMeta.title = accountApprovalUrl
      return
    }
    if (status === 'expired') {
      clearAccountPoll()
      clearAccountCountdown()
      accountPending = false
      accountQrPayload = ''
      accountQr.hidden = true
      accountExpiry.hidden = true
      accountCodeValue.textContent = '—'
      accountCopyCode.disabled = true
      accountOpenApproval.hidden = true
      accountStatus.hidden = false
      accountStatus.textContent = t('accountExpired')
      accountStart.textContent = t('accountStart')
      overviewAccountValue.textContent = t('overviewExpired')
      overviewAccountMeta.textContent = t('overviewAccountHint')
      return
    }
    clearAccountPoll()
    clearAccountCountdown()
    accountPending = false
    accountQrPayload = ''
    accountQr.hidden = true
    accountExpiry.hidden = true
    accountCodeValue.textContent = '—'
    accountCopyCode.disabled = true
    accountOpenApproval.hidden = true
    accountStart.textContent = t('accountStart')
    accountStatus.hidden = false
    accountStatus.textContent = typeof data.error === 'string' && data.error !== '' ? accountFailure(data.error) : t('accountIdleHint')
    overviewAccountValue.textContent = t('overviewNoAccount')
    overviewAccountMeta.textContent = t('overviewAccountHint')
  }
  function loadAccountStatus(showBusy = false): void {
    if (showBusy) {
      accountRefresh.disabled = true
      accountRefresh.setAttribute('aria-busy', 'true')
    }
    void controlRequestJson('/api/mobile-access/metasteer/status').then(data => {
      renderAccount(data as Record<string, unknown>)
      if (accountPending && accountPollTimer === undefined) startAccountPolling()
    }, error => { accountStatus.textContent = accountFailure(error); accountStatus.hidden = false }).finally(() => {
      accountRefresh.disabled = false
      accountRefresh.removeAttribute('aria-busy')
    })
  }
  const pollAccount = (): void => {
    if (!accountPending) return
    void controlRequestJson('/api/mobile-access/metasteer/poll', { method: 'POST', body: '{}' }).then(data => {
      const view = data as Record<string, unknown>
      renderAccount(view)
      if (view.status === 'pending' && view.warning !== 'network_transient') accountStatus.textContent = t('accountPolling')
    }, error => {
      // 网络抖动不该终止扫码：保留二维码与轮询，等服务端恢复后继续。
      accountStatus.hidden = false
      accountStatus.textContent = t('accountNetworkTransient')
      loadAccountServer()
    })
  }
  function startAccountPolling(): void {
    if (accountPollTimer !== undefined) return
    accountPollTimer = window.setInterval(pollAccount, 3_000)
  }
  accountStart.addEventListener('click', () => {
    if (accountBusy || accountPending) return
    accountBusy = true; accountStart.disabled = true; accountStart.textContent = t('accountPolling')
    accountStatus.hidden = false
    accountStatus.textContent = t('accountPolling')
    if (accountQr.querySelector('img') !== null) accountQr.replaceChildren()
    accountQrPayload = ''
    accountQr.hidden = true
    void controlRequestJson('/api/mobile-access/metasteer/start', {
      method: 'POST', body: '{}',
    }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(data => {
      const started = data as Record<string, unknown>
      renderAccount({ ...started, status: 'pending' })
      if (accountPending && accountPollTimer === undefined) startAccountPolling()
    }, error => {
      accountStatus.hidden = false
      accountStatus.textContent = accountFailure(error)
      accountStart.disabled = false
      accountStart.textContent = t('accountStart')
    }).finally(() => { accountBusy = false })
  })
  accountCancel.addEventListener('click', () => {
    accountCancel.disabled = true
    accountPending = false
    clearAccountPoll()
    clearAccountCountdown()
    void controlRequestJson('/api/mobile-access/metasteer/cancel', { method: 'POST', body: '{}' }).then(data => {
      renderAccount(data as Record<string, unknown>)
      accountStatus.hidden = false
      accountStatus.textContent = t('accountCancelled')
    }, error => {
      accountStatus.hidden = false
      accountStatus.textContent = accountFailure(error)
    }).finally(() => { accountCancel.disabled = false })
  })
  accountRefresh.addEventListener('click', () => { loadAccountStatus(true) })
  accountCopyCode.addEventListener('click', () => { void flashCopy(accountCopyCode, accountCurrentCode) })
  accessCopy.addEventListener('click', () => { void flashCopy(accessCopy, localOrigin) })
  lanAccessCopy.addEventListener('click', () => { void flashCopy(lanAccessCopy, lanOrigin) })
  remoteAccessCopy.addEventListener('click', () => { void flashCopy(remoteAccessCopy, remoteAccessLink.href) })
  accountLogout.addEventListener('click', () => {
    accountLogout.disabled = true
    accountPending = false
    clearAccountPoll()
    clearAccountCountdown()
    void controlRequestJson('/api/mobile-access/metasteer/logout', { method: 'POST', body: '{}' }).then(data => {
      renderAccount(data as Record<string, unknown>)
    }, error => { accountStatus.hidden = false; accountStatus.textContent = accountFailure(error) }).finally(() => { accountLogout.disabled = false })
  })
  let overviewRefreshTimer: number | undefined
  overviewRefresh.addEventListener('click', () => {
    if (overviewRefresh.disabled) return
    overviewRefresh.disabled = true
    overviewRefresh.classList.add('is-spinning')
    void controlRequestJson('/api/mobile-access/lan/control').then(render, error => {
      showConnectionNotice(t('requestFailed', { error: String(error) }), true)
    })
    loadRemote()
    loadAccountStatus(true)
    if (overviewRefreshTimer !== undefined) window.clearTimeout(overviewRefreshTimer)
    overviewRefreshTimer = window.setTimeout(() => {
      overviewRefresh.disabled = false
      overviewRefresh.classList.remove('is-spinning')
      overviewRefreshTimer = undefined
    }, 900)
  })
  const remotePoll = window.setInterval(() => { if (!panel.hidden && !lanView.hidden) loadRemote() }, 2_000)
  // The status pills stay visible on every tab, so remote readiness must keep
  // refreshing even while the user is reading account or diagnostics content.
  const overviewRemotePoll = window.setInterval(() => { if (!panel.hidden && lanView.hidden) loadRemote() }, 5_000)
  const devicePoll = window.setInterval(() => { if (!panel.hidden && !lanView.hidden) loadDevices() }, 6_000)
  const refreshAfterResume = (): void => {
    if (panel.hidden || document.visibilityState === 'hidden') return
    loadRemote()
    if (!lanView.hidden) loadDevices()
  }
  window.addEventListener('focus', refreshAfterResume)
  document.addEventListener('visibilitychange', refreshAfterResume)
  window.setInterval(() => { if (!panel.hidden && !accountView.hidden) loadAccountStatus() }, 15_000)
  const pollWsBlocked = (): void => {
    void controlRequestJson('/api/mobile-access/remote/websocket-paths/blocked').then(blocked => {
      const raw = Array.isArray(blocked.blocked) ? blocked.blocked : []
      wsPathsBlocked = raw.filter((entry): entry is { path: string; attempts: number } =>
        typeof entry === 'object' && entry !== null
        && typeof (entry as { path?: unknown }).path === 'string'
        && typeof (entry as { attempts?: unknown }).attempts === 'number')
      renderWsDot()
      if (!diagnosticsView.hidden) renderWsBlocked(wsPathsBlocked)
    }, () => { /* gateway unreachable; dot keeps its last state */ })
  }
  const wsBlockedPoll = window.setInterval(() => { pollWsBlocked(); if (!panel.hidden) void extensionRecovery.refresh() }, 20_000)
  return { remove: () => { lifecycle.abort(); panelThemeObserver.disconnect(); extensionRecovery.dispose(); window.clearInterval(remotePoll); window.clearInterval(overviewRemotePoll); window.clearInterval(devicePoll); window.clearInterval(wsBlockedPoll); clearAccountPoll(); window.removeEventListener('focus', retryAfterSetup); window.removeEventListener('focus', refreshAfterResume); document.removeEventListener('visibilitychange', retryAfterSetup); document.removeEventListener('visibilitychange', refreshAfterResume); document.removeEventListener('pointerdown', dismiss); root.remove() }, toggle: () => { setOpen(panel.hidden !== false) }, isOpen: () => !panel.hidden }
}

function mobileRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(path, location.href)
  if (target.origin !== location.origin) throw new TypeError('mobile extension requests must stay on the DSH origin')
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('dsh_ma_csrf='))?.slice(12)
    if (csrf !== undefined) headers.set('x-yuyuan-mobile-csrf', csrf)
  }
  return fetch(target, { ...init, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
}

export interface CombinedClientSignal {
  readonly signal: AbortSignal
  readonly cleanup: () => void
}

/** Combine extension and caller abort lifetimes and expose deterministic listener cleanup. */
export function combineClientSignalLifetime(first: AbortSignal, second: AbortSignal): CombinedClientSignal {
  if (first.aborted || second.aborted) {
    const aborted = new AbortController()
    aborted.abort(first.aborted ? first.reason : second.reason)
    return { signal: aborted.signal, cleanup: () => undefined }
  }
  const controller = new AbortController()
  const cleanup = (): void => {
    first.removeEventListener('abort', abortFirst)
    second.removeEventListener('abort', abortSecond)
  }
  const abortFirst = (): void => { cleanup(); controller.abort(first.reason) }
  const abortSecond = (): void => { cleanup(); controller.abort(second.reason) }
  first.addEventListener('abort', abortFirst, { once: true })
  second.addEventListener('abort', abortSecond, { once: true })
  return { signal: controller.signal, cleanup }
}

/** Combine extension and caller abort lifetimes on WebViews without AbortSignal.any. */
export function combineClientSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  return combineClientSignalLifetime(first, second).signal
}

/** Keep a combined request lifetime until a streamed response is consumed or cancelled. */
export function bindClientResponseLifetime(response: Response, cleanup: () => void): Response {
  if (response.body === null) {
    cleanup()
    return response
  }
  const reader = response.body.getReader()
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    cleanup()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          release()
          controller.close()
        } else controller.enqueue(result.value)
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason) } finally { release() }
    },
  })
  try {
    const retained = new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText })
    Object.defineProperties(retained, {
      redirected: { configurable: true, value: response.redirected },
      type: { configurable: true, value: response.type },
      url: { configurable: true, value: response.url },
    })
    return retained
  } catch (error) {
    void reader.cancel(error)
    release()
    throw error
  }
}

/** Dispose an old UI when its replacement Host generation cannot be activated. */
export function failClosedExtensionGenerationReplacement(
  hasActive: boolean,
  activeGeneration: string | undefined,
  replacementGeneration: string | undefined,
  dispose: () => void,
): boolean {
  if (!hasActive || activeGeneration === replacementGeneration) return false
  dispose()
  return true
}

/** Resolve one SDK route and prove its normalized path remains in the current extension namespace. */
export function extensionRouteUrl(id: string, path: string, baseUrl: string): URL {
  const rawPathname = path.split(/[?#]/u, 1)[0] ?? ''
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(id) || !path.startsWith('/') || path.startsWith('//')
    || rawPathname.includes('\\') || rawPathname.includes('\0') || /%(?:2f|5c)/iu.test(rawPathname)) {
    throw new TypeError('extension routes must be relative')
  }
  const origin = new URL(baseUrl).origin
  const prefix = `/mobile-access/extensions/${id}/routes`
  let target: URL
  try { target = new URL(`${prefix}${path}`, origin) } catch { throw new TypeError('extension routes must be relative') }
  let decodedPathname: string
  try { decodedPathname = decodeURIComponent(target.pathname) } catch { throw new TypeError('extension routes must be relative') }
  if (target.origin !== origin || target.hash !== '' || decodedPathname.includes('\\')
    || decodedPathname !== prefix && !decodedPathname.startsWith(`${prefix}/`)) {
    throw new TypeError('extension routes must be relative')
  }
  const relative = decodedPathname.slice(prefix.length)
  if (relative.split('/').some(part => part === '.' || part === '..')) throw new TypeError('extension routes must be relative')
  return target
}

/** Resolve one generation-pinned static asset URL in the current extension namespace. */
export function extensionAssetUrl(id: string, generation: string | undefined, path: string, baseUrl: string): URL {
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(id) || generation !== undefined && !/^[a-f\d]{64}$/u.test(generation)) {
    throw new TypeError('extension asset path is invalid')
  }
  const normalized = path.replaceAll('\\', '/')
  if (normalized.length === 0 || normalized.startsWith('/') || normalized.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new TypeError('extension asset path is invalid')
  }
  const target = new URL(`/mobile-access/extensions/${id}/assets/${normalized.split('/').map(encodeURIComponent).join('/')}`, new URL(baseUrl).origin)
  if (generation !== undefined) target.searchParams.set('generation', generation)
  return target
}

/** Add the immutable Host generation selected for one activated mobile UI. */
export function extensionGenerationHeaders(generation: string | undefined, headers?: HeadersInit): Headers {
  const result = new Headers(headers)
  if (generation !== undefined) result.set('x-dsh-mobile-extension-generation', generation)
  return result
}

/** Build the JSON request used by a mobile extension to invoke a Host action. */
export function extensionActionRequestInit(generation: string | undefined, input: unknown, signal: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: extensionGenerationHeaders(generation, { 'content-type': 'application/json' }),
    body: JSON.stringify(input ?? {}),
    signal,
  }
}

export function registerUniqueDisposable<T extends { readonly dispose: () => void }>(
  entries: Map<string, T>,
  claimedIds: Set<string>,
  id: string,
  mount: () => T,
): () => void {
  if (claimedIds.has(id)) throw new Error(`duplicate lifecycle id: ${id}`)
  claimedIds.add(id)
  let mounted: T
  try { mounted = mount() } catch (error) { claimedIds.delete(id); throw error }
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    mounted.dispose()
  }
  const entry = { ...mounted, dispose } as T
  entries.set(id, entry)
  return () => {
    if (entries.get(id) === entry) { entries.delete(id); claimedIds.delete(id) }
    dispose()
  }
}

/** Dispose resources omitted by a successfully fetched authoritative manifest. */
export function reconcileRemovedExtensions(currentIds: Iterable<string>, seen: ReadonlySet<string>, dispose: (id: string) => void): void {
  for (const id of new Set(currentIds)) if (!seen.has(id)) dispose(id)
}

/** Reconcile managed resources against one validated authoritative id set. */
export function publishAuthoritativeExtensionIds(
  authoritativeIds: Set<string>,
  seen: ReadonlySet<string>,
  managedIdSources: readonly Iterable<string>[],
  dispose: (id: string) => void,
): void {
  const current = new Set(authoritativeIds)
  for (const source of managedIdSources) for (const id of source) current.add(id)
  reconcileRemovedExtensions(current, seen, dispose)
  authoritativeIds.clear()
  for (const id of seen) authoritativeIds.add(id)
}

interface MobileExtensionManifestEntry {
  readonly id: string
  readonly generation?: string
  readonly scriptUrl?: string
  readonly styleUrl?: string
  readonly assetsUrl?: string
}
interface MobileExtensionManifest {
  readonly extensions: readonly MobileExtensionManifestEntry[]
  readonly legacy: { readonly scriptRevision: string; readonly styleRevision: string }
}

function validManifestResourceUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('://')
    && !value.split('/').some(part => part === '..' || part === '.')
}

/** Validate the manifest before treating it as authoritative state. */
export function parseMobileExtensionManifest(payload: unknown): MobileExtensionManifest | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const candidate = payload as { protocol?: unknown; extensions?: unknown; legacy?: unknown }
  if (candidate.protocol !== 1 || !Array.isArray(candidate.extensions) || typeof candidate.legacy !== 'object' || candidate.legacy === null) return undefined
  const legacy = candidate.legacy as { scriptRevision?: unknown; styleRevision?: unknown }
  if (typeof legacy.scriptRevision !== 'string' || typeof legacy.styleRevision !== 'string') return undefined
  const ids = new Set<string>()
  const extensions: MobileExtensionManifestEntry[] = []
  for (const value of candidate.extensions) {
    if (typeof value !== 'object' || value === null) return undefined
    const entry = value as { id?: unknown; generation?: unknown; scriptUrl?: unknown; styleUrl?: unknown; assetsUrl?: unknown }
    if (typeof entry.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(entry.id) || ids.has(entry.id)) return undefined
    if (entry.generation !== undefined && (typeof entry.generation !== 'string' || !/^[a-f\d]{64}$/u.test(entry.generation))) return undefined
    if (entry.scriptUrl !== undefined && !validManifestResourceUrl(entry.scriptUrl)) return undefined
    if (entry.styleUrl !== undefined && !validManifestResourceUrl(entry.styleUrl)) return undefined
    if (entry.assetsUrl !== undefined && !validManifestResourceUrl(entry.assetsUrl)) return undefined
    ids.add(entry.id)
    extensions.push({
      id: entry.id,
      ...(entry.generation === undefined ? {} : { generation: entry.generation }),
      ...(entry.scriptUrl === undefined ? {} : { scriptUrl: entry.scriptUrl }),
      ...(entry.styleUrl === undefined ? {} : { styleUrl: entry.styleUrl }),
      ...(entry.assetsUrl === undefined ? {} : { assetsUrl: entry.assetsUrl }),
    })
  }
  return { extensions, legacy: { scriptRevision: legacy.scriptRevision, styleRevision: legacy.styleRevision } }
}

/** A missing manifest is authoritative before optional legacy resources finish refreshing. */
export async function handleMissingExtensionManifest(
  clearManifestResources: () => void,
  refreshLegacyResources: () => Promise<readonly boolean[]>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false
  clearManifestResources()
  const results = await refreshLegacyResources()
  return !signal.aborted && results.every(Boolean)
}

interface LifecycleSchedulerRuntime {
  readonly document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>
}

export interface LifecycleRefreshController {
  (): void
  refresh(): void
}

function refreshAborted(signal: AbortSignal): boolean { return signal.aborted }

/** Run one coalesced refresh cycle, slowing down when the page is hidden. */
export function startLifecycleRefreshScheduler(
  refresh: (signal: AbortSignal) => void | Promise<void>,
  options: { readonly visibleIntervalMs?: number; readonly hiddenIntervalMs?: number; readonly cycleTimeoutMs?: number } = {},
  runtime: LifecycleSchedulerRuntime = { document, window },
): LifecycleRefreshController {
  const visibleIntervalMs = options.visibleIntervalMs ?? 45_000
  const hiddenIntervalMs = options.hiddenIntervalMs ?? 300_000
  const cycleTimeoutMs = options.cycleTimeoutMs ?? 30_000
  let timer: number | undefined
  let cycleTimer: number | undefined
  let running = false
  let queued = false
  let disposed = false
  let controller: AbortController | undefined
  const clearTimer = (): void => {
    if (timer === undefined) return
    runtime.window.clearTimeout(timer)
    timer = undefined
  }
  const clearCycleTimer = (): void => {
    if (cycleTimer === undefined) return
    runtime.window.clearTimeout(cycleTimer)
    cycleTimer = undefined
  }
  const schedule = (): void => {
    if (disposed) return
    clearTimer()
    const delay = runtime.document.visibilityState === 'hidden' ? hiddenIntervalMs : visibleIntervalMs
    timer = runtime.window.setTimeout(run, delay)
  }
  const run = (): void => {
    if (disposed) return
    clearTimer()
    if (running) { queued = true; return }
    running = true
    const current = new AbortController()
    controller = current
    const refreshPromise = Promise.resolve().then(() => refresh(current.signal))
    const timeoutPromise = new Promise<void>(resolve => {
      cycleTimer = runtime.window.setTimeout(() => {
        cycleTimer = undefined
        current.abort(new DOMException('mobile extension refresh timed out', 'TimeoutError'))
        resolve()
      }, cycleTimeoutMs)
    })
    void Promise.race([refreshPromise, timeoutPromise]).catch(() => { /* Keep the last good resources during reconnects. */ }).finally(() => {
      clearCycleTimer()
      if (controller === current) controller = undefined
      running = false
      if (disposed) return
      if (queued) { queued = false; run() } else schedule()
    })
    void refreshPromise.catch(() => { /* A timed-out refresh may reject after the scheduler has moved on. */ })
  }
  const onVisibilityChange = (): void => {
    if (runtime.document.visibilityState === 'hidden') schedule()
    else run()
  }
  runtime.document.addEventListener('visibilitychange', onVisibilityChange)
  runtime.window.addEventListener('focus', run)
  runtime.window.addEventListener('online', run)
  run()
  const stop = (): void => {
    disposed = true
    queued = false
    controller?.abort()
    controller = undefined
    clearCycleTimer()
    clearTimer()
    runtime.document.removeEventListener('visibilitychange', onVisibilityChange)
    runtime.window.removeEventListener('focus', run)
    runtime.window.removeEventListener('online', run)
  }
  return Object.assign(stop, { refresh: run })
}

interface ExtensionEventRuntime {
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>
  readonly create: (url: string) => Pick<EventSource, 'close' | 'onopen' | 'onerror' | 'addEventListener'>
}

/** Maintain one authenticated same-origin extension event stream with bounded reconnect backoff. */
export function startExtensionChangeStream(
  changed: () => void,
  runtime: ExtensionEventRuntime = {
    window,
    create: url => new EventSource(url, { withCredentials: true }),
  },
  onTaskEvent?: (payload: unknown) => void,
  onDeviceRevoked?: () => void,
  initiallyEnabled = true,
): (() => void) & { setEnabled(enabled: boolean): void } {
  let source: ReturnType<ExtensionEventRuntime['create']> | undefined
  let timer: number | undefined
  let disposed = false
  let enabled = initiallyEnabled
  let retryMs = 1_000
  const clearTimer = (): void => {
    if (timer === undefined) return
    runtime.window.clearTimeout(timer)
    timer = undefined
  }
  const connect = (): void => {
    if (disposed || !enabled || source !== undefined) return
    clearTimer()
    const next = runtime.create('/mobile-access/extensions/events')
    source = next
    const current = (): boolean => !disposed && enabled && source === next
    next.onopen = () => { if (current()) retryMs = 1_000 }
    next.addEventListener('extensions-changed', () => { if (current()) changed() })
    if (onTaskEvent !== undefined) {
      next.addEventListener('task-notify', (message: Event) => {
        if (!current()) return
        const data = (message as MessageEvent).data
        onTaskEvent(data)
      })
    }
    if (onDeviceRevoked !== undefined) {
      next.addEventListener('device-revoked', (message: Event) => {
        if (!current()) return
        const data = (message as MessageEvent).data
        if (isDeviceRevokedPayload(data)) onDeviceRevoked()
      })
    }
    next.onerror = () => {
      if (source !== next) return
      next.close()
      source = undefined
      if (disposed || !enabled) return
      const delay = retryMs
      retryMs = Math.min(30_000, retryMs * 2)
      timer = runtime.window.setTimeout(connect, delay)
    }
  }
  const reconnectNow = (): void => {
    if (disposed || !enabled) return
    source?.close()
    source = undefined
    retryMs = 1_000
    connect()
  }
  runtime.window.addEventListener('online', reconnectNow)
  connect()
  const stop = (): void => {
    disposed = true
    clearTimer()
    source?.close()
    source = undefined
    runtime.window.removeEventListener('online', reconnectNow)
  }
  return Object.assign(stop, { setEnabled(value: boolean): void {
    if (disposed || value === enabled) return
    enabled = value
    if (value) connect()
    else { clearTimer(); source?.close(); source = undefined }
  } })
}

export interface ActivationWork<T> {
  readonly result: Promise<T>
  readonly cancel: () => void
  readonly commit?: (value: T) => void
  readonly dispose: (value: T) => void
}

interface PendingActivation<T> {
  readonly key: object
  readonly generation: number
  readonly controller: AbortController
  readonly cancel: () => void
  readonly completion: Promise<boolean>
}

/** Keep at most one activation in flight per id and commit only its latest generation. */
export class PerIdActivationLifecycle<T> {
  private readonly active = new Map<string, { readonly value: T; readonly dispose: () => void }>()
  private readonly pending = new Map<string, PendingActivation<T>>()
  private readonly generations = new Map<string, number>()
  private disposed = false

  hasActive(id: string): boolean { return this.active.has(id) }
  getActive(id: string): T | undefined { return this.active.get(id)?.value }
  pendingCount(): number { return this.pending.size }

  async activate(
    id: string,
    key: object,
    cycleSignal: AbortSignal | undefined,
    create: (controller: AbortController, generation: number) => ActivationWork<T>,
  ): Promise<boolean> {
    if (this.disposed || cycleSignal?.aborted === true) return false
    const existing = this.pending.get(id)
    if (existing !== undefined) {
      if (existing.key === key && !existing.controller.signal.aborted) return this.waitFor(existing, cycleSignal)
      existing.cancel()
    }
    const generation = (this.generations.get(id) ?? 0) + 1
    this.generations.set(id, generation)
    const controller = new AbortController()
    let work: ActivationWork<T>
    try { work = create(controller, generation) } catch {
      controller.abort(new DOMException('mobile extension activation failed to start', 'AbortError'))
      return false
    }
    let cancelled = false
    let pending = {} as PendingActivation<T>
    const cancel = (): void => {
      if (cancelled) return
      cancelled = true
      if (this.pending.get(id) === pending) this.pending.delete(id)
      if (this.generations.get(id) === generation) this.generations.set(id, generation + 1)
      controller.abort(new DOMException('mobile extension activation cancelled', 'AbortError'))
      work.cancel()
    }
    const completion = Promise.resolve(work.result).then(value => {
      const current = this.pending.get(id)
      const canCommit = !this.disposed && current === pending && current.generation === this.generations.get(id)
        && !controller.signal.aborted
      if (!canCommit) {
        try { work.dispose(value) } catch { /* A stale extension disposer must not break lifecycle cleanup. */ }
        return false
      }
      try { work.commit?.(value) } catch {
        try { work.dispose(value) } catch { /* Keep the previous active extension intact. */ }
        return false
      }
      const previous = this.active.get(id)
      let valueDisposed = false
      const dispose = (): void => {
        if (valueDisposed) return
        valueDisposed = true
        controller.abort(new DOMException('mobile extension deactivated', 'AbortError'))
        try { work.dispose(value) } catch { /* Disposers are isolated per extension. */ }
      }
      this.active.set(id, { value, dispose })
      previous?.dispose()
      return true
    }, () => {
      cancel()
      return false
    }).finally(() => {
      if (this.pending.get(id) === pending) this.pending.delete(id)
    })
    Object.assign(pending, { key, generation, controller, cancel, completion })
    this.pending.set(id, pending)
    return this.waitFor(pending, cycleSignal)
  }

  remove(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    this.active.get(id)?.dispose()
    this.active.delete(id)
    this.pending.get(id)?.cancel()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const current of this.active.values()) current.dispose()
    this.active.clear()
    for (const current of this.pending.values()) current.cancel()
  }

  private waitFor(pending: PendingActivation<T>, signal: AbortSignal | undefined): Promise<boolean> {
    if (signal === undefined) return pending.completion
    if (signal.aborted) { pending.cancel(); return Promise.resolve(false) }
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => { pending.cancel(); finish(false) }
      signal.addEventListener('abort', onAbort, { once: true })
      void pending.completion.then(finish)
    })
  }
}

/** Install authenticated mobile customization refresh, retaining loaded legacy assets through temporary failures. */
export function installCustomAssets(): () => void {
  const reporter = createMobileAssetLoadReporter(selectedMobileControlLocale)
  const customizationOwner = ownsMobileCustomization(document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null, window.__DSH_MOBILE_FRONTEND__)
  const legacyStyle = element('style'); legacyStyle.dataset.plugin = 'dsh-mobile-custom'; document.head.append(legacyStyle)
  const legacyCssState = { etag: '', modified: '' }
  const previous = window.dshMobile
  let legacyMount: MobileExtensionMount | undefined = queuedLegacyMount
  let legacySource = ''
  let legacyRoot: HTMLElement | undefined
  let legacyDispose: (() => void) | undefined
  const definitions = new Map<string, MobileClientDefinition>()
  type ExtensionSurfaceEntry = { readonly dispose: () => void; readonly container: HTMLElement; readonly host: () => HTMLElement }
  type ActiveExtension = { readonly controller: AbortController; readonly surfaces: Map<string, ExtensionSurfaceEntry>; readonly cleanup?: () => void }
  const activations = new PerIdActivationLifecycle<ActiveExtension>()
  const styleNodes = new Map<string, HTMLStyleElement>()
  const styleEtags = new Map<string, string>()
  // Keep the HTTP validator separate from the content digest used to decide
  // whether the script needs evaluating. The Gateway emits quoted ETags while
  // the local digest is an unquoted SHA-256 value.
  const scriptEtags = new Map<string, string>()
  const scriptDigests = new Map<string, string>()
  const activeHostGenerations = new Map<string, string | undefined>()
  const activationKeys = new Map<string, { readonly definition: MobileClientDefinition; readonly generation?: string }>()
  const manifestExtensionIds = new Set<string>()
  const managedDefinitionIds = new Set<string>()
  let manifestEtag = ''
  let disposed = false
  let events: ReturnType<typeof startExtensionChangeStream> | undefined
  const failed = (reason: MobileAssetLoadFailure, signal: AbortSignal): void => {
    if (disposed || signal.aborted) return
    reporter.fail(reason, signal)
    if (reason === 'authentication_required') events?.setEnabled(false)
  }
  const unavailable = (response: Response, signal: AbortSignal, fallback: MobileAssetLoadFailure): void => {
    failed(response.status === 401 || response.status === 403 ? 'authentication_required' : fallback, signal)
    void response.body?.cancel().catch((error: unknown) => {
      // Unread rejected bodies are disposed without replacing the reported HTTP failure.
      void error
    })
  }
  let expectedDefinitionId: string | undefined
  const SURFACE_HOST_STYLES: Readonly<Record<string, string>> = {
    'sidebar-action': 'position:fixed;z-index:1100;top:calc(env(safe-area-inset-top) + 8px);left:8px;display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'header-action': 'position:fixed;z-index:1100;top:calc(env(safe-area-inset-top) + 8px);right:8px;display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'composer-dock': 'position:fixed;z-index:1100;bottom:calc(env(safe-area-inset-bottom) + 8px);left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'settings-section': 'position:fixed;z-index:1100;inset:auto 8px calc(env(safe-area-inset-bottom) + 72px) 8px;max-height:40vh;overflow:auto;pointer-events:none',
  }
  const surfaceHost = (placement: string): HTMLElement | undefined => {
    const existing = document.querySelector<HTMLElement>(`[data-dsh-mobile-surface-host="${placement}"]`)
    if (existing !== null) return existing
    const style = SURFACE_HOST_STYLES[placement]
    if (style === undefined) return undefined
    const host = element('div'); host.dataset.dshMobileSurfaceHost = placement; host.style.cssText = style
    document.body.append(host); return host
  }
  const shellLayer = (): HTMLElement => {
    const existing = document.querySelector<HTMLElement>('[data-dsh-mobile-extension-layer]')
    if (existing !== null) return existing
    const layer = element('div'); layer.dataset.dshMobileExtensionLayer = 'true'; layer.style.cssText = 'position:fixed;inset:0;z-index:1200;pointer-events:none;overflow:hidden'
    document.body.append(layer); return layer
  }
  const toast = (message: string): void => {
    const node = element('div'); node.textContent = message; node.style.cssText = 'position:absolute;top:16px;left:50%;transform:translateX(-50%);padding:9px 14px;border-radius:999px;background:#1f2937;color:white;font:14px system-ui;pointer-events:auto;box-shadow:0 8px 24px #0003'
    shellLayer().append(node); window.setTimeout(() => node.remove(), 2600)
  }
  const stopNativeBack = installMobileNativeBack(window, document, () => { toast(mobileBackBlockedMessage(selectedMobileControlLocale())) })
  if (!customizationOwner) {
    reporter.fail('gateway_required')
    return () => {
      disposed = true
      reporter.dispose()
      stopNativeBack()
      legacyStyle.remove()
      document.querySelector('[data-dsh-mobile-extension-layer]')?.remove()
    }
  }
  const materializeNativeFile = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null || !('base64' in value) || !('name' in value)) return value
    const candidate = value as { base64?: unknown; name?: unknown; type?: unknown }
    if (typeof candidate.base64 !== 'string' || typeof candidate.name !== 'string') return value
    try {
      const encoded = atob(candidate.base64)
      const bytes = Uint8Array.from(encoded, character => character.charCodeAt(0))
      return new File([bytes], candidate.name, { type: typeof candidate.type === 'string' ? candidate.type : 'application/octet-stream' })
    } catch {
      return value
    }
  }
  const invokeNative = async (action: string, input: unknown, signal: AbortSignal): Promise<unknown> => {
    const abortReason = (): unknown => signal.reason ?? new DOMException('mobile extension disposed', 'AbortError')
    if (signal.aborted) throw abortReason()
    const bridge = window.__DSH_MOBILE_NATIVE__
    if (bridge !== undefined) {
      return invokeBoundNativeCapability(bridge, () => window.__DSH_MOBILE_NATIVE__, action, input, signal).then(materializeNativeFile)
    }
    if (action === 'share' && typeof navigator.share === 'function') { await navigator.share((input ?? {}) as ShareData); return { ok: true } }
    if (action === 'clipboard.read' && navigator.clipboard !== undefined) return { text: await navigator.clipboard.readText() }
    if (action === 'clipboard.write' && navigator.clipboard !== undefined) { await navigator.clipboard.writeText(typeof input === 'object' && input !== null && 'text' in input ? String((input as { text: unknown }).text) : ''); return { ok: true } }
    if (action === 'files.pick' || action === 'camera.capture') {
      return pickBrowserFiles({ signal, accept: action === 'camera.capture' ? 'image/*' : '*/*',
        ...(action === 'camera.capture' ? { capture: 'environment' } : {}), abortReason }).then(files => files?.[0])
    }
    throw new Error('native capability is unavailable')
  }
  const makeApi = (id: string, hostGeneration: string | undefined, controller: AbortController, surfaces: Map<string, ExtensionSurfaceEntry>, surfaceIds: Set<string>): MobileClientApi => {
    const ensureCurrent = (): void => { if (controller.signal.aborted) throw controller.signal.reason }
    const requestSignal = (signal?: AbortSignal | null): CombinedClientSignal => signal === undefined || signal === null
      ? { signal: controller.signal, cleanup: () => undefined }
      : combineClientSignalLifetime(controller.signal, signal)
    const mountSurface = (surface: MobileSurface): (() => void) => {
      ensureCurrent()
      if (!/^[a-z][a-z0-9-]{0,63}$/u.test(surface.id) || surface.label.length > 120) throw new Error('invalid mobile surface')
      return registerUniqueDisposable(surfaces, surfaceIds, surface.id, () => {
        const container = element('section'); container.dataset.dshMobileSurface = surface.id; container.dataset.dshMobileSurfacePlacement = surface.placement; container.hidden = surface.placement === 'page' || surface.placement === 'overlay'; container.style.cssText = surface.placement === 'page' || surface.placement === 'overlay' ? 'position:absolute;inset:0;overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);padding:16px;pointer-events:auto' : 'pointer-events:auto'
        const host = (): HTMLElement => surface.placement === 'page' || surface.placement === 'overlay' ? shellLayer() : surfaceHost(surface.placement) ?? shellLayer()
        const mounted = surface.mount(container)
        const dispose = (): void => { try { if (typeof mounted === 'function') mounted() } finally { container.remove() } }
        return { dispose, container, host }
      })
    }
    return {
      host: {
        invoke: (action: string, input: unknown) => {
          ensureCurrent()
          return mobileRequest(`/mobile-access/extensions/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, extensionActionRequestInit(hostGeneration, input, controller.signal)).then(async response => { const value = await response.json() as unknown; if (!response.ok) throw new Error(typeof value === 'object' && value !== null && 'error' in value ? String((value as { error: unknown }).error) : `HTTP ${String(response.status)}`); return value })
        },
        fetch: (path: string, init?: RequestInit) => {
          ensureCurrent()
          const target = extensionRouteUrl(id, path, location.href)
          const headers = extensionGenerationHeaders(hostGeneration, init?.headers)
          const lifetime = requestSignal(init?.signal)
          return mobileRequest(target.href, { ...init, headers, signal: lifetime.signal }).then(
            response => bindClientResponseLifetime(response, lifetime.cleanup),
            error => { lifetime.cleanup(); throw error },
          )
        },
        assetUrl: path => { ensureCurrent(); return extensionAssetUrl(id, hostGeneration, path, location.href).href },
      },
      ui: {
        registerSurface: mountSurface,
        open: surfaceId => { ensureCurrent(); const entry = surfaces.get(surfaceId); if (entry !== undefined) setMobileSurfaceOpen(entry.container, true) },
        close: surfaceId => { ensureCurrent(); const entry = surfaces.get(surfaceId); if (entry !== undefined) setMobileSurfaceOpen(entry.container, false) },
        toast: message => { ensureCurrent(); toast(message) },
      },
      native: {
        capabilities: async () => { ensureCurrent(); const bridge = window.__DSH_MOBILE_NATIVE__; return bridge === undefined ? ['files.pick', 'camera.capture', 'share', 'clipboard.read', 'clipboard.write'] : bridge.capabilities() },
        invoke: (action, input) => invokeNative(action, input, controller.signal),
      },
      signal: controller.signal, document, window,
    }
  }
  const activateDefinition = (definition: MobileClientDefinition, cycleSignal?: AbortSignal, commitGeneration?: () => void, hostGeneration?: string): Promise<boolean> => {
    const previousKey = activationKeys.get(definition.id)
    const key = previousKey?.definition === definition && previousKey.generation === hostGeneration
      ? previousKey
      : { definition, ...(hostGeneration === undefined ? {} : { generation: hostGeneration }) }
    activationKeys.set(definition.id, key)
    return activations.activate(
    definition.id,
    key,
    cycleSignal,
    controller => {
      const surfaces = new Map<string, ExtensionSurfaceEntry>()
      const surfaceIds = new Set<string>()
      let pendingDisposed = false
      const disposePending = (): void => {
        if (pendingDisposed) return
        pendingDisposed = true
        for (const surface of surfaces.values()) {
          try { surface.dispose() } catch { /* Dispose every staged surface independently. */ }
        }
        surfaces.clear()
        surfaceIds.clear()
      }
      const result = Promise.resolve().then(() => definition.activate(makeApi(definition.id, hostGeneration, controller, surfaces, surfaceIds))).then(cleanup => ({
        controller,
        surfaces,
        ...(typeof cleanup === 'function' ? { cleanup } : {}),
      }))
      return {
        result,
        cancel: disposePending,
        commit: value => {
          if (definitions.get(definition.id) !== definition || controller.signal.aborted) throw new Error('stale mobile extension activation')
          for (const surface of value.surfaces.values()) surface.host().append(surface.container)
          activeHostGenerations.set(definition.id, hostGeneration)
          commitGeneration?.()
        },
        dispose: value => {
          controller.abort(new DOMException('mobile extension disposed', 'AbortError'))
          try { value.cleanup?.() } finally { disposePending() }
        },
      }
    },
    )
  }
  const define = (definition: MobileClientDefinition): void => {
    if (disposed || definition.apiVersion !== 1 || !/^[a-z][a-z0-9-]{0,63}$/u.test(definition.id) || typeof definition.activate !== 'function') return
    if (expectedDefinitionId !== undefined && definition.id !== expectedDefinitionId) return
    definitions.set(definition.id, definition)
    if (started && expectedDefinitionId === undefined) void activateDefinition(definition)
  }
  let started = false
  window.dshMobile = Object.freeze({ register: mount => { legacyMount = mount }, define })
  for (const definition of queuedDefinitions.splice(0)) define(definition)
  let legacyJsEtag = ''
  let legacyJsModified = ''
  const refreshLegacy = async (signal: AbortSignal): Promise<boolean> => {
    const previousMount = legacyMount
    let pendingRoot: HTMLElement | undefined
    try {
      const headers: Record<string, string> = {}
      if (legacyJsEtag !== '') headers['if-none-match'] = legacyJsEtag
      if (legacyJsModified !== '') headers['if-modified-since'] = legacyJsModified
      const response = await fetch('/mobile-access/custom.js', { credentials: 'same-origin', cache: 'no-store', headers, signal })
      if (response.status === 304) return true
      if (!response.ok) { unavailable(response, signal, 'resource_unavailable'); return false }
      const nextEtag = response.headers.get('etag') ?? ''
      const nextModified = response.headers.get('last-modified') ?? ''
      const next = await readMobileAssetText(response, signal, LEGACY_CUSTOM_ASSET_LIMIT)
      if (refreshAborted(signal)) return false
      if (next === legacySource) { legacyJsEtag = nextEtag; legacyJsModified = nextModified; return true }
      legacyMount = undefined
      const script = element('script'); script.textContent = `${next}\n//# sourceURL=dsh-mobile-custom.js`; document.head.append(script); script.remove()
      if (refreshAborted(signal)) { legacyMount = previousMount; return false }
      const mount = legacyMount as MobileExtensionMount | undefined
      if (mount === undefined) {
        legacyDispose?.(); legacyDispose = undefined
        legacyRoot?.remove(); legacyRoot = undefined
        legacySource = next; legacyJsEtag = nextEtag; legacyJsModified = nextModified
        return true
      }
      const nextRoot = element('div'); pendingRoot = nextRoot; nextRoot.dataset.dshMobileExtension = 'true'; document.body.append(nextRoot)
      const nextDispose = mount({ document, request: mobileRequest, root: nextRoot, window })
      if (refreshAborted(signal)) { if (typeof nextDispose === 'function') nextDispose(); pendingRoot.remove(); pendingRoot = undefined; legacyMount = previousMount; return false }
      legacyDispose?.(); legacyRoot?.remove(); legacyRoot = nextRoot; pendingRoot = undefined; legacyDispose = typeof nextDispose === 'function' ? nextDispose : undefined; legacySource = next
      legacyJsEtag = nextEtag; legacyJsModified = nextModified
      return true
    } catch { pendingRoot?.remove(); legacyMount = previousMount; failed('resource_unavailable', signal); return false }
  }
  let legacyScriptRevision = ''
  let legacyStyleRevision = ''
  const disposeManifestExtension = (id: string): void => {
    activations.remove(id)
    styleNodes.get(id)?.remove(); styleNodes.delete(id); styleEtags.delete(id); scriptEtags.delete(id); scriptDigests.delete(id); activeHostGenerations.delete(id); activationKeys.delete(id)
    if (managedDefinitionIds.delete(id)) definitions.delete(id)
  }
  const managedManifestIdSources = (): readonly Iterable<string>[] => [styleNodes.keys(), styleEtags.keys(), scriptEtags.keys(), scriptDigests.keys(), managedDefinitionIds]
  const clearManifestExtensions = (): void => {
    publishAuthoritativeExtensionIds(manifestExtensionIds, new Set(), managedManifestIdSources(), disposeManifestExtension)
    manifestEtag = ''
  }
  const refreshExtensions = async (signal: AbortSignal): Promise<boolean> => {
    try {
      const headers: Record<string, string> = {}
      if (manifestEtag !== '') headers['if-none-match'] = manifestEtag
      const response = await fetch('/mobile-access/extensions/manifest', { credentials: 'same-origin', cache: 'no-store', headers, signal })
      if (disposed || signal.aborted) {
        void response.body?.cancel().catch((error: unknown) => {
          // A withdrawn refresh must not apply a response or replace its cancellation with cleanup failure.
          void error
        })
        return false
      }
      if (response.status === 404) {
        unavailable(response, signal, 'manifest_unavailable')
        legacyScriptRevision = ''
        legacyStyleRevision = ''
        const legacyLoaded = await handleMissingExtensionManifest(
          clearManifestExtensions,
          () => Promise.all([refreshLegacy(signal), refreshCssLegacy(legacyStyle, signal, legacyCssState, unavailable)]),
          signal,
        )
        if (!legacyLoaded) failed('resource_unavailable', signal)
        return false
      }
      if (response.status === 304) { if (!signal.aborted) events?.setEnabled(true); return true }
      if (!response.ok) { unavailable(response, signal, 'manifest_unavailable'); return false }
      const nextManifestEtag = response.headers.get('etag') ?? ''
      const manifestSource = await readMobileAssetText(response, signal, undefined)
      let payload: ReturnType<typeof parseMobileExtensionManifest>
      try { payload = parseMobileExtensionManifest(JSON.parse(manifestSource)) }
      catch { failed('manifest_invalid', signal); return false }
      if (refreshAborted(signal)) return false
      if (payload === undefined) { failed('manifest_invalid', signal); return false }
      events?.setEnabled(true)
      const entries = payload.extensions
      const seen = new Set(entries.map(entry => entry.id))
      const scriptRevision = payload.legacy.scriptRevision
      const styleRevision = payload.legacy.styleRevision
      let refreshComplete = true
      if (scriptRevision === '' || scriptRevision !== legacyScriptRevision) {
        if (await refreshLegacy(signal)) legacyScriptRevision = scriptRevision
        else refreshComplete = false
      }
      if (styleRevision === '' || styleRevision !== legacyStyleRevision) {
        if (await refreshCssLegacy(legacyStyle, signal, legacyCssState, unavailable)) legacyStyleRevision = styleRevision
        else { failed('resource_unavailable', signal); refreshComplete = false }
      }
      const commitStyle = (id: string, change: 'retain' | 'remove' | 'replace', css?: string, etag?: string): void => {
        if (change === 'retain') return
        const oldStyle = styleNodes.get(id)
        if (change === 'remove') {
          oldStyle?.remove()
          styleNodes.delete(id)
          styleEtags.delete(id)
          return
        }
        if (oldStyle?.textContent !== css) {
          const node = element('style'); node.dataset.dshMobileExtensionStyle = id; node.textContent = css ?? ''; document.head.append(node); styleNodes.set(id, node); oldStyle?.remove()
        }
        if (etag !== undefined && etag !== '') styleEtags.set(id, etag)
      }
      for (const entry of entries) {
        const hadActiveGeneration = activations.hasActive(entry.id)
        const previousHostGeneration = activeHostGenerations.get(entry.id)
        let previousDefinition: MobileClientDefinition | undefined
        let evaluatedDefinition = false
        try {
          let styleChange: 'retain' | 'remove' | 'replace' = entry.styleUrl === undefined ? 'remove' : 'retain'
          let pendingCss: string | undefined
          let pendingStyleEtag: string | undefined
          const cssUrl = typeof entry.styleUrl === 'string' ? entry.styleUrl : undefined
          if (cssUrl !== undefined) {
            const cssHeaders: Record<string, string> = {}
            const storedEtag = styleEtags.get(entry.id)
            if (storedEtag !== undefined) cssHeaders['if-none-match'] = storedEtag
            const cssResponse = await fetch(cssUrl, { credentials: 'same-origin', cache: 'no-store', headers: cssHeaders, signal })
            if (cssResponse.status !== 304) {
              if (!cssResponse.ok) { unavailable(cssResponse, signal, 'resource_unavailable'); throw new Error('mobile extension style failed to load') }
              pendingStyleEtag = cssResponse.headers.get('etag') ?? undefined
              pendingCss = await readMobileAssetText(cssResponse, signal, EXTENSION_LIMITS.css)
              styleChange = 'replace'
              if (refreshAborted(signal)) return false
            }
          }

          const scriptUrl = typeof entry.scriptUrl === 'string' ? entry.scriptUrl : undefined
          if (scriptUrl === undefined) {
            if (refreshAborted(signal)) return false
            commitStyle(entry.id, styleChange, pendingCss, pendingStyleEtag)
            activations.remove(entry.id)
            activeHostGenerations.delete(entry.id)
            scriptEtags.delete(entry.id)
            scriptDigests.delete(entry.id)
            if (managedDefinitionIds.delete(entry.id)) definitions.delete(entry.id)
          } else {
            const scriptHeaders: Record<string, string> = {}
            const storedEtag = scriptEtags.get(entry.id)
            if (storedEtag !== undefined) scriptHeaders['if-none-match'] = storedEtag
            const scriptResponse = await fetch(scriptUrl, { credentials: 'same-origin', cache: 'no-store', headers: scriptHeaders, signal })
            let nextDigest: string | undefined
            let nextEtag: string | undefined
            if (scriptResponse.status !== 304) {
              if (!scriptResponse.ok) { unavailable(scriptResponse, signal, 'resource_unavailable'); throw new Error('mobile extension script failed to load') }
              nextEtag = scriptResponse.headers.get('etag') ?? undefined
              const source = await readMobileAssetText(scriptResponse, signal, EXTENSION_LIMITS.script)
              if (refreshAborted(signal)) return false
              const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
              if (refreshAborted(signal)) return false
              const key = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
              if (scriptDigests.get(entry.id) !== key) {
                previousDefinition = definitions.get(entry.id)
                try {
                  expectedDefinitionId = entry.id
                  try {
                    const script = element('script'); script.textContent = `${source}\n//# sourceURL=dsh-mobile-extension-${entry.id}.js`; document.head.append(script); script.remove()
                  } finally { expectedDefinitionId = undefined }
                  const nextDefinition = definitions.get(entry.id)
                  if (nextDefinition === undefined || nextDefinition === previousDefinition) throw new Error('mobile extension did not define its manifest id')
                  evaluatedDefinition = true
                  nextDigest = key
                } catch (error) {
                  if (previousDefinition === undefined) definitions.delete(entry.id)
                  else definitions.set(entry.id, previousDefinition)
                  throw error
                }
              }
            }
            const definition = definitions.get(entry.id)
            const commitGeneration = (): void => { commitStyle(entry.id, styleChange, pendingCss, pendingStyleEtag) }
            if (definition === undefined) throw new Error('mobile extension definition is unavailable')
            if (evaluatedDefinition || !activations.hasActive(entry.id) || activeHostGenerations.get(entry.id) !== entry.generation) {
              if (!await activateDefinition(definition, signal, commitGeneration, entry.generation)) throw new Error('mobile extension activation failed')
            } else {
              if (refreshAborted(signal)) return false
              commitGeneration()
            }
            managedDefinitionIds.add(entry.id)
            if (nextDigest !== undefined) scriptDigests.set(entry.id, nextDigest)
            // A 304 has no new representation metadata to commit. Keep the
            // validator that produced it; only a fresh 200 may replace or
            // clear the stored HTTP ETag.
            if (scriptResponse.status !== 304) {
              if (nextEtag === undefined || nextEtag === '') scriptEtags.delete(entry.id)
              else scriptEtags.set(entry.id, nextEtag)
            }
          }
        } catch {
          if (evaluatedDefinition) {
            if (previousDefinition === undefined) definitions.delete(entry.id)
            else definitions.set(entry.id, previousDefinition)
          }
          failClosedExtensionGenerationReplacement(
            hadActiveGeneration,
            previousHostGeneration,
            entry.generation,
            () => { disposeManifestExtension(entry.id) },
          )
          failed('resource_unavailable', signal)
          refreshComplete = false
        }
      }
      if (refreshAborted(signal)) return false
      if (refreshComplete) {
        publishAuthoritativeExtensionIds(manifestExtensionIds, seen, managedManifestIdSources(), disposeManifestExtension)
        manifestEtag = nextManifestEtag
      } else manifestEtag = ''
      return refreshComplete
    } catch { failed('refresh_failed', signal); return false }
  }
  started = true
  for (const definition of definitions.values()) void activateDefinition(definition)
  const stopRefresh = startLifecycleRefreshScheduler(async signal => {
    if (await refreshExtensions(signal) && !disposed && !signal.aborted) {
      reporter.recover(signal)
      events?.setEnabled(true)
    }
  })
  const stopEvents = startExtensionChangeStream(
    () => { stopRefresh.refresh() },
    undefined,
    payload => {
      // Host-pushed task completion: exact, no guessing. Each completed turn
      // keeps its own notification, and generic text avoids attributing a
      // background task to whichever session happens to be open on the phone.
      if (document.hidden !== true) return
      const parsed = parseTaskNotifyPayload(payload)
      if (parsed === undefined) return
      const language = resolveNativeMobileLanguage(
        document.documentElement.lang,
        navigator.languages.length > 0 ? [...navigator.languages] : [navigator.language],
      )
      const label = (italian: string, english: string, chinese: string): string =>
        language === 'it' ? italian : language === 'zh' ? chinese : english
      fireTaskNotifyEvent({
        kind: 'done',
        title: label('Attività completata', 'Task finished', '任务已完成'),
        body: label('Il tuo task DSH è terminato', 'Your DSH task finished', '你的 DSH 任务已完成'),
        tag: taskCompletionTag(parsed.sessionId, parsed.turn),
      })
    },
    () => { fireDeviceRevoked() },
    false,
  )
  events = stopEvents
  return () => { disposed = true; reporter.dispose(); stopNativeBack(); stopEvents(); stopRefresh(); started = false; legacyDispose?.(); legacyDispose = undefined; legacyRoot?.remove(); legacyRoot = undefined; legacyStyle.remove(); activations.dispose(); for (const node of styleNodes.values()) node.remove(); styleNodes.clear(); const layer = document.querySelector('[data-dsh-mobile-extension-layer]'); layer?.remove(); for (const host of document.querySelectorAll('[data-dsh-mobile-surface-host]')) host.remove(); if (previous === undefined) delete window.dshMobile; else window.dshMobile = previous }
}

interface LegacyCssState { etag: string; modified: string }
async function refreshCssLegacy(style: HTMLStyleElement, signal: AbortSignal, state: LegacyCssState, unavailable: (response: Response, signal: AbortSignal, reason: MobileAssetLoadFailure) => void): Promise<boolean> {
  try {
    const headers: Record<string, string> = {}
    if (state.etag !== '') headers['if-none-match'] = state.etag
    if (state.modified !== '') headers['if-modified-since'] = state.modified
    let response = await fetch('/mobile-access/custom.css', { credentials: 'same-origin', cache: 'no-store', headers, signal })
    if (response.status === 304 && style.textContent === '') {
      state.etag = ''
      state.modified = ''
      response = await fetch('/mobile-access/custom.css', { credentials: 'same-origin', cache: 'no-store', signal })
    }
    if (response.status === 304) return true
    if (response.ok) {
      const nextEtag = response.headers.get('etag') ?? ''
      const nextModified = response.headers.get('last-modified') ?? ''
      const css = await readMobileAssetText(response, signal, LEGACY_CUSTOM_ASSET_LIMIT)
      if (refreshAborted(signal)) return false
      style.textContent = css
      state.etag = nextEtag
      state.modified = nextModified
      return true
    }
    unavailable(response, signal, 'resource_unavailable')
    return false
  } catch { return false }
}

/** Theme-aware desktop Mobile Access panel styles. */
export const CONTROL_STYLES = `
.dsh-mobile-control{position:fixed;z-index:1000;left:16px;bottom:112px;font:14px/1.45 system-ui;color:var(--dsw-alias-label-primary,#16181d)}
.dsh-mobile-control__panel{box-sizing:border-box;width:min(380px,calc(100vw - 32px));max-height:calc(100vh - 140px);overflow-y:auto;padding:16px;border:1px solid var(--dsw-alias-border-l2,#e1e5eb);border-radius:18px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 18px 50px rgb(15 23 42 / 18%)}
.dsh-mobile-control__header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}.dsh-mobile-control__panel h2{margin:0;font-size:17px;line-height:24px}.dsh-mobile-control__header-actions{display:flex;align-items:center;gap:2px}.dsh-mobile-control__update-plugin,.dsh-mobile-control__diagnostic-entry,.dsh-mobile-control__close{display:inline-flex;align-items:center;justify-content:center;min-width:44px;height:44px;padding:0;border:0;border-radius:10px;background:transparent;color:inherit;cursor:pointer}.dsh-mobile-control__update-plugin,.dsh-mobile-control__diagnostic-entry{padding:0 8px;color:var(--dsw-alias-label-primary-bluish,#2563eb);font:650 12px/1 system-ui;white-space:nowrap}.dsh-mobile-control__update-plugin[hidden]{display:none}.dsh-mobile-control__update-plugin:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__close{font-size:24px;line-height:1}.dsh-mobile-control__update-plugin:hover:not(:disabled),.dsh-mobile-control__diagnostic-entry:hover,.dsh-mobile-control__close:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}
.dsh-mobile-control__release-notice{margin:-2px 0 10px;padding:8px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#eff6ff);color:var(--dsw-alias-label-primary,#1d4ed8);font-size:11px;line-height:1.45}.dsh-mobile-control__release-notice.is-error{color:var(--dsw-alias-label-primary,#dc2626);border-left:3px solid var(--dsw-alias-state-error-primary,#dc2626)}.dsh-mobile-control__release-notice[hidden]{display:none}.dsh-mobile-control__update-card{margin:0 0 10px;padding:11px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__update-card[hidden]{display:none}.dsh-mobile-control__update-card-title{margin:0 0 7px;color:var(--dsw-alias-label-primary,#16181d);font:650 13px/1.4 system-ui}.dsh-mobile-control__update-notes{display:block;box-sizing:border-box;max-height:150px;overflow-y:auto;margin:0 0 8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#e1e5eb);border-radius:9px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-secondary,#475569);white-space:pre-wrap;word-break:break-word;font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.dsh-mobile-control__update-notes[hidden]{display:none}.dsh-mobile-control__update-notice{margin:0 0 9px;padding:7px 9px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary,#fff4d6);color:var(--dsw-alias-state-warn-label,#92400e);font-size:11px;line-height:1.5}.dsh-mobile-control__update-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}.dsh-mobile-control__update-actions .dsh-mobile-control__primary,.dsh-mobile-control__update-actions .dsh-mobile-control__secondary{min-height:36px;padding:0 12px}.dsh-mobile-control__app-download{display:flex;align-items:center;justify-content:space-between;box-sizing:border-box;min-height:44px;margin:0 0 10px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:11px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);color:var(--dsw-alias-label-primary,#16181d);font:600 12px/1.3 system-ui;text-decoration:none}.dsh-mobile-control__app-download[hidden]{display:none}.dsh-mobile-control__app-download::after{color:var(--dsw-alias-label-primary-bluish,#2563eb);font-size:14px;content:"↗"}.dsh-mobile-control__app-download:hover{border-color:#9fb9e8;background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-layer-2,#f5f8ff));color:var(--dsw-alias-label-primary,#1d4ed8)}
.dsh-mobile-control__switcher{display:grid;grid-template-columns:repeat(2,1fr);gap:4px;margin:0 0 14px;padding:4px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#f3f5f8)}.dsh-mobile-control__switcher[hidden]{display:none}.dsh-mobile-control__tab{min-height:36px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary,#606873);font:600 13px/1 system-ui;cursor:pointer}.dsh-mobile-control__tab.is-active{background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);box-shadow:0 1px 3px rgb(15 23 42 / 10%)}.dsh-mobile-control__view[hidden]{display:none}.dsh-mobile-control__intro{margin:0 0 12px;color:var(--dsw-alias-label-secondary,#606873);font-size:12px;line-height:1.55}.dsh-mobile-control__http-frame-warning{box-sizing:border-box;margin:-4px 0 12px;padding:8px 10px;border:1px solid #d6a83f;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#fff7df);color:var(--dsw-alias-label-primary,#694b00);font-size:11px;line-height:1.5;overflow-wrap:anywhere}.dsh-mobile-control__http-frame-warning[hidden]{display:none}.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions button[hidden]{display:none}
.dsh-mobile-control__provider-section{position:relative;margin:0 0 14px}.dsh-mobile-control__section-title{margin:0 0 8px;color:var(--dsw-alias-label-primary,#16181d);font:650 13px/1.4 system-ui}.dsh-mobile-control__provider-section>.dsh-mobile-control__section-title{padding-right:42px}.dsh-mobile-control__provider-choices{display:grid;grid-template-columns:1fr;gap:8px}.dsh-mobile-control__provider{display:flex;min-width:0;flex-direction:column;gap:6px;min-height:94px;padding:10px 11px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);text-align:left;cursor:pointer;touch-action:manipulation;transition:border-color 160ms ease,background-color 160ms ease,box-shadow 160ms ease}.dsh-mobile-control__provider:hover{border-color:#6f96db;background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-layer-1,#f8fbff))}.dsh-mobile-control__provider.is-selected{border-color:var(--dsw-alias-label-primary-bluish,#2563eb);background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-bg-layer-1,#f5f8ff));box-shadow:0 0 0 1px var(--dsw-alias-label-primary-bluish,#2563eb) inset}.dsh-mobile-control__provider:disabled{cursor:wait;opacity:.62}.dsh-mobile-control__provider-top{display:flex;min-width:0;align-items:flex-start;justify-content:space-between;gap:5px}.dsh-mobile-control__provider-top strong{min-width:0;font-size:12px;line-height:1.3}.dsh-mobile-control__provider-badge{flex:none;padding:2px 5px;border-radius:999px;background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary,#1d4ed8);font:650 11px/1.25 system-ui}.dsh-mobile-control__provider-badge.is-cpolar{background:var(--dsw-alias-state-success-tertiary,#eaf8f2);color:var(--dsw-alias-label-primary,#087454)}.dsh-mobile-control__provider-description{color:var(--dsw-alias-label-secondary,#606873);font-size:12px;line-height:1.45}.dsh-mobile-control__provider-info{position:absolute;z-index:5;top:-13px;right:-8px}.dsh-mobile-control__provider-info-button{display:flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary,#475569);cursor:pointer;touch-action:manipulation}.dsh-mobile-control__provider-info-button:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f5f9);color:var(--dsw-alias-label-primary-bluish,#2563eb)}.dsh-mobile-control__provider-info-glyph{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:18px;height:18px;border:1.5px solid currentColor;border-radius:50%;font:700 12px/1 system-ui}.dsh-mobile-control__provider-info-popover{position:absolute;z-index:6;top:38px;right:4px;box-sizing:border-box;width:min(292px,calc(100vw - 72px));padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 10px 28px rgb(15 23 42 / 16%)}.dsh-mobile-control__provider-info-popover[hidden]{display:none}.dsh-mobile-control__provider-info-popover strong,.dsh-mobile-control__provider-info-popover span{display:block}.dsh-mobile-control__provider-info-popover strong{margin-bottom:3px;font-size:12px}.dsh-mobile-control__provider-info-popover span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.55}
.dsh-mobile-control__self-hosted{margin:8px 0 0;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__self-hosted-summary{display:flex;box-sizing:border-box;min-height:48px;align-items:center;justify-content:space-between;gap:10px;padding:8px 11px;cursor:pointer;list-style-position:inside}.dsh-mobile-control__self-hosted-summary>span:first-child{display:flex;min-width:0;flex-direction:column;gap:1px}.dsh-mobile-control__self-hosted-summary strong{font-size:11px}.dsh-mobile-control__self-hosted-summary span span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.35}.dsh-mobile-control__provider-badge.is-frp{background:var(--dsw-alias-bg-layer-1,#eef0f3);color:var(--dsw-alias-label-secondary,#475569)}.dsh-mobile-control__self-hosted-body{padding:0 8px 8px}.dsh-mobile-control__provider.is-frp{width:100%;min-height:64px;background:var(--dsw-alias-bg-layer-2,#fff)}
/* The cloudflared setup section deliberately reuses this card, so
   .dsh-mobile-control__cloudflared-setup is a DOM hook for targeting rather than a
   style rule of its own. */
.dsh-mobile-control__cpolar-setup{margin:0 0 12px;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__cpolar-setup[hidden],.dsh-mobile-control__cpolar-account[hidden],.dsh-mobile-control__details[hidden],.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions[hidden],.dsh-mobile-control__danger[hidden]{display:none}.dsh-mobile-control__component-status,.dsh-mobile-control__component-note{margin:0 0 10px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.55}.dsh-mobile-control__cpolar-setup>.dsh-mobile-control__primary{width:100%;min-height:44px;padding:9px 12px;border-radius:10px;font:600 12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__cpolar-account{margin-top:10px}.dsh-mobile-control__link-row{display:flex;flex-wrap:wrap;gap:6px 12px;margin:0 0 10px}.dsh-mobile-control__text-link{color:var(--dsw-alias-label-primary-bluish,#2563eb);font-size:11px;text-decoration:none}.dsh-mobile-control__text-link:hover{text-decoration:underline}.dsh-mobile-control__token-label{display:flex;flex-direction:column;gap:5px;margin:0 0 8px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px}.dsh-mobile-control__token{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,#fff));color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}.dsh-mobile-control__cpolar-connect{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:100%;min-height:44px;padding:10px 14px;border-radius:12px;font:650 13px/1.2 system-ui;cursor:pointer;transition:background-color 160ms ease,border-color 160ms ease,opacity 160ms ease}.dsh-mobile-control__cpolar-connect:hover:not(:disabled){border-color:#1d4ed8;background:#1d4ed8}.dsh-mobile-control__cpolar-connect:active:not(:disabled){border-color:#1e40af;background:#1e40af}.dsh-mobile-control__cpolar-connect:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__details{margin:10px 0 0;border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb);padding-top:9px}.dsh-mobile-control__details>summary{min-height:36px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:30px;cursor:pointer}.dsh-mobile-control__details-body{display:flex;flex-wrap:wrap;align-items:center;gap:7px 12px;padding:4px 0}.dsh-mobile-control__details-body p{flex:1 0 100%;margin:0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__storage{display:block;flex:1 0 100%;max-width:100%;overflow:hidden;padding:7px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-secondary,#475569);font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__danger{flex:1 0 100%;min-height:44px;margin-top:3px;padding:7px 10px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary,#dc2626);font:12px/1.3 system-ui;cursor:pointer}
.dsh-mobile-control__danger:hover:not(:disabled),.dsh-mobile-control__device-revoke:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgb(220 38 38 / 8%))}
.dsh-mobile-control__frp-setup{margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__frp-setup[hidden]{display:none}.dsh-mobile-control__frp-step{padding:11px 0}.dsh-mobile-control__frp-step + .dsh-mobile-control__frp-step{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__frp-step>strong{display:block;margin-bottom:3px;font-size:12px;line-height:1.4}.dsh-mobile-control__frp-step>p{margin:0 0 9px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__frp-changes{margin:0 0 9px;padding:0;list-style:none;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__frp-changes li{position:relative;margin:0;padding-left:12px}.dsh-mobile-control__frp-changes li+li{margin-top:5px}.dsh-mobile-control__frp-changes li::before{content:"•";position:absolute;left:2px;color:var(--dsw-alias-label-tertiary,#98a1ad)}.dsh-mobile-control__frp-step>.dsh-mobile-control__frp-requirement{padding:8px 9px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-primary,#384152);font-size:11px}.dsh-mobile-control__frp-fields{display:grid;grid-template-columns:minmax(0,1fr) 96px;gap:8px}.dsh-mobile-control__frp-fields>.dsh-mobile-control__field:nth-child(5),.dsh-mobile-control__frp-fields>.dsh-mobile-control__field:nth-child(6){grid-column:1/-1}.dsh-mobile-control__frp-fields>.dsh-mobile-control__field[hidden]{display:none}.dsh-mobile-control__frp-fields select{box-sizing:border-box;width:100%;min-height:44px;padding:9px 32px 9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:14px/1.4 system-ui}.dsh-mobile-control__frp-fields select:disabled{cursor:not-allowed;opacity:.55}.dsh-mobile-control__frp-hint{margin:0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__field{display:flex;min-width:0;flex-direction:column;gap:5px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px}.dsh-mobile-control__field:nth-child(3),.dsh-mobile-control__field:nth-child(4){grid-column:1/-1}.dsh-mobile-control__field input{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}.dsh-mobile-control__frp-action{box-sizing:border-box;width:100%;min-height:44px;padding:9px 12px;border-radius:10px;font:650 12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__frp-action:disabled{cursor:not-allowed;opacity:.5}.dsh-mobile-control__frp-log-title{display:block;margin:11px 0 5px;font-size:11px;color:var(--dsw-alias-label-secondary,#606873)}.dsh-mobile-control__frp-log{box-sizing:border-box;height:140px;margin:0;padding:9px 10px;overflow:auto;border-radius:10px;background:#0d1117;color:#9ee7a0;font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-all}.dsh-mobile-control__frp-log:empty{display:none}.dsh-mobile-control__remote-workspace{margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:15px;background:var(--dsw-alias-bg-layer-1,#f7f8fa)}.dsh-mobile-control__stage-header{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:9px}.dsh-mobile-control__stage-header .dsh-mobile-control__section-title{margin:0}.dsh-mobile-control__stage-meta{display:flex;min-width:0;align-items:center;justify-content:flex-end;gap:5px}.dsh-mobile-control__stage-value{max-width:115px;overflow:hidden;color:var(--dsw-alias-label-primary,#16181d);font:650 11px/1.3 system-ui;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__state-badge{flex:none;padding:3px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-secondary,#606873);font:650 11px/1.25 system-ui}.dsh-mobile-control__state-badge.is-ready{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsw-alias-label-primary,#087454)}.dsh-mobile-control__state-badge.is-busy{background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary,#1d4ed8)}.dsh-mobile-control__state-badge.is-attention{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsw-alias-label-primary,#935100)}.dsh-mobile-control__remote-workspace>.dsh-mobile-control__status{box-sizing:border-box;margin:0 0 10px;padding:9px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);font-size:11px;line-height:1.45}.dsh-mobile-control__provider-setup-body{margin:0 0 10px}.dsh-mobile-control__provider-setup-body>.dsh-mobile-control__cpolar-setup{margin:0}.dsh-mobile-control__provider-setup-body>.dsh-mobile-control__cpolar-setup>.dsh-mobile-control__section-title,.dsh-mobile-control__provider-setup-body>.dsh-mobile-control__frp-setup>.dsh-mobile-control__section-title{display:none}.dsh-mobile-control__provider-setup-body>.dsh-mobile-control__details{margin:0;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:11px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__remote-workspace>.dsh-mobile-control__actions{margin-top:2px}.dsh-mobile-control__remote-workspace>.dsh-mobile-control__qr{margin:10px 0 0}.dsh-mobile-control__remote-workspace>.dsh-mobile-control__manage-row{margin-top:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}
.dsh-mobile-control__frp-overview{display:grid;grid-template-columns:32px minmax(0,1fr);align-items:center;gap:10px;margin:0 0 10px;padding:10px;border:1px solid var(--dsw-alias-state-success-primary,#a9dfc9);border-radius:11px;background:var(--dsw-alias-state-success-tertiary,#edf9f4)}.dsh-mobile-control__frp-overview[hidden]{display:none}.dsh-mobile-control__frp-overview-mark{display:grid;width:32px;height:32px;place-items:center;border-radius:50%;background:#087454;color:#fff;font:700 15px/1 system-ui}.dsh-mobile-control__frp-overview-body{display:flex;min-width:0;flex-direction:column;gap:2px}.dsh-mobile-control__frp-overview-body strong{color:var(--dsw-alias-label-primary,#075d46);font-size:12px;line-height:1.35}.dsh-mobile-control__frp-overview-body span{overflow:hidden;color:var(--dsw-alias-label-secondary,#357061);font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__frp-group{margin:8px 0 0;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:11px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__frp-group>summary{box-sizing:border-box;min-height:44px;padding:12px 34px 10px 12px;color:var(--dsw-alias-label-primary,#16181d);font:650 12px/1.4 system-ui;cursor:pointer}.dsh-mobile-control__frp-group[open]>summary{border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb);background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__frp-group>.dsh-mobile-control__frp-step{padding:12px}.dsh-mobile-control__frp-group>.dsh-mobile-control__frp-step>strong:first-child{display:none}.dsh-mobile-control__frp-group .dsh-mobile-control__frp-step{border-top:0}.dsh-mobile-control__frp-setup>.dsh-mobile-control__frp-step{margin-bottom:8px;padding:10px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:11px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__tunnel{margin:0 0 10px}.dsh-mobile-control__tunnel[hidden]{display:none}
.dsh-mobile-control__lan-setup{box-sizing:border-box;margin:0 0 12px;padding:14px;border:1px solid #6f96db;border-radius:15px;background:var(--dsw-alias-bg-layer-1,#f5f8ff)}.dsh-mobile-control__lan-setup[hidden],.dsh-mobile-control__lan-setup-form[hidden]{display:none}.dsh-mobile-control__lan-setup>.dsh-mobile-control__section-title{margin-bottom:5px}.dsh-mobile-control__lan-setup>.dsh-mobile-control__intro{margin-bottom:12px}.dsh-mobile-control__lan-setup-form{display:grid;gap:9px}.dsh-mobile-control__lan-setup .dsh-mobile-control__field select{box-sizing:border-box;width:100%;min-height:44px;padding:9px 32px 9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:14px/1.4 system-ui}.dsh-mobile-control__lan-setup .dsh-mobile-control__component-note{margin:0}.dsh-mobile-control__lan-setup-actions{display:grid;grid-template-columns:1fr 1.35fr;gap:8px}.dsh-mobile-control__lan-setup-actions button{box-sizing:border-box;min-width:0;min-height:44px;padding:9px 10px;border-radius:10px;font:650 12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__lan-setup-actions button:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__lan-setup>.dsh-mobile-control__status{margin:10px 0 0;line-height:1.5}.dsh-mobile-control__lan-setup>.dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__access-list{display:grid;gap:6px;margin:0 0 12px}.dsh-mobile-control__access-list[hidden]{display:none}.dsh-mobile-control__access-list .dsh-mobile-control__access{margin:0}.dsh-mobile-control__access{display:flex;align-items:baseline;gap:6px;min-width:0;margin:0 0 12px}.dsh-mobile-control__access[hidden]{display:none}.dsh-mobile-control__access-label{flex:none;color:var(--dsw-alias-label-secondary,#606873);white-space:nowrap}.dsh-mobile-control__access-label::after{content:"："}.dsh-mobile-control__access-link{min-width:0;overflow:hidden;color:var(--dsw-alias-label-primary-bluish,#2563eb);text-decoration:none;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__access-link:hover{text-decoration:underline}.dsh-mobile-control__qr{display:flex;justify-content:center;margin:0 0 12px}.dsh-mobile-control__qr[hidden]{display:none}.dsh-mobile-control__qr img{border-radius:12px;background:#fff;padding:8px}
.dsh-mobile-control__status{margin:0 0 14px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#606873)}.dsh-mobile-control__status::before{display:inline-block;width:8px;height:8px;margin-right:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#98a1ad);content:""}.dsh-mobile-control__status.is-running::before{background:var(--dsw-alias-state-success-primary,#16a36a)}.dsh-mobile-control__status.is-key{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;word-break:break-all}
.dsh-mobile-control__guide{margin:0 0 14px;padding:12px;border:1px solid #6f96db;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#eff6ff)}.dsh-mobile-control__guide[hidden]{display:none}.dsh-mobile-control__guide-title{margin:0;color:var(--dsw-alias-label-primary,#172554);font:650 13px/1.45 system-ui}.dsh-mobile-control__guide-summary,.dsh-mobile-control__guide-note{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#475569);font-size:12px;line-height:1.5}.dsh-mobile-control__guide-steps{margin:8px 0 0;padding-left:20px;color:var(--dsw-alias-label-primary,#1e293b);font-size:12px;line-height:1.6}.dsh-mobile-control__guide-note{color:var(--dsw-alias-label-secondary,#64748b)}.dsh-mobile-control__guide-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}.dsh-mobile-control__guide-actions button{min-width:0;min-height:44px;padding:8px;border-radius:10px;font:12px/1.25 system-ui;cursor:pointer}.dsh-mobile-control__guide-actions button:disabled{cursor:not-allowed;opacity:.45}
.dsh-mobile-control__extensions{margin:0 0 12px;color:var(--dsw-alias-label-secondary,#606873);font-size:12px}
.dsh-mobile-control__view.is-diagnostics{--dsh-diagnostic-ok:var(--dsw-alias-state-success-primary,#087454);--dsh-diagnostic-warning:var(--dsw-alias-state-warn-primary,#a35b00);--dsh-diagnostic-error:var(--dsw-alias-state-error-primary,#c62828);--dsh-diagnostic-info:var(--dsw-alias-label-secondary,#526071)}.dsh-mobile-control__diagnostic-summary{box-sizing:border-box;margin:0;padding:13px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:16px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__diagnostic-summary-main{display:grid;grid-template-columns:36px minmax(0,1fr);align-items:center;gap:11px}.dsh-mobile-control__diagnostic-summary-icon{position:relative;display:block;width:36px;height:36px;border-radius:50%;background:var(--dsw-alias-bg-layer-1,#e8edf3);color:var(--dsh-diagnostic-info)}.dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-summary-icon::after{position:absolute;content:""}.dsh-mobile-control__diagnostic-summary-body{display:flex;min-width:0;flex-direction:column;gap:2px}.dsh-mobile-control__diagnostic-summary-body strong{font-size:13px;line-height:1.35}.dsh-mobile-control__diagnostic-summary-body span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__diagnostic-summary-meta{display:block;margin-top:11px;padding-top:9px;border-top:1px solid var(--dsw-alias-border-l2,#dbe1e8);color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.45}.dsh-mobile-control__diagnostic-summary.is-ok .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-summary.is-ok .dsh-mobile-control__diagnostic-summary-icon::before{top:10px;left:10px;width:13px;height:7px;border-bottom:2px solid currentColor;border-left:2px solid currentColor;transform:rotate(-45deg)}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon::before{top:8px;left:17px;width:2px;height:13px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon::after,.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon::after{bottom:8px;left:17px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary-bluish,#2563eb)}.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon::before{inset:9px;border:2px solid rgb(37 99 235 / 24%);border-top-color:currentColor;border-radius:50%;animation:dsh-diagnostic-spin .8s linear infinite}
.dsh-mobile-control__diagnostic-summary.is-idle .dsh-mobile-control__diagnostic-summary-icon::before{top:8px;left:17px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-idle .dsh-mobile-control__diagnostic-summary-icon::after{top:13px;left:17px;width:2px;height:11px;border-radius:2px;background:currentColor}
.dsh-mobile-control__diagnostic-toolbar{display:grid;grid-template-columns:1fr;gap:8px;margin-top:10px}.dsh-mobile-control__diagnostic-toolbar.has-report{grid-template-columns:1fr 1fr}.dsh-mobile-control__diagnostic-run,.dsh-mobile-control__diagnostic-copy{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border-radius:11px;font:650 12px/1.3 system-ui;cursor:pointer;touch-action:manipulation}.dsh-mobile-control__diagnostic-copy[hidden]{display:none}.dsh-mobile-control__diagnostic-run:disabled{cursor:wait;opacity:.58}.dsh-mobile-control__diagnostic-feedback{margin:8px 0 0;padding:8px 10px;border-radius:9px;background:var(--dsw-alias-state-business-tertiary,#eff6ff);color:var(--dsw-alias-label-primary,#1d4ed8);font-size:11px;line-height:1.45}.dsh-mobile-control__diagnostic-feedback[hidden]{display:none}
.dsh-mobile-control__diagnostic-checks{display:grid;gap:12px;margin-top:12px;animation:dsh-diagnostic-reveal 160ms ease-out both}.dsh-mobile-control__diagnostic-checks[hidden]{display:none}.dsh-mobile-control__diagnostic-group{overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__diagnostic-group-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 11px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb);background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__diagnostic-group-header h3{margin:0;font:650 11px/1.4 system-ui}.dsh-mobile-control__diagnostic-group-header span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px}.dsh-mobile-control__diagnostic-list{display:flex;flex-direction:column}.dsh-mobile-control__diagnostic-check{display:grid;grid-template-columns:26px minmax(0,1fr);gap:9px;padding:11px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__diagnostic-check + .dsh-mobile-control__diagnostic-check{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__diagnostic-marker{position:relative;width:26px;height:26px;border-radius:50%;background:var(--dsw-alias-bg-layer-1,#edf1f5);color:var(--dsh-diagnostic-info)}.dsh-mobile-control__diagnostic-marker::before,.dsh-mobile-control__diagnostic-marker::after{position:absolute;content:""}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-marker::before{top:7px;left:7px;width:9px;height:5px;border-bottom:1.8px solid currentColor;border-left:1.8px solid currentColor;transform:rotate(-45deg)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker::before,.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker::before{top:6px;left:12px;width:2px;height:9px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker::after,.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker::after{bottom:6px;left:12px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-check.is-info .dsh-mobile-control__diagnostic-marker::before{top:6px;left:12px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-check.is-info .dsh-mobile-control__diagnostic-marker::after{top:10px;left:12px;width:2px;height:9px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-check-body{min-width:0}.dsh-mobile-control__diagnostic-check-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.dsh-mobile-control__diagnostic-check-header strong{min-width:0;font-size:12px;line-height:1.4}.dsh-mobile-control__diagnostic-badge{flex:none;padding:2px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,#edf1f5);color:var(--dsh-diagnostic-info);font:650 11px/1.3 system-ui}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-check p{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5;overflow-wrap:anywhere}.dsh-mobile-control__diagnostic-check .dsh-mobile-control__diagnostic-action{margin-top:7px;padding:7px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f8fafc);color:var(--dsw-alias-label-primary,#16181d)}.dsh-mobile-control__diagnostic-action span{display:inline-block;margin-right:6px;color:var(--dsw-alias-label-primary-bluish,#2563eb);font-weight:700}.dsh-mobile-control__diagnostic-details{margin-top:12px}.dsh-mobile-control__diagnostic-details[hidden]{display:none}.dsh-mobile-control__diagnostic-details>summary{box-sizing:border-box;min-height:44px;line-height:44px}.dsh-mobile-control__diagnostic-report{box-sizing:border-box;max-height:220px;margin:4px 0 0;overflow:auto;padding:10px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-secondary,#606873);font:11px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-mobile-control__diagnostic-checks{transition:opacity 150ms ease}.dsh-mobile-control__diagnostic-checks.is-refreshing{opacity:.52}
@keyframes dsh-diagnostic-spin{to{transform:rotate(360deg)}}@keyframes dsh-diagnostic-reveal{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
.dsh-mobile-control__actions{display:flex;flex-wrap:nowrap;gap:6px}.dsh-mobile-control__actions[hidden],.dsh-mobile-control__manage-row[hidden]{display:none}.dsh-mobile-control__actions button{flex:1 1 0;min-width:0;min-height:44px;padding:8px 4px;border-radius:10px;font:12px/1.2 system-ui;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dsh-mobile-control__secondary{border:1px solid var(--dsw-alias-border-l3,#cfd5dd);background:transparent;color:inherit}.dsh-mobile-control__primary{border:1px solid #2563eb;background:#2563eb;color:#fff}.dsh-mobile-control__actions button:disabled{cursor:not-allowed;opacity:.45}
.dsh-mobile-control button:focus-visible,.dsh-mobile-control a:focus-visible,.dsh-mobile-control input:focus-visible,.dsh-mobile-control select:focus-visible,.dsh-mobile-control summary:focus-visible{outline:3px solid rgb(37 99 235 / 28%);outline-offset:2px}
/* 42px matches the DSH sidebar footer row; it is not one of the panel target tiers. */
.dsh-mobile-control__trigger{box-sizing:border-box;flex:1 1 auto;display:flex;align-items:center;gap:8px;width:100%;height:42px;margin:4px 0;padding:0 10px 0 8px;border:0;border-radius:12px;background:transparent;color:var(--dsw-alias-label-primary,#16181d);font-family:inherit;font-size:14px;line-height:22px;cursor:pointer;overflow:hidden}.dsh-mobile-control__trigger:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}.dsh-mobile-control__trigger:active,.dsh-mobile-control__trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,#e8ebf0)}.dsh-mobile-control__trigger:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:2px}.dsh-mobile-control__trigger.is-rail{flex:0 0 auto;width:36px;height:36px;margin:8px 0 10px;padding:0;justify-content:center;gap:0;border-radius:50%}.dsh-mobile-control__trigger-icon{display:block;flex:none}.dsh-mobile-control__trigger-label{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.dsh-mobile-control__manage-row{display:flex;justify-content:space-between;gap:8px;margin-top:10px}.dsh-mobile-control__manage{flex:1 1 0;min-width:0;min-height:36px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:transparent;color:inherit;font:12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__devices{margin-top:10px;border:1px solid var(--dsw-alias-border-l2,#e1e5eb);border-radius:10px;padding:8px;max-height:220px;overflow-y:auto}.dsh-mobile-control__device-empty{color:var(--dsw-alias-label-secondary,#606873);font-size:12px;margin:0}.dsh-mobile-control__device{display:flex;align-items:flex-start;gap:8px;padding:7px 2px}.dsh-mobile-control__device + .dsh-mobile-control__device{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__device-info{display:flex;flex:1 1 0;min-width:0;flex-direction:column;gap:2px}.dsh-mobile-control__device-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600}.dsh-mobile-control__device-meta{min-width:0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5;white-space:normal;overflow-wrap:anywhere}.dsh-mobile-control__device-revoke{flex:none;min-height:36px;padding:4px 8px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#dc2626);font:12px/1.2 system-ui;cursor:pointer}.dsh-mobile-control__ws-paths{margin:10px 0 0;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__ws-paths-list{margin:0 0 8px;padding:0;list-style:none}.dsh-mobile-control__ws-paths-empty{color:var(--dsw-alias-label-secondary,#606873);font-size:12px}.dsh-mobile-control__ws-paths-item{display:flex;align-items:center;gap:8px;padding:6px 0}.dsh-mobile-control__ws-paths-item + .dsh-mobile-control__ws-paths-item{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__ws-paths-item code{flex:1 1 0;min-width:0;overflow:hidden;font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__ws-paths-remove{flex:none;min-height:36px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:8px;background:transparent;color:inherit;font:12px/1.2 system-ui;cursor:pointer}.dsh-mobile-control__trigger,.dsh-mobile-control__diagnostic-entry{position:relative}.dsh-mobile-control__ws-dot{position:absolute;top:2px;right:2px;z-index:1;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;font:650 11px/16px system-ui;text-align:center;cursor:pointer}.dsh-mobile-control__ws-dot::after{content:'';position:absolute;inset:-5px}.dsh-mobile-control__ws-sr-status{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}.dsh-mobile-control__ws-paths-row{display:flex;gap:8px}.dsh-mobile-control__ws-paths-row .dsh-mobile-control__primary{width:auto;flex:none;padding:9px 14px;border-radius:10px}.dsh-mobile-control__ws-paths-group{padding:6px 0}.dsh-mobile-control__ws-paths-group + .dsh-mobile-control__ws-paths-group{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__ws-paths-group-head{display:flex;align-items:center;gap:8px}.dsh-mobile-control__ws-count{flex:none;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary,#1d4ed8);font:650 11px/1.6 system-ui}.dsh-mobile-control__ws-paths-item.is-child{padding-left:12px}.dsh-mobile-control__ws-paths-group-head .dsh-mobile-control__primary,.dsh-mobile-control__ws-paths-item .dsh-mobile-control__primary{width:auto;flex:none;min-height:36px;padding:6px 12px;border-radius:10px}.dsh-mobile-control__ws-paths-row input{flex:1 1 0;min-width:0;box-sizing:border-box;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}.dsh-mobile-control__ws-paths-row button{flex:none}.dsh-mobile-control__ws-paths-detected-title{margin:0 0 2px;font:600 12px/1.4 system-ui}.dsh-mobile-control__ws-paths-advanced{margin-top:8px}.dsh-mobile-control__ws-paths-advanced summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#606873);font:12px/1.4 system-ui;user-select:none}.dsh-mobile-control__ws-paths-advanced summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:2px;border-radius:4px}.dsh-mobile-control__ws-paths-advanced[open] summary{margin-bottom:6px}.dsh-mobile-control__ws-paths-advanced .dsh-mobile-control__status{margin:6px 0 0}
@media (max-width:359px){.dsh-mobile-control__provider{min-height:68px}}@media (prefers-reduced-motion:reduce){.dsh-mobile-control__provider,.dsh-mobile-control__cpolar-connect{transition:none}.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-checks{animation:none}}

.dsh-mobile-control__origin-setup{margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__origin-setup[hidden],.dsh-mobile-control__origin-setup [hidden]{display:none}
/* Mode choices are not text fields; preserve native radio sizing and keyboard behavior. */
.dsh-mobile-control__origin-modes{min-width:0;margin:0 0 14px;padding:0;border:0}.dsh-mobile-control__origin-modes legend{margin:0 0 8px;padding:0;color:var(--dsw-alias-label-secondary,#606873);font:600 12px/1.4 system-ui}.dsh-mobile-control__origin-mode{display:flex;box-sizing:border-box;min-height:44px;align-items:center;gap:10px;padding:10px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);font:12px/1.5 system-ui;cursor:pointer}.dsh-mobile-control__origin-mode+.dsh-mobile-control__origin-mode{margin-top:8px}.dsh-mobile-control__origin-mode:has(input:checked){border-color:var(--dsw-alias-label-primary-bluish,#2563eb)}.dsh-mobile-control__origin-mode:focus-within{outline:2px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:2px}.dsh-mobile-control__origin-mode:has(input:disabled){cursor:wait;opacity:.55}.dsh-mobile-control__origin-mode input[type=radio]{flex:0 0 18px;box-sizing:border-box;width:18px;height:18px;min-height:18px;margin:0;padding:0;accent-color:var(--dsw-alias-label-primary-bluish,#2563eb)}.dsh-mobile-control__origin-mode span{min-width:0;overflow-wrap:anywhere}
/* Base the columns on the card width, not the desktop viewport behind the popup. */
.dsh-mobile-control__origin-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,140px),1fr));gap:12px}.dsh-mobile-control__origin-fields>.dsh-mobile-control__field{min-width:0;grid-column:auto;font-size:12px}.dsh-mobile-control__origin-fields>.dsh-mobile-control__field--full{grid-column:1/-1}.dsh-mobile-control__origin-fields select{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}.dsh-mobile-control__origin-fields select:disabled{cursor:not-allowed;opacity:.55}.dsh-mobile-control__caddy-form{display:grid;gap:12px}.dsh-mobile-control__caddy-form>.dsh-mobile-control__component-note,.dsh-mobile-control__caddy-form>.dsh-mobile-control__component-status,.dsh-mobile-control__caddy-form>.dsh-mobile-control__origin-feedback{margin:0;overflow-wrap:anywhere}.dsh-mobile-control__origin-setup .dsh-mobile-control__actions.dsh-mobile-control__caddy-actions{grid-template-columns:minmax(0,1fr);margin:0}.dsh-mobile-control__caddy-actions button{box-sizing:border-box;min-width:0;min-height:44px;padding:10px 12px;border-radius:10px;font:600 12px/1.4 system-ui;cursor:pointer}.dsh-mobile-control__origin-warning{margin:12px 0;padding:10px 12px;border-left:3px solid var(--dsw-alias-state-warn-primary,#a56810);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-primary,#384152);font-size:12px;line-height:1.6}.dsh-mobile-control__origin-feedback{font-size:12px;line-height:1.6;overflow-wrap:anywhere}.dsh-mobile-control__origin-feedback.is-error{color:var(--dsw-alias-state-error-primary,#bc3030)}.dsh-mobile-control__origin-fields input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary,#bc3030)}.dsh-mobile-control__origin-backend{display:flex;min-width:0;flex-direction:column;align-items:stretch;gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2,#dbe1e8)}.dsh-mobile-control__origin-backend button{align-self:flex-start;min-height:44px}.dsh-mobile-control__self-hosted-body .is-origin{margin-top:8px}
` + EXTENSION_RECOVERY_STYLES

/**
 * Visual refinement layer for the desktop control panel.
 *
 * The base rules above are intentionally kept as the functional contract
 * (tests and older layout assumptions may depend on them). These overrides
 * rebuild the information hierarchy: a branded header, a live three-way
 * connection overview, calmer surfaces, and a dedicated account flow.
 */
export const CONTROL_POLISH_STYLES = `
.dsh-mobile-control{left:20px;bottom:96px}
.dsh-mobile-control__panel{width:min(440px,calc(100vw - 24px));max-height:calc(100vh - 120px);padding:16px 16px 20px;border:1px solid var(--dsw-alias-border-l2,#dbe2ec);border-radius:24px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 24px 70px rgb(10 25 48 / 22%),0 2px 8px rgb(10 25 48 / 8%);scrollbar-width:thin;scrollbar-color:rgb(100 116 139 / 30%) transparent}
.dsh-mobile-control__panel::-webkit-scrollbar{width:6px}
.dsh-mobile-control__panel::-webkit-scrollbar-thumb{border-radius:999px;background:rgb(100 116 139 / 28%)}
.dsh-mobile-control__header{position:relative;display:flex;align-items:center;gap:10px;margin:0 0 14px;padding:0 2px 2px}
.dsh-mobile-control__brand-mark{display:grid;flex:none;width:36px;height:36px;place-items:center;border-radius:11px;background:linear-gradient(140deg,#38bdf8,#2563eb 62%,#1e40af);color:#fff;font:800 17px/1 ui-rounded,system-ui,sans-serif;letter-spacing:-.04em;box-shadow:0 6px 14px rgb(37 99 235 / 22%),inset 0 1px 0 rgb(255 255 255 / 35%)}
.dsh-mobile-control__header-copy{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}
.dsh-mobile-control__header-copy h2{overflow:hidden;color:var(--dsw-alias-label-primary,#111827);font:700 17px/1.25 ui-rounded,system-ui,sans-serif;letter-spacing:-.02em;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__header-subtitle{margin:0;overflow:hidden;color:var(--dsw-alias-label-secondary,#64748b);font:500 10px/1.35 system-ui;letter-spacing:.01em;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__header-actions{flex:none;gap:3px}
.dsh-mobile-control__diagnostic-entry{height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#dbe2ec);border-radius:999px;background:var(--dsw-alias-bg-layer-1,#f8fafc);color:var(--dsw-alias-label-primary-bluish,#2563eb)!important;font:650 10px/1 system-ui!important}
.dsh-mobile-control__diagnostic-entry:hover{background:var(--dsw-alias-interactive-bg-hover,#eff6ff);border-color:#b7cdf2}
.dsh-mobile-control__close{min-width:34px;width:34px;height:34px;border-radius:9px;font-size:20px}
.dsh-mobile-control__update-plugin{height:32px;border-radius:999px;font-size:10px!important}
.dsh-mobile-control__icon{display:inline-flex;flex:none;align-items:center;justify-content:center;color:currentColor}
.dsh-mobile-control__icon svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.dsh-mobile-control__icon-button{display:inline-flex;flex:none;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid var(--dsw-alias-border-l2,#dbe2ec);border-radius:9px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-secondary,#64748b);cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease,transform 140ms ease}
.dsh-mobile-control__icon-button:hover{border-color:#b7cdf2;background:var(--dsw-alias-interactive-bg-hover,#eff6ff);color:var(--dsw-alias-label-primary-bluish,#2563eb)}
.dsh-mobile-control__icon-button:active{transform:scale(.96)}
.dsh-mobile-control__icon-button.is-copied{border-color:#86d8b6;background:#e9f9f1;color:#087454}
.dsh-mobile-control__release-notice{border-radius:11px;font-size:10.5px}
.dsh-mobile-control__update-card,.dsh-mobile-control__app-download{border-radius:14px}
.dsh-mobile-control__app-download{background:var(--dsw-alias-bg-layer-1,#f7f9fc);font-size:11px}

/* Connection overview: the first screen answers “is this Host reachable?” */
.dsh-mobile-control__overview{position:relative;overflow:hidden;margin:0 0 14px;padding:14px;border:1px solid rgb(125 211 252 / 18%);border-radius:19px;background:radial-gradient(120% 150% at 88% -20%,rgb(34 211 238 / 24%) 0%,transparent 52%),radial-gradient(100% 120% at 5% 115%,rgb(59 130 246 / 22%) 0%,transparent 55%),linear-gradient(145deg,#0a1322 0%,#102d4b 55%,#0b4357 100%);color:#f8fafc;box-shadow:inset 0 1px 0 rgb(255 255 255 / 12%),0 12px 30px rgb(8 35 64 / 22%)}
.dsh-mobile-control__overview[hidden]{display:none}
.dsh-mobile-control__overview::after{position:absolute;top:-46px;right:-38px;width:120px;height:120px;border:1px solid rgb(125 211 252 / 14%);border-radius:50%;content:"";pointer-events:none}
.dsh-mobile-control__overview-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin:0 0 12px}
.dsh-mobile-control__overview-heading{display:flex;min-width:0;flex-direction:column;gap:2px}
.dsh-mobile-control__overview-eyebrow{color:rgb(186 230 253 / 62%);font:700 8px/1 system-ui;letter-spacing:.18em}
.dsh-mobile-control__overview-title{color:#f8fafc;font:700 13px/1.3 ui-rounded,system-ui,sans-serif;letter-spacing:-.01em}
.dsh-mobile-control__overview-refresh{display:grid;width:28px;height:28px;place-items:center;padding:0;border:1px solid rgb(255 255 255 / 16%);border-radius:50%;background:rgb(255 255 255 / 8%);color:rgb(224 242 254 / 88%);cursor:pointer;transition:background-color 140ms ease,transform 140ms ease}
.dsh-mobile-control__overview-refresh:hover{background:rgb(255 255 255 / 16%)}
.dsh-mobile-control__overview-refresh:disabled{cursor:wait;opacity:.55}
.dsh-mobile-control__overview-refresh.is-spinning svg{animation:dsh-overview-spin .8s linear infinite}
.dsh-mobile-control__overview-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}
.dsh-mobile-control__overview-tile{position:relative;display:flex;min-width:0;min-height:84px;flex-direction:column;align-items:flex-start;gap:4px;padding:9px 9px 8px;border:1px solid rgb(255 255 255 / 13%);border-radius:12px;background:rgb(255 255 255 / 7%);color:#f8fafc;text-align:left;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,transform 140ms ease}
.dsh-mobile-control__overview-tile:hover{background:rgb(255 255 255 / 13%);border-color:rgb(255 255 255 / 24%);transform:translateY(-1px)}
.dsh-mobile-control__overview-tile.is-current{border-color:rgb(103 232 249 / 62%);background:rgb(255 255 255 / 13%);box-shadow:0 0 0 1px rgb(103 232 249 / 16%) inset}
.dsh-mobile-control__overview-tile-head{display:flex;min-width:0;align-items:center;gap:4px;width:100%;color:rgb(224 242 254 / 76%)}
.dsh-mobile-control__overview-tile-head .dsh-mobile-control__icon svg{width:12px;height:12px;stroke-width:1.7}
.dsh-mobile-control__overview-label{min-width:0;flex:1;overflow:hidden;font:650 9px/1.2 system-ui;letter-spacing:.02em;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__overview-dot{flex:none;width:6px;height:6px;border-radius:50%;background:rgb(148 163 184 / 80%)}
.dsh-mobile-control__overview-tile.is-on .dsh-mobile-control__overview-dot{background:#34d399;box-shadow:0 0 0 2px rgb(52 211 153 / 16%)}
.dsh-mobile-control__overview-tile.is-pending .dsh-mobile-control__overview-dot{background:#fbbf24;box-shadow:0 0 0 2px rgb(251 191 36 / 16%);animation:dsh-overview-pulse 1.8s ease-in-out infinite}
.dsh-mobile-control__overview-tile.is-attention .dsh-mobile-control__overview-dot{background:#fb7185;box-shadow:0 0 0 2px rgb(251 113 133 / 16%)}
.dsh-mobile-control__overview-value{max-width:100%;overflow:hidden;color:#fff;font:750 13px/1.25 ui-rounded,system-ui,sans-serif;letter-spacing:-.02em;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__overview-meta{max-width:100%;overflow:hidden;color:rgb(186 230 253 / 54%);font:500 8.5px/1.35 system-ui;text-overflow:ellipsis;white-space:nowrap}

/* Segmented control */
.dsh-mobile-control__switcher{gap:3px;margin:0 0 14px;padding:4px;border:1px solid var(--dsw-alias-border-l2,#e5e9f0);border-radius:13px;background:var(--dsw-alias-bg-layer-1,#f1f5f9)}
.dsh-mobile-control__tab{min-height:34px;border-radius:9px;font:650 11.5px/1 system-ui;letter-spacing:.01em}
.dsh-mobile-control__tab.is-active{background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#0f172a);box-shadow:0 2px 8px rgb(15 23 42 / 8%)}
.dsh-mobile-control__view{padding-bottom:2px}

/* Shared cards and labels */
.dsh-mobile-control__remote-workspace,.dsh-mobile-control__lan-setup{border:1px solid var(--dsw-alias-border-l2,#e1e7ef);border-radius:17px;background:var(--dsw-alias-bg-layer-1,#f8fafc);box-shadow:0 2px 5px rgb(15 23 42 / 3%)}
.dsh-mobile-control__section-title{margin-bottom:7px;font:700 13px/1.35 ui-rounded,system-ui,sans-serif;letter-spacing:-.01em}
.dsh-mobile-control__intro{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary,#64748b)}
.dsh-mobile-control__field{font-size:10.5px;font-weight:600}
.dsh-mobile-control__field input,.dsh-mobile-control__ws-paths-row input,.dsh-mobile-control__token{min-height:42px;border-radius:11px;border-color:var(--dsw-alias-border-l2,#d6dee9);background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__field input:focus,.dsh-mobile-control__ws-paths-row input:focus,.dsh-mobile-control__token:focus{border-color:#6f9ee8;box-shadow:0 0 0 3px rgb(37 99 235 / 10%)}

/* Primary/secondary hierarchy */
.dsh-mobile-control__primary{border-color:#2463eb;border-radius:11px;background:linear-gradient(180deg,#3274f4,#1f5be1);box-shadow:0 4px 11px rgb(37 99 235 / 20%),inset 0 1px 0 rgb(255 255 255 / 20%);color:#fff;font-weight:650;transition:background 140ms ease,border-color 140ms ease,box-shadow 140ms ease,transform 140ms ease}
.dsh-mobile-control__primary:hover:not(:disabled){background:linear-gradient(180deg,#3b7df7,#1b54d6);border-color:#1d4ed8;box-shadow:0 6px 15px rgb(37 99 235 / 26%)}
.dsh-mobile-control__primary:active:not(:disabled){transform:scale(.985)}
.dsh-mobile-control__secondary{border-color:var(--dsw-alias-border-l2,#d3dce9);border-radius:11px;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,#111827);font-weight:600;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
.dsh-mobile-control__secondary:hover:not(:disabled){border-color:#9bb9ea;background:var(--dsw-alias-interactive-bg-hover,#eff6ff);color:var(--dsw-alias-label-primary-bluish,#1d4ed8)}
.dsh-mobile-control__actions{gap:8px}

/* Address rows */
.dsh-mobile-control__access{display:grid;grid-template-columns:auto minmax(0,1fr) 32px;align-items:center;gap:8px;margin:0 0 10px;padding:7px 7px 7px 10px;border:1px solid var(--dsw-alias-border-l2,#dbe2ec);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__access-label{font:650 10.5px/1.25 system-ui;letter-spacing:.02em;color:var(--dsw-alias-label-secondary,#64748b);white-space:nowrap}
.dsh-mobile-control__access-label::after{content:""}
.dsh-mobile-control__access-link{min-width:0;overflow:hidden;color:var(--dsw-alias-label-primary-bluish,#2563eb);font:550 11.5px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__access-copy{width:30px;height:30px;border-radius:8px}
.dsh-mobile-control__status{display:flex;align-items:flex-start;gap:7px;margin:0 0 12px;padding:8px 9px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,#f8fafc);color:var(--dsw-alias-label-secondary,#64748b);font-size:10.5px;line-height:1.5}
.dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__status::before{flex:none;width:7px;height:7px;margin:4px 0 0;background:var(--dsw-alias-label-tertiary,#94a3b8)}
.dsh-mobile-control__status.is-running{background:#effaf5;color:#087454}
.dsh-mobile-control__status.is-running::before{background:#10b981}

/* Account direct: its own onboarding / pending / connected states */
.dsh-mobile-control__account-card{margin:0 0 14px;padding:14px;border:1px solid var(--dsw-alias-border-l2,#dbe5f1);border-radius:18px;background:var(--dsw-alias-bg-layer-1,#f7faff);box-shadow:0 3px 12px rgb(30 64 175 / 5%)}
.dsh-mobile-control__account-head{display:grid;grid-template-columns:36px minmax(0,1fr) auto;align-items:center;gap:10px}
.dsh-mobile-control__account-avatar{display:block;flex:none;width:36px;height:36px;overflow:hidden;border-radius:11px;background:var(--mst-console);box-shadow:none}
.dsh-mobile-control__account-avatar.is-large{width:42px;height:42px;border-radius:12px}
.dsh-mobile-control__account-avatar-image{display:block;width:100%;height:100%;object-fit:cover}
.dsh-mobile-control__account-head-copy{min-width:0}
.dsh-mobile-control__account-title{margin:0;font:700 13px/1.3 ui-rounded,system-ui,sans-serif;letter-spacing:-.01em;color:var(--dsw-alias-label-primary,#111827)}
.dsh-mobile-control__account-subtitle{margin:2px 0 0;color:var(--dsw-alias-label-secondary,#64748b);font:500 9.5px/1.35 system-ui}
.dsh-mobile-control__account-badge{flex:none;padding:3px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#eef2f7);color:var(--dsw-alias-label-secondary,#64748b);font:650 9px/1.3 system-ui;white-space:nowrap}
.dsh-mobile-control__account-badge.is-on{background:#e7f8f0;color:#087454}
.dsh-mobile-control__account-badge.is-pending{background:#fff4d8;color:#925200}
.dsh-mobile-control__account-badge.is-attention{background:#fdecec;color:#b42323}
.dsh-mobile-control__account-intro{margin:7px 0 10px;color:var(--dsw-alias-label-secondary,#64748b);font-size:10.5px;line-height:1.55}
.dsh-mobile-control__account-status{margin-bottom:10px;background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__account-form{display:flex;flex-direction:column;gap:8px}.dsh-mobile-control__account-form[hidden]{display:none}
.dsh-mobile-control__account-server-field{gap:6px}
.dsh-mobile-control__account-field-label{display:block;color:var(--dsw-alias-label-secondary,#5b6b80);font:650 10px/1.3 system-ui;letter-spacing:.02em}
.dsh-mobile-control__account-input-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:7px;align-items:stretch}
.dsh-mobile-control__account-input-row input{min-width:0;font-size:12px}
.dsh-mobile-control__account-use-current{min-height:42px;padding:0 10px;font-size:10px;white-space:nowrap}
.dsh-mobile-control__account-start{width:100%;min-height:42px;font-size:12px}
.dsh-mobile-control__account-form .dsh-mobile-control__component-note{margin:0;font-size:9.5px;color:var(--dsw-alias-label-tertiary,#7b8a9e)}
.dsh-mobile-control__account-pairing{display:grid;grid-template-columns:146px minmax(0,1fr);gap:12px;align-items:start;padding-top:2px}
.dsh-mobile-control__account-pairing[hidden]{display:none}
.dsh-mobile-control__account-qr-frame{display:flex;align-items:center;justify-content:center;padding:8px;border:1px solid var(--dsw-alias-border-l2,#e1e7ef);border-radius:14px;background:#fff}
.dsh-mobile-control__account-qr{margin:0}
.dsh-mobile-control__account-qr img{width:128px;height:128px;padding:0;border-radius:8px}
.dsh-mobile-control__account-pair-body{min-width:0}
.dsh-mobile-control__account-pair-title{margin:0 0 4px;color:var(--dsw-alias-label-primary,#111827);font:700 12px/1.3 ui-rounded,system-ui,sans-serif}
.dsh-mobile-control__account-step{margin:0 0 3px;padding-left:12px;color:var(--dsw-alias-label-secondary,#64748b);font-size:9.5px;line-height:1.45;position:relative}
.dsh-mobile-control__account-step::before{position:absolute;left:0;top:0;color:#2563eb;content:"›"}
.dsh-mobile-control__account-code-card{margin:8px 0 7px;padding:7px 9px;border:1px dashed #9bb9ea;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);text-align:center}
.dsh-mobile-control__account-code-label{display:block;color:var(--dsw-alias-label-secondary,#64748b);font:600 8.5px/1.3 system-ui;letter-spacing:.08em}
.dsh-mobile-control__account-code-value{display:block;margin-top:1px;color:var(--dsw-alias-label-primary-bluish,#1d4ed8);font:800 19px/1.2 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.18em}
.dsh-mobile-control__account-code-actions{display:flex;gap:6px}.dsh-mobile-control__account-code-actions>.dsh-mobile-control__account-mini{flex:1 1 0;min-width:0}
.dsh-mobile-control__account-mini{display:inline-flex;min-height:34px;align-items:center;justify-content:center;padding:0 6px;border-radius:9px;font-size:9.5px;text-decoration:none}
.dsh-mobile-control__account-mini[hidden]{display:none}
.dsh-mobile-control__account-expiry{margin:6px 0 0;color:var(--dsw-alias-label-secondary,#64748b);font:600 9px/1.35 ui-monospace,SFMono-Regular,Consolas,monospace;text-align:center}
.dsh-mobile-control__account-expiry.is-expiring{color:#b42323}
.dsh-mobile-control__account-cancel{justify-self:start;margin-top:6px;padding:4px 0;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#64748b);font:550 10px/1.3 system-ui;text-decoration:underline;text-decoration-color:#cbd5e1;text-underline-offset:2px;cursor:pointer}
.dsh-mobile-control__account-cancel:hover{color:#b42323}
.dsh-mobile-control__account-profile{padding-top:2px}
.dsh-mobile-control__account-profile[hidden]{display:none}
.dsh-mobile-control__account-profile-head{display:grid;grid-template-columns:42px minmax(0,1fr) auto;align-items:center;gap:10px;margin-bottom:10px}
.dsh-mobile-control__account-identity{display:flex;min-width:0;flex-direction:column;gap:1px}
.dsh-mobile-control__account-email{overflow:hidden;color:var(--dsw-alias-label-primary,#111827);font:700 12px/1.3 ui-rounded,system-ui,sans-serif;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__account-role{overflow:hidden;color:var(--dsw-alias-label-secondary,#64748b);font:500 9px/1.3 system-ui;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__account-connection-badge{padding:3px 7px;border-radius:999px;background:#fff4d8;color:#925200;font:650 9px/1.3 system-ui;white-space:nowrap}
.dsh-mobile-control__account-connection-badge.is-on{background:#e7f8f0;color:#087454}
.dsh-mobile-control__account-connection-badge.is-off{background:#fff4d8;color:#925200}
.dsh-mobile-control__account-details{display:grid;gap:1px;margin:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#e1e7ef);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__account-detail{display:grid;grid-template-columns:76px minmax(0,1fr);gap:9px;align-items:center;min-height:33px;padding:6px 9px;border-bottom:1px solid var(--dsw-alias-border-l2,#eef1f6)}
.dsh-mobile-control__account-detail:last-child{border-bottom:0}
.dsh-mobile-control__account-detail[hidden]{display:none}
.dsh-mobile-control__account-detail dt{color:var(--dsw-alias-label-secondary,#64748b);font:600 9px/1.3 system-ui}
.dsh-mobile-control__account-detail dd{display:flex;min-width:0;align-items:center;gap:5px;margin:0;color:var(--dsw-alias-label-primary,#111827);font:550 9.5px/1.4 system-ui}
.dsh-mobile-control__account-detail dd code{min-width:0;flex:1;overflow:hidden;padding:2px 0;color:inherit;font:550 9.5px/1.35 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__account-copy{flex:none;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#64748b);cursor:pointer}
.dsh-mobile-control__account-copy:hover{background:var(--dsw-alias-interactive-bg-hover,#eff6ff);color:#2563eb}
.dsh-mobile-control__account-copy.is-copied{color:#087454}
.dsh-mobile-control__account-copy .dsh-mobile-control__icon svg{width:12px;height:12px}
.dsh-mobile-control__account-note{margin:8px 0 0;font-size:9.5px}
.dsh-mobile-control__account-note.is-error{color:#b42323}
.dsh-mobile-control__account-profile-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-top:10px}
.dsh-mobile-control__account-action{display:flex;min-height:36px;align-items:center;justify-content:center;gap:5px;padding:0 8px;border-radius:10px;font-size:10px;text-decoration:none}
.dsh-mobile-control__account-action .dsh-mobile-control__icon svg{width:12px;height:12px}
.dsh-mobile-control__account-logout{grid-column:auto;min-width:0;min-height:36px;padding:6px 6px;font-size:9.5px;border:1px solid #e4b4b4;border-radius:10px;background:transparent;color:#b42323;font:600 10px/1.3 system-ui;cursor:pointer}
.dsh-mobile-control__account-logout:hover{background:#fff1f1;border-color:#dc8f8f}
.dsh-mobile-control__account-logout[hidden]{display:none}

/* Provider grid */
.dsh-mobile-control__provider-section{margin-bottom:12px}
.dsh-mobile-control__provider{border-radius:14px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 2px 5px rgb(15 23 42 / 3%);min-height:72px;padding:11px 13px;gap:5px}
.dsh-mobile-control__provider.is-selected{border-color:#3b82f6;background:linear-gradient(180deg,#f5f9ff,#fff);box-shadow:0 8px 18px rgb(37 99 235 / 10%),0 0 0 1px rgb(59 130 246 / 22%) inset}
.dsh-mobile-control__provider-badge{border-radius:999px;font-size:9px}
.dsh-mobile-control__provider-description{font-size:10px}
.dsh-mobile-control__stage-header{border-radius:12px;padding:9px 10px;background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-border-l2,#e1e7ef);margin-bottom:9px}
.dsh-mobile-control__stage-value{font-size:10px}
.dsh-mobile-control__state-badge{font-size:9px}
.dsh-mobile-control__remote-workspace{padding:13px}
.dsh-mobile-control__remote-workspace>.dsh-mobile-control__status{margin-bottom:9px}
.dsh-mobile-control__remote-workspace>.dsh-mobile-control__manage-row{padding-top:9px;margin-top:9px}

/* Diagnostics keeps the same calm surface language */
.dsh-mobile-control__diagnostic-summary{border-radius:17px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}
.dsh-mobile-control__diagnostic-toolbar{gap:7px}
.dsh-mobile-control__diagnostic-run,.dsh-mobile-control__diagnostic-copy{border-radius:11px;font-size:11px}
.dsh-mobile-control__ws-paths{border-radius:15px;background:var(--dsw-alias-bg-layer-2,#fff)}

@media (max-width:420px){
  .dsh-mobile-control{left:10px;bottom:80px}
  .dsh-mobile-control__panel{width:calc(100vw - 20px);max-height:calc(100vh - 100px);padding:13px 13px 18px;border-radius:20px}
  .dsh-mobile-control__overview{padding:12px}
  .dsh-mobile-control__overview-grid{gap:5px}
  .dsh-mobile-control__overview-tile{min-height:80px;padding:8px 7px}
  .dsh-mobile-control__overview-meta{font-size:8px}
  .dsh-mobile-control__account-pairing{grid-template-columns:128px minmax(0,1fr);gap:9px}
  .dsh-mobile-control__account-qr img{width:112px;height:112px}
  .dsh-mobile-control__account-code-value{font-size:17px}
}
@media (max-width:350px){
  .dsh-mobile-control__header-subtitle{display:none}
  .dsh-mobile-control__overview-grid{grid-template-columns:1fr 1fr}
  .dsh-mobile-control__overview-grid>.dsh-mobile-control__overview-tile:last-child{grid-column:1/-1}
  .dsh-mobile-control__account-pairing{grid-template-columns:1fr}
  .dsh-mobile-control__account-qr-frame{justify-self:center}
  .dsh-mobile-control__account-input-row{grid-template-columns:1fr}
  .dsh-mobile-control__account-use-current{min-height:36px}
}
/* Keep secondary copy readable at the 440px panel width; no deeper than 9.5px. */
.dsh-mobile-control__overview-label{font-size:9.5px}
.dsh-mobile-control__overview-meta{font-size:8.5px;letter-spacing:-.01em}
.dsh-mobile-control__header-subtitle{font-size:10.5px}
.dsh-mobile-control__account-subtitle{font-size:10px}
.dsh-mobile-control__account-intro{font-size:11px}
.dsh-mobile-control__account-step{font-size:10px}
.dsh-mobile-control__account-detail dt{font-size:10px}
.dsh-mobile-control__account-detail dd,.dsh-mobile-control__account-detail dd code{font-size:10px}
.dsh-mobile-control__account-expiry{font-size:9.5px}
.dsh-mobile-control__account-code-label{font-size:9px}
.dsh-mobile-control__account-mini{font-size:10px}
.dsh-mobile-control__account-action{font-size:10.5px}
.dsh-mobile-control__provider-description{font-size:10.5px}
.dsh-mobile-control__access-link{font-size:11px}
.dsh-mobile-control__status{font-size:11px}
.dsh-mobile-control__header{position:sticky;top:-1px;z-index:20;background:var(--dsw-alias-bg-layer-1,#fff);padding-top:2px;border-radius:0 0 12px 12px}
.dsh-mobile-control__switcher{grid-template-columns:repeat(3,1fr)}
.dsh-mobile-control__panel [hidden]{display:none!important}
/* Dark theme: keep the floating panel opaque even when DSH uses glass surfaces. */
.dsh-mobile-control__panel[data-mst-theme="dark"]{
  color-scheme:dark;
  --dsw-alias-bg-layer-1:#0f172a;
  --dsw-alias-bg-layer-2:#162033;
  --dsw-alias-bg-layer-3:#1e2b40;
  --dsw-alias-border-l2:#2a394f;
  --dsw-alias-border-l3:#3a4d68;
  --dsw-alias-interactive-bg-active:#183153;
  --dsw-alias-interactive-bg-hover:#1a273a;
  --dsw-alias-interactive-bg-hover-danger:#3a1d24;
  --dsw-alias-interactive-bg-hover-solid:#1a273a;
  --dsw-alias-label-primary:#f1f5f9;
  --dsw-alias-label-primary-bluish:#82b7ff;
  --dsw-alias-label-secondary:#a9b7c9;
  --dsw-alias-label-tertiary:#7f90a6;
  --dsw-alias-state-business-primary:#82b7ff;
  --dsw-alias-state-business-tertiary:#182b44;
  --dsw-alias-state-error-primary:#fb7185;
  --dsw-alias-state-error-secondary:#3a1d24;
  --dsw-alias-state-success-primary:#34d399;
  --dsw-alias-state-success-tertiary:#102b23;
  --dsw-alias-state-warn-label:#fbbf24;
  --dsw-alias-state-warn-primary:#f59e0b;
  --dsw-alias-state-warn-tertiary:#3a2b12;
  background:#0b1220;
  border-color:#27364b;
  box-shadow:0 28px 80px rgb(0 0 0 / 58%),0 0 0 1px rgb(255 255 255 / 3%) inset;
}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__header{background:#0b1220}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__switcher{background:#0b1524;border-color:#243247}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__tab.is-active{background:#1a283c;border-color:#31435b;box-shadow:0 3px 12px rgb(0 0 0 / 28%)}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-card{background:#101c2e;border-color:#27374d;box-shadow:0 12px 28px rgb(0 0 0 / 24%),0 0 0 1px rgb(255 255 255 / 2%) inset}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-status{background:#0c1726}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__status.is-running{background:#0f2a24;color:#79e0b9}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-badge.is-on,
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-connection-badge.is-on{background:#10302a;color:#6ee7b7}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-badge.is-pending,
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-connection-badge.is-off{background:#3a2b12;color:#fcd34d}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-badge.is-attention{background:#3a1d24;color:#fda4af}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-code-card{background:#0d1d35;border-color:#3d6fbd}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-code-value{color:#9dc7ff}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-expiry.is-expiring{color:#fda4af}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-logout{border-color:#5c2b36;color:#fda4af}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-logout:hover{background:#3a1d24;border-color:#82414e}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-copy.is-copied{color:#6ee7b7}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__icon-button.is-copied{background:#10302a;border-color:#2b6e5c;color:#6ee7b7}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__provider.is-selected{background:linear-gradient(180deg,#14263e,#111c2e);border-color:#3f83e8;box-shadow:0 10px 24px rgb(0 0 0 / 26%),0 0 0 1px rgb(63 131 232 / 28%) inset}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__provider-badge{background:#182b44;color:#93c5fd}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__provider-badge.is-cpolar{background:#102b23;color:#6ee7b7}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__provider-badge.is-frp{background:#1e2b40;color:#a9b7c9}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__state-badge.is-ready{background:#102b23;color:#6ee7b7}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__state-badge.is-busy{background:#182b44;color:#93c5fd}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__state-badge.is-attention{background:#3a2b12;color:#fcd34d}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-qr-frame{background:#fff;border-color:#3a4d68}
@keyframes dsh-overview-spin{to{transform:rotate(360deg)}}
@keyframes dsh-overview-pulse{0%,100%{opacity:1}50%{opacity:.45}}
@media (prefers-reduced-motion:reduce){
  .dsh-mobile-control__overview-tile,.dsh-mobile-control__icon-button,.dsh-mobile-control__primary,.dsh-mobile-control__secondary{transition:none}
  .dsh-mobile-control__overview-refresh.is-spinning svg,.dsh-mobile-control__overview-tile.is-pending .dsh-mobile-control__overview-dot{animation:none}
}

/* Yuyuan native surface: paper / charcoal, terminal marks, no synthetic glow. */
.dsh-mobile-control__panel{
  --mst-ink:#171914;
  --mst-console:#171914;
  --mst-paper:#f6f6f1;
  --mst-card:#fdfdf9;
  --mst-rule:#dfe2d8;
  --mst-muted:#6e7467;
  --mst-leaf:#5f8f55;
  --mst-leaf-soft:#edf4e9;
  --dsw-alias-label-primary:#1f211c;
  --dsw-alias-label-secondary:#666d5f;
  --dsw-alias-label-tertiary:#959b8d;
  --dsw-alias-label-primary-bluish:#4f7448;
  --dsw-alias-state-business-primary:#6f9a63;
  --dsw-alias-state-business-tertiary:#edf4e9;
  --dsw-alias-bg-layer-1:#f6f6f1;
  --dsw-alias-bg-layer-2:#fdfdf9;
  --dsw-alias-bg-layer-3:#efefe8;
  --dsw-alias-border-l2:#dfe2d8;
  --dsw-alias-border-l3:#cdd1c3;
  --dsw-alias-interactive-bg-hover:#f0f2e9;
  --dsw-alias-interactive-bg-active:#e8ebe0;
  background-color:var(--mst-paper);
  border-color:var(--mst-rule);
  color:var(--mst-ink);
  box-shadow:0 18px 48px rgb(18 20 15 / 16%),0 2px 7px rgb(18 20 15 / 6%);
}
.dsh-mobile-control__panel[data-mst-theme="dark"]{
  --mst-ink:#f2f3ea;
  --mst-console:#0d0e0b;
  --mst-paper:#141512;
  --mst-card:#1b1c18;
  --mst-rule:#2b2d26;
  --mst-muted:#a7ac9c;
  --mst-leaf:#9acb8c;
  --mst-leaf-soft:#20271c;
  --dsw-alias-label-primary:#f2f3ea;
  --dsw-alias-label-secondary:#a7ac9c;
  --dsw-alias-label-tertiary:#7d8374;
  --dsw-alias-label-primary-bluish:#a8d399;
  --dsw-alias-state-business-primary:#9acb8c;
  --dsw-alias-state-business-tertiary:#20271c;
  --dsw-alias-bg-layer-1:#181915;
  --dsw-alias-bg-layer-2:#1b1c18;
  --dsw-alias-bg-layer-3:#23251f;
  --dsw-alias-border-l2:#2b2d26;
  --dsw-alias-border-l3:#3a3d34;
  --dsw-alias-interactive-bg-hover:#22241e;
  --dsw-alias-interactive-bg-active:#2a2d25;
  --dsw-alias-state-success-primary:#8fc884;
  --dsw-alias-state-success-tertiary:#1f2a1b;
  --dsw-alias-state-warn-primary:#d5a84f;
  --dsw-alias-state-warn-tertiary:#2e2818;
  --dsw-alias-state-error-primary:#e08b86;
  --dsw-alias-state-error-secondary:#2e1d1b;
  background-color:var(--mst-paper);
  border-color:var(--mst-rule);
  color:var(--mst-ink);
  box-shadow:0 22px 58px rgb(0 0 0 / 42%),0 1px 0 rgb(255 255 255 / 4%) inset;
}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__header{background:var(--mst-paper)}
.dsh-mobile-control__header{background:var(--mst-paper);border-radius:0}
.dsh-mobile-control__brand-mark{
  position:relative;width:36px;height:36px;padding:2px;border:1px solid var(--mst-rule);
  border-radius:11px;background:#f5f6f0;box-shadow:none;overflow:visible;
}
.dsh-mobile-control__brand-image{display:block;width:100%;height:100%;border-radius:8px;object-fit:cover}
.dsh-mobile-control__brand-terminal{
  position:absolute;right:-5px;bottom:-5px;padding:1px 3px;border:1px solid var(--mst-rule);
  border-radius:4px;background:var(--mst-console);color:#f5f6f0;font:700 7px/1.2 ui-monospace,SFMono-Regular,Consolas,monospace;
  letter-spacing:-.02em;box-shadow:0 1px 3px rgb(0 0 0 / 16%);
}
.dsh-mobile-control__header-copy h2{font:650 17px/1.25 system-ui,sans-serif;letter-spacing:-.01em}
.dsh-mobile-control__trigger-brand{display:block;flex:none;width:18px;height:18px;border-radius:5px;object-fit:cover;background:#f5f6f0}
.dsh-mobile-control__trigger.is-rail .dsh-mobile-control__trigger-brand{width:20px;height:20px}
.dsh-mobile-control__diagnostic-entry{background:var(--dsw-alias-bg-layer-2);border-color:var(--mst-rule);color:var(--dsw-alias-label-secondary)!important;font-weight:600!important}
.dsh-mobile-control__diagnostic-entry:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)!important}
.dsh-mobile-control__overview{
  padding:12px;border:1px solid var(--mst-rule);border-radius:15px;
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:none;
}
.dsh-mobile-control__overview::after{display:none}
.dsh-mobile-control__overview-eyebrow{
  color:var(--dsw-alias-label-secondary);font:600 9px/1.2 system-ui;letter-spacing:0;text-transform:none;
}
.dsh-mobile-control__overview-title{color:var(--dsw-alias-label-primary);font:650 13px/1.3 system-ui;letter-spacing:0}
.dsh-mobile-control__overview-refresh{
  border-color:var(--mst-rule);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);box-shadow:none;
}
.dsh-mobile-control__overview-refresh:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mobile-control__overview-grid{gap:6px}
.dsh-mobile-control__overview-tile{
  min-height:76px;border-color:var(--mst-rule);border-radius:10px;
  background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:none;
}
.dsh-mobile-control__overview-tile:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);transform:none}
.dsh-mobile-control__overview-tile.is-current{border-color:var(--mst-leaf);background:var(--mst-leaf-soft);box-shadow:none}
.dsh-mobile-control__overview-tile-head{color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__overview-label{font:600 9.5px/1.3 system-ui;letter-spacing:0}
.dsh-mobile-control__overview-value{color:var(--dsw-alias-label-primary);font:650 13px/1.25 system-ui;letter-spacing:-.01em}
.dsh-mobile-control__overview-meta{color:var(--dsw-alias-label-tertiary);font:500 8.5px/1.35 system-ui}
.dsh-mobile-control__overview-dot{width:6px;height:6px;box-shadow:none}
.dsh-mobile-control__overview-tile.is-on .dsh-mobile-control__overview-dot{background:#6e9c63;box-shadow:none}
.dsh-mobile-control__overview-tile.is-pending .dsh-mobile-control__overview-dot{background:#c4943f;box-shadow:none}
.dsh-mobile-control__overview-tile.is-attention .dsh-mobile-control__overview-dot{background:#bf6b64;box-shadow:none}
.dsh-mobile-control__switcher{border-color:var(--mst-rule);background:var(--dsw-alias-bg-layer-1);box-shadow:none}
.dsh-mobile-control__tab{border-radius:8px;font-weight:600}
.dsh-mobile-control__tab.is-active{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:none;border-color:var(--mst-rule)}
.dsh-mobile-control__account-card{
  border-color:var(--mst-rule);border-radius:15px;background:var(--dsw-alias-bg-layer-1);box-shadow:none;
}
.dsh-mobile-control__account-avatar{
  border:1px solid var(--mst-rule);border-radius:10px;background:var(--mst-console);box-shadow:none;overflow:hidden;
}
.dsh-mobile-control__account-title{font:650 13px/1.3 system-ui;letter-spacing:0}
.dsh-mobile-control__account-badge{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--mst-rule);font-weight:600}
.dsh-mobile-control__account-intro{color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__account-status{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--mst-rule);border-radius:9px}
.dsh-mobile-control__account-start{
  width:100%;min-height:42px;border-radius:9px;font:600 12px/1.2 system-ui;letter-spacing:0;
}
.dsh-mobile-control__primary{
  border:1px solid var(--mst-console);border-radius:9px;background:var(--mst-console);color:#f7f7ef;box-shadow:none;
  font-weight:600;transition:background-color 140ms ease,border-color 140ms ease;
}
.dsh-mobile-control__primary:hover:not(:disabled){border-color:#2b2e26;background:#2b2e26;box-shadow:none}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__primary{
  border-color:var(--mst-leaf);background:var(--mst-leaf);color:#162012;
}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__primary:hover:not(:disabled){border-color:#aeda9f;background:#aeda9f}
.dsh-mobile-control__secondary{
  border-color:var(--mst-rule);border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:none;
}
.dsh-mobile-control__secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control button:focus-visible,.dsh-mobile-control a:focus-visible,.dsh-mobile-control input:focus-visible,.dsh-mobile-control select:focus-visible,.dsh-mobile-control summary:focus-visible{outline:2px solid rgb(143 200 132 / 45%);outline-offset:2px}
.dsh-mobile-control__access-link{color:var(--dsw-alias-label-primary-bluish)}
.dsh-mobile-control__account-code-card{border-color:var(--dsw-alias-border-l3);border-radius:9px;background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__account-code-value{color:var(--dsw-alias-label-primary);letter-spacing:.14em}
.dsh-mobile-control__account-copy:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__account-details{border-color:var(--mst-rule);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__account-detail{border-bottom-color:var(--mst-rule)}
.dsh-mobile-control__provider.is-selected{border-color:var(--mst-leaf);background:var(--dsw-alias-bg-layer-2);box-shadow:none}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__provider.is-selected{
  border-color:var(--mst-leaf);background:var(--dsw-alias-bg-layer-2);box-shadow:none;
}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-card{background:var(--dsw-alias-bg-layer-1);border-color:var(--mst-rule);box-shadow:none}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-status{background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-code-card{background:var(--dsw-alias-bg-layer-2);border-color:var(--mst-rule)}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-code-value{color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__account-avatar{background:var(--mst-console);border-color:var(--mst-rule);color:#f5f6f0}

/* Desktop workspace: navigation on the left, the active task and its QR/actions on the right. */
.dsh-mobile-control__panel{display:flex;box-sizing:border-box;width:min(880px,calc(100vw - 40px));height:min(760px,calc(100vh - 120px));max-height:min(760px,calc(100vh - 120px));flex-direction:column;padding:0;overflow:hidden}
.dsh-mobile-control__header{position:relative;top:auto;flex:none;margin:0;padding:15px 18px 13px;border-bottom:1px solid var(--mst-rule,#dfe2d8);border-radius:22px 22px 0 0;background:var(--mst-paper,#f6f6f1)}
.dsh-mobile-control__shell{display:grid;min-height:0;flex:1;grid-template-columns:264px minmax(0,1fr);overflow:hidden}
.dsh-mobile-control__sidebar{display:flex;min-width:0;flex-direction:column;gap:12px;padding:14px;overflow-y:auto;border-right:1px solid var(--mst-rule,#dfe2d8);background:color-mix(in srgb,var(--mst-paper,#f6f6f1) 88%,#fff 12%);scrollbar-width:thin}
.dsh-mobile-control__workspace{min-width:0;min-height:0;max-height:100%;padding:16px 18px 20px;overflow-y:auto;scrollbar-width:thin}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview{padding:12px}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid>.dsh-mobile-control__overview-tile:last-child{grid-column:1/-1}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-tile{min-height:66px;padding:8px}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-value{font-size:12px}
.dsh-mobile-control__sidebar .dsh-mobile-control__switcher{margin:0;grid-template-columns:1fr;gap:3px;padding:4px}
.dsh-mobile-control__sidebar .dsh-mobile-control__tab{min-height:38px;justify-content:flex-start;padding:0 10px;text-align:left}
.dsh-mobile-control__sidebar .dsh-mobile-control__tab.is-active{box-shadow:0 1px 3px rgb(15 23 42 / 8%)}
.dsh-mobile-control__view.is-split{display:grid;grid-template-columns:minmax(0,1fr) 238px;gap:16px;align-items:start}
.dsh-mobile-control__pane-main{min-width:0}
.dsh-mobile-control__pane-rail{position:sticky;top:0;display:flex;min-width:0;flex-direction:column;gap:2px;align-self:start;padding:13px;border:1px solid var(--mst-rule,#dfe2d8);border-radius:15px;background:var(--dsw-alias-bg-layer-2,#fdfdf9);box-shadow:0 3px 12px rgb(22 25 18 / 4%)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr{margin:0 0 10px;padding:4px 0 0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{width:100%;max-width:190px;height:auto;padding:9px;border:1px solid var(--mst-rule,#dfe2d8);border-radius:14px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__intro{margin:0 0 9px;text-align:left}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status{margin-bottom:10px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions{display:grid;grid-template-columns:1fr;gap:7px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions button{width:100%;min-height:40px;padding:8px 10px;white-space:normal}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage-row{flex-direction:column;gap:6px;margin-top:9px;padding-top:9px;border-top:1px solid var(--mst-rule,#dfe2d8)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage{width:100%;flex:none;min-height:34px;text-align:left;padding:7px 9px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__devices{max-height:190px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device{align-items:center;padding:8px 0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-label{font-size:11.5px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-meta{font-size:10px}
.dsh-mobile-control__remote-workspace{display:grid;grid-template-columns:minmax(0,1fr);gap:0;padding:0;border:0;background:transparent;box-shadow:none}
.dsh-mobile-control__remote-workspace>.dsh-mobile-control__pane-main{display:flex;flex-direction:column;gap:2px}
.dsh-mobile-control__remote-workspace>.dsh-mobile-control__pane-rail{margin:0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status{background:var(--dsw-alias-bg-layer-1,#f6f6f1)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__state-badge{display:none}
.dsh-mobile-control__pane-rail .dsh-mobile-control__remote-address{display:none}
.dsh-mobile-control__lan-setup{margin-bottom:10px}
.dsh-mobile-control__view.is-diagnostics,.dsh-mobile-control__view.is-account{max-width:100%}
.dsh-mobile-control__account-card{margin-bottom:0}

/* Yuyuan workspace, refined: a calm three-part layout with independent
   scrolling so the QR/actions never disappear while the left content moves. */
.dsh-mobile-control__panel{width:min(920px,calc(100vw - 40px));height:min(720px,calc(100vh - 120px));max-height:min(720px,calc(100vh - 120px));container-type:inline-size}
.dsh-mobile-control__shell{grid-template-columns:236px minmax(0,1fr)}
.dsh-mobile-control__workspace{overflow:hidden;padding:0}
.dsh-mobile-control__view.is-split{box-sizing:border-box;height:100%;padding:16px;grid-template-columns:minmax(0,1fr) 286px;gap:18px;align-items:stretch}
.dsh-mobile-control__pane-main{display:flex;min-width:0;flex-direction:column;gap:12px;overflow-y:auto;padding:2px 4px 18px 0;scrollbar-width:thin}
.dsh-mobile-control__pane-rail{position:static;display:flex;min-width:0;min-height:0;max-height:100%;flex-direction:column;gap:8px;align-self:stretch;overflow-y:auto;padding:12px;border:1px solid var(--mst-rule);border-radius:16px;background:var(--dsw-alias-bg-layer-1);box-shadow:none;scrollbar-width:thin}
.dsh-mobile-control__pane-head{display:flex;flex-direction:column;gap:3px;padding:2px 2px 0}
.dsh-mobile-control__pane-title{margin:0;color:var(--mst-ink);font:650 16px/1.35 ui-rounded,system-ui,sans-serif;letter-spacing:-.01em}
.dsh-mobile-control__pane-hint{margin:0;color:var(--dsw-alias-label-secondary);font:12px/1.55 system-ui}
.dsh-mobile-control__lan-card{padding:12px 13px;border:1px solid var(--mst-rule);border-radius:14px;background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__lan-card-title{margin:0 0 3px;color:var(--mst-ink);font:650 11px/1.4 system-ui;letter-spacing:.02em}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-list{margin:0}
.dsh-mobile-control__lan-card .dsh-mobile-control__access{display:grid;grid-template-columns:74px minmax(0,1fr) 30px;align-items:center;gap:6px;margin:0;padding:9px 0;border-bottom:1px solid var(--mst-rule)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access:last-child{border-bottom:0;padding-bottom:2px}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-link{font:11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--mst-ink)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy{width:28px;min-width:28px;height:28px;min-height:28px;border-radius:7px}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy .dsh-mobile-control__icon svg{width:13px;height:13px}
.dsh-mobile-control__lan-meta-row{display:flex;flex-direction:column;gap:8px}
.dsh-mobile-control__extensions{align-self:flex-start;margin:0;padding:5px 9px;border-radius:999px;background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-label-secondary);font-size:10.5px}
.dsh-mobile-control__pane-main>.dsh-mobile-control__details{margin:0;padding:10px 12px;border:1px solid var(--mst-rule);border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__pair-card{display:flex;flex-direction:column;gap:7px;padding:11px;border:1px solid var(--mst-rule);border-radius:14px;background:var(--dsw-alias-bg-layer-2)}
.dsh-mobile-control__pair-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.dsh-mobile-control__pair-card-copy{display:flex;min-width:0;flex-direction:column;gap:2px}
.dsh-mobile-control__pair-card-title{margin:0;color:var(--mst-ink);font:650 13px/1.35 system-ui}
.dsh-mobile-control__pair-card-hint{margin:0;color:var(--dsw-alias-label-secondary);font:10px/1.4 system-ui}
.dsh-mobile-control__pair-secret{box-sizing:border-box;width:100%;min-width:0;padding:6px 8px;border:1px solid var(--mst-rule);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--mst-ink);font:9.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0;direction:ltr;text-align:left;user-select:all}
.dsh-mobile-control__pair-secret:focus{outline:2px solid var(--mst-leaf);outline-offset:1px}
.dsh-mobile-control__pair-card-badge{flex:none;padding:2px 6px;border-radius:6px;background:var(--mst-leaf-soft);color:var(--dsw-alias-label-primary-bluish);font:650 10px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr{display:grid;margin:0;padding:8px;place-items:center;border:1px solid var(--mst-rule);border-radius:12px;background:var(--mst-card)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{width:100%;max-width:156px;height:auto;padding:0;border:0;border-radius:6px;background:#fff}
.dsh-mobile-control__qr-hint{margin:0;color:var(--dsw-alias-label-secondary);font:10.5px/1.45 system-ui;text-align:center}
.dsh-mobile-control__qr-refresh{display:block;width:100%;min-height:30px;margin:0;padding:5px 8px;border:1px solid var(--mst-rule);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:11px/1.3 system-ui;cursor:pointer}
.dsh-mobile-control__qr-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--mst-ink)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status{box-sizing:border-box;margin:0;padding:7px 9px;border-radius:8px;background:var(--mst-leaf-soft);color:var(--dsw-alias-label-secondary);font:10.5px/1.45 system-ui}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin:0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions button{width:100%;min-height:38px;padding:8px 7px;border-radius:9px;white-space:normal;font-size:11px;line-height:1.3}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions .dsh-mobile-control__primary{grid-column:1/-1;min-height:40px;background:var(--mst-leaf);border-color:var(--mst-leaf);color:#fff;font-weight:650}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__pane-rail .dsh-mobile-control__actions .dsh-mobile-control__primary{background:var(--mst-leaf);color:#102014}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage-row{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin:0;padding:0;border-top:0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage{width:100%;min-height:32px;padding:6px 8px;border-radius:8px;text-align:center;font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__device-section{display:flex;min-height:0;flex-direction:column;gap:4px;padding-top:2px}
.dsh-mobile-control__device-section-head{display:flex;align-items:center;justify-content:space-between;padding:0 2px}
.dsh-mobile-control__device-section-title{margin:0;color:var(--mst-ink);font:650 11px/1.4 system-ui}
.dsh-mobile-control__pane-rail .dsh-mobile-control__devices{max-height:132px;overflow-y:auto;margin:0;padding:0;border:0;border-radius:0;background:transparent;scrollbar-width:thin}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device{display:grid;grid-template-columns:28px minmax(0,1fr) auto;align-items:center;gap:1px 8px;padding:8px 2px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device+.dsh-mobile-control__device{border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__device-icon{display:grid;grid-row:1/3;width:26px;height:26px;place-items:center;border:1px solid var(--mst-rule);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__device-icon svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-label{grid-column:2;font-size:11px;line-height:1.35}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-meta{grid-column:2;font-size:9.5px;line-height:1.4;color:var(--dsw-alias-label-secondary)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-revoke{grid-row:1/3;min-height:28px;padding:3px 7px;border-color:var(--mst-rule);border-radius:7px;color:var(--dsw-alias-label-secondary);font-size:10px}
.dsh-mobile-control__pane-rail .dsh-mobile-control__device-revoke:hover{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dsh-mobile-control__rail-footer{display:flex;justify-content:center;margin-top:auto;padding-top:4px}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary{min-height:28px;padding:4px 8px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:10px}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary:hover{color:var(--dsw-alias-state-error-primary);background:transparent}

@container (max-width:720px){
  .dsh-mobile-control__shell{grid-template-columns:1fr;overflow-y:auto}
  .dsh-mobile-control__sidebar{overflow:visible;border-right:0;border-bottom:1px solid var(--mst-rule);padding:12px 14px}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid{grid-template-columns:repeat(3,minmax(0,1fr))}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid>.dsh-mobile-control__overview-tile:last-child{grid-column:auto}
  .dsh-mobile-control__sidebar .dsh-mobile-control__switcher{grid-template-columns:repeat(3,1fr)}
  .dsh-mobile-control__sidebar .dsh-mobile-control__tab{justify-content:center;padding:0 6px;text-align:center}
  .dsh-mobile-control__workspace{overflow:visible}
  .dsh-mobile-control__view.is-split{height:auto;grid-template-columns:1fr;gap:14px;padding:14px}
  .dsh-mobile-control__pane-main{overflow:visible;padding:0}
  .dsh-mobile-control__pane-rail{max-height:none;overflow:visible;order:-1}
}

@media (max-width:760px){
  .dsh-mobile-control__panel{width:calc(100vw - 24px);height:calc(100vh - 96px);max-height:calc(100vh - 96px);border-radius:20px}
  .dsh-mobile-control__header{padding:13px 14px 11px;border-radius:20px 20px 0 0}
  .dsh-mobile-control__shell{grid-template-columns:1fr;overflow-y:auto}
  .dsh-mobile-control__sidebar{overflow:visible;border-right:0;border-bottom:1px solid var(--mst-rule,#dfe2d8);padding:12px 14px}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid{grid-template-columns:repeat(3,minmax(0,1fr))}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid>.dsh-mobile-control__overview-tile:last-child{grid-column:auto}
  .dsh-mobile-control__sidebar .dsh-mobile-control__switcher{grid-template-columns:repeat(3,1fr)}
  .dsh-mobile-control__sidebar .dsh-mobile-control__tab{justify-content:center;padding:0 6px;text-align:center}
  .dsh-mobile-control__workspace{overflow:visible;padding:14px}
  .dsh-mobile-control__view.is-split{grid-template-columns:1fr;gap:14px}
  .dsh-mobile-control__pane-rail{position:static;order:-1}
}
@media (max-width:420px){
  .dsh-mobile-control__sidebar{padding:10px 12px}
  .dsh-mobile-control__workspace{padding:12px}
  .dsh-mobile-control__pane-rail{padding:11px}
  .dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{max-width:170px}
}

/* ==========================================================================
   Flat console: one surface, thin rules, compact rows. No nested cards.
   ========================================================================== */
.dsh-mobile-control__panel{
  width:min(1000px,calc(100vw - 24px));
  height:min(720px,calc(100vh - 24px));
  max-height:min(720px,calc(100vh - 24px));
  border:1px solid var(--mst-rule);
  border-radius:16px;
  background:var(--dsw-alias-bg-layer-1);
  box-shadow:0 24px 70px rgb(0 0 0 / 40%),0 2px 6px rgb(0 0 0 / 18%);
}
.dsh-mobile-control__header{min-height:56px;padding:0 18px;background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--mst-rule)}
.dsh-mobile-control__header-copy{gap:1px}
.dsh-mobile-control__header-copy h2{font:650 16px/1.3 system-ui;letter-spacing:-.01em}
.dsh-mobile-control__header-subtitle{margin:0;color:var(--dsw-alias-label-tertiary);font:500 10.5px/1.4 system-ui;letter-spacing:0}
.dsh-mobile-control__header-actions{gap:6px}
.dsh-mobile-control__diagnostic-entry,.dsh-mobile-control__close{min-height:28px;padding:0 10px;border-radius:7px;font-size:10.5px}
.dsh-mobile-control__brand-mark{width:30px;height:30px}
.dsh-mobile-control__shell{grid-template-columns:208px minmax(0,1fr)}
.dsh-mobile-control__sidebar{padding:16px 12px 12px;gap:12px;border-right:1px solid var(--mst-rule);background:var(--dsw-alias-bg-layer-1)}
.dsh-mobile-control__workspace{overflow:hidden;padding:0;background:var(--dsw-alias-bg-layer-1)}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview{padding:0;border:0;border-radius:0;background:transparent}
.dsh-mobile-control__overview-head{align-items:center;margin:0 0 5px;padding:0 7px}
.dsh-mobile-control__overview-heading{gap:0}
.dsh-mobile-control__overview-eyebrow{display:none}
.dsh-mobile-control__overview-title{order:1;color:var(--dsw-alias-label-tertiary);font:600 10px/1.4 system-ui;letter-spacing:.09em;text-transform:uppercase}
.dsh-mobile-control__overview-refresh{width:22px;height:22px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary)}
.dsh-mobile-control__overview-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid{display:flex;flex-direction:column;gap:1px}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-tile,
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid>.dsh-mobile-control__overview-tile:last-child{
  position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"head value" "meta meta";
  gap:1px 8px;min-height:44px;padding:8px 8px 8px 10px;border:0;border-radius:8px;background:transparent;box-shadow:none;text-align:left;
}
.dsh-mobile-control__overview-tile:hover{background:var(--dsw-alias-interactive-bg-hover);border:0;transform:none}
.dsh-mobile-control__overview-tile.is-current{background:var(--mst-leaf-soft);border:0}
.dsh-mobile-control__overview-tile.is-current::before{position:absolute;left:0;top:9px;bottom:9px;width:2px;border-radius:2px;background:var(--mst-leaf);content:""}
.dsh-mobile-control__overview-tile-head{grid-area:head;gap:6px;min-width:0}
.dsh-mobile-control__overview-label{flex:1;color:var(--dsw-alias-label-primary);font:600 11.5px/1.4 system-ui;letter-spacing:0}
.dsh-mobile-control__overview-dot{width:5px;height:5px}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-value{grid-area:value;align-self:center;font:500 9.5px/1.4 system-ui;color:var(--dsw-alias-label-tertiary);letter-spacing:0}
.dsh-mobile-control__sidebar .dsh-mobile-control__overview-meta{grid-area:meta;padding:0;overflow:hidden;color:var(--dsw-alias-label-tertiary);font:400 9px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__sidebar .dsh-mobile-control__switcher{display:none}
.dsh-mobile-control__sidebar-footer{margin-top:auto;padding:12px 7px 0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__sidebar-foot-note{margin:0;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.6 system-ui}
.dsh-mobile-control__view.is-split{height:100%;padding:0;grid-template-columns:minmax(0,1fr) 292px;gap:0;align-items:stretch}
.dsh-mobile-control__pane-main{gap:0;padding:20px 22px 18px;border-right:0}
.dsh-mobile-control__pane-head{gap:3px;padding:0;margin:0 0 14px}
.dsh-mobile-control__pane-title{margin:0;color:var(--dsw-alias-label-primary);font:650 18px/1.3 system-ui;letter-spacing:-.01em}
.dsh-mobile-control__pane-hint{margin:0;max-width:60ch;color:var(--dsw-alias-label-tertiary);font:400 11.5px/1.55 system-ui}
.dsh-mobile-control__lan-card{padding:0;overflow:visible;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__lan-card-title{margin:0;padding:12px 0 0;color:var(--dsw-alias-label-tertiary);font:600 9.5px/1.4 system-ui;letter-spacing:.09em}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-list{margin:0;padding:0}
.dsh-mobile-control__lan-card .dsh-mobile-control__access{grid-template-columns:68px minmax(0,1fr) 24px;gap:8px;margin:0;padding:9px 0;border-bottom:0}
.dsh-mobile-control__lan-card .dsh-mobile-control__access+.dsh-mobile-control__access{border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-label{color:var(--dsw-alias-label-tertiary);font:400 10px/1.4 system-ui}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-link{overflow:hidden;color:var(--dsw-alias-label-primary);font:400 11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy{width:24px;min-width:24px;height:24px;min-height:24px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__lan-meta-row{flex-direction:row;align-items:center;justify-content:space-between;gap:12px;margin:9px 0 0}
.dsh-mobile-control__extensions{align-self:center;margin:0;padding:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.4 system-ui}
.dsh-mobile-control__pane-main>.dsh-mobile-control__details{margin:10px 0 0;padding:9px 0 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__pane-main>.dsh-mobile-control__details summary{color:var(--dsw-alias-label-tertiary);font:400 10px/1.4 system-ui}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-section{gap:0;margin:14px 0 0;padding:12px 0 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-section-head{padding:0}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-section-title{color:var(--dsw-alias-label-tertiary);font:600 9.5px/1.4 system-ui;letter-spacing:.09em}
.dsh-mobile-control__pane-main .dsh-mobile-control__devices{display:flex;max-height:none;overflow:visible;flex-direction:column;margin:0;padding:0}
.dsh-mobile-control__pane-main .dsh-mobile-control__device{grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:9px;padding:8px 0}
.dsh-mobile-control__pane-main .dsh-mobile-control__device+.dsh-mobile-control__device{border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-icon{display:none}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-label{display:block;overflow:hidden;color:var(--dsw-alias-label-primary);font:500 11.5px/1.4 system-ui;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-meta{display:block;overflow:hidden;color:var(--dsw-alias-label-tertiary);font:400 9px/1.45 system-ui;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-revoke{min-height:24px;padding:2px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.3 system-ui}
.dsh-mobile-control__pane-main .dsh-mobile-control__device-revoke:hover{background:var(--dsw-alias-state-error-tertiary,transparent);color:var(--dsw-alias-state-error-primary)}
.dsh-mobile-control__strategy{display:flex;flex-direction:column;gap:0;margin:14px 0 0;padding:12px 0 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__strategy-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 2px}
.dsh-mobile-control__strategy-title{margin:0;color:var(--dsw-alias-label-tertiary);font:600 9.5px/1.4 system-ui;letter-spacing:.09em}
.dsh-mobile-control__strategy-badge{padding:0;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 9px/1.4 system-ui;letter-spacing:.04em}
.dsh-mobile-control__strategy-list{display:flex;flex-direction:column}
.dsh-mobile-control__strategy-row{display:grid;grid-template-columns:20px minmax(0,1fr) auto;align-items:baseline;gap:7px;padding:6px 0}
.dsh-mobile-control__strategy-row+.dsh-mobile-control__strategy-row{border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__strategy-step{padding:0;color:var(--dsw-alias-label-tertiary);font:400 9px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.dsh-mobile-control__strategy-copy{display:flex;min-width:0;flex-direction:row;align-items:baseline;gap:8px}
.dsh-mobile-control__strategy-copy strong{flex:none;color:var(--dsw-alias-label-primary);font:500 10.5px/1.5 system-ui}
.dsh-mobile-control__strategy-copy span{overflow:hidden;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.5 system-ui;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__pane-rail{width:auto;max-width:100%;padding:18px;gap:10px;border:0;border-left:1px solid var(--mst-rule);border-radius:0;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 82%,var(--dsw-alias-bg-layer-2) 18%);box-shadow:none;overflow-y:auto}
.dsh-mobile-control__pair-card{gap:8px;padding:0;border:0;border-radius:0;background:transparent}
.dsh-mobile-control__pair-card-head{align-items:center;gap:8px}
.dsh-mobile-control__pair-card-title{color:var(--dsw-alias-label-primary);font:600 12.5px/1.4 system-ui}
.dsh-mobile-control__pair-card-hint{color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.4 system-ui}
.dsh-mobile-control__pair-card-badge{padding:1px 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font:500 8.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.dsh-mobile-control__pair-secret{padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:400 9.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr{display:grid;margin:2px 0 0;padding:11px;place-items:center;border:1px solid var(--mst-rule);border-radius:10px;background:#fff}
.dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{display:block;width:100%;max-width:172px;height:auto;padding:0;border:0;border-radius:2px;background:#fff}
.dsh-mobile-control__qr-hint{margin:0;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.5 system-ui;text-align:center}
.dsh-mobile-control__qr-refresh{min-height:30px;margin:0;padding:5px 8px;border:1px solid var(--mst-rule);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:400 10px/1.3 system-ui}
.dsh-mobile-control__qr-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status{min-height:0;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.5 system-ui}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__pane-rail .dsh-mobile-control__status.is-key{padding:6px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions button{width:100%;min-height:32px;padding:6px;border-radius:7px;white-space:normal;font:400 10px/1.35 system-ui}
.dsh-mobile-control__pane-rail .dsh-mobile-control__actions .dsh-mobile-control__primary{grid-column:1/-1;min-height:40px;border:1px solid var(--mst-leaf);border-radius:8px;background:var(--mst-leaf);color:#fff;font:600 11.5px/1.3 system-ui;letter-spacing:0}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__pane-rail .dsh-mobile-control__actions .dsh-mobile-control__primary{background:var(--mst-leaf);color:#0f1a12}
.dsh-mobile-control__pair-note{margin:0;padding:8px 0 0;border-top:1px solid var(--mst-rule);color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.55 system-ui}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage-row{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0;padding:0;border-top:0}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage{width:100%;min-height:28px;padding:4px 6px;border:1px solid var(--mst-rule);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:400 9.5px/1.3 system-ui;text-align:center}
.dsh-mobile-control__pane-rail .dsh-mobile-control__manage:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__pair-steps{display:flex;flex-direction:column;gap:0;margin-top:auto;padding:11px 0 0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__pair-steps-title{color:var(--dsw-alias-label-tertiary);font:600 9px/1.4 system-ui;letter-spacing:.09em;text-transform:uppercase}
.dsh-mobile-control__pair-step{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:center;gap:6px;padding:5px 0 0}
.dsh-mobile-control__pair-step-number{display:grid;width:14px;height:14px;place-items:center;border:1px solid var(--mst-rule);border-radius:50%;color:var(--dsw-alias-label-tertiary);font:500 8px/1 system-ui}
.dsh-mobile-control__pair-step-label{color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.45 system-ui}
.dsh-mobile-control__rail-footer{margin-top:0;padding-top:8px;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary{min-height:26px;padding:3px 6px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.3 system-ui}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary:hover{color:var(--dsw-alias-state-error-primary);background:transparent}
.dsh-mobile-control__remote-rail-head{padding:0 0 10px;border-bottom:1px solid var(--mst-rule)}
.dsh-mobile-control__remote-rail-title{margin:0 0 3px;color:var(--dsw-alias-label-primary);font:600 12.5px/1.4 system-ui}
.dsh-mobile-control__remote-rail-hint{margin:0;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.55 system-ui}
.dsh-mobile-control__remote-qr-empty{display:grid;place-items:center;gap:4px;min-height:132px;margin:2px 0;padding:16px 12px;border:1px dashed var(--mst-rule);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 55%,transparent);text-align:center}
.dsh-mobile-control__remote-qr-empty-title{color:var(--dsw-alias-label-secondary);font:500 10.5px/1.4 system-ui}
.dsh-mobile-control__remote-qr-empty-hint{max-width:22ch;color:var(--dsw-alias-label-tertiary);font:400 9px/1.5 system-ui}
.dsh-mobile-control__pane-rail:has(.dsh-mobile-control__qr:not([hidden])) .dsh-mobile-control__remote-qr-empty{display:none}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__pane-main{gap:0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__intro{margin:0 0 12px;color:var(--dsw-alias-label-tertiary);font:400 11px/1.55 system-ui}
.dsh-mobile-control__provider-section{margin:0;padding:0;border:0}
.dsh-mobile-control__section-title{margin:14px 0 5px;color:var(--dsw-alias-label-tertiary);font:600 9.5px/1.4 system-ui;letter-spacing:.09em}
.dsh-mobile-control__provider-choices{display:flex;flex-direction:column;gap:0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__provider{position:relative;display:grid;grid-template-columns:16px minmax(0,1fr);gap:2px 9px;width:100%;padding:9px 0;border:0;border-bottom:1px solid var(--mst-rule);border-radius:0;background:transparent;text-align:left}
.dsh-mobile-control__provider:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mobile-control__provider[aria-checked="true"]{background:transparent;border-color:var(--mst-rule);box-shadow:none}
.dsh-mobile-control__provider::before{grid-row:1/3;align-self:start;width:12px;height:12px;margin-top:2px;border:1px solid var(--dsw-alias-label-tertiary);border-radius:50%;content:""}
.dsh-mobile-control__provider[aria-checked="true"]::before{border:4px solid var(--mst-leaf)}
.dsh-mobile-control__provider-top{display:flex;grid-column:2;align-items:center;gap:6px;min-width:0}
.dsh-mobile-control__provider-top strong{color:var(--dsw-alias-label-primary);font:500 11.5px/1.4 system-ui}
.dsh-mobile-control__provider-badge{padding:0;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:400 8.5px/1.4 system-ui;letter-spacing:.02em}
.dsh-mobile-control__provider-description{grid-column:2;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.5 system-ui}
.dsh-mobile-control__provider-info-button{width:20px;height:20px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary)}
.dsh-mobile-control__provider-info-glyph{font-size:10px}
.dsh-mobile-control__provider-info-popover{padding:9px 10px;border:1px solid var(--mst-rule);border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:9.5px;line-height:1.5}
.dsh-mobile-control__stage-header{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:14px 0 0;padding:12px 0 8px;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__stage-header .dsh-mobile-control__section-title{margin:0}
.dsh-mobile-control__stage-value{color:var(--dsw-alias-label-primary);font:500 10.5px/1.4 system-ui}
.dsh-mobile-control__state-badge{padding:1px 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font:400 8.5px/1.5 system-ui}
.dsh-mobile-control__provider-setup-body{padding:0;border:0;background:transparent}
.dsh-mobile-control__provider-setup-body>section,
.dsh-mobile-control__cpolar-setup,
.dsh-mobile-control__frp-setup,
.dsh-mobile-control__origin-setup{margin:0;padding:12px 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent;box-shadow:none}
.dsh-mobile-control__frp-group{margin:0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__frp-group>summary{min-height:0;padding:10px 0;color:var(--dsw-alias-label-primary);font:500 10.5px/1.4 system-ui}
.dsh-mobile-control__frp-group[open]>summary{border-bottom:1px solid var(--mst-rule);background:transparent}
.dsh-mobile-control__frp-overview{margin:0 0 8px;padding:9px 0;border:0;border-radius:0;background:transparent}
.dsh-mobile-control__frp-overview-mark{width:22px;height:22px;font-size:10px}
.dsh-mobile-control__frp-overview-body strong{font-size:10.5px}
.dsh-mobile-control__frp-overview-body span{font-size:9.5px}
.dsh-mobile-control__frp-step{padding:10px 0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__pane-main>.dsh-mobile-control__status{margin:10px 0;padding:8px 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent;color:var(--dsw-alias-label-secondary);font:400 10px/1.5 system-ui}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access{grid-template-columns:76px minmax(0,1fr) 24px;gap:8px;padding:9px 0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access-label{color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.4 system-ui}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access-link{overflow:hidden;color:var(--dsw-alias-label-primary);font:400 11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access-copy{width:24px;min-width:24px;height:24px;min-height:24px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide{margin:12px 0 0;padding:12px 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-title{margin:0 0 4px;font:600 11px/1.4 system-ui;color:var(--dsw-alias-label-primary)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-summary,
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-note{margin:0 0 6px;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.55 system-ui}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-steps{margin:0 0 8px;padding-left:16px;color:var(--dsw-alias-label-tertiary);font:400 9.5px/1.6 system-ui}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__pane-rail .dsh-mobile-control__actions{grid-template-columns:1fr 1fr}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__pane-rail .dsh-mobile-control__actions .dsh-mobile-control__primary{grid-column:1/-1}

@container (max-width:860px){
  .dsh-mobile-control__shell{grid-template-columns:188px minmax(0,1fr)}
  .dsh-mobile-control__view.is-split{grid-template-columns:minmax(0,1fr) 272px}
  .dsh-mobile-control__pane-main{padding:16px 16px 14px}
  .dsh-mobile-control__pane-title{font-size:17px}
  .dsh-mobile-control__pane-rail{padding:14px}
  .dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{max-width:156px}
}

@container (max-width:720px){
  .dsh-mobile-control__shell{grid-template-columns:1fr}
  .dsh-mobile-control__sidebar{border-right:0;border-bottom:1px solid var(--mst-rule);padding:12px}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-grid{flex-direction:row;flex-wrap:wrap}
  .dsh-mobile-control__sidebar .dsh-mobile-control__overview-tile{flex:1 1 150px}
  .dsh-mobile-control__sidebar-footer{display:none}
  .dsh-mobile-control__view.is-split{grid-template-columns:1fr;overflow-y:auto}
  .dsh-mobile-control__pane-main{overflow:visible;padding:16px}
  .dsh-mobile-control__pane-rail{order:-1;border-left:0;border-bottom:1px solid var(--mst-rule);overflow:visible}
  .dsh-mobile-control__pane-rail .dsh-mobile-control__qr img{max-width:164px}
  .dsh-mobile-control__pair-steps{display:none}
}


`

export const CONTROL_V3_STYLES = `
/* Yuyuan control · single-column console. No three-pane shell. */
.dsh-mobile-control__panel{
  display:flex;flex-direction:column;box-sizing:border-box;
  width:min(840px,calc(100vw - 28px));height:min(700px,calc(100vh - 24px));
  max-height:min(700px,calc(100vh - 24px));padding:0;overflow:hidden;
  border:1px solid var(--mst-rule);border-radius:20px;
  background:var(--mst-paper);
  box-shadow:0 28px 80px rgb(0 0 0 / 38%),0 2px 8px rgb(0 0 0 / 16%);
}
.dsh-mobile-control__header{
  display:flex;flex:none;align-items:center;gap:11px;box-sizing:border-box;
  min-height:64px;margin:0;padding:0 22px;
  border-bottom:1px solid var(--mst-rule);background:var(--mst-paper);
}
.dsh-mobile-control__brand-mark{width:32px;height:32px;border-radius:9px;box-shadow:none}
.dsh-mobile-control__header-copy{gap:0}
.dsh-mobile-control__header-copy h2{font:650 17px/1.25 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;letter-spacing:-.015em}
.dsh-mobile-control__header-subtitle{font:400 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--mst-muted)}
.dsh-mobile-control__header-actions{gap:5px}
.dsh-mobile-control__diagnostic-entry,.dsh-mobile-control__close{height:30px;min-height:30px;border-radius:8px;font:500 11px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__diagnostic-entry{padding:0 10px;border:1px solid var(--mst-rule);background:transparent;color:var(--mst-muted)!important}
.dsh-mobile-control__diagnostic-entry:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--mst-ink)!important}
.dsh-mobile-control__close{width:30px;min-width:30px;padding:0;font-size:18px}
.dsh-mobile-control__shell{display:block;flex:1;min-height:0;overflow:hidden}
.dsh-mobile-control__workspace{
  box-sizing:border-box;height:100%;overflow-y:auto;overscroll-behavior:contain;
  padding:0 22px 24px;background:var(--mst-paper);scrollbar-width:thin;
}
.dsh-mobile-control__topbar{
  position:sticky;top:0;z-index:4;display:flex;align-items:center;justify-content:space-between;gap:10px;
  margin:0 -22px;padding:12px 22px 10px;
  border-bottom:1px solid color-mix(in srgb,var(--mst-rule) 65%,transparent);
  background:color-mix(in srgb,var(--mst-paper) 94%,transparent);
  backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
}
.dsh-mobile-control__topbar .dsh-mobile-control__switcher{
  display:inline-flex;gap:2px;margin:0;padding:3px;border:1px solid var(--mst-rule);
  border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 55%,transparent);
}
.dsh-mobile-control__topbar .dsh-mobile-control__tab{
  min-height:28px;padding:0 13px;border:0;border-radius:999px;background:transparent;
  color:var(--mst-muted);font:500 11.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;
  white-space:nowrap;
}
.dsh-mobile-control__topbar .dsh-mobile-control__tab.is-active{background:var(--mst-card);color:var(--mst-ink);box-shadow:0 1px 2px rgb(0 0 0 / 10%)}
.dsh-mobile-control__topbar .dsh-mobile-control__overview{
  display:flex;min-width:0;flex:none;margin:0;padding:0;overflow:visible;
  border:0;border-radius:0;background:transparent;box-shadow:none;color:inherit;
}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-head{display:none}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-grid{display:flex;gap:5px;margin:0}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile{
  display:flex;min-height:26px;align-items:center;gap:5px;padding:0 9px;
  border:1px solid var(--mst-rule);border-radius:999px;background:transparent;box-shadow:none;
}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile:hover{border-color:color-mix(in srgb,var(--mst-leaf) 55%,var(--mst-rule));background:transparent;transform:none}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile.is-current{border-color:color-mix(in srgb,var(--mst-leaf) 45%,var(--mst-rule));background:var(--mst-leaf-soft)}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile.is-current::before{display:none}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile-head{display:flex;align-items:center;gap:4px}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile-head .dsh-mobile-control__icon,
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile-head svg{display:none}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-label{color:var(--mst-muted);font:500 10.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-value{color:var(--mst-ink);font:500 10.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-meta{display:none}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-dot{width:5px;height:5px;background:var(--mst-muted)}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile.is-on .dsh-mobile-control__overview-dot{background:var(--mst-leaf)}
.dsh-mobile-control__topbar .dsh-mobile-control__overview-tile.is-attention .dsh-mobile-control__overview-dot{background:#c2762a}

.dsh-mobile-control__view.is-stack{
  display:flex;flex-direction:column;gap:12px;box-sizing:border-box;
  width:100%;max-width:780px;height:auto;margin:0 auto;padding:14px 0 6px;
  overflow:visible;
}
.dsh-mobile-control__view.is-stack[hidden]{display:none}
.dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-main,
.dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-rail{display:contents}
.dsh-mobile-control__view.is-stack > *{width:100%;max-width:100%;min-width:0}

/* The page title is useful once per view, not three times. */
.dsh-mobile-control__pane-head{order:1;display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:0;padding:2px 2px 0}
.dsh-mobile-control__pane-title{margin:0;color:var(--mst-ink);font:600 15px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;letter-spacing:-.01em}
.dsh-mobile-control__pane-hint{max-width:52ch;margin:0;color:var(--mst-muted);font:400 11.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;text-align:right}

/* Pairing is the hero: copy on the left, QR on the right, one primary action. */
.dsh-mobile-control__pair-card{
  position:relative;order:2;display:grid;
  grid-template-columns:minmax(0,1fr) 164px;
  grid-template-areas:"head qr" "hint qr" "status qr" "actions qr";
  gap:6px 18px;align-items:start;box-sizing:border-box;
  padding:14px 16px;border:1px solid var(--mst-rule);border-radius:16px;
  background:color-mix(in srgb,var(--mst-card) 72%,transparent);
}
.dsh-mobile-control__pair-card-head{grid-area:head;display:flex;align-items:center;gap:7px;min-width:0}
.dsh-mobile-control__pair-card-copy{min-width:0}
.dsh-mobile-control__pair-card-title{margin:0;color:var(--mst-ink);font:600 14px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__pair-card-hint{display:block;margin:3px 0 0;color:var(--mst-muted);font:400 11px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__pair-card-badge{display:none}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr-refresh{
  display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;min-height:26px;margin:0 0 0 auto;padding:0;
  border:1px solid var(--mst-rule);border-radius:7px;background:transparent;color:var(--mst-muted);
}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr-refresh svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr-refresh:hover{color:var(--mst-ink);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr{grid-area:qr;align-self:center;justify-self:end;width:156px;max-width:156px;min-height:156px;margin:0;padding:0;border:0;border-radius:14px;background:transparent;overflow:hidden}
.dsh-mobile-control__qr{background:transparent!important;border:0!important;padding:0!important;box-shadow:none!important}
.dsh-mobile-control__qr::before{display:none!important}
.dsh-mobile-control__qr img{background:transparent!important;padding:0!important;border:0!important;border-radius:0!important}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr{background:transparent!important;border:0!important;padding:0!important}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr img{width:148px;height:148px;padding:0;border:0;border-radius:0;background:transparent}
.dsh-mobile-control__pair-card .dsh-mobile-control__qr-hint{grid-area:hint;margin:0;color:var(--mst-muted);font:400 10.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;text-align:left}
.dsh-mobile-control__pair-card .dsh-mobile-control__status{grid-area:status;margin:0;padding:0;border:0;background:transparent!important;color:var(--mst-muted);font:400 10.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__pair-card .dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__pair-card .dsh-mobile-control__actions{grid-area:actions;display:flex;margin:2px 0 0}
.dsh-mobile-control__pair-card .dsh-mobile-control__primary{
  flex:0 1 230px;min-height:34px;padding:0 15px;border:1px solid var(--mst-leaf);border-radius:9px;
  background:var(--mst-leaf);color:#fff;
  font:600 11.5px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.01em;
}
.dsh-mobile-control__panel[data-mst-theme="dark"] .dsh-mobile-control__pair-card .dsh-mobile-control__primary{color:#0d170f}
.dsh-mobile-control__pair-card .dsh-mobile-control__secondary{display:none}
.dsh-mobile-control__pair-secret{grid-column:1/-1;margin:2px 0 0;padding:7px 9px;border:1px solid var(--mst-rule);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--mst-ink);font:400 10.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}

/* QR: transparent SVG, per-QR random skin, only a soft light halo for scanning. */
.dsh-mobile-control__qr{
  position:relative;display:grid;place-items:center;isolation:isolate;
  box-sizing:border-box;min-height:176px;padding:6px;overflow:hidden;
  border:1px solid var(--mst-rule);border-radius:17px;background:transparent;
}
.dsh-mobile-control__qr::before{
  position:absolute;z-index:-1;inset:14px;border-radius:24px;background:radial-gradient(circle,#fff 0%,#fff 56%,transparent 74%);
  filter:blur(9px);opacity:.94;content:"";
}
.dsh-mobile-control__qr::after{
  position:absolute;right:8px;bottom:5px;z-index:2;padding:1px 5px;border-radius:999px;
  background:rgb(0 0 0 / 52%);color:#cfe9dc;
  font:500 8px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.04em;
  content:"普通";backdrop-filter:blur(4px);
}
.dsh-mobile-control__qr img{position:relative;z-index:1;display:block;width:160px;height:160px;max-width:100%;height:auto;padding:0;border:0;border-radius:0;background:transparent;filter:drop-shadow(0 1px 1px rgb(0 0 0 / 16%))}
.dsh-mobile-control__qr[data-qr-style="anime"]{border:1px solid rgb(228 186 205 / 35%)!important;border-radius:18px!important;background:radial-gradient(120% 120% at 15% 10%,rgb(255 228 236 / 18%) 0%,transparent 46%),radial-gradient(120% 120% at 90% 90%,rgb(203 245 230 / 22%) 0%,transparent 54%)!important}
.dsh-mobile-control__qr[data-qr-style="anime"] img{filter:drop-shadow(0 0 12px rgb(255 201 221 / 28%)) saturate(1.05)}
.dsh-mobile-control__qr[data-qr-style="anime"]::after{background:rgb(30 20 26 / 58%);color:#ffd4e2;content:"二次元"}
.dsh-mobile-control__qr[data-qr-style="manga"]{border:1px solid rgb(238 232 218 / 30%)!important;border-radius:8px!important;background:repeating-linear-gradient(45deg,rgb(255 255 255 / 3%) 0 1px,transparent 1px 7px)!important;box-shadow:none!important}
.dsh-mobile-control__qr[data-qr-style="manga"] img{filter:contrast(1.12) drop-shadow(0 0 9px rgb(240 223 176 / 20%))}
.dsh-mobile-control__qr[data-qr-style="manga"]::after{background:rgb(36 31 16 / 62%);color:#f0dfb0;content:"漫画"}
/* The pairing code floats directly on the panel: no white plate, no badge covering modules. */
.dsh-mobile-control__qr::before,.dsh-mobile-control__qr::after{display:none!important;content:none!important}

.dsh-mobile-control__pair-note{order:3;margin:0;padding:0 2px;color:var(--mst-muted);font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__manage-row{display:none!important}
.dsh-mobile-control__manage-row .dsh-mobile-control__manage{flex:0 0 auto;min-height:28px;padding:0 9px;border:1px solid var(--mst-rule);border-radius:7px;background:transparent;color:var(--mst-muted);font:400 10.5px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__manage-row .dsh-mobile-control__manage:hover{color:var(--mst-ink);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mobile-control__rail-footer{order:10;display:flex;justify-content:flex-start;margin:0;padding:0}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary{min-height:26px;padding:0;border:0;background:transparent;color:var(--mst-muted);font:400 10px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__rail-footer .dsh-mobile-control__secondary:hover{color:var(--dsw-alias-state-error-primary);background:transparent}

/* LAN address: one row, one copy target, no loopback line. */
.dsh-mobile-control__lan-card{
  order:5;box-sizing:border-box;margin:0;padding:0 16px;
  border:1px solid var(--mst-rule);border-radius:14px;background:transparent;
}
.dsh-mobile-control__lan-card-title{margin:0;padding:13px 0 1px;color:var(--mst-muted);font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-list{display:block;margin:0;padding:0}
.dsh-mobile-control__lan-card .dsh-mobile-control__access{display:grid;grid-template-columns:74px minmax(0,1fr) 26px;align-items:center;gap:8px;padding:8px 0 13px;margin:0;border:0}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-label{color:var(--mst-muted);font:400 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-link{overflow:hidden;color:var(--mst-ink);font:400 12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy{display:inline-flex;width:26px;height:26px;min-height:26px;align-items:center;justify-content:center;padding:0;border:0;border-radius:6px;background:transparent;color:var(--mst-muted)}
.dsh-mobile-control__lan-card .dsh-mobile-control__access-copy:hover{color:var(--mst-ink);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mobile-control__lan-meta-row{display:none!important}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__extensions{display:none}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details{margin:0;padding:0;border:0;background:transparent}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details>summary{min-height:24px;padding:0;color:var(--mst-muted);font:400 10px/24px -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;list-style:none}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details>summary::-webkit-details-marker{display:none}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details>summary::after{content:" ›";color:var(--mst-muted)}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details[open]{order:11;width:100%;margin-top:4px;padding:12px 14px;border:1px solid var(--mst-rule);border-radius:12px}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details[open]>summary{list-style:auto}
.dsh-mobile-control__lan-meta-row .dsh-mobile-control__details[open]>summary::after{display:none}

/* Paired devices: plain rows, no cards around each phone. */
.dsh-mobile-control__device-section{order:7;display:flex;flex-direction:column;gap:0;margin:0;padding:12px 0 0;border:0;border-top:1px solid var(--mst-rule);border-radius:0;background:transparent}
.dsh-mobile-control__device-section-head{display:flex;align-items:center;justify-content:space-between;padding:0 2px}
.dsh-mobile-control__device-section-title{margin:0;color:var(--mst-muted);font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase}
.dsh-mobile-control__device-section .dsh-mobile-control__devices{display:flex;max-height:none;overflow:visible;flex-direction:column;margin:0;padding:0;border:0;border-radius:0}
.dsh-mobile-control__device-section .dsh-mobile-control__devices{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:18px}
.dsh-mobile-control__device-section .dsh-mobile-control__device{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px;padding:6px 2px;border-top:0!important}
.dsh-mobile-control__device-section .dsh-mobile-control__device:nth-child(n+3){border-top:1px solid color-mix(in srgb,var(--mst-rule) 72%,transparent)!important}
.dsh-mobile-control__device-section .dsh-mobile-control__device-info{display:flex;min-width:0;flex-direction:column;gap:1px}
.dsh-mobile-control__device-section .dsh-mobile-control__device-label{overflow:hidden;color:var(--mst-ink);font:500 12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__device-section .dsh-mobile-control__device-meta{overflow:hidden;color:var(--mst-muted);font:400 10px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__device-section .dsh-mobile-control__device-icon{display:none}
.dsh-mobile-control__device-section .dsh-mobile-control__device-revoke{min-height:24px;padding:0 4px;border:0;border-radius:5px;background:transparent;color:var(--mst-muted);font:400 10px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__device-section .dsh-mobile-control__device-revoke:hover{color:var(--dsw-alias-state-error-primary);background:transparent}
.dsh-mobile-control__strategy,.dsh-mobile-control__pair-steps{display:none!important}

.dsh-mobile-control__lan-setup{order:4;box-sizing:border-box;margin:0;padding:14px 16px;border:1px solid var(--mst-rule);border-radius:14px;background:color-mix(in srgb,var(--mst-leaf-soft) 55%,transparent)}
.dsh-mobile-control__lan-setup[hidden]{display:none}
.dsh-mobile-control__lan-setup .dsh-mobile-control__section-title{margin:0 0 4px;font:600 12.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--mst-ink)}
.dsh-mobile-control__lan-setup .dsh-mobile-control__intro{margin:0 0 10px;color:var(--mst-muted);font:400 11px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__lan-setup .dsh-mobile-control__lan-setup-actions{grid-template-columns:1fr 1fr}
.dsh-mobile-control__lan-setup .dsh-mobile-control__lan-setup-actions button{min-height:34px;border-radius:8px;font:500 11px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__intro{color:var(--mst-muted);font:400 11.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}

/* Remote view uses the same single column, not a sidebar. */
.dsh-mobile-control__view.is-remote .dsh-mobile-control__intro{order:1;margin:0;padding:2px 2px 0;font:400 11.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--mst-muted)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__http-frame-warning{order:2;margin:0;border-radius:10px;font-size:10.5px}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-section{order:3;margin:0;padding:0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__section-title{margin:4px 2px 7px;color:var(--mst-muted);font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-choices{display:flex;flex-direction:column;gap:0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider{display:grid;grid-template-columns:14px minmax(0,1fr);gap:1px 9px;min-height:0;padding:10px 2px;border:0;border-bottom:1px solid var(--mst-rule);border-radius:0;background:transparent;box-shadow:none}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider:hover{background:transparent;border-color:var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider[aria-checked="true"]{background:transparent;border-color:var(--mst-rule);box-shadow:none}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider::before{grid-row:1/3;align-self:start;width:11px;height:11px;margin-top:3px;border:1px solid var(--mst-muted);border-radius:50%;content:""}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider[aria-checked="true"]::before{border:4px solid var(--mst-leaf)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-top{grid-column:2;align-items:baseline;gap:6px}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-top strong{color:var(--mst-ink);font:500 11.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-badge{padding:0;border:0;background:transparent;color:var(--mst-muted);font:400 9px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-description{grid-column:2;color:var(--mst-muted);font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__stage-header{order:4;margin:2px 0 0;padding:11px 0 0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__stage-header .dsh-mobile-control__section-title{margin:0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__stage-value{color:var(--mst-ink);font:500 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__state-badge{padding:1px 7px;border-radius:999px;background:var(--mst-rule);color:var(--mst-muted);font:500 9px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__status{order:5;margin:0;padding:2px 2px 0;border:0;background:transparent;color:var(--mst-muted);font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access{order:6;display:grid;grid-template-columns:74px minmax(0,1fr) 26px;align-items:center;gap:8px;padding:8px 2px;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access-label{color:var(--mst-muted);font:400 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__access-link{overflow:hidden;color:var(--mst-ink);font:400 11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-rail-head{order:7;margin:2px 0 0;padding:10px 2px 0;border:0;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-rail-title{margin:0;color:var(--mst-ink);font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-rail-hint{margin:2px 0 0;color:var(--mst-muted);font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__qr{order:8;width:210px;max-width:210px;min-height:206px;margin:2px auto 0;padding:8px}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__qr img{width:180px;height:180px}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-qr-empty{display:none!important}
.dsh-mobile-control__view.is-remote:has(.dsh-mobile-control__qr:not([hidden])) .dsh-mobile-control__remote-qr-empty{display:none}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-qr-empty-title{font:500 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--mst-ink)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-qr-empty-hint{max-width:20ch;color:var(--mst-muted);font:400 9.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions{order:9;display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0;padding:2px 0 0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions button{flex:0 0 auto!important;width:auto!important;min-height:32px;padding:0 12px;border-radius:8px;font:500 10.5px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;white-space:nowrap}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions button:first-child{border:1px solid var(--mst-rule);background:transparent;color:var(--mst-muted)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions button:last-child{border-color:var(--mst-leaf);background:var(--mst-leaf);color:#fff}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__actions .dsh-mobile-control__primary{background:var(--mst-leaf);border-color:var(--mst-leaf);color:#fff}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide{order:10;margin:2px 0 0;padding:12px 14px;border:1px solid var(--mst-rule);border-radius:12px;background:color-mix(in srgb,var(--mst-card) 60%,transparent)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-title{margin:0 0 3px;font:600 11.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color:var(--mst-ink)}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-summary,.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-note{margin:0 0 5px;color:var(--mst-muted);font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-steps{margin:0 0 7px;padding-left:17px;color:var(--mst-muted);font:400 10px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-actions{display:flex;gap:7px;margin-top:8px}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__guide-actions button{min-height:30px;padding:0 10px;border-radius:7px;font:500 10px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__provider-setup-body{order:11;margin:0;padding:0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__manage-row,
.dsh-mobile-control__view.is-remote .dsh-mobile-control__pair-steps{display:none}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__devices{order:12;margin:0}
.dsh-mobile-control__view.is-remote .dsh-mobile-control__status.is-key{display:none}

/* Account and diagnostics keep the same measure and calmer cards. */
.dsh-mobile-control__view.is-account,.dsh-mobile-control__view.is-diagnostics{gap:12px;padding-top:16px}
.dsh-mobile-control__view.is-account>.dsh-mobile-control__account-section,
.dsh-mobile-control__view.is-diagnostics>*{width:100%;max-width:780px;margin-right:auto;margin-left:auto;box-sizing:border-box}
.dsh-mobile-control__view.is-diagnostics .dsh-mobile-control__diagnostic-summary{border-radius:14px}
.dsh-mobile-control__view.is-diagnostics .dsh-mobile-control__section-title{color:var(--mst-muted);font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase}

.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__status{order:2}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__remote-rail-head{order:3;margin-top:2px;padding-top:10px;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__qr,
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__remote-qr-empty{order:4}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__actions{order:5}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__access{order:6}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__guide{order:7}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__provider-section{order:8;margin-top:2px;padding-top:10px;border-top:1px solid var(--mst-rule)}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__stage-header{order:9}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__provider-setup-body{order:10}
.dsh-mobile-control__view.is-remote.is-ready .dsh-mobile-control__devices{order:11}

/* Narrow screens: QR drops below the copy, still two visual zones, never three columns. */
@container (max-width:760px){
  .dsh-mobile-control__panel{width:calc(100vw - 20px);height:calc(100vh - 24px);max-height:calc(100vh - 24px);border-radius:16px}
  .dsh-mobile-control__header{min-height:58px;padding:0 15px}
  .dsh-mobile-control__workspace{padding:0 15px 20px}
  .dsh-mobile-control__topbar{margin:0 -15px;padding:10px 15px 8px;flex-wrap:wrap}
  .dsh-mobile-control__topbar .dsh-mobile-control__overview{order:2;width:100%;overflow:auto}
  .dsh-mobile-control__topbar .dsh-mobile-control__overview-grid{width:100%}
  .dsh-mobile-control__topbar .dsh-mobile-control__overview-tile{flex:1 1 0;justify-content:center;padding:0 6px}
  .dsh-mobile-control__topbar .dsh-mobile-control__overview-meta{display:none}
  .dsh-mobile-control__pair-card{grid-template-columns:1fr;grid-template-areas:"head" "hint" "qr" "status" "actions";gap:8px;padding:15px}
  .dsh-mobile-control__pair-card .dsh-mobile-control__qr{width:186px;min-height:198px;margin:2px auto 0}
  .dsh-mobile-control__pair-card .dsh-mobile-control__qr img{width:172px;height:172px}
  .dsh-mobile-control__pair-card .dsh-mobile-control__primary{flex:1 1 auto;width:100%}
  .dsh-mobile-control__pane-head{display:block}
  .dsh-mobile-control__pane-hint{margin-top:3px;text-align:left}
  .dsh-mobile-control__lan-card .dsh-mobile-control__access{grid-template-columns:70px minmax(0,1fr) 26px}
  .dsh-mobile-control__view.is-remote .dsh-mobile-control__qr,
  .dsh-mobile-control__view.is-remote .dsh-mobile-control__remote-qr-empty{width:190px;max-width:190px;min-height:188px}
  .dsh-mobile-control__view.is-remote .dsh-mobile-control__qr img{width:168px;height:168px}
}
@media (max-width:520px){
  .dsh-mobile-control__header-subtitle{display:none}
  .dsh-mobile-control__topbar .dsh-mobile-control__tab{padding:0 9px;font-size:10.5px}
  .dsh-mobile-control__topbar .dsh-mobile-control__overview-label{display:none}
}
/* QR glass: no plate, no halo, only the code on the panel. */
.dsh-mobile-control__qr{background:transparent!important;border:0!important;padding:0!important;box-shadow:none!important;overflow:visible!important}
.dsh-mobile-control__qr::before{display:none!important;content:none!important}
.dsh-mobile-control__qr img{background:transparent!important;padding:0!important;border:0!important;border-radius:0!important}
`;

export const CONTROL_V4_STYLES = `
/* ============================================================
   Yuyuan Control — a quiet instrument panel, not a card stack.
   Reference discipline: Linear settings, Zed editor, Raycast rows,
   NearDrop's single-purpose QR dialog. Hairlines, type, whitespace.
   ============================================================ */

#dsh-mobile-control-panel{
  --mst-ink:#181b16;
  --mst-console:#151813;
  --mst-paper:#f3f1e9;
  --mst-card:#fbfaf4;
  --mst-rule:#d9d5c7;
  --mst-muted:#72776a;
  --mst-leaf:#1d6047;
  --mst-leaf-soft:#e3ece3;
  --mst-amber:#a15d2b;
  --mst-red:#9b3b32;
  --dsw-alias-label-primary:#181b16;
  --dsw-alias-label-secondary:#5f6559;
  --dsw-alias-label-tertiary:#8d9285;
  --dsw-alias-label-primary-bluish:#1d6047;
  --dsw-alias-state-business-primary:#1d6047;
  --dsw-alias-state-business-tertiary:#e3ece3;
  --dsw-alias-bg-layer-1:#f3f1e9;
  --dsw-alias-bg-layer-2:#fbfaf4;
  --dsw-alias-bg-layer-3:#eae7dd;
  --dsw-alias-border-l2:#d9d5c7;
  --dsw-alias-border-l3:#c7c2b3;
  --dsw-alias-interactive-bg-hover:#ebe8de;
  --dsw-alias-interactive-bg-active:#e3dfd3;
  --dsw-alias-state-success-primary:#1d6047;
  --dsw-alias-state-success-tertiary:#e3ece3;
  --dsw-alias-state-warn-primary:#a15d2b;
  --dsw-alias-state-warn-tertiary:#f4e9da;
  --dsw-alias-state-error-primary:#9b3b32;
  --dsw-alias-state-error-tertiary:#f4e4e1;
  box-sizing:border-box!important;
  display:flex!important;
  width:min(940px,calc(100vw - 32px))!important;
  height:min(680px,calc(100vh - 32px))!important;
  max-height:min(680px,calc(100vh - 32px))!important;
  flex-direction:column!important;
  padding:0!important;
  overflow:hidden!important;
  border:1px solid #cbc6b6!important;
  border-radius:14px!important;
  background:var(--mst-paper)!important;
  box-shadow:0 34px 96px rgb(18 21 15 / 30%),0 2px 9px rgb(18 21 15 / 9%)!important;
  color:var(--mst-ink)!important;
  container-type:inline-size;
}

#dsh-mobile-control-panel *,
#dsh-mobile-control-panel *::before,
#dsh-mobile-control-panel *::after{box-sizing:border-box}
#dsh-mobile-control-panel [hidden]{display:none!important}
#dsh-mobile-control-panel ::selection{background:#cfdccc;color:#10130f}

/* ---------- title bar ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__header{
  position:relative!important;
  display:flex!important;
  width:100%!important;
  height:64px!important;
  min-height:64px!important;
  flex:none!important;
  align-items:center!important;
  gap:12px!important;
  margin:0!important;
  padding:0 22px!important;
  border:0!important;
  border-bottom:1px solid var(--mst-rule)!important;
  background:rgb(248 246 239 / 94%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__brand-mark{
  display:grid!important;
  width:30px!important;
  height:30px!important;
  flex:none!important;
  place-items:center!important;
  padding:0!important;
  border:1px solid #22261d!important;
  border-radius:7px!important;
  background:#1b1f18!important;
  color:#f3f0e4!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__brand-mark svg{width:17px!important;height:17px!important}
#dsh-mobile-control-panel .dsh-mobile-control__brand-image{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-copy{display:flex!important;min-width:0!important;flex:1!important;flex-direction:column!important;gap:0!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-copy h2{
  overflow:visible!important;
  margin:0!important;
  color:var(--mst-ink)!important;
  font:650 16px/1.25 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif!important;
  letter-spacing:-.02em!important;
  text-overflow:clip!important;
  white-space:normal!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__header-subtitle{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-meta{
  display:block!important;
  margin:2px 0 0!important;
  color:var(--mst-muted)!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.16em!important;
  text-transform:uppercase!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__header-actions{display:flex!important;flex:none!important;align-items:center!important;gap:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-entry{
  display:inline-flex!important;
  height:28px!important;
  min-width:0!important;
  align-items:center!important;
  padding:0 10px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:transparent!important;
  color:var(--mst-muted)!important;
  font:500 10.5px/1 system-ui,sans-serif!important;
  letter-spacing:.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-entry:hover{background:#ebe7dc!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__close{
  display:grid!important;
  width:28px!important;
  height:28px!important;
  min-width:28px!important;
  place-items:center!important;
  padding:0!important;
  border:0!important;
  border-radius:4px!important;
  background:transparent!important;
  color:var(--mst-muted)!important;
  font:400 18px/1 -apple-system,BlinkMacSystemFont,system-ui!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__close:hover{background:#e6e2d6!important;color:var(--mst-ink)!important}

/* ---------- shell: one navigation rail, one work area ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__shell{
  display:grid!important;
  width:100%!important;
  min-height:0!important;
  flex:1!important;
  grid-template-columns:216px minmax(0,1fr)!important;
  background:var(--mst-paper)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar{
  display:flex!important;
  min-width:0!important;
  min-height:0!important;
  flex-direction:column!important;
  padding:22px 14px 14px!important;
  overflow:hidden!important;
  border:0!important;
  border-right:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:#ece9df!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-label{
  margin:0 0 10px!important;
  padding:0 10px!important;
  color:#8c9184!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.18em!important;
  text-transform:uppercase!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar{
  position:static!important;
  display:flex!important;
  width:100%!important;
  min-height:0!important;
  align-items:stretch!important;
  flex:1!important;
  flex-direction:column!important;
  gap:26px!important;
  margin:0!important;
  padding:0!important;
  overflow:visible!important;
  border:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__switcher{
  display:flex!important;
  width:100%!important;
  flex-direction:column!important;
  gap:1px!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab{
  position:relative!important;
  display:flex!important;
  width:100%!important;
  min-height:35px!important;
  align-items:center!important;
  gap:11px!important;
  justify-content:flex-start!important;
  padding:0 10px!important;
  border:0!important;
  border-radius:5px!important;
  background:transparent!important;
  color:#6f7467!important;
  font:500 12.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  text-align:left!important;
  letter-spacing:.01em!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab::before{
  width:17px!important;
  flex:none!important;
  color:#a0a497!important;
  font:500 8px/1 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.04em!important;
  content:"01"!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab:nth-child(2)::before{content:"02"!important}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab:nth-child(3)::before{content:"03"!important}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab:hover{background:#e5e2d7!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab.is-active{
  background:#f8f6ef!important;
  color:var(--mst-ink)!important;
  font-weight:600!important;
  box-shadow:inset 2px 0 0 var(--mst-leaf)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab.is-active::before{color:var(--mst-leaf)!important}

/* live state: three quiet lines, not three pills */
#dsh-mobile-control-panel .dsh-mobile-control__overview{
  position:static!important;
  display:block!important;
  margin:auto 0 0!important;
  padding:16px 0 0!important;
  overflow:visible!important;
  border:0!important;
  border-top:1px solid #d5d1c3!important;
  border-radius:0!important;
  background:transparent!important;
  color:var(--mst-ink)!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__overview::after{display:none!important;content:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-head{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:8px!important;margin:0 0 7px!important;padding:0 10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-heading{display:flex!important;min-width:0!important;flex-direction:column!important;gap:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-eyebrow{color:#92978a!important;font:500 7.5px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.16em!important;text-transform:uppercase!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-title{color:#4e5448!important;font:600 10.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-refresh{
  display:grid!important;
  width:22px!important;
  height:22px!important;
  min-width:22px!important;
  place-items:center!important;
  padding:0!important;
  border:0!important;
  border-radius:4px!important;
  background:transparent!important;
  color:#8a8f82!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__overview-refresh:hover{background:#ddd9cd!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-refresh svg{width:12px!important;height:12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-grid{display:flex!important;flex-direction:column!important;gap:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile{
  display:grid!important;
  width:100%!important;
  min-height:0!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  grid-template-areas:"label dot" "value value"!important;
  gap:0 8px!important;
  padding:7px 10px!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  color:var(--mst-ink)!important;
  text-align:left!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile + .dsh-mobile-control__overview-tile{border-top:1px solid rgb(213 209 195 / 65%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile:hover{background:#e4e0d5!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile-head{display:contents!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-label{grid-area:label!important;color:#747a6d!important;font:400 9.5px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-dot{grid-area:dot!important;width:5px!important;height:5px!important;align-self:center!important;margin:0!important;border-radius:50%!important;background:#b3b7aa!important;box-shadow:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-value{grid-area:value!important;margin-top:1px!important;color:#252a21!important;font:500 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:-.02em!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-meta{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile.is-on .dsh-mobile-control__overview-dot,
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile.is-current .dsh-mobile-control__overview-dot{background:var(--mst-leaf)!important;box-shadow:0 0 0 3px rgb(29 96 71 / 10%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile.is-attention .dsh-mobile-control__overview-dot{background:var(--mst-amber)!important}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-foot{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  gap:8px!important;
  margin-top:12px!important;
  padding:11px 10px 0!important;
  border-top:1px solid #d5d1c3!important;
  color:#8b9083!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.1em!important;
  text-transform:uppercase!important;
}

/* ---------- work area ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__workspace{
  min-width:0!important;
  min-height:0!important;
  padding:26px 32px 22px!important;
  overflow-x:hidden!important;
  overflow-y:auto!important;
  background:var(--mst-paper)!important;
  scrollbar-width:thin!important;
  scrollbar-color:#c9c4b5 transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__workspace::-webkit-scrollbar{width:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__workspace::-webkit-scrollbar-thumb{border:2px solid var(--mst-paper)!important;border-radius:9px!important;background:#c9c4b5!important}
#dsh-mobile-control-panel .dsh-mobile-control__view,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack{
  display:block!important;
  width:100%!important;
  max-width:100%!important;
  height:auto!important;
  min-height:0!important;
  margin:0!important;
  padding:0!important;
  overflow:visible!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan{display:flex!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-main,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-rail{display:contents!important}
#dsh-mobile-control-panel .dsh-mobile-control__pane-main,
#dsh-mobile-control-panel .dsh-mobile-control__pane-rail{width:100%!important;max-width:100%!important;min-width:0!important;height:auto!important;max-height:none!important;margin:0!important;padding:0!important;overflow:visible!important;border:0!important;background:transparent!important;box-shadow:none!important}

/* page heads */
#dsh-mobile-control-panel .dsh-mobile-control__pane-head{
  order:1!important;
  display:block!important;
  margin:0 0 16px!important;
  padding:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pane-head::before{
  display:block!important;
  margin:0 0 7px!important;
  color:#8a8f82!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.16em!important;
  text-transform:uppercase!important;
  content:"LOCAL PAIRING"!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pane-title,
#dsh-mobile-control-panel .dsh-mobile-control__remote-title,
#dsh-mobile-control-panel .dsh-mobile-control__diagnostics-title,
#dsh-mobile-control-panel .dsh-mobile-control__account-title{
  display:block!important;
  margin:0!important;
  color:var(--mst-ink)!important;
  font:600 24px/1.18 -apple-system,BlinkMacSystemFont,"SF Pro Display","PingFang SC",system-ui,sans-serif!important;
  letter-spacing:-.035em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pane-hint{
  display:block!important;
  max-width:48ch!important;
  margin:7px 0 0!important;
  color:var(--mst-muted)!important;
  font:400 12px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  text-align:left!important;
}

/* ---------- LAN: pairing as a workbench, not a card ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__pair-card{
  position:relative!important;
  order:2!important;
  display:grid!important;
  grid-template-columns:minmax(0,1fr) 188px!important;
  grid-template-areas:"head qr" "hint qr" "status qr" "actions qr"!important;
  gap:0 34px!important;
  align-items:start!important;
  margin:0!important;
  padding:22px 0 12px!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  border-bottom:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-head{grid-area:head!important;display:block!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-copy{display:block!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-title{
  margin:0!important;
  color:var(--mst-ink)!important;
  font:600 15.5px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  letter-spacing:-.01em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-hint{
  display:block!important;
  margin:5px 0 0!important;
  color:var(--mst-muted)!important;
  font:400 11.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-badge,
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr-refresh{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__qr-hint{
  grid-area:hint!important;
  display:block!important;
  margin:10px 0 0!important;
  color:#858a7d!important;
  font:400 10px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:-.01em!important;
  text-align:left!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__status{
  grid-area:status!important;
  min-height:13px!important;
  margin:7px 0 0!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
  color:#7d8275!important;
  font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__status.is-running{color:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__actions{
  grid-area:actions!important;
  display:flex!important;
  flex-wrap:wrap!important;
  gap:8px!important;
  margin:14px 0 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__primary{
  min-width:184px!important;
  min-height:34px!important;
  height:34px!important;
  padding:0 15px!important;
  border:1px solid var(--mst-leaf)!important;
  border-radius:4px!important;
  background:var(--mst-leaf)!important;
  color:#f6f3e9!important;
  font:600 11px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  letter-spacing:.02em!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__primary:hover{background:#174d39!important;border-color:#174d39!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__secondary{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-secret{
  grid-column:1/-1!important;
  width:100%!important;
  margin:10px 0 0!important;
  padding:7px 9px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:#f8f6ef!important;
  color:var(--mst-ink)!important;
  font:400 10px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}

/* QR: ink on paper. No white plate, no halo, no decorative badge. */
#dsh-mobile-control-panel .dsh-mobile-control__qr{
  position:relative!important;
  order:0!important;
  display:grid!important;
  width:178px!important;
  max-width:178px!important;
  min-height:178px!important;
  place-items:center!important;
  align-self:center!important;
  justify-self:end!important;
  margin:0!important;
  padding:0!important;
  overflow:visible!important;
  isolation:isolate!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr{grid-area:qr!important}
#dsh-mobile-control-panel .dsh-mobile-control__qr::before{
  display:block!important;
  position:absolute!important;
  z-index:0!important;
  inset:5px!important;
  border:0!important;
  border-radius:0!important;
  background:
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) left top/15px 1px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) left top/1px 15px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) right top/15px 1px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) right top/1px 15px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) left bottom/15px 1px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) left bottom/1px 15px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) right bottom/15px 1px no-repeat,
    linear-gradient(var(--mst-leaf),var(--mst-leaf)) right bottom/1px 15px no-repeat!important;
  opacity:.55!important;
  filter:none!important;
  content:""!important;
  pointer-events:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__qr::after{display:none!important;content:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__qr img{
  position:relative!important;
  z-index:1!important;
  display:block!important;
  width:164px!important;
  height:164px!important;
  max-width:164px!important;
  padding:0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  filter:none!important;
}

/* LAN address: one line, one copy target */
#dsh-mobile-control-panel .dsh-mobile-control__lan-card{
  order:3!important;
  display:block!important;
  width:100%!important;
  margin:0!important;
  padding:13px 0 12px!important;
  overflow:visible!important;
  border:0!important;
  border-bottom:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card-title{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card .dsh-mobile-control__access-list{display:block!important;margin:0!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__access{
  display:grid!important;
  grid-template-columns:76px minmax(0,1fr) 24px!important;
  align-items:center!important;
  gap:12px!important;
  margin:0!important;
  padding:4px 0!important;
  border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__access-label{color:#858a7d!important;font:400 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__access-link{
  overflow:hidden!important;
  color:#30362b!important;
  font:400 11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:-.02em!important;
  text-decoration:none!important;
  text-overflow:ellipsis!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__access-link:hover{color:var(--mst-leaf)!important;text-decoration:underline!important;text-underline-offset:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__access-copy{
  display:grid!important;
  width:24px!important;
  height:24px!important;
  min-width:24px!important;
  place-items:center!important;
  padding:0!important;
  border:0!important;
  border-radius:4px!important;
  background:transparent!important;
  color:#858a7d!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__access-copy:hover{background:#e6e2d6!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__access-copy svg{width:13px!important;height:13px!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-meta-row,
#dsh-mobile-control-panel .dsh-mobile-control__manage-row,
#dsh-mobile-control-panel .dsh-mobile-control__rail-footer,
#dsh-mobile-control-panel .dsh-mobile-control__strategy,
#dsh-mobile-control-panel .dsh-mobile-control__pair-steps{display:none!important}

/* paired devices: a two-column ledger, no cards around phones */
#dsh-mobile-control-panel .dsh-mobile-control__device-section{
  order:4!important;
  display:flex!important;
  width:100%!important;
  flex-direction:column!important;
  gap:6px!important;
  margin:0!important;
  padding:15px 0 0!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-section-head{display:flex!important;align-items:baseline!important;justify-content:space-between!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section-title{
  margin:0!important;
  color:#858a7d!important;
  font:500 8.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.14em!important;
  text-transform:uppercase!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__devices{
  display:grid!important;
  width:100%!important;
  max-height:none!important;
  grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important;
  column-gap:34px!important;
  row-gap:0!important;
  margin:0!important;
  padding:0!important;
  overflow:visible!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device{
  display:grid!important;
  min-width:0!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  align-items:center!important;
  gap:8px!important;
  padding:7px 0!important;
  border:0!important;
  border-top:1px solid rgb(217 213 199 / 72%)!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device:nth-child(-n+2){border-top:0!important;padding-top:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-info{display:flex!important;min-width:0!important;flex-direction:column!important;gap:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-label{
  overflow:hidden!important;
  color:#2b3026!important;
  font:500 12px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  text-overflow:ellipsis!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-meta{
  overflow:hidden!important;
  color:#8a8f82!important;
  font:400 9.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:-.02em!important;
  text-overflow:ellipsis!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-icon{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-revoke{
  min-height:22px!important;
  padding:0 3px!important;
  border:0!important;
  border-radius:3px!important;
  background:transparent!important;
  color:#a4a89c!important;
  font:400 9px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  opacity:.55!important;
  transition:opacity 120ms ease,color 120ms ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device:hover .dsh-mobile-control__device-revoke,
#dsh-mobile-control-panel .dsh-mobile-control__device-revoke:focus-visible{opacity:1!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-revoke:hover{color:var(--mst-red)!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-empty{
  grid-column:1/-1!important;
  padding:18px 0!important;
  color:#8a8f82!important;
  font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-setup{
  order:0!important;
  margin:0 0 16px!important;
  padding:12px 0 12px 12px!important;
  border:0!important;
  border-left:2px solid var(--mst-amber)!important;
  border-radius:0!important;
  background:transparent!important;
}

/* ---------- remote ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote{display:block!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top{
  display:grid!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  grid-template-areas:"title status" "intro status"!important;
  gap:5px 20px!important;
  align-items:end!important;
  margin:0 0 18px!important;
  padding:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-title{grid-area:title!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-intro,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote .dsh-mobile-control__intro{
  grid-area:intro!important;
  max-width:54ch!important;
  margin:0!important;
  color:var(--mst-muted)!important;
  font:400 11px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status{
  grid-area:status!important;
  max-width:220px!important;
  margin:0!important;
  padding:0 0 2px!important;
  border:0!important;
  background:transparent!important;
  color:#7d8275!important;
  font:400 9.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  text-align:right!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero{
  display:grid!important;
  grid-template-columns:minmax(0,1fr) 188px!important;
  gap:0 34px!important;
  align-items:start!important;
  margin:0!important;
  padding:20px 0 18px!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  border-bottom:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy{display:flex!important;min-width:0!important;min-height:178px!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-head{display:block!important;margin:0 0 10px!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-title{margin:0!important;color:var(--mst-ink)!important;font:600 14.5px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:-.01em!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-hint{margin:4px 0 0!important;color:var(--mst-muted)!important;font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions{display:flex!important;flex-wrap:wrap!important;gap:7px!important;margin:12px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions button{
  min-height:32px!important;
  height:32px!important;
  padding:0 12px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:transparent!important;
  color:#33392e!important;
  font:500 10.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions .dsh-mobile-control__primary{background:var(--mst-leaf)!important;border-color:var(--mst-leaf)!important;color:#f6f3e9!important;font-weight:600!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions .dsh-mobile-control__primary:hover{background:#174d39!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions .dsh-mobile-control__secondary:hover{background:#e9e6dc!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access{margin:12px 0 0!important;margin-top:auto!important;padding:8px 0 0!important;border-top:1px solid rgb(217 213 199 / 70%)!important;grid-template-columns:70px minmax(0,1fr) 24px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__status.is-key{
  max-width:100%!important;
  margin:10px 0 0!important;
  padding:7px 9px!important;
  overflow:hidden!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:#f8f6ef!important;
  color:#4e5448!important;
  font:400 9.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  text-overflow:ellipsis!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr{
  display:grid!important;
  min-height:178px!important;
  place-items:center!important;
  align-self:start!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr .dsh-mobile-control__qr{
  width:178px!important;
  max-width:178px!important;
  min-height:178px!important;
  align-self:center!important;
  justify-self:center!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty{
  display:flex!important;
  width:178px!important;
  min-height:178px!important;
  flex-direction:column!important;
  align-items:flex-start!important;
  justify-content:center!important;
  gap:6px!important;
  padding:18px!important;
  border:1px dashed #c8c3b4!important;
  border-radius:4px!important;
  background:transparent!important;
  color:#6f7467!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr:has(.dsh-mobile-control__qr:not([hidden])) .dsh-mobile-control__remote-qr-empty{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-title{font:600 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;color:#3d4337!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-hint{font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;color:#858a7d!important}

/* channel chooser: a compact two-column index, not pills */
#dsh-mobile-control-panel .dsh-mobile-control__remote-channels{
  display:block!important;
  margin:0!important;
  padding:15px 0 0!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__stage-header{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:16px!important;margin:0 0 8px!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__stage-header .dsh-mobile-control__section-title{margin:0!important;color:#747a6d!important;font:600 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:.03em!important;text-transform:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__stage-meta{display:flex!important;align-items:center!important;gap:8px!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__stage-value{color:#353b30!important;font:500 10px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__state-badge{
  padding:1px 5px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:3px!important;
  background:transparent!important;
  color:#777c6f!important;
  font:500 8px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings-toggle{
  min-height:25px!important;
  padding:0 7px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:3px!important;
  background:transparent!important;
  color:#747a6d!important;
  font:400 9px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings-toggle:hover{background:#e9e6dc!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-head{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:12px!important;margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-section .dsh-mobile-control__section-title{margin:0!important;color:#747a6d!important;font:600 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:.03em!important;text-transform:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-section{
  position:relative!important;
  display:grid!important;
  grid-template-columns:auto minmax(0,1fr)!important;
  align-items:center!important;
  column-gap:5px!important;
  margin:0!important;
  padding:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-section > .dsh-mobile-control__section-title{grid-column:1!important;grid-row:1!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-info{
  position:static!important;
  top:auto!important;
  right:auto!important;
  display:inline-flex!important;
  grid-column:2!important;
  grid-row:1!important;
  align-items:center!important;
  justify-self:start!important;
  margin:1px 0 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-section > .dsh-mobile-control__provider-choices,
#dsh-mobile-control-panel .dsh-mobile-control__provider-section > .dsh-mobile-control__self-hosted{grid-column:1/-1!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-info-popover{top:25px!important;right:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-choices{
  display:grid!important;
  grid-template-columns:repeat(3,minmax(0,1fr))!important;
  column-gap:24px!important;
  row-gap:0!important;
  margin:0!important;
  padding:0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider{
  display:flex!important;
  min-width:0!important;
  flex-direction:column!important;
  align-items:flex-start!important;
  gap:1px!important;
  padding:8px 0!important;
  border:0!important;
  border-bottom:1px solid rgb(217 213 199 / 70%)!important;
  border-radius:0!important;
  background:transparent!important;
  color:#4e5448!important;
  text-align:left!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider:hover{color:var(--mst-ink)!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider.is-selected{
  padding-left:8px!important;
  color:var(--mst-ink)!important;
  box-shadow:inset 2px 0 0 var(--mst-leaf)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider.is-selected::before{
  border-color:var(--mst-leaf)!important;
  background:radial-gradient(circle at center,var(--mst-leaf) 0 3.2px,transparent 3.7px)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-top{display:flex!important;align-items:center!important;gap:6px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-top strong{font:500 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider.is-selected .dsh-mobile-control__provider-top strong{font-weight:600!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-badge{
  display:inline!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
  color:#969b8e!important;
  font:400 7.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-description{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-info-button{
  display:grid!important;
  width:16px!important;
  height:16px!important;
  min-width:16px!important;
  place-items:center!important;
  padding:0!important;
  border:1px solid #beb9aa!important;
  border-radius:50%!important;
  background:transparent!important;
  color:#858a7d!important;
  font:500 8px/1 Georgia,serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-info-popover{
  padding:10px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:#fbfaf4!important;
  box-shadow:0 10px 28px rgb(24 27 22 / 12%)!important;
  color:#4e5448!important;
  font-size:10px!important;
  line-height:1.5!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body{padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings{
  display:block!important;
  margin:14px 0 0!important;
  padding:14px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__field label,
#dsh-mobile-control-panel .dsh-mobile-control__field-label{color:#747a6d!important;font-size:9px!important;letter-spacing:.02em!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings input,
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings select,
#dsh-mobile-control-panel .dsh-mobile-control__field input,
#dsh-mobile-control-panel .dsh-mobile-control__field select,
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-input{
  height:31px!important;
  padding:0 9px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:3px!important;
  background:#fbfaf4!important;
  color:var(--mst-ink)!important;
  font:400 10.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings input:focus,
#dsh-mobile-control-panel .dsh-mobile-control__field input:focus,
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-input:focus{outline:1px solid var(--mst-leaf)!important;outline-offset:0!important;border-color:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__guide{
  margin:14px 0 0!important;
  padding:12px 0 0 12px!important;
  border:0!important;
  border-left:2px solid var(--mst-leaf)!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__guide-title{margin:0 0 5px!important;color:var(--mst-ink)!important;font:600 11.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__guide-summary,
#dsh-mobile-control-panel .dsh-mobile-control__guide-note{margin:0 0 6px!important;color:var(--mst-muted)!important;font:400 10px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__guide-steps{margin:0 0 7px!important;padding:0 0 0 16px!important;color:#4e5448!important;font-size:10px!important;line-height:1.65!important}

/* remote device history */
#dsh-mobile-control-panel .dsh-mobile-control__remote-devices-head{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-devices-foot{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices{display:flex!important;min-height:100%!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-device-section{display:flex!important;flex:1 1 auto!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-devices-foot{
  display:block!important;
  margin:auto 0 0!important;
  padding:16px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
  color:#8a8f82!important;
  font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-devices-head{display:block!important;margin:0 0 13px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-devices-overline{margin:0 0 7px!important;color:#858a7d!important;font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.15em!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-devices-title{margin:0!important;color:var(--mst-ink)!important;font:600 24px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:-.02em!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-devices-intro{margin:5px 0 0!important;color:#747a6d!important;font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}

/* remote subviews */
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section{
  display:block!important;
  margin:14px 0 0!important;
  padding:12px 0 0!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__manage-row{
  display:flex!important;
  align-items:center!important;
  gap:14px!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__manage{
  min-height:20px!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
  color:var(--mst-leaf)!important;
  font:400 10px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  text-decoration:underline!important;
  text-decoration-color:rgb(29 96 71 / 35%)!important;
  text-underline-offset:2px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__manage:first-child::after{content:"  →"!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__manage:nth-child(2){display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__manage:nth-child(2){display:inline-flex!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-top,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-hero,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-channels,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-settings,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-hero{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-device-section{
  display:block!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-device-section::before{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__manage-row{
  display:flex!important;
  order:0!important;
  align-items:center!important;
  gap:10px!important;
  margin:0 0 10px!important;
  padding:0 0 10px!important;
  border-bottom:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__manage{
  min-height:26px!important;
  padding:0 8px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:3px!important;
  background:transparent!important;
  color:#4e5448!important;
  font:400 9.5px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__manage:first-child::before{content:"‹ "!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__manage:first-child::after{content:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__devices{
  display:flex!important;
  flex-direction:column!important;
  gap:0!important;
  margin:0!important;
  padding:0!important;
  overflow:visible!important;
  border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__device{
  display:grid!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  gap:12px!important;
  padding:9px 0!important;
  border:0!important;
  border-bottom:1px solid rgb(217 213 199 / 70%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__device-label{font-size:11.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__device-revoke{opacity:1!important;border:1px solid var(--mst-rule)!important;padding:0 7px!important;min-height:23px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-device-section{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-settings{display:block!important}

/* ---------- account ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-account{padding-top:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-account::before{
  display:block!important;
  margin:0 0 7px!important;
  color:#8a8f82!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.16em!important;
  text-transform:uppercase!important;
  content:"02 / ACCOUNT"!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-card{
  display:flex!important;
  width:100%!important;
  max-width:580px!important;
  flex-direction:column!important;
  gap:13px!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-head{
  display:flex!important;
  align-items:center!important;
  gap:12px!important;
  margin:0!important;
  padding:0 0 14px!important;
  border:0!important;
  border-bottom:1px solid var(--mst-rule)!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-avatar{
  display:grid!important;
  width:38px!important;
  height:38px!important;
  min-width:38px!important;
  place-items:center!important;
  overflow:hidden!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:50%!important;
  background:var(--mst-leaf-soft)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-avatar-image{width:100%!important;height:100%!important;object-fit:cover!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-head-copy{display:flex!important;min-width:0!important;flex:1!important;flex-direction:column!important;gap:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-title{font-size:24px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-subtitle{margin:0!important;color:var(--mst-muted)!important;font:400 10.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-badge,
#dsh-mobile-control-panel .dsh-mobile-control__account-connection-badge{
  flex:none!important;
  padding:2px 6px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:3px!important;
  background:transparent!important;
  color:#777c6f!important;
  font:500 8px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-badge.is-on,
#dsh-mobile-control-panel .dsh-mobile-control__account-connection-badge.is-on{border-color:#b6cdbb!important;color:var(--mst-leaf)!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-intro{margin:0!important;color:var(--mst-muted)!important;font:400 11.5px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-status{
  margin:0!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
  color:#7d8275!important;
  font:400 10px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-form{display:flex!important;flex-direction:row!important;align-items:flex-start!important;gap:8px!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-form .dsh-mobile-control__primary{
  display:inline-flex!important;
  width:auto!important;
  min-width:168px!important;
  min-height:34px!important;
  height:34px!important;
  padding:0 16px!important;
  border:1px solid var(--mst-leaf)!important;
  border-radius:4px!important;
  background:var(--mst-leaf)!important;
  color:#f6f3e9!important;
  font:600 11px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-pairing{display:grid!important;grid-template-columns:188px minmax(0,1fr)!important;gap:26px!important;align-items:start!important;margin:2px 0 0!important;padding:16px 0!important;border-top:1px solid var(--mst-rule)!important;border-bottom:1px solid var(--mst-rule)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-qr-frame{display:grid!important;place-items:center!important;min-height:176px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-qr{width:176px!important;height:176px!important;min-height:176px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-pair-body{display:block!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-pair-title{margin:0 0 6px!important;color:var(--mst-ink)!important;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-step{margin:0 0 4px!important;color:var(--mst-muted)!important;font:400 10.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-code-card{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  gap:10px!important;
  margin:10px 0 6px!important;
  padding:8px 10px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:4px!important;
  background:#f8f6ef!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-code-label{color:#858a7d!important;font:400 9px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-code-value{color:var(--mst-ink)!important;font:600 15px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.12em!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-expiry{margin:0 0 8px!important;color:#858a7d!important;font:400 9px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-code-actions{display:flex!important;gap:7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefits{
  display:flex!important;
  width:100%!important;
  max-width:580px!important;
  flex-direction:column!important;
  gap:0!important;
  margin:20px 0 0!important;
  padding:14px 0 0!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  counter-reset:benefit!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit{
  display:grid!important;
  grid-template-columns:24px minmax(0,1fr)!important;
  gap:8px!important;
  align-items:start!important;
  padding:8px 0!important;
  border:0!important;
  border-bottom:1px solid rgb(217 213 199 / 65%)!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit::before{
  counter-increment:benefit!important;
  color:#8a8f82!important;
  font:500 8px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.06em!important;
  content:"0" counter(benefit)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-icon{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy{display:flex!important;flex-direction:column!important;gap:1px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy strong{color:#2b3026!important;font:500 11.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy span{color:#858a7d!important;font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-account{display:flex!important;min-height:100%!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-footer{
  margin-top:auto!important;
  padding:24px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-label{margin:0 0 5px!important;color:#858a7d!important;font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.15em!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-title{margin:0!important;color:#3d4337!important;font:600 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-line{display:flex!important;align-items:center!important;gap:9px!important;margin:8px 0 0!important;color:#4e5448!important;font:400 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-node{padding:0!important;border:0!important;border-radius:0!important;background:transparent!important;color:#3d4337!important;font-weight:500!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-arrow{color:#9a9f92!important;font-size:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-privacy{max-width:580px!important;margin:12px 0 0!important;color:#8a8f82!important;font:400 10px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-details,
#dsh-mobile-control-panel .dsh-mobile-control__account-profile{max-width:580px!important;border-top:1px solid var(--mst-rule)!important;padding-top:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-logout{border:1px solid #d8b8b1!important;border-radius:3px!important;background:transparent!important;color:var(--mst-red)!important;height:30px!important;font-size:10px!important}

/* ---------- diagnostics ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-diagnostics::before{
  display:block!important;
  margin:0 0 7px!important;
  color:#8a8f82!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.16em!important;
  text-transform:uppercase!important;
  content:"04 / DIAGNOSTICS"!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostics-title{margin:0 0 7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-diagnostics .dsh-mobile-control__intro{max-width:58ch!important;margin:0 0 14px!important;color:var(--mst-muted)!important;font:400 11px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  gap:20px!important;
  margin:0 0 12px!important;
  padding:13px 0!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  border-bottom:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-main{display:flex!important;align-items:center!important;gap:0!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-icon{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-body{display:flex!important;min-width:0!important;flex-direction:column!important;gap:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-body strong{color:#2b3026!important;font:600 12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-body span{color:#858a7d!important;font:400 10px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-meta{flex:none!important;color:#8a8f82!important;font:400 8.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;text-align:right!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-toolbar{display:flex!important;gap:8px!important;margin:0 0 14px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-run{
  min-height:32px!important;
  height:32px!important;
  padding:0 13px!important;
  border:1px solid var(--mst-leaf)!important;
  border-radius:4px!important;
  background:var(--mst-leaf)!important;
  color:#f6f3e9!important;
  font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-copy{height:32px!important;min-height:32px!important;padding:0 11px!important;border:1px solid var(--mst-rule)!important;border-radius:4px!important;background:transparent!important;color:#4e5448!important;font:400 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-feedback{margin:0 0 10px!important;color:#7d8275!important;font:400 9.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-checks{display:flex!important;flex-direction:column!important;gap:0!important;margin:0!important;padding:0!important;border-top:1px solid var(--mst-rule)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check{
  display:block!important;
  margin:0!important;
  padding:8px 0!important;
  border:0!important;
  border-bottom:1px solid rgb(217 213 199 / 72%)!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-header{display:flex!important;align-items:center!important;gap:8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-marker{width:5px!important;height:5px!important;min-width:5px!important;border-radius:50%!important;background:#a9aea0!important;box-shadow:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-marker{background:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker{background:var(--mst-red)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-warn .dsh-mobile-control__diagnostic-marker{background:var(--mst-amber)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-header strong{flex:1!important;color:#2b3026!important;font:500 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-badge{padding:0!important;border:0!important;background:transparent!important;color:#777c6f!important;font:400 8.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-badge{color:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-body{margin:2px 0 0 13px!important;color:#858a7d!important;font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-details{margin-top:14px!important;padding:10px 0 0!important;border:0!important;border-top:1px solid var(--mst-rule)!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-details summary{cursor:pointer!important;color:#7d8275!important;font:400 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-report{max-height:200px!important;margin:8px 0 0!important;padding:10px!important;overflow:auto!important;border:1px solid var(--mst-rule)!important;border-radius:3px!important;background:#efede5!important;color:#4e5448!important;font:400 9px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;white-space:pre-wrap!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths{
  margin:14px 0 0!important;
  padding:13px 0 0!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-advanced{margin:8px 0 0!important;padding:8px 0 0!important;border:0!important;border-top:1px solid rgb(217 213 199 / 65%)!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-advanced summary{color:#7d8275!important;font:400 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;cursor:pointer!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-list{display:flex!important;flex-direction:column!important;gap:0!important;margin:4px 0 0!important;padding:0!important;list-style:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-item{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:10px!important;padding:5px 0!important;border:0!important;border-bottom:1px solid rgb(217 213 199 / 60%)!important;border-radius:0!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-item code{color:#4e5448!important;font:400 9.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths-remove{padding:0 4px!important;border:0!important;background:transparent!important;color:#8a8f82!important;font:400 9px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;text-decoration:underline!important;text-underline-offset:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths .dsh-mobile-control__section-title{margin:0 0 5px!important;color:#4e5448!important;font:600 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:0!important;text-transform:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__ws-paths .dsh-mobile-control__intro{margin:0 0 8px!important;font-size:10px!important}

/* ---------- shared status / notices / forms ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__release-notice,
#dsh-mobile-control-panel .dsh-mobile-control__update-card,
#dsh-mobile-control-panel .dsh-mobile-control__component-note{
  margin:0 0 16px!important;
  padding:9px 0 9px 11px!important;
  border:0!important;
  border-left:2px solid var(--mst-amber)!important;
  border-radius:0!important;
  background:transparent!important;
  color:#666c5f!important;
  font:400 10.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__update-card-title{color:#2b3026!important;font-size:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__status{
  margin:6px 0 0!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
  color:#7d8275!important;
  font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__status.is-running{color:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__status.is-error{color:var(--mst-red)!important}
#dsh-mobile-control-panel .dsh-mobile-control__actions button,
#dsh-mobile-control-panel .dsh-mobile-control__primary,
#dsh-mobile-control-panel .dsh-mobile-control__secondary{
  border-radius:4px!important;
  box-shadow:none!important;
  font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__primary{background:var(--mst-leaf)!important;border-color:var(--mst-leaf)!important;color:#f6f3e9!important}
#dsh-mobile-control-panel .dsh-mobile-control__secondary{background:transparent!important;border-color:var(--mst-rule)!important;color:#4e5448!important}
#dsh-mobile-control-panel .dsh-mobile-control__secondary:hover{background:#e9e6dc!important}
#dsh-mobile-control-panel .dsh-mobile-control__text-link,
#dsh-mobile-control-panel .dsh-mobile-control__manage{
  border:0!important;
  background:transparent!important;
  color:#6f7467!important;
  font:400 9.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  text-decoration:underline!important;
  text-underline-offset:2px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__details{
  margin:12px 0 0!important;
  padding:9px 0 0!important;
  border:0!important;
  border-top:1px solid var(--mst-rule)!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__details summary{cursor:pointer!important;color:#7d8275!important;font:400 9.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__details-body{color:#7d8275!important;font:400 9.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__http-frame-warning{
  margin:0 0 14px!important;
  padding:8px 0 8px 11px!important;
  border:0!important;
  border-left:2px solid var(--mst-amber)!important;
  border-radius:0!important;
  background:transparent!important;
  color:#7c5a38!important;
  font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__field{display:flex!important;flex-direction:column!important;gap:4px!important;margin:0 0 10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__field label{color:#747a6d!important;font-size:9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__field--full{grid-column:1/-1!important}

/* ---------- responsive: compact rail, then single column ---------- */
/* ---------- V6: secondary navigation, compact remote and account ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__subtabs{
  display:inline-flex!important;
  width:max-content!important;
  max-width:100%!important;
  align-items:center!important;
  gap:2px!important;
  margin:0 0 10px!important;
  padding:3px!important;
  border:1px solid var(--mst-rule)!important;
  border-radius:6px!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__subtab{
  min-height:24px!important;
  padding:0 9px!important;
  border:0!important;
  border-radius:4px!important;
  background:transparent!important;
  color:#7d8275!important;
  font:500 10px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  cursor:pointer!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__subtab:hover{background:#e9e6dc!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__subtab.is-active{
  background:#f8f6ef!important;color:var(--mst-ink)!important;font-weight:600!important;
  box-shadow:inset 2px 0 0 var(--mst-leaf)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__subtab.is-active::after{display:none!important;content:none!important}

/* Remote: pairing stays on the surface; channel setup is a secondary drawer. */
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy .dsh-mobile-control__remote-rail-head{order:1!important;margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy .dsh-mobile-control__actions{order:2!important;margin-top:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy .dsh-mobile-control__access{order:3!important;margin-top:9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy .dsh-mobile-control__status{order:4!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-channel-bar{
  margin:0!important;
  padding:12px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-channel-bar .dsh-mobile-control__stage-header{margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-top,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-hero,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-device-section{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-channel-bar{padding-top:0!important;border-top:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-settings{
  display:block!important;
  margin:0!important;
  padding:12px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__provider-section{padding-top:4px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-channel-bar{display:none!important}

/* A labelled copy field instead of a large empty white pill. */
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access{
  display:grid!important;
  width:100%!important;
  min-height:31px!important;
  grid-template-columns:minmax(0,1fr) 24px!important;
  grid-template-areas:"label label" "link copy"!important;
  align-items:center!important;
  gap:1px 8px!important;
  box-sizing:border-box!important;
  margin:10px 0 0!important;
  padding:0 0 6px!important;
  border:0!important;
  border-bottom:1px solid #d9d5c7!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-label{
  grid-area:label!important;
  padding:0!important;
  border:0!important;
  color:#92978a!important;
  font:500 8px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.1em!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-link{
  grid-area:link!important;
  min-width:0!important;
  overflow:hidden!important;
  color:#3d4337!important;
  font:400 10.5px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  text-overflow:ellipsis!important;
  text-decoration:none!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-link:hover{color:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-copy{
  grid-area:copy!important;
  display:grid!important;width:24px!important;height:24px!important;min-width:24px!important;
  place-items:center!important;padding:0!important;border:0!important;border-radius:4px!important;
  background:transparent!important;color:#858a7d!important;box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-copy:hover{background:#e8e4d8!important;color:var(--mst-ink)!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access-copy svg{width:12px!important;height:12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions button.is-stop{
  border-color:transparent!important;background:transparent!important;color:#8a6f61!important;
  padding-right:3px!important;padding-left:3px!important;box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions button.is-stop:hover{
  background:#f1e6e1!important;color:#7a4e3d!important;
}

/* Account: one compact identity block, inline action, facts without numbering. */
#dsh-mobile-control-panel .dsh-mobile-control__account-card{
  display:grid!important;
  width:100%!important;
  max-width:600px!important;
  grid-template-columns:minmax(0,1fr)!important;
  gap:14px!important;
  align-items:start!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-card-body{
  display:flex!important;
  min-width:0!important;
  flex-direction:column!important;
  gap:10px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefits{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion{
  display:flex!important;
  width:100%!important;
  max-width:600px!important;
  align-items:center!important;
  justify-content:space-between!important;
  gap:18px!important;
  margin:12px 0 0!important;
  padding:13px 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy{
  display:flex!important;
  min-width:0!important;
  flex-direction:column!important;
  gap:2px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-eyebrow{
  color:#92978a!important;font:500 7.5px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.16em!important;text-transform:uppercase!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy strong{
  color:#3d4337!important;font:600 11px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy span:last-child{
  max-width:42ch!important;color:#858a7d!important;font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-art{
  display:block!important;width:78px!important;height:92px!important;flex:none!important;
  object-fit:contain!important;object-position:center bottom!important;opacity:.94!important;
  filter:drop-shadow(0 4px 8px rgb(24 44 30 / 7%))!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-head{
  display:flex!important;
  align-items:center!important;
  gap:10px!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-avatar{width:34px!important;height:34px!important;min-width:34px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-title{font-size:23px!important;letter-spacing:-.02em!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-subtitle{
  max-width:38ch!important;color:#777c6f!important;
  font:400 10.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-badge,
#dsh-mobile-control-panel .dsh-mobile-control__account-connection-badge{
  padding:2px 5px!important;border-radius:3px!important;font-size:7.5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line{
  display:flex!important;
  min-height:38px!important;
  align-items:center!important;
  justify-content:flex-end!important;
  gap:12px!important;
  padding:9px 0 0!important;
  border-top:1px solid rgb(217 213 199 / 70%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line .dsh-mobile-control__account-status{
  min-width:0!important;
  flex:1!important;
  margin:0!important;
  color:#858a7d!important;
  font:400 9.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line .dsh-mobile-control__account-form{flex:none!important;margin:0 0 0 auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line .dsh-mobile-control__account-start{
  display:inline-flex!important;
  width:auto!important;
  min-width:118px!important;
  height:31px!important;
  min-height:31px!important;
  align-items:center!important;
  justify-content:center!important;
  padding:0 11px!important;
  border:1px solid var(--mst-leaf)!important;
  border-radius:4px!important;
  background:var(--mst-leaf)!important;
  color:#f6f3e9!important;
  font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-action-line .dsh-mobile-control__account-start:hover{background:#174f3b!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-pairing{
  grid-template-columns:170px minmax(0,1fr)!important;
  gap:20px!important;
  margin:2px 0 0!important;
  padding:13px 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-qr{width:164px!important;height:164px!important;min-height:164px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-qr-frame{min-height:164px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefits{
  max-width:600px!important;
  gap:0!important;
  margin:8px 0 0!important;
  padding:8px 0 0!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit{
  display:block!important;
  padding:6px 0!important;
  border-bottom:1px solid rgb(217 213 199 / 60%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit::before{display:none!important;content:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy{
  display:grid!important;
  grid-template-columns:82px minmax(0,1fr)!important;
  gap:10px!important;
  align-items:baseline!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy strong{
  color:#3d4337!important;font:500 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit-copy span{
  color:#858a7d!important;font:400 9.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-footer{margin-top:12px!important;padding:12px 0 0!important;border-top:1px solid var(--mst-rule)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-footer-note{
  margin:0 0 5px!important;color:#5a6053!important;
  font:500 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-privacy{margin:0!important;font-size:9px!important;line-height:1.45!important}

@container (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__account-card{grid-template-columns:1fr!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-companion-art{width:66px!important;height:78px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-watermark{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-action-line{flex-wrap:wrap!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-action-line .dsh-mobile-control__account-form{margin-left:auto!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access{grid-template-columns:1fr 24px!important}
}

@container (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__shell{grid-template-columns:1fr!important;grid-template-rows:auto minmax(0,1fr)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar{
    display:block!important;
    padding:10px 18px 9px!important;
    border-right:0!important;
    border-bottom:1px solid var(--mst-rule)!important;
  }
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar-label{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar{display:flex!important;flex-direction:row!important;align-items:center!important;gap:14px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__switcher{flex:1!important;flex-direction:row!important;gap:2px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab{width:auto!important;padding:0 11px!important;min-height:30px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab::before{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__overview{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar-foot{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__workspace{padding:20px 20px 24px!important}
}
@container (max-width:640px){
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero{grid-template-columns:minmax(0,1fr) 156px!important;gap:0 22px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__qr,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr .dsh-mobile-control__qr,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr{width:150px!important;max-width:150px!important;min-height:150px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__qr img{width:138px!important;height:138px!important;max-width:138px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty{width:150px!important;min-height:150px!important;padding:12px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__devices{grid-template-columns:1fr!important}
  #dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device:nth-child(2){border-top:1px solid rgb(217 213 199 / 72%)!important;padding-top:7px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__provider-choices{grid-template-columns:1fr!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-pairing{grid-template-columns:1fr!important}
  #dsh-mobile-control-panel .dsh-mobile-control__account-qr-frame{justify-items:start!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-top{grid-template-columns:1fr!important;grid-template-areas:"title" "intro" "status"!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status{max-width:none!important;text-align:left!important;padding:2px 0 0!important}
}
@media (max-width:620px){
  #dsh-mobile-control-panel{width:calc(100vw - 16px)!important;height:calc(100vh - 16px)!important;max-height:calc(100vh - 16px)!important;border-radius:10px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__header{height:56px!important;min-height:56px!important;padding:0 14px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__workspace{padding:16px 14px 20px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero{display:flex!important;flex-direction:column!important;gap:14px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr{order:2!important;align-self:flex-start!important;justify-self:start!important;margin-top:4px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr{order:2!important;justify-items:start!important;min-height:0!important;margin-top:4px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr .dsh-mobile-control__qr{justify-self:start!important}
}

/* ---------- final flattening: diagnostic groups, hidden contract ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-group{
  display:block!important;
  margin:0!important;
  padding:14px 0 0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-group + .dsh-mobile-control__diagnostic-group{
  margin-top:12px!important;
  padding-top:14px!important;
  border-top:1px solid var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-group-header{
  display:flex!important;
  align-items:baseline!important;
  justify-content:space-between!important;
  gap:16px!important;
  margin:0 0 4px!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-group-header h3{
  margin:0!important;
  color:#4e5448!important;
  font:600 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  letter-spacing:.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-group-header span{
  color:#8a8f82!important;
  font:400 8.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-list{
  display:flex!important;
  flex-direction:column!important;
  gap:0!important;
  margin:0!important;
  padding:0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check{
  display:flex!important;
  align-items:flex-start!important;
  gap:10px!important;
  padding:8px 0!important;
  border:0!important;
  border-bottom:1px solid rgb(217 213 199 / 72%)!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-marker{margin-top:5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker{background:var(--mst-amber)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-info .dsh-mobile-control__diagnostic-marker{background:#9b9f92!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-badge{color:var(--mst-amber)!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-body{flex:1!important;min-width:0!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-body p{
  margin:2px 0 0!important;
  color:#858a7d!important;
  font:400 9.8px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-action{
  margin-top:4px!important;
  color:#6f7467!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-action span{
  margin-right:5px!important;
  color:var(--mst-amber)!important;
  font-size:8.5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-toolbar button{width:auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary-meta{font-size:9px!important}

#dsh-mobile-control-panel .dsh-mobile-control__self-hosted{
  margin:9px 0 0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-summary{
  min-height:0!important;
  padding:9px 0!important;
  border-top:1px solid var(--mst-rule)!important;
  background:transparent!important;
  list-style-position:inside!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-summary strong{color:#3d4337!important;font:600 10.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-summary span span{color:#8a8f82!important;font:400 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-body{padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider.is-frp{min-height:0!important;padding:8px 0!important;border:0!important;background:transparent!important;box-shadow:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body > .dsh-mobile-control__cpolar-setup,
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body > .dsh-mobile-control__cloudflared-setup,
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body > .dsh-mobile-control__frp-setup,
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body > .dsh-mobile-control__origin-setup{
  margin:0!important;
  padding:10px 0 0!important;
  border:0!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions .dsh-mobile-control__primary.is-stop{
  border-color:#d8b8b1!important;
  background:transparent!important;
  color:var(--mst-red)!important;
  font-weight:500!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions .dsh-mobile-control__primary.is-stop:hover{background:#f4e4e1!important}

#dsh-mobile-control-panel .dsh-mobile-control__frp-overview{
  display:flex!important;
  align-items:flex-start!important;
  gap:9px!important;
  margin:10px 0 0!important;
  padding:9px 0!important;
  border:0!important;
  border-top:1px solid rgb(217 213 199 / 65%)!important;
  border-bottom:1px solid rgb(217 213 199 / 65%)!important;
  border-radius:0!important;
  background:transparent!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-mark{
  display:block!important;
  width:6px!important;
  height:6px!important;
  min-width:6px!important;
  margin-top:5px!important;
  overflow:hidden!important;
  border:0!important;
  border-radius:50%!important;
  background:var(--mst-leaf)!important;
  color:transparent!important;
  font-size:0!important;
  line-height:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-body{display:flex!important;min-width:0!important;flex-direction:column!important;gap:1px!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-body strong{color:#2b3026!important;font:600 11px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-body span{overflow:hidden!important;color:#858a7d!important;font:400 9px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;text-overflow:ellipsis!important;white-space:nowrap!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-action{
  display:inline-flex!important;
  width:auto!important;
  min-width:120px!important;
  min-height:32px!important;
  height:32px!important;
  margin:8px 0 0!important;
  padding:0 13px!important;
  border-radius:4px!important;
  font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__danger{
  display:inline-flex!important;
  width:auto!important;
  min-height:32px!important;
  height:32px!important;
  margin:6px 0 0!important;
  padding:0 12px!important;
  border:1px solid #d8b8b1!important;
  border-radius:4px!important;
  background:transparent!important;
  color:var(--mst-red)!important;
  font:500 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__danger:hover{background:#f4e4e1!important}

/* Hidden must win over every layout rule above. */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-device-section{display:flex!important;flex:1 1 auto!important;flex-direction:column!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-devices .dsh-mobile-control__remote-devices-foot{margin-top:auto!important;order:20!important}
#dsh-mobile-control-panel [hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view[hidden]{display:none!important}
`;

export const CONTROL_V5_STYLES = `
/* ============================================================
   Yuyuan Control — compact companion console.
   The left rail is a real index, not an empty column: nav and
   live state sit together, the Q companion owns the remaining
   space. The work area stays typographic and quiet.
   ============================================================ */

#dsh-mobile-control-panel{
  width:min(860px,calc(100vw - 28px))!important;
  height:min(620px,calc(100vh - 28px))!important;
  max-height:min(620px,calc(100vh - 28px))!important;
  border-radius:16px!important;
  background:#f2f0e8!important;
  box-shadow:0 26px 72px rgb(18 21 15 / 26%),0 2px 7px rgb(18 21 15 / 8%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__header{
  height:58px!important;min-height:58px!important;
  padding:0 18px!important;gap:10px!important;
  background:#f8f6ef!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__brand-mark{
  width:30px!important;height:30px!important;
  overflow:hidden!important;border:1px solid #22261d!important;
  border-radius:9px!important;background:#1b1f18!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__brand-image{
  display:block!important;width:100%!important;height:100%!important;
  object-fit:cover!important;object-position:center!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__brand-terminal{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-copy h2{font-size:15px!important;letter-spacing:-.025em!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-meta{font-size:7px!important;letter-spacing:.13em!important;margin-top:3px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-entry,
#dsh-mobile-control-panel .dsh-mobile-control__close{height:27px!important;min-height:27px!important;border-radius:4px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-entry{font-size:10px!important;padding:0 9px!important}

/* shell: compact rail, one quiet work surface */
#dsh-mobile-control-panel .dsh-mobile-control__shell{
  position:relative!important;
  grid-template-columns:190px minmax(0,1fr)!important;
  overflow:hidden!important;
  background:#f2f0e8!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar{
  position:relative!important;z-index:2!important;
  padding:17px 11px 10px!important;
  gap:0!important;
  background:#ece9df!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-label{
  margin:0 0 8px!important;padding:0 9px!important;
  color:#8c9184!important;font-size:7.5px!important;letter-spacing:.16em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar{
  flex:0 0 auto!important;gap:14px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab{
  min-height:32px!important;gap:9px!important;padding:0 9px!important;
  border-radius:4px!important;font-size:12px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab::before{
  width:15px!important;font-size:7.5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab.is-active{
  background:#f8f6ef!important;
  box-shadow:inset 2px 0 0 var(--mst-leaf)!important;
}

/* live state sits directly under the nav — no empty red gap */
#dsh-mobile-control-panel .dsh-mobile-control__overview{
  margin:8px 0 0!important;padding:11px 0 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__overview-head{
  margin:0 0 4px!important;padding:0 9px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__overview-eyebrow{font-size:7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-title{font-size:9.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-tile{padding:5px 9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-label{font-size:9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-value{font-size:10.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__overview-refresh{width:20px!important;height:20px!important;min-width:20px!important}

/* the Q companion belongs to the rail, not to a floating card */
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-art{
  position:relative!important;display:flex!important;
  flex:1 1 auto!important;min-height:0!important;
  align-items:flex-end!important;justify-content:center!important;
  margin:4px -2px 0!important;padding:0 0 8px!important;overflow:hidden!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-art::before{
  position:absolute!important;right:2px!important;bottom:-16px!important;left:2px!important;
  height:118px!important;border-radius:50% 50% 0 0!important;
  background:radial-gradient(ellipse at 50% 70%,rgb(227 236 227 / 75%) 0%,rgb(227 236 227 / 22%) 54%,transparent 74%)!important;
  content:""!important;pointer-events:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-note{
  position:absolute!important;top:2px!important;left:50%!important;z-index:2!important;
  max-width:100%!important;padding:4px 8px!important;
  border:1px solid #d5d1c3!important;border-radius:8px 8px 8px 2px!important;
  background:#f8f6ef!important;color:#71776a!important;
  font:400 9px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;transform:translateX(-50%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-note::after{
  position:absolute!important;bottom:-4px!important;left:22px!important;
  width:7px!important;height:7px!important;
  border-right:1px solid #d5d1c3!important;border-bottom:1px solid #d5d1c3!important;
  background:#f8f6ef!important;content:""!important;transform:rotate(45deg)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-mascot{
  position:relative!important;z-index:1!important;display:block!important;
  width:168px!important;height:168px!important;max-width:100%!important;max-height:168px!important;
  object-fit:contain!important;object-position:bottom center!important;
  filter:drop-shadow(0 8px 16px rgb(28 44 32 / 9%))!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__sidebar-foot{
  margin:5px 0 0!important;padding:8px 9px 0!important;font-size:7.5px!important;
}

/* work area: more measure, less decoration */
#dsh-mobile-control-panel .dsh-mobile-control__workspace{
  position:relative!important;z-index:1!important;
  padding:20px 28px 18px!important;background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__panel-art{
  position:absolute!important;z-index:0!important;
  right:-12px!important;bottom:-18px!important;width:292px!important;height:auto!important;
  opacity:.055!important;pointer-events:none!important;user-select:none!important;
  filter:saturate(.72)!important;
  -webkit-mask-image:linear-gradient(to top,#000 0 52%,transparent 88%)!important;
  mask-image:linear-gradient(to top,#000 0 52%,transparent 88%)!important;
}
#dsh-mobile-control-panel:has(.dsh-mobile-control__view.is-account:not([hidden])) .dsh-mobile-control__panel-art{opacity:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__pane-head{margin:0 0 14px!important}
#dsh-mobile-control-panel .dsh-mobile-control__pane-head::before{margin:0 0 6px!important;font-size:7.5px!important;letter-spacing:.15em!important}
#dsh-mobile-control-panel .dsh-mobile-control__pane-title,
#dsh-mobile-control-panel .dsh-mobile-control__remote-title,
#dsh-mobile-control-panel .dsh-mobile-control__diagnostics-title,
#dsh-mobile-control-panel .dsh-mobile-control__account-title{
  font-size:26px!important;line-height:1.16!important;letter-spacing:-.04em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pane-hint{
  max-width:50ch!important;margin:6px 0 0!important;font-size:11.5px!important;line-height:1.55!important;
}

/* LAN: the QR is a tool, not a poster */
#dsh-mobile-control-panel .dsh-mobile-control__pair-card{
  grid-template-columns:minmax(0,1fr) 172px!important;
  gap:0 24px!important;
  padding:14px 0 11px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-title{font-size:14.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card-hint{font-size:11px!important;margin-top:4px!important}
#dsh-mobile-control-panel .dsh-mobile-control__qr-hint{font-size:9.5px!important;margin-top:8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__status{font-size:9.5px!important;margin-top:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__actions{margin-top:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__primary{
  min-width:174px!important;height:32px!important;min-height:32px!important;
  padding:0 13px!important;font-size:10.5px!important;border-radius:5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__qr,
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr{
  width:164px!important;max-width:164px!important;min-height:164px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__qr img,
#dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr img{
  width:150px!important;height:150px!important;max-width:150px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__qr::before{opacity:.38!important;inset:3px!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card{padding:10px 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__access{
  grid-template-columns:70px minmax(0,1fr) 24px!important;gap:10px!important;padding:3px 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__access-label{font-size:9.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__access-link{font-size:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section{padding:12px 0 0!important;gap:3px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__devices{column-gap:28px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device{padding:6px 0!important;gap:7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device:nth-child(-n+2){padding-top:1px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-label{font-size:11.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-meta{font-size:9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section-title{font-size:8px!important}

/* Remote: status gets its own line, so long errors never collide with the title */
#dsh-mobile-control-panel .dsh-mobile-control__remote-top{
  grid-template-columns:minmax(0,1fr)!important;
  grid-template-areas:"title" "intro" "status"!important;
  gap:3px 0!important;align-items:start!important;
  margin:0 0 13px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status{
  grid-area:status!important;max-width:100%!important;
  margin:5px 0 0!important;padding:0!important;
  text-align:left!important;font-size:9.5px!important;line-height:1.5!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status::before{
  display:inline-block!important;width:5px!important;height:5px!important;
  margin:0 6px 1px 0!important;border-radius:50%!important;
  background:var(--mst-amber)!important;content:""!important;vertical-align:middle!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status.is-running::before{background:var(--mst-leaf)!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-top > .dsh-mobile-control__status.is-error::before{background:var(--mst-red)!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-intro,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote .dsh-mobile-control__intro{font-size:11px!important;line-height:1.55!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero{
  grid-template-columns:minmax(0,1fr) 164px!important;
  gap:0 24px!important;padding:13px 0 12px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-copy{min-height:164px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-head{margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-title{font-size:14px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-rail-hint{font-size:10px!important;margin-top:3px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions{gap:6px!important;margin-top:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__actions button{
  min-height:31px!important;height:31px!important;padding:0 11px!important;font-size:10px!important;border-radius:5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access{
  margin-top:auto!important;padding-top:7px!important;
  grid-template-columns:64px minmax(0,1fr) 24px!important;gap:9px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr{min-height:164px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty{
  width:164px!important;min-height:164px!important;
  align-items:center!important;justify-content:flex-end!important;
  gap:2px!important;padding:9px 10px 11px!important;
  border:1px solid var(--mst-rule)!important;border-radius:7px!important;
  background:color-mix(in srgb,var(--mst-card) 46%,transparent)!important;
  text-align:center!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-art{
  display:block!important;width:72px!important;height:72px!important;
  margin:0 auto 2px!important;object-fit:contain!important;
  opacity:.9!important;filter:drop-shadow(0 4px 8px rgb(24 44 30 / 8%))!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-title{font-size:10px!important;line-height:1.35!important;color:#4a5044!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-hint{font-size:9px!important;line-height:1.45!important;max-width:18ch!important;color:#858a7d!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-channels{padding:12px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__stage-header{margin:0 0 6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-choices{column-gap:18px!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider{
  min-width:0!important;gap:1px!important;padding:7px 0 7px 8px!important;
  border-bottom:1px solid rgb(217 213 199 / 62%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider.is-selected{
  padding-left:8px!important;background:color-mix(in srgb,var(--mst-leaf-soft) 58%,transparent)!important;
  box-shadow:inset 2px 0 0 var(--mst-leaf)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__provider-top strong{font-size:10.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-badge{font-size:7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-section{gap:0 5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings{margin-top:12px!important;padding-top:12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted{margin-top:7px!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-summary{padding:8px 0!important}

/* Account: shorter measure, footer still anchors the page */
#dsh-mobile-control-panel .dsh-mobile-control__account-card,
#dsh-mobile-control-panel .dsh-mobile-control__account-benefits{max-width:600px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-head{padding:0 0 12px!important;gap:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-avatar{width:34px!important;height:34px!important;min-width:34px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-title{font-size:25px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-card{gap:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-intro{font-size:11px!important;line-height:1.6!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-form .dsh-mobile-control__primary{
  min-width:158px!important;height:32px!important;min-height:32px!important;
  padding:0 13px!important;font-size:10.5px!important;border-radius:5px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pane-head::before{display:none!important;content:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pair-card .dsh-mobile-control__qr{width:150px!important;height:150px!important;min-height:150px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pair-card .dsh-mobile-control__qr img{width:136px!important;height:136px!important;max-width:136px!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__device{padding:5px 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefits{margin-top:12px!important;padding-top:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-benefit{padding:7px 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion{
  display:flex!important;width:100%!important;max-width:600px!important;
  align-items:center!important;gap:12px!important;
  margin:6px 0 0!important;padding:6px 0 0!important;
  border-top:1px solid color-mix(in srgb,var(--mst-rule) 72%,transparent)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-art{
  display:block!important;width:72px!important;height:72px!important;
  flex:none!important;object-fit:contain!important;
  filter:drop-shadow(0 4px 8px rgb(24 44 30 / 7%))!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy{
  display:flex!important;min-width:0!important;max-width:280px!important;flex-direction:column!important;gap:2px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy strong{
  color:#3d4337!important;font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-companion-copy span{
  color:#858a7d!important;font:400 9px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-footer{padding-top:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-path-line{margin-top:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-privacy{margin:6px 0 0!important;font-size:9px!important;line-height:1.45!important}

/* Diagnostics: a clean check sheet */
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-summary{padding:11px 0!important;margin-bottom:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-toolbar{margin-bottom:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-run,
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-copy{height:31px!important;min-height:31px!important;border-radius:5px!important;font-size:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check{padding:7px 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-header strong{font-size:10.5px!important}
#dsh-mobile-control-panel .dsh-mobile-control__diagnostic-check-body p{font-size:9.5px!important}

@container (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__shell{grid-template-columns:1fr!important;grid-template-rows:auto minmax(0,1fr)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar{display:block!important;padding:8px 16px 7px!important;border-right:0!important;border-bottom:1px solid var(--mst-rule)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar-label,
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar-art,
  #dsh-mobile-control-panel .dsh-mobile-control__sidebar-foot,
  #dsh-mobile-control-panel .dsh-mobile-control__panel-art{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar{display:flex!important;flex-direction:row!important;align-items:center!important;gap:10px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__switcher{flex:1!important;flex-direction:row!important;gap:2px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab{width:auto!important;min-height:29px!important;padding:0 10px!important;font-size:11px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__topbar .dsh-mobile-control__tab::before{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__overview{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__workspace{padding:16px 18px 20px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero,
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card{grid-template-columns:minmax(0,1fr) 156px!important;gap:0 18px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty,
  #dsh-mobile-control-panel .dsh-mobile-control__qr,
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr{width:150px!important;max-width:150px!important;min-height:150px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__qr img,
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr img{width:136px!important;height:136px!important;max-width:136px!important}
}
@media (max-width:620px){
  #dsh-mobile-control-panel{width:calc(100vw - 16px)!important;height:calc(100vh - 16px)!important;max-height:calc(100vh - 16px)!important;border-radius:10px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__header{height:54px!important;min-height:54px!important;padding:0 13px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__workspace{padding:14px 13px 18px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero{display:flex!important;flex-direction:column!important;gap:12px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__pair-card .dsh-mobile-control__qr,
  #dsh-mobile-control-panel .dsh-mobile-control__remote-hero-qr{order:2!important;align-self:flex-start!important;justify-self:start!important;margin-top:2px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty{width:150px!important;min-height:150px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__remote-qr-empty-art{width:62px!important;height:62px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__devices{grid-template-columns:1fr!important}
  #dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__device:nth-child(2){border-top:1px solid rgb(217 213 199 / 72%)!important;padding-top:6px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__provider-choices{grid-template-columns:1fr!important}
}

/* A hidden surface is never allowed to keep its layout because of a stronger display rule. */
#dsh-mobile-control-panel [hidden]{display:none!important}

/* A quiet character watermark fills the lower account field without becoming a second hero. */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-account{position:relative!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-watermark{
  display:none!important;
  position:absolute!important;right:26px!important;bottom:10px!important;
  width:128px!important;height:156px!important;object-fit:contain!important;object-position:center bottom!important;
  opacity:.075!important;pointer-events:none!important;filter:grayscale(.18)!important;z-index:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-account > :not(.dsh-mobile-control__account-watermark){
  position:relative!important;z-index:1!important;
}

/* The ledger's last row should end above the panel edge, not produce a phantom scrollbar. */
#dsh-mobile-control-panel .dsh-mobile-control__workspace{padding-bottom:4px!important}

/* Final geometry for the labelled remote address row: two tracks, no phantom third column. */
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero .dsh-mobile-control__access{
  grid-template-columns:minmax(0,1fr) 24px!important;
  grid-template-areas:"label label" "link copy"!important;
  padding-top:0!important;
  border-top:0!important;
  border-bottom:1px solid #d9d5c7!important;
}

/* ==========================================================================
   Settings — channel routing reimagined as a carded, quiet console.
   ========================================================================== */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__workspace{
  padding-bottom:18px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings{
  position:relative!important;
  display:block!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings[hidden]{display:none!important}

/* Faint mascot as a corner anchor — keeps the panel from feeling empty. */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-remote.show-settings .dsh-mobile-control__remote-channel-bar{
  display:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-mascot{
  display:none!important;
  position:absolute!important;
  top:6px!important;
  right:2px!important;
  width:156px!important;
  height:156px!important;
  object-fit:contain!important;
  opacity:.12!important;
  filter:none!important;
  pointer-events:none!important;
}

/* ---------- header ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero{
  display:flex!important;
  align-items:flex-end!important;
  justify-content:space-between!important;
  gap:16px!important;
  padding:2px 2px 10px!important;
  border-bottom:1px solid #ded9ca!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-main{min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-overline{
  margin:0 0 6px!important;
  color:#8a9082!important;
  font:600 8px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.2em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero h3{
  margin:0!important;
  color:#181b16!important;
  font:650 19px/1.15 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  letter-spacing:-.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-main > p:last-child{
  max-width:56ch!important;
  margin:7px 0 0!important;
  color:#6f7568!important;
  font:400 10.5px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-actions{
  display:flex!important;
  align-items:center!important;
  gap:9px!important;
  flex:none!important;
  align-self:flex-end!important;
  margin-bottom:3px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-note{
  color:#9a9f91!important;
  font:400 9px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-close{
  appearance:none!important;
  height:26px!important;
  padding:0 12px!important;
  border:1px solid #d6d1c0!important;
  border-radius:7px!important;
  background:#fffdf8!important;
  color:#4f5549!important;
  font:500 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
  cursor:pointer!important;
  box-shadow:0 1px 2px rgb(24 27 22 / 3%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-close:hover{
  background:#f3f0e6!important;
  border-color:#c6c0ac!important;
}

/* ---------- body / channel picker ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__settings-body{
  display:block!important;
  padding-top:12px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels{
  position:static!important;
  max-height:none!important;
  overflow:visible!important;
  margin:0 0 18px!important;
  padding:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-section{
  display:grid!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  align-items:center!important;
  column-gap:8px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__section-title{
  margin:0!important;
  color:#3a4035!important;
  font:650 12.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-info{
  grid-column:2!important;
  grid-row:1!important;
}

/* One radio card per channel — readable and calm, not a cramped chip rail. */
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-choices{
  grid-column:1/-1!important;
  display:flex!important;
  flex-direction:column!important;
  gap:5px!important;
  margin-top:10px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider{
  display:grid!important;
  grid-template-columns:20px minmax(0,1fr)!important;
  grid-template-rows:auto auto!important;
  column-gap:11px!important;
  row-gap:2px!important;
  align-items:center!important;
  width:100%!important;
  min-height:36px!important;
  margin:0!important;
  padding:7px 13px 7px 12px!important;
  border:1px solid #ded9c9!important;
  border-radius:12px!important;
  background:#fffdf8!important;
  box-shadow:0 1px 2px rgb(24 27 22 / 3%)!important;
  text-align:left!important;
  cursor:pointer!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider:hover{
  border-color:#c6c0ac!important;
  background:#fbf9f1!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider::before{
  content:""!important;
  grid-column:1!important;
  grid-row:1 / span 2!important;
  align-self:center!important;
  width:16px!important;
  height:16px!important;
  margin:0!important;
  border:1.5px solid #b7bcad!important;
  border-radius:50%!important;
  background:#fffdf8!important;
  box-sizing:border-box!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-checked="true"],
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"]{
  border-color:#8fb49a!important;
  background:#edf5eb!important;
  box-shadow:0 1px 3px rgb(29 96 71 / 10%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-checked="true"]::before,
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"]::before{
  border-color:#2f6e50!important;
  background:#2f6e50!important;
  box-shadow:inset 0 0 0 4px #edf5eb!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-top{
  grid-column:2!important;
  grid-row:1!important;
  display:flex!important;
  align-items:center!important;
  gap:6px!important;
  min-width:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-top strong{
  color:#33392e!important;
  font:600 12px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-badge{
  padding:1px 7px!important;
  border:0!important;
  border-radius:999px!important;
  background:#efede2!important;
  color:#7d8376!important;
  font:500 8.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-badge.is-cpolar{
  background:#e8f0f5!important;
  color:#3f6e86!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-checked="true"] .dsh-mobile-control__provider-badge,
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"] .dsh-mobile-control__provider-badge{
  background:#dceadf!important;
  color:#3f6e51!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-description{
  grid-column:2!important;
  grid-row:2!important;
  display:none!important;
  color:#8a9082!important;
  font:400 9.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  overflow:hidden!important;
  text-overflow:ellipsis!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-checked="true"] .dsh-mobile-control__provider-description,
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"] .dsh-mobile-control__provider-description{
  display:block!important;
}

/* Self-hosted group reads as a section label with the same radio cards below. */
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted{
  grid-column:1/-1!important;
  margin-top:12px!important;
  padding:0!important;
  border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  padding:0 0 7px!important;
  list-style:none!important;
  cursor:default!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary::-webkit-details-marker{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary-text{display:block!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary-text strong{
  color:#3a4035!important;
  font:650 12.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary > span:first-child > span{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-summary .dsh-mobile-control__provider-badge{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-body{
  display:flex!important;
  flex-direction:column!important;
  gap:7px!important;
  padding:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted-body .dsh-mobile-control__provider{
  width:100%!important;
  max-width:none!important;
}

#dsh-mobile-control-panel .dsh-mobile-control__settings-channel-hint{
  display:none!important;
}

/* ---------- parameter card ---------- */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config{
  max-height:none!important;
  overflow:visible!important;
  padding:12px 14px 14px!important;
  border:1px solid #ded9c9!important;
  border-radius:14px!important;
  background:#fffdf8!important;
  box-shadow:0 1px 3px rgb(24 27 22 / 4%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head{
  margin-bottom:13px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-overline{
  margin:0 0 5px!important;
  color:#9a9f91!important;
  font:600 7.5px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  letter-spacing:.18em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head h3{
  margin:0!important;
  color:#2c3128!important;
  font:650 15px/1.25 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head p{
  margin:5px 0 0!important;
  color:#8a9082!important;
  font:400 9.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__provider-setup-body{
  padding:0!important;
}

/* success banner */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview{
  display:grid!important;
  grid-template-columns:30px minmax(0,1fr)!important;
  align-items:center!important;
  gap:11px!important;
  margin:0 0 13px!important;
  padding:11px 13px!important;
  border:1px solid #b9d8c3!important;
  border-radius:11px!important;
  background:#edf7f0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview-mark{
  display:grid!important;
  width:28px!important;
  height:28px!important;
  place-items:center!important;
  border-radius:50%!important;
  background:#1d6047!important;
  color:#fff!important;
  font:700 13px/1 system-ui!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview-body{
  display:flex!important;
  min-width:0!important;
  flex-direction:column!important;
  gap:3px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview strong{
  color:#1d6047!important;
  font-size:11.5px!important;
  line-height:1.35!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-overview-endpoint{
  color:#5f7a68!important;
  font:400 9.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}

/* disclosure rows */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details{
  margin:0!important;
  padding:0!important;
  border:0!important;
  border-top:1px solid #ece8db!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group summary,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details summary{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  min-height:34px!important;
  padding:0!important;
  color:#3a4035!important;
  font:550 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  list-style:none!important;
  cursor:pointer!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group summary::-webkit-details-marker,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details summary::-webkit-details-marker{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group summary::after,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details summary::after{
  content:"+"!important;
  margin-left:8px!important;
  color:#a4a99a!important;
  font:400 13px/1 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group[open] summary::after,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details[open] summary::after{content:"−"!important}

/* hidden duplicate step title inside disclosure */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-group > .dsh-mobile-control__frp-step > strong:first-child{
  display:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-step{
  margin:0!important;
  padding:6px 0 10px!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-step > strong{
  display:block!important;
  margin:0 0 5px!important;
  color:#40463b!important;
  font:600 11px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-step p,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-hint,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-requirement{
  margin:3px 0 8px!important;
  color:#7b8173!important;
  font:400 10px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}

/* fields */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-fields,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__origin-fields{
  display:grid!important;
  grid-template-columns:repeat(2,minmax(0,1fr))!important;
  gap:9px 12px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__field{
  min-width:0!important;
  gap:5px!important;
  color:#6f7568!important;
  font:500 10px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__field input,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__field select,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__token{
  width:100%!important;
  height:34px!important;
  box-sizing:border-box!important;
  padding:0 10px!important;
  border:1px solid #dcd7c7!important;
  border-radius:7px!important;
  background:#fbfaf5!important;
  color:#2f352a!important;
  font-size:11px!important;
  box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__field input:focus,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__field select:focus{
  border-color:#7a9d85!important;
  box-shadow:0 0 0 3px rgb(47 111 82 / 10%)!important;
}

/* action bar keeps the primary action always visible */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-action-bar{
  display:flex!important;
  align-items:center!important;
  justify-content:space-between!important;
  gap:10px!important;
  margin:10px 0 0!important;
  padding:10px 0 0!important;
  border-top:1px solid #ece8db!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-action-bar .dsh-mobile-control__component-status{
  margin:0!important;
  flex:1!important;
  min-width:0!important;
  color:#7d8376!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-action-bar .dsh-mobile-control__primary{
  flex:none!important;
  min-width:92px!important;
}

/* buttons */
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__actions{
  gap:8px!important;
  margin-top:10px!important;
  flex-wrap:wrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__primary,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__secondary,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__danger{
  min-height:32px!important;
  height:32px!important;
  padding:0 14px!important;
  font-size:11px!important;
  border-radius:7px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__primary{
  background:#1d6047!important;
  border-color:#1d6047!important;
  color:#fff!important;
  font-weight:600!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__primary:hover{
  background:#174d3a!important;
}

#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__component-status,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__component-note,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__origin-warning{
  font-size:10px!important;
  line-height:1.5!important;
  margin:4px 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-log-title[hidden]{
  display:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__frp-log{
  max-height:74px!important;
  margin:6px 0 0!important;
  padding:8px 9px!important;
  border-radius:7px!important;
  font-size:9px!important;
  line-height:1.5!important;
  overflow:auto!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__details-body{
  padding:5px 0 9px!important;
  font-size:10px!important;
  line-height:1.55!important;
  color:#858a7d!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__storage{
  display:inline-block!important;
  margin:3px 0!important;
  padding:2px 5px!important;
  font-size:9px!important;
  border-radius:4px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__text-link{
  font-size:10px!important;
  color:#4f755d!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__guide{
  margin:12px 0 0!important;
  padding:0!important;
  border:0!important;
  background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__guide-title{
  font-size:11px!important;
  margin:0 0 4px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__guide-summary,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__guide-steps,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config .dsh-mobile-control__guide-note{
  font-size:10px!important;
  line-height:1.55!important;
}

@container (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__settings-hero{align-items:flex-start!important;gap:10px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__settings-hero-note{display:none!important}
  #dsh-mobile-control-panel .dsh-mobile-control__settings-mascot{opacity:.04!important;width:110px!important;height:110px!important}
}

/* Account-service health strip + certificate drawer. */
#dsh-mobile-control-panel .dsh-mobile-control__account-server{
  display:flex!important;
  align-items:center!important;
  gap:8px!important;
  flex-wrap:wrap!important;
  min-height:34px!important;
  padding:8px 0!important;
  border-top:1px solid rgb(217 213 199 / 60%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-dot{
  width:6px!important;height:6px!important;flex:none!important;border-radius:50%!important;
  background:#b3b7aa!important;box-shadow:0 0 0 3px rgb(179 183 170 / 14%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-server.is-ok .dsh-mobile-control__account-server-dot{background:#4f8b5e!important;box-shadow:0 0 0 3px rgb(79 139 94 / 14%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server.is-warn .dsh-mobile-control__account-server-dot{background:#b07a2f!important;box-shadow:0 0 0 3px rgb(176 122 47 / 14%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server.is-bad .dsh-mobile-control__account-server-dot{background:#b9553f!important;box-shadow:0 0 0 3px rgb(185 85 63 / 14%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-name{
  flex:none!important;color:#6c7263!important;
  font:600 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  letter-spacing:.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-endpoint{
  min-width:0!important;flex:1 1 160px!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;
  color:#5f6557!important;font:400 10.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-server.is-bad .dsh-mobile-control__account-server-endpoint{color:#9d4b39!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server.is-warn .dsh-mobile-control__account-server-endpoint{color:#8a631f!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-actions{display:flex!important;flex:none!important;gap:6px!important;margin-left:auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-button{
  display:inline-flex!important;align-items:center!important;justify-content:center!important;
  height:24px!important;padding:0 8px!important;border:1px solid var(--mst-rule)!important;border-radius:5px!important;
  background:var(--mst-card)!important;color:#5c6355!important;cursor:pointer!important;
  font:500 9.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-button:hover{border-color:#b9c2b2!important;background:#f7f8f1!important;color:#2f3a2c!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-button:disabled{opacity:.5!important;cursor:default!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-server-hint{
  margin:-2px 0 0!important;padding:0 0 8px!important;color:#8a6a4a!important;
  font:400 10px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca{
  display:grid!important;gap:8px!important;margin-top:2px!important;padding:12px 0 2px!important;
  border-top:1px dashed var(--mst-rule)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-title{margin:0!important;color:#343b30!important;font:600 11.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-intro{margin:0!important;color:#828879!important;font:400 10px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-input{
  width:100%!important;min-height:78px!important;padding:9px 10px!important;box-sizing:border-box!important;resize:vertical!important;
  border:1px solid var(--mst-rule)!important;border-radius:7px!important;background:#fbfbf5!important;color:#3c4337!important;
  font:400 9.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;outline:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-input:focus{border-color:#9fb495!important;box-shadow:0 0 0 3px rgb(95 143 85 / 10%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-row{display:flex!important;align-items:center!important;gap:8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-file{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-import{height:28px!important;min-height:28px!important;padding:0 12px!important;font-size:10px!important;border-radius:5px!important;margin-left:auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-status{margin:0!important;color:#4f755d!important;font:400 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-list{display:grid!important;gap:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-empty{margin:0!important;color:#9aa08f!important;font:400 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-item{
  display:flex!important;align-items:center!important;gap:10px!important;padding:7px 9px!important;
  border:1px solid rgb(217 213 199 / 70%)!important;border-radius:6px!important;background:#fafaf3!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-item-copy{display:flex!important;min-width:0!important;flex:1!important;flex-direction:column!important;gap:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-item-copy strong{color:#3d4337!important;font:600 10px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__account-ca-item-copy code{
  overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;color:#8b9182!important;
  font:400 8.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}

/* Connection policy: one calm band above the parameter form. */
#dsh-mobile-control-panel .dsh-mobile-control__policy{
  display:flex!important;align-items:center!important;gap:18px!important;
  margin:0 0 12px!important;padding:9px 0 11px!important;
  border:0!important;border-bottom:1px solid rgb(217 213 199 / 60%)!important;border-radius:0!important;background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-head{display:flex!important;flex-direction:column!important;gap:2px!important;flex:0 0 auto!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-head h4{margin:0!important;color:#2f362c!important;font:600 11.5px/1.3 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-head p{margin:0!important;color:#939988!important;font:400 9px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-badge{
  order:3!important;flex:none!important;padding:2px 6px!important;border-radius:4px!important;background:#e8f0e2!important;color:#4c6f45!important;
  font:500 9px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-rows{display:flex!important;align-items:center!important;gap:16px!important;margin:0 0 0 auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-row{
  display:flex!important;align-items:center!important;gap:7px!important;padding:0!important;border:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy{display:block!important;min-width:0!important;flex:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy strong{display:block!important;color:#404739!important;font:500 10px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;white-space:nowrap!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy span{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-switch{
  position:relative!important;display:inline-flex!important;align-items:center!important;flex:none!important;
  width:30px!important;height:18px!important;padding:0!important;border:0!important;border-radius:9px!important;
  background:#d6dacd!important;cursor:pointer!important;transition:background .16s ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-switch.is-on{background:#5f8f55!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-knob{
  position:absolute!important;top:3px!important;left:3px!important;width:12px!important;height:12px!important;border-radius:50%!important;
  background:#fff!important;box-shadow:0 1px 3px rgb(30 40 26 / 22%)!important;transition:transform .16s ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-switch.is-on .dsh-mobile-control__policy-knob{transform:translateX(12px)!important}

/* Compact two-column channel picker: smaller cards, no long single-file stack. */
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-choices{
  display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:6px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider{
  min-height:42px!important;padding:9px 11px!important;border-radius:9px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-top{gap:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-top strong{font-size:11px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-badge{font-size:8px!important;padding:1px 4px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted{grid-column:1/-1!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted[open] .dsh-mobile-control__self-hosted-body{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:6px!important;padding-top:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-description{
  display:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"] .dsh-mobile-control__provider-description{
  display:block!important;margin-top:3px!important;font-size:9px!important;line-height:1.45!important;
  white-space:normal!important;overflow:visible!important;text-overflow:clip!important;max-width:none!important;
}
@container (max-width:560px){
  #dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-choices{grid-template-columns:minmax(0,1fr)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__self-hosted[open] .dsh-mobile-control__self-hosted-body{grid-template-columns:minmax(0,1fr)!important}
}

/* The hidden attribute owns the panel's visibility. The class above sets display:flex, which
   has higher specificity than the user agent's [hidden] rule; without this
   guard the panel renders open on first paint and the close button looks dead. */
#dsh-mobile-control-panel[hidden]{display:none!important}


`;


/**
 * V6 — 一码协同 + 2026 控制面板视觉收敛。
 * References: Apple HIG Settings (grouped, stable panes), Material 3 navigation
 * rail & status chips, Linear density, Vercel monochrome restraint, Stripe
 * typographic precision. Warm paper brand is kept; chrome becomes quieter and
 * the single collaboration QR is the unmistakable primary action.
 */
export const CONTROL_V6_STYLES = `
/* One-code hero */
#dsh-mobile-control-panel .dsh-mobile-control__onecode{
  display:grid!important;
  grid-template-columns:minmax(0,1fr) auto!important;
  gap:24px!important;
  align-items:center!important;
  margin:0 0 18px!important;
  padding:22px 24px!important;
  border:1px solid #d7d2c2!important;
  border-radius:14px!important;
  background:
    radial-gradient(120% 140% at 100% 0%,rgb(229 237 228 / 72%) 0%,transparent 58%),
    #fbf9f2!important;
  box-shadow:0 1px 0 rgb(255 255 255 / 80%) inset,0 10px 28px -18px rgb(38 54 44 / 28%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-copy{min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-eyebrow{
  margin:0 0 7px!important;color:#7d8475!important;
  font:600 9px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.16em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-title{
  margin:0 0 8px!important;color:#20251f!important;
  font:600 21px/1.25 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;letter-spacing:-.01em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-desc{
  max-width:470px!important;margin:0 0 14px!important;color:#666c60!important;
  font:400 11.5px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-channels{display:flex!important;flex-wrap:wrap!important;gap:6px!important;margin:0 0 15px!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip{
  display:inline-flex!important;align-items:center!important;gap:6px!important;
  padding:5px 9px!important;border:1px solid #d9d4c4!important;border-radius:999px!important;
  background:#f6f3ea!important;color:#6e7467!important;
  font:500 10px/1.2 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip b{font-weight:600!important;color:#3c4238!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip em{font-style:normal!important;color:#8b9084!important;font-size:9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-dot{
  display:inline-block!important;width:6px!important;height:6px!important;border-radius:50%!important;
  background:#b8b6aa!important;box-shadow:0 0 0 2px rgb(184 182 170 / 16%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip.is-on{border-color:#b8cfbd!important;background:#eef4ec!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip.is-on .dsh-mobile-control__onecode-dot{background:#2f7b57!important;box-shadow:0 0 0 2px rgb(47 123 87 / 16%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip.is-on em{color:#2f7b57!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip.is-busy .dsh-mobile-control__onecode-dot{background:#c2762a!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip.is-busy em{color:#a25d1c!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-actions{display:flex!important;flex-wrap:wrap!important;gap:8px!important;margin:0 0 10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary,
#dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary{
  min-height:34px!important;padding:0 14px!important;border-radius:7px!important;cursor:pointer!important;
  font:600 11px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  transition:background-color 140ms ease,border-color 140ms ease,transform 120ms ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary{border:1px solid #204d39!important;background:#204d39!important;color:#f7f4ea!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary:hover:not(:disabled){background:#183d2d!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary:active:not(:disabled){transform:translateY(1px)!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary:disabled{opacity:.55!important;cursor:wait!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary{border:1px solid #d5d0c0!important;background:#f8f6ef!important;color:#333a30!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary:hover{border-color:#a9b8a7!important;background:#f1f4ec!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-hint{margin:0 0 3px!important;color:#858a7d!important;font:400 9.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-status{margin:0!important;color:#2f7b57!important;font:500 10px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{
  position:relative!important;display:grid!important;place-items:center!important;
  width:228px!important;min-height:228px!important;padding:18px!important;box-sizing:border-box!important;
  border:1px solid #ded9c9!important;border-radius:14px!important;background:#f8f6ef!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr{display:grid!important;place-items:center!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr img{display:block!important;width:188px!important;height:188px!important;border-radius:4px!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr[hidden],
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-empty[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-empty{display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;gap:6px!important;text-align:center!important;color:#7d8275!important;font-size:10px!important;line-height:1.5!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-empty strong{color:#3c4238!important;font-size:11.5px!important;font-weight:600!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-badge{
  position:absolute!important;top:10px!important;right:10px!important;
  padding:2px 6px!important;border:1px solid #d5d0c0!important;border-radius:4px!important;
  background:#fbf9f2!important;color:#7d8275!important;font:600 8px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
/* Hidden views and card must always stay hidden even with the flex/grid overrides. */
#dsh-mobile-control-panel .dsh-mobile-control__view[hidden],
#dsh-mobile-control-panel .dsh-mobile-control__onecode[hidden]{display:none!important}
/* Hide the older per-channel QR stations: one code is the primary flow. */
#dsh-mobile-control-panel .dsh-mobile-control__pair-card,
#dsh-mobile-control-panel .dsh-mobile-control__remote-hero,
#dsh-mobile-control-panel .dsh-mobile-control__rail-footer{display:none!important}
/* Single-column rhythm on both connection panes. */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack{display:flex!important;flex-direction:column!important;gap:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-main,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack .dsh-mobile-control__pane-rail{display:contents!important}
/* Apple HIG-style grouped surfaces and restrained typography. */
#dsh-mobile-control-panel .dsh-mobile-control__lan-setup,
#dsh-mobile-control-panel .dsh-mobile-control__lan-card,
#dsh-mobile-control-panel .dsh-mobile-control__device-section,
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section,
#dsh-mobile-control-panel .dsh-mobile-control__strategy,
#dsh-mobile-control-panel .dsh-mobile-control__remote-channel-bar{
  border-color:#dcd7c7!important;border-radius:12px!important;background:#fbf9f2!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__pane-title{letter-spacing:-.01em!important}
#dsh-mobile-control-panel .dsh-mobile-control__device:hover{background:#f4f1e7!important}
#dsh-mobile-control-panel .dsh-mobile-control__primary,
#dsh-mobile-control-panel .dsh-mobile-control__secondary{border-radius:7px!important;transition:background-color 140ms ease,border-color 140ms ease!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-revoke{border-radius:6px!important}
/* Responsive: stack the hero below 680px, QR first on narrow screens. */
@container (max-width:680px){
  #dsh-mobile-control-panel .dsh-mobile-control__onecode{
    grid-template-columns:minmax(0,1fr)!important;gap:16px!important;padding:16px!important;
  }
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{
    width:100%!important;min-height:0!important;padding:14px!important;
  }
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-title{font-size:18px!important}
}
@media (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__onecode{grid-template-columns:minmax(0,1fr)!important;gap:16px!important;padding:16px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{width:100%!important;min-height:0!important;padding:14px!important}
}
@media (prefers-reduced-motion:reduce){
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-primary,
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary{transition:none!important}
}
/* Must come last: beats the flex/grid layout overrides above when a view hides. */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-stack[hidden],
#dsh-mobile-control-panel .dsh-mobile-control__onecode[hidden]{display:none!important}
`;


/**
 * V7 — 局域网与远程访问合并为单一连接页：
 * 总开关 + 远程开关（配置后解锁）+ 唯一配对码，并统一处理窄屏与文字换行。
 */
export const CONTROL_V7_STYLES = `
/* 单一连接页：去掉 LAN/远程二级页签与旧 QR 站 */
#dsh-mobile-control-panel .dsh-mobile-control__legacy-subtabs{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan{
  display:flex!important;flex-direction:column!important;gap:16px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pane-head{margin:0!important;padding:2px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pane-title{
  margin:0!important;font-size:23px!important;line-height:1.25!important;letter-spacing:-.02em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__pane-hint{
  max-width:62ch!important;margin:6px 0 0!important;color:#6b7164!important;
  font:400 11.5px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan > *{
  width:100%!important;max-width:100%!important;min-width:0!important;box-sizing:border-box!important;
  margin-left:0!important;margin-right:0!important;order:0!important;flex:0 0 auto!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__device-section,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__lan-card,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__strategy,
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__remote-settings{order:0!important}

/* 总开关 + 远程开关 */
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel{
  display:flex!important;flex-direction:column!important;gap:0!important;
  margin:0!important;padding:18px 20px 14px!important;overflow:visible!important;
  border:1px solid #d8d3c3!important;border-radius:14px!important;
  background:#fbf9f2!important;box-shadow:0 1px 0 rgb(255 255 255 / 80%) inset,0 10px 26px -22px rgb(38 54 44 / 30%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-head{
  display:flex!important;align-items:flex-start!important;justify-content:space-between!important;gap:16px!important;
  min-width:0!important;padding:0 0 12px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-head-copy{min-width:0!important;flex:1 1 auto!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-eyebrow{
  margin:0 0 6px!important;color:#7c8374!important;
  font:600 8.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace!important;letter-spacing:.14em!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-title{
  margin:0 0 5px!important;color:#1f241e!important;
  font:600 18px/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-desc{
  margin:0!important;max-width:58ch!important;color:#6a7063!important;
  font:400 11px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__config-button{
  flex:0 0 auto!important;min-height:34px!important;height:auto!important;padding:8px 13px!important;
  border:1px solid #cfcab8!important;border-radius:8px!important;background:#f7f4ea!important;color:#333a30!important;
  font:600 11px/1.25 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;text-align:center!important;cursor:pointer!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__config-button:hover{border-color:#aeb8a9!important;background:#f1f4ec!important}
#dsh-mobile-control-panel .dsh-mobile-control__config-button.needs-config{
  border-color:#d9b98a!important;background:#fbf1e2!important;color:#8a551d!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-rows{display:flex!important;flex-direction:column!important;gap:0!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row{
  display:flex!important;align-items:center!important;justify-content:space-between!important;gap:18px!important;
  min-width:0!important;padding:14px 0!important;border-top:1px solid #e4dfd1!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row.is-remote{border-bottom:1px solid #e4dfd1!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-copy{flex:1 1 auto!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-head{
  display:flex!important;align-items:center!important;flex-wrap:wrap!important;gap:8px!important;min-width:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-title{
  display:block!important;color:#252b23!important;
  font:600 13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-hint{
  margin:4px 0 0!important;color:#6e7467!important;
  font:400 10.5px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-hint.is-warning{color:#98541f!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-state{
  display:inline-flex!important;align-items:center!important;margin:7px 0 0!important;
  padding:2px 8px!important;border:1px solid #ddd8ca!important;border-radius:999px!important;
  background:#f4f1e8!important;color:#7b8174!important;
  font:500 9.5px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-state.is-on{border-color:#b9d0be!important;background:#edf4ec!important;color:#2c704e!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-row-state.is-warning{border-color:#e2c39a!important;background:#fbf1e2!important;color:#93551e!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-config-badge{
  display:inline-flex!important;align-items:center!important;max-width:100%!important;
  padding:2px 7px!important;border:1px solid #dfd6c3!important;border-radius:999px!important;
  background:#f7f1e4!important;color:#8a5a25!important;
  font:500 9px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-config-badge.is-ready{border-color:#b9d0be!important;background:#edf4ec!important;color:#2c704e!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch{
  position:relative!important;flex:0 0 46px!important;width:46px!important;min-width:46px!important;height:28px!important;min-height:28px!important;
  padding:0!important;border:0!important;border-radius:999px!important;background:#d8d5cb!important;
  box-shadow:inset 0 0 0 1px rgb(100 100 90 / 12%)!important;cursor:pointer!important;
  transition:background-color 160ms ease,opacity 160ms ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__switch-knob{
  position:absolute!important;top:3px!important;left:3px!important;width:22px!important;height:22px!important;
  border-radius:50%!important;background:#fffdf8!important;box-shadow:0 1px 3px rgb(20 28 22 / 24%)!important;
  transition:transform 160ms ease!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__switch.is-on{background:#2f6a4c!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch.is-on .dsh-mobile-control__switch-knob{transform:translateX(18px)!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch.is-locked{background:#e2dfd6!important;opacity:.62!important;cursor:not-allowed!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch.is-locked .dsh-mobile-control__switch-knob{background:#f6f4ee!important;box-shadow:0 1px 2px rgb(20 28 22 / 10%)!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch:disabled{opacity:.55!important;cursor:wait!important}
#dsh-mobile-control-panel .dsh-mobile-control__switch:focus-visible{outline:2px solid #2f6a4c!important;outline-offset:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-status-line{min-width:0!important;padding:9px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-status-line .dsh-mobile-control__status{
  display:block!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;
  color:#6b7164!important;font:400 10.5px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;text-align:left!important;max-width:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-status-line .dsh-mobile-control__status.is-running{color:#2c704e!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-status-line .dsh-mobile-control__status[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel > .dsh-mobile-control__access{
  display:grid!important;grid-template-columns:auto minmax(0,1fr) 28px!important;align-items:center!important;gap:8px!important;
  margin:8px 0 0!important;padding:9px 0 0!important;border-top:1px solid #e4dfd1!important;min-width:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel > .dsh-mobile-control__access[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel .dsh-mobile-control__access-label{
  color:#858b7d!important;font:500 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel .dsh-mobile-control__access-link{
  min-width:0!important;color:#2c5b45!important;text-decoration:none!important;
  font:400 10.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  white-space:normal!important;overflow-wrap:anywhere!important;word-break:break-all!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-notice{
  margin:10px 0 0!important;padding:9px 11px!important;border:1px solid #c8dccb!important;border-radius:9px!important;
  background:#edf4ec!important;color:#2b6648!important;
  font:500 10.5px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-notice.is-warning{border-color:#e2c39a!important;background:#fbf1e2!important;color:#8c501a!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-notice[hidden]{display:none!important}

/* 唯一配对码卡片：允许换行，绝不穿模/裁切 */
#dsh-mobile-control-panel .dsh-mobile-control__onecode{
  grid-template-columns:minmax(0,1fr) 208px!important;gap:22px!important;align-items:center!important;
  margin:0!important;padding:18px 20px!important;overflow:visible!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-copy{min-width:0!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-eyebrow{margin:0 0 6px!important;font-size:8.5px!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-title{
  margin:0 0 7px!important;font-size:19px!important;line-height:1.35!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-desc{
  max-width:56ch!important;margin:0 0 12px!important;line-height:1.7!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-channels{gap:6px!important;margin:0 0 12px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-chip{
  max-width:100%!important;height:auto!important;padding:5px 9px!important;
  white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.35!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-actions{gap:8px!important;margin:0 0 9px!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-primary,
#dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary{
  height:auto!important;min-height:34px!important;padding:8px 13px!important;
  white-space:normal!important;line-height:1.3!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-secondary:disabled{opacity:.5!important;cursor:not-allowed!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-hint{
  margin:0 0 4px!important;line-height:1.6!important;white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-status{
  margin:0!important;line-height:1.6!important;white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{
  width:208px!important;min-width:0!important;min-height:214px!important;padding:26px 10px 12px!important;
  overflow:visible!important;box-sizing:border-box!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-qr img{width:184px!important;height:184px!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__onecode-badge{top:8px!important;right:8px!important;position:absolute!important}

/* 局域网、设备、策略卡片统一留白与换行 */
#dsh-mobile-control-panel .dsh-mobile-control__lan-setup,
#dsh-mobile-control-panel .dsh-mobile-control__lan-card,
#dsh-mobile-control-panel .dsh-mobile-control__device-section,
#dsh-mobile-control-panel .dsh-mobile-control__strategy{
  margin:0!important;padding:15px 18px!important;overflow:visible!important;
  border:1px solid #dcd7c7!important;border-radius:12px!important;background:#fbf9f2!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-setup[hidden],
#dsh-mobile-control-panel .dsh-mobile-control__lan-card[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__intro{
  margin:0!important;font:400 11px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  color:#6f7568!important;white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan .dsh-mobile-control__intro[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card-title,
#dsh-mobile-control-panel .dsh-mobile-control__section-title,
#dsh-mobile-control-panel .dsh-mobile-control__strategy-title,
#dsh-mobile-control-panel .dsh-mobile-control__device-section-title{
  margin:0 0 8px!important;line-height:1.4!important;white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__access-list{min-width:0!important;overflow:visible!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card .dsh-mobile-control__access{
  display:grid!important;grid-template-columns:auto minmax(0,1fr) 28px!important;align-items:center!important;gap:8px!important;
  min-width:0!important;padding:8px 0!important;margin:0!important;border-top:1px solid #e4dfd1!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card .dsh-mobile-control__access[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card .dsh-mobile-control__access-label{
  color:#7d8375!important;font:500 9.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-card .dsh-mobile-control__access-link{
  min-width:0!important;color:#2c5b45!important;text-decoration:none!important;
  font:400 10.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace!important;
  white-space:normal!important;overflow-wrap:anywhere!important;word-break:break-all!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-meta-row{
  display:flex!important;flex-direction:column!important;gap:10px!important;min-width:0!important;
  padding:0!important;margin:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__lan-meta-row > *{min-width:0!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__extensions,
#dsh-mobile-control-panel .dsh-mobile-control__status{
  white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.6!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__details{max-width:100%!important;overflow:visible!important}
#dsh-mobile-control-panel .dsh-mobile-control__details > summary{
  height:auto!important;min-height:34px!important;padding:6px 0!important;line-height:1.5!important;white-space:normal!important;
  justify-content:flex-start!important;text-align:left!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__details-body{overflow:visible!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__details-body p,
#dsh-mobile-control-panel .dsh-mobile-control__component-note,
#dsh-mobile-control-panel .dsh-mobile-control__component-status{
  white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.6!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__storage{
  white-space:normal!important;overflow-wrap:anywhere!important;word-break:break-all!important;overflow:visible!important;text-overflow:clip!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-section-head{margin:0 0 8px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section-title{margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__devices,
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__devices{
  display:flex!important;flex-direction:column!important;grid-template-columns:none!important;
  gap:0!important;min-width:0!important;max-width:100%!important;margin:0!important;padding:0!important;
  border:0!important;max-height:none!important;overflow:visible!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device{
  display:grid!important;grid-template-columns:32px minmax(0,1fr) auto!important;align-items:center!important;gap:10px!important;
  min-width:0!important;padding:10px 0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-info{min-width:0!important;display:flex!important;flex-direction:column!important;gap:3px!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-label,
#dsh-mobile-control-panel .dsh-mobile-control__device-meta,
#dsh-mobile-control-panel .dsh-mobile-control__device-empty{
  white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.5!important;text-overflow:clip!important;overflow:visible!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__device-revoke{flex:none!important;height:auto!important;min-height:28px!important;padding:5px 9px!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-head{display:flex!important;align-items:center!important;justify-content:space-between!important;gap:10px!important;margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-title{margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-list{display:flex!important;flex-direction:column!important;gap:10px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-row{display:flex!important;align-items:flex-start!important;gap:10px!important;min-width:0!important;padding:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-copy{min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__strategy-copy strong,
#dsh-mobile-control-panel .dsh-mobile-control__strategy-copy span{white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.55!important}
#dsh-mobile-control-panel .dsh-mobile-control__device-section .dsh-mobile-control__manage-row{margin-top:10px!important;display:flex!important;flex-wrap:wrap!important;gap:8px!important}

/* 远程配置抽屉：在同一连接页内展开，标题/字段/按钮均不裁切 */
#dsh-mobile-control-panel .dsh-mobile-control__view.is-lan.show-settings .dsh-mobile-control__remote-settings{
  display:block!important;margin:0!important;padding:18px 20px 20px!important;overflow:visible!important;
  border:1px solid #d2cdbd!important;border-radius:14px!important;background:#fbf9f2!important;
  box-shadow:0 12px 30px -24px rgb(38 54 44 / 40%)!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings *{min-width:0!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings > *{width:100%!important;box-sizing:border-box!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__self-hosted-body{grid-template-columns:minmax(0,1fr)!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero{
  display:flex!important;align-items:flex-start!important;justify-content:space-between!important;flex-wrap:wrap!important;gap:12px 16px!important;
  padding:0 0 12px!important;border-bottom:1px solid #dfdacb!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-main{flex:1 1 260px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero h3{margin:0!important;line-height:1.3!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-main > p:last-child{
  max-width:none!important;margin:6px 0 0!important;line-height:1.65!important;white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-actions{flex:0 0 auto!important;flex-wrap:wrap!important;align-self:flex-start!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-close{height:auto!important;min-height:30px!important;padding:6px 12px!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-body{padding-top:14px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels{display:flex!important;flex-direction:column!important;gap:8px!important;margin:0 0 16px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-section{
  display:block!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__section-title{margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-info{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-choices{display:flex!important;flex-direction:column!important;gap:8px!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider{
  display:grid!important;grid-template-columns:18px minmax(0,1fr)!important;grid-template-rows:auto auto!important;
  column-gap:11px!important;row-gap:3px!important;align-items:center!important;
  width:100%!important;height:auto!important;min-height:0!important;padding:11px 13px!important;white-space:normal!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider::before{
  content:""!important;grid-column:1!important;grid-row:1 / span 2!important;align-self:center!important;
  width:16px!important;height:16px!important;margin:0!important;border:1.5px solid #b7bcad!important;border-radius:50%!important;
  background:#fffdf8!important;box-sizing:border-box!important;box-shadow:none!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-checked="true"]::before,
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider[aria-pressed="true"]::before{
  border-color:#2f6e50!important;background:#2f6e50!important;box-shadow:inset 0 0 0 4px #edf5eb!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-top{
  grid-column:2!important;grid-row:1!important;display:flex!important;align-items:center!important;justify-content:flex-start!important;gap:8px!important;flex-wrap:wrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channels .dsh-mobile-control__provider-description{
  grid-column:2!important;grid-row:2!important;display:block!important;
  white-space:normal!important;overflow:visible!important;text-overflow:clip!important;overflow-wrap:anywhere!important;line-height:1.55!important;margin:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__settings-channel-hint{
  white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.6!important;margin:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted{border:0!important;padding:0!important;margin:0!important;background:transparent!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-summary{padding:4px 0!important;white-space:normal!important;height:auto!important;line-height:1.5!important}
#dsh-mobile-control-panel .dsh-mobile-control__self-hosted-body{padding:0!important;margin:6px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config{display:flex!important;flex-direction:column!important;gap:12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head{display:flex!important;flex-direction:column!important;gap:4px!important;min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head h3,
#dsh-mobile-control-panel .dsh-mobile-control__settings-config-head p{white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.55!important;margin:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy{
  display:flex!important;flex-direction:column!important;align-items:stretch!important;gap:10px!important;
  padding:12px 14px!important;border:1px solid #e0dbcd!important;border-radius:10px!important;background:#f7f4ea!important;margin:0!important;overflow:visible!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-head{flex:0 0 auto!important;width:100%!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-head{display:flex!important;flex-direction:column!important;gap:2px!important;margin:0 0 8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-rows{
  display:flex!important;flex-direction:column!important;align-items:stretch!important;
  gap:10px!important;margin:0!important;width:100%!important;max-width:100%!important;min-width:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-row{
  display:flex!important;align-items:center!important;justify-content:space-between!important;gap:10px!important;
  width:100%!important;max-width:100%!important;min-width:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy{display:block!important;flex:1 1 auto!important;min-width:0!important;width:auto!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy strong{
  display:block!important;white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.45!important;
  font:600 11px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;color:#343b30!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy span{
  display:block!important;white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.55!important;
  font:400 9.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;color:#7b8174!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__policy-switch{flex:0 0 30px!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-badge{order:0!important;flex:0 0 auto!important;white-space:normal!important}
#dsh-mobile-control-panel .dsh-mobile-control__policy-copy span{display:block!important;white-space:normal!important;overflow-wrap:anywhere!important}
#dsh-mobile-control-panel .dsh-mobile-control__provider-setup-body,
#dsh-mobile-control-panel .dsh-mobile-control__frp-setup,
#dsh-mobile-control-panel .dsh-mobile-control__frp-step,
#dsh-mobile-control-panel .dsh-mobile-control__frp-group,
#dsh-mobile-control-panel .dsh-mobile-control__frp-fields{overflow:visible!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-setup{display:flex!important;flex-direction:column!important;gap:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-step{padding:12px 14px!important;border:1px solid #e0dbcd!important;border-radius:10px!important;background:#f7f4ea!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-step strong,
#dsh-mobile-control-panel .dsh-mobile-control__frp-step p{white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.6!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-fields{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:10px 12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-fields .dsh-mobile-control__field,
#dsh-mobile-control-panel .dsh-mobile-control__origin-fields .dsh-mobile-control__field{
  display:flex!important;flex-direction:column!important;gap:5px!important;min-width:0!important;
  color:#5f6659!important;font:500 10px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-fields input,
#dsh-mobile-control-panel .dsh-mobile-control__frp-fields select,
#dsh-mobile-control-panel .dsh-mobile-control__origin-fields input{
  width:100%!important;max-width:100%!important;box-sizing:border-box!important;min-height:34px!important;height:auto!important;
  padding:7px 9px!important;border:1px solid #d5d0c0!important;border-radius:8px!important;background:#fffdf8!important;color:#262b23!important;
  font:400 11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-hint{
  margin:0!important;color:#83897b!important;
  font:400 9.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;
  white-space:normal!important;overflow-wrap:anywhere!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-group > summary,
#dsh-mobile-control-panel .dsh-mobile-control__frp-summary{
  height:auto!important;min-height:32px!important;padding:7px 0!important;line-height:1.45!important;white-space:normal!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-action-bar{
  display:flex!important;flex-wrap:wrap!important;align-items:center!important;justify-content:space-between!important;gap:10px!important;
  padding:10px 0 0!important;margin:0!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-action-bar > *{white-space:normal!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-action-bar button,
#dsh-mobile-control-panel .dsh-mobile-control__frp-action{
  width:auto!important;height:auto!important;min-height:34px!important;padding:8px 13px!important;white-space:normal!important;line-height:1.35!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview{
  display:flex!important;align-items:flex-start!important;gap:10px!important;padding:10px 12px!important;height:auto!important;
  border:1px solid #c8dccb!important;border-radius:10px!important;background:#edf4ec!important;overflow:visible!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-body{min-width:0!important;display:flex!important;flex-direction:column!important;gap:2px!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-overview-body span{white-space:normal!important;overflow-wrap:anywhere!important;line-height:1.5!important;color:#3f6653!important;font-size:10px!important}
#dsh-mobile-control-panel .dsh-mobile-control__frp-log{
  max-width:100%!important;max-height:180px!important;overflow:auto!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important;box-sizing:border-box!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__actions{
  display:flex!important;flex-wrap:wrap!important;gap:8px!important;margin-top:10px!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__actions button{
  width:auto!important;height:auto!important;min-height:34px!important;padding:8px 13px!important;white-space:normal!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__guide{overflow:visible!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-settings .dsh-mobile-control__guide[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__settings-hero-note{white-space:normal!important}

/* 顶栏与总览：窄屏不挤压、不溢出 */
#dsh-mobile-control-panel .dsh-mobile-control__overview-meta{
  max-width:130px!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important;
}
#dsh-mobile-control-panel .dsh-mobile-control__topbar{flex-wrap:wrap!important;row-gap:6px!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-copy{min-width:0!important}
#dsh-mobile-control-panel .dsh-mobile-control__header-copy h2,
#dsh-mobile-control-panel .dsh-mobile-control__header-subtitle,
#dsh-mobile-control-panel .dsh-mobile-control__header-meta{white-space:normal!important;overflow-wrap:anywhere!important}

/* 响应式：窄容器单列、配对码紧随文字，所有按钮可换行 */
@container (max-width:640px){
  #dsh-mobile-control-panel .dsh-mobile-control__connection-panel{padding:15px 14px 12px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__connection-head{flex-direction:column!important;gap:10px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__config-button{align-self:flex-start!important}
  #dsh-mobile-control-panel .dsh-mobile-control__connection-row{gap:12px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__onecode{grid-template-columns:minmax(0,1fr)!important;gap:14px!important;padding:15px 14px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{width:100%!important;max-width:230px!important;min-height:0!important;margin:0 auto!important}
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-title{font-size:18px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__lan-setup,
  #dsh-mobile-control-panel .dsh-mobile-control__lan-card,
  #dsh-mobile-control-panel .dsh-mobile-control__device-section,
  #dsh-mobile-control-panel .dsh-mobile-control__strategy{padding:13px 14px!important}
  #dsh-mobile-control-panel .dsh-mobile-control__frp-fields{grid-template-columns:minmax(0,1fr)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__device{grid-template-columns:28px minmax(0,1fr) auto!important}
  #dsh-mobile-control-panel .dsh-mobile-control__settings-hero-actions{width:100%!important;justify-content:space-between!important}
}
@media (max-width:620px){
  .dsh-mobile-control{left:8px!important;right:8px!important;bottom:8px!important;width:auto!important}
  #dsh-mobile-control-panel{
    width:100%!important;max-width:100%!important;
    height:calc(100vh - 16px)!important;max-height:calc(100vh - 16px)!important;
  }
}
@media (max-width:760px){
  #dsh-mobile-control-panel .dsh-mobile-control__onecode{grid-template-columns:minmax(0,1fr)!important}
  #dsh-mobile-control-panel .dsh-mobile-control__onecode-qr-wrap{width:100%!important;max-width:230px!important;min-height:0!important;margin:0 auto!important}
  #dsh-mobile-control-panel .dsh-mobile-control__connection-title{font-size:17px!important}
}
#dsh-mobile-control-panel .dsh-mobile-control__connection-actions{margin:10px 0 0!important;display:flex!important;flex-wrap:wrap!important;gap:8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-actions[hidden]{display:none!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-actions button{min-height:36px!important;height:auto!important;padding:7px 14px!important;border-radius:10px!important;white-space:normal!important;font-size:12px!important}
#dsh-mobile-control-panel .dsh-mobile-control__connection-panel .dsh-mobile-control__guide{margin:12px 0 0!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section{margin:0!important;width:100%!important;max-width:100%!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__manage-row{display:flex!important;flex-wrap:wrap!important;gap:8px!important}
#dsh-mobile-control-panel .dsh-mobile-control__remote-device-section .dsh-mobile-control__devices{width:100%!important;max-width:100%!important}
#dsh-mobile-control-panel [hidden]{display:none!important}

`;

/** Mount the desktop control or mobile feature enhancements. */
export function apply(ctx: ClientContext): void {
  try {
  ctx.effect(() => {
    if (window.__DSH_MOBILE_FRONTEND__ !== 'dedicated') return
    return trustAuthenticatedGatewayConnection(ctx.get('connection'))
  }, 'dsh-mobile: authenticated gateway client trust')

  ctx.effect(() => {
    const desktopAdmin = isDesktopAdminSurface(location.hostname, location.search, window.__DSH_MOBILE_FRONTEND__, location.protocol)
    const gatewayCustomization = ownsMobileCustomization(document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null, window.__DSH_MOBILE_FRONTEND__)
    const style = element('style'); style.dataset.plugin = 'dsh-mobile'; style.textContent = desktopAdmin
      ? CONTROL_STYLES + CONTROL_POLISH_STYLES + CONTROL_V3_STYLES + CONTROL_V4_STYLES + CONTROL_V5_STYLES + CONTROL_V6_STYLES + CONTROL_V7_STYLES
      : NATIVE_MOBILE_STYLES
    style.textContent += CLIENT_MODULE_STYLES
    document.head.append(style)
    // Right panel tag overflow: floating button opens all tags in a modal (dedicated/mobile frontend only)
    if (window.__DSH_MOBILE_FRONTEND__ === 'dedicated') {
    const tagModalCss = document.createElement('style')
    tagModalCss.textContent = 
`
.dshm-tag-fab{position:fixed;z-index:1200;bottom:calc(env(safe-area-inset-bottom) + 88px);right:12px;width:44px;height:44px;border-radius:50%;border:none;background:rgb(255 255 255 / 92%);box-shadow:0 4px 16px rgb(0 0 0 / 18%);display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:18px;color:#333;backdrop-filter:blur(12px)}
.dshm-tag-modal{position:fixed;z-index:1300;inset:0;background:rgb(0 0 0 / 45%);display:none;align-items:flex-end;justify-content:center}
.dshm-tag-modal.open{display:flex}
.dshm-tag-modalPanel{width:100%;max-height:60vh;background:#fff;border-radius:20px 20px 0 0;padding:20px 16px calc(env(safe-area-inset-bottom) + 16px);overflow-y:auto;animation:slideUp .2s ease-out}
.dshm-tag-modalPanel h3{margin:0 0 12px;font-size:16px;font-weight:600}
.dshm-tag-modalGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:8px}
.dshm-tag-modalItem{padding:10px 12px;border-radius:10px;background:#f5f5f7;font-size:13px;text-align:center;cursor:pointer;border:none}
.dshm-tag-modalItem.active{background:#007aff;color:#fff}
@keyframes slideUp{from{transform:translateY(100%)}to{transform:translateY(0)}}
`
    document.head.append(tagModalCss)
    const fab = document.createElement('button')
    fab.className = 'dshm-tag-fab'
    fab.textContent = '≡'
    fab.setAttribute('aria-label', '全部标签')
    const modal = document.createElement('div')
    modal.className = 'dshm-tag-modal'
    const modalPanel = document.createElement('div')
    modalPanel.className = 'dshm-tag-modalPanel'
    modal.innerHTML = '<h3>全部标签</h3><div class="dshm-tag-modalGrid"></div>'
    modal.appendChild(modalPanel)
    document.body.appendChild(fab)
    document.body.appendChild(modal)
    fab.addEventListener('click', () => {
      const grid = modalPanel.querySelector('.dshm-tag-modalGrid')
      const detailButtons = document.querySelectorAll('.dshm-details button')
      if (grid === null) return
      grid.innerHTML = ''
      detailButtons.forEach((btn) => {
        const item = document.createElement('button')
        item.className = 'dshm-tag-modalItem' + (btn.matches('[aria-pressed="true"],[data-active="true"]') ? ' active' : '')
        item.textContent = btn.textContent?.trim() || btn.getAttribute('aria-label') || '标签'
        item.addEventListener('click', () => { (btn as HTMLElement).click(); modal.classList.remove('open') })
        grid.appendChild(item)
      })
      modal.classList.add('open')
    })
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open') })
    }
    // dsh-pet adaptation: force pets visible in web/iOS, fix video playback
    const petCss = document.createElement('style')
    petCss.textContent = `
.dsh-pet-root{z-index:9999!important;pointer-events:none!important}
.dsh-pet-root .dsh-pet-hit{pointer-events:auto!important;touch-action:none!important}
.dsh-pet-root video{playsinline:inline!important;webkit-playsinline:inline!important}
.dsh-pet-bubble{z-index:10000!important}
.dsh-pet-tooltip{z-index:10001!important}
`
    document.head.append(petCss)
    const petObserver = new MutationObserver(() => {
      const roots = document.querySelectorAll('.dsh-pet-root')
      roots.forEach((root) => {
        (root as HTMLElement).style.pointerEvents = 'none'
        const hit = root.querySelector('.dsh-pet-hit')
        if (hit) (hit as HTMLElement).style.pointerEvents = 'auto'
        const videos = root.querySelectorAll('video')
        videos.forEach((v) => {
          v.setAttribute('playsinline', 'true')
          v.setAttribute('webkit-playsinline', 'true')
          v.muted = true
          v.play().catch(() => {})
        })
      })
    })
    petObserver.observe(document.body, { childList: true, subtree: true })
    const removeCustom = !desktopAdmin || gatewayCustomization ? installCustomAssets() : () => undefined
    const removeVoiceSession = installVoiceSession(!desktopAdmin)
    let removeModuleSettings: () => void = () => undefined
    if (window.__DSH_MOBILE_FRONTEND__ === 'dedicated') {
      removeModuleSettings = ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'yuyuan-host-client-modules', order: 120,
    }, () => createElement(ClientModuleSettingsRow, { scope: desktopAdmin ? 'computer' : 'device', locale: selectedMobileControlLocale() })))
    }
    if (!desktopAdmin) {
      const localFont = installMobileFontPreference()
      const removeSettingsAction = ctx.slots.inject('settings.general.item', () => {
        const removeFontSize = ctx.slots.register({
          name: 'settings.general.item', id: 'font-size', order: 11, priority: -1,
        }, () => createElement(MobileFontSizeRow, { preference: localFont.preference, locale: selectedMobileControlLocale() }))
        const removeDisplayScale = ctx.slots.register({
          name: 'settings.general.item', id: 'yuyuan-host-display-scale', order: 12,
        }, () => createElement(MobileDisplayScaleRow, { locale: selectedMobileControlLocale() }))
        const removeSwitchComputer = ctx.slots.register({
          name: 'settings.general.item',
          id: 'yuyuan-host-switch-computer',
          order: 100,
        }, MobileSwitchComputerRow)
        const removeTaskNotifications = ctx.slots.register({
          name: 'settings.general.item',
          id: 'yuyuan-host-task-notifications',
          order: 110,
        }, MobileTaskNotificationRow)
        return () => { removeTaskNotifications(); removeSwitchComputer(); removeDisplayScale(); removeFontSize() }
      })
      const removeSurface = installDshLanguageBoundSurface(() => installNativeMobileSurface({
        getLayout: () => ctx.get('layout'),
        getSidebarRight: () => ctx.get('sidebarRight'),
      }))
      return () => { disposeClientModuleDialogs(); removeModuleSettings(); removeSettingsAction(); removeCustom(); removeSurface(); removeVoiceSession(); localFont.dispose(); style.remove() }
    }
    const removeControl = installDshLanguageBoundSurface(() => {
      const control = installControl()
      const triggerLocale = selectedMobileControlLocale()
      const t = controlTranslator(triggerLocale)
      const disposeSlot = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register<{ wide: boolean }>({ name: 'sidebar.footer.action', id: 'yuyuan-host' }, ({ wide }) => createElement('button', {
        'aria-expanded': control.isOpen(),
        'aria-controls': CONTROL_PANEL_ID,
        'aria-label': t('mobileAccess'),
        className: `dsh-mobile-control__trigger${wide ? '' : ' is-rail'}`,
        lang: triggerLocale,
        type: 'button',
        title: t('mobileAccess'),
        onClick: control.toggle,
      }, createElement('img', {
        'aria-hidden': true,
        alt: '',
        className: 'dsh-mobile-control__trigger-brand',
        draggable: false,
        height: wide ? 16 : 18,
        src: HOST_BRAND_DATA_URI,
        width: wide ? 16 : 18,
      }), wide ? createElement('span', { className: 'dsh-mobile-control__trigger-label' }, t('mobileAccess')) : undefined)))
      return () => { disposeSlot(); control.remove() }
    })
    return () => { disposeClientModuleDialogs(); removeModuleSettings(); removeControl(); removeCustom(); removeVoiceSession(); style.remove() }
  }, 'dsh-mobile: stock mobile adaptation and local control')
  } catch (e) {
    console.error('[dshm-client] apply threw:', e)
    throw e
  }
}

/** Client services required by the mobile adaptation. */
export const inject: readonly string[] = ['connection', 'layout', 'sidebarRight', 'slots', 'conversation', 'locale']

// metasteer-context client integration — complete UI panel clone.
// Dynamic import: bundled by tsdown; type checking is done via integrations/tsconfig.json.
void import('./integrations/metasteer-context/client/index.js')


