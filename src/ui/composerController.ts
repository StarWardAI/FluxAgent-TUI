import { realpathSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { AgentAttachment } from '@fluxos/contracts/agentTypes'
import type { ClipboardContent, SubmitOptions, TerminalHost } from '../host/terminalHost'
import { getLocale, t } from '../i18n'
import { FILE_REFRESH_MS, type HistorySearchState, type StashedDraft, type Tone } from './appTypes.js'
import { matchCommands, type TerminalCommand } from './commands.js'
import { editInput } from './editorInput.js'
import {
  EditorHistory,
  emptyEditor,
  insert,
  moveVertical,
  type EditorState,
} from './editorModel.js'
import { insertMention, mentionAt, rankFiles } from './fileMentions.js'
import type { InputKey } from './input.js'
import {
  expandPastedChips,
  formatFileChip,
  formatPasteChip,
  parseDroppedFilePaths,
  shouldCollapsePaste,
} from './pastedChips.js'
import { sanitizeTerminalText } from './toolPresentation.js'
import type { TranscriptState } from './transcript.js'
import { initialVim } from './vim.js'

export class ComposerController {
  editor: EditorState = emptyEditor()
  readonly editorHistory = new EditorHistory(100)
  editorScroll = 0
  editorFollowCursor = true
  vim = initialVim()
  history: string[] = []
  historyIndex: number | null = null
  historyDraft = ''
  stashedDraft?: StashedDraft
  draftSubmitOptions?: SubmitOptions
  historySearch?: HistorySearchState
  readonly images = new Map<string, AgentAttachment>()
  private imageCount = 0
  private fileChipCount = 0
  readonly pastedSnippets = new Map<string, string>()
  private pasteCount = 0
  commandSelection = 0
  commandMenuScroll = 0
  commandMenuMoved = false
  commandMenuClosed = false
  private files: string[] | null = null
  private filesAt = 0
  private filesLoading = false

  knownChips(): Set<string> {
    return new Set([...this.images.keys(), ...this.pastedSnippets.keys()])
  }

  hasActivePasteChip(text = this.editor.value): boolean {
    if (!this.pastedSnippets.size || !text.includes('[')) return false
    for (const label of this.pastedSnippets.keys()) {
      if (text.includes(label)) return true
    }
    return false
  }

  resetConversationDrafts(): void {
    this.stashedDraft = undefined
    this.draftSubmitOptions = undefined
    this.images.clear()
    this.pastedSnippets.clear()
    this.editorHistory.clear()
  }

  restoreRewindPrompt(prompt: string): void {
    this.editor = emptyEditor(prompt)
    this.vim = initialVim()
    this.images.clear()
    this.pastedSnippets.clear()
    this.draftSubmitOptions = undefined
  }

  recordAcceptedSubmit(expandedValue: string): void {
    if (this.history.at(-1) !== expandedValue) this.history = [...this.history, expandedValue].slice(-200)
    this.historyIndex = null
    this.editor = emptyEditor()
    this.editorHistory.clear()
    this.editorScroll = 0
    this.editorFollowCursor = true
    this.pastedSnippets.clear()
    this.vim = initialVim()
  }

  resetMenuForInputChange(): void {
    this.commandSelection = 0
    this.commandMenuScroll = 0
    this.commandMenuMoved = false
    this.commandMenuClosed = false
    if (!this.editor.value) {
      this.draftSubmitOptions = undefined
    }
  }

  launchExternalEditor(deps: {
    onExternalEditor?: (initialDraft: string) => Promise<string | null>
    isDestroyed: () => boolean
    notice: (tone: Tone, text: string) => void
    report: (error: unknown) => void
    invalidate: () => void
  }): boolean {
    if (!deps.onExternalEditor) {
      deps.notice('warning', t('editor.unavailable'))
      return false
    }
    const initial = expandPastedChips(this.editor.value, this.pastedSnippets)
    deps.onExternalEditor(initial).then(result => {
      if (deps.isDestroyed() || result === null) return
      const cleaned = sanitizeTerminalText(result).replace(/\r\n?/g, '\n').replace(/\n$/, '')
      this.pastedSnippets.clear()
      this.editor = emptyEditor(cleaned)
      this.vim = initialVim()
      const lineCount = cleaned ? cleaned.split('\n').length : 0
      if (cleaned) deps.notice('info', t('editor.updated', { lines: lineCount }))
      deps.invalidate()
    }, error => deps.report(error))
    return true
  }

  attachImage(image: AgentAttachment): void {
    const label = `[Image #${++this.imageCount}]`
    this.images.set(label, image)
    const before = this.editor
    this.editor = insert(this.editor, `${label} `)
    this.editorHistory.record(before, this.editor, 'discrete')
    this.editorFollowCursor = true
  }

  /**
   * Attaches 1 or more local files dropped or copied from Finder/Explorer:
   * - Images become `[Image #n]` attachments.
   * - Workspace files become `@relative/path` mentions.
   * - External files outside the workspace become `[文件 #n · name]` / `[File #n · name]` attachments.
   */
  attachFilesFromPaths(host: TerminalHost, candidatePaths: readonly string[]): boolean {
    if (!candidatePaths.length) return false
    const attachmentHost = host as {
      workspacePath: string
      fileAttachment?: (path: string) => AgentAttachment | null
      imageAttachment?: (path: string) => AgentAttachment | null
    }
    const resolvedAttachments: AgentAttachment[] = []
    for (const candidate of candidatePaths) {
      const attachment = typeof attachmentHost.fileAttachment === 'function'
        ? attachmentHost.fileAttachment(candidate)
        : typeof attachmentHost.imageAttachment === 'function'
          ? attachmentHost.imageAttachment(candidate)
          : null
      if (!attachment) return false
      resolvedAttachments.push(attachment)
    }

    const before = this.editor
    let nextEditor = this.editor
    for (const attachment of resolvedAttachments) {
      if (attachment.type === 'image') {
        const label = `[Image #${++this.imageCount}]`
        this.images.set(label, attachment)
        nextEditor = insert(nextEditor, `${label} `)
        continue
      }
      const safeRealpath = (p: string) => {
        try { return realpathSync(p) } catch { return p }
      }
      const relDirect = attachmentHost.workspacePath ? relative(attachmentHost.workspacePath, attachment.path).replaceAll('\\', '/') : ''
      const rel = (relDirect && !relDirect.startsWith('..') && !isAbsolute(relDirect))
        ? relDirect
        : (attachmentHost.workspacePath ? relative(safeRealpath(attachmentHost.workspacePath), safeRealpath(attachment.path)).replaceAll('\\', '/') : '')
      const insideWorkspace = Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
      if (insideWorkspace) {
        const mention = /\s/.test(rel) ? `@"${rel}" ` : `@${rel} `
        nextEditor = insert(nextEditor, mention)
      } else {
        const label = formatFileChip(++this.fileChipCount, attachment.path, getLocale())
        this.images.set(label, attachment)
        nextEditor = insert(nextEditor, `${label} `)
      }
    }
    this.editor = nextEditor
    this.editorHistory.record(before, this.editor, 'discrete')
    this.editorFollowCursor = true
    return true
  }

  handleComposerPaste(host: TerminalHost, rawText: string): boolean {
    const candidatePaths = parseDroppedFilePaths(rawText)
    if (candidatePaths.length > 0 && this.attachFilesFromPaths(host, candidatePaths)) {
      this.commandSelection = 0
      this.commandMenuScroll = 0
      this.commandMenuClosed = false
      return true
    }
    const cleanPaste = sanitizeTerminalText(rawText)
    if (shouldCollapsePaste(cleanPaste)) {
      const chip = formatPasteChip(++this.pasteCount, cleanPaste, getLocale())
      this.pastedSnippets.set(chip, cleanPaste)
      const before = this.editor
      this.editor = insert(this.editor, `${chip} `)
      this.editorHistory.record(before, this.editor, 'discrete')
      this.editorFollowCursor = true
      this.commandSelection = 0
      this.commandMenuScroll = 0
      this.commandMenuClosed = false
      return true
    }
    return false
  }

  triggerSystemPaste(deps: {
    host: TerminalHost
    textOnly: boolean
    isDestroyed: () => boolean
    showToast: (text: string) => void
    notice: (tone: Tone, text: string) => void
    report: (error: unknown) => void
    invalidate: () => void
    onKey: (key: InputKey) => void
  }): void {
    const { host, textOnly } = deps
    const clipHost = host as {
      pasteClipboard?: (opts?: { textOnly?: boolean }) => Promise<ClipboardContent>
      pasteImage?: () => Promise<AgentAttachment | null>
    }
    const task: Promise<ClipboardContent> = typeof clipHost.pasteClipboard === 'function'
      ? clipHost.pasteClipboard({ textOnly })
      : !textOnly && typeof clipHost.pasteImage === 'function'
        ? clipHost.pasteImage().then(img => (img ? { kind: 'image', attachment: img } : { kind: 'empty' }))
        : Promise.resolve({ kind: 'empty' })

    task.then(payload => {
      if (deps.isDestroyed()) return
      if (payload.kind === 'empty') {
        if (textOnly) deps.showToast(t('clipboard.empty'))
        else deps.notice('info', t('clipboard.empty'))
        deps.invalidate()
        return
      }
      if (payload.kind === 'image') {
        this.attachImage(payload.attachment)
        deps.invalidate()
        return
      }
      if (payload.kind === 'files') {
        if (!this.attachFilesFromPaths(host, payload.paths)) {
          deps.onKey({ name: 'text', text: payload.paths.join(' '), paste: true })
        }
        deps.invalidate()
        return
      }
      deps.onKey({ name: 'text', text: payload.text, paste: true })
    }, error => deps.report(error))
  }

  stashDraft(notice: (tone: Tone, text: string) => void): void {
    if (this.editor.value) {
      if (this.stashedDraft) { notice('info', t('input.stashOccupied')); return }
      this.stashedDraft = {
        editor: this.editor,
        images: new Map(this.images),
        pastedSnippets: new Map(this.pastedSnippets),
        vim: this.vim,
        submitOptions: this.draftSubmitOptions,
      }
      this.editor = emptyEditor()
      this.images.clear()
      this.pastedSnippets.clear()
      this.draftSubmitOptions = undefined
      this.vim = initialVim()
    } else if (this.stashedDraft) {
      this.editor = this.stashedDraft.editor
      this.vim = this.stashedDraft.vim
      this.draftSubmitOptions = this.stashedDraft.submitOptions
      for (const [label, image] of this.stashedDraft.images) this.images.set(label, image)
      for (const [label, snippet] of this.stashedDraft.pastedSnippets) this.pastedSnippets.set(label, snippet)
      this.stashedDraft = undefined
    }
    this.historyIndex = null
    this.commandMenuClosed = false
  }

  searchHistory(transcript: TranscriptState, editor: EditorState): string[] {
    const needle = editor.value.trim().toLocaleLowerCase()
    const earlier = transcript.blocks.flatMap(block => block.kind === 'user' ? [block.text] : [])
    return [...new Set([...earlier, ...this.history].reverse())].filter(value => value.toLocaleLowerCase().includes(needle))
  }

  openHistorySearch(transcript: TranscriptState): void {
    const editor = emptyEditor()
    this.historySearch = { editor, matches: this.searchHistory(transcript, editor), selected: 0, scroll: 0 }
  }

  handleHistorySearch(
    key: InputKey,
    inputWidth: number,
    transcript: TranscriptState,
    historySearchRows: ReadonlyMap<number, number>,
    onTriggerPaste: () => void,
  ): void {
    const search = this.historySearch!
    if ((key.ctrl && key.name === 'v') || (key.super && key.name === 'v') || (key.alt && key.text === 'v') || key.name === 'middleclick') {
      onTriggerPaste()
      return
    }
    if ((key.name === 'mousedown' || key.name === 'mouseup') && key.row !== undefined && historySearchRows.has(key.row)) {
      const idx = historySearchRows.get(key.row)!
      if (key.name === 'mousedown') {
        search.selected = idx
      } else {
        const match = search.matches[idx]
        if (match !== undefined) {
          this.editorHistory.record(this.editor, emptyEditor(match), 'discrete')
          this.editor = emptyEditor(match)
          this.editorFollowCursor = true
          this.historyIndex = null
          this.images.clear()
          this.draftSubmitOptions = undefined
          this.vim = initialVim()
          this.historySearch = undefined
        }
      }
      return
    }
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) this.historySearch = undefined
    else if (key.name === 'enter' && !key.shift && !key.alt && !key.paste) {
      const match = search.matches[search.selected]
      if (match !== undefined) {
        this.editorHistory.record(this.editor, emptyEditor(match), 'discrete')
        this.editor = emptyEditor(match)
        this.editorFollowCursor = true
        this.historyIndex = null
        this.images.clear()
        this.draftSubmitOptions = undefined
        this.vim = initialVim()
        this.historySearch = undefined
      }
    } else if (key.name === 'up' || key.name === 'down' || key.name === 'wheelup' || key.name === 'wheeldown' || (key.ctrl && key.name === 'r')) {
      const delta = key.name === 'up' || key.name === 'wheelup' ? -1 : 1
      if (search.matches.length) search.selected = (search.selected + delta + search.matches.length) % search.matches.length
    } else if (key.name !== 'mousedown' && key.name !== 'mousedrag' && key.name !== 'mouseup') {
      search.editor = editInput(search.editor, key, inputWidth)
      search.matches = this.searchHistory(transcript, search.editor)
      search.selected = 0
      search.scroll = 0
    }
  }

  recallQueue(host: TerminalHost): boolean {
    const draft = host.takeQueuedDraft()
    if (!draft) return false
    this.editor = emptyEditor(draft.text)
    this.vim = initialVim()
    this.historyIndex = null
    this.images.clear()
    this.draftSubmitOptions = { skill: draft.options.skill, shellResults: draft.options.shellResults }
    draft.options.images?.forEach((image, index) => {
      const label = draft.options.imageLabels?.[index]
      if (label) this.images.set(label, image)
      else this.attachImage(image)
    })
    return true
  }

  commandSuggestions(host: TerminalHost, overlayBlocked: boolean): TerminalCommand[] {
    if (overlayBlocked || this.historySearch || this.draftSubmitOptions || this.commandMenuClosed) {
      return []
    }
    const raw = this.editor.value
    if (!/^\/[^\s]*$/i.test(raw)) return []
    return matchCommands(raw.slice(1), host.skills())
  }

  fileSuggestions(host: TerminalHost, overlayBlocked: boolean, invalidate: () => void): string[] {
    if (overlayBlocked || this.historySearch || this.commandMenuClosed) return []
    const token = mentionAt(this.editor.value, this.editor.cursor)
    if (!token) return []
    if (!this.files || Date.now() - this.filesAt > FILE_REFRESH_MS) this.loadFiles(host, invalidate)
    return this.files ? rankFiles(this.files, token.query) : []
  }

  private loadFiles(host: TerminalHost, invalidate: () => void): void {
    if (this.filesLoading) return
    this.filesLoading = true
    host.listFiles().then(
      files => { this.files = files; this.filesAt = Date.now() },
      () => { this.files ??= []; this.filesAt = Date.now() },
    ).finally(() => { this.filesLoading = false; invalidate() })
  }

  applyMention(path: string): void {
    const token = mentionAt(this.editor.value, this.editor.cursor)
    if (!token) return
    this.editor = insertMention(this.editor.value, token, path)
    this.commandSelection = 0
    this.commandMenuScroll = 0
  }

  browseHistory(direction: -1 | 1, inputWidth: number): void {
    const moved = moveVertical(this.editor, inputWidth, direction)
    if (moved) { this.editor = moved; return }
    if (!this.history.length) return
    if (this.historyIndex === null) {
      if (direction === 1) return
      this.historyDraft = this.editor.value
      this.historyIndex = this.history.length - 1
    } else {
      const next = this.historyIndex + direction
      if (next < 0) return
      if (next >= this.history.length) {
        this.historyIndex = null
        this.editor = emptyEditor(this.historyDraft)
        return
      }
      this.historyIndex = next
    }
    this.editor = emptyEditor(this.history[this.historyIndex])
  }

  computeInlineGhost(value: string, cursor: number, commands: readonly TerminalCommand[]): string {
    if (!value || cursor !== value.length || value.includes('\n')) return ''
    if (value.startsWith('/')) {
      const typed = value.slice(1)
      const top = commands[0]
      if (!top) return ''
      if (top.name.toLowerCase().startsWith(typed.toLowerCase())) {
        const restName = top.name.slice(typed.length)
        const argSuffix = top.argHint ? ` ${top.argHint}` : ''
        return restName + argSuffix
      }
      return ''
    }
    if (value.startsWith('!') || value.length < 2 || mentionAt(value, cursor)) return ''
    for (let idx = this.history.length - 1; idx >= 0; idx--) {
      const entry = this.history[idx]!
      if (!entry.includes('\n') && entry.length > value.length && entry.startsWith(value)) {
        return entry.slice(value.length)
      }
    }
    return ''
  }
}
