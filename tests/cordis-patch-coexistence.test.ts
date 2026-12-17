import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const patchPath = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

type JsExpr = { __jsExpr: string }

const jsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (value: string): JsExpr => ({ __jsExpr: value }),
})

const patchSchema = yaml.DEFAULT_SCHEMA.extend([jsType])

function loadPatch(text: string): unknown[] {
  return yaml.load(text, { schema: patchSchema }) as unknown[]
}

describe('cordis.patch.yml coexistence with stock DSH', () => {
  it('only appends the dsh-yuyuan-m entry and never disables stock entries', async () => {
    const entries = loadPatch(await readFile(patchPath, 'utf8'))

    expect(entries).toHaveLength(1)
    const patch = entries[0] as Record<string, unknown>
    expect(Object.keys(patch)).toEqual(['insert'])

    const inserted = patch.insert as Array<Record<string, unknown>>
    expect(inserted.map(entry => entry.id)).toEqual(['dsh-yuyuan-m'])
    expect(inserted[0]?.name).toBe('dsh-yuyuan-m')
    expect(inserted[0]?.disabled).toBeUndefined()
  })

  it('does not replace or platform-gate any official directory picker entry', async () => {
    const entries = loadPatch(await readFile(patchPath, 'utf8'))
    const serialized = JSON.stringify(entries)

    expect(serialized).not.toContain('dsh-host-directory-picker')
    expect(serialized).not.toContain('dsh-client-ui-directory-picker')

    const patch = entries[0] as { insert: Array<Record<string, unknown>> }
    for (const entry of patch.insert) {
      expect(entry).not.toHaveProperty('disabled')
    }
  })

  it('keeps the plugin config expressions intact', async () => {
    const entries = loadPatch(await readFile(patchPath, 'utf8'))
    const inserted = (entries[0] as { insert: Array<Record<string, unknown>> }).insert
    const config = inserted[0]?.config as Record<string, unknown>

    expect(config.stateFile).toEqual({ __jsExpr: "dshHomePath('yuyuan-host/devices.json')" })
    expect(config.setupFile).toEqual({ __jsExpr: "dshHomePath('yuyuan-host/setup.json')" })
    expect(config.controlFile).toEqual({ __jsExpr: "dshHomePath('yuyuan-host/control.json')" })
    expect(config.customCssFile).toEqual({ __jsExpr: "dshHomePath('yuyuan-host/mobile.css')" })
    expect(config.customScriptFile).toEqual({ __jsExpr: "dshHomePath('yuyuan-host/mobile.js')" })
    expect(config.initiallyEnabled).toBe(true)
  })
})