import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MetasteerAccountManager } from '../src/metasteer-account.js'

const servers: Server[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function deviceServer(): Promise<{ url: string; paths: string[] }> {
  let issued = 0
  const paths: string[] = []
  const server = createServer((request, response) => {
    const url = request.url ?? ''
    paths.push(url)
    response.setHeader('content-type', 'application/json')
    if (url === '/api/v1/auth/device/start') {
      issued += 1
      response.end(JSON.stringify({ ok: true, data: {
        deviceCode: `device-${issued}`,
        userCode: `CODE-${issued}`,
        verificationUri: 'http://127.0.0.1/device',
        verificationUriComplete: 'http://127.0.0.1/device?code=CODE',
        qrPayload: 'metasteer://device?code=CODE',
        expiresIn: 600,
        interval: 4,
      } }))
      return
    }
    if (url === '/api/v1/auth/device/token') {
      response.end(JSON.stringify({ ok: true, data: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresIn: 3600,
        user: { id: 'user-1', email: 'owner@example.com', displayName: 'Owner', role: 'owner', planId: 'pro' },
        host: { id: 'host-1', name: 'Studio Mac', status: 'online', platform: 'darwin', version: '0.0.1', tokenMasked: 'msh_••••7f3a' },
      } }))
      return
    }
    if (url === '/api/v1/auth/device/cancel') {
      response.end(JSON.stringify({ ok: true, data: { cancelled: true } }))
      return
    }
    if (url === '/api/v1/auth/logout' || url === '/api/v1/auth/refresh') {
      response.end('{}')
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('test server has no port')
  return { url: `http://127.0.0.1:${address.port}`, paths }
}

async function managerState(serverUrl: string): Promise<{ readonly manager: MetasteerAccountManager; readonly stateFile: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'metasteer-account-'))
  directories.push(directory)
  return {
    manager: new MetasteerAccountManager({ stateFile: join(directory, 'metasteer-account.json'), instanceId: 'test-instance', serverUrl: serverUrl }),
    stateFile: join(directory, 'metasteer-account.json'),
  }
}

describe('Metasteer account device grant', () => {
  it('exposes pending approval details and can cancel locally', async () => {
    const server = await deviceServer()
    const { manager } = await managerState(server.url)
    const started = await manager.start()
    expect(started.userCode).toBe('CODE-1')

    const pending = await manager.status()
    expect(pending.status).toBe('pending')
    expect(pending.userCode).toBe('CODE-1')
    expect('serverUrl' in pending).toBe(false)
    expect(pending.server && 'url' in pending.server).toBe(false)
    expect(pending.verificationUriComplete).toContain('CODE')
    expect(pending.qrPayload).toBe('metasteer://device?code=CODE')
    expect(pending.expiresAt).toBeTypeOf('number')

    const cancelled = await manager.cancel()
    expect(cancelled.status).toBe('disconnected')
    expect(cancelled.userCode).toBeUndefined()
    expect(server.paths).toContain('/api/v1/auth/device/cancel')
    await manager.close()
  })

  it('exchanges approval for a durable account and reports connection state', async () => {
    const server = await deviceServer()
    const { manager } = await managerState(server.url)
    await manager.start()
    const connected = await manager.poll()
    expect(connected.status).toBe('connected')
    expect(connected.user?.email).toBe('owner@example.com')
    expect(connected.host?.name).toBe('Studio Mac')
    expect(connected.connection).toEqual({ online: false, sessions: 0, relaySessions: 0 })
    expect(connected.expiresAt).toBeTypeOf('number')

    const status = await manager.status()
    expect(status.status).toBe('connected')
    expect(status.connection?.sessions).toBe(0)
    expect('serverUrl' in status).toBe(false)
    expect(JSON.stringify(status)).not.toContain(server.url)
    await manager.logout()
    expect((await manager.status()).status).toBe('disconnected')
    await manager.close()
  })
})
