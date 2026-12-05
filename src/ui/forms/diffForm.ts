import type { TerminalHost } from '../../host/terminalHost'
import { t } from '../../i18n'
import type { WorkspaceDiffSnapshot } from '../../host/diffSnapshot'
import type { EditorState } from '../editorModel.js'
import type { InputKey } from '../input.js'
import { dashedRule, pairedLine } from '../layout.js'
import { renderDiffLine } from '../screenPresentation.js'
import {
  applyRowSelectionHighlight,
  beginSelection,
  extractSelectedText,
  resolveSelectionBounds,
  updateSelection,
  type SelectableRow,
  type SelectionState,
} from '../selection.js'
import { inferLanguageFromPath } from '../syntax.js'
import { glyphs, theme } from '../theme.js'
import {
  clampWindowStart,
  clip,
  formatOptionRow,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

export class DiffForm implements NativeForm {
  readonly kind = 'diff' as const
  editor: EditorState | null = null
  readonly masked = false
  readonly editorLabel = ''
  private snapshot: WorkspaceDiffSnapshot | null = null
  private selectedFile = 0
  private lineScroll = 0
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly fileScroll: ScrollWindowState = {}
  private diffTopRow = 0
  private diffViewportHeight = 0
  private lastTopPad = 1
  private lastMargin = 1
  private renderedAllDiffRows: SelectableRow[] = []
  private selection: SelectionState | null = null
  private autoScrollTimer?: ReturnType<typeof setInterval>

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) {
    void this.host.workspaceDiff().then(result => {
      if (this.disposed) return
      this.snapshot = result
      this.callbacks.onChange()
    })
  }

  get footerHint(): string { return t('diff.hint') }

  hasSelection(): boolean {
    return Boolean(resolveSelectionBounds(this.selection))
  }

  copySelection(): string {
    if (!resolveSelectionBounds(this.selection)) return ''
    const text = extractSelectedText(this.selection, this.renderedAllDiffRows)
    if (text) this.callbacks.onCopy?.(text)
    return text
  }

  clearSelection(): boolean {
    if (!resolveSelectionBounds(this.selection)) return false
    this.selection = null
    this.callbacks.onChange()
    return true
  }

  private stopAutoScroll(): void {
    if (this.autoScrollTimer !== undefined) {
      clearInterval(this.autoScrollTimer)
      this.autoScrollTimer = undefined
    }
  }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    this.lastTopPad = height + 1 >= 10 ? 1 : 0
    this.lastMargin = width >= 35 ? 1 : 0
    const limit = Math.max(0, Math.floor(height))
    if (!limit) return []
    if (!this.snapshot) {
      return clip([theme.focusBold(t('diff.title')), '', `${theme.brand('✢')} ${theme.muted(t('diff.loading'))}`].slice(0, limit), width)
    }
    if (!this.snapshot.gitAvailable) {
      return clip([theme.focusBold(t('diff.title')), '', theme.muted(t('diff.notGit'))].slice(0, limit), width)
    }
    if (!this.snapshot.files.length) {
      const branch = this.snapshot.branch ? theme.muted(this.snapshot.branch) : ''
      return clip([pairedLine(theme.focusBold(t('diff.title')), branch, width), '', `${theme.ok(glyphs.tick)} ${theme.muted(t('diff.clean'))}`].slice(0, limit), width)
    }

    const files = this.snapshot.files
    const activeIdx = Math.max(0, Math.min(this.selectedFile, files.length - 1))
    const activeFile = files[activeIdx]!
    const summaryRight = [
      this.snapshot.branch ? theme.muted(this.snapshot.branch) : '',
      theme.add(`+${this.snapshot.totalAdded}`),
      theme.remove(`-${this.snapshot.totalRemoved}`),
    ].filter(Boolean).join(' ')
    const header = pairedLine(
      `${theme.focusBold(t('diff.title'))} ${theme.muted(`(${activeIdx + 1}/${files.length})`)}`,
      summaryRight,
      width,
    )

    const fileListBudget = Math.min(files.length, Math.max(1, Math.min(4, Math.floor((limit - 3) / 3))))
    const fileStart = clampWindowStart(activeIdx, files.length, fileListBudget, this.fileScroll)
    const fileRows = files.slice(fileStart, fileStart + fileListBudget).map((file, offset) => {
      const idx = fileStart + offset
      this.rowMap.set(1 + offset, idx)
      const selected = idx === activeIdx
      const badgePaint = file.status === 'A' || file.status === '?' ? theme.ok : file.status === 'D' ? theme.error : theme.warning
      const stats = `${file.added ? theme.add(`+${file.added}`) : ''}${file.added && file.removed ? ' ' : ''}${file.removed ? theme.remove(`-${file.removed}`) : ''}`
      return formatOptionRow(selected, badgePaint(file.status), plain(file.path), stats, width)
    })

    const chromeRows = [header, ...fileRows, dashedRule(width, theme.muted)]
    this.diffTopRow = chromeRows.length
    const diffBudget = Math.max(0, limit - chromeRows.length)
    this.diffViewportHeight = diffBudget
    if (diffBudget <= 0) return clip(chromeRows.slice(0, limit), width)

    const lang = inferLanguageFromPath(activeFile.path)
    this.renderedAllDiffRows = activeFile.lines.map(line => ({ text: renderDiffLine(line, width, lang) }))
    const maxScroll = Math.max(0, activeFile.lines.length - diffBudget)
    this.lineScroll = Math.max(0, Math.min(this.lineScroll, maxScroll))
    const slice = this.renderedAllDiffRows.slice(this.lineScroll, this.lineScroll + diffBudget)
    const diffRendered = slice.length
      ? slice.map((item, offset) => applyRowSelectionHighlight(this.selection, this.lineScroll + offset, item.text, width))
      : [theme.muted(`  ${t('diff.binaryOrEmpty')}`)]

    return [...clip(chromeRows, width), ...diffRendered].slice(0, limit)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const fileIdx = this.rowMap.get(relRow)
    if (fileIdx !== undefined && this.snapshot?.files[fileIdx]) {
      this.selectedFile = fileIdx
      this.lineScroll = 0
      this.selection = null
      this.callbacks.onChange()
      return true
    }
    return false
  }

  private updateAutoScroll(relRow: number): void {
    const topEdge = this.diffTopRow
    const bottomEdge = this.diffTopRow + Math.max(1, this.diffViewportHeight) - 1
    const delta = relRow <= topEdge ? -2 : relRow >= bottomEdge ? 2 : 0
    if (!delta || !this.selection?.dragging || !this.renderedAllDiffRows.length) {
      this.stopAutoScroll()
      return
    }
    if (this.autoScrollTimer !== undefined) return
    this.autoScrollTimer = setInterval(() => {
      if (!this.selection?.dragging || !this.renderedAllDiffRows.length) {
        this.stopAutoScroll()
        return
      }
      const curRel = this.selection.screenRow - this.lastTopPad
      const step = curRel <= this.diffTopRow ? -2 : curRel >= this.diffTopRow + Math.max(1, this.diffViewportHeight) - 1 ? 2 : 0
      if (!step) {
        this.stopAutoScroll()
        return
      }
      const maxScroll = Math.max(0, this.renderedAllDiffRows.length - this.diffViewportHeight)
      const nextScroll = Math.max(0, Math.min(maxScroll, this.lineScroll + step))
      if (nextScroll === this.lineScroll) {
        this.stopAutoScroll()
        return
      }
      this.lineScroll = nextScroll
      const localDiffRow = Math.max(0, Math.min(Math.max(0, this.diffViewportHeight - 1), curRel - this.diffTopRow))
      const docRow = Math.max(0, Math.min(this.renderedAllDiffRows.length - 1, this.lineScroll + localDiffRow))
      const docCol = Math.max(0, this.selection.screenCol - this.lastMargin)
      this.selection = updateSelection(this.selection, this.renderedAllDiffRows, docRow, docCol)
      this.callbacks.onChange()
    }, 45)
  }

  handle(key: InputKey): void {
    if (this.disposed || key.paste) return
    const files = this.snapshot?.files ?? []

    if (key.name === 'mousedown' && key.row !== undefined && files.length) {
      const relRow = key.row - this.lastTopPad
      const col = key.column ?? 0
      if (this.rowMap.has(relRow) && (key.clickCount ?? 1) === 1 && !key.shift) {
        this.handleClick(relRow)
        return
      }
      if (this.renderedAllDiffRows.length && relRow >= this.diffTopRow) {
        const localRow = Math.max(0, Math.min(Math.max(0, this.diffViewportHeight - 1), relRow - this.diffTopRow))
        const docRow = Math.max(0, Math.min(this.renderedAllDiffRows.length - 1, this.lineScroll + localRow))
        const docCol = Math.max(0, col - this.lastMargin)
        if (key.shift && this.selection) {
          this.selection = updateSelection({ ...this.selection, dragging: true }, this.renderedAllDiffRows, docRow, docCol, key.row, col)
        } else {
          this.selection = beginSelection('diff', this.renderedAllDiffRows, docRow, docCol, key.row, col, key.clickCount ?? 1)
        }
        this.callbacks.onChange()
        return
      }
    }

    if (key.name === 'mousedrag' && key.row !== undefined && this.selection?.dragging) {
      const relRow = key.row - this.lastTopPad
      const col = key.column ?? 0
      const localRow = Math.max(0, Math.min(Math.max(0, this.diffViewportHeight - 1), relRow - this.diffTopRow))
      const docRow = Math.max(0, Math.min(this.renderedAllDiffRows.length - 1, this.lineScroll + localRow))
      const docCol = Math.max(0, col - this.lastMargin)
      this.selection = updateSelection(this.selection, this.renderedAllDiffRows, docRow, docCol, key.row, col)
      this.updateAutoScroll(relRow)
      this.callbacks.onChange()
      return
    }

    if (key.name === 'mouseup') {
      this.stopAutoScroll()
      if (this.selection) {
        if (resolveSelectionBounds(this.selection)) {
          this.selection = { ...this.selection, dragging: false }
          this.copySelection()
        } else {
          this.selection = null
        }
        this.callbacks.onChange()
      }
      return
    }

    if (key.name === 'escape') {
      if (this.clearSelection()) return
      this.callbacks.onClose()
      return
    }
    if (!files.length) return
    if (key.name === 'up' || (key.name === 'tab' && key.shift) || key.text === '[') {
      this.selectedFile = (this.selectedFile + files.length - 1) % files.length
      this.lineScroll = 0
      this.selection = null
    } else if (key.name === 'down' || (key.name === 'tab' && !key.shift) || key.text === ']') {
      this.selectedFile = (this.selectedFile + 1) % files.length
      this.lineScroll = 0
      this.selection = null
    } else if (key.name === 'wheelup' || key.name === 'wheeldown') {
      const relRow = key.row !== undefined ? key.row - this.lastTopPad : this.diffTopRow
      if (!this.selection?.dragging && relRow >= 1 && relRow < this.diffTopRow - 1 && files.length > 1) {
        this.selectedFile = (this.selectedFile + files.length + (key.name === 'wheelup' ? -1 : 1)) % files.length
        this.lineScroll = 0
        this.selection = null
      } else {
        const delta = key.name === 'wheelup' ? -4 : 4
        this.lineScroll = Math.max(0, this.lineScroll + delta)
        if (this.selection?.dragging && this.renderedAllDiffRows.length) {
          const curRel = Math.max(0, Math.min(Math.max(0, this.diffViewportHeight - 1), this.selection.screenRow - this.lastTopPad - this.diffTopRow))
          const docRow = Math.max(0, Math.min(this.renderedAllDiffRows.length - 1, this.lineScroll + curRel))
          const docCol = Math.max(0, this.selection.screenCol - this.lastMargin)
          this.selection = updateSelection(this.selection, this.renderedAllDiffRows, docRow, docCol)
        }
      }
    } else if (key.name === 'pageup' || key.text === 'k') {
      this.lineScroll = Math.max(0, this.lineScroll - (key.text === 'k' ? 2 : 6))
    } else if (key.name === 'pagedown' || key.text === 'j') {
      this.lineScroll += key.text === 'j' ? 2 : 6
    }
    this.callbacks.onChange()
  }

  dispose(): void {
    this.disposed = true
    this.stopAutoScroll()
    this.selection = null
  }
}
