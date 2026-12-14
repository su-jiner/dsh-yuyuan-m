import { describe, expect, it } from 'vitest'
import { AccessController } from '../src/access.js'
import type { DeviceSnapshot, DeviceStore } from '../src/storage.js'

class MemoryStore implements DeviceStore {
  snapshot: DeviceSnapshot = { version: 2, devices: [] }
  async load(): Promise<DeviceSnapshot> { return this.snapshot }
  async save(snapshot: DeviceSnapshot): Promise<void> { this.snapshot = snapshot }
}

function controller(store: DeviceStore, now = 10_000): AccessController {
  return new AccessController(store, {
    pairingTtlMs: 60_000,
    deviceTtlMs: 86_400_000,
    sessionTtlMs: 60_000,
    maxDevices: 8,
    maxSessions: 8,
    rateLimitWindowMs: 60_000,
    maxPairingAttempts: 5,
    maxRateLimitKeys: 32,
    now: () => now,
  })
}

describe('pairing metadata', () => {
  it('stores the phone name, model and platform reported at pairing', async () => {
    const store = new MemoryStore()
    const access = controller(store)
    await access.initialize()
    const window = await access.openPairing()
    await access.pair('127.0.0.1', window.token, '潇潇的 iPhone', 'iPhone 17 Pro', 'ios')

    const [device] = access.listDevices()
    expect(device?.label).toBe('潇潇的 iPhone')
    expect(device?.model).toBe('iPhone 17 Pro')
    expect(device?.platform).toBe('ios')
    expect(device?.createdAt).toBe(10_000)
  })

  it('backfills hardware metadata on renew without changing first-pair time', async () => {
    const store = new MemoryStore()
    const access = controller(store)
    await access.initialize()
    const window = await access.openPairing()
    const paired = await access.pair('127.0.0.1', window.token, '驭元 Agent')

    await access.renew(paired.deviceToken, { label: '潇潇的 iPhone', model: 'iPhone 17 Pro', platform: 'ios' })

    const [device] = access.listDevices()
    expect(device?.label).toBe('潇潇的 iPhone')
    expect(device?.model).toBe('iPhone 17 Pro')
    expect(device?.platform).toBe('ios')
    expect(device?.createdAt).toBe(10_000)
  })
})
