// 统一入口表与多入口信任：局域网 / 远程地址属于同一台 Host。
import { describe, expect, it } from 'vitest'

import { collectHostEntries, compareHostEntries, hostEntryOrigins } from '../src/host-entries.js'
import { RequestTrustPolicy, parseCidr, parsePublicEntry } from '../src/network.js'

describe('parsePublicEntry', () => {
  it('normalises default ports away so it matches browser Origin headers', () => {
    expect(parsePublicEntry('https://phone.example.com:443')).toMatchObject({
      origin: 'https://phone.example.com',
      authority: 'phone.example.com:443',
      tls: true,
    })
    expect(parsePublicEntry('https://phone.example.com')?.origin).toBe('https://phone.example.com')
  })

  it('keeps non-default ports explicit and rejects wildcard hosts', () => {
    expect(parsePublicEntry('https://1.2.3.4:38080')?.authority).toBe('1.2.3.4:38080')
    expect(parsePublicEntry('http://0.0.0.0:6666')).toBeUndefined()
    expect(parsePublicEntry('https://[::]:6666')).toBeUndefined()
    expect(parsePublicEntry('phone.example.com')).toBeUndefined()
  })
})

describe('collectHostEntries', () => {
  it('lists the LAN origin first and only ready providers', () => {
    const entries = collectHostEntries({
      lan: ['https://192.168.1.20:6666'],
      providers: {
        frp: { enabled: true, state: 'ready', origin: 'https://phone.example.com' },
        cpolar: { enabled: true, state: 'connecting', origin: 'https://abc.cpolar.cn' },
        cloudflared: { enabled: false, state: 'ready', origin: 'https://ignored.example.com' },
      },
    })
    expect(hostEntryOrigins(entries)).toEqual([
      'https://192.168.1.20:6666',
      'https://phone.example.com',
    ])
    expect(entries[1]).toMatchObject({ kind: 'frp', verified: true })
  })

  it('deduplicates an address published by two providers', () => {
    const entries = collectHostEntries({
      lan: ['https://192.168.1.20:6666'],
      providers: {
        frp: { enabled: true, state: 'ready', origin: 'https://phone.example.com' },
        cloudflared: { enabled: true, state: 'ready', origin: 'https://PHONE.example.com:443' },
      },
    })
    expect(hostEntryOrigins(entries)).toEqual([
      'https://192.168.1.20:6666',
      'https://phone.example.com',
    ])
  })

  it('sorts LAN ahead of every remote transport', () => {
    const entries = collectHostEntries({
      lanes: undefined,
      lan: [],
      providers: { tailscale: { enabled: true, state: 'ready', origin: 'https://host.tail1234.ts.net' } },
    } as never)
    expect(entries.map(entry => entry.kind)).toEqual(['tailscale'])
    const sorted = [...entries, { origin: 'https://192.168.1.20:6666', kind: 'lan' as const, verified: true }]
      .sort(compareHostEntries)
    expect(sorted[0]?.kind).toBe('lan')
  })
})

describe('RequestTrustPolicy with remote entries', () => {
  const policy = (): RequestTrustPolicy => new RequestTrustPolicy(
    [{ hostname: '192.168.1.20', port: 6666 }],
    6666,
    [parseCidr('127.0.0.0/8'), parseCidr('192.168.1.0/24')],
    true,
    ['https://phone.example.com', 'https://1.2.3.4:38080'],
  )

  it('accepts the LAN origin exactly as before', () => {
    expect(policy().canonicalOrigin('https://192.168.1.20:6666')).toBe('https://192.168.1.20:6666')
  })

  it('accepts every registered remote entry, including explicit ports', () => {
    expect(policy().canonicalOrigin('https://phone.example.com')).toBe('https://phone.example.com')
    expect(policy().canonicalOrigin('https://phone.example.com:443')).toBe('https://phone.example.com')
    expect(policy().canonicalOrigin('https://1.2.3.4:38080')).toBe('https://1.2.3.4:38080')
    // Host 头也要同时接受这两种写法，否则页面能加载但 XHR 被拒。
    expect(policy().acceptsHost('phone.example.com')).toBe(true)
    expect(policy().acceptsHost('1.2.3.4:38080')).toBe(true)
    expect(policy().acceptsHost('evil.example.com')).toBe(false)
  })

  it('still rejects unregistered hosts', () => {
    expect(policy().canonicalOrigin('https://evil.example.com')).toBeUndefined()
  })

  it('follows a live entry source so a tunnel that comes up later is accepted', () => {
    const live = policy()
    let origins: readonly string[] = []
    live.setDynamicPublicOrigins(() => origins)
    expect(live.canonicalOrigin('https://fresh.example.com')).toBeUndefined()
    origins = ['https://fresh.example.com']
    expect(live.canonicalOrigin('https://fresh.example.com')).toBe('https://fresh.example.com')
    origins = []
    expect(live.canonicalOrigin('https://fresh.example.com')).toBeUndefined()
  })
})