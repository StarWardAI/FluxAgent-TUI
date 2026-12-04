/**
 * Crisp geometric Unicode block emblem for FluxAgent (`apps/desktop/build/brand/mark-transparent.png`).
 * Uses pure Unicode Block Elements (`U+2580..U+259F`) — never Braille dots — so every
 * terminal font renders sharp, gap-free diagonal planes.
 */

export interface BrandMark {
  readonly width: number
  readonly height: number
  readonly rows: readonly string[]
}

export type BrandMarkVariant = 'compact' | 'tight'

export const FLUX_MARK_COMPACT: BrandMark = Object.freeze({
  width: 8,
  height: 3,
  rows: Object.freeze([
    ' ▗▄▄▄▄▀ ',
    ' ▐▛▀▗▟▌ ',
    '▗▞▘ ▀▀▘ ',
  ]),
})

export const FLUX_MARK_TIGHT: BrandMark = Object.freeze({
  width: 6,
  height: 2,
  rows: Object.freeze([
    '▗▄▄▄▀ ',
    '▞▀ ▀▀▘',
  ]),
})

export interface BrandMarkOptions {
  variant?: BrandMarkVariant
  maxColumns?: number
  maxRows?: number
}

const MARKS: Readonly<Record<BrandMarkVariant, BrandMark>> = Object.freeze({
  compact: FLUX_MARK_COMPACT,
  tight: FLUX_MARK_TIGHT,
})

const EMPTY: readonly string[] = Object.freeze([])

export function brandMark(options: BrandMarkOptions = {}): readonly string[] {
  const mark = MARKS[options.variant ?? 'compact']
  const columns = options.maxColumns ?? Infinity
  const rows = options.maxRows ?? Infinity
  if (Number.isNaN(columns) || Number.isNaN(rows) || columns < mark.width || rows < mark.height) return EMPTY
  return mark.rows
}
