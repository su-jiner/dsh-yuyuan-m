import { describe, expect, it } from 'vitest'

import { renderStyledQrSvg, styledQrVariants } from '../src/qr-style.js'

const payload = 'https://192.168.1.7:6666/mobile-access/pair#token=test&key=yuyuan2.test'

describe('styled pairing QR', () => {
  it('renders three visually distinct, transparent SVGs', () => {
    const variants = styledQrVariants(payload)
    expect(Object.keys(variants)).toEqual(['plain', 'anime', 'manga'])
    expect(variants.plain).toContain('<rect')
    expect(variants.anime).toContain('<circle')
    expect(variants.manga).toContain('L')
    for (const svg of Object.values(variants)) {
      expect(svg).toContain('fill="#eef7f0"')
      expect(svg).not.toMatch(/fill="#fff/iu)
      expect(svg).not.toContain('fill="white"')
    }
  })

  it('keeps the finder pattern ratio in every style', () => {
    for (const style of ['plain', 'anime', 'manga'] as const) {
      const svg = renderStyledQrSvg(payload, style)
      // Three finder rings + three 3-module centres, regardless of decoration.
      expect(svg.match(/fill-rule="evenodd"/gu)?.length).toBe(3)
    }
  })
})