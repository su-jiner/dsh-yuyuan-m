// 配对二维码的样式与 SVG 生成。

import * as QRCode from 'qrcode'

export type StyledQrStyle = 'plain' | 'anime' | 'manga'

/** Ink placeholder replaced by the desktop panel with its light theme colour. */
const QR_INK = '#eef7f0'
const MARGIN = 1

function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.min(r, w / 2, h / 2)
  return [
    `M${x + radius} ${y}`,
    `H${x + w - radius}`,
    `A${radius} ${radius} 0 0 1 ${x + w} ${y + radius}`,
    `V${y + h - radius}`,
    `A${radius} ${radius} 0 0 1 ${x + w - radius} ${y + h}`,
    `H${x + radius}`,
    `A${radius} ${radius} 0 0 1 ${x} ${y + h - radius}`,
    `V${y + radius}`,
    `A${radius} ${radius} 0 0 1 ${x + radius} ${y}`,
    'Z',
  ].join('')
}

function bevelRect(x: number, y: number, w: number, h: number, bevel: number): string {
  const b = Math.min(bevel, w / 2, h / 2)
  return `M${x + b} ${y}H${x + w - b}L${x + w} ${y + b}V${y + h - b}L${x + w - b} ${y + h}H${x + b}L${x} ${y + h - b}V${y + b}Z`
}

function finderRing(x: number, y: number, style: StyledQrStyle): string {
  if (style === 'plain') return `${`M${x} ${y}h7v7h-7z`}${`M${x + 1} ${y + 1}v5h5v-5z`}`
  if (style === 'anime') return `${roundedRect(x, y, 7, 7, 2.2)}${roundedRect(x + 1, y + 1, 5, 5, 1.5)}`
  return `${bevelRect(x, y, 7, 7, 1.4)}${bevelRect(x + 1, y + 1, 5, 5, 1)}`
}

function finderCenter(x: number, y: number, style: StyledQrStyle): string {
  if (style === 'anime') return `<circle cx="${x + 3.5}" cy="${y + 3.5}" r="1.5"/>`
  if (style === 'manga') return `<path d="M${x + 3.5} ${y + 2}L${x + 5} ${y + 3.5}L${x + 3.5} ${y + 5}L${x + 2} ${y + 3.5}Z"/>`
  return `<rect x="${x + 2}" y="${y + 2}" width="3" height="3"/>`
}

function dataModule(x: number, y: number, style: StyledQrStyle): string {
  if (style === 'anime') return `<circle cx="${x + 0.5}" cy="${y + 0.5}" r="0.46"/>`
  if (style === 'manga') return `<path d="M${x + 0.5} ${y}L${x + 1} ${y + 0.5}L${x + 0.5} ${y + 1}L${x} ${y + 0.5}Z"/>`
  return `<rect x="${x}" y="${y}" width="1" height="1"/>`
}

function insideFinder(row: number, col: number, size: number): boolean {
  return (row < 7 && col < 7)
    || (row < 7 && col >= size - 7)
    || (row >= size - 7 && col < 7)
}

/**
 * Render a QR in one of three deliberately different visual languages.
 *
 * The light modules are always omitted so the code floats on the panel with a
 * genuinely transparent background. Finder patterns keep the 1:1:3:1:1 ratio;
 * only their outline is rounded/bevelled, which keeps camera detection stable.
 */
export function renderStyledQrSvg(text: string, style: StyledQrStyle): string {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' })
  const size = qr.modules.size
  const modules: string[] = []
  const finders: string[] = []
  const offset = MARGIN
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (qr.modules.get(row, col) !== 1) continue
      const x = offset + col
      const y = offset + row
      if (insideFinder(row, col, size)) {
        // Each finder is painted once from its top-left corner.
        if ((row === 0 && col === 0) || (row === 0 && col === size - 7) || (row === size - 7 && col === 0)) {
          finders.push(`<path fill-rule="evenodd" d="${finderRing(x, y, style)}"/>`)
          finders.push(finderCenter(x, y, style))
        }
        continue
      }
      modules.push(dataModule(x, y, style))
    }
  }
  const dimension = size + MARGIN * 2
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dimension} ${dimension}" shape-rendering="geometricPrecision"><g fill="${QR_INK}">${modules.join('')}${finders.join('')}</g></svg>`
}

export function styledQrVariants(text: string): Record<StyledQrStyle, string> {
  return {
    plain: renderStyledQrSvg(text, 'plain'),
    anime: renderStyledQrSvg(text, 'anime'),
    manga: renderStyledQrSvg(text, 'manga'),
  }
}