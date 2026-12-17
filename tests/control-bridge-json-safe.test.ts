import { describe, expect, it } from 'vitest'
import { transformSync } from 'esbuild'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { harnessJsonSafe } from '../src/control-bridge.js'

/**
 * harnessJsonSafe 的语义等价 oracle、敏感性反例与相对性能守卫。
 *
 * 基线实现（优化前）逐字保留在本文件中作为参照；生产实现是单次遍历版本。
 * 二者对任意输入的 JSON 化结果（含键顺序）必须一致。
 */

function baselineJsonSafe(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (Array.isArray(value)) {
    return value.map(item => baselineJsonSafe(item, depth + 1)).filter(item => item !== undefined)
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = baselineJsonSafe(item, depth + 1)
      if (next !== undefined) out[key] = next
    }
    return out
  }
  return String(value)
}

class SampleClass {
  a = 1
  b = 'text'
  hidden = undefined
}

function oracleValues(): Array<{ name: string; value: unknown }> {
  const holey: unknown[] = []
  holey[2] = 'x'
  const inherited = Object.create({ inherited: 'must-not-appear' })
  inherited.own = 'kept'
  const deep = (): Record<string, unknown> => ({ level: 'deep', nested: { a: 1 } })
  let chain: unknown = 'leaf'
  for (let i = 0; i < 10; i++) chain = { next: chain }
  const withUndefined = { a: 1, b: undefined, c: null, d: false, e: 0, f: '' }
  const symbolKeyed: Record<PropertyKey, unknown> = { visible: 1 }
  symbolKeyed[Symbol('hidden')] = 'secret'

  return [
    { name: 'null', value: null },
    { name: 'string', value: 'hello' },
    { name: 'boolean', value: true },
    { name: 'finite-number', value: 42.5 },
    { name: 'negative-zero', value: -0 },
    { name: 'NaN', value: Number.NaN },
    { name: 'Infinity', value: Number.POSITIVE_INFINITY },
    { name: 'bigint', value: 12345678901234567890n },
    { name: 'undefined', value: undefined },
    { name: 'function', value: () => 1 },
    { name: 'symbol', value: Symbol('s') },
    { name: 'array-basic', value: [1, 'two', null, true] },
    { name: 'array-with-undefined-skipped', value: [1, undefined, 2, undefined, 3] },
    { name: 'array-with-fn-symbol-skipped', value: [1, () => 2, Symbol('t'), 'keep'] },
    { name: 'array-sparse-holes', value: holey },
    { name: 'array-nested', value: [[1, undefined], [2, [3, undefined, 4]]] },
    { name: 'object-basic', value: { b: 1, a: 2, c: 'three' } },
    { name: 'object-undefined-dropped', value: withUndefined },
    { name: 'object-nested', value: { outer: { inner: { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, ok: 1 } } } },
    { name: 'object-numeric-keys-order', value: { 2: 'two', 1: 'one', z: 'z', a: 'a', 10: 'ten' } },
    { name: 'object-inherited-ignored', value: inherited },
    { name: 'object-symbol-keys-ignored', value: symbolKeyed },
    { name: 'class-instance', value: new SampleClass() },
    { name: 'date-empty-object', value: new Date('2026-12-17T00:00:00Z') },
    { name: 'regexp-empty-object', value: /abc/u },
    { name: 'map-empty-object', value: new Map([['a', 1]]) },
    { name: 'string-object', value: Object('ab') },
    { name: 'depth-limit-8', value: chain },
    { name: 'deep-json-schema', value: { type: 'object', properties: { a: { type: 'array', items: { type: 'object', properties: { b: { type: 'string' } } } } } } },
  ]
}

function runOracle(candidate: (value: unknown, depth?: number) => unknown): string | null {
  for (const item of oracleValues()) {
    const want = baselineJsonSafe(item.value)
    const got = candidate(item.value)
    if (!isDeepStrictEqual(got, want)) {
      return `${item.name}: deep value differs: want=${String(JSON.stringify(want))} got=${String(JSON.stringify(got))}`
    }
    let wantJson: string
    let gotJson: string
    try { wantJson = JSON.stringify(want) } catch (error) { return `${item.name}: baseline stringify failed: ${String(error)}` }
    try { gotJson = JSON.stringify(got) } catch (error) { return `${item.name}: candidate stringify failed: ${String(error)}` }
    if (wantJson !== gotJson) return `${item.name}: key order differs: want=${wantJson} got=${gotJson}`
  }
  return null
}

describe('harnessJsonSafe semantic oracle', () => {
  it('candidate matches baseline on the full matrix', () => {
    expect(runOracle(harnessJsonSafe)).toBeNull()
  })

  it('rejects semantic mutants (sensitivity)', () => {
    const mutants: Array<{ name: string; fn: (value: unknown, depth?: number) => unknown }> = [
      {
        name: 'keeps-inherited-properties',
        fn: (value, depth = 0) => {
          if (depth > 8) return undefined
          if (value === null || typeof value !== 'object') return baselineJsonSafe(value, depth)
          const out: Record<string, unknown> = {}
          for (const key in value as Record<string, unknown>) {
            const next = (mutants[0]!.fn as any)((value as Record<string, unknown>)[key], depth + 1)
            if (next !== undefined) out[key] = next
          }
          return out
        },
      },
      {
        name: 'keeps-undefined-in-arrays',
        fn: (value, depth = 0) => {
          if (Array.isArray(value)) return value.map(item => baselineJsonSafe(item, depth + 1))
          return baselineJsonSafe(value, depth)
        },
      },
      {
        name: 'depth-limit-off-by-one',
        fn: (value, depth = 0) => {
          if (depth > 9) return undefined
          if (value === null || typeof value !== 'object') return baselineJsonSafe(value, depth)
          if (Array.isArray(value)) return value.map(item => (mutants[2]!.fn as any)(item, depth + 1)).filter(item => item !== undefined)
          const out: Record<string, unknown> = {}
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            const next = (mutants[2]!.fn as any)(item, depth + 1)
            if (next !== undefined) out[key] = next
          }
          return out
        },
      },
      {
        name: 'does-not-normalize-non-finite-numbers',
        fn: (value, depth = 0) => {
          if (typeof value === 'number') return value
          return baselineJsonSafe(value, depth)
        },
      },
    ]
    for (const mutant of mutants) {
      expect(runOracle(mutant.fn), `mutant ${mutant.name} must be rejected`).not.toBeNull()
    }
  })
})

describe('harnessJsonSafe performance guard', () => {
  it('single-pass candidate stays faster than the legacy two-pass baseline', () => {
    // 代表性工具参数 schema：约 40 个字段、两层嵌套，放大到足以盖过进程调度抖动。
    const schema = {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [
        `field_${i}`,
        {
          type: i % 3 === 0 ? 'object' : i % 3 === 1 ? 'array' : 'string',
          description: `description for field_${i} with some realistic text content `.repeat(4),
          ...(i % 3 === 0 ? { properties: { inner: { type: 'string' }, n: { type: 'number', minimum: 0 } } } : {}),
          ...(i % 3 === 1 ? { items: { type: 'string' } } : {}),
        },
      ])),
      additionalProperties: false,
    }

    // 在同一 realm 内编译源码中的单次遍历实现，避免 Vite SSR 模块加载器在微基准中引入额外差异。
    const source = readFileSync(new URL('../src/control-bridge.ts', import.meta.url), 'utf8')
    const start = source.indexOf('export function harnessJsonSafe')
    const end = source.indexOf('\nfunction harnessToolDefinitions', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const candidateSource = transformSync(source.slice(start, end).replace(/^export /, ''), { loader: 'ts' }).code
    const candidateJsonSafe = new Function(`${candidateSource}; return harnessJsonSafe`)() as (value: unknown, depth?: number) => unknown
    const measure = (fn: () => unknown): number => {
      const start = performance.now()
      for (let i = 0; i < 400; i++) fn()
      return (performance.now() - start) / 400
    }

    // 预热 JIT。
    for (let i = 0; i < 300; i++) {
      baselineJsonSafe(schema)
      candidateJsonSafe(schema)
    }

    // 交替测量候选与基线，消除单项计时期间的后台负载漂移。
    const ratios: number[] = []
    for (let round = 0; round < 11; round++) {
      const candidateFirst = round % 2 === 0
      const first = candidateFirst ? measure(() => candidateJsonSafe(schema)) : measure(() => baselineJsonSafe(schema))
      const second = candidateFirst ? measure(() => baselineJsonSafe(schema)) : measure(() => candidateJsonSafe(schema))
      const candidate = candidateFirst ? first : second
      const base = candidateFirst ? second : first
      ratios.push(candidate / base)
    }
    ratios.sort((a, b) => a - b)
    const medianRatio = ratios[Math.floor(ratios.length / 2)]!
    // 相对守卫：中位配对比值要求候选稳定快于同进程基线实现。
    expect(medianRatio).toBeLessThan(0.9)
  })
})