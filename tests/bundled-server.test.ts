import { afterEach, describe, expect, it } from 'vitest'
import { bundledAccountServerUrls, readBundledAccountServerUrls } from '../src/bundled-server.js'

const previous = process.env.MST_SERVER_URL

afterEach(() => {
  if (previous === undefined) delete process.env.MST_SERVER_URL
  else process.env.MST_SERVER_URL = previous
})

describe('bundled account server endpoint', () => {
  it('decrypts only validated origins from the package payload', () => {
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

  it('ships the same production origin as the iOS client', () => {
    expect(readBundledAccountServerUrls()).toEqual(['https://metasteer.xiaoctl.ai.xyaax.com'])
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
