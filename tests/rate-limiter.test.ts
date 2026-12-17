import { describe, expect, it } from 'vitest'
import { BoundedRateLimiter } from '../src/access.js'

describe('BoundedRateLimiter', () => {
  it('clears expired windows and starts a fresh count when the key comes back', () => {
    const limiter = new BoundedRateLimiter(1, 1_000, 4)

    expect(limiter.take('a', 0)).toBe(true)
    expect(limiter.take('a', 10)).toBe(false)
    expect(limiter.take('a', 1_000)).toBe(true)
    expect(limiter.take('a', 1_001)).toBe(false)
  })

  it('reclaims expired buckets before rejecting a new key at capacity', () => {
    const limiter = new BoundedRateLimiter(1, 1_000, 2)

    expect(limiter.take('a', 0)).toBe(true)
    expect(limiter.take('b', 0)).toBe(true)
    expect(limiter.take('c', 100)).toBe(false)
    expect(limiter.size).toBe(2)

    expect(limiter.take('c', 1_000)).toBe(true)
    expect(limiter.size).toBe(1)
  })

  it('still resets an expired bucket between scheduled sweeps', () => {
    const limiter = new BoundedRateLimiter(1, 1_000, 8)

    expect(limiter.take('first', 0)).toBe(true)
    expect(limiter.take('second', 100)).toBe(true)
    expect(limiter.take('third', 1_000)).toBe(true)
    // 例行清理发生在 t=1000，此时 second 还没过期；到 1101 时它应该在原地重置。
    expect(limiter.take('second', 1_101)).toBe(true)
    expect(limiter.size).toBeLessThanOrEqual(3)
  })

  it('drops keys outside a trusted set without touching eligible ones', () => {
    const limiter = new BoundedRateLimiter(2, 1_000, 8)
    limiter.take('keep', 0)
    limiter.take('drop', 0)

    limiter.retainKeys(new Set(['keep']))

    expect(limiter.size).toBe(1)
    expect(limiter.take('keep', 1)).toBe(true)
  })
})