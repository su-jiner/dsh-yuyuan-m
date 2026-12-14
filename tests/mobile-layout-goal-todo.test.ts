import { describe, expect, it } from 'vitest'
import { MOBILE_LAYOUT_STYLES } from '../src/mobile-layout.js'

describe('goal and todo mobile layout', () => {
  it('wraps goal objective and keeps 44px actions at the 600px breakpoint', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('[data-goal-bar]')
    expect(MOBILE_LAYOUT_STYLES).toContain('[data-goal-bar] [class*="_objective"]')
    expect(MOBILE_LAYOUT_STYLES).toContain('[data-goal-bar] button{min-width:44px;min-height:44px')
  })

  it('bounds the todo panel and makes its body scroll independently', () => {
    expect(MOBILE_LAYOUT_STYLES).toContain('[data-testid="todo-panel"]')
    expect(MOBILE_LAYOUT_STYLES).toContain('max-height:calc(min(38dvh,300px) - 44px)')
  })
})
