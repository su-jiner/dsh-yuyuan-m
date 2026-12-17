import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installControlBridge } from '../src/control-bridge.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function runRemoteStatus(remoteStatus: () => Record<string, unknown>): Promise<Record<string, any>> {
  const dir = await mkdtemp(join(tmpdir(), 'yuyuan-remote-status-'))
  dirs.push(dir)
  let definition: any
  const mobileAccess = {
    registerExtension(next: any) { definition = next; return () => {} },
  }
  const dispose = installControlBridge({} as any, dir, mobileAccess as any, remoteStatus as any)
  try {
    const route = definition.routes.find((item: any) => item.path === 'remote/status')
    const response = await route.handle({ deviceId: 'device-test', query: new Map() })
    return JSON.parse(response.body as string)
  } finally {
    dispose()
  }
}

describe('control bridge remote/status', () => {
  it('treats an account P2P channel as a usable remote path without FRP', async () => {
    const body = await runRemoteStatus(() => ({
      frp: { enabled: false, state: 'off' },
      p2p: { enabled: true, ready: true, status: 'ready' },
      lan: { enabled: true, origin: 'http://192.168.1.20:3443' },
    }))
    expect(body.ok).toBe(true)
    expect(body.remoteReady).toBe(true)
    expect(body.remotePath).toBe('p2p')
    expect(body.reason).toBe('p2p-ready')
    expect(body.p2p).toMatchObject({ supported: true, available: true, enabled: true, ready: true, status: 'ready' })
  })

  it('accepts the explicit available field and keeps FRP ahead when both exist', async () => {
    const body = await runRemoteStatus(() => ({
      frp: { enabled: true, state: 'ready', origin: 'https://remote.example.test', verified: true },
      p2p: { available: true },
    }))
    expect(body.remoteReady).toBe(true)
    expect(body.remotePath).toBe('frp')
    expect(body.reason).toBe('frp-ready')
    expect(body.p2p.available).toBe(true)
  })

  it('reports p2p-not-available when neither path is ready', async () => {
    const body = await runRemoteStatus(() => ({
      frp: { enabled: false, state: 'off' },
      p2p: { enabled: true, ready: false, status: 'connecting' },
    }))
    expect(body.remoteReady).toBe(false)
    expect(body.remotePath).toBeNull()
    expect(body.reason).toBe('p2p-not-available')
  })
})
