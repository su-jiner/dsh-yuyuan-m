// 设备记录的读写与校验（摘要、过期时间、原子写入）。

import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { restrictPrivateFile } from './private-file.js'

/** Persistent record containing only a digest of the long-lived device credential. */
export interface StoredDevice {
  readonly id: string
  readonly label: string
  readonly tokenDigest: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly lastSeenAt: number
  /** Human-readable hardware model reported at pairing time; older records omit it. */
  readonly model?: string
  /** Client platform reported at pairing time (`ios`, `ipados`, `android`, `web`); older records omit it. */
  readonly platform?: string
  /** Native pairing identity bound to this credential; older records omit it. */
  readonly nativeInstanceId?: string
  /**
   * Stable identity of the physical client install. Re-pairing the same app
   * install updates this row instead of appending a duplicate device.
   */
  readonly clientInstance?: string
  /** Legacy tombstone accepted on load; AccessController removes it during initialization. */
  readonly revokedAt?: number
}

/** Versioned device state. Raw device and Session credentials are never members. */
export interface DeviceSnapshot {
  readonly version: 1 | 2
  readonly devices: readonly StoredDevice[]
}

/** Persistence seam for device-token digests and revocation metadata. */
export interface DeviceStore {
  /** Read either supported version without assigning identities to legacy rows. */
  load(): Promise<DeviceSnapshot>
  /** Validate and persist version 2, retaining any credential identity bindings. */
  save(snapshot: DeviceSnapshot): Promise<void>
}

function assertInteger(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`device state ${name} must be a non-negative integer`)
  }
}

function parseDevice(value: unknown): StoredDevice {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('device state contains an invalid device')
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !/^[a-f\d]{32}$/u.test(record.id)) throw new Error('device state contains an invalid id')
  if (typeof record.label !== 'string' || record.label.length < 1 || record.label.length > 64 || /[\u0000-\u001f\u007f]/u.test(record.label)) {
    throw new Error('device state contains an invalid label')
  }
  if (typeof record.tokenDigest !== 'string' || !/^[a-f\d]{64}$/u.test(record.tokenDigest)) {
    throw new Error('device state contains an invalid credential digest')
  }
  if (record.nativeInstanceId !== undefined
    && (typeof record.nativeInstanceId !== 'string' || !/^[a-f\d]{64}$/u.test(record.nativeInstanceId))) {
    throw new Error('device state contains an invalid native instance id')
  }
  if (record.clientInstance !== undefined
    && (typeof record.clientInstance !== 'string' || !/^[a-f\d]{32}$/u.test(record.clientInstance))) {
    throw new Error('device state contains an invalid client instance id')
  }
  for (const [field, limit] of [['model', 64], ['platform', 16]] as const) {
    const candidate = record[field]
    if (candidate !== undefined
      && (typeof candidate !== 'string' || candidate.length < 1 || candidate.length > limit || /[\u0000-\u001f\u007f]/u.test(candidate))) {
      throw new Error(`device state contains an invalid ${field}`)
    }
  }
  assertInteger(record.createdAt, 'createdAt')
  assertInteger(record.expiresAt, 'expiresAt')
  assertInteger(record.lastSeenAt, 'lastSeenAt')
  if (record.revokedAt !== undefined) assertInteger(record.revokedAt, 'revokedAt')
  if (record.expiresAt <= record.createdAt || record.lastSeenAt < record.createdAt) {
    throw new Error('device state contains inconsistent timestamps')
  }
  return Object.freeze({
    id: record.id,
    label: record.label,
    tokenDigest: record.tokenDigest,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    lastSeenAt: record.lastSeenAt,
    ...(record.model === undefined ? {} : { model: record.model as string }),
    ...(record.platform === undefined ? {} : { platform: record.platform as string }),
    ...(record.nativeInstanceId === undefined ? {} : { nativeInstanceId: record.nativeInstanceId }),
    ...(record.clientInstance === undefined ? {} : { clientInstance: record.clientInstance }),
    ...(record.revokedAt === undefined ? {} : { revokedAt: record.revokedAt }),
  })
}

/** Validate durable data before it can authorize a device. */
export function parseDeviceSnapshot(value: unknown, maximumDevices = 256): DeviceSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('device state must be an object')
  const snapshot = value as Record<string, unknown>
  if ((snapshot.version !== 1 && snapshot.version !== 2)
    || !Array.isArray(snapshot.devices) || snapshot.devices.length > maximumDevices) {
    throw new Error('device state has an unsupported version or device count')
  }
  const devices = snapshot.devices.map(parseDevice)
  if (new Set(devices.map(device => device.id)).size !== devices.length
    || new Set(devices.map(device => device.tokenDigest)).size !== devices.length) {
    throw new Error('device state contains duplicate device identities')
  }
  return Object.freeze({ version: snapshot.version, devices: Object.freeze(devices) })
}

function snapshotForSave(snapshot: DeviceSnapshot, maximumDevices?: number): DeviceSnapshot {
  const validated = parseDeviceSnapshot(snapshot, maximumDevices)
  return Object.freeze({ version: 2, devices: validated.devices })
}

/** Atomic JSON implementation with symlink refusal and owner-only file creation. */
export class JsonDeviceStore implements DeviceStore {
  constructor(private readonly file: string, private readonly maximumDevices = 256) {}

  async load(): Promise<DeviceSnapshot> {
    const primary = await this.readSnapshot(this.file).catch(() => undefined)
    if (primary !== undefined) return primary
    // A crash or disk error must not delete every pairing. The backup is written
    // after each successful save and is only consulted when the primary file is
    // unreadable; if it parses, it becomes the primary again.
    const backup = await this.readSnapshot(`${this.file}.bak`).catch(() => undefined)
    if (backup === undefined) {
      const missing = await lstat(this.file).then(() => false, error =>
        (error as NodeJS.ErrnoException).code === 'ENOENT')
      if (missing) return Object.freeze({ version: 1, devices: Object.freeze([]) })
      throw new Error('device state is unreadable and no usable backup exists')
    }
    await this.writeSnapshot(backup)
    return backup
  }

  private async readSnapshot(file: string): Promise<DeviceSnapshot> {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      throw new Error('device state must be a regular file no larger than 1 MiB')
    }
    await restrictPrivateFile(file)
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
    } catch (error) {
      throw new Error('device state is not valid JSON', { cause: error })
    }
    return parseDeviceSnapshot(parsed, this.maximumDevices)
  }

  async save(snapshot: DeviceSnapshot): Promise<void> {
    const validated = snapshotForSave(snapshot, this.maximumDevices)
    await this.writeSnapshot(validated)
  }

  private async writeSnapshot(snapshot: DeviceSnapshot): Promise<void> {
    const validated = snapshotForSave(snapshot, this.maximumDevices)
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      const current = await lstat(this.file)
      if (!current.isFile() || current.isSymbolicLink()) throw new Error('device state target must remain a regular file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = join(directory, `.${basename(this.file)}.${randomBytes(12).toString('hex')}.tmp`)
    try {
      const encoded = `${JSON.stringify(validated)}\n`
      await writeFile(temporary, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      await rename(temporary, this.file)
      await restrictPrivateFile(this.file)
      // Mirror the committed snapshot. Pairing data is the one thing a restart
      // must never lose, so a corrupted primary can always fall back to it.
      // A failed mirror must not turn a committed save into a reported failure.
      try {
        await writeFile(`${this.file}.bak`, encoded, { encoding: 'utf8', flag: 'w', mode: 0o600 })
        await restrictPrivateFile(`${this.file}.bak`)
      } catch { /* keep the committed primary; the next save retries the mirror */ }
    } catch (error) {
      try {
        await rm(temporary, { force: true })
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'device state write and temporary cleanup both failed')
      }
      throw error
    }
  }
}

/**
 * Union of the LAN and remote pairing stores.
 *
 * Paired phones used to be written to either `devices.json` (LAN) or
 * `remote/devices.json` (FRP/tunnel), so a phone paired on Wi-Fi was rejected
 * by remote gateways and vice-versa. The Host P2P gateway must accept every
 * pairing the desktop has ever issued; it loads the union and mirrors saves
 * back to both files so LAN, FRP and P2P all see the same device set.
 */
export class UnionDeviceStore implements DeviceStore {
  constructor(private readonly stores: readonly DeviceStore[], private readonly maximumDevices = 256) {}

  async load(): Promise<DeviceSnapshot> {
    const snapshots = await Promise.all(this.stores.map(store => store.load().catch(() => undefined)))
    const byId = new Map<string, StoredDevice>()
    const digests = new Set<string>()
    for (const snapshot of snapshots) {
      if (snapshot === undefined) continue
      for (const device of snapshot.devices) {
        if (device.revokedAt !== undefined) continue
        const existing = byId.get(device.id)
        if (existing !== undefined) {
          // Prefer the freshest row; renewal updates lastSeenAt/expiresAt.
          if (device.lastSeenAt > existing.lastSeenAt) {
            digests.delete(existing.tokenDigest)
            byId.set(device.id, device)
            digests.add(device.tokenDigest)
          }
          continue
        }
        if (digests.has(device.tokenDigest)) continue
        if (byId.size >= this.maximumDevices) continue
        byId.set(device.id, device)
        digests.add(device.tokenDigest)
      }
    }
    return Object.freeze({ version: 2 as const, devices: Object.freeze([...byId.values()]) })
  }

  async save(snapshot: DeviceSnapshot): Promise<void> {
    const validated = parseDeviceSnapshot(snapshot, this.maximumDevices)
    const results = await Promise.allSettled(this.stores.map(store => store.save(validated)))
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined
    if (rejected !== undefined) throw rejected.reason
  }
}

/** In-memory store useful for embedding and deterministic tests. */
export class MemoryDeviceStore implements DeviceStore {
  private snapshot: DeviceSnapshot

  constructor(initial: DeviceSnapshot = { version: 1, devices: [] }) {
    this.snapshot = parseDeviceSnapshot(initial)
  }

  async load(): Promise<DeviceSnapshot> {
    return structuredClone(this.snapshot)
  }

  async save(snapshot: DeviceSnapshot): Promise<void> {
    this.snapshot = structuredClone(snapshotForSave(snapshot))
  }

  /** Return a defensive copy for assertions or administrative export. */
  inspect(): DeviceSnapshot {
    return structuredClone(this.snapshot)
  }
}
