import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonDeviceStore } from '../src/storage.js'

const directories: string[] = []

async function storeFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'metasteer-device-store-'))
  directories.push(directory)
  return join(directory, 'devices.json')
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('device store durability', () => {
  it('recovers the previous snapshot when the primary file is corrupted', async () => {
    const file = await storeFile()
    const store = new JsonDeviceStore(file)
    await store.save({ version: 2, devices: [] })
    await store.save({
      version: 2,
      devices: [{
        id: 'd1'.repeat(16),
        label: 'Phone',
        platform: 'ios',
        tokenDigest: '0'.repeat(64),
        createdAt: 1,
        lastSeenAt: 2,
        expiresAt: 3,
      }] as never,
    })

    await writeFile(file, '{not json', 'utf8')
    const recovered = await store.load()
    expect(recovered.devices.map(device => device.id)).toEqual(['d1'.repeat(16)])
    // The good snapshot is written back, so the next load no longer depends on the backup.
    expect(JSON.parse(await readFile(file, 'utf8')).devices).toHaveLength(1)
  })

  it('keeps the paired device across a host restart', async () => {
    const file = await storeFile()
    await new JsonDeviceStore(file).save({
      version: 2,
      devices: [{
        id: 'd2'.repeat(16),
        label: 'Phone',
        platform: 'ios',
        tokenDigest: '1'.repeat(64),
        createdAt: 10,
        lastSeenAt: 20,
        expiresAt: 30,
      }] as never,
    })

    // A fresh process opens the same state file: this is what every plugin start does.
    const reloaded = await new JsonDeviceStore(file).load()
    expect(reloaded.devices.map(device => device.id)).toEqual(['d2'.repeat(16)])
  })

  it('still starts from an empty snapshot when neither file exists', async () => {
    const store = new JsonDeviceStore(await storeFile())
    await expect(store.load()).resolves.toEqual({ version: 1, devices: [] })
  })
})