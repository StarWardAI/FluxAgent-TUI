import { getLocale, t } from '../i18n'
import {
  createFrame,
  displayWidth,
  paintSelectionRange,
  splitGraphemes,
  stripAnsi,
  TranscriptViewportModel,
  truncateAnsi,
} from '../terminal/index.js'
import { editInput } from './editorInput.js'
import { emptyEditor, offsetAtColumn, selectedText, selectionRange, type EditorState } from './editorModel.js'
import { formatByteSize } from './format.js'
import type { InputKey } from './input.js'
import { fittingHint, horizontalRule, indentRow, pairedLine } from './layout.js'
import { createTranscriptPresentation, type TranscriptRow } from './screenPresentation.js'
import {
  applyRowSelectionHighlight,
  beginSelection,
  extractSelectedText,
  resolveSelectionBounds,
  updateSelection,
  type SelectionState,
} from './selection.js'
import { glyphs, theme } from './theme.js'
import type { TranscriptState } from './transcript.js'

const plainTrimmed = (value: string) => stripAnsi(value).trimStart()
const AUTO_SCROLL_MS = 45

export interface TranscriptReaderCallbacks {
  onCopy?: (text: string) => void
  onRequestPaste?: () => void
  onInvalidate?: () => void
}

/**
 * Full-screen expanded conversation reader (`/transcript` or `Alt+O`),
 * supporting live `/` search, `n`/`N` match navigation, `{`/`}` prompt jumping,
 * mouse drag / double-click / triple-click selection, and edge auto-scrolling.
 */
export class TranscriptReader {
  private readonly viewport = new TranscriptViewportModel()
  private readonly presentation = createTranscriptPresentation()
  private rows: TranscriptRow[] = []
  private prompts: number[] = []
  private searchLines: Array<{ key: string; row: number; text: string }> = []
  private search: EditorState | undefined
  private query = ''
  private matches: number[] = []
  private selected = -1
  private selection: SelectionState | null = null
  private autoScrollTimer?: ReturnType<typeof setInterval>
  private lastHeaderRows = 2
  private lastFooterRow = 23
  private lastMargin = 1
  private lastSearchStartOffset = 0
  private lastSearchPrefixWidth = 6

  constructor(private readonly callbacks: TranscriptReaderCallbacks = {}) {}

  dispose(): void {
    this.stopAutoScroll()
    this.selection = null
  }

  private stopAutoScroll(): void {
    if (this.autoScrollTimer !== undefined) {
      clearInterval(this.autoScrollTimer)
      this.autoScrollTimer = undefined
    }
  }

  private updateAutoScroll(screenRow: number): void {
    const topEdge = this.lastHeaderRows
    const bottomEdge = this.lastHeaderRows + Math.max(1, this.viewport.height) - 1
    const delta = screenRow <= topEdge
      ? (screenRow < topEdge ? -3 : -1)
      : screenRow >= bottomEdge
        ? (screenRow > bottomEdge ? 3 : 1)
        : 0

    if (!delta || !this.selection?.dragging) {
      this.stopAutoScroll()
      return
    }
    if (this.autoScrollTimer !== undefined) return
    this.autoScrollTimer = setInterval(() => {
      if (!this.selection?.dragging || !this.rows.length) {
        this.stopAutoScroll()
        return
      }
      const sr = this.selection.screenRow
      const step = sr <= this.lastHeaderRows
        ? (sr < this.lastHeaderRows ? -3 : -1)
        : sr >= this.lastHeaderRows + Math.max(1, this.viewport.height) - 1
          ? (sr > this.lastHeaderRows + Math.max(1, this.viewport.height) - 1 ? 3 : 1)
          : 0
      if (!step) {
        this.stopAutoScroll()
        return
      }
      const before = this.viewport.offset
      this.viewport.scroll(step, false)
      const clampedRel = Math.max(0, Math.min(Math.max(0, this.viewport.height - 1), sr - this.lastHeaderRows))
      const docRow = Math.max(0, Math.min(this.rows.length - 1, this.viewport.offset + clampedRel))
      const docCol = Math.max(0, this.selection.screenCol - this.lastMargin - 2)
      this.selection = updateSelection(this.selection, this.rows, docRow, docCol, sr, this.selection.screenCol)
      if (this.viewport.offset !== before) this.callbacks.onInvalidate?.()
      else this.stopAutoScroll()
    }, AUTO_SCROLL_MS)
  }

  private copyActiveSelection(): boolean {
    if (!resolveSelectionBounds(this.selection)) return false
    const text = extractSelectedText(this.selection, this.rows)
    if (!text) return false
    this.callbacks.onCopy?.(text)
    return true
  }

  handle(key: InputKey): 'close' | 'continue' {
    const isPasteShortcut = (key.ctrl && key.name === 'v') || (key.super && key.name === 'v') || (key.alt && key.text === 'v') || key.name === 'middleclick'
    if (isPasteShortcut) {
      this.callbacks.onRequestPaste?.()
      return 'continue'
    }

    // Mouse events (selection, auto-scroll, search cursor click)
    if (key.name === 'mousedown' && key.row !== undefined) {
      const col = key.column ?? 0
      if (this.search && key.row === this.lastFooterRow) {
        const localCol = Math.max(0, col - this.lastMargin - this.lastSearchPrefixWidth)
        const visibleSlice = this.search.value.slice(this.lastSearchStartOffset)
        const target = offsetAtColumn({ text: visibleSlice, start: this.lastSearchStartOffset, end: this.search.value.length }, localCol)
        this.search = { value: this.search.value, cursor: target }
        this.selection = null
        return 'continue'
      }
      if (this.rows.length > 0 && key.row >= this.lastHeaderRows && key.row < this.lastHeaderRows + this.viewport.height) {
        const docRow = Math.max(0, Math.min(this.rows.length - 1, this.viewport.offset + (key.row - this.lastHeaderRows)))
        const docCol = Math.max(0, col - this.lastMargin - 2)
        if (key.shift && this.selection) {
          this.selection = updateSelection({ ...this.selection, dragging: true }, this.rows, docRow, docCol, key.row, col)
        } else {
          this.selection = beginSelection('reader', this.rows, docRow, docCol, key.row, col, key.clickCount ?? 1)
        }
        return 'continue'
      }
      this.selection = null
      return 'continue'
    }

    if (key.name === 'mousedrag' && key.row !== undefined && this.selection?.dragging) {
      const col = key.column ?? 0
      const clampedRel = Math.max(0, Math.min(Math.max(0, this.viewport.height - 1), key.row - this.lastHeaderRows))
      const docRow = Math.max(0, Math.min(this.rows.length - 1, this.viewport.offset + clampedRel))
      const docCol = Math.max(0, col - this.lastMargin - 2)
      this.selection = updateSelection(this.selection, this.rows, docRow, docCol, key.row, col)
      this.updateAutoScroll(key.row)
      return 'continue'
    }

    if (key.name === 'mouseup') {
      this.stopAutoScroll()
      if (this.selection) {
        if (resolveSelectionBounds(this.selection)) {
          this.selection = { ...this.selection, dragging: false }
          this.copyActiveSelection()
        } else {
          this.selection = null
        }
      }
      return 'continue'
    }

    if (key.name === 'wheelup' || key.name === 'wheeldown') {
      this.viewport.scroll(key.name === 'wheelup' ? -3 : 3)
      if (this.selection?.dragging && this.rows.length > 0) {
        const clampedRel = Math.max(0, Math.min(Math.max(0, this.viewport.height - 1), this.selection.screenRow - this.lastHeaderRows))
        const docRow = Math.max(0, Math.min(this.rows.length - 1, this.viewport.offset + clampedRel))
        const docCol = Math.max(0, this.selection.screenCol - this.lastMargin - 2)
        this.selection = updateSelection(this.selection, this.rows, docRow, docCol)
      }
      return 'continue'
    }

    if (this.search) {
      if ((key.ctrl || key.super) && key.name === 'c' && selectionRange(this.search)) {
        const text = selectedText(this.search)
        if (text) this.callbacks.onCopy?.(text)
        this.search = { value: this.search.value, cursor: this.search.cursor }
        return 'continue'
      }
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) this.search = undefined
      else if (key.name === 'enter' && !key.shift && !key.alt && !key.paste) {
        this.query = this.search.value.trim()
        this.search = undefined
        this.selected = -1
        this.findMatches()
        this.jumpMatch(1)
      } else {
        this.search = editInput(this.search, key, 200)
      }
      return 'continue'
    }

    if (key.paste && key.text) {
      this.search = editInput(emptyEditor(), key, 200)
      return 'continue'
    }

    if (((key.ctrl || key.super) && (key.name === 'c' || key.name === 'y')) || (!key.ctrl && !key.alt && key.text === 'y')) {
      if (this.copyActiveSelection()) {
        if ((key.ctrl || key.super) && key.name === 'c') this.selection = null
        return 'continue'
      }
    }

    if (key.name === 'escape' && resolveSelectionBounds(this.selection)) {
      this.selection = null
      return 'continue'
    }

    if (key.name === 'escape' || (key.ctrl && key.name === 'c') || (key.alt && key.text === 'o') || key.text === 'q') {
      this.dispose()
      return 'close'
    }
    if (key.text === '/') this.search = emptyEditor(this.query)
    else if (key.text === 'n' || key.text === 'N') this.jumpMatch(key.text === 'n' ? 1 : -1)
    else if (key.text === '{' || key.text === '}') this.jumpPrompt(key.text === '{' ? -1 : 1)
    else if (key.name === 'end') this.viewport.followTail()
    else if (key.name === 'home') this.viewport.scroll(-this.viewport.total)
    else if (key.name === 'pageup' || key.name === 'pagedown') {
      this.viewport.scroll((key.name === 'pageup' ? -1 : 1) * Math.max(1, this.viewport.height - 1))
    } else if (key.name === 'up' || key.name === 'down') {
      this.viewport.scroll(key.name === 'up' ? -1 : 1)
    }
    return 'continue'
  }

  draw(transcript: TranscriptState, columns: number, height: number, toast = '') {
    const safeCols = Math.max(2, Math.floor(columns || 80))
    const safeHeight = Math.max(1, Math.floor(height || 24))
    const usable = Math.max(1, safeCols - 1)
    const margin = usable >= 35 ? 1 : 0
    const width = Math.max(1, usable - margin)

    const hasTopRule = safeHeight >= 8
    const headerRows = safeHeight >= 3 ? (hasTopRule ? 2 : 1) : 0
    const hasBottomRule = safeHeight >= 9
    const footerRows = safeHeight >= 2 ? (hasBottomRule ? 2 : 1) : 1
    this.lastHeaderRows = headerRows
    this.lastFooterRow = safeHeight - 1
    this.lastMargin = margin

    const innerContentWidth = Math.max(1, width - 2)
    const rendered = this.presentation.render(transcript, {
      width: innerContentWidth,
      now: 0,
      spinnerFrame: 0,
      reducedMotion: true,
      previewLines: Infinity,
      expanded: new Set(transcript.blocks.map(block => block.id)),
    })

    const anchor = this.viewport.following ? undefined : this.rows[this.viewport.offset]
    const selectedId = this.rows[this.matches[this.selected] ?? -1]?.id
    this.viewport.resize(Math.max(0, safeHeight - headerRows - footerRows))

    if (rendered !== this.rows) {
      this.rows = rendered
      this.prompts = []
      this.searchLines = []
      this.rows.forEach((row, index) => {
        if (row.kind === 'user' && row.blockId !== this.rows[index - 1]?.blockId) this.prompts.push(index)
        if (row.kind === 'gap') return
        const key = row.id.replace(/:char:\d+$/, '')
        const previous = this.searchLines.at(-1)
        const text = plainTrimmed(row.text).toLocaleLowerCase()
        if (previous?.key === key) previous.text += text
        else this.searchLines.push({ key, row: index, text })
      })
      this.viewport.setRows(this.rows.map(row => ({ key: row.id })))
      if (anchor && !this.rows.some(row => row.id === anchor.id)) {
        const index = this.rows.findLastIndex(row => row.blockId === anchor.blockId && row.sourceOffset <= anchor.sourceOffset)
        if (index >= 0) this.reveal(index)
      }
      this.findMatches(selectedId)
    }

    const lines = Array<string>(safeHeight).fill('')
    if (headerRows >= 1) {
      const zh = getLocale() === 'zh-CN'
      const totalBytes = transcript.blocks.reduce(
        (sum, b) => sum + Buffer.byteLength('text' in b ? b.text : b.kind === 'tool' ? (b.result?.output ?? '') : '', 'utf8'),
        0,
      )
      const statsParts = [
        width >= 56 && this.prompts.length ? (zh ? `${this.prompts.length} 轮` : `${this.prompts.length} turns`) : '',
        width >= 68 && totalBytes > 0 ? formatByteSize(totalBytes) : '',
        `${Math.min(Math.max(1, this.rows.length), this.viewport.offset + 1)}/${Math.max(1, this.rows.length)}`,
      ].filter(Boolean)
      const right = toast
        ? theme.ok(`${glyphs.tick} ${toast}`)
        : this.search
          ? theme.muted(t('reader.searchKeys'))
          : theme.muted(statsParts.join(' · '))
      const queryBadge = this.query && !this.search ? theme.muted(` · "${this.query}"`) : ''
      lines[0] = indentRow(margin, pairedLine(theme.focusBold(t('reader.title')) + queryBadge, right, width), usable)
      if (hasTopRule) lines[1] = indentRow(margin, horizontalRule(width, theme.muted), usable)
    }

    const { start, end } = this.viewport.range
    const selectedRow = this.matches[this.selected]
    for (let index = start; index < end; index++) {
      const rawLine = this.rows[index]!.text
      const highlightedLine = applyRowSelectionHighlight(this.selection, index, rawLine, innerContentWidth)
      const pointer = index === selectedRow ? theme.focus(`${glyphs.prompt} `) : '  '
      lines[headerRows + index - start] = indentRow(margin, `${pointer}${highlightedLine}`, usable)
    }
    if (!this.rows.length && this.viewport.height > 0) {
      lines[headerRows] = indentRow(margin, truncateAnsi(theme.muted(`  ${t('reader.empty')}`), width), usable)
    }

    const footerRow = safeHeight - 1
    if (hasBottomRule && footerRow - 1 >= headerRows) {
      lines[footerRow - 1] = indentRow(margin, horizontalRule(width, theme.muted), usable)
    }

    if (!this.search) {
      const matchBadge = this.query
        ? (this.matches.length ? theme.focus(`${Math.max(0, this.selected + 1)}/${this.matches.length}`) : theme.warning(t('reader.noMatch')))
        : ''
      const fullKeys = fittingHint([t('reader.keys'), t('reader.keysCompact'), 'Esc'], width)
      const left = matchBadge || theme.muted(fullKeys)
      const right = matchBadge ? theme.muted(fittingHint([t('reader.keysCompact'), 'Esc'], Math.max(0, width - displayWidth(matchBadge) - 3))) : ''
      lines[footerRow] = indentRow(margin, pairedLine(left, right, width), usable)
      return createFrame({ columns: safeCols, rows: safeHeight, lines, cursor: null })
    }

    const prefixPlain = `${t('reader.find')} ${glyphs.prompt} `
    const prefix = truncateAnsi(prefixPlain, Math.max(0, width - 3))
    const prefixWidth = displayWidth(prefix)
    const searchWidth = Math.max(0, width - prefixWidth)
    let cursorWidth = displayWidth(this.search.value.slice(0, this.search.cursor))
    let startOffset = 0
    const beforeCursor = this.search.value.slice(0, this.search.cursor)
    let offsetTracker = 0
    for (const segment of splitGraphemes(beforeCursor)) {
      if (cursorWidth < searchWidth) break
      offsetTracker += segment.length
      startOffset = offsetTracker
      cursorWidth -= displayWidth(segment)
    }
    this.lastSearchStartOffset = startOffset
    this.lastSearchPrefixWidth = prefixWidth
    let shownSearch = truncateAnsi(this.search.value.slice(startOffset), searchWidth)
    const sel = selectionRange(this.search)
    if (sel) {
      const localFrom = Math.max(0, sel.from - startOffset)
      const localTo = Math.max(localFrom, sel.to - startOffset)
      const colFrom = displayWidth(this.search.value.slice(startOffset, startOffset + localFrom))
      const colTo = displayWidth(this.search.value.slice(startOffset, startOffset + localTo))
      if (colTo > colFrom) shownSearch = paintSelectionRange(shownSearch, colFrom, Math.min(searchWidth, colTo), theme.selectionSgr())
    }
    lines[footerRow] = indentRow(margin, `${theme.focus(prefix)}${shownSearch}`, usable)
    const column = Math.min(safeCols - 1, margin + prefixWidth + cursorWidth)
    return createFrame({ columns: safeCols, rows: safeHeight, lines, cursor: { row: footerRow, column, visible: true } })
  }

  private findMatches(selectedId?: string): void {
    const needle = this.query.toLocaleLowerCase()
    this.matches = needle ? this.searchLines.flatMap(line => line.text.includes(needle) ? [line.row] : []) : []
    if (selectedId) this.selected = this.matches.findIndex(index => this.rows[index]?.id === selectedId)
    else if (this.selected >= this.matches.length) this.selected = -1
  }

  private reveal(index: number): void {
    this.viewport.scroll(index - this.viewport.offset, false)
  }

  private jumpMatch(direction: 1 | -1): void {
    if (!this.matches.length) return
    const count = this.matches.length
    this.selected = this.selected < 0
      ? (direction > 0 ? 0 : count - 1)
      : (this.selected + direction + count) % count
    this.reveal(this.matches[this.selected]!)
  }

  private jumpPrompt(direction: 1 | -1): void {
    const offset = this.viewport.offset
    const next = direction > 0
      ? this.prompts.find(index => index > offset)
      : this.prompts.findLast(index => index < offset)
    if (next !== undefined) this.reveal(next)
  }
}
