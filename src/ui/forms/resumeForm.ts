import type { ConversationSummary, TerminalHost } from '../../host/terminalHost'
import { getLocale, t } from '../../i18n'
import { displayWidth, stripAnsi, truncateAnsi } from '../../terminal/index.js'
import { editInput } from '../editorInput.js'
import { emptyEditor, type EditorState } from '../editorModel.js'
import {
  cleanModelName,
  formatByteSize,
  formatContextCell,
  formatFullDateTime,
  formatRelativeAge,
} from '../format.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  clip,
  computeChoiceWindow,
  padLeftCell,
  padRightCell,
  plain,
  rowIndicator,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

type ResumeMode =
  | { kind: 'browse' }
  | { kind: 'search' }
  | { kind: 'rename'; item: ConversationSummary }
  | { kind: 'delete'; item: ConversationSummary }

export class ResumeForm implements NativeForm {
  readonly kind = 'resume' as const
  editor: EditorState | null = null
  readonly masked = false
  private items: ConversationSummary[] | null = null
  private query = ''
  private selected = 0
  private mode: ResumeMode = { kind: 'browse' }
  private message: string | null = null
  private pending = false
  private width = 80
  private generation = 0
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) { this.load() }

  get footerHint(): string {
    return t(this.mode.kind === 'delete' ? 'resume.deleteKeys' : this.mode.kind === 'browse' ? 'resume.hint' : 'input.answerKeys')
  }
  get editorLabel(): string {
    return this.mode.kind === 'rename' ? t('resume.rename') : this.mode.kind === 'search' ? t('resume.search') : ''
  }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const limit = Math.max(0, Math.floor(height))
    if (!limit) return []
    const tableW = width
    this.width = Math.max(1, tableW - 2)
    const locale = getLocale()
    const zh = locale === 'zh-CN'
    const now = Date.now()
    const items = this.filtered()

    // Header: Title + (selected/total) + optional active search query on left, total storage flush right
    const totalBytes = (this.items ?? []).reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0)
    const posBadge = items.length > 0 ? theme.muted(` (${this.selected + 1}/${items.length})`) : ''
    const queryTag = this.query && this.mode.kind !== 'search' ? theme.brand(` · ⌕ "${plain(this.query)}"`) : ''
    const rightSummary = this.items
      ? theme.muted(
          [
            zh ? `共 ${items.length} 个会话` : `${items.length} ${items.length === 1 ? 'session' : 'sessions'}`,
            ...(totalBytes > 0 ? [formatByteSize(totalBytes)] : []),
          ].join(' · '),
        )
      : ''
    const titleLine = pairedLine(`${theme.focusBold(t('resume.title'))}${posBadge}${queryTag}`, rightSummary, tableW)

    if (!items.length) {
      const errTail = this.message ? [`${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []
      const status = this.items === null ? `${theme.brand('✢')} …` : theme.muted(t('resume.empty'))
      return clip([titleLine, '', ...(this.message ? errTail : [status, ...errTail])].slice(0, limit), width)
    }

    // Full-width responsive tabular columns: scales proportionally from 80 cols up to 213+ ultrawide
    const showFullCols = tableW >= 82
    const showMidCols = !showFullCols && tableW >= 60
    const gapW = tableW >= 170 ? 4 : tableW >= 130 ? 3 : 2
    const gap = ' '.repeat(gapW)
    const modelW = showFullCols
      ? (tableW >= 170 ? 30 : tableW >= 135 ? 25 : tableW >= 108 ? 21 : 16)
      : showMidCols ? 15 : 0
    const ctxW = showFullCols
      ? (tableW >= 170 ? 14 : tableW >= 135 ? 12 : tableW >= 104 ? 11 : 10)
      : 0
    const sizeW = showFullCols || showMidCols ? (tableW >= 170 ? 12 : tableW >= 135 ? 10 : 8) : 0
    const turnsW = showFullCols ? (tableW >= 170 ? 10 : tableW >= 135 ? 8 : zh ? 6 : 7) : 0
    const timeW = showFullCols || showMidCols ? (tableW >= 170 ? 14 : tableW >= 135 ? 12 : zh ? 10 : 9) : 0
    const activeColCount = [modelW, ctxW, sizeW, turnsW, timeW].filter(w => w > 0).length
    const colGaps = activeColCount * gapW
    const titleW = Math.max(12, tableW - 2 - colGaps - modelW - ctxW - sizeW - turnsW - timeW)

    const head: string[] = [titleLine]
    if (limit >= 8 && (showFullCols || showMidCols)) {
      head.push('')
      const hdrCells = [
        `  ${padRightCell(zh ? '会话' : 'Session', titleW, theme.muted)}`,
        ...(modelW ? [padRightCell(zh ? '模型' : 'Model', modelW, theme.muted)] : []),
        ...(ctxW ? [padLeftCell(zh ? '上下文' : 'Context', ctxW, theme.muted)] : []),
        ...(sizeW ? [padLeftCell(zh ? '大小' : 'Size', sizeW, theme.muted)] : []),
        ...(turnsW ? [padLeftCell(zh ? '消息' : 'Msgs', turnsW, theme.muted)] : []),
        ...(timeW ? [padLeftCell(zh ? '时间' : 'Updated', timeW, theme.muted)] : []),
      ]
      head.push(hdrCells.join(gap))
      head.push(`  ${theme.muted(glyphs.rule.repeat(Math.max(1, tableW - 2)))}`)
    } else if (limit >= 4) {
      head.push('')
    }

    // Quiet 1-line focused preview at bottom (ONLY non-redundant context, separated by 1 breathing row)
    const tail: string[] = []
    const focused = items[this.selected]
    if (focused && !this.message && limit >= 12 && tableW >= 54 && this.mode.kind === 'browse') {
      const rawTitle = plain(focused.title || t('resume.untitled'))
      const extras = [
        ...(focused.gitBranch ? [`⎇ ${plain(focused.gitBranch)}`] : []),
        ...(focused.mode === 'plan' ? [zh ? '规划模式' : 'plan'] : []),
        ...(focused.toolCount && focused.toolCount > 0 ? [zh ? `${focused.toolCount} 次工具` : `${focused.toolCount} tools`] : []),
        ...(focused.createdAt > 0 && tableW >= 88 ? [`${zh ? '创建于' : 'Created'} ${formatFullDateTime(focused.createdAt)}`] : []),
      ]
      const snippet = focused.lastPreview && plain(focused.lastPreview) !== rawTitle ? plain(focused.lastPreview) : ''
      if (extras.length || snippet) {
        const metaPart = extras.length ? theme.muted(extras.join(' · ')) : ''
        const sep = extras.length && snippet ? theme.muted('  ·  ') : ''
        const snippetPart = snippet ? theme.mutedItalic(snippet) : ''
        tail.push('')
        tail.push(truncateAnsi(`  ${theme.muted('↳')} ${metaPart}${sep}${snippetPart}`, tableW, '…'))
      }
    }
    if (this.message) tail.push('', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`)

    const effectiveHeight = this.mode.kind === 'delete' ? Math.max(0, limit - 1) : limit
    const win = computeChoiceWindow(
      this.mode.kind === 'delete' ? 0 : head.length,
      items.length,
      this.selected,
      tail.length,
      effectiveHeight,
      this.listScroll,
    )

    const renderedChoices = items.slice(win.start, win.end).map((item, offset) => {
      const index = win.start + offset
      const isSelected = index === this.selected
      const showUp = win.start > 0 && offset === 0
      const showDown = win.end < items.length && offset === win.end - win.start - 1
      const indicator = rowIndicator(isSelected, showUp, showDown)

      const rawTitle = plain(item.title || t('resume.untitled'))
      const isActive = item.id === this.host.conversationId
      const activeTag = isActive ? ` ${theme.ok(glyphs.tick)}` : ''
      const ageStr = formatRelativeAge(item.updatedAt, locale, now)
      const sizeStr = item.sizeBytes && item.sizeBytes > 0 ? formatByteSize(item.sizeBytes) : '—'

      if (!showFullCols && !showMidCols) {
        const compactMeta = theme.muted([item.sizeBytes ? sizeStr : '', ageStr].filter(Boolean).join(' · ')) + activeTag
        const leftBudget = Math.max(6, tableW - 2 - displayWidth(compactMeta) - 3)
        const baseTitle = truncateAnsi(rawTitle, leftBudget, '…')
        return pairedLine(`${indicator} ${isSelected ? theme.focusBold(stripAnsi(baseTitle)) : baseTitle}`, compactMeta, tableW)
      }

      // Build padded Session Title cell (with disambiguating topicHint if title was just "hi"/"你好")
      const badgeWidth = displayWidth(activeTag)
      const innerTitleBudget = Math.max(6, titleW - badgeWidth)
      const fittedMain = truncateAnsi(rawTitle, innerTitleBudget, '…')
      let styledTitleContent = isSelected ? theme.focusBold(fittedMain) : fittedMain
      if (item.topicHint && displayWidth(fittedMain) + 3 < innerTitleBudget) {
        const hintBudget = innerTitleBudget - displayWidth(fittedMain) - 3
        const fittedHint = truncateAnsi(plain(item.topicHint), hintBudget, '…')
        styledTitleContent += isSelected ? theme.focus(` · ${fittedHint}`) : theme.muted(` · ${fittedHint}`)
      }
      const composedTitle = `${styledTitleContent}${activeTag}`
      const titlePad = ' '.repeat(Math.max(0, titleW - displayWidth(composedTitle)))
      const titleCell = `${composedTitle}${titlePad}`

      const modelText = cleanModelName(plain(item.model || '—')) || '—'
      const ctxText = formatContextCell(item.contextTokens, item.contextWindow, item.contextEstimated)
      const turnsText = t('resume.turns', { count: item.turnCount })

      const cells = [
        `${indicator} ${titleCell}`,
        ...(modelW ? [padRightCell(modelText, modelW, isSelected ? theme.brand : theme.muted)] : []),
        ...(ctxW ? [padLeftCell(ctxText, ctxW, isSelected && ctxText !== '—' ? theme.focus : theme.muted)] : []),
        ...(sizeW ? [padLeftCell(sizeStr, sizeW, isSelected ? theme.focus : theme.muted)] : []),
        ...(turnsW ? [padLeftCell(turnsText, turnsW, isSelected ? theme.focus : theme.muted)] : []),
        ...(timeW ? [padLeftCell(ageStr, timeW, isSelected ? theme.focus : theme.muted)] : []),
      ]
      return cells.join(gap)
    })

    if (this.mode.kind === 'delete') {
      const confirmation = theme.warning(`${glyphs.warn} ${t('resume.deleteConfirm', { title: plain(this.mode.item.title || t('resume.untitled')) })}`)
      return clip([confirmation, ...renderedChoices, ...tail.slice(0, win.tailCount)].slice(0, limit), width)
    }

    for (let offset = 0; offset < renderedChoices.length; offset++) {
      const rowIdx = win.headCount + offset
      if (rowIdx < limit) this.rowMap.set(rowIdx, win.start + offset)
    }

    return clip(
      [
        ...head.slice(0, win.headCount),
        ...renderedChoices,
        ...tail.slice(0, win.tailCount),
      ].slice(0, limit),
      width,
    )
  }

  handleClick(relRow: number): boolean {
    if (this.disposed || this.pending || this.mode.kind === 'delete') return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    const items = this.filtered()
    const target = items[idx]
    if (!target) return false
    if (this.selected === idx && this.mode.kind === 'browse') {
      if (this.host.status().busy) this.message = t('conversation.busy')
      else this.open(target.id)
    } else {
      this.selected = idx
    }
    this.changed()
    return true
  }

  handle(key: InputKey): void {
    if (this.disposed) return
    if (key.name === 'escape' && !key.paste) {
      if (this.mode.kind === 'browse' || this.pending) this.callbacks.onClose()
      else {
        if (this.mode.kind === 'search') { this.query = ''; this.selected = 0 }
        this.mode = { kind: 'browse' }
        this.editor = null
        this.message = null
        this.changed()
      }
      return
    }
    if (this.pending) return
    if (this.mode.kind === 'delete') {
      const item = this.mode.item
      if (key.name === 'text' && !key.paste && !key.ctrl && !key.alt && /^y$/i.test(key.text ?? '')) {
        this.mode = { kind: 'browse' }
        this.act(() => this.host.deleteConversation(item.id), item.id)
      } else {
        this.mode = { kind: 'browse' }
        this.changed()
      }
      return
    }
    if (this.editor) {
      if (key.name === 'enter' && !key.paste) {
        if (this.mode.kind === 'search') { this.mode = { kind: 'browse' }; this.editor = null }
        else if (this.mode.kind === 'rename') {
          const title = this.editor.value.trim()
          if (!title) { this.message = t('setup.required'); this.changed(); return }
          const item = this.mode.item
          this.mode = { kind: 'browse' }
          this.editor = null
          this.act(() => this.host.renameConversation(item.id, title), item.id)
        }
      } else {
        this.editor = editInput(this.editor, key, this.width, false)
        if (this.mode.kind === 'search') { this.query = this.editor.value; this.selected = 0 }
      }
      this.changed()
      return
    }
    if (key.paste && key.text) {
      this.mode = { kind: 'search' }
      this.editor = editInput(emptyEditor(this.query), key, this.width, false)
      this.query = this.editor.value
      this.selected = 0
      this.changed()
      return
    }
    const items = this.filtered()
    const current = items[this.selected]
    if (key.name === 'up' || key.name === 'wheelup') this.selected = Math.max(0, this.selected - 1)
    if (key.name === 'down' || key.name === 'wheeldown') this.selected = Math.min(Math.max(0, items.length - 1), this.selected + 1)
    if (key.name === 'pageup') this.selected = Math.max(0, this.selected - 8)
    if (key.name === 'pagedown') this.selected = Math.min(Math.max(0, items.length - 1), this.selected + 8)
    if (key.name === 'home') this.selected = 0
    if (key.name === 'end') this.selected = Math.max(0, items.length - 1)
    if (key.name === 'enter' && current) {
      if (this.host.status().busy) this.message = t('conversation.busy')
      else this.open(current.id)
    }
    if (key.name === 'text' && !key.ctrl && !key.alt) {
      if (key.text === '/') { this.mode = { kind: 'search' }; this.editor = emptyEditor(this.query) }
      if (key.text === 'r' && current) { this.mode = { kind: 'rename', item: current }; this.editor = emptyEditor(current.title); this.message = null }
      if (key.text === 'd' && current) {
        this.message = current.id === this.host.conversationId ? t('conversation.current') : null
        if (!this.message) this.mode = { kind: 'delete', item: current }
      }
    }
    this.changed()
  }

  dispose(): void { this.disposed = true; this.generation++; this.editor = null }

  private changed(): void { if (!this.disposed) this.callbacks.onChange() }

  private filtered(): ConversationSummary[] {
    const needle = this.query.trim().toLocaleLowerCase()
    const items = (this.items ?? []).filter(item => {
      if (!needle) return true
      const haystack = [
        plain(item.title || ''),
        plain(item.topicHint || ''),
        plain(item.model || ''),
        plain(item.provider || ''),
        plain(item.mode || ''),
        plain(item.gitBranch || ''),
        plain(item.lastPreview || ''),
      ].join(' ').toLocaleLowerCase()
      return haystack.includes(needle)
    })
    this.selected = Math.min(this.selected, Math.max(0, items.length - 1))
    return items
  }

  private load(preferredId?: string): void {
    const generation = ++this.generation
    this.pending = true
    void Promise.resolve().then(() => this.host.listConversations()).then(items => {
      if (this.disposed || generation !== this.generation) return
      this.items = items
      this.pending = false
      const preferred = preferredId ? this.filtered().findIndex(item => item.id === preferredId) : -1
      if (preferred >= 0) this.selected = preferred
      this.filtered()
      this.changed()
    }, caught => {
      if (this.disposed || generation !== this.generation) return
      this.pending = false
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
      this.changed()
    })
  }

  private act(operation: () => Promise<boolean>, preferredId: string): void {
    const generation = ++this.generation
    this.pending = true
    this.message = null
    void Promise.resolve().then(operation).then(changed => {
      if (this.disposed || generation !== this.generation) return
      this.pending = false
      if (!changed) this.message = t('conversation.notFound')
      this.load(preferredId)
    }, caught => {
      if (this.disposed || generation !== this.generation) return
      this.pending = false
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
      this.changed()
    })
    this.changed()
  }

  private open(id: string): void {
    const generation = ++this.generation
    this.pending = true
    this.message = null
    void Promise.resolve().then(() => this.host.switchConversation(id)).then(() => {
      if (this.disposed || generation !== this.generation) return
      this.pending = false
      this.callbacks.onClose()
    }, caught => {
      if (this.disposed || generation !== this.generation) return
      this.pending = false
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
      this.changed()
    })
  }
}
