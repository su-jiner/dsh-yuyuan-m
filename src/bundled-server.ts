/**
 * Trusted account-server endpoints shipped inside the Host plugin.
 *
 * There is deliberately no editable server field in the UI: the installable
 * package carries an authenticated, encrypted endpoint list so an operator
 * cannot point a Host at an arbitrary account service.
 */
import { createDecipheriv } from 'node:crypto'
import {
  BUNDLED_ENDPOINT_DATA,
  BUNDLED_ENDPOINT_IV,
  BUNDLED_ENDPOINT_KEY,
  BUNDLED_ENDPOINT_TAG,
} from './bundled-server-data.js'

const AAD = Buffer.from('metasteer-host-endpoint:v1')

/** Return the packaged endpoint list, with an explicit development override. */
export function bundledAccountServerUrls(): readonly string[] {
  const override = process.env.MST_SERVER_URL?.trim() ?? ''
  if (override !== '') return [validateEndpoint(override)]
  return readBundledAccountServerUrls()
}

/** Decrypt and validate the endpoint list included in the published package. */
export function readBundledAccountServerUrls(): readonly string[] {
  let plaintext: string
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(BUNDLED_ENDPOINT_KEY, 'base64'), Buffer.from(BUNDLED_ENDPOINT_IV, 'base64'))
    decipher.setAAD(AAD)
    decipher.setAuthTag(Buffer.from(BUNDLED_ENDPOINT_TAG, 'base64'))
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(BUNDLED_ENDPOINT_DATA, 'base64')),
      decipher.final(),
    ]).toString('utf8')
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
