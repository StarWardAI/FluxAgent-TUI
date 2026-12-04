import type { TerminalHost } from '../host/terminalHost'
import { t } from '../i18n'
import type { AppCompositor } from './appCompositor.js'
import {
  DIRECT_COMMAND_NAMES,
  DOUBLE_ESCAPE_MS,
  type ActiveEditorRef,
  type FormKind,
  type RequestState,
  type Tone,
  type TurnRecoveryState,
} from './appTypes.js'
import { matchCommands, type TerminalCommand } from './commands.js'
import type { ComposerController } from './composerController.js'
import { editInput } from './editorInput.js'
import {
  backspace,
  clearSelection,
  deleteSelection,
  emptyEditor,
  insert,
  selectedText,
  selectionRange,
} from './editorModel.js'
import type { NativeForm } from './forms.js'
import type { InputKey } from './input.js'
import type { MouseSelectionController } from './mouseSelectionController.js'
import { atomicBackspaceChip, atomicDeleteChip, expandChipAtCursor } from './pastedChips.js'
import { resolveSelectionBounds } from './selection.js'
import type { TranscriptState } from './transcript.js'
import type { TranscriptReader } from './transcriptReader.js'
import { vimKey } from './vim.js'

export interface KeybindingHostBridge {
  readonly host: TerminalHost
  readonly compositor: AppCompositor
  readonly composer: ComposerController
  readonly mouse: MouseSelectionController
  getInputWidth: () => number
  getTranscript: () => TranscriptState
  getReader: () => TranscriptReader | undefined
  closeReader: () => void
  openReader: () => void
  getForm: () => NativeForm | null
  closeForm: () => void
  openForm: (kind: FormKind) => void
  getRequest: () => RequestState | null
  handleRequest: (key: InputKey) => void
  getShowShortcuts: () => boolean
  setShowShortcuts: (value: boolean) => void
  getTurnRecovery: () => TurnRecoveryState | null
  clearTurnRecovery: () => void
  executeTurnRecovery: (actionIndex: number) => void
  getBusy: () => boolean
  getShellCommand: () => string | null
  getQueueCount: () => number
  getActiveEditorRef: () => ActiveEditorRef
  commandSuggestions: () => TerminalCommand[]
  fileSuggestions: () => string[]
  flushStreamBuffer: () => void
  onInvalidateCallback?: () => void
  onExit: () => void
  armCtrlCExit: () => void
  triggerSystemPaste: () => void
  copyTextToClipboards: (text: string, mode?: 'copy' | 'cut') => void
  copyFromTranscript: (arg?: string) => void
  launchExternalEditor: () => boolean
  submit: () => void
  toggle: (kind: 'tool' | 'thinking') => void
  selectTool: (direction: -1 | 1) => void
  notice: (tone: Tone, text: string) => void
  report: (error: unknown) => void
  invalidate: () => void
  draw: () => void
}

export class KeybindingDispatcher {
  private lastEscapeAt = 0
  private ctrlXArmedAt = 0

  constructor(private readonly ctx: KeybindingHostBridge) {}

  handle(key: InputKey): void {
    const { ctx } = this
    const { compositor, composer, mouse, host } = ctx
    const { viewport } = compositor
    ctx.flushStreamBuffer()

    if (key.name === 'themechange') {
      compositor.clearCaches()
      ctx.onInvalidateCallback?.()
      ctx.draw()
      return
    }
    if (key.ctrl && key.name === 'l') {
      ctx.onInvalidateCallback?.()
      ctx.draw()
      return
    }

    const form = ctx.getForm()

    const reader = ctx.getReader()
    if (reader) {
      if (reader.handle(key) === 'close') ctx.closeReader()
      ctx.invalidate()
      return
    }

    if (composer.historySearch) {
      composer.handleHistorySearch(key, ctx.getInputWidth(), ctx.getTranscript(), compositor.historySearchRows, () => ctx.triggerSystemPaste())
      ctx.invalidate()
      return
    }

    const isPasteShortcut = !key.paste && (
      (key.ctrl && key.name === 'v')
      || (key.super && key.name === 'v')
      || (key.alt && !key.ctrl && key.text === 'v')
      || key.name === 'middleclick'
    )
    if (isPasteShortcut) {
      ctx.triggerSystemPaste()
      return
    }

    if (mouse.handleMouseEvent(key)) return

    if (ctx.getShowShortcuts()) {
      if (!key.paste && (key.name === 'escape' || key.name === 'click' || (key.ctrl && key.name === 'c') || key.text === '?')) {
        ctx.setShowShortcuts(false)
      }
      ctx.invalidate()
      return
    }

    const hasScreenSelection = Boolean(resolveSelectionBounds(mouse.selection) || form?.hasSelection?.())
    if (hasScreenSelection && !key.paste) {
      const copyWithKey = ((key.ctrl || key.super) && (key.name === 'c' || key.name === 'y'))
        || (!composer.editor.value && !form?.editor && !key.ctrl && !key.alt && key.text === 'y')
      if (copyWithKey) {
        mouse.copyActiveScreenSelection()
        if ((key.ctrl || key.super) && key.name === 'c') {
          mouse.selection = null
          form?.clearSelection?.()
        }
        ctx.invalidate()
        return
      }
      if (key.name === 'escape') {
        if (!form?.clearSelection?.()) mouse.selection = null
        ctx.invalidate()
        return
      }
    }

    const activeEditorRef = ctx.getActiveEditorRef()
    const currentEditor = activeEditorRef.get()
    if (!key.paste && (key.ctrl || key.super) && key.name === 'c' && currentEditor && !activeEditorRef.masked && selectionRange(currentEditor)) {
      const text = selectedText(currentEditor)
      if (text) ctx.copyTextToClipboards(text, 'copy')
      activeEditorRef.set(clearSelection(currentEditor))
      ctx.invalidate()
      return
    }

    if (key.ctrl && key.name === 'c') {
      if (form) { ctx.closeForm(); return }
      if (ctx.getBusy()) { host.stop(); return }
      if (ctx.getShellCommand()) { host.stopShell(); return }
      if (composer.editor.value) {
        composer.editorHistory.record(composer.editor, emptyEditor(), 'discrete')
        composer.editor = emptyEditor()
        composer.editorScroll = 0
        composer.editorFollowCursor = true
        composer.draftSubmitOptions = undefined
        ctx.invalidate()
        return
      }
      ctx.armCtrlCExit()
      return
    }

    if (key.ctrl && key.name === 'd' && !composer.editor.value && !form?.editor?.value) {
      ctx.onExit()
      return
    }
    if (form) {
      form.handle(key)
      ctx.invalidate()
      return
    }

    const request = ctx.getRequest()
    if (!request && !key.paste) {
      if (this.ctrlXArmedAt > 0) {
        const armed = Date.now() - this.ctrlXArmedAt <= 1_500
        this.ctrlXArmedAt = 0
        if (armed && ((key.ctrl && key.name === 'e') || (!key.ctrl && !key.alt && key.text === 'e'))) {
          ctx.launchExternalEditor()
          ctx.invalidate()
          return
        }
      }
      if ((key.ctrl || key.super) && key.name === 'x') {
        if (selectionRange(composer.editor)) {
          const cutText = selectedText(composer.editor)
          const before = composer.editor
          composer.editor = deleteSelection(composer.editor)
          composer.editorHistory.record(before, composer.editor, 'discrete')
          composer.editorFollowCursor = true
          if (cutText) ctx.copyTextToClipboards(cutText, 'cut')
          ctx.invalidate()
          return
        }
        if (key.ctrl) {
          this.ctrlXArmedAt = Date.now()
          return
        }
      }
      if (((key.ctrl || key.super) && key.name === 'z' && !key.shift) || (key.ctrl && key.name === '_')) {
        const restored = composer.editorHistory.undo(composer.editor)
        if (restored) { composer.editor = restored; composer.editorFollowCursor = true; ctx.invalidate() }
        return
      }
      if (((key.ctrl || key.super) && key.name === 'z' && key.shift) || (key.alt && !key.ctrl && (key.text === 'z' || key.text === 'Z'))) {
        const redone = composer.editorHistory.redo(composer.editor)
        if (redone) { composer.editor = redone; composer.editorFollowCursor = true; ctx.invalidate() }
        return
      }
      if (key.ctrl && key.name === 'y') { ctx.copyFromTranscript(''); ctx.invalidate(); return }
      if (key.alt && key.text === 'o') { ctx.openReader(); ctx.invalidate(); return }
      if (key.ctrl && key.name === 's') { composer.stashDraft((tone, msg) => ctx.notice(tone, msg)); ctx.invalidate(); return }
      if (key.ctrl && key.name === 'g') {
        const expanded = expandChipAtCursor(composer.editor, composer.pastedSnippets)
        if (expanded) {
          composer.editorHistory.record(composer.editor, expanded, 'discrete')
          composer.editor = expanded
          composer.editorFollowCursor = true
          ctx.invalidate()
          return
        }
      }
      if (key.ctrl && key.name === 'r') {
        composer.openHistorySearch(ctx.getTranscript())
        ctx.invalidate()
        return
      }
      if (!composer.editor.value && !key.ctrl && !key.alt && key.text === '?') {
        ctx.setShowShortcuts(true)
        ctx.invalidate()
        return
      }
      if (
        !composer.editor.value
        && viewport.following
        && (ctx.getQueueCount() || compositor.queueWasPresented)
        && !key.ctrl
        && !key.alt
        && !key.shift
        && key.name === 'up'
      ) {
        if (!composer.recallQueue(host)) ctx.notice('info', t('input.queueGone'))
        ctx.invalidate()
        return
      }
    }

    if (!request && key.paste && key.text) {
      if (composer.handleComposerPaste(host, key.text)) {
        ctx.invalidate()
        return
      }
    }

    const commands = ctx.commandSuggestions()
    if (commands.length && !key.ctrl && !key.alt && !key.shift && !key.paste) {
      if (key.name === 'up' || key.name === 'down') {
        composer.commandSelection = (composer.commandSelection + commands.length + (key.name === 'up' ? -1 : 1)) % commands.length
        composer.commandMenuMoved = true
        ctx.invalidate()
        return
      }
      if (key.name === 'tab' || key.name === 'enter') {
        const typedCmd = composer.editor.value.slice(1).trim().toLowerCase()
        if (key.name === 'enter' && !composer.commandMenuMoved && DIRECT_COMMAND_NAMES.has(typedCmd)) {
          composer.commandMenuClosed = true
          ctx.submit()
          ctx.invalidate()
          return
        }
        const selected = commands[Math.min(composer.commandSelection, commands.length - 1)]!
        composer.editor = emptyEditor(`/${selected.name}${key.name === 'tab' || selected.name === 'rename' ? ' ' : ''}`)
        composer.commandMenuClosed = true
        if (key.name === 'enter' && selected.name !== 'rename') ctx.submit()
        ctx.invalidate()
        return
      }
      if (key.name === 'escape') {
        composer.commandMenuClosed = true
        ctx.invalidate()
        return
      }
    }

    const turnRecovery = ctx.getTurnRecovery()
    const inputWidth = ctx.getInputWidth()
    if (host.settings.vim && !request && !turnRecovery) {
      const before = composer.editor
      const result = vimKey(composer.editor, composer.vim, key, inputWidth)
      composer.vim = result.vim
      if (!result.passthrough) {
        if (result.history) composer.browseHistory(result.history, inputWidth)
        else {
          composer.editorHistory.record(before, result.editor, 'discrete')
          composer.editor = result.editor
          composer.editorFollowCursor = true
        }
        if (result.submit) ctx.submit()
        ctx.invalidate()
        return
      }
    }

    const files = commands.length ? [] : ctx.fileSuggestions()
    if (files.length && !key.ctrl && !key.alt && !key.shift && !key.paste) {
      if (key.name === 'up' || key.name === 'down') {
        composer.commandSelection = (composer.commandSelection + files.length + (key.name === 'up' ? -1 : 1)) % files.length
        ctx.invalidate()
        return
      }
      if (key.name === 'tab' || key.name === 'enter') {
        composer.applyMention(files[Math.min(composer.commandSelection, files.length - 1)]!)
        ctx.invalidate()
        return
      }
      if (key.name === 'escape') {
        composer.commandMenuClosed = true
        ctx.invalidate()
        return
      }
    }

    if (
      turnRecovery
      && !composer.editor.value
      && !ctx.getBusy()
      && !ctx.getShellCommand()
      && !form
      && !request
      && !commands.length
      && !files.length
    ) {
      if (!key.paste && key.name === 'escape') { ctx.clearTurnRecovery(); ctx.invalidate(); return }
      if (!key.paste && !key.ctrl && !key.alt && !key.shift && (key.name === 'up' || key.name === 'down')) {
        turnRecovery.selected = (turnRecovery.selected + 4 + (key.name === 'up' ? -1 : 1)) % 4
        ctx.invalidate()
        return
      }
      if (!key.paste && !key.ctrl && !key.alt && !key.shift && key.name === 'enter') {
        ctx.executeTurnRecovery(turnRecovery.selected)
        ctx.invalidate()
        return
      }
      if (!key.paste && !key.ctrl && !key.alt && key.name === 'text' && /^[1-4]$/.test(key.text ?? '')) {
        const idx = Number(key.text) - 1
        turnRecovery.selected = idx
        ctx.executeTurnRecovery(idx)
        ctx.invalidate()
        return
      }
      if ((key.name === 'text' && key.text) || key.paste) ctx.clearTurnRecovery()
    }

    const beforeEdit = composer.editor
    const previousInput = composer.editor.value
    if (key.name === 'pageup' || key.name === 'pagedown') {
      const direction = key.name === 'pageup' ? -1 : 1
      const delta = direction * Math.max(1, viewport.height - 2)
      if (request && key.ctrl) request.scroll = Math.max(0, request.scroll + delta)
      else if (viewport.total > viewport.height || !viewport.following) viewport.scroll(delta)
    } else if (key.ctrl && key.name === 'home') {
      if (viewport.total > viewport.height || !viewport.following) viewport.scroll(-viewport.total)
    } else if (key.ctrl && key.name === 'end') {
      viewport.followTail()
      compositor.selectedBlockId = undefined
    } else if (key.ctrl && key.name === 'o') {
      ctx.toggle('tool')
      return
    } else if (key.ctrl && key.name === 't') {
      ctx.toggle('thinking')
      return
    } else if (key.alt && (key.name === 'up' || key.name === 'down')) {
      ctx.selectTool(key.name === 'up' ? -1 : 1)
      return
    } else if (request) {
      ctx.handleRequest(key)
    } else if (key.name === 'tab' && key.shift) {
      try { host.cyclePermissionMode() } catch (error) { ctx.report(error) }
    } else if (key.name === 'escape') {
      if (selectionRange(composer.editor)) {
        composer.editor = clearSelection(composer.editor)
      } else if (!viewport.following) {
        viewport.followTail()
        compositor.selectedBlockId = undefined
      } else if (ctx.getBusy()) {
        host.stop()
      } else if (ctx.getShellCommand()) {
        host.stopShell()
      } else if (!composer.editor.value) {
        compositor.selectedBlockId = undefined
        const now = Date.now()
        if (now - this.lastEscapeAt < DOUBLE_ESCAPE_MS) {
          this.lastEscapeAt = 0
          ctx.openForm('rewind')
        } else {
          this.lastEscapeAt = now
        }
      }
    } else if (key.name === 'enter' && !key.alt && !key.shift && !key.paste) {
      if (composer.editor.value.slice(0, composer.editor.cursor).endsWith('\\')) {
        composer.editor = insert(backspace(composer.editor), '\n')
        composer.editorHistory.record(beforeEdit, composer.editor, 'discrete')
        composer.editorFollowCursor = true
      } else {
        ctx.submit()
      }
    } else if ((key.name === 'up' || key.name === 'down') && !key.ctrl && !key.alt && !key.shift) {
      composer.browseHistory(key.name === 'up' ? -1 : 1, inputWidth)
      composer.editorFollowCursor = true
    } else if (key.name === 'tab' && !key.ctrl && !key.alt && !key.shift && !key.paste) {
      if (composer.editor.value.startsWith('/')) {
        const matches = matchCommands(composer.editor.value.slice(1), host.skills())
        if (matches.length === 1) composer.editor = emptyEditor(`/${matches[0]!.name} `)
      } else {
        const ghost = composer.computeInlineGhost(composer.editor.value, composer.editor.cursor, [])
        if (ghost) composer.editor = emptyEditor(composer.editor.value + ghost)
      }
      composer.editorHistory.record(beforeEdit, composer.editor, 'discrete')
      composer.editorFollowCursor = true
    } else if (key.name === 'backspace' && !key.ctrl && !key.alt && !key.paste && !selectionRange(composer.editor)) {
      composer.editor = atomicBackspaceChip(composer.editor, composer.knownChips()) ?? editInput(composer.editor, key, inputWidth, true)
      composer.editorHistory.record(beforeEdit, composer.editor, 'discrete')
      composer.editorFollowCursor = true
    } else if (key.name === 'delete' && !key.ctrl && !key.alt && !key.paste && !selectionRange(composer.editor)) {
      composer.editor = atomicDeleteChip(composer.editor, composer.knownChips()) ?? editInput(composer.editor, key, inputWidth, true)
      composer.editorHistory.record(beforeEdit, composer.editor, 'discrete')
      composer.editorFollowCursor = true
    } else {
      const next = editInput(composer.editor, key, inputWidth, true)
      const editKind = key.name === 'text' && !key.paste && (key.text?.length ?? 0) <= 2 ? 'type' : 'discrete'
      composer.editorHistory.record(beforeEdit, next, editKind)
      if (next !== composer.editor) composer.editorFollowCursor = true
      composer.editor = next
    }

    if (previousInput !== composer.editor.value) {
      composer.resetMenuForInputChange()
    }
    ctx.invalidate()
  }
}
