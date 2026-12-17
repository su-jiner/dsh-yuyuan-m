// 插件状态目录在版本升级时的迁移。

import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** Pre-0.1 state directory created by the `dsh-mobile-apple` package. */
export const LEGACY_STATE_DIRECTORY = 'mobile-access-apple'

/** Written after a successful copy so diagnostics can explain where the data came from. */
export const STATE_MIGRATION_MARKER = 'state-migration.json'

export interface StateMigrationResult {
  /** True only when this run copied the legacy directory into the new one. */
  readonly migrated: boolean
  /** Absolute path of the legacy directory when it existed. */
  readonly from?: string
  /** Why nothing was copied. Absent when `migrated` is true. */
  readonly skipped?: 'no-legacy' | 'target-present' | 'same-directory'
}

async function directoryHasEntries(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0
  } catch {
    return false
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * `setup.json` stores absolute certificate paths. After a directory copy they
 * still point at the legacy folder, which keeps working only until that folder
 * is cleaned up; rewrite them to the new home so the CA and TLS leaf survive
 * independently of the old directory.
 */
export async function rewriteLegacySetupPaths(stateDirectory: string, legacyDirectory: string): Promise<boolean> {
  const target = resolve(stateDirectory)
  const legacy = resolve(legacyDirectory)
  const setupFile = join(target, 'setup.json')
  let raw: string
  try {
    raw = await readFile(setupFile, 'utf8')
  } catch {
    return false
  }
  if (!raw.includes(legacy)) return false
  const rewritten = raw.split(legacy).join(target)
  try {
    JSON.parse(rewritten)
  } catch {
    return false
  }
  await writeFile(setupFile, rewritten, 'utf8')
  return true
}

/**
 * Copy the legacy `~/.dsh/mobile-access-apple` directory into the renamed
 * `~/.dsh/yuyuan-host` location once, before any file in it is read.
 *
 * Paired devices, certificates and saved remote-access settings all live in
 * that directory, so a rename without this step would silently unpair every
 * phone. The copy never deletes the source: a failed upgrade can always roll
 * back to the previous package version with its state intact.
 */
export async function migrateLegacyStateDirectory(
  stateDirectory: string,
  legacyName: string = LEGACY_STATE_DIRECTORY,
): Promise<StateMigrationResult> {
  const target = resolve(stateDirectory)
  const legacy = join(dirname(target), legacyName)
  if (resolve(legacy) === target) return { migrated: false, skipped: 'same-directory' }
  if (!await isDirectory(legacy)) return { migrated: false, skipped: 'no-legacy' }
  // Never merge into a directory that already holds the new package's state;
  // a second launch must be a no-op rather than an overwrite of live data.
  if (await directoryHasEntries(target)) {
    // An earlier launch may have copied files but died before rewriting the
    // certificate paths; finish that step without touching device records.
    await rewriteLegacySetupPaths(target, legacy)
    return { migrated: false, from: legacy, skipped: 'target-present' }
  }

  await mkdir(dirname(target), { recursive: true })
  await cp(legacy, target, {
    recursive: true,
    force: false,
    errorOnExist: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  })
  await rewriteLegacySetupPaths(target, legacy)
  await writeFile(
    join(target, STATE_MIGRATION_MARKER),
    `${JSON.stringify({ from: legacy, migratedAt: new Date().toISOString(), package: 'yuyuan-host' }, null, 2)}\n`,
    'utf8',
  )
  return { migrated: true, from: legacy }
}
