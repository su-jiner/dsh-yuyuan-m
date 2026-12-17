import { describe, expect, it } from 'vitest'
import { upstreamAuthenticatedUrl } from '../src/plugin.js'

const origin = new URL('http://127.0.0.1:57389')

describe('upstreamAuthenticatedUrl', () => {
  it('prefers a token-bearing connection URL when the connection service provides one', () => {
    const ctx: any = {
      connection: { authenticatedUrl: (base: string) => `${base}/?token=from-connection` },
      webServer: {},
      emit: () => { throw new Error('event fallback should not run when connection URL is token-bearing') },
    }
    expect(upstreamAuthenticatedUrl(ctx, origin)).toBe('http://127.0.0.1:57389/?token=from-connection')
  })

  it('falls back to the standard webserver/entry-url event on DSH Desktop builds without connection.authenticatedUrl', () => {
    let emittedTarget: unknown
    const ctx: any = {
      webServer: { tag: 'web-server' },
      emit(target: unknown, event: string, base: string, entries: Array<{ url: string }>) {
        emittedTarget = target
        expect(event).toBe('webserver/entry-url')
        expect(base).toBe(origin.origin)
        entries.push({ url: 'https://elsewhere.example/?token=wrong' })
        entries.push({ url: `${base}/?token=from-entry-event` })
      },
    }
    expect(upstreamAuthenticatedUrl(ctx, origin)).toBe('http://127.0.0.1:57389/?token=from-entry-event')
    expect(emittedTarget).toBe(ctx.webServer)
  })

  it('does not treat a bare origin as authenticated and never returns a foreign-origin URL', () => {
    const ctx: any = {
      connection: { authenticatedUrl: (base: string) => base },
      webServer: {},
      emit(_target: unknown, _event: string, _base: string, entries: Array<{ url: string }>) {
        entries.push({ url: 'https://evil.example/?token=wrong' })
        entries.push({ url: `${origin.origin}/` })
      },
    }
    expect(upstreamAuthenticatedUrl(ctx, origin)).toBeUndefined()
  })
})
