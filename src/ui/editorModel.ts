import stringWidth from 'string-width'

/** Cursor and optional selection anchor are UTF-16 offsets that always sit on grapheme boundaries. */
export interface EditorState {
  value: string
  cursor: number
  /** Selection anchor offset. Omitted when collapsed (`anchor === cursor`) so plain states stay `{ value, cursor }`. */
  anchor?: number
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

function boundaries(value: string): number[] {
  const points = [0]
  for (const { index, segment } of segmenter.segment(value)) points.push(index + segment.length)
  return points
}

function makeState(value: string, cursor: number, anchor?: number): EditorState {
  const clampedCursor = Math.max(0, Math.min(value.length, cursor))
  if (anchor !== undefined) {
    const clampedAnchor = Math.max(0, Math.min(value.length, anchor))
    if (clampedAnchor !== clampedCursor) {
      return { value, cursor: clampedCursor, anchor: clampedAnchor }
    }
  }
  return { value, cursor: clampedCursor }
}

export const emptyEditor = (value = ''): EditorState => ({ value, cursor: value.length })

export function selectionRange(state: EditorState): { from: number; to: number } | null {
  if (state.anchor === undefined || state.anchor === state.cursor) return null
  return {
    from: Math.min(state.anchor, state.cursor),
    to: Math.max(state.anchor, state.cursor),
  }
}

export function selectedText(state: EditorState): string {
  const range = selectionRange(state)
  return range ? state.value.slice(range.from, range.to) : ''
}

export function clearSelection(state: EditorState): EditorState {
  return state.anchor === undefined ? state : { value: state.value, cursor: state.cursor }
}

export function selectAll(state: EditorState): EditorState {
  return makeState(state.value, state.value.length, 0)
}

export function deleteSelection(state: EditorState): EditorState {
  const range = selectionRange(state)
  if (!range) return state
  return {
    value: state.value.slice(0, range.from) + state.value.slice(range.to),
    cursor: range.from,
  }
}

export function insert(state: EditorState, text: string): EditorState {
  const clean = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
  const range = selectionRange(state)
  if (range) {
    return {
      value: state.value.slice(0, range.from) + clean + state.value.slice(range.to),
      cursor: range.from + clean.length,
    }
  }
  return { value: state.value.slice(0, state.cursor) + clean + state.value.slice(state.cursor), cursor: state.cursor + clean.length }
}

export function moveLeft(state: EditorState, extend = false): EditorState {
  const range = selectionRange(state)
  if (!extend && range) return { value: state.value, cursor: range.from }
  const points = boundaries(state.value)
  const previous = [...points].reverse().find(point => point < state.cursor) ?? 0
  return makeState(state.value, previous, extend ? (state.anchor ?? state.cursor) : undefined)
}

export function moveRight(state: EditorState, extend = false): EditorState {
  const range = selectionRange(state)
  if (!extend && range) return { value: state.value, cursor: range.to }
  const next = boundaries(state.value).find(point => point > state.cursor) ?? state.value.length
  return makeState(state.value, next, extend ? (state.anchor ?? state.cursor) : undefined)
}

export function moveWordLeft(state: EditorState, extend = false): EditorState {
  const range = selectionRange(state)
  if (!extend && range) return { value: state.value, cursor: range.from }
  const before = state.value.slice(0, state.cursor)
  let target = 0
  for (const { index, segment, isWordLike } of wordSegmenter.segment(before)) {
    if (isWordLike || segment.trim()) target = index
  }
  return makeState(state.value, target, extend ? (state.anchor ?? state.cursor) : undefined)
}

export function moveWordRight(state: EditorState, extend = false): EditorState {
  const range = selectionRange(state)
  if (!extend && range) return { value: state.value, cursor: range.to }
  const after = state.value.slice(state.cursor)
  let advance = after.length
  let sawNonSpace = false
  for (const { index, segment, isWordLike } of wordSegmenter.segment(after)) {
    const token = Boolean(isWordLike || segment.trim())
    if (token) {
      advance = index + segment.length
      sawNonSpace = true
      break
    }
  }
  if (!sawNonSpace) advance = after.length
  return makeState(state.value, state.cursor + advance, extend ? (state.anchor ?? state.cursor) : undefined)
}

export function backspace(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  if (state.cursor === 0) return state
  const { cursor } = moveLeft(state)
  return { value: state.value.slice(0, cursor) + state.value.slice(state.cursor), cursor }
}

export function deleteForward(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  if (state.cursor >= state.value.length) return state
  const { cursor } = moveRight(state)
  return { value: state.value.slice(0, state.cursor) + state.value.slice(cursor), cursor: state.cursor }
}

function lineStart(state: EditorState): number {
  if (state.cursor === 0) return 0
  return state.value.lastIndexOf('\n', state.cursor - 1) + 1
}

function lineEnd(state: EditorState): number {
  const stop = state.value.indexOf('\n', state.cursor)
  return stop === -1 ? state.value.length : stop
}

export const home = (state: EditorState, extend = false): EditorState =>
  makeState(state.value, lineStart(state), extend ? (state.anchor ?? state.cursor) : undefined)

export const end = (state: EditorState, extend = false): EditorState =>
  makeState(state.value, lineEnd(state), extend ? (state.anchor ?? state.cursor) : undefined)

export function killToStart(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  const start = lineStart(state)
  const from = start === state.cursor && start > 0 ? start - 1 : start
  return { value: state.value.slice(0, from) + state.value.slice(state.cursor), cursor: from }
}

export function killToEnd(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  const stop = lineEnd(state)
  const to = stop === state.cursor && stop < state.value.length ? stop + 1 : stop
  return { value: state.value.slice(0, state.cursor) + state.value.slice(to), cursor: state.cursor }
}

export function deleteWordBackward(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  const before = state.value.slice(0, state.cursor)
  let start = 0
  for (const { index, segment, isWordLike } of wordSegmenter.segment(before)) {
    if (isWordLike || segment.trim()) start = index
  }
  const trimmed = before.slice(0, start).replace(/\s+$/u, '')
  const from = before.slice(start).trim() ? start : trimmed.length
  return { value: state.value.slice(0, from) + state.value.slice(state.cursor), cursor: from }
}

export function deleteWordForward(state: EditorState): EditorState {
  if (selectionRange(state)) return deleteSelection(state)
  if (state.cursor >= state.value.length) return state
  const target = moveWordRight(state).cursor
  return { value: state.value.slice(0, state.cursor) + state.value.slice(target), cursor: state.cursor }
}

export interface VisualLine {
  text: string
  start: number
  end: number
}

/** Hard-wraps by display width so the hardware cursor lands where the text is drawn. */
export function layout(value: string, width: number): VisualLine[] {
  const max = Math.max(1, width)
  const lines: VisualLine[] = []
  let offset = 0
  for (const logical of value.split('\n')) {
    let start = offset
    let current = ''
    let currentWidth = 0
    for (const { segment, index } of segmenter.segment(logical)) {
      const segmentWidth = stringWidth(segment)
      if (currentWidth + segmentWidth > max && current) {
        lines.push({ text: current, start, end: offset + index })
        start = offset + index
        current = ''
        currentWidth = 0
      }
      current += segment
      currentWidth += segmentWidth
    }
    lines.push({ text: current, start, end: offset + logical.length })
    offset += logical.length + 1
  }
  // The insertion cell belongs to the next visual row when the final line
  // fills its width. Drawing and vertical navigation use this same layout.
  const last = lines.at(-1)!
  if (stringWidth(last.text) === max) lines.push({ text: '', start: value.length, end: value.length })
  return lines
}

export function cursorPosition(lines: VisualLine[], cursor: number): { row: number; column: number } {
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!
    const nextStartsHere = lines[row + 1]?.start === cursor && line.end === cursor
    if (cursor >= line.start && cursor <= line.end && !nextStartsHere) {
      return { row, column: stringWidth(line.text.slice(0, cursor - line.start)) }
    }
  }
  const last = lines.at(-1)!
  return { row: lines.length - 1, column: stringWidth(last.text) }
}

export function offsetAtColumn(line: VisualLine, column: number): number {
  const targetCol = Math.max(0, column)
  let width = 0
  for (const { segment, index } of segmenter.segment(line.text)) {
    const segW = stringWidth(segment)
    const next = width + segW
    if (targetCol < width + Math.ceil(segW / 2)) return line.start + index
    if (next > targetCol) return line.start + index + segment.length
    width = next
  }
  return line.end
}

/** Maps a clicked `(visualRow, visualColumn)` inside `lines` to an exact grapheme UTF-16 offset. */
export function offsetAtVisualPosition(lines: readonly VisualLine[], row: number, column: number): number {
  if (!lines.length) return 0
  const clampedRow = Math.max(0, Math.min(lines.length - 1, Math.floor(row)))
  const line = lines[clampedRow]!
  let width = 0
  for (const { segment, index } of segmenter.segment(line.text)) {
    const segW = stringWidth(segment)
    if (column < width + segW) {
      return column >= width + Math.max(1, Math.floor(segW / 2)) && segW > 1
        ? line.start + index + segment.length
        : line.start + index
    }
    width += segW
  }
  return line.end
}

/** Double-click word selection in editor at UTF-16 `offset`. */
export function selectWordAtOffset(value: string, offset: number): EditorState {
  if (!value) return emptyEditor()
  const clamped = Math.max(0, Math.min(value.length, offset))
  const segments: Array<{ start: number; end: number; isWord: boolean }> = []
  for (const seg of wordSegmenter.segment(value)) {
    const isWord = Boolean(seg.isWordLike || /[\p{L}\p{N}_$@-]/u.test(seg.segment))
    const prev = segments.at(-1)
    if (prev && prev.isWord && isWord && /^[\p{ASCII}]+$/u.test(value.slice(prev.start, seg.index + seg.segment.length))) {
      prev.end = seg.index + seg.segment.length
    } else {
      segments.push({ start: seg.index, end: seg.index + seg.segment.length, isWord })
    }
  }
  const hit = segments.find(seg => clamped >= seg.start && clamped < seg.end) ?? segments.at(-1)!
  return makeState(value, hit.end, hit.start)
}

/** Triple-click logical line selection in editor at UTF-16 `offset`. */
export function selectLogicalLineAtOffset(value: string, offset: number): EditorState {
  if (!value) return emptyEditor()
  const clamped = Math.max(0, Math.min(value.length, offset))
  const start = clamped === 0 ? 0 : value.lastIndexOf('\n', clamped - 1) + 1
  const nl = value.indexOf('\n', clamped)
  const stop = nl === -1 ? value.length : nl
  return makeState(value, stop, start)
}

/** Computes visual display column range `[startCol, endCol)` selected on `line`, or `null`. */
export function visualLineSelectionRange(line: VisualLine, state: EditorState): readonly [number, number] | null {
  const range = selectionRange(state)
  if (!range) return null
  if (range.to <= line.start || range.from > line.end) return null
  if (range.from === line.end && line.end > line.start) return null
  const localStart = Math.max(0, range.from - line.start)
  const localEnd = Math.min(line.text.length, range.to - line.start)
  const startCol = stringWidth(line.text.slice(0, localStart))
  let endCol = stringWidth(line.text.slice(0, localEnd))
  // Highlight 1 cell for selected newline / empty selected line
  if (range.to > line.end && endCol === startCol) endCol = startCol + 1
  return endCol > startCol ? [startCol, endCol] : null
}

/** Moves between visual rows; returns null at the first/last row so the caller can browse history. */
export function moveVertical(state: EditorState, width: number, direction: -1 | 1, extend = false): EditorState | null {
  const lines = layout(state.value, width)
  const { row, column } = cursorPosition(lines, state.cursor)
  const target = lines[row + direction]
  if (!target) return null
  let w = 0
  let nextOffset = target.end
  for (const { segment, index } of segmenter.segment(target.text)) {
    const next = w + stringWidth(segment)
    if (next > column) {
      nextOffset = target.start + index
      break
    }
    w = next
  }
  return makeState(state.value, nextOffset, extend ? (state.anchor ?? state.cursor) : undefined)
}

/** Bounded undo/redo stack for the composer with single-char typing coalescing. */
export class EditorHistory {
  private undoStack: Array<{ value: string; cursor: number; at: number; kind: 'type' | 'discrete' }> = []
  private redoStack: Array<{ value: string; cursor: number }> = []
  private readonly limit: number

  constructor(limit = 100) {
    this.limit = limit
  }

  record(before: EditorState, after: EditorState, kind: 'type' | 'discrete' = 'discrete', now = Date.now()): void {
    if (before.value === after.value) return
    this.redoStack.length = 0
    const top = this.undoStack.at(-1)
    if (kind === 'type' && top?.kind === 'type' && now - top.at <= 650 && Math.abs(after.value.length - before.value.length) <= 4) {
      top.at = now
      return
    }
    this.undoStack.push({ value: before.value, cursor: before.cursor, at: now, kind })
    if (this.undoStack.length > this.limit) this.undoStack.shift()
  }

  undo(current: EditorState): EditorState | null {
    const prev = this.undoStack.pop()
    if (!prev) return null
    this.redoStack.push({ value: current.value, cursor: current.cursor })
    return { value: prev.value, cursor: Math.min(prev.value.length, prev.cursor) }
  }

  redo(current: EditorState): EditorState | null {
    const next = this.redoStack.pop()
    if (!next) return null
    this.undoStack.push({ value: current.value, cursor: current.cursor, at: 0, kind: 'discrete' })
    return { value: next.value, cursor: Math.min(next.value.length, next.cursor) }
  }

  clear(): void {
    this.undoStack.length = 0
    this.redoStack.length = 0
  }
}
