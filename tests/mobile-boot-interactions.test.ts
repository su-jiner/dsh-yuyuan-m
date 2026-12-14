import { describe, expect, it } from 'vitest'
import { rewriteMobileIndex } from '../src/gateway.js'

const modules = [
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-plan',
  '@deepseek-ai/dsh-client-ui-goal',
  '@deepseek-ai/dsh-client-ui-user-questions',
  '@deepseek-ai/dsh-client-ui-approval',
]

function bootIndex(): string {
  const entries = modules.map((id, index) => ({
    id,
    url: `/plugins/${id.split('/').at(-1)}/client.js`,
    rev: `rev-${String(index)}`,
    ...(id.endsWith('client-ui-layout')
      ? { inject: ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-client-ui-theme'] }
      : {}),
  }))
  const manifest = {
    rev: 'manifest-1',
    entries,
    batches: [{ phase: 'application', url: '/plugins/boot/application.js', rev: 'batch-1', entries: modules }],
  }
  return `<!doctype html><html><head><script>window.__DSH_BOOT__ = ${JSON.stringify(manifest)}</script></head><body><div id="root"></div></body></html>`
}

describe('mobile boot rewrite', () => {
  it('keeps every interaction module while replacing only the layout bundle', () => {
    const rewritten = rewriteMobileIndex(bootIndex())
    for (const id of modules) expect(rewritten).toContain(id)
    expect(rewritten).toContain('/mobile-access/mobile-layout.js')
    expect(rewritten).not.toContain('/plugins/dsh-client-ui-layout/client.js')
    expect(rewritten).toContain('dsh-client-ui-plan')
    expect(rewritten).toContain('dsh-client-ui-goal')
    expect(rewritten).toContain('dsh-client-ui-approval')
  })
})
