import type { AppCompositor } from './appCompositor.js'
import type { ActiveEditorRef, RequestState, TurnRecoveryState } from './appTypes.js'
import { requestOptions } from './approvalDialog.js'
import type { TerminalCommand } from './commands.js'
import type { ComposerController } from './composerController.js'
import {
  emptyEditor,
  layout,
  offsetAtVisualPosition,
  selectLogicalLineAtOffset,
  selectWordAtOffset,
  selectionRange,
} from './editorModel.js'
import type { NativeForm } from './forms.js'
import type { InputKey } from './input.js'
import { computeScreenGeometry } from './layout.js'
import {
  beginSelection,
  extractSelectedText,
  resolveSelectionBounds,
  updateSelection,
  type SelectableRow,
  type SelectionState,
  type SelectionSurface,
} from './selection.js'

export interface MouseSelectionBridge {
  readonly compositor: AppCompositor
  readonly composer: ComposerController
  getColumns: () => number
  getRows: () => number
  getForm: () => NativeForm | null
  getRequest: () => RequestState | null
  getTurnRecovery: () => TurnRecoveryState | null
  getShowShortcuts: () => boolean
  setShowShortcuts: (value: boolean) => void
  getActiveEditorRef: () => ActiveEditorRef
  commandSuggestions: () => TerminalCommand[]
  fileSuggestions: () => string[]
  copyTextToClipboards: (text: string, mode?: 'copy' | 'cut') => void
  toggleBlockDisclosure: (blockId: string, source: 'keyboard' | 'pointer') => void
  submit: () => void
  executeTurnRecovery: (actionIndex: number) => void
  answerRequest: (answer: string, reason?: string) => void
  invalidate: () => void
}

export class MouseSelectionController {
  selection: SelectionState | null = null
  private editorDragging = false
  private editorDragGranularity: 'char' | 'word' | 'line' = 'char'
  private editorDragSpan: { start: number; end: number } | null = null
  private selectionAutoScroll?: ReturnType<typeof setInterval>

  constructor(private readonly bridge: MouseSelectionBridge) {}

  stopAutoScroll(): void {
    if (this.selectionAutoScroll !== undefined) {
      clearInterval(this.selectionAutoScroll)
      this.selectionAutoScroll = undefined
    }
  }

  clear(): void {
    this.selection = null
    this.stopAutoScroll()
  }

  selectionSourceRows(surface: SelectionSurface | undefined = this.selection?.surface): readonly SelectableRow[] {
    const { compositor } = this.bridge
    if (surface === 'transcript') return compositor.renderedRows
    if (surface === 'approval') return compositor.lastApprovalBody?.rows ?? []
    if (surface === 'form') return compositor.lastFormRows
    return []
  }

  copyActiveScreenSelection(): boolean {
    const form = this.bridge.getForm()
    if (form?.hasSelection?.()) {
      const copied = form.copySelection?.() ?? ''
      return Boolean(copied)
    }
    if (!resolveSelectionBounds(this.selection)) return false
    const text = extractSelectedText(this.selection, this.selectionSourceRows())
    if (!text) return false
    this.bridge.copyTextToClipboards(text, 'copy')
    return true
  }

  private updateSelectionAutoScroll(screenRow: number): void {
    if (!this.selection?.dragging) {
      this.stopAutoScroll()
      return
    }
    const { compositor } = this.bridge
    const { viewport } = compositor
    const surface = this.selection.surface
    const margin = compositor.lastGeometry?.margin ?? 1
    const approvalBody = compositor.lastApprovalBody
    const request = this.bridge.getRequest()

    let topEdge = 0
    let bottomEdge = 0
    if (surface === 'transcript') {
      if (viewport.height < 1 || !compositor.renderedRows.length) {
        this.stopAutoScroll()
        return
      }
      topEdge = compositor.contentTop
      bottomEdge = topEdge + viewport.height - 1
    } else if (surface === 'approval' && approvalBody && request) {
      topEdge = approvalBody.screenTop
      bottomEdge = approvalBody.screenTop + Math.max(1, approvalBody.height) - 1
    } else {
      this.stopAutoScroll()
      return
    }

    const delta = screenRow <= topEdge
      ? (screenRow < topEdge ? -3 : -1)
      : screenRow >= bottomEdge
        ? (screenRow > bottomEdge ? 3 : 1)
        : 0

    if (!delta) {
      this.stopAutoScroll()
      return
    }
    if (this.selectionAutoScroll !== undefined) return

    this.selectionAutoScroll = setInterval(() => {
      if (!this.selection?.dragging) {
        this.stopAutoScroll()
        return
      }
      const sr = this.selection.screenRow
      const sc = this.selection.screenCol
      const m = compositor.lastGeometry?.margin ?? margin
      const rowsNow = compositor.renderedRows

      if (this.selection.surface === 'transcript' && rowsNow.length > 0 && viewport.height > 0) {
        const te = compositor.contentTop
        const be = te + viewport.height - 1
        const step = sr <= te ? (sr < te ? -3 : -1) : sr >= be ? (sr > be ? 3 : 1) : 0
        if (!step) { this.stopAutoScroll(); return }
        const before = viewport.offset
        viewport.scroll(step)
        const rel = Math.max(0, Math.min(viewport.height - 1, sr - te))
        const docRow = Math.max(0, Math.min(rowsNow.length - 1, viewport.offset + rel))
        this.selection = updateSelection(this.selection, rowsNow, docRow, Math.max(0, sc - m))
        if (viewport.offset !== before) this.bridge.invalidate()
        else this.stopAutoScroll()
        return
      }

      const curApprovalBody = compositor.lastApprovalBody
      const curRequest = this.bridge.getRequest()
      if (this.selection.surface === 'approval' && curApprovalBody && curRequest) {
        const te = curApprovalBody.screenTop
        const be = curApprovalBody.screenTop + Math.max(1, curApprovalBody.height) - 1
        const step = sr <= te ? -2 : sr >= be ? 2 : 0
        if (!step) { this.stopAutoScroll(); return }
        const maxScroll = Math.max(0, curApprovalBody.rows.length - curApprovalBody.height)
        const nextScroll = Math.max(0, Math.min(maxScroll, curRequest.scroll + step))
        if (nextScroll === curRequest.scroll) { this.stopAutoScroll(); return }
        curRequest.scroll = nextScroll
        const rel = Math.max(0, Math.min(Math.max(0, curApprovalBody.height - 1), sr - te))
        const docRow = Math.max(0, Math.min(curApprovalBody.rows.length - 1, nextScroll + rel))
        this.selection = updateSelection(this.selection, curApprovalBody.rows, docRow, Math.max(0, sc - m))
        this.bridge.invalidate()
        return
      }

      this.stopAutoScroll()
    }, 45)
  }

  private handleSingleClick(row: number, col: number): void {
    const { compositor, composer } = this.bridge
    const { viewport } = compositor
    const geo = compositor.lastGeometry ?? computeScreenGeometry(this.bridge.getColumns(), this.bridge.getRows(), 1)

    if (this.bridge.getShowShortcuts()) {
      this.bridge.setShowShortcuts(false)
      return
    }

    const turnRecovery = this.bridge.getTurnRecovery()
    if (turnRecovery && compositor.turnRecoveryRows.has(row)) {
      const idx = compositor.turnRecoveryRows.get(row)!
      if (turnRecovery.selected !== idx) {
        turnRecovery.selected = idx
      } else {
        this.bridge.executeTurnRecovery(idx)
      }
      return
    }

    const commands = this.bridge.commandSuggestions()
    if (commands.length && compositor.commandMenuRows.has(row)) {
      composer.commandSelection = compositor.commandMenuRows.get(row)!
      const selected = commands[composer.commandSelection]
      if (selected) {
        const before = composer.editor
        composer.editor = emptyEditor(`/${selected.name}${selected.name === 'rename' ? ' ' : ''}`)
        composer.editorHistory.record(before, composer.editor, 'discrete')
        composer.commandMenuClosed = true
        if (selected.name !== 'rename') this.bridge.submit()
      }
      return
    }

    const files = commands.length ? [] : this.bridge.fileSuggestions()
    if (files.length && compositor.commandMenuRows.has(row)) {
      const idx = compositor.commandMenuRows.get(row)!
      if (files[idx]) composer.applyMention(files[idx]!)
      return
    }

    const form = this.bridge.getForm()
    if (form) {
      form.handleClick?.(row - compositor.lastFormTopPad, Math.max(0, col - geo.margin))
      return
    }

    if (!viewport.following && row === compositor.lastActivityRow) {
      viewport.followTail()
      compositor.selectedBlockId = undefined
      return
    }

    const request = this.bridge.getRequest()
    const { contentTop, renderedRows } = compositor
    if (!viewport.following && row === 0 && contentTop === 1 && !request) {
      for (let idx = Math.min(viewport.range.start, renderedRows.length - 1); idx >= 0; idx--) {
        const targetRow = renderedRows[idx]
        if (targetRow?.kind === 'user') {
          let firstOfUser = idx
          while (firstOfUser > 0 && renderedRows[firstOfUser - 1]?.blockId === targetRow.blockId) firstOfUser--
          viewport.scroll(firstOfUser - viewport.offset)
          return
        }
      }
    }

    if (!request && !composer.editor.value && row === compositor.lastStatusRow && col <= 18) {
      this.bridge.setShowShortcuts(true)
      return
    }

    if (request?.mode === 'select' && compositor.approvalActionRows.has(row)) {
      const idx = compositor.approvalActionRows.get(row)!
      const options = requestOptions(request.value)
      const option = options[idx]
      if (option) {
        if (request.selected !== idx || !compositor.visibleRequestActions.has(idx)) {
          request.selected = idx
        } else if (option.value === 'deny') {
          request.mode = 'deny'
          request.editor = emptyEditor()
        } else {
          this.bridge.answerRequest(option.value)
        }
      }
      return
    }

    if (row >= contentTop && row < contentTop + viewport.height) {
      const hitRow = renderedRows[viewport.offset + row - contentTop]
      if (hitRow?.toggleable) {
        this.bridge.toggleBlockDisclosure(hitRow.blockId, 'pointer')
      }
    }
  }

  handleMouseEvent(key: InputKey): boolean {
    const form = this.bridge.getForm()
    if (form?.kind === 'diff') {
      if (key.name === 'mousedown' || key.name === 'mousedrag' || key.name === 'mouseup' || key.name === 'wheelup' || key.name === 'wheeldown') {
        form.handle(key)
        this.bridge.invalidate()
        return true
      }
    }

    const { compositor, composer } = this.bridge
    const { viewport } = compositor
    const row = key.row ?? 0
    const col = key.column ?? 0
    const columns = this.bridge.getColumns()
    const rows = this.bridge.getRows()
    const request = this.bridge.getRequest()
    const editorRef = this.bridge.getActiveEditorRef()
    const activeEditor = editorRef.get()
    const selectPanelMode = Boolean(request?.mode === 'select' || (form && !activeEditor))
    const baseGeo = computeScreenGeometry(columns, rows, 1)
    const inputLines = activeEditor && !editorRef.masked ? layout(activeEditor.value, baseGeo.inputWidth) : []
    const geo = compositor.lastGeometry ?? computeScreenGeometry(columns, rows, Math.max(1, inputLines.length))

    if (key.name === 'mousedown') {
      this.stopAutoScroll()

      if (!selectPanelMode && activeEditor && !editorRef.masked && row >= geo.editorTop && row < geo.bottomRule) {
        this.selection = null
        const visualRow = compositor.lastEditorStart + (row - geo.editorTop)
        const visualCol = Math.max(0, col - geo.textColumn)
        const offset = offsetAtVisualPosition(inputLines, visualRow, visualCol)
        const clicks = key.clickCount ?? 1
        this.editorDragging = true
        if (clicks === 3) {
          const lineSel = selectLogicalLineAtOffset(activeEditor.value, offset)
          const r = selectionRange(lineSel)
          this.editorDragGranularity = 'line'
          this.editorDragSpan = r ? { start: r.from, end: r.to } : { start: offset, end: offset }
          editorRef.set(lineSel)
        } else if (clicks === 2) {
          const wordSel = selectWordAtOffset(activeEditor.value, offset)
          const r = selectionRange(wordSel)
          this.editorDragGranularity = 'word'
          this.editorDragSpan = r ? { start: r.from, end: r.to } : { start: offset, end: offset }
          editorRef.set(wordSel)
        } else if (key.shift) {
          const anchor = activeEditor.anchor ?? activeEditor.cursor
          this.editorDragGranularity = 'char'
          this.editorDragSpan = { start: anchor, end: anchor }
          editorRef.set(anchor === offset ? { value: activeEditor.value, cursor: offset } : { value: activeEditor.value, cursor: offset, anchor })
        } else {
          this.editorDragGranularity = 'char'
          this.editorDragSpan = { start: offset, end: offset }
          editorRef.set({ value: activeEditor.value, cursor: offset })
        }
        this.bridge.invalidate()
        return true
      }

      this.editorDragging = false

      const contentCol = Math.max(0, col - geo.margin)
      if ((compositor.commandMenuRows.has(row) || compositor.turnRecoveryRows.has(row)) && (key.clickCount ?? 1) === 1 && !key.shift) {
        this.selection = null
        this.handleSingleClick(row, col)
        this.bridge.invalidate()
        return true
      }

      if (this.bridge.getShowShortcuts() && !key.shift) {
        this.selection = {
          surface: 'transcript',
          anchor: { row: 0, col: 0 },
          focus: { row: 0, col: 0 },
          granularity: 'char',
          dragging: false,
          moved: false,
          screenRow: row,
          screenCol: col,
        }
        this.bridge.invalidate()
        return true
      }

      const { lastFormRows, lastFormTopPad, lastApprovalBody, renderedRows, contentTop } = compositor
      if (form && lastFormRows.length > 0 && row >= lastFormTopPad && row < (selectPanelMode ? rows - 1 : geo.footerTop)) {
        const relRow = row - lastFormTopPad
        if ((key.clickCount ?? 1) === 2 && !key.shift && form.handleClick?.(relRow, contentCol)) {
          this.selection = null
          this.bridge.invalidate()
          return true
        }
        if (key.shift && this.selection?.surface === 'form') {
          this.selection = updateSelection({ ...this.selection, dragging: true }, lastFormRows, relRow, contentCol, row, col)
        } else {
          this.selection = beginSelection('form', lastFormRows, relRow, contentCol, row, col, key.clickCount ?? 1)
        }
        this.bridge.invalidate()
        return true
      }

      if (
        request
        && lastApprovalBody
        && !compositor.approvalActionRows.has(row)
        && row >= lastApprovalBody.screenTop
        && row < lastApprovalBody.screenTop + lastApprovalBody.height
      ) {
        const docRow = request.scroll + (row - lastApprovalBody.screenTop)
        if (key.shift && this.selection?.surface === 'approval') {
          this.selection = updateSelection({ ...this.selection, dragging: true }, lastApprovalBody.rows, docRow, contentCol, row, col)
        } else {
          this.selection = beginSelection('approval', lastApprovalBody.rows, docRow, contentCol, row, col, key.clickCount ?? 1)
        }
        this.bridge.invalidate()
        return true
      }

      if (!form && renderedRows.length > 0 && row >= contentTop && row < contentTop + viewport.height) {
        const docRow = Math.max(0, Math.min(renderedRows.length - 1, viewport.offset + (row - contentTop)))
        if (key.shift && this.selection?.surface === 'transcript') {
          this.selection = updateSelection({ ...this.selection, dragging: true }, renderedRows, docRow, contentCol, row, col)
        } else {
          const effectiveClicks = renderedRows[docRow]?.toggleable ? 1 : (key.clickCount ?? 1)
          this.selection = beginSelection('transcript', renderedRows, docRow, contentCol, row, col, effectiveClicks)
        }
        this.bridge.invalidate()
        return true
      }

      this.selection = {
        surface: 'transcript',
        anchor: { row: 0, col: 0 },
        focus: { row: 0, col: 0 },
        granularity: 'char',
        dragging: false,
        moved: false,
        screenRow: row,
        screenCol: col,
      }
      this.bridge.invalidate()
      return true
    }

    if (key.name === 'mousedrag') {
      if (this.editorDragging && activeEditor && !editorRef.masked) {
        if (inputLines.length > geo.editorHeight) {
          if (row < geo.editorTop) composer.editorScroll = Math.max(0, composer.editorScroll - 1)
          else if (row >= geo.bottomRule) composer.editorScroll = Math.min(inputLines.length - geo.editorHeight, composer.editorScroll + 1)
          composer.editorFollowCursor = false
        }
        const clampedEditorRow = Math.max(0, Math.min(geo.editorHeight - 1, row - geo.editorTop))
        const visualRow = Math.min(Math.max(0, inputLines.length - 1), compositor.lastEditorStart + clampedEditorRow)
        const visualCol = Math.max(0, col - geo.textColumn)
        const offset = offsetAtVisualPosition(inputLines, visualRow, visualCol)
        const baseSpan = this.editorDragSpan ?? { start: activeEditor.anchor ?? activeEditor.cursor, end: activeEditor.anchor ?? activeEditor.cursor }
        if (this.editorDragGranularity === 'word') {
          const target = selectWordAtOffset(activeEditor.value, offset)
          const tr = selectionRange(target) ?? { from: offset, to: offset }
          const anchor = tr.from < baseSpan.start ? baseSpan.end : baseSpan.start
          const focus = tr.from < baseSpan.start ? tr.from : tr.to
          editorRef.set(anchor === focus ? { value: activeEditor.value, cursor: focus } : { value: activeEditor.value, cursor: focus, anchor })
        } else if (this.editorDragGranularity === 'line') {
          const target = selectLogicalLineAtOffset(activeEditor.value, offset)
          const tr = selectionRange(target) ?? { from: offset, to: offset }
          const anchor = tr.from < baseSpan.start ? baseSpan.end : baseSpan.start
          const focus = tr.from < baseSpan.start ? tr.from : tr.to
          editorRef.set(anchor === focus ? { value: activeEditor.value, cursor: focus } : { value: activeEditor.value, cursor: focus, anchor })
        } else {
          const anchor = baseSpan.start
          editorRef.set(anchor === offset ? { value: activeEditor.value, cursor: offset } : { value: activeEditor.value, cursor: offset, anchor })
        }
        this.bridge.invalidate()
        return true
      }

      if (this.selection?.dragging) {
        const contentCol = Math.max(0, col - geo.margin)
        const { renderedRows, lastApprovalBody, lastFormRows } = compositor
        if (this.selection.surface === 'transcript' && renderedRows.length > 0) {
          const rel = Math.max(0, Math.min(Math.max(0, viewport.height - 1), row - compositor.contentTop))
          const docRow = Math.max(0, Math.min(renderedRows.length - 1, viewport.offset + rel))
          this.selection = updateSelection(this.selection, renderedRows, docRow, contentCol, row, col)
          this.updateSelectionAutoScroll(row)
        } else if (this.selection.surface === 'approval' && lastApprovalBody && request) {
          const rel = Math.max(0, Math.min(Math.max(0, lastApprovalBody.height - 1), row - lastApprovalBody.screenTop))
          const docRow = Math.max(0, Math.min(lastApprovalBody.rows.length - 1, request.scroll + rel))
          this.selection = updateSelection(this.selection, lastApprovalBody.rows, docRow, contentCol, row, col)
          this.updateSelectionAutoScroll(row)
        } else if (this.selection.surface === 'form' && lastFormRows.length > 0) {
          const rel = Math.max(0, Math.min(lastFormRows.length - 1, row - compositor.lastFormTopPad))
          this.selection = updateSelection(this.selection, lastFormRows, rel, contentCol, row, col)
        }
        this.bridge.invalidate()
        return true
      }
      return false
    }

    if (key.name === 'mouseup') {
      this.stopAutoScroll()
      if (this.editorDragging) {
        this.editorDragging = false
        this.bridge.invalidate()
        return true
      }
      if (this.selection) {
        if (resolveSelectionBounds(this.selection)) {
          this.selection = { ...this.selection, dragging: false }
          this.copyActiveScreenSelection()
        } else {
          const clickRow = key.row ?? this.selection.screenRow
          const clickCol = key.column ?? this.selection.screenCol
          this.selection = null
          this.handleSingleClick(clickRow, clickCol)
        }
        this.bridge.invalidate()
        return true
      }
      return false
    }

    if (key.name === 'wheelup' || key.name === 'wheeldown') {
      const dir = key.name === 'wheelup' ? -1 : 1
      const commands = this.bridge.commandSuggestions()
      const files = commands.length ? [] : this.bridge.fileSuggestions()
      const menuTotal = commands.length || files.length
      if (menuTotal > 0 && key.row !== undefined && compositor.commandMenuRows.has(key.row)) {
        composer.commandSelection = (composer.commandSelection + menuTotal + dir) % menuTotal
        if (commands.length) composer.commandMenuMoved = true
        this.bridge.invalidate()
        return true
      }
      if (form) {
        form.handle(key)
        this.bridge.invalidate()
        return true
      }
      const { lastApprovalBody } = compositor
      const approvalTop = lastApprovalBody ? lastApprovalBody.screenTop - 2 : Infinity
      if (request && (key.ctrl || (key.row !== undefined && key.row >= approvalTop) || this.selection?.surface === 'approval')) {
        const bodyCount = lastApprovalBody?.rows.length ?? 0
        const bodyHeight = lastApprovalBody?.height ?? 1
        const maxScroll = Math.max(0, bodyCount - bodyHeight)
        request.scroll = Math.max(0, Math.min(maxScroll, request.scroll + dir * 3))
        if (this.selection?.dragging && this.selection.surface === 'approval' && lastApprovalBody) {
          const rel = Math.max(0, Math.min(Math.max(0, bodyHeight - 1), this.selection.screenRow - lastApprovalBody.screenTop))
          const docRow = Math.max(0, Math.min(bodyCount - 1, request.scroll + rel))
          this.selection = updateSelection(this.selection, lastApprovalBody.rows, docRow, Math.max(0, this.selection.screenCol - geo.margin))
        }
        this.bridge.invalidate()
        return true
      }
      if (
        !selectPanelMode
        && editorRef.isMainComposer
        && inputLines.length > geo.editorHeight
        && key.row !== undefined
        && key.row >= geo.topRule
        && key.row <= geo.bottomRule
      ) {
        const maxEditorScroll = Math.max(0, inputLines.length - geo.editorHeight)
        composer.editorScroll = Math.max(0, Math.min(maxEditorScroll, compositor.lastEditorStart + dir * 2))
        composer.editorFollowCursor = false
        this.bridge.invalidate()
        return true
      }
      if (viewport.total > viewport.height || !viewport.following) {
        viewport.scroll(dir * 3)
      }
      const { renderedRows } = compositor
      if (this.selection?.dragging && this.selection.surface === 'transcript' && renderedRows.length > 0) {
        const rel = Math.max(0, Math.min(Math.max(0, viewport.height - 1), this.selection.screenRow - compositor.contentTop))
        const docRow = Math.max(0, Math.min(renderedRows.length - 1, viewport.offset + rel))
        this.selection = updateSelection(this.selection, renderedRows, docRow, Math.max(0, this.selection.screenCol - geo.margin))
      }
      this.bridge.invalidate()
      return true
    }

    return false
  }
}
