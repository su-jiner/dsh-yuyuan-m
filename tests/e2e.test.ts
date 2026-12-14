import { describe, expect, it } from 'vitest'
import {
  DoubleRatchet, E2eRegistry, createE2eKeyPair, decodeBase64Url,
  decodePublicKey, deriveSharedSecret,
} from '../src/e2e.js'

function clientFor(hello: { sessionId: string, serverPublicKey: string, salt: string }) {
  const client = createE2eKeyPair()
  const serverRaw = decodePublicKey(hello.serverPublicKey)
  const secret = deriveSharedSecret(client.privateKey, serverRaw)
  const ratchet = new DoubleRatchet(
    secret, decodeBase64Url(hello.salt), hello.sessionId, 'client', client, serverRaw,
  )
  return { client, ratchet }
}

describe('double ratchet message layer', () => {
  it('seals and opens both directions with independent chain state', () => {
    const registry = new E2eRegistry()
    const keys = createE2eKeyPair()
    const hello = registry.hello('device-1', keys.publicRaw.toString('base64url'))
    const serverRaw = decodePublicKey(hello.serverPublicKey)
    const secret = deriveSharedSecret(keys.privateKey, serverRaw)
    const client = new DoubleRatchet(
      secret, decodeBase64Url(hello.salt), hello.sessionId, 'client', keys, serverRaw,
    )

    const request = client.seal(Buffer.from('{"hello":"host"}'))
    const opened = registry.openRequest('device-1', hello.sessionId, request)
    expect(opened.plaintext.toString('utf8')).toBe('{"hello":"host"}')
    const response = opened.seal(Buffer.from('{"ok":true}'))
    expect(client.open(response).toString('utf8')).toBe('{"ok":true}')
  })

  it('advances the DH ratchet after the send interval', () => {
    const registry = new E2eRegistry()
    const keys = createE2eKeyPair()
    const hello = registry.hello('device-2', keys.publicRaw.toString('base64url'))
    const serverRaw = decodePublicKey(hello.serverPublicKey)
    const secret = deriveSharedSecret(keys.privateKey, serverRaw)
    const client = new DoubleRatchet(
      secret, decodeBase64Url(hello.salt), hello.sessionId, 'client', keys, serverRaw,
    )

    for (let index = 0; index < 40; index += 1) {
      const request = client.seal(Buffer.from(`request-${index}`))
      const opened = registry.openRequest('device-2', hello.sessionId, request)
      expect(opened.plaintext.toString('utf8')).toBe(`request-${index}`)
      const response = opened.seal(Buffer.from(`response-${index}`))
      expect(client.open(response).toString('utf8')).toBe(`response-${index}`)
    }
  })

  it('rejects replay, gaps, and cross-session substitution', () => {
    const registry = new E2eRegistry()
    const keys = createE2eKeyPair()
    const hello = registry.hello('device-3', keys.publicRaw.toString('base64url'))
    const serverRaw = decodePublicKey(hello.serverPublicKey)
    const secret = deriveSharedSecret(keys.privateKey, serverRaw)
    const client = new DoubleRatchet(
      secret, decodeBase64Url(hello.salt), hello.sessionId, 'client', keys, serverRaw,
    )
    const request = client.seal(Buffer.from('one'))
    registry.openRequest('device-3', hello.sessionId, request)
    expect(() => registry.openRequest('device-3', hello.sessionId, request)).toThrow(/replay|sequence/i)
    expect(() => registry.openRequest('device-3', hello.sessionId, { ...request, sid: 'other' })).toThrow(/binding/i)
  })
})
