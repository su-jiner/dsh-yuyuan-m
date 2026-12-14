import { describe, expect, it } from 'vitest'
import { parseDeviceSnapshot } from '../src/storage.js'

const base = {
  id: 'a'.repeat(32),
  label: '潇潇的 iPhone',
  tokenDigest: 'b'.repeat(64),
  createdAt: 1_000,
  expiresAt: 2_000,
  lastSeenAt: 1_500,
}

function snapshot(extra: Record<string, unknown>) {
  return { version: 2, devices: [{ ...base, ...extra }] }
}

describe('device snapshot hardware metadata', () => {
  it('keeps model and platform reported at pairing time', () => {
    const parsed = parseDeviceSnapshot(snapshot({ model: 'iPhone 17 Pro', platform: 'ios' }))
    expect(parsed.devices[0]?.model).toBe('iPhone 17 Pro')
    expect(parsed.devices[0]?.platform).toBe('ios')
  })

  it('accepts legacy records without hardware metadata', () => {
    const parsed = parseDeviceSnapshot(snapshot({}))
    expect(parsed.devices[0]?.model).toBeUndefined()
    expect(parsed.devices[0]?.platform).toBeUndefined()
    expect(parsed.devices[0]?.createdAt).toBe(base.createdAt)
  })

  it('rejects oversized or control-character metadata', () => {
    expect(() => parseDeviceSnapshot(snapshot({ model: 'x'.repeat(65) }))).toThrow(/invalid model/u)
    expect(() => parseDeviceSnapshot(snapshot({ platform: 'ios\u0007' }))).toThrow(/invalid platform/u)
    expect(() => parseDeviceSnapshot(snapshot({ platform: 'x'.repeat(17) }))).toThrow(/invalid platform/u)
  })
})
