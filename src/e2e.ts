/**
 * DSH mobile message-layer end-to-end encryption.
 *
 * Protocol:
 *  - X25519 handshake, salt-bound HKDF-SHA256 root derivation.
 *  - Symmetric chain ratchet for every envelope.
 *  - DH ratchet every 32 outbound messages: a fresh X25519 key is announced in
 *    the envelope; the peer derives the next root and rotates its own send
 *    chain, so later traffic cannot be recovered from a compromised chain key.
 *  - AES-256-GCM AEAD with the envelope header bound as AAD. Electron’s BoringSSL
 *    does not ship ChaCha20-Poly1305, so AES-GCM is the portable choice.
 *  - Strict receive sequence numbers reject replay, loss and cross-session
 *    substitution instead of silently accepting gaps.
 *
 * The module is transport-agnostic. The gateway binds one state to one paired
 * device and one authenticated request; nothing is persisted to disk.
 */
import {
  createCipheriv, createDecipheriv, createHmac, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject,
} from 'node:crypto'

export const E2E_VERSION = 1
export const E2E_ALGORITHM = 'X25519-HKDF-SHA256-AES-256-GCM-DOUBLE-RATCHET-V1'
export const E2E_HEADER_SESSION = 'x-dsh-e2e-session'
export const E2E_HEADER_SEALED = 'x-dsh-e2e-sealed'
export const E2E_DH_INTERVAL = 32
const MAX_SESSIONS = 64
const SESSION_TTL_MS = 15 * 60_000
const MAX_SKEW_MS = 60_000

export interface E2eEnvelope {
  readonly v: number
  readonly sid: string
  readonly dir: 'c2s' | 's2c'
  readonly seq: number
  readonly dh: string
  readonly nonce: string
  readonly ct: string
  readonly tag: string
}

export interface E2eHello {
  readonly sessionId: string
  readonly serverPublicKey: string
  readonly salt: string
  readonly algorithm: string
  readonly expiresAt: number
}

export interface E2eKeyPair {
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
  readonly publicRaw: Buffer
}

export function createE2eKeyPair(): E2eKeyPair {
  const pair = generateKeyPairSync('x25519')
  const jwk = pair.publicKey.export({ format: 'jwk' }) as { x?: string }
  if (typeof jwk.x !== 'string') throw new Error('x25519 public key export failed')
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicRaw: Buffer.from(jwk.x, 'base64url'),
  }
}

export function decodePublicKey(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) throw new Error('invalid x25519 public key')
  const raw = Buffer.from(value, 'base64url')
  if (raw.byteLength !== 32) throw new Error('invalid x25519 public key length')
  createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: value }, format: 'jwk' })
  return raw
}

export function publicKeyString(key: E2eKeyPair['publicKey']): string {
  const jwk = key.export({ format: 'jwk' }) as { x?: string }
  if (typeof jwk.x !== 'string') throw new Error('x25519 public key export failed')
  return jwk.x
}

export function deriveSharedSecret(privateKey: E2eKeyPair['privateKey'], peerRaw: Buffer): Buffer {
  const peer = createPublicKey({
    key: { kty: 'OKP', crv: 'X25519', x: peerRaw.toString('base64url') },
    format: 'jwk',
  })
  const secret = diffieHellman({ privateKey, publicKey: peer })
  if (secret.byteLength !== 32) throw new Error('invalid x25519 shared secret')
  return secret
}

function hkdf(ikm: Buffer, salt: Buffer, info: string, length = 64): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info, 'utf8'), length))
}

function hmac(key: Buffer, label: string): Buffer {
  return createHmac('sha256', key).update(label).digest()
}

function aad(sessionId: string, direction: 'c2s' | 's2c', sequence: number, dhPublic: string): Buffer {
  return Buffer.from(`dsh-e2e|${String(E2E_VERSION)}|${sessionId}|${direction}|${String(sequence)}|${dhPublic}`, 'utf8')
}

function equal(a: Buffer, b: Buffer): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

/** One bidirectional double-ratchet state. Not safe for concurrent calls; the registry serializes. */
export class DoubleRatchet {
  private rootKey: Buffer
  private sendChain: Buffer
  private recvChain: Buffer
  private sendCount = 0
  private recvCount = 0
  private sendSequence = 0
  private recvSequence = 0
  private self: E2eKeyPair
  private remoteRaw: Buffer
  private readonly sessionId: string
  private readonly sendDirection: 'c2s' | 's2c'
  private readonly recvDirection: 'c2s' | 's2c'

  constructor(
    sharedSecret: Buffer,
    salt: Buffer,
    sessionId: string,
    role: 'client' | 'server',
    self: E2eKeyPair,
    peerRaw: Buffer,
  ) {
    const okm = hkdf(sharedSecret, salt, 'dsh-e2e-root-v1', 96)
    this.rootKey = okm.subarray(0, 32)
    this.sendChain = role === 'client' ? okm.subarray(32, 64) : okm.subarray(64, 96)
    this.recvChain = role === 'client' ? okm.subarray(64, 96) : okm.subarray(32, 64)
    this.sessionId = sessionId
    this.sendDirection = role === 'client' ? 'c2s' : 's2c'
    this.recvDirection = role === 'client' ? 's2c' : 'c2s'
    this.self = self
    this.remoteRaw = peerRaw
  }

  private rotateForSend(): void {
    const next = createE2eKeyPair()
    const secret = deriveSharedSecret(next.privateKey, this.remoteRaw)
    const okm = hkdf(this.rootKey, secret, 'dsh-e2e-dh-ratchet-v1', 64)
    this.rootKey = okm.subarray(0, 32)
    this.sendChain = okm.subarray(32, 64)
    this.self = next
    this.sendCount = 0
  }

  private absorbRemote(dhPublic: string): void {
    const nextRemote = decodePublicKey(dhPublic)
    if (equal(nextRemote, this.remoteRaw)) return
    const secret = deriveSharedSecret(this.self.privateKey, nextRemote)
    const recv = hkdf(this.rootKey, secret, 'dsh-e2e-dh-ratchet-v1', 64)
    this.rootKey = recv.subarray(0, 32)
    this.recvChain = recv.subarray(32, 64)
    this.remoteRaw = nextRemote
    const nextSelf = createE2eKeyPair()
    const sendSecret = deriveSharedSecret(nextSelf.privateKey, this.remoteRaw)
    const send = hkdf(this.rootKey, sendSecret, 'dsh-e2e-dh-ratchet-v1', 64)
    this.rootKey = send.subarray(0, 32)
    this.sendChain = send.subarray(32, 64)
    this.self = nextSelf
    this.sendCount = 0
  }

  seal(plaintext: Buffer): E2eEnvelope {
    if (this.sendCount >= E2E_DH_INTERVAL) this.rotateForSend()
    const sequence = this.sendSequence
    const dhPublic = publicKeyString(this.self.publicKey)
    const messageKey = hmac(this.sendChain, 'dsh-e2e-message-key-v1')
    this.sendChain = hmac(this.sendChain, 'dsh-e2e-chain-next-v1')
    this.sendCount += 1
    this.sendSequence += 1
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', messageKey, nonce, { authTagLength: 16 })
    cipher.setAAD(aad(this.sessionId, this.sendDirection, sequence, dhPublic))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return Object.freeze({
      v: E2E_VERSION,
      sid: this.sessionId,
      dir: this.sendDirection,
      seq: sequence,
      dh: dhPublic,
      nonce: nonce.toString('base64url'),
      ct: ciphertext.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    })
  }

  open(envelope: E2eEnvelope): Buffer {
    if (envelope.v !== E2E_VERSION || envelope.sid !== this.sessionId || envelope.dir !== this.recvDirection) {
      throw new Error('e2e envelope binding mismatch')
    }
    if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 0) throw new Error('e2e sequence invalid')
    if (envelope.seq !== this.recvSequence) throw new Error('e2e replay or sequence gap')
    this.absorbRemote(envelope.dh)
    const messageKey = hmac(this.recvChain, 'dsh-e2e-message-key-v1')
    this.recvChain = hmac(this.recvChain, 'dsh-e2e-chain-next-v1')
    this.recvCount += 1
    this.recvSequence += 1
    let nonce: Buffer
    let ciphertext: Buffer
    let tag: Buffer
    try {
      nonce = Buffer.from(envelope.nonce, 'base64url')
      ciphertext = Buffer.from(envelope.ct, 'base64url')
      tag = Buffer.from(envelope.tag, 'base64url')
    } catch {
      throw new Error('e2e envelope encoding invalid')
    }
    if (nonce.byteLength !== 12 || tag.byteLength !== 16 || ciphertext.byteLength > 8 * 1024 * 1024) {
      throw new Error('e2e envelope size invalid')
    }
    const decipher = createDecipheriv('aes-256-gcm', messageKey, nonce, { authTagLength: 16 })
    decipher.setAAD(aad(this.sessionId, this.recvDirection, envelope.seq, envelope.dh))
    decipher.setAuthTag(tag)
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new Error('e2e authentication failed')
    }
  }
}

interface SessionRecord {
  readonly deviceId: string
  readonly ratchet: DoubleRatchet
  readonly createdAt: number
  readonly expiresAt: number
  lastUsedAt: number
}

function parseEnvelope(value: unknown): E2eEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('e2e envelope missing')
  const body = value as Record<string, unknown>
  const required = ['v', 'sid', 'dir', 'seq', 'dh', 'nonce', 'ct', 'tag'] as const
  for (const key of required) if (body[key] === undefined) throw new Error(`e2e envelope missing ${key}`)
  if (body.v !== E2E_VERSION || (body.dir !== 'c2s' && body.dir !== 's2c')) throw new Error('e2e envelope invalid')
  if (typeof body.sid !== 'string' || typeof body.dh !== 'string' || typeof body.nonce !== 'string'
    || typeof body.ct !== 'string' || typeof body.tag !== 'string' || typeof body.seq !== 'number') {
    throw new Error('e2e envelope fields invalid')
  }
  return {
    v: E2E_VERSION, sid: body.sid, dir: body.dir, seq: body.seq, dh: body.dh,
    nonce: body.nonce, ct: body.ct, tag: body.tag,
  }
}

export class E2eRegistry {
  private readonly records = new Map<string, SessionRecord>()

  private prune(now: number): void {
    for (const [id, record] of this.records) {
      if (record.expiresAt <= now || record.lastUsedAt + SESSION_TTL_MS <= now) this.records.delete(id)
    }
    while (this.records.size >= MAX_SESSIONS) {
      const oldest = [...this.records.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0]
      if (oldest === undefined) break
      this.records.delete(oldest[0])
    }
  }

  hello(deviceId: string, clientPublicKey: string): E2eHello {
    const now = Date.now()
    this.prune(now)
    if (this.records.size >= MAX_SESSIONS) throw new Error('e2e session budget exhausted')
    const clientRaw = decodePublicKey(clientPublicKey)
    const server = createE2eKeyPair()
    const salt = randomBytes(16)
    const sessionId = randomBytes(18).toString('base64url')
    const secret = deriveSharedSecret(server.privateKey, clientRaw)
    const ratchet = new DoubleRatchet(secret, salt, sessionId, 'server', server, clientRaw)
    const expiresAt = now + SESSION_TTL_MS
    this.records.set(sessionId, {
      deviceId, ratchet, createdAt: now, expiresAt, lastUsedAt: now,
    })
    return Object.freeze({
      sessionId,
      serverPublicKey: publicKeyString(server.publicKey),
      salt: salt.toString('base64url'),
      algorithm: E2E_ALGORITHM,
      expiresAt,
    })
  }

  private record(deviceId: string, sessionId: string, now: number): SessionRecord {
    const record = this.records.get(sessionId)
    if (record === undefined) throw new Error('e2e session not found')
    if (record.deviceId !== deviceId) throw new Error('e2e session device mismatch')
    if (record.expiresAt <= now || now - record.createdAt > SESSION_TTL_MS) {
      this.records.delete(sessionId)
      throw new Error('e2e session expired')
    }
    record.lastUsedAt = now
    return record
  }

  /** Open a POST request sealed by the client. The returned seal function closes the response. */
  openRequest(deviceId: string, sessionId: string, body: unknown): { plaintext: Buffer, seal: (plaintext: Buffer) => E2eEnvelope } {
    const now = Date.now()
    const record = this.record(deviceId, sessionId, now)
    const plaintext = record.ratchet.open(parseEnvelope(body))
    return {
      plaintext,
      seal: response => record.ratchet.seal(response),
    }
  }

  /** GET has no request envelope; the response still consumes a server send-chain step. */
  openResponseOnly(deviceId: string, sessionId: string): { seal: (plaintext: Buffer) => E2eEnvelope } {
    const now = Date.now()
    const record = this.record(deviceId, sessionId, now)
    return { seal: response => record.ratchet.seal(response) }
  }

  status(): { sessions: number } {
    this.prune(Date.now())
    return { sessions: this.records.size }
  }
}

/** Marker object carried inside an ordinary JSON response. */
export function sealedBody(envelope: E2eEnvelope): { dsh_e2e: E2eEnvelope } {
  return { dsh_e2e: envelope }
}

export function isSealedBody(value: unknown): value is { dsh_e2e: E2eEnvelope } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const envelope = (value as { dsh_e2e?: unknown }).dsh_e2e
  try {
    parseEnvelope(envelope)
    return true
  } catch {
    return false
  }
}

export function decodeBase64Url(value: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/u.test(value)) throw new Error('invalid base64url')
  return Buffer.from(value, 'base64url')
}

export function base64Url(value: Buffer): string {
  return value.toString('base64url')
}

export function assertFresh(expiresAt: number, now = Date.now()): void {
  if (!Number.isFinite(expiresAt) || Math.abs(expiresAt - now) > SESSION_TTL_MS + MAX_SKEW_MS) {
    throw new Error('e2e session clock invalid')
  }
}
