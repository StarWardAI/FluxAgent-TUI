/* eslint-disable no-control-regex -- Terminal protocol parsing intentionally matches control bytes. */
import stringWidth from 'string-width'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const RESET = '\x1b[0m'
const OSC8_CLOSE = '\x1b]8;;\x07'
const SGR = /^\x1b\[[0-9;:]*m$/
const SGR_GLOBAL = /\x1b\[[0-9;:]*m/g
const SAFE_OSC8 = /^\x1b\]8;;(?:(?:https?|file):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)?\x07$/
const SAFE_OSC8_GLOBAL = /\x1b\]8;;(?:(?:https?|file):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)?\x07/g

function isZeroWidthToken(token: string): boolean {
  return SGR.test(token) || SAFE_OSC8.test(token)
}

function updateStyle(state: Map<string, string>, token: string): string {
  const parts = token.slice(2, -1).split(';')
  for (let index = 0; index < parts.length; index++) {
    const parameter = parts[index] || '0', code = Number(parameter.split(':')[0])
    if (!code) { state.clear(); continue }
    if (code === 22) { state.delete('1'); state.delete('2'); continue }
    const reset: Record<number, string[]> = { 23: ['3', '20'], 24: ['4'], 25: ['5'], 27: ['7'], 28: ['8'], 29: ['9'], 39: ['fg'], 49: ['bg'], 54: ['frame'], 55: ['53'], 59: ['under-color'] }
    if (reset[code]) { reset[code]!.forEach(key => state.delete(key)); continue }
    let key = String(code), value = parameter
    if (code >= 30 && code <= 37 || code >= 90 && code <= 97 || code === 38) key = 'fg'
    else if (code >= 40 && code <= 47 || code >= 100 && code <= 107 || code === 48) key = 'bg'
    else if (code === 58) key = 'under-color'
    else if (code === 51 || code === 52) key = 'frame'
    else if (code === 6) key = '5'
    else if (code === 21) { key = '4'; value = '4:2' }
    else if (code >= 10 && code <= 19) key = 'font'
    if ([38, 48, 58].includes(code) && !parameter.includes(':')) {
      const count = parts[index + 1] === '2' ? 4 : parts[index + 1] === '5' ? 2 : 0
      if (!count || index + count >= parts.length) continue
      value = parts.slice(index, index + count + 1).join(';'); index += count
    }
    if (code > 107) continue
    if (code === 10 || parameter === '4:0') state.delete(key)
    else state.set(key, value)
  }
  return state.size ? `\x1b[${[...state.values()].join(';')}m` : ''
}

/** Only SGR (and internal validated OSC-8 when `allowOsc8` is true) enters a framebuffer. */
function tokens(source: string, allowOsc8 = false): string[] {
  const result: string[] = []
  let plain = ''
  const flush = () => { for (const { segment } of segmenter.segment(plain)) result.push(segment); plain = '' }
  for (let index = 0; index < source.length;) {
    const code = source.charCodeAt(index)
    if (code === 0x1b || code === 0x9b || code === 0x9d) {
      flush()
      const rest = source.slice(index)
      const sequence = /^(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/.exec(rest)?.[0]
        || /^(?:\x1b\]|\x9d)[^\x07\x1b]*(?:\x07|\x1b\\|$)/.exec(rest)?.[0]
        || /^\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/.exec(rest)?.[0]
        || /^\x1b[ -/]*[@-~]/.exec(rest)?.[0]
      if (sequence) {
        if (SGR.test(sequence) || (allowOsc8 && SAFE_OSC8.test(sequence))) result.push(sequence)
        index += sequence.length
      } else {
        index++
        while (index < source.length && '[0123456789;:?'.includes(source[index]!)) index++
      }
      continue
    }
    if (code === 9) { flush(); result.push(' ', ' '); index++; continue }
    if (code === 10 || code === 13) { flush(); if (code === 10 || source.charCodeAt(index + 1) !== 10) result.push('\n'); index++; continue }
    if (code < 32 || code >= 0x7f && code < 0xa0) { index++; continue }
    const point = source.codePointAt(index)!
    plain += String.fromCodePoint(point)
    index += point > 0xffff ? 2 : 1
  }
  flush()
  return result
}

export function sanitizeText(text: string): string { return tokens(text, false).join('') }

export function stripAnsi(text: string): string {
  return tokens(text, true).join('').replace(SGR_GLOBAL, '').replace(SAFE_OSC8_GLOBAL, '')
}

export function splitGraphemes(text: string): string[] {
  return [...segmenter.segment(text)].map(item => item.segment)
}

export function displayWidth(text: string): number {
  return tokens(text, true).reduce((sum, token) => sum + (isZeroWidthToken(token) || token === '\n' ? 0 : stringWidth(token)), 0)
}

/** Graphemes remain whole, and styles + OSC-8 links are isolated at every physical row boundary. */
export function wrapAnsi(text: string, width: number): string[] {
  const limit = Math.max(0, Number.isFinite(width) ? Math.floor(width) : 0)
  if (!limit) return ['']
  const rows: string[] = []
  let row = '', occupied = 0, styles = '', activeLink = ''
  const style = new Map<string, string>()
  const emit = () => {
    rows.push(row + (activeLink ? OSC8_CLOSE : '') + (styles ? RESET : ''))
    row = activeLink + styles
    occupied = 0
  }
  for (const token of tokens(text, true)) {
    if (SGR.test(token)) {
      styles = updateStyle(style, token)
      row += token
      continue
    }
    if (SAFE_OSC8.test(token)) {
      activeLink = token === OSC8_CLOSE ? '' : token
      row += token
      continue
    }
    if (token === '\n') { emit(); continue }
    const cells = stringWidth(token)
    if (cells > limit) { if (occupied) emit(); row += '\uFFFD'; occupied++; continue }
    if (occupied + cells > limit) emit()
    row += token
    occupied += cells
  }
  rows.push(row + (activeLink ? OSC8_CLOSE : '') + (styles ? RESET : ''))
  return rows
}

export function truncateAnsi(text: string, width: number, ellipsis = ''): string {
  const limit = Math.max(0, Number.isFinite(width) ? Math.floor(width) : 0)
  const all = tokens(text, true), newline = all.indexOf('\n')
  const first = all.slice(0, newline < 0 ? undefined : newline)
  if (!limit) return ''
  const total = first.reduce((sum, token) => sum + (isZeroWidthToken(token) ? 0 : stringWidth(token)), 0)
  const suffix = total > limit ? truncateAnsi(ellipsis, limit) : ''
  const available = limit - displayWidth(suffix)
  let result = '', occupied = 0, styled = false, linkOpen = false
  for (const token of first) {
    if (SGR.test(token)) { result += token; styled = true; continue }
    if (SAFE_OSC8.test(token)) { result += token; linkOpen = token !== OSC8_CLOSE; continue }
    const cells = stringWidth(token)
    if (occupied + cells > available) break
    result += token; occupied += cells
  }
  return result + (linkOpen ? OSC8_CLOSE : '') + (styled ? RESET : '') + suffix
}

/** Truncates or pads with spaces to an exact cell width. */
export function padEndAnsi(text: string, width: number, ellipsis = '…'): string {
  const limit = Math.max(0, Number.isFinite(width) ? Math.floor(width) : 0)
  if (!limit) return ''
  const fitted = truncateAnsi(text, limit, ellipsis)
  return fitted + ' '.repeat(Math.max(0, limit - displayWidth(fitted)))
}

/** Joins left and right cells on one row; drops right cleanly when gap < minGap. */
export function alignSides(left: string, right: string, width: number, minGap = 3): string {
  const limit = Math.max(0, Number.isFinite(width) ? Math.floor(width) : 0)
  if (!limit) return ''
  if (!right) return truncateAnsi(left, limit, '…')
  const leftWidth = displayWidth(left)
  const rightWidth = displayWidth(right)
  const gap = limit - leftWidth - rightWidth
  if (gap >= minGap) return left + ' '.repeat(gap) + right
  if (limit - rightWidth >= minGap + 6) {
    const trimmedLeft = truncateAnsi(left, limit - rightWidth - minGap, '…')
    return trimmedLeft + ' '.repeat(Math.max(minGap, limit - displayWidth(trimmedLeft) - rightWidth)) + right
  }
  return truncateAnsi(left, limit, '…')
}

/** Middle-truncates plain text (paths, IDs) preserving both head and basename/tail. */
export function middleTruncate(text: string, width: number): string {
  const clean = stripAnsi(text)
  const limit = Math.max(0, Math.floor(width))
  if (displayWidth(clean) <= limit) return clean
  if (limit <= 1) return limit === 1 ? '…' : ''
  if (limit < 8) return truncateAnsi(clean, limit, '…')
  const headBudget = Math.max(2, Math.floor((limit - 1) * 0.38))
  const head = truncateAnsi(clean, headBudget)
  const tailBudget = Math.max(1, limit - displayWidth(head) - 1)
  const graphemes = splitGraphemes(clean)
  let tail = ''
  for (let index = graphemes.length - 1; index >= 0; index--) {
    const candidate = graphemes[index]! + tail
    if (displayWidth(candidate) > tailBudget) break
    tail = candidate
  }
  return `${head}…${tail}`
}

/**
 * Paints a seamless full-width background bar (user prompt bars, diff rows, pills).
 * Re-establishes `bgSequence` after any inner SGR reset (`0` or `49`) so foreground
 * spans never punch holes into the surface background.
 */
export function paintSurface(content: string, width: number, bgSequence: string): string {
  const limit = Math.max(0, Math.floor(width))
  if (!limit) return ''
  const fitted = padEndAnsi(content, limit)
  if (!bgSequence) return fitted
  let output = bgSequence
  for (const token of tokens(fitted, true)) {
    output += token
    if (SGR.test(token)) {
      const codes = new Set(token.slice(2, -1).split(';').map(part => Number(part.split(':')[0] || '0')))
      if (codes.has(0) || codes.has(49)) output += bgSequence
    }
  }
  return output + RESET
}

interface VisualCell {
  readonly char: string
  readonly width: number
  readonly style: string
  readonly link: string
}

/** Decomposes a single line into grapheme cells with canonical SGR & OSC-8 state for span diffing. */
export function decomposeLineCells(line: string): VisualCell[] {
  const cells: VisualCell[] = []
  const styleMap = new Map<string, string>()
  let currentStyle = ''
  let currentLink = ''
  for (const token of tokens(line, true)) {
    if (SGR.test(token)) {
      currentStyle = updateStyle(styleMap, token)
      continue
    }
    if (SAFE_OSC8.test(token)) {
      currentLink = token === OSC8_CLOSE ? '' : token
      continue
    }
    if (token === '\n') break
    const width = stringWidth(token)
    if (width <= 0) continue
    cells.push({ char: token, width, style: currentStyle, link: currentLink })
  }
  return cells
}

/**
 * Highlights display columns `[startCol, endCol)` on a styled line using `selectionSgr`
 * while keeping CJK/emoji graphemes whole and restoring surrounding SGR & OSC-8 state.
 */
export function paintSelectionRange(
  line: string,
  startCol: number,
  endCol: number,
  selectionSgr: string,
): string {
  const from = Math.max(0, Math.floor(startCol))
  const to = Math.max(from, Math.floor(endCol))
  if (to <= from || !selectionSgr) return line

  const cells = decomposeLineCells(line)
  let totalWidth = 0
  for (const cell of cells) totalWidth += cell.width
  while (totalWidth < to) {
    cells.push({ char: ' ', width: 1, style: '', link: '' })
    totalWidth += 1
  }

  let out = ''
  let col = 0
  let prevStyle = ''
  let prevLink = ''
  for (const cell of cells) {
    const selected = col < to && col + cell.width > from
    const targetLink = cell.link
    if (targetLink !== prevLink) {
      out += targetLink || OSC8_CLOSE
      prevLink = targetLink
    }
    const boldKeep = selected && /(?:^|;)1(?:;|$)/.test(cell.style.slice(2, -1)) ? '\x1b[1m' : ''
    const targetStyle = selected ? selectionSgr + boldKeep : cell.style
    if (targetStyle !== prevStyle) {
      out += RESET + targetStyle
      prevStyle = targetStyle
    }
    out += cell.char
    col += cell.width
  }
  if (prevLink) out += OSC8_CLOSE
  if (prevStyle) out += RESET
  return out
}
