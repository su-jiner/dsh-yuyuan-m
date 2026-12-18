import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { MetasteerHostLink } from '../src/metasteer-account.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('Host remote access authorization reporting', () => {
  it('sends host.status on connect and when the remote switch changes', async () => {
    const received: Record<string, unknown>[] = []
    const server = createServer()
    const wss = new WebSocketServer({ server })
    let hostSocket: WebSocket | undefined
    wss.on('connection', socket => {
      hostSocket = socket
      socket.on('message', raw => {
        try { received.push(JSON.parse(raw.toString()) as Record<string, unknown>) } catch { /* ignore */ }
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => { wss.close(() => resolve()) }))
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const link = new MetasteerHostLink({
      wsUrl: `ws://127.0.0.1:${address.port}/p2p/host/ws`,
      hostId: 'host-1',
      hostToken: 'host-token',
      remoteAccess: () => ({ authorized: false, ready: false, provider: 'frp' }),
    })
    cleanups.push(() => link.close())
    link.start()
    const waitFor = async (predicate: (rows: Record<string, unknown>[]) => boolean): Promise<void> => {
      const deadline = Date.now() + 2000
      while (!predicate(received)) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for host.status; got ${JSON.stringify(received)}`)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    await waitFor(rows => rows.some(row => row.type === 'host.status' && row.remoteAuthorized === false))
    expect(received.filter(row => row.type === 'host.status')[0]).toMatchObject({
      remoteAuthorized: false,
      remoteReady: false,
      remoteProvider: 'frp',
    })
    // 未授权时数据面兜底返回 403 remote_access_disabled。
    expect(hostSocket).toBeDefined()
    const requestFrame = Buffer.from(JSON.stringify({
      type: 'http.request', id: 'req-1', method: 'GET', path: '/api/test',
    }), 'utf8').toString('base64')
    hostSocket!.send(JSON.stringify({ type: 'relay', sessionId: 'session-1', data: requestFrame }))
    await waitFor(rows => rows.some(row => row.type === 'relay' && row.sessionId === 'session-1'))
    const relay = received.find(row => row.type === 'relay' && row.sessionId === 'session-1')!
    const response = JSON.parse(Buffer.from(String(relay.data), 'base64').toString('utf8')) as Record<string, unknown>
    expect(response.type).toBe('http.response')
    expect(response.id).toBe('req-1')
    expect(response.status).toBe(403)
    const body = JSON.parse(Buffer.from(String(response.bodyBase64), 'base64').toString('utf8')) as {
      readonly ok?: boolean
      readonly error?: { readonly code?: string }
    }
    expect(body.ok).toBe(false)
    expect(body.error?.code).toBe('remote_access_disabled')

    link.setHostAccess({ authorized: true, ready: true, provider: 'frp' })
    await waitFor(rows => rows.some(row => row.type === 'host.status' && row.remoteAuthorized === true && row.remoteReady === true))
    expect(link.online()).toBe(true)
  })
})