import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generate } from 'selfsigned'
import { WebSocketServer, type WebSocket } from 'ws'
import { MetasteerHostLink } from '../src/metasteer-account.js'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.()
})

function waitOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
}

describe('Host P2P relay transport', () => {
  it('answers a relayed http.request with a real local response', async () => {
    const local = createServer((request, response) => {
      if (request.url === '/api/probe') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: true, path: '/api/probe' }))
        return
      }
      response.writeHead(404).end()
    }) as Server
    await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>(resolve => local.close(() => resolve())))
    const address = local.address()
    if (address === null || typeof address === 'string') throw new Error('local server address missing')
    const localOrigin = `http://127.0.0.1:${String(address.port)}`

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    closers.push(() => new Promise<void>(resolve => wss.close(() => resolve())))
    const serverAddress = wss.address()
    if (serverAddress === null || typeof serverAddress === 'string') throw new Error('ws server address missing')

    let hostSocket: WebSocket | undefined
    let hostHeaders: Record<string, string | string[] | undefined> = {}
    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay response timeout')), 3000)
      wss.on('connection', (socket, request) => {
        hostSocket = socket
        hostHeaders = request.headers
        socket.send(JSON.stringify({
          type: 'session.invite', sessionId: 'session-1', hostId: 'host-1',
          protocol: 'msl-p2p.v1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }))
        const frame = Buffer.from(JSON.stringify({
          type: 'http.request', id: 'req-1', method: 'GET', path: '/api/probe', headers: {},
        })).toString('base64')
        socket.send(JSON.stringify({ type: 'relay', sessionId: 'session-1', data: frame }))
        socket.on('message', raw => {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>
          if (message.type !== 'relay' || typeof message.data !== 'string') return
          const decoded = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) as Record<string, unknown>
          if (decoded.type === 'http.response') {
            clearTimeout(timer)
            resolve(decoded)
          }
        })
      })
    })

    const link = new MetasteerHostLink({
      wsUrl: `ws://127.0.0.1:${String(serverAddress.port)}/api/v1/p2p/hosts/ws`,
      hostId: 'host-1',
      hostToken: 'msh_test',
      localOrigin,
    })
    link.start()
    closers.push(() => link.close())
    const response = await responsePromise
    expect(response.status).toBe(200)
    const body = Buffer.from(response.bodyBase64 as string, 'base64').toString('utf8')
    expect(body).toContain('"ok":true')
    expect(hostSocket?.readyState).toBe(hostSocket?.OPEN)
    expect(link.online()).toBe(true)
    expect(hostHeaders.authorization).toBe('Bearer msh_test')
    expect(hostHeaders['x-metasteer-host-id']).toBe('host-1')
  })

  it('routes relayed ws.open/ws.message through the local mobile gateway and preserves cookies', async () => {
    const pems = await generate(
      [{ name: 'commonName', value: '127.0.0.1' }],
      { algorithm: 'sha256', keySize: 2048, extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }] },
    )
    const dir = mkdtempSync(join(tmpdir(), 'metasteer-host-ws-'))
    const caFile = join(dir, 'ca.pem')
    writeFileSync(caFile, pems.cert)
    closers.push(() => rmSync(dir, { recursive: true, force: true }))

    const gateway = createHttpsServer({ key: pems.private, cert: pems.cert })
    const gatewayWss = new WebSocketServer({ noServer: true })
    let gatewayRequest: Record<string, unknown> = {}
    gateway.on('upgrade', (request, socket, head) => {
      gatewayRequest = { url: request.url, origin: request.headers.origin, cookie: request.headers.cookie }
      if (request.url !== '/api/remote.mux' || request.headers.origin !== gatewayOrigin || request.headers.cookie !== 'dsh_ma_session=good') {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      gatewayWss.handleUpgrade(request, socket, head, ws => gatewayWss.emit('connection', ws, request))
    })
    gatewayWss.on('connection', ws => {
      ws.on('message', data => ws.send(`echo:${data.toString()}`))
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>(resolve => gatewayWss.close(() => gateway.close(() => resolve()))))
    const gatewayAddress = gateway.address()
    if (gatewayAddress === null || typeof gatewayAddress === 'string') throw new Error('gateway address missing')
    const gatewayOrigin = `https://127.0.0.1:${String(gatewayAddress.port)}`

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    closers.push(() => new Promise<void>(resolve => wss.close(() => resolve())))
    const serverAddress = wss.address()
    if (serverAddress === null || typeof serverAddress === 'string') throw new Error('ws server address missing')

    const relayed: Array<Record<string, unknown>> = []
    let sentMessage = false
    const resultPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`relay ws response timeout; frames=${JSON.stringify(relayed)} gateway=${JSON.stringify(gatewayRequest)}`)), 4000)
      wss.on('connection', socket => {
        socket.send(JSON.stringify({
          type: 'session.invite', sessionId: 'session-ws', hostId: 'host-1',
          protocol: 'msl-p2p.v1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }))
        const openFrame = Buffer.from(JSON.stringify({
          type: 'ws.open', id: 'ws-1', path: '/api/remote.mux',
          headers: { Cookie: 'dsh_ma_session=good', Origin: 'https://old.example' },
        })).toString('base64')
        socket.send(JSON.stringify({ type: 'relay', sessionId: 'session-ws', data: openFrame }))
        socket.on('message', raw => {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>
          if (message.type !== 'relay' || typeof message.data !== 'string') return
          const decoded = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) as Record<string, unknown>
          relayed.push(decoded)
          if (decoded.type === 'ws.open' && decoded.id === 'ws-1' && !sentMessage) {
            sentMessage = true
            const msgFrame = Buffer.from(JSON.stringify({ type: 'ws.message', id: 'ws-1', data: 'ping', binary: false })).toString('base64')
            socket.send(JSON.stringify({ type: 'relay', sessionId: 'session-ws', data: msgFrame }))
          } else if (decoded.type === 'ws.message' && decoded.id === 'ws-1' && decoded.data === 'echo:ping') {
            clearTimeout(timer)
            resolve(decoded)
          }
        })
      })
    })

    const link = new MetasteerHostLink({
      wsUrl: `ws://127.0.0.1:${String(serverAddress.port)}/api/v1/p2p/hosts/ws`,
      hostId: 'host-1',
      hostToken: 'msh_test',
      mobileGateway: () => ({ origin: gatewayOrigin, caFile }),
    })
    link.start()
    closers.push(() => link.close())
    const response = await resultPromise
    expect(response.type).toBe('ws.message')
    expect(response.data).toBe('echo:ping')
    expect(gatewayRequest).toEqual({ url: '/api/remote.mux', origin: gatewayOrigin, cookie: 'dsh_ma_session=good' })
    expect(relayed.some(frame => frame.type === 'ws.close')).toBe(false)
  })

  it('forwards relayed HTTP requests to the mobile gateway as identity-encoded authenticated traffic', async () => {
    const pems = await generate(
      [{ name: 'commonName', value: '127.0.0.1' }],
      { algorithm: 'sha256', keySize: 2048, extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }] },
    )
    const dir = mkdtempSync(join(tmpdir(), 'metasteer-host-http-'))
    const caFile = join(dir, 'ca.pem')
    writeFileSync(caFile, pems.cert)
    closers.push(() => rmSync(dir, { recursive: true, force: true }))

    const gateway = createHttpsServer({ key: pems.private, cert: pems.cert }, (request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk.toString() })
      request.on('end', () => {
        const forwarded = {
          ok: true,
          url: request.url,
          origin: request.headers.origin,
          cookie: request.headers.cookie,
          acceptEncoding: request.headers['accept-encoding'],
          csrf: request.headers['x-yuyuan-mobile-csrf'],
          body: JSON.parse(body || '{}'),
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(forwarded))
      })
    })
    await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>(resolve => gateway.close(() => resolve())))
    const gatewayAddress = gateway.address()
    if (gatewayAddress === null || typeof gatewayAddress === 'string') throw new Error('gateway address missing')
    const gatewayOrigin = `https://127.0.0.1:${String(gatewayAddress.port)}`

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    closers.push(() => new Promise<void>(resolve => wss.close(() => resolve())))
    const serverAddress = wss.address()
    if (serverAddress === null || typeof serverAddress === 'string') throw new Error('ws server address missing')

    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('relay http response timeout')), 4000)
      wss.on('connection', socket => {
        socket.send(JSON.stringify({
          type: 'session.invite', sessionId: 'session-http', hostId: 'host-1',
          protocol: 'msl-p2p.v1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }))
        const frame = Buffer.from(JSON.stringify({
          type: 'http.request', id: 'req-http', method: 'POST', path: '/api/session/list',
          headers: {
            'Content-Type': 'application/json',
            'Accept-Encoding': 'gzip, deflate, br',
            Cookie: 'dsh_ma_session=fresh-session',
            Origin: 'https://192.168.1.7:3443',
            'X-Yuyuan-Mobile-CSRF': 'csrf-token',
          },
          bodyBase64: Buffer.from('{"type":"client-request"}').toString('base64'),
        })).toString('base64')
        socket.send(JSON.stringify({ type: 'relay', sessionId: 'session-http', data: frame }))
        socket.on('message', raw => {
          const message = JSON.parse(raw.toString()) as Record<string, unknown>
          if (message.type !== 'relay' || typeof message.data !== 'string') return
          const decoded = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) as Record<string, unknown>
          if (decoded.type === 'http.response') {
            clearTimeout(timer)
            resolve(decoded)
          }
        })
      })
    })

    const link = new MetasteerHostLink({
      wsUrl: `ws://127.0.0.1:${String(serverAddress.port)}/api/v1/p2p/hosts/ws`,
      hostId: 'host-1',
      hostToken: 'msh_test',
      mobileGateway: () => ({ origin: gatewayOrigin, caFile }),
    })
    link.start()
    closers.push(() => link.close())
    const response = await responsePromise
    expect(response.status).toBe(200)
    const body = JSON.parse(Buffer.from(response.bodyBase64 as string, 'base64').toString('utf8'))
    expect(body).toMatchObject({
      ok: true,
      url: '/api/session/list',
      origin: gatewayOrigin,
      cookie: 'dsh_ma_session=fresh-session',
      acceptEncoding: 'identity',
      csrf: 'csrf-token',
      body: { type: 'client-request' },
    })
  })
})
