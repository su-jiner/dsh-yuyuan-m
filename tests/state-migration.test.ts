import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyStateDirectory, rewriteLegacySetupPaths, STATE_MIGRATION_MARKER } from '../src/state-migration.js'

const roots: string[] = []

async function sandbox(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'yuyuan-host-state-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('legacy state directory migration', () => {
  it('copies paired devices and certificates into the renamed directory', async () => {
    const root = await sandbox()
    const legacy = join(root, 'mobile-access-apple')
    await mkdir(join(legacy, 'certs'), { recursive: true })
    await writeFile(join(legacy, 'devices.json'), JSON.stringify({ version: 2, devices: [{ id: 'a' }] }))
    await writeFile(join(legacy, 'setup.json'), '{"listenPort":3443}')
    await writeFile(join(legacy, 'certs', 'ca.pem'), 'PEM')

    const result = await migrateLegacyStateDirectory(join(root, 'yuyuan-host'))
    expect(result.migrated).toBe(true)
    expect(await readFile(join(root, 'yuyuan-host', 'devices.json'), 'utf8')).toContain('"version":2')
    expect(await readFile(join(root, 'yuyuan-host', 'setup.json'), 'utf8')).toContain('3443')
    expect(await readFile(join(root, 'yuyuan-host', 'certs', 'ca.pem'), 'utf8')).toBe('PEM')
    const marker = JSON.parse(await readFile(join(root, 'yuyuan-host', STATE_MIGRATION_MARKER), 'utf8')) as Record<string, string>
    expect(marker.from).toBe(legacy)
    expect(marker.package).toBe('yuyuan-host')
    // The source stays untouched so a rollback keeps working.
    expect(await readFile(join(legacy, 'devices.json'), 'utf8')).toContain('"version":2')
  })

  it('rewrites absolute certificate paths from the legacy directory', async () => {
    const root = await sandbox()
    const legacy = join(root, 'mobile-access-apple')
    await mkdir(join(legacy, 'tls'), { recursive: true })
    await writeFile(join(legacy, 'tls', 'ca.pem'), 'PEM')
    await writeFile(join(legacy, 'setup.json'), JSON.stringify({
      version: 2,
      tls: { mode: 'managed', caCertFile: join(legacy, 'tls', 'ca.pem') },
    }, null, 2))

    await migrateLegacyStateDirectory(join(root, 'yuyuan-host'))
    const setup = JSON.parse(await readFile(join(root, 'yuyuan-host', 'setup.json'), 'utf8')) as { tls: { caCertFile: string } }
    expect(setup.tls.caCertFile).toBe(join(root, 'yuyuan-host', 'tls', 'ca.pem'))
  })

  it('finishes a half-done migration without touching live device records', async () => {
    const root = await sandbox()
    const legacy = join(root, 'mobile-access-apple')
    await mkdir(join(root, 'yuyuan-host'), { recursive: true })
    await writeFile(join(root, 'yuyuan-host', 'setup.json'), JSON.stringify({ tls: { caCertFile: join(legacy, 'tls', 'ca.pem') } }))
    await writeFile(join(root, 'yuyuan-host', 'devices.json'), '{"version":2,"devices":[{"id":"live"}]}')
    expect(await rewriteLegacySetupPaths(join(root, 'yuyuan-host'), legacy)).toBe(true)
    expect(await readFile(join(root, 'yuyuan-host', 'devices.json'), 'utf8')).toContain('"id":"live"')
    expect(await readFile(join(root, 'yuyuan-host', 'setup.json'), 'utf8')).toContain(join(root, 'yuyuan-host', 'tls', 'ca.pem'))
  })

  it('never overwrites state that the new package already wrote', async () => {
    const root = await sandbox()
    await mkdir(join(root, 'mobile-access-apple'), { recursive: true })
    await writeFile(join(root, 'mobile-access-apple', 'devices.json'), '{"version":2,"devices":[{"id":"old"}]}')
    await mkdir(join(root, 'yuyuan-host'), { recursive: true })
    await writeFile(join(root, 'yuyuan-host', 'devices.json'), '{"version":2,"devices":[{"id":"new"}]}')

    const result = await migrateLegacyStateDirectory(join(root, 'yuyuan-host'))
    expect(result.migrated).toBe(false)
    expect(result.skipped).toBe('target-present')
    expect(await readFile(join(root, 'yuyuan-host', 'devices.json'), 'utf8')).toContain('"id":"new"')
  })

  it('is a no-op on a clean install without the legacy directory', async () => {
    const root = await sandbox()
    const result = await migrateLegacyStateDirectory(join(root, 'yuyuan-host'))
    expect(result.migrated).toBe(false)
    expect(result.skipped).toBe('no-legacy')
  })

  it('runs only once across repeated startups', async () => {
    const root = await sandbox()
    await mkdir(join(root, 'mobile-access-apple'), { recursive: true })
    await writeFile(join(root, 'mobile-access-apple', 'devices.json'), '{"version":2,"devices":[]}')
    const target = join(root, 'yuyuan-host')

    expect((await migrateLegacyStateDirectory(target)).migrated).toBe(true)
    await writeFile(join(target, 'devices.json'), '{"version":2,"devices":[{"id":"fresh"}]}')
    expect((await migrateLegacyStateDirectory(target)).migrated).toBe(false)
    expect(await readFile(join(target, 'devices.json'), 'utf8')).toContain('"id":"fresh"')
  })
})
