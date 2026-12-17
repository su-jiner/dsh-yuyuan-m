import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { bundledAccountServerUrls, readBundledAccountServerUrls } from '../src/bundled-server.js'

const previous = process.env.MST_SERVER_URL

afterEach(() => {
  if (previous === undefined) delete process.env.MST_SERVER_URL
  else process.env.MST_SERVER_URL = previous
})

describe('bundled account server endpoint', () => {
  it('decrypts only validated origins from the numeric binary payload', () => {
    const urls = readBundledAccountServerUrls()
    expect(urls.length).toBeGreaterThan(0)
    for (const value of urls) {
      const parsed = new URL(value)
      expect(parsed.origin).toBe(value)
      expect(parsed.protocol === 'http:' || parsed.protocol === 'https:').toBe(true)
      expect(parsed.username).toBe('')
      expect(parsed.password).toBe('')
    }
  })

  it('keeps the production origin out of repository source and binary text', async () => {
    const urls = readBundledAccountServerUrls()
    // Digest of the packed production origin; keeps the literal URL out of git.
    expect(createHash('sha256').update(urls.join(',')).digest('hex')).toBe('7b93bc6a8986373aeae126736ab9bf6e4cdfdc83d700f154a5f153d81e43753e')
    const [blob, manifest] = await Promise.all([
      readFile(new URL('../assets/server/endpoint.bin', import.meta.url)),
      readFile(new URL('../src/bundled-server-data.ts', import.meta.url), 'utf8'),
    ])
    expect(blob.includes(Buffer.from('http://'))).toBe(false)
    expect(blob.includes(Buffer.from('https://'))).toBe(false)
    expect(manifest).not.toMatch(/https?:\/\//u)
    expect(manifest).not.toMatch(/[A-Za-z0-9+/]{24,}={0,2}/u)
  })

  it('accepts an explicit development override without exposing it in the UI', () => {
    process.env.MST_SERVER_URL = 'http://127.0.0.1:18080/'
    expect(bundledAccountServerUrls()).toEqual(['http://127.0.0.1:18080'])
  })

  it('rejects an invalid development override', () => {
    process.env.MST_SERVER_URL = 'ftp://example.com'
    expect(() => bundledAccountServerUrls()).toThrow('bundled_server_endpoint_invalid')
  })
})