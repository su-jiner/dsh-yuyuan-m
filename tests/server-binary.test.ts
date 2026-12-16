import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bundledServerPlatforms,
  bundledServerVersion,
  currentServerPlatform,
  extractBundledServer,
  readBundledServerBinary,
} from '../src/server-binary.js'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('bundled server executable', () => {
  it('packages at least the deployment target and the current host', () => {
    expect(bundledServerVersion()).toMatch(/^\d+\.\d+\.\d+$/)
    expect(bundledServerPlatforms()).toContain('linux-amd64')
    const current = currentServerPlatform()
    if (current === 'darwin-arm64' || current === 'linux-amd64') expect(bundledServerPlatforms()).toContain(current)
  })

  it('decrypts a binary that matches its packaged checksum', async () => {
    const binary = await readBundledServerBinary('linux-amd64')
    expect(binary.byteLength).toBeGreaterThan(1_000_000)
    expect(binary.subarray(0, 4).toString('hex')).toBe('7f454c46')
  })

  it('extracts with owner-only permissions and reuses a verified file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'metasteer-server-'))
    temporary.push(directory)
    const target = join(directory, 'metasteer-api')
    const first = await extractBundledServer('linux-amd64', target)
    expect(first.path).toBe(target)
    expect((await stat(target)).mode & 0o777).toBe(0o700)
    const second = await extractBundledServer('linux-amd64', target)
    expect(second.sha256).toBe(first.sha256)
    expect((await readFile(target)).byteLength).toBe(first.size)
  })

  it('rejects an unsupported platform', async () => {
    await expect(readBundledServerBinary('plan9-mips')).rejects.toThrow('bundled_server_platform_unsupported')
  })
})
