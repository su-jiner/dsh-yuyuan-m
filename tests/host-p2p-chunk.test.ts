import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { MetasteerHostLink } from '../src/metasteer-account.js'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.()
})

const CHUNK_SIZE = 512 * 1024

function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (predicate()) { resolve(); return }
      if (Date.now() - started > timeoutMs) { reject(new Error(`timeout: ${label}`)); return }
      setTimeout(tick, 10)
    }
    tick()
  })
}

describe('Host P2P chunk-v1 transport', () => {
  it('reassembles a chunked large HTTP request and chunks a large response with ACKs', async () => {
    const largeBody = Buffer.alloc(5 * 1024 * 1024, 'x')
    const local = createServer((request, response) => {
      if (request.url === '/api/large') {
        let received = 0
        request.on('data', (chunk: Buffer) => { received += chunk.length })
        request.on('end', () => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: true, received, fill: largeBody.toString('utf8') }))
        })
        return
      }
      response.writeHead(404).end()
    }) as Server
    await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>(resolve => local.close(() => resolve())))
    const localAddress = local.address()
    if (localAddress === null || typeof localAddress === 'string') throw new Error('local server address missing')
    const localOrigin = `http://127.0.0.1:${String(localAddress.port)}`

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 32 * 1024 * 1024 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    closers.push(() => new Promise<void>(resolve => wss.close(() => resolve())))
    const serverAddress = wss.address()
    if (serverAddress === null || typeof serverAddress === 'string') throw new Error('ws server address missing')

    let hostHello = false
    let hostSocket: WebSocket | undefined
    let responseFrame: Record<string, unknown> | undefined
    const incoming = new Map<string, { total: number; parts: Array<Buffer | undefined>; received: number }>()
    let chunkAcksReceived = 0

    const sendEnvelope = (socket: WebSocket, frame: Record<string, unknown>): void => {
      socket.send(JSON.stringify({
        type: 'relay', sessionId: 'session-chunk',
        data: Buffer.from(JSON.stringify(frame), 'utf8').toString('base64'),
      }))
    }
    const sendChunked = (socket: WebSocket, frame: Record<string, unknown>): void => {
      const payload = Buffer.from(JSON.stringify(frame), 'utf8')
      const total = Math.ceil(payload.length / CHUNK_SIZE)
      const transferId = `c-${Date.now().toString(36)}-${String(total)}`
      for (let index = 0; index < total; index += 1) {
        const start = index * CHUNK_SIZE
        sendEnvelope(socket, {
          type: 'chunk', transferId, index, total,
          data: payload.subarray(start, Math.min(payload.length, start + CHUNK_SIZE)).toString('base64'),
          last: index === total - 1,
        })
      }
    }

    wss.on('connection', socket => {
      hostSocket = socket
      socket.send(JSON.stringify({
        type: 'session.invite', sessionId: 'session-chunk', hostId: 'host-1',
        protocol: 'msl-p2p.v1', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }))
      sendEnvelope(socket, { type: 'hello', features: ['chunk-v1'] })
      socket.on('message', raw => {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>
        if (message.type !== 'relay' || typeof message.data !== 'string') return
        const frame = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')) as Record<string, unknown>
        if (frame.type === 'hello') { hostHello = true; return }
        if (frame.type === 'chunk.ack') {
          chunkAcksReceived += 1
          return
        }
        if (frame.type === 'chunk') {
          const transferId = String(frame.transferId)
          const index = Number(frame.index)
          const total = Number(frame.total)
          let entry = incoming.get(transferId)
          if (entry === undefined) {
            entry = { total, parts: new Array<Buffer | undefined>(total), received: 0 }
            incoming.set(transferId, entry)
          }
          entry.parts[index] = Buffer.from(String(frame.data), 'base64')
          entry.received += 1
          sendEnvelope(socket, { type: 'chunk.ack', transferId, index })
          if (entry.received === entry.total) {
            incoming.delete(transferId)
            const parsed = JSON.parse(Buffer.concat(entry.parts as Buffer[]).toString('utf8')) as Record<string, unknown>
            if (parsed.type === 'http.response') responseFrame = parsed
          }
          return
        }
        if (frame.type === 'http.response') responseFrame = frame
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

    await waitFor(() => hostHello, 4000, 'host hello')
    const requestBody = Buffer.alloc(700 * 1024, 'r')
    const socket = hostSocket
    if (socket === undefined) throw new Error('host socket missing')
    sendChunked(socket, {
      type: 'http.request', id: 'req-large', method: 'POST', path: '/api/large', headers: {},
      bodyBase64: requestBody.toString('base64'),
    })

    await waitFor(() => responseFrame !== undefined, 15000, 'chunked http response')
    const response = responseFrame as Record<string, unknown>
    expect(response.status).toBe(200)
    const body = Buffer.from(String(response.bodyBase64), 'base64').toString('utf8')
    const parsedBody = JSON.parse(body) as { ok: boolean; received: number; fill: string }
    expect(parsedBody.ok).toBe(true)
    expect(parsedBody.received).toBe(requestBody.length)
    expect(parsedBody.fill.length).toBe(5 * 1024 * 1024)
    expect(chunkAcksReceived).toBeGreaterThanOrEqual(2)
  })
})
