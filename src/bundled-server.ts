/**
 * Trusted account-server endpoints shipped inside the Host plugin.
 *
 * The package contains an authenticated binary blob plus numeric XOR key
 * shares. No cleartext address, base64 blob or ready-to-use key appears in the
 * repository or the UI. Decryption happens only when the Host needs an origin.
 */
import { createDecipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  BUNDLED_ENDPOINT_KEY_SHARDS,
  BUNDLED_ENDPOINT_MAGIC,
  BUNDLED_ENDPOINT_VERSION,
} from './bundled-server-data.js'

const AAD = Buffer.from('metasteer-host-endpoint:v1')
const HEADER_BYTES = 8
const IV_BYTES = 12
const TAG_BYTES = 16
const ENDPOINT_FILE = fileURLToPath(new URL('../assets/server/endpoint.bin', import.meta.url))

/** Return the packaged endpoint list, with an explicit development override. */
export function bundledAccountServerUrls(): readonly string[] {
  const override = process.env.MST_SERVER_URL?.trim() ?? ''
  if (override !== '') return [validateEndpoint(override)]
  return readBundledAccountServerUrls()
}

/** Decrypt, authenticate and validate endpoints from the numeric binary package. */
export function readBundledAccountServerUrls(): readonly string[] {
  let plaintext: string
  try {
    const binary = readFileSync(ENDPOINT_FILE)
    if (binary.byteLength <= HEADER_BYTES + IV_BYTES + TAG_BYTES) throw new Error('too_short')
    for (let index = 0; index < BUNDLED_ENDPOINT_MAGIC.length; index += 1) {
      if (binary[index] !== BUNDLED_ENDPOINT_MAGIC[index]) throw new Error('magic_mismatch')
    }
    if (binary[4] !== BUNDLED_ENDPOINT_VERSION) throw new Error('version_mismatch')

    const key = keyFromShards()
    const iv = binary.subarray(HEADER_BYTES, HEADER_BYTES + IV_BYTES)
    const tag = binary.subarray(HEADER_BYTES + IV_BYTES, HEADER_BYTES + IV_BYTES + TAG_BYTES)
    const ciphertext = binary.subarray(HEADER_BYTES + IV_BYTES + TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(AAD)
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('bundled_server_endpoint_corrupt')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    throw new Error('bundled_server_endpoint_corrupt')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('bundled_server_endpoint_corrupt')
  const record = parsed as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.urls) || record.urls.length === 0) throw new Error('bundled_server_endpoint_corrupt')
  const urls = record.urls.map(value => {
    if (typeof value !== 'string') throw new Error('bundled_server_endpoint_corrupt')
    return validateEndpoint(value)
  })
  return Object.freeze(Array.from(new Set(urls)))
}

function keyFromShards(): Buffer {
  if (BUNDLED_ENDPOINT_KEY_SHARDS.length < 2) throw new Error('shards_missing')
  const key = Buffer.alloc(32)
  for (const shard of BUNDLED_ENDPOINT_KEY_SHARDS) {
    if (shard.length !== 32) throw new Error('shard_size')
    for (let index = 0; index < 32; index += 1) key[index] = key[index]! ^ shard[index]!
  }
  return key
}

function validateEndpoint(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('bundled_server_endpoint_invalid')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bundled_server_endpoint_invalid')
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') throw new Error('bundled_server_endpoint_invalid')
  return parsed.origin
}