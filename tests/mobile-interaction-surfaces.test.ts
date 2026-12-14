import { describe, expect, it } from 'vitest'
import { hasPendingInputQuestion, pendingInputQuestionKey } from '../src/task-notify.js'

function rootWith(card: { attributes: Record<string, string> } | undefined): ParentNode {
  const node = card === undefined
    ? null
    : { getAttribute: (name: string) => card.attributes[name] ?? null }
  return {
    querySelector: (selector: string) => {
      if (node === null) return null
      const names = [...selector.matchAll(/\[([^\]]+)\]/gu)].map(match => match[1]!)
      return names.some(name => card?.attributes[name] !== undefined) ? node : null
    },
  } as unknown as ParentNode
}

describe('pending input surfaces', () => {
  it('counts plan review, question and tool approval takeover cards', () => {
    expect(hasPendingInputQuestion(rootWith({ attributes: { 'data-plan-review-key': 'p1' } }))).toBe(true)
    expect(hasPendingInputQuestion(rootWith({ attributes: { 'data-question-key': 'q1' } }))).toBe(true)
    expect(hasPendingInputQuestion(rootWith({ attributes: { 'data-approval-key': 'a1' } }))).toBe(true)
    expect(hasPendingInputQuestion(rootWith(undefined))).toBe(false)
  })

  it('uses the approval key so waiting tool calls are not notified twice', () => {
    expect(pendingInputQuestionKey(rootWith({ attributes: { 'data-approval-key': 'a1' } }))).toBe('a1')
    expect(pendingInputQuestionKey(rootWith({ attributes: { 'data-plan-review-key': 'p1' } }))).toBe('p1')
    expect(pendingInputQuestionKey(rootWith(undefined))).toBeUndefined()
  })
})
