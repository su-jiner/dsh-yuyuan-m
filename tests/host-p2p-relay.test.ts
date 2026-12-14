import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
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
})
