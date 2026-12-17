import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { configuredRemoteProvider, parseRemoteProviderState, REMOTE_PROVIDERS } from '../src/remote.js'

const clientSource = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
const pluginSource = readFileSync(new URL('../src/plugin.ts', import.meta.url), 'utf8')

describe('remote channel runtime contract', () => {
  it('supports all remote providers including FRP, cpolar, cloudflared, Tailscale and origin', () => {
    expect([...REMOTE_PROVIDERS]).toEqual(['tailscale', 'cpolar', 'cloudflared', 'frp', 'origin'])
    for (const provider of ['tailscale', 'cpolar', 'cloudflared', 'frp', 'origin'] as const) {
      expect(parseRemoteProviderState({ version: 1, provider }).provider).toBe(provider)
      expect(configuredRemoteProvider({ DSH_MOBILE_REMOTE_PROVIDER: provider })).toBe(provider)
    }
    expect(configuredRemoteProvider({})).toBe('tailscale')
    expect(() => configuredRemoteProvider({ DSH_MOBILE_REMOTE_PROVIDER: 'invalid' })).toThrow(/must be tailscale, cpolar, cloudflared, frp, or origin/u)
    expect(() => parseRemoteProviderState({ version: 1, provider: 'invalid' })).toThrow(/unsupported format/u)
  })
})

describe('control UI remote channels', () => {
  it('routes provider selection and per-channel setup requests through the UI', () => {
    for (const path of [
      '/remote/provider',
      '/remote/cpolar',
      '/remote/cloudflared',
      '/remote/origin',
      '/remote/caddy',
    ]) {
      expect(clientSource).toContain(`/api/mobile-access${path}`)
    }
    for (const action of [
      "chooseRemoteProvider('tailscale')",
      "chooseRemoteProvider('cpolar')",
      "chooseRemoteProvider('cloudflared')",
      "chooseRemoteProvider('frp')",
      "chooseRemoteProvider('origin')",
    ]) {
      expect(clientSource).toContain(action)
    }
  })

  it('attaches every channel card and setup section', () => {
    expect(clientSource).toMatch(/providerChoices\.append\(tailscaleChoice, cpolarChoice, cloudflaredChoice\)/u)
    expect(clientSource).toMatch(/selfHostedBody\.append\(frpChoice, originChoice\)/u)
    expect(clientSource).toMatch(/providerSetupBody\.append\(cpolarSetup, cloudflaredSetup, frpSetup, originSetup, tailscaleInfo\)/u)
    expect(clientSource).toContain("value === 'cpolar' || value === 'cloudflared' || value === 'frp' || value === 'origin'")
  })

  it('retains the frpc remote flow endpoints', () => {
    for (const path of [
      '/api/mobile-access/remote/frp/configure',
      '/api/mobile-access/remote/frp/attach-plan',
      '/api/mobile-access/remote/frp/component/install',
      '/api/mobile-access/remote/frp/component/purge',
    ]) {
      expect(clientSource).toContain(path)
    }
  })

  it('keeps the V6 One Code collaboration surface intact', () => {
    expect(clientSource).toContain('ONE CODE · 一码协同')
    expect(clientSource).toContain('#143f31')
    expect(clientSource).toContain('CONTROL_V6_STYLES')
    expect(clientSource).toMatch(/onecodeCard/u)
  })

  it('merges LAN and remote into one connection page with a single pair code', () => {
    expect(clientSource).toContain('PAIR CODE · 配对码')
    expect(clientSource).toContain('CONTROL_V7_STYLES')
    expect(clientSource).toContain('连接总开关')
    expect(clientSource).toContain('远程访问开关')
    expect(clientSource).toContain('lanView.replaceChildren(lanMainHead, connectionPanel, onecodeCard')
    // Only the single onecode refresh may open a pairing window from the
    // merged connection page; the legacy LAN QR station is detached.
    expect(clientSource).not.toContain('lanSubnav.bar.nextSibling')
    expect(clientSource).not.toContain('if (open) void ensureFreshPairingQr()')
    // Panel CSS must never let an `!important` display rule resurrect a
    // `hidden` provider setup section (e.g. FRP fields under cloudflared).
    expect(clientSource).toContain('#dsh-mobile-control-panel [hidden]{display:none!important}')
  })

  it('gates enabling the remote switch on the selected provider configuration', () => {
    for (const code of [
      'remote_config_required',
      'frp_component_missing',
      'cpolar_component_missing',
      'cpolar_config_missing',
      'cloudflared_component_missing',
      'caddy_component_unavailable',
      'origin_config_missing',
    ]) {
      expect(pluginSource).toContain(code)
    }
    expect(pluginSource.indexOf("'remote_config_required'")).toBeLessThan(pluginSource.indexOf('remoteProviders.mutate(async controller => controller.setEnabled(running))'))
    expect(pluginSource.indexOf("'cloudflared_component_missing'")).toBeLessThan(pluginSource.indexOf('remoteProviders.mutate(async controller => controller.setEnabled(running))'))
    expect(pluginSource).toContain('tailscale: { bundled: true, running: providerStatuses.tailscale.enabled')
    expect(pluginSource).toContain('cloudflared: {\n        bundled: false,')
    expect(pluginSource).toContain('origin: {\n        bundled: true,')
    expect(clientSource).toContain('const remoteConfigReady = (): boolean => selectedProviderPrepared')
    expect(clientSource).toContain('const activeProviderLabel = (): string =>')
    expect(clientSource).toContain("selectedProviderBadge = '内置 · 无需配置'")
    expect(clientSource).toContain('远程访问开关')
  })
})
