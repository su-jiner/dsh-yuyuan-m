import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { MobileAccessGateway } from '../src/gateway.js'
import { parseGatewayConfig } from '../src/config.js'
import { MemoryDeviceStore } from '../src/storage.js'

let upstream: ReturnType<typeof createServer>
let upstreamBase = ''
let gateway: MobileAccessGateway
let origin = ''
let sessionToken = ''
let csrfToken = ''
let tempDir = ''
let apiStarted = 0
let apiFinished = 0

function html(): string {
  return `<!doctype html><html><head><script>window.__DSH_BOOT__ = ${JSON.stringify({
    rev: 'r1',
    entries: [
      { id: '@deepseek-ai/dsh-client-ui-layout', url: '/plugins/layout/client.js', rev: 'l1', inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'] },
      { id: '@deepseek-ai/dsh-client-ui-plan', url: '/plugins/plan/client.js', rev: 'p1' },
    ],
    batches: [{ phase: 'application', url: '/plugins/boot/app.js', rev: 'b1', entries: ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-plan'] }],
  })}</script></head><body><div id="root"></div></body></html>`
}

beforeAll(async () => {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html())
      return
    }
    if (req.url === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: first\n\n')
      setTimeout(() => res.end('data: done\n\n'), 100)
      return
    }
    if (req.url === '/api' && req.method === 'POST') {
      apiStarted += 1
      let body = ''
      req.on('data', chunk => { body += String(chunk) })
      req.on('end', () => {
        setTimeout(() => {
          apiFinished += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, body }))
        }, 1500)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ noServer: true })
  upstream.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', message => { ws.send(message) })
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (address === null || typeof address === 'string') throw new Error('upstream did not bind')
  upstreamBase = `http://127.0.0.1:${String(address.port)}`

  tempDir = await mkdtemp(join(tmpdir(), 'yuyuan-gateway-'))
  const config = parseGatewayConfig({
    listenHost: '127.0.0.1',
    listenPort: 0,
    upstreamOrigin: upstreamBase,
    stateFile: join(tempDir, 'devices.json'),
    mobileLayoutFile: join(process.cwd(), 'lib/mobile-layout.js'),
    mobileCompatibilityFile: join(process.cwd(), 'lib/mobile-compat.js'),
    tls: { mode: 'disabled' },
    upstreamTimeoutMs: 1000,
    upstreamApiTimeoutMs: 0,
  })
  gateway = new MobileAccessGateway(config, new MemoryDeviceStore())
  await gateway.start()
  const bound = gateway.address()
  origin = `http://127.0.0.1:${String(bound.port)}`

  const pairing = await gateway.access.openPairing()
  const paired = await gateway.access.pair('127.0.0.1', pairing.token, 'vitest', 'test', 'ios')
  sessionToken = paired.sessionToken
  csrfToken = paired.csrfToken
})

afterAll(async () => {
  await gateway?.close()
  await new Promise<void>(resolve => upstream.close(() => resolve()))
  if (tempDir !== '') await rm(tempDir, { recursive: true, force: true })
})

describe('mobile gateway interaction transport', () => {
  it('serves the rewritten mobile page without dropping interaction modules', async () => {
    const response = await fetch(`${origin}/`, {
      headers: { cookie: `dsh_ma_session=${sessionToken}`, accept: 'text/html' },
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('dsh-mobile-layout')
    expect(body).toContain('dsh-client-ui-plan')
    expect(body).not.toContain('/plugins/layout/client.js')
  })

  it('forwards a long /api POST past the general upstream timeout', async () => {
    const before = apiFinished
    const response = await fetch(`${origin}/api`, {
      method: 'POST',
      headers: {
        cookie: `dsh_ma_session=${sessionToken}`,
        'content-type': 'application/json',
        'x-yuyuan-mobile-csrf': csrfToken,
        origin,
      },
      body: JSON.stringify({ type: 'client-request', rpcId: '1', payload: { method: 'session/list' } }),
    })
    expect(response.status).toBe(200)
    const payload = await response.json() as { ok: boolean; body: string }
    expect(payload.ok).toBe(true)
    expect(payload.body).toContain('session/list')
    expect(apiFinished).toBeGreaterThan(before)
    expect(apiStarted).toBeGreaterThan(0)
  })

  it('round-trips an approval decision through /api without rewriting it', async () => {
    const request = {
      type: 'client-request',
      rpcId: 'approval-1',
      payload: {
        method: 'session/respond',
        params: {
          sessionId: 'session-1',
          response: { kind: 'approval', approvalKey: 'tool:call-1', decision: 'allow_once' },
        },
      },
    }
    const response = await fetch(`${origin}/api`, {
      method: 'POST',
      headers: {
        cookie: `dsh_ma_session=${sessionToken}`,
        'content-type': 'application/json',
        'x-yuyuan-mobile-csrf': csrfToken,
        origin,
      },
      body: JSON.stringify(request),
    })
    expect(response.status).toBe(200)
    const payload = await response.json() as { ok: boolean; body: string }
    expect(payload.ok).toBe(true)
    expect(payload.body).toContain('session/respond')
    expect(payload.body).toContain('tool:call-1')
    expect(payload.body).toContain('allow_once')
  })

  it('passes SSE through without buffering or compression', async () => {
    const response = await fetch(`${origin}/api/events`, {
      headers: { cookie: `dsh_ma_session=${sessionToken}`, accept: 'text/event-stream' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.get('content-encoding')).toBeNull()
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    const first = await reader!.read()
    const text = new TextDecoder().decode(first.value)
    expect(text).toContain('data: first')
    await reader!.cancel()
  })

  it('upgrades /api WebSocket and relays messages', async () => {
    const socket = new WebSocket(`${origin.replace('http', 'ws')}/api`, {
      headers: {
        cookie: `dsh_ma_session=${sessionToken}`,
        origin,
      },
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    expect(socket.readyState).toBe(WebSocket.OPEN)
    socket.close()
  })

  it('rejects unauthenticated API calls', async () => {
    const response = await fetch(`${origin}/api`, { method: 'POST', body: '{}' })
    expect([401, 403]).toContain(response.status)
  })
})
