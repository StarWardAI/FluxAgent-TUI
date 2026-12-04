import stringWidth from 'string-width'
import { decomposeLineCells, paintSelectionRange, stripAnsi } from '../terminal/index.js'
import { glyphs, theme } from './theme.js'

export type SelectionSurface = 'transcript' | 'reader' | 'diff' | 'approval' | 'form'

interface DocPoint {
  readonly row: number
  readonly col: number
}

interface DocSpan {
  readonly startRow: number
  readonly startCol: number
  readonly endRow: number
  readonly endCol: number
}

export interface SelectionState {
  readonly surface: SelectionSurface
  readonly anchor: DocPoint
  readonly focus: DocPoint
  readonly anchorSpan?: DocSpan
  readonly granularity: 'char' | 'word' | 'line'
  readonly dragging: boolean
  readonly moved: boolean
  readonly screenRow: number
  readonly screenCol: number
}

export interface SelectableRow {
  readonly text: string
  readonly id?: string
  readonly blockId?: string
  readonly kind?: string
  readonly sourceLine?: number
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
const IDENTIFIER_CHAR = /[\p{L}\p{N}_$@-]/u

function comparePoints(a: DocPoint, b: DocPoint): number {
  return a.row !== b.row ? a.row - b.row : a.col - b.col
}

/** Display width of a row after stripping trailing padding spaces. */
function trimmedRowWidth(styledText: string): number {
  const plain = stripAnsi(styledText).replace(/\s+$/u, '')
  return stringWidth(plain)
}

/** Slices a plain/ANSI line by `[startCol, endCol)` display columns without splitting graphemes. */
function sliceLineByColumns(styledText: string, startCol: number, endCol: number): string {
  const from = Math.max(0, Math.floor(startCol))
  const to = Math.max(from, Math.floor(endCol))
  if (to <= from) return ''
  const cells = decomposeLineCells(styledText)
  let col = 0
  let out = ''
  for (const cell of cells) {
    if (col >= to) break
    if (col + cell.width > from) out += cell.char
    col += cell.width
  }
  return out
}

interface WordTokenSpan {
  readonly startCol: number
  readonly endCol: number
  readonly kind: 'word' | 'space' | 'punct'
}

/** Computes word/token spans in display-column coordinates (CJK + code identifier aware). */
function tokenizeDisplayWords(styledText: string): WordTokenSpan[] {
  const plain = stripAnsi(styledText)
  if (!plain) return []
  const rawSegments: Array<{ text: string; isWord: boolean }> = []
  for (const seg of wordSegmenter.segment(plain)) {
    rawSegments.push({ text: seg.segment, isWord: Boolean(seg.isWordLike) })
  }
  // Merge adjacent identifier segments connected by `_`, `-`, `$`, `@` (e.g. `foo_bar`, `@notes`, `my-pkg`)
  const merged: Array<{ text: string; kind: 'word' | 'space' | 'punct' }> = []
  for (const item of rawSegments) {
    const kind: 'word' | 'space' | 'punct' = /^\s+$/u.test(item.text)
      ? 'space'
      : item.isWord || IDENTIFIER_CHAR.test(item.text)
        ? 'word'
        : 'punct'
    const prev = merged.at(-1)
    if (prev && prev.kind === kind && (kind === 'space' || (kind === 'word' && /^[\p{ASCII}]+$/u.test(prev.text + item.text)))) {
      merged[merged.length - 1] = { text: prev.text + item.text, kind }
    } else {
      merged.push({ text: item.text, kind })
    }
  }

  const spans: WordTokenSpan[] = []
  let col = 0
  for (const token of merged) {
    const w = stringWidth(token.text)
    if (w > 0) {
      spans.push({ startCol: col, endCol: col + w, kind: token.kind })
      col += w
    }
  }
  return spans
}

/** Finds `[startCol, endCol)` of the word (or whitespace/punct run) at `targetCol`. */
export function wordSpanAtColumn(styledText: string, targetCol: number): { startCol: number; endCol: number } {
  const spans = tokenizeDisplayWords(styledText)
  if (!spans.length) return { startCol: 0, endCol: 0 }
  const col = Math.max(0, Math.floor(targetCol))
  const hit = spans.find(span => col >= span.startCol && col < span.endCol)
  if (hit) return { startCol: hit.startCol, endCol: hit.endCol }
  const last = spans.at(-1)!
  // Clicking past end of line selects the last non-space word on that line
  const lastWord = [...spans].reverse().find(span => span.kind !== 'space') ?? last
  return { startCol: lastWord.startCol, endCol: lastWord.endCol }
}

function wrapGroupKey(row: SelectableRow | undefined): string | null {
  if (!row?.id) return null
  if (!/:char:\d+$/.test(row.id)) return null
  return row.id.replace(/:char:\d+$/, '')
}

/** True when `curr` is a soft-wrapped visual continuation of `prev` (no logical `\n` between them). */
function isSoftWrapContinuation(prev: SelectableRow | undefined, curr: SelectableRow | undefined): boolean {
  if (!prev || !curr) return false
  const prevKey = wrapGroupKey(prev)
  const currKey = wrapGroupKey(curr)
  if (!prevKey || !currKey || prevKey !== currKey) return false
  return !/:char:0$/.test(curr.id ?? '')
}

/** Expands `rowIndex` to the full `[startRow, endRow]` of its soft-wrapped logical line. */
function logicalLineSpan(rows: readonly SelectableRow[], rowIndex: number): DocSpan {
  const clamped = Math.max(0, Math.min(rows.length - 1, rowIndex))
  const target = rows[clamped]
  if (!target) return { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
  const group = wrapGroupKey(target)
  let startRow = clamped
  let endRow = clamped
  if (group) {
    while (startRow > 0 && wrapGroupKey(rows[startRow - 1]) === group) startRow--
    while (endRow + 1 < rows.length && wrapGroupKey(rows[endRow + 1]) === group) endRow++
  }
  const endWidth = Math.max(1, trimmedRowWidth(rows[endRow]!.text))
  return { startRow, startCol: 0, endRow, endCol: endWidth }
}

/** Starts a new selection from a mouse press (1 = char, 2 = word, 3 = logical line). */
export function beginSelection(
  surface: SelectionSurface,
  rows: readonly SelectableRow[],
  docRow: number,
  docCol: number,
  screenRow: number,
  screenCol: number,
  clickCount: 1 | 2 | 3 = 1,
): SelectionState {
  const maxRow = Math.max(0, rows.length - 1)
  const row = Math.max(0, Math.min(maxRow, docRow))
  const col = Math.max(0, docCol)

  if (clickCount === 3 && rows.length > 0) {
    const span = logicalLineSpan(rows, row)
    return {
      surface,
      anchor: { row: span.startRow, col: span.startCol },
      focus: { row: span.endRow, col: span.endCol },
      anchorSpan: span,
      granularity: 'line',
      dragging: true,
      moved: true,
      screenRow,
      screenCol,
    }
  }

  if (clickCount === 2 && rows[row]) {
    const word = wordSpanAtColumn(rows[row]!.text, col)
    const span: DocSpan = { startRow: row, startCol: word.startCol, endRow: row, endCol: word.endCol }
    return {
      surface,
      anchor: { row, col: word.startCol },
      focus: { row, col: word.endCol },
      anchorSpan: span,
      granularity: 'word',
      dragging: true,
      moved: word.endCol > word.startCol,
      screenRow,
      screenCol,
    }
  }

  return {
    surface,
    anchor: { row, col },
    focus: { row, col },
    granularity: 'char',
    dragging: true,
    moved: false,
    screenRow,
    screenCol,
  }
}

/** Updates an active selection to a new document/screen point, respecting word/line granularity. */
export function updateSelection(
  state: SelectionState,
  rows: readonly SelectableRow[],
  docRow: number,
  docCol: number,
  screenRow = state.screenRow,
  screenCol = state.screenCol,
): SelectionState {
  if (!rows.length) return { ...state, screenRow, screenCol }
  const row = Math.max(0, Math.min(rows.length - 1, docRow))
  const col = Math.max(0, docCol)

  if (state.granularity === 'line' && state.anchorSpan) {
    const target = logicalLineSpan(rows, row)
    const forward = row >= state.anchorSpan.startRow
    return {
      ...state,
      anchor: forward
        ? { row: state.anchorSpan.startRow, col: state.anchorSpan.startCol }
        : { row: state.anchorSpan.endRow, col: state.anchorSpan.endCol },
      focus: forward
        ? { row: target.endRow, col: target.endCol }
        : { row: target.startRow, col: target.startCol },
      moved: true,
      screenRow,
      screenCol,
    }
  }

  if (state.granularity === 'word' && state.anchorSpan && rows[row]) {
    const word = wordSpanAtColumn(rows[row]!.text, col)
    const beforeAnchor = row < state.anchorSpan.startRow || (row === state.anchorSpan.startRow && word.startCol < state.anchorSpan.startCol)
    return {
      ...state,
      anchor: beforeAnchor
        ? { row: state.anchorSpan.endRow, col: state.anchorSpan.endCol }
        : { row: state.anchorSpan.startRow, col: state.anchorSpan.startCol },
      focus: beforeAnchor
        ? { row, col: word.startCol }
        : { row, col: word.endCol },
      moved: true,
      screenRow,
      screenCol,
    }
  }

  const moved = state.moved || row !== state.anchor.row || col !== state.anchor.col
  return {
    ...state,
    focus: { row, col },
    moved,
    screenRow,
    screenCol,
  }
}

/** Ordered `[start, end]` bounds of a selection, or `null` when empty/collapsed. */
export function resolveSelectionBounds(state: SelectionState | null | undefined): { start: DocPoint; end: DocPoint } | null {
  if (!state || !state.moved) return null
  const cmp = comparePoints(state.anchor, state.focus)
  if (cmp === 0) return null
  return cmp < 0
    ? { start: state.anchor, end: state.focus }
    : { start: state.focus, end: state.anchor }
}

/** Computes `[startCol, endCol)` to visually highlight on `docRow`, or `null` if unselected. */
function getRowHighlightRange(
  state: SelectionState | null | undefined,
  docRow: number,
  rowText: string,
  maxWidth: number,
): readonly [number, number] | null {
  const bounds = resolveSelectionBounds(state)
  if (!bounds) return null
  const { start, end } = bounds
  if (docRow < start.row || docRow > end.row) return null
  const textEnd = trimmedRowWidth(rowText)

  if (start.row === end.row) {
    const from = Math.min(start.col, maxWidth)
    const to = Math.min(end.col, maxWidth)
    return to > from ? [from, to] : null
  }
  if (docRow === start.row) {
    const from = Math.min(start.col, maxWidth)
    const to = Math.min(maxWidth, Math.max(from + 1, textEnd))
    return to > from ? [from, to] : null
  }
  if (docRow === end.row) {
    const to = Math.min(end.col, maxWidth)
    return to > 0 ? [0, to] : null
  }
  return [0, Math.min(maxWidth, Math.max(1, textEnd))]
}

/** Applies visual selection highlight onto a rendered content row (prior to outer margin indent). */
export function applyRowSelectionHighlight(
  state: SelectionState | null | undefined,
  docRow: number,
  renderedRow: string,
  maxWidth: number,
): string {
  const range = getRowHighlightRange(state, docRow, renderedRow, maxWidth)
  if (!range) return renderedRow
  return paintSelectionRange(renderedRow, range[0], range[1], theme.selectionSgr())
}

/** Strips repeated soft-wrap continuation prefix (`  `, `    ▎ `, `     `) when rejoining a wrapped line. */
function stripSoftWrapContinuationPrefix(plainLine: string, kind?: string): string {
  const codeRailRe = new RegExp(`^\\s{0,6}${glyphs.quoteBar} `)
  if (codeRailRe.test(plainLine)) return plainLine.replace(codeRailRe, '')
  if (kind === 'tool' && plainLine.startsWith(glyphs.connectorIndent)) {
    return plainLine.slice(glyphs.connectorIndent.length)
  }
  if (plainLine.startsWith('  ')) return plainLine.slice(2)
  return plainLine
}

/**
 * Extracts clean UTF-8 text from a selection:
 * - Preserves exact grapheme substrings on partial single/boundary rows.
 * - Seamlessly rejoins soft-wrapped visual rows without inserting artificial hard `\n` breaks.
 * - Strips common code-block rails (`▎`) or diff line-number gutters on multi-line selections.
 */
export function extractSelectedText(
  state: SelectionState | null | undefined,
  rows: readonly SelectableRow[],
): string {
  const bounds = resolveSelectionBounds(state)
  if (!bounds || !rows.length) return ''
  const startRow = Math.max(0, Math.min(rows.length - 1, bounds.start.row))
  const endRow = Math.max(startRow, Math.min(rows.length - 1, bounds.end.row))

  if (startRow === endRow) {
    const slice = sliceLineByColumns(rows[startRow]!.text, bounds.start.col, bounds.end.col)
    return slice.replace(/\s+$/u, '')
  }

  interface LogicalAccumulator {
    text: string
    fullStart: boolean
  }

  const logicalLines: LogicalAccumulator[] = []
  for (let r = startRow; r <= endRow; r++) {
    const row = rows[r]!
    const rowEnd = trimmedRowWidth(row.text)
    const isFirst = r === startRow
    const isLast = r === endRow

    let segment = ''
    if (isFirst) {
      segment = sliceLineByColumns(row.text, bounds.start.col, Math.max(bounds.start.col, rowEnd)).replace(/\s+$/u, '')
    } else if (isLast) {
      if (bounds.end.col === 0) continue
      segment = sliceLineByColumns(row.text, 0, bounds.end.col).replace(/\s+$/u, '')
    } else {
      segment = stripAnsi(row.text).replace(/\s+$/u, '')
    }

    const prevRow = r > startRow ? rows[r - 1] : undefined
    if (!isFirst && isSoftWrapContinuation(prevRow, row) && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1]!.text += stripSoftWrapContinuationPrefix(segment, row.kind)
    } else {
      logicalLines.push({
        text: segment,
        fullStart: !isFirst || bounds.start.col <= 4,
      })
    }
  }

  let lines = logicalLines.map(item => item.text)

  // Clean common code-block quote rail (`    ▎ `) when all non-empty lines come from a code block
  const nonEmpty = lines.filter(line => line.trim().length > 0)
  const railPattern = new RegExp(`^\\s{0,6}${glyphs.quoteBar}(?: |$)`)
  if (nonEmpty.length > 0 && nonEmpty.every(line => railPattern.test(line))) {
    lines = lines.map(line => line.replace(railPattern, ''))
    return lines.join('\n').replace(/\n+$/u, '')
  }

  // Clean diff line-number gutters when selecting across `/diff` or tool diff blocks
  const diffGutterPattern = /^\s*\d{1,5}\s(?:([+-])\s|\s\s)/
  if (nonEmpty.length >= 2 && nonEmpty.every(line => diffGutterPattern.test(line) || /^\s*⋯\s*$/.test(line))) {
    const hasAdditions = nonEmpty.some(line => /^\s*\d{1,5}\s\+\s/.test(line))
    const hasRemovals = nonEmpty.some(line => /^\s*\d{1,5}\s-\s/.test(line))
    lines = lines
      .filter(line => !/^\s*⋯\s*$/.test(line))
      .map(line => {
        const match = diffGutterPattern.exec(line)
        if (!match) return line
        // When selecting pure added/context code (no mixed removals), strip `+ ` too so code pastes cleanly!
        if (hasAdditions && hasRemovals && match[1]) return `${match[1]} ${line.slice(match[0].length)}`
        if (!hasAdditions && hasRemovals && match[1] === '-') return line.slice(match[0].length)
        return line.slice(match[0].length)
      })
    return lines.join('\n').replace(/\n+$/u, '')
  }

  // Strip uniform 2-col transcript margin on multi-line prose selection
  if (
    logicalLines.every(item => !item.text.trim() || (item.fullStart && item.text.startsWith('  ')))
    && nonEmpty.length >= 2
  ) {
    lines = lines.map(line => (line.startsWith('  ') ? line.slice(2) : line))
  }

  // Strip leading `⏺ ` / `❯ ` bullet on first line when selecting assistant/user prose
  if (lines[0] && /^(?:[⏺●❯⫸])\s/.test(lines[0])) {
    const firstBullet = /^(?:[⏺●❯⫸])\s+/u.exec(lines[0])
    if (firstBullet) {
      const restGraphemes = [...graphemeSegmenter.segment(lines[0].slice(firstBullet[0].length))].map(g => g.segment).join('')
      lines[0] = restGraphemes
    }
  }

  return lines.join('\n').replace(/\n+$/u, '')
}
