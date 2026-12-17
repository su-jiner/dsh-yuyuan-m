import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const root = resolve(new URL('..', import.meta.url).pathname)
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  icon?: string
  exports?: Record<string, unknown>
}

describe('DeepSeek Harness plugin manager artwork', () => {
  it('declares a package-root icon inside the package and within the 256 KiB limit', () => {
    expect(manifest.icon).toBe('assets/brand/yuyuan-plugin-icon.png')
    expect(manifest.exports?.['./icon']).toBe('./assets/brand/yuyuan-plugin-icon.png')
    const iconPath = resolve(root, manifest.icon ?? '')
    const stat = statSync(iconPath)
    expect(stat.isFile()).toBe(true)
    expect(stat.size).toBeLessThanOrEqual(256 * 1024)
    const header = readFileSync(iconPath).subarray(0, 8)
    expect(header.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  })
})