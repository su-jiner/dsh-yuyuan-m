import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')

describe('control panel visibility', () => {
  it('keeps the hidden attribute authoritative over the layout display rule', () => {
    // The panel is a flex container, so its class rule outranks the user
    // agent's [hidden]{display:none}. Without an explicit guard the panel is
    // visible on first paint and the close button cannot hide it.
    expect(source).toMatch(/\.dsh-mobile-control__panel\s*\{[^}]*display\s*:\s*flex/iu)
    expect(source).toMatch(/#dsh-mobile-control-panel\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*\}/iu)
  })

  it('starts closed and closes through the hidden attribute', () => {
    expect(source).toMatch(/panel\.hidden\s*=\s*true/u)
    expect(source).toMatch(/panel\.hidden\s*=\s*!open/u)
  })
})