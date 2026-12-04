import { describe, expect, it } from 'vitest'
import { displayWidth } from '../terminal/index.js'
import { brandMark, FLUX_MARK_COMPACT, FLUX_MARK_TIGHT, type BrandMarkVariant } from './brandMark.js'

const variants = [
  ['compact', FLUX_MARK_COMPACT],
  ['tight', FLUX_MARK_TIGHT],
] as const

describe('FluxAgent geometric block brand emblem', () => {
  it.each(variants)('uses crisp Unicode block elements and exact cell widths for %s', (variant, mark) => {
    const rows = brandMark({ variant })
    expect(rows).toBe(mark.rows)
    expect(brandMark({ variant })).toBe(rows)
    expect(rows).toHaveLength(mark.height)
    expect(rows.every(row => displayWidth(row) === mark.width)).toBe(true)
    expect(Object.isFrozen(mark) && Object.isFrozen(rows)).toBe(true)
    // Pure block elements + space; zero blurry Braille dots.
    expect(rows.join('')).toMatch(/^[ \u2580-\u259f]+$/u)
    expect(rows.join('')).not.toMatch(/[\u2800-\u28ff]/u)
  })

  it.each(variants)('omits %s emblem cleanly when bounds cannot fit whole geometry', (variant, mark) => {
    expect(brandMark({ variant, maxColumns: mark.width - 1, maxRows: mark.height })).toEqual([])
    expect(brandMark({ variant, maxColumns: mark.width, maxRows: mark.height - 1 })).toEqual([])
    expect(brandMark({ variant, maxColumns: mark.width, maxRows: mark.height })).toBe(mark.rows)
  })

  it('returns empty array for invalid bounds', () => {
    for (const variant of ['compact', 'tight'] satisfies BrandMarkVariant[]) {
      for (const limit of [0, -1, Number.NaN]) {
        expect(brandMark({ variant, maxColumns: limit })).toEqual([])
        expect(brandMark({ variant, maxRows: limit })).toEqual([])
      }
    }
  })
})
