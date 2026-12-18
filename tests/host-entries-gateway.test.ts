// 端到端回归：远程入口（FRP / Cloudflared / CPolar / 自建源站）的 Host 与 Origin 必须被接受。
//
// 这是“换用远程地址就完全不可用”的直接复现：信任策略只认局域网 authority 时，
// 浏览器发 `Host: phone.example.com` + `Origin: https://phone.example.com` 会得到 403。
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { parseGatewayConfig } from '../src/config.js'
import { MobileAccessGateway } from '../src/gateway.js'
import { MemoryDeviceStore } from '../src/storage.js'

let upstream: ReturnType<typeof createServer>
let gateway: MobileAccessGateway
let tempDir = ''
let lanOrigin = ''
/** 当前登记到入口表里的远程地址；测试中途会改动它。 */
let liveEntries: readonly string[] = []

/** 发送一次原始请求，Host 头按入口地址手工指定（fetch 无法覆盖 Host）。 */
function rawGet(path: string, host: string, origin?: string): Promise<number> {
  const port = gateway.address().port
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: {
        host,
        ...(origin === undefined ? {} : { origin }),
      },
    }, response => {
      response.resume()
      response.on('end', () => { resolve(response.statusCode ?? 0) })
    })
    req.on('error', reject)
    req.end()
  })
}

beforeAll(async () => {
  upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body><div id="root"></div></body></html>')
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (address === null || typeof address === 'string') throw new Error('upstream did not bind')

  tempDir = await mkdtemp(join(tmpdir(), 'yuyuan-entries-'))
  gateway = new MobileAccessGateway(parseGatewayConfig({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamOrigin: `http://127.0.0.1:${String(address.port)}`,
    stateFile: join(tempDir, 'devices.json'),
    mobileLayoutFile: join(process.cwd(), 'lib/mobile-layout.js'),
    mobileCompatibilityFile: join(process.cwd(), 'lib/mobile-compat.js'),
    tls: { mode: 'disabled' },
    upstreamTimeoutMs: 1000,
    upstreamApiTimeoutMs: 0,
  }), new MemoryDeviceStore())
  // 入口表按请求实时读取，模拟 FRP 隧道在网关启动之后才 ready 的情形。
  gateway.setDynamicPublicEntries(() => liveEntries)
  await gateway.start()
  lanOrigin = gateway.address().origin
})

afterAll(async () => {
  await gateway?.close()
  await new Promise<void>(resolve => upstream.close(() => resolve()))
  if (tempDir !== '') await rm(tempDir, { recursive: true, force: true })
})

describe('remote entry trust', () => {
  it('serves metadata over the LAN authority', async () => {
    expect(await rawGet('/mobile-access/metadata', new URL(lanOrigin).host)).toBe(200)
  })

  it('serves metadata over a public entry registered after start-up', async () => {
    liveEntries = ['https://phone.example.com']
    expect(await rawGet('/mobile-access/metadata', 'phone.example.com', 'https://phone.example.com')).toBe(200)
    expect(await rawGet('/mobile-access/metadata', 'phone.example.com')).toBe(200)
  })

  it('reports every accepted entry so a paired phone can switch transport', async () => {
    liveEntries = ['https://phone.example.com', 'https://203.0.113.9:38080']
    const response = await fetch(`http://127.0.0.1:${String(gateway.address().port)}/mobile-access/metadata`, {
      headers: { host: 'phone.example.com' },
    })
    expect(response.status).toBe(200)
    const payload = await response.json() as { entries: string[] }
    expect(payload.entries).toContain('https://phone.example.com')
    expect(payload.entries).toContain('https://203.0.113.9:38080')
    expect(payload.entries).toContain(lanOrigin)
  })

  it('rejects a host or origin that does not belong to this Host', async () => {
    expect(await rawGet('/mobile-access/metadata', 'evil.example.com')).toBe(403)
    expect(await rawGet('/mobile-access/metadata', 'phone.example.com', 'https://evil.example.com')).toBe(403)
  })

  it('drops an entry again when the tunnel goes away', async () => {
    liveEntries = []
    expect(await rawGet('/mobile-access/metadata', 'phone.example.com')).toBe(403)
  })
})

describe('legacy native clients stay compatible', () => {
  it('keeps the exact pair / probe / renew response keys released apps expect', async () => {
    const port = gateway.address().port
    const base = `http://127.0.0.1:${String(port)}`
    const host = new URL(lanOrigin).host
    const pairing = await gateway.access.openPairing()
    const pair = await fetch(`${base}/mobile-access/auth/native-pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, host },
      body: JSON.stringify({ token: pairing.token, label: 'compat-test' }),
    })
    expect(pair.status).toBe(201)
    const pairBody = await pair.json() as Record<string, unknown>
    // 已发布的 iOS App 用 `Set(json.keys) == 预期集合` 做严格校验，多一个字段都会被判 invalidResponse。
    expect(Object.keys(pairBody).sort()).toEqual([
      'csrfToken', 'deviceExpiresAt', 'deviceId', 'deviceToken',
      'instanceId', 'sessionExpiresAt', 'sessionToken',
    ])
    const deviceToken = String(pairBody.deviceToken)
    const probe = await fetch(`${base}/mobile-access/auth/native-probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, host },
      body: JSON.stringify({ deviceToken }),
    })
    expect(probe.status).toBe(200)
    expect(Object.keys(await probe.json() as object).sort()).toEqual(['deviceExpiresAt', 'deviceId', 'instanceId'])
    const renew = await fetch(`${base}/mobile-access/auth/native-renew`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, host },
      body: JSON.stringify({ deviceToken }),
    })
    expect(renew.status).toBe(200)
    expect(Object.keys(await renew.json() as object).sort()).toEqual([
      'csrfToken', 'deviceId', 'instanceId', 'sessionExpiresAt', 'sessionToken',
    ])
  })
})
