/**
 * Access to the Metasteer server executable that ships inside the Host plugin.
 *
 * The package stores only AES-256-GCM ciphertext. Decryption happens in the
 * Host process, the plaintext is verified against the build-time SHA-256 and is
 * written to a private 0700 path before execution. There is deliberately no
 * UI/HTTP route that exports the server binary: only the packaged CLI can do it.
 */
import { createDecipheriv, createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import {
  BUNDLED_SERVER_FILES,
  BUNDLED_SERVER_KEY_MASK,
  BUNDLED_SERVER_VERSION,
} from './bundled-server-binary-data.js'

const AAD_PREFIX = 'metasteer-host-server:v1'
const ASSET_ROOT = fileURLToPath(new URL('../assets/server/', import.meta.url))

export interface BundledServerArtifact {
  readonly platform: string
  readonly file: string
  readonly sha256: string
  readonly size: number
}

export interface ExtractedServer {
  readonly path: string
  readonly platform: string
  readonly version: string
  readonly sha256: string
  readonly size: number
}

/** Platform key used by the packaged binary names (`darwin-arm64`, `linux-amd64`). */
export function currentServerPlatform(platform = process.platform, arch = process.arch): string {
  const os = platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : platform === 'win32' ? 'windows' : platform
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : arch
  return `${os}-${cpu}`
}

export function bundledServerVersion(): string {
  return BUNDLED_SERVER_VERSION
}

export function bundledServerPlatforms(): readonly string[] {
  return Object.keys(BUNDLED_SERVER_FILES).sort()
}

export function bundledServerArtifact(platform: string): BundledServerArtifact | undefined {
  const record = (BUNDLED_SERVER_FILES as Record<string, { file: string; sha256: string; size: number }>)[platform]
  if (record === undefined) return undefined
  return { platform, file: record.file, sha256: record.sha256, size: record.size }
}

/** Decrypt and integrity-check one packaged server binary in memory. */
export async function readBundledServerBinary(platform: string): Promise<Buffer> {
  const artifact = bundledServerArtifact(platform)
  if (artifact === undefined) throw new Error(`bundled_server_platform_unsupported:${platform}`)
  const record = (BUNDLED_SERVER_FILES as Record<string, { file: string; sha256: string; size: number; key: string; iv: string; tag: string }>)[platform]!
  let ciphertext: Buffer
  try {
    ciphertext = await readFile(join(ASSET_ROOT, artifact.file))
  } catch {
    throw new Error(`bundled_server_binary_missing:${platform}`)
  }
  const mask = Buffer.from(BUNDLED_SERVER_KEY_MASK, 'base64')
  const masked = Buffer.from(record.key, 'base64')
  if (mask.byteLength !== 32 || masked.byteLength !== 32) throw new Error('bundled_server_binary_corrupt')
  const key = Buffer.alloc(32)
  for (let index = 0; index < 32; index += 1) key[index] = masked[index]! ^ mask[index]!
  let plaintext: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'))
    decipher.setAAD(Buffer.from(`${AAD_PREFIX}:${platform}:${artifact.sha256}`))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error(`bundled_server_binary_corrupt:${platform}`)
  }
  if (plaintext.byteLength !== artifact.size) throw new Error(`bundled_server_binary_size_mismatch:${platform}`)
  const digest = createHash('sha256').update(plaintext).digest('hex')
  if (digest !== artifact.sha256) throw new Error(`bundled_server_binary_checksum_mismatch:${platform}`)
  return plaintext
}

/**
 * Materialize the server executable at `destination` with 0700 permissions.
 * An existing file is reused only when its SHA-256 still matches the package.
 */
export async function extractBundledServer(platform: string, destination: string): Promise<ExtractedServer> {
  const artifact = bundledServerArtifact(platform)
  if (artifact === undefined) throw new Error(`bundled_server_platform_unsupported:${platform}`)
  const target = resolve(destination)
  try {
    const existing = await readFile(target)
    if (existing.byteLength === artifact.size && createHash('sha256').update(existing).digest('hex') === artifact.sha256) {
      await chmod(target, 0o700).catch(() => undefined)
      return { path: target, platform, version: BUNDLED_SERVER_VERSION, sha256: artifact.sha256, size: artifact.size }
    }
    await stat(target)
    await unlink(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const plaintext = await readBundledServerBinary(platform)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = `${target}.${process.pid.toString(36)}.${Date.now().toString(36)}.tmp`
  try {
    await writeFile(temporary, plaintext, { mode: 0o700 })
    await chmod(temporary, 0o700).catch(() => undefined)
    await rename(temporary, target)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  return { path: target, platform, version: BUNDLED_SERVER_VERSION, sha256: artifact.sha256, size: artifact.size }
}

/** Private directory used by `dsh-yuyuan-m server run` for extracted binaries. */
export function defaultServerRuntimeDirectory(dshHome: string): string {
  return join(dshHome, 'server-runtime', BUNDLED_SERVER_VERSION)
}