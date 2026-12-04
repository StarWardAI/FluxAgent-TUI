import type { HostStatus, TaskItem, TerminalHost } from '../host/terminalHost'
import { getLocale, t, type MessageKey } from '../i18n'
import {
  createFrame,
  displayWidth,
  padEndAnsi,
  paintSelectionRange,
  splitGraphemes,
  stripAnsi,
  TranscriptViewportModel,
  truncateAnsi,
  type TerminalFrame,
} from '../terminal/index.js'
import {
  clean,
  mapActivityPhase,
  todoLine,
  type ApprovalBodyLayout,
  type PendingViewportAction,
  type RequestState,
  type SubagentView,
  type Tone,
  type TurnRecoveryState,
} from './appTypes.js'
import { renderApprovalDialog } from './approvalDialog.js'
import type { TerminalCommand } from './commands.js'
import type { ComposerController } from './composerController.js'
import { cursorPosition, layout, visualLineSelectionRange } from './editorModel.js'
import { describeFileEntry, formatByteSize } from './format.js'
import type { NativeForm } from './forms.js'
import {
  computeScreenGeometry,
  dashedRule,
  fittingHint,
  horizontalRule,
  indentRow,
  pairedLine,
  type ScreenGeometry,
} from './layout.js'
import {
  ANIMATION_TICK_MS,
  activityGlyph,
  formatElapsed,
  formatTokenCount,
  shimmerLabel,
} from './motion.js'
import { styleComposerChips } from './pastedChips.js'
import { createTranscriptPresentation, type TranscriptRow } from './screenPresentation.js'
import { applyRowSelectionHighlight, type SelectableRow, type SelectionState } from './selection.js'
import { startupHeader } from './startup.js'
import { glyphs, theme } from './theme.js'
import type { TranscriptState } from './transcript.js'

export interface AppRenderSnapshot {
  readonly host: TerminalHost
  readonly version?: string
  readonly columns: number
  readonly rows: number
  readonly now: number
  readonly title: string
  readonly busy: boolean
  readonly compacting: boolean
  readonly shellCommand: string | null
  readonly runStartedAt: number
  readonly lastActivityAt: number
  readonly runStartOutput: number
  readonly displayedTokens: number
  readonly activityLabel: MessageKey
  readonly exitArmed: boolean
  readonly customStatus: string
  readonly backgroundRunning: number
  readonly tasks: readonly TaskItem[]
  readonly subagents: ReadonlyMap<string, SubagentView>
  readonly queue: { count: number; latest?: string }
  readonly showShortcuts: boolean
  readonly turnRecovery: TurnRecoveryState | null
  readonly form: NativeForm | null
  readonly request: RequestState | null
  readonly selection: SelectionState | null
  readonly toastText: string
  readonly transcript: TranscriptState
  readonly composer: ComposerController
  commandSuggestions: () => TerminalCommand[]
  fileSuggestions: () => string[]
}

function todoRows(busy: boolean, compacting: boolean, tasks: readonly TaskItem[], width: number, max: number): string[] {
  if (!busy || compacting || max < 2 || !tasks.length) return []
  const done = tasks.filter(item => item.status === 'completed').length
  const header = theme.muted(`▫ ${t('todos.title', { done, total: tasks.length })}`)
  const budget = max - 1
  if (tasks.length <= budget) return [header, ...tasks.map(item => todoLine(item, width))]
  const active = tasks.findIndex(item => item.status === 'in_progress')
  const focus = active >= 0 ? active : Math.max(0, tasks.findIndex(item => item.status === 'pending'))
  const shown = Math.max(1, budget - 1)
  const start = Math.max(0, Math.min(focus - 1, tasks.length - shown))
  const visible = tasks.slice(start, start + shown)
  return [header, ...visible.map(item => todoLine(item, width)), theme.muted(`  ${t('todos.more', { count: tasks.length - visible.length })}`)]
}

function dockRows(
  snap: AppRenderSnapshot,
  width: number,
  max: number,
  elapsedMs: number,
  reducedMotion: boolean,
): string[] {
  if (!snap.busy || snap.compacting || max < 1) return []
  const spinGlyph = activityGlyph('tool', elapsedMs, { reducedMotion })
  const allAgents = [...snap.subagents.values()]
  const visibleAgents = allAgents.slice(-3)
  const { now } = snap

  let agentLines: string[] = []
  if (visibleAgents.length) {
    const runningCount = allAgents.filter(a => !a.done).length
    const includeTreeHeader = max >= visibleAgents.length + 1
    const maxBranches = Math.max(1, Math.min(visibleAgents.length, max - Number(includeTreeHeader)))
    const slice = visibleAgents.slice(-maxBranches)
    const branches = slice.map((view, idx) => {
      const branch = idx === slice.length - 1 ? '└─' : '├─'
      const icon = view.done ? (view.ok ? theme.ok(glyphs.tick) : theme.error(glyphs.cross)) : spinGlyph
      const secs = Math.max(0, Math.round(((view.endedAt ?? now) - view.startedAt) / 1_000))
      const parts = [
        clean(view.label),
        ...(view.turn ? [t('subagent.turn', { turn: view.turn })] : []),
        ...(view.activity ? [clean(view.activity).replace(/\s+/g, ' ')] : []),
      ]
      const elapsedBadge = secs > 0 ? theme.muted(` (${secs}s)`) : ''
      const line = truncateAnsi(`${theme.muted(branch)} ◇ ${icon} ${parts.join(' · ')}${elapsedBadge}`, width, '…')
      return view.done ? theme.muted(stripAnsi(line)) : line
    })
    if (includeTreeHeader) {
      const headerText = runningCount > 0
        ? t('subagent.header', { running: runningCount, total: allAgents.length })
        : t('subagent.allDone', { total: allAgents.length })
      agentLines = [theme.muted(`◈ ${headerText}`), ...branches]
    } else {
      agentLines = branches
    }
  }

  return [...todoRows(snap.busy, snap.compacting, snap.tasks, width, max - agentLines.length), ...agentLines]
}

/** Status bar aligned at `textColumn` (`margin + 2`): mode & state on left, model/git/ctx on right. */
function renderStatusLine(snap: AppRenderSnapshot, status: HostStatus, width: number, fallbackHint = ''): string {
  if (snap.exitArmed) return theme.warning(t('input.exitAgain'))
  const cycle = theme.muted(` (${t('status.cycle')})`)
  const mode = status.mode === 'plan'
    ? theme.plan(`${glyphs.plan} ${t('status.planOn')}`) + cycle
    : status.approvalPolicy === 'full'
      ? theme.error(`${glyphs.bypass} ${t('identity.approval.full')}`) + cycle
      : status.approvalPolicy === 'agent'
        ? theme.agent(`${glyphs.fastForward} ${t('identity.approval.agent')}`) + cycle
        : ''

  const extras = [
    ...(snap.host.settings.vim ? [theme.muted(t(snap.composer.vim.mode === 'normal' ? 'vim.normal' : 'vim.insert'))] : []),
    ...(snap.backgroundRunning ? [theme.brand(t('status.background', { count: snap.backgroundRunning }))] : []),
  ]
  const left = [mode || theme.muted(fallbackHint), ...extras].filter(Boolean).join(theme.muted(' · '))
  if (snap.customStatus) return pairedLine(left, snap.customStatus, width)

  const percent = status.contextWindow > 0 && status.contextTokens > 0
    ? Math.min(100, Math.round((status.contextTokens / status.contextWindow) * 100))
    : null
  const model = clean(status.model || t('status.noModel'))
  const effortKey = status.reasoning?.enabled !== false && status.reasoning?.effort && status.reasoning.effort !== 'none'
    ? status.reasoning.effort
    : undefined
  const effortGlyph = effortKey ? (glyphs.effort[effortKey as keyof typeof glyphs.effort] ?? '◐') : ''
  const modelLabel = effortGlyph ? `${theme.muted(model)} ${theme.brand(effortGlyph)}` : theme.muted(model)
  const git = status.git.enabled && status.git.snapshot?.branch
    ? clean(`${status.git.snapshot.branch}${status.git.snapshot.clean ? '' : '*'}`)
    : ''
  const contextPaint = percent !== null && percent >= 90 ? theme.error : percent !== null && percent >= 75 ? theme.warning : theme.muted
  const context = percent === null ? '' : contextPaint(t('status.ctx', { percent }))
  const join = (parts: string[]) => parts.filter(Boolean).join(theme.muted(' · '))

  const candidates = [
    join([modelLabel, theme.muted(git), context]),
    join([modelLabel, context]),
  ]
  const fits = (start: string, candidate: string) => width - displayWidth(start) - displayWidth(candidate) >= 3
  const right = candidates.find(candidate => fits(left, candidate))
  if (right) return pairedLine(left, right, width)
  if (!mode && !extras.length) return pairedLine('', candidates.find(candidate => fits('', candidate)) ?? context, width)
  return pairedLine(left, fits(left, context) ? context : '', width)
}

function renderActivityRow(
  snap: AppRenderSnapshot,
  viewport: TranscriptViewportModel,
  width: number,
  elapsedMs: number,
  reducedMotion: boolean,
): string {
  const toastBadge = snap.toastText ? theme.ok(`${glyphs.tick} ${snap.toastText}`) : ''
  const withToast = (base: string) => (toastBadge ? (base ? pairedLine(base, toastBadge, width) : toastBadge) : base)

  if (snap.composer.historySearch) return withToast(theme.muted(t('input.historyKeys')))
  if (!snap.form && !viewport.following) {
    const count = Math.max(0, viewport.total - viewport.offset - viewport.height)
    const label = fittingHint([t('viewport.follow', { count }), t('viewport.followCompact', { count }), '↓ Ctrl+End', '↓'], Math.max(1, width - 2))
    return withToast(label ? theme.pill(` ${theme.muted(label)} `) : '')
  }
  if (snap.shellCommand || (snap.busy && !snap.request)) {
    const actualTokens = snap.shellCommand ? 0 : Math.max(0, snap.host.usage().output - snap.runStartOutput)
    const shownTokens = Math.max(snap.displayedTokens, reducedMotion ? actualTokens : Math.min(actualTokens, snap.displayedTokens || actualTokens))
    const phase = mapActivityPhase(snap.activityLabel, snap.compacting, Boolean(snap.shellCommand))
    const hasRunningTools = snap.transcript.running.length > 0
    const stallMs = !snap.shellCommand && !hasRunningTools ? Math.max(0, snap.now - snap.lastActivityAt) : 0
    const stalled = stallMs >= 3_500

    const glyph = activityGlyph(phase, elapsedMs, { reducedMotion, stalled })
    const verbRaw = snap.shellCommand
      ? t('shell.running', { command: clean(snap.shellCommand) })
      : `${t(snap.compacting ? 'compact.running' : snap.activityLabel).replace(/…$/, '')}…`
    const verbStyled = shimmerLabel(clean(verbRaw), phase, elapsedMs, { reducedMotion, stallMs })

    const metaParts = [
      formatElapsed(elapsedMs),
      ...(shownTokens > 0 ? [`↓ ${formatTokenCount(shownTokens)} tokens`] : []),
      t('run.stopHint'),
    ]
    const suffix = theme.muted(` (${metaParts.join(' · ')})`)

    if (snap.queue.count) {
      const { count, latest } = snap.queue
      const leftState = `${glyph} ${verbStyled}${theme.muted(` (${formatElapsed(elapsedMs)})`)}`
      const available = Math.max(0, width - displayWidth(leftState) - 3)
      const preview = `${glyphs.smallPointer} ${t('input.queuePreview', { count, text: clean(latest ?? '').replace(/\s+/g, ' ') })}`
      const queueText = fittingHint([preview, t('input.queueCount', { count }), t('input.queueLabel', { count })], available)
      return queueText ? pairedLine(leftState, theme.muted(queueText), width) : theme.muted(t('input.queueCount', { count }))
    }

    const maxVerbWidth = Math.max(4, width - displayWidth(suffix) - 2)
    return withToast(truncateAnsi(`${glyph} ${verbStyled}`, maxVerbWidth + 2, '…') + suffix)
  }
  if (snap.queue.count && !snap.form && !snap.request) {
    const { count, latest } = snap.queue
    return withToast(theme.muted(truncateAnsi(`${glyphs.smallPointer} ${t('input.queuePreview', { count, text: clean(latest ?? '').replace(/\s+/g, ' ') })}`, width, '…')))
  }
  if (snap.composer.stashedDraft) return withToast(theme.muted(`${glyphs.smallPointer} ${t('input.stashed')}`))
  if (snap.form?.editorLabel) return withToast(theme.focus(snap.form.editorLabel))
  if (snap.request) return withToast(theme.focus(t(snap.request.mode === 'deny' ? 'approval.denyReason' : 'question.inputHint')))
  return toastBadge
}

function findStickyPromptAbove(renderedRows: readonly TranscriptRow[], transcript: TranscriptState, startRow: number): string | null {
  for (let idx = Math.min(startRow, renderedRows.length - 1); idx >= 0; idx--) {
    const row = renderedRows[idx]
    if (row?.kind === 'user') {
      const block = transcript.blocks.find(b => b.id === row.blockId && b.kind === 'user')
      if (block && block.kind === 'user') return block.text.replace(/\s+/g, ' ').trim()
    }
  }
  return null
}

export class AppCompositor {
  readonly viewport = new TranscriptViewportModel()
  readonly expanded = new Set<string>()
  readonly presentation = createTranscriptPresentation()
  readonly commandMenuRows = new Map<number, number>()
  readonly approvalActionRows = new Map<number, number>()
  readonly historySearchRows = new Map<number, number>()
  readonly turnRecoveryRows = new Map<number, number>()
  readonly visibleRequestActions = new Set<number>()
  selectedBlockId?: string
  renderedRows: TranscriptRow[] = []
  private sourceRows?: TranscriptRow[]
  private hiddenToolId?: string
  private lastHeaderSig?: string
  contentTop = 0
  lastGeometry?: ScreenGeometry
  lastEditorStart = 0
  lastFormTopPad = 0
  lastFormRows: SelectableRow[] = []
  lastApprovalBody: ApprovalBodyLayout | null = null
  lastActivityRow: number | null = null
  lastStatusRow: number | null = null
  hiddenRequestDetails = 0
  queueWasPresented = false
  pendingViewportAction?: PendingViewportAction

  clearCaches(): void {
    this.presentation.clear()
    this.lastHeaderSig = undefined
  }

  resetForConversation(): void {
    this.expanded.clear()
    this.selectedBlockId = undefined
    this.viewport.followTail()
  }

  dispose(): void {
    this.presentation.clear()
  }

  toggleBlockDisclosure(blockId: string, source: 'keyboard' | 'pointer', onImmediateDraw: () => void): void {
    const firstIdx = this.renderedRows.findIndex(row => row.blockId === blockId && row.kind !== 'gap')
    if (firstIdx < 0) return
    const firstRow = this.renderedRows[firstIdx]!
    const memberIds = firstRow.groupIds ?? [blockId]
    const wasExpanded = Boolean(firstRow.expanded) || memberIds.some(id => this.expanded.has(id))
    const headerScreenRow = firstIdx - this.viewport.offset
    const wasHeaderVisible = this.viewport.height > 0 && headerScreenRow >= 0 && headerScreenRow < this.viewport.height
    if (wasExpanded) {
      for (const id of memberIds) this.expanded.delete(id)
    } else {
      this.expanded.add(blockId)
    }
    if (firstRow.kind === 'tool' || firstRow.kind === 'thinking') this.selectedBlockId = blockId
    this.pendingViewportAction = {
      kind: 'disclosure',
      blockId,
      action: wasExpanded ? 'collapse' : 'expand',
      source,
      headerScreenRow,
      wasHeaderVisible,
    }
    onImmediateDraw()
  }

  toggleKind(
    kind: 'tool' | 'thinking',
    transcript: TranscriptState,
    notice: (tone: Tone, text: string) => void,
    onImmediateDraw: () => void,
  ): void {
    const available = new Set(this.renderedRows.filter(row => row.kind === kind && row.toggleable).map(row => row.blockId))
    if (!available.size) {
      notice('info', t(kind === 'tool' ? 'tool.noOutput' : 'thinking.none'))
      return
    }
    const { start: viewStart, end: viewEnd } = this.viewport.range
    const visibleIds = new Set<string>()
    let lastVisibleId: string | undefined
    for (let i = viewStart; i < viewEnd; i++) {
      const row = this.renderedRows[i]
      if (row && row.kind === kind && row.toggleable && available.has(row.blockId)) {
        visibleIds.add(row.blockId)
        lastVisibleId = row.blockId
      }
    }
    const targetId = (this.selectedBlockId && visibleIds.has(this.selectedBlockId))
      ? this.selectedBlockId
      : (lastVisibleId ?? transcript.blocks.findLast(item => item.kind === kind && available.has(item.id))?.id)
    if (!targetId) {
      notice('info', t(kind === 'tool' ? 'tool.noOutput' : 'thinking.none'))
      return
    }
    this.toggleBlockDisclosure(targetId, 'keyboard', onImmediateDraw)
  }

  selectTool(direction: -1 | 1, transcript: TranscriptState, onImmediateDraw: () => void): void {
    const available = new Set(this.renderedRows.filter(row => row.toggleable).map(row => row.blockId))
    const blocks = transcript.blocks.filter(block => available.has(block.id) && (block.kind === 'tool' || block.kind === 'thinking'))
    if (!blocks.length) return
    const previous = blocks.findIndex(block => block.id === this.selectedBlockId)
    const index = previous < 0 ? blocks.length - 1 : Math.max(0, Math.min(blocks.length - 1, previous + direction))
    this.selectedBlockId = blocks[index]!.id
    this.pendingViewportAction = { kind: 'reveal', blockId: this.selectedBlockId }
    onImmediateDraw()
  }

  private drawContextualTray(
    snap: AppRenderSnapshot,
    lines: string[],
    footerTop: number,
    minTop: number,
    margin: number,
    width: number,
    usable: number,
  ): void {
    this.historySearchRows.clear()
    this.turnRecoveryRows.clear()
    const search = snap.composer.historySearch
    const recovery = !search
      && !snap.showShortcuts
      && snap.turnRecovery
      && !snap.composer.editor.value
      && !snap.busy
      && !snap.shellCommand
      && !snap.form
      && !snap.request
      && !snap.commandSuggestions().length
      && !snap.fileSuggestions().length
      ? snap.turnRecovery
      : null
    if (!search && !snap.showShortcuts && !recovery) return
    const budget = Math.min(8, Math.max(0, footerTop - minTop))
    if (budget < 2) return

    let historySliceStart = 0
    let historySliceCount = 0
    let recoverySliceCount = 0
    const trayRows: string[] = []
    if (search) {
      const trayMeasure = width
      const zh = getLocale() === 'zh-CN'
      const countText = search.matches.length
        ? (zh ? `${search.matches.length} 条匹配` : `${search.matches.length} matches`)
        : ''
      const titlePart = `${theme.muted('── ')}${theme.focusBold(t('input.historySearch'))}${countText ? theme.muted(` (${countText})`) : ''}`
      const ruleWidth = Math.max(2, trayMeasure - displayWidth(titlePart) - 1)
      trayRows.push(`${titlePart} ${theme.muted(glyphs.rule.repeat(ruleWidth))}`)
      if (search.matches.length) {
        const itemBudget = Math.max(1, budget - 1)
        if (search.selected < search.scroll) search.scroll = search.selected
        else if (search.selected >= search.scroll + itemBudget) search.scroll = search.selected - itemBudget + 1
        search.scroll = Math.max(0, Math.min(search.scroll, Math.max(0, search.matches.length - itemBudget)))
        const start = search.scroll
        historySliceStart = start
        const needle = search.editor.value.trim().toLocaleLowerCase()
        const shownMatches = search.matches.slice(start, start + itemBudget)
        historySliceCount = shownMatches.length
        shownMatches.forEach((match, index) => {
          const lineCount = match.split(/\r?\n/).length
          const bytes = Buffer.byteLength(match, 'utf8')
          const metaParts = [
            ...(lineCount > 1 ? [zh ? `${lineCount} 行` : `${lineCount}L`] : []),
            ...(bytes >= 256 ? [formatByteSize(bytes)] : []),
          ]
          const meta = trayMeasure >= 48 && metaParts.length ? theme.muted(metaParts.join(' · ')) : ''
          const active = start + index === search.selected
          const flat = clean(match).replace(/\s+/g, ' ')
          const labelBudget = Math.max(6, trayMeasure - 3 - (meta ? displayWidth(meta) + 3 : 0))
          const fitted = truncateAnsi(flat, labelBudget, '…')
          let styled = active ? theme.focusBold(fitted) : fitted
          if (needle && !active) {
            const hitIdx = fitted.toLocaleLowerCase().indexOf(needle)
            if (hitIdx >= 0) {
              styled = fitted.slice(0, hitIdx) + theme.brandBold(fitted.slice(hitIdx, hitIdx + needle.length)) + fitted.slice(hitIdx + needle.length)
            }
          }
          const left = active ? `${theme.focus(glyphs.prompt)} ${styled}` : `  ${styled}`
          trayRows.push(meta ? pairedLine(left, meta, trayMeasure) : left)
        })
      } else {
        trayRows.push(`  ${theme.muted(t('input.noHistoryMatch'))}`)
      }
    } else if (recovery) {
      const reasoningEnabled = snap.host.status().reasoning?.enabled !== false
      const titlePart = `${theme.muted('── ')}${theme.error(t('recovery.title'))}`
      const hintText = width >= 72 ? theme.muted(t('recovery.hint')) : ''
      if (hintText && displayWidth(titlePart) + displayWidth(hintText) + 5 <= width) {
        const fill = Math.max(2, width - displayWidth(titlePart) - displayWidth(hintText) - 2)
        trayRows.push(`${titlePart} ${theme.muted(glyphs.rule.repeat(fill))} ${hintText}`)
      } else {
        const fill = Math.max(2, width - displayWidth(titlePart) - 1)
        trayRows.push(`${titlePart} ${theme.muted(glyphs.rule.repeat(fill))}`)
      }
      const actions = [
        { label: t('recovery.retry'), desc: t('recovery.retryMeta') },
        { label: t('recovery.switchModel'), desc: t('recovery.switchModelMeta') },
        { label: t(reasoningEnabled ? 'recovery.toggleReasoningOff' : 'recovery.toggleReasoningOn'), desc: t('recovery.reasoningMeta') },
        { label: t('recovery.setup'), desc: t('recovery.setupMeta') },
      ]
      const shownActions = actions.slice(0, Math.max(1, budget - 1))
      recoverySliceCount = shownActions.length
      shownActions.forEach((item, idx) => {
        const active = idx === recovery.selected
        const ptr = active ? theme.focus(glyphs.prompt) : ' '
        const num = active ? theme.focus(`${idx + 1}.`) : theme.muted(`${idx + 1}.`)
        const label = active ? theme.focusBold(item.label) : item.label
        const left = `${ptr} ${num} ${label}`
        const meta = width >= 66 ? theme.muted(item.desc) : ''
        trayRows.push(meta && displayWidth(left) + displayWidth(meta) + 3 <= width ? pairedLine(left, meta, width) : left)
      })
    } else {
      const titleText = t('input.shortcuts')
      const header = `${theme.muted('── ')}${theme.focusBold(titleText)} ${theme.muted(glyphs.rule.repeat(Math.max(2, width - displayWidth(titleText) - 4)))}`
      trayRows.push(header)
      const zh = getLocale() === 'zh-CN'
      if (width >= 68 && budget >= 6) {
        const colWidth = Math.floor((width - 4) / 2)
        const leftItems = [
          `Alt+O    ${t('command.transcript')}`,
          `Ctrl+R   ${t('input.historySearch')}`,
          `Ctrl+S   ${t('input.stashAction')}`,
          `/motion  ${t('command.motion')}`,
        ]
        const rightItems = zh
          ? [
              'Shift+Tab  切换审批 / 规划模式',
              'Ctrl+O/T   展开工具输出 / 思考',
              'Esc Esc    撤回到历史提问',
              '! / @      终端命令 / 引用文件',
            ]
          : [
              'Shift+Tab  Cycle approval / plan',
              'Ctrl+O/T   Toggle tool / thinking',
              'Esc Esc    Rewind to earlier turn',
              '! / @      Shell mode / @file mention',
            ]
        for (let idx = 0; idx < leftItems.length; idx++) {
          trayRows.push(`  ${padEndAnsi(theme.muted(leftItems[idx]!), colWidth)}  ${theme.muted(rightItems[idx] ?? '')}`)
        }
      } else {
        trayRows.push(
          `  Alt+O   ${t('command.transcript')}`,
          `  Ctrl+R  ${t('input.historySearch')}`,
          `  Ctrl+S  ${t('input.stashAction')}`,
          `  /motion ${t('command.motion')}`,
        )
      }
      trayRows.push(`  ${theme.mutedItalic(t('input.shortcutsClose'))}`)
    }

    const visible = trayRows.slice(0, budget)
    const startRow = Math.max(minTop, footerTop - visible.length)
    visible.forEach((line, index) => {
      lines[startRow + index] = indentRow(margin, padEndAnsi(truncateAnsi(line, width, '…'), width), usable)
      if (search && index >= 1 && index - 1 < historySliceCount) {
        this.historySearchRows.set(startRow + index, historySliceStart + index - 1)
      } else if (recovery && index >= 1 && index - 1 < recoverySliceCount) {
        this.turnRecoveryRows.set(startRow + index, index - 1)
      }
    })
  }

  private drawSuggestionsMenu(
    snap: AppRenderSnapshot,
    lines: string[],
    footerTop: number,
    minTop: number,
    margin: number,
    width: number,
    usable: number,
  ): void {
    const { composer } = snap
    const commands = snap.commandSuggestions()
    const files = commands.length ? [] : snap.fileSuggestions()
    const totalCount = commands.length || files.length

    this.commandMenuRows.clear()
    const availableHeight = Math.max(0, footerTop - minTop)
    if (!totalCount || availableHeight < 2) return

    const hasTopDivider = availableHeight >= 3
    const count = Math.min(6, totalCount, availableHeight - Number(hasTopDivider))
    const selected = Math.min(composer.commandSelection, totalCount - 1)
    if (selected < composer.commandMenuScroll) composer.commandMenuScroll = selected
    else if (selected >= composer.commandMenuScroll + count) composer.commandMenuScroll = selected - count + 1
    composer.commandMenuScroll = Math.max(0, Math.min(composer.commandMenuScroll, Math.max(0, totalCount - count)))
    const start = composer.commandMenuScroll
    const top = footerTop - count - Number(hasTopDivider)

    const visibleSlice = commands.length
      ? commands.slice(start, start + count).map(cmd => ({
          name: `/${cmd.name}`,
          rawName: cmd.name,
          matched: new Set(cmd.matchedIndices ?? []),
          arg: cmd.argHint ?? '',
          description: cmd.description,
        }))
      : files.slice(start, start + count).map(path => ({
          name: clean(`@${path}`),
          rawName: '',
          matched: new Set<number>(),
          arg: '',
          description: describeFileEntry(path, snap.host.fileSize?.(path)),
        }))

    if (hasTopDivider && top >= minTop) {
      lines[top] = indentRow(margin, dashedRule(width, theme.muted), usable)
    }

    const nameColWidth = commands.length
      ? Math.min(24, Math.max(14, ...visibleSlice.map(item => displayWidth(item.name) + (item.arg ? displayWidth(item.arg) + 1 : 0) + 2)))
      : Math.min(36, Math.max(16, ...visibleSlice.map(item => displayWidth(item.name) + 2)))

    const formatHighlightedName = (item: typeof visibleSlice[number], active: boolean) => {
      if (!item.rawName || !item.matched.size) {
        return active ? theme.focusBold(stripAnsi(item.name)) : item.name
      }
      let out = active ? theme.focusBold('/') : '/'
      for (let i = 0; i < item.rawName.length; i++) {
        const ch = item.rawName[i]!
        if (item.matched.has(i)) out += active ? theme.brandBold(ch) : theme.focusBold(ch)
        else out += active ? theme.focus(ch) : ch
      }
      return out
    }

    visibleSlice.forEach((item, offset) => {
      const rowIndex = top + Number(hasTopDivider) + offset
      const isSelected = start + offset === selected
      const highlightedName = formatHighlightedName(item, isSelected)
      const fullName = item.arg && width >= 48
        ? `${highlightedName} ${isSelected ? theme.focus(item.arg) : theme.muted(item.arg)}`
        : highlightedName
      const plainNameWidth = displayWidth(item.name) + (item.arg && width >= 48 ? displayWidth(item.arg) + 1 : 0)
      const padSpaces = nameColWidth ? ' '.repeat(Math.max(0, nameColWidth - plainNameWidth)) : ''
      const desc = item.description && width >= 38
        ? `  ${isSelected && commands.length ? item.description : theme.muted(item.description)}`
        : ''
      const rowContent = isSelected
        ? `${theme.focus(glyphs.prompt)} ${fullName}${padSpaces}${desc}`
        : `  ${fullName}${padSpaces}${desc}`
      lines[rowIndex] = indentRow(margin, padEndAnsi(truncateAnsi(rowContent, width, '…'), width), usable)
      this.commandMenuRows.set(rowIndex, start + offset)
    })
  }

  composeFrame(snap: AppRenderSnapshot): { frame: TerminalFrame; approvalSignature?: string } {
    const columns = Math.max(2, snap.columns || 80)
    const rows = Math.max(1, snap.rows || 24)
    const { now, composer } = snap
    const { viewport } = this

    const activeEditor = snap.form
      ? snap.form.editor
      : snap.request
        ? (snap.request.mode === 'select' ? null : snap.request.editor)
        : (composer.historySearch?.editor ?? composer.editor)

    const masked = snap.form?.masked ?? false
    const value = activeEditor?.value ?? ''
    const shown = masked ? splitGraphemes(value).map(() => '•').join('') : value
    const shownCursor = masked ? splitGraphemes(value.slice(0, activeEditor?.cursor ?? 0)).length : (activeEditor?.cursor ?? 0)

    const baseGeo = computeScreenGeometry(columns, rows, 1)
    const inputLines = layout(shown, baseGeo.inputWidth)
    const position = cursorPosition(inputLines, shownCursor)
    const geometry = computeScreenGeometry(columns, rows, inputLines.length)
    this.lastGeometry = geometry
    const { margin, contentWidth, usableColumns } = geometry

    const selectPanelMode = Boolean(snap.request?.mode === 'select' || (snap.form && !activeEditor))
    const lines = Array<string>(rows).fill('')

    const reducedMotion = Boolean(snap.host.settings.reducedMotion)
    const animated = !reducedMotion && !snap.request && !snap.form && !composer.historySearch && !snap.showShortcuts && viewport.following
    const elapsedMs = snap.busy || snap.shellCommand ? Math.max(0, now - snap.runStartedAt) : 0
    const spinnerTick = animated ? Math.floor(elapsedMs / ANIMATION_TICK_MS) : 0

    this.queueWasPresented = Boolean(
      snap.queue.count && !snap.form && !snap.request && !composer.historySearch && !snap.showShortcuts && viewport.following,
    )

    const includeIdentityInStream = !snap.form && !snap.title
    const statusSnapshot = snap.host.status()
    const identityMaxRows = Math.max(0, (selectPanelMode ? rows - 1 : geometry.footerTop) - 1)
    const identityLines = includeIdentityInStream
      ? startupHeader({
          width: contentWidth,
          maxRows: Math.min(5, identityMaxRows),
          workspacePath: snap.host.workspacePath,
          status: statusSnapshot,
          version: snap.version,
        })
      : []
    const headerSig = includeIdentityInStream ? `${contentWidth}:${identityLines.join('\n')}` : ''

    const anchor = !viewport.following ? this.renderedRows[viewport.offset] : undefined
    const pendingToolId = snap.request
      ? snap.transcript.blocks.find(block => block.kind === 'tool' && block.call.id === snap.request!.value.requestId)?.id
      : undefined

    const transcriptRows = this.presentation.render(snap.transcript, {
      width: contentWidth,
      expanded: this.expanded,
      selectedBlockId: this.selectedBlockId,
      now,
      spinnerFrame: spinnerTick,
      reducedMotion,
      workspacePath: snap.host.workspacePath,
      pendingToolCallId: snap.request?.value.requestId,
      runBusy: snap.busy,
    })

    const transcriptChanged = transcriptRows !== this.sourceRows || pendingToolId !== this.hiddenToolId || headerSig !== this.lastHeaderSig
    if (transcriptChanged) {
      this.sourceRows = transcriptRows
      this.hiddenToolId = pendingToolId
      this.lastHeaderSig = headerSig
      const visible = pendingToolId ? transcriptRows.filter(row => row.blockId !== pendingToolId) : transcriptRows
      const filteredBody = visible.filter(
        (row, index) => row.kind !== 'gap' || (index > 0 && visible[index - 1]?.kind !== 'gap' && index < visible.length - 1),
      )
      const identityTranscriptRows: TranscriptRow[] = identityLines.map((text, idx) => ({
        id: `startup-identity:${idx}`,
        blockId: 'startup-identity',
        kind: 'divider',
        text,
        sourceOffset: -10,
        sourceLine: idx,
      }))
      if (identityTranscriptRows.length && filteredBody.length) {
        identityTranscriptRows.push({
          id: 'startup-identity:gap',
          blockId: 'startup-identity',
          kind: 'gap',
          text: '',
          sourceOffset: -10,
          sourceLine: identityLines.length,
        })
      }
      this.renderedRows = [...identityTranscriptRows, ...filteredBody]
    }

    this.visibleRequestActions.clear()
    this.approvalActionRows.clear()
    this.hiddenRequestDetails = 0
    this.lastApprovalBody = null
    this.lastFormRows = []
    this.lastActivityRow = selectPanelMode ? null : geometry.activityRow
    this.lastStatusRow = selectPanelMode ? null : geometry.statusRow

    const availableAboveFooter = selectPanelMode ? Math.max(0, rows - 1) : geometry.footerTop
    const topBreathingRow = availableAboveFooter >= 8 && (!snap.form || snap.form.kind !== 'setup') ? 1 : 0
    const bottomBreathingRow = !selectPanelMode && availableAboveFooter >= 12 && !snap.form && !snap.request && geometry.activityRow !== null
      ? 1
      : 0
    const baseBodyHeight = Math.max(0, availableAboveFooter - topBreathingRow - bottomBreathingRow)

    const requestBudget = Math.min(18, availableAboveFooter)
    let requestRows: string[] = []
    if (snap.request) {
      const renderedApproval = renderApprovalDialog({
        state: snap.request,
        transcript: snap.transcript,
        workspacePath: snap.host.workspacePath,
        selection: snap.selection,
        visibleRequestActions: this.visibleRequestActions,
        width: contentWidth,
        height: requestBudget,
      })
      requestRows = renderedApproval.rows
      this.hiddenRequestDetails = renderedApproval.hiddenDetails
      this.lastApprovalBody = renderedApproval.bodyLayout
    }
    const requestStart = availableAboveFooter - requestRows.length
    if (this.lastApprovalBody) {
      this.lastApprovalBody.screenTop = requestStart + this.lastApprovalBody.offsetInCard
    }

    const activeDockRows = snap.request || snap.form
      ? []
      : dockRows(snap, contentWidth, Math.min(7, Math.floor(baseBodyHeight / 3)), elapsedMs, reducedMotion)
    const shownDockRows = composer.historySearch || snap.showShortcuts ? [] : activeDockRows
    const dockStart = geometry.footerTop - activeDockRows.length
    const showRecoveryTray = Boolean(
      !composer.historySearch
      && !snap.showShortcuts
      && snap.turnRecovery
      && !composer.editor.value
      && !snap.busy
      && !snap.shellCommand
      && !snap.form
      && !snap.request
      && !snap.commandSuggestions().length
      && !snap.fileSuggestions().length,
    )
    const recoveryTrayRows = showRecoveryTray ? Math.min(5, Math.max(0, geometry.footerTop - topBreathingRow)) : 0

    let transcriptHeight = baseBodyHeight
    if (snap.request) {
      transcriptHeight = Math.max(0, requestStart - topBreathingRow - Number(requestStart > topBreathingRow))
    } else if (activeDockRows.length) {
      transcriptHeight = Math.max(0, dockStart - topBreathingRow - 1)
    } else if (recoveryTrayRows >= 2) {
      transcriptHeight = Math.max(0, geometry.footerTop - recoveryTrayRows - topBreathingRow - 1)
    }

    this.contentTop = topBreathingRow
    viewport.resize(transcriptHeight)
    if (transcriptChanged) viewport.setRows(this.renderedRows.map(row => ({ key: row.id })))
    const vpAction = this.pendingViewportAction
    this.pendingViewportAction = undefined
    if (vpAction && transcriptHeight > 0 && this.renderedRows.length > 0) {
      const firstAfter = this.renderedRows.findIndex(row => row.blockId === vpAction.blockId && row.kind !== 'gap')
      if (firstAfter >= 0) {
        let lastAfter = firstAfter
        for (let idx = this.renderedRows.length - 1; idx > firstAfter; idx--) {
          const candidate = this.renderedRows[idx]!
          if (candidate.blockId === vpAction.blockId && candidate.kind !== 'gap') {
            lastAfter = idx
            break
          }
        }
        const blockSpan = lastAfter - firstAfter + 1
        const maxOffset = Math.max(0, this.renderedRows.length - transcriptHeight)

        if (vpAction.kind === 'disclosure') {
          if (vpAction.action === 'expand') {
            if (vpAction.wasHeaderVisible) {
              let desired = firstAfter - vpAction.headerScreenRow
              const desiredVisible = vpAction.source === 'keyboard'
                ? Math.min(blockSpan, transcriptHeight)
                : Math.min(blockSpan, Math.max(3, transcriptHeight - vpAction.headerScreenRow))
              if (firstAfter + desiredVisible > desired + transcriptHeight) {
                desired = Math.min(firstAfter, firstAfter + desiredVisible - transcriptHeight)
              }
              viewport.pinOffset(Math.max(0, Math.min(maxOffset, desired)))
            } else {
              const desiredVisible = Math.min(blockSpan, transcriptHeight)
              const desired = firstAfter < viewport.offset
                ? firstAfter
                : Math.min(firstAfter, firstAfter + desiredVisible - transcriptHeight)
              viewport.pinOffset(Math.max(0, Math.min(maxOffset, desired)))
            }
          } else {
            const pinnedRow = vpAction.wasHeaderVisible ? vpAction.headerScreenRow : 0
            const desired = Math.max(0, Math.min(maxOffset, firstAfter - pinnedRow))
            viewport.pinOffset(desired)
          }
        } else {
          const minSpanEnd = Math.min(lastAfter + 1, firstAfter + Math.min(transcriptHeight, 5))
          let desired = viewport.offset
          if (firstAfter < desired) {
            desired = firstAfter
          } else if (minSpanEnd > desired + transcriptHeight) {
            desired = Math.min(firstAfter, minSpanEnd - transcriptHeight)
          }
          if (desired !== viewport.offset) {
            viewport.pinOffset(Math.max(0, Math.min(maxOffset, desired)))
          }
        }
      }
    } else if (transcriptChanged && anchor && !this.renderedRows.some(row => row.id === anchor.id)) {
      const candidates = this.renderedRows.map((row, index) => ({ row, index })).filter(item => item.row.blockId === anchor.blockId)
      const target = candidates.findLast(item => item.row.sourceLine <= anchor.sourceLine && item.row.sourceOffset <= anchor.sourceOffset) ?? candidates.at(0)
      if (target) viewport.scroll(target.index - viewport.offset)
    }

    if (snap.form) {
      const topPad = availableAboveFooter >= 10 && snap.form.kind !== 'setup' ? 1 : 0
      this.lastFormTopPad = topPad
      const formBudget = Math.max(0, availableAboveFooter - topPad)
      const formLines = snap.form.rows(contentWidth, formBudget).slice(0, formBudget)
      this.lastFormRows = formLines.map(text => ({ text }))
      const formSel = snap.selection?.surface === 'form' ? snap.selection : null
      formLines.forEach((line, index) => {
        const painted = formSel ? applyRowSelectionHighlight(formSel, index, line, contentWidth) : line
        lines[topPad + index] = indentRow(margin, painted, usableColumns)
      })
    } else {
      if (!viewport.following && topBreathingRow === 1 && !snap.request && viewport.offset > 0) {
        const stickyUser = findStickyPromptAbove(this.renderedRows, snap.transcript, viewport.range.start)
        if (stickyUser) {
          const crumb = truncateAnsi(`${theme.muted(`${glyphs.prompt} `)}${theme.muted(stickyUser)}`, contentWidth, '…')
          lines[0] = indentRow(margin, theme.userSurface(crumb, contentWidth), usableColumns)
        }
      }

      const transcriptSel = snap.selection?.surface === 'transcript' ? snap.selection : null
      const viewStart = viewport.range.start
      this.renderedRows.slice(viewStart, viewport.range.end).forEach((row, index) => {
        if (index < transcriptHeight) {
          const painted = transcriptSel ? applyRowSelectionHighlight(transcriptSel, viewStart + index, row.text, contentWidth) : row.text
          lines[topBreathingRow + index] = indentRow(margin, painted, usableColumns)
        }
      })
      requestRows.forEach((line, index) => {
        if (requestStart + index >= 0 && requestStart + index < availableAboveFooter) {
          lines[requestStart + index] = indentRow(margin, line, usableColumns)
          const plainChoice = stripAnsi(line).trimStart()
          const choiceMatch = /^(?:❯\s+)?([1-9])\.\s/.exec(plainChoice)
          if (choiceMatch) this.approvalActionRows.set(requestStart + index, Number(choiceMatch[1]) - 1)
        }
      })
      shownDockRows.forEach((line, index) => {
        if (dockStart + index >= topBreathingRow && dockStart + index < geometry.footerTop) {
          lines[dockStart + index] = indentRow(margin, line, usableColumns)
        }
      })
    }

    let cursor: { row: number; column: number; visible: boolean } | null = null
    if (selectPanelMode) {
      const fullHint = snap.form
        ? snap.form.footerHint
        : snap.request && requestRows.length < 2
          ? t('approval.resize')
          : t(this.hiddenRequestDetails ? 'approval.detailsKeys' : 'approval.hint')
      const compactHint = this.hiddenRequestDetails ? t('approval.detailsKeysCompact') : t('approval.hintCompact')
      const chosenHint = fittingHint([fullHint, compactHint, 'Enter / Esc'], Math.max(1, contentWidth - 2))
      const footerLine = snap.toastText
        ? pairedLine(theme.mutedItalic(chosenHint), theme.ok(`${glyphs.tick} ${snap.toastText}`), Math.max(1, contentWidth - 2))
        : theme.mutedItalic(chosenHint)
      lines[rows - 1] = indentRow(margin, `  ${footerLine}`, usableColumns)
    } else {
      const activity = renderActivityRow(snap, viewport, contentWidth, elapsedMs, reducedMotion)
      if (geometry.activityRow !== null) {
        lines[geometry.activityRow] = indentRow(margin, truncateAnsi(activity, contentWidth), usableColumns)
      }

      const isShellInput = !snap.form && !snap.request && !composer.historySearch && !composer.draftSubmitOptions && value.startsWith('!')
      const rulePainter = isShellInput ? theme.shell : theme.muted
      const putRow = (row: number, content: string) => {
        if (row >= 0 && row < rows - 1) lines[row] = indentRow(margin, content, usableColumns)
      }

      putRow(geometry.topRule, horizontalRule(contentWidth, rulePainter))

      const activeCommands = !snap.form && !snap.request && !composer.historySearch ? snap.commandSuggestions() : []
      const inlineGhost = !snap.form && !snap.request && !composer.historySearch && !masked && inputLines.length === 1
        ? composer.computeInlineGhost(shown, shownCursor, activeCommands)
        : ''

      const maxEditorStart = Math.max(0, inputLines.length - geometry.editorHeight)
      let editorStart: number
      if (!snap.form && !snap.request && !composer.historySearch) {
        if (composer.editorFollowCursor) {
          if (position.row < composer.editorScroll) composer.editorScroll = position.row
          else if (position.row >= composer.editorScroll + geometry.editorHeight) {
            composer.editorScroll = position.row - geometry.editorHeight + 1
          }
        }
        composer.editorScroll = Math.max(0, Math.min(maxEditorStart, composer.editorScroll))
        editorStart = composer.editorScroll
      } else {
        editorStart = Math.max(0, position.row - geometry.editorHeight + 1)
      }
      this.lastEditorStart = editorStart

      for (let index = 0; index < geometry.editorHeight; index++) {
        const line = inputLines[editorStart + index]
        const placeholder = snap.form
          ? (geometry.activityRow === null ? snap.form.editorLabel : '')
          : t(
              snap.request?.mode === 'deny'
                ? 'approval.reasonPlaceholder'
                : snap.request
                  ? 'question.inputHint'
                  : composer.historySearch
                    ? 'input.historySearch'
                    : 'input.placeholder',
            )
        const rawEditorLine = clean(line?.text ?? '')
        let styledEditorLine = !snap.form && !snap.request && !composer.historySearch
          ? styleComposerChips(rawEditorLine, composer.knownChips())
          : rawEditorLine
        if (line && activeEditor && !masked) {
          const selCols = visualLineSelectionRange(line, activeEditor)
          if (selCols) {
            styledEditorLine = paintSelectionRange(styledEditorLine, selCols[0], selCols[1], theme.selectionSgr())
          }
        }
        const ghostSuffix = index === 0 && inlineGhost ? theme.muted(clean(inlineGhost)) : ''
        const placeholderStyled = theme.muted(placeholder)
        const content = !shown && index === 0 ? placeholderStyled : `${styledEditorLine}${ghostSuffix}`
        const promptMark = `${glyphs.prompt} `
        const marker = index === 0
          ? (isShellInput ? theme.shell('! ') : snap.busy ? theme.muted(promptMark) : theme.brand(promptMark))
          : '  '
        putRow(geometry.editorTop + index, `${marker}${padEndAnsi(content, geometry.inputWidth)}`)
      }

      putRow(geometry.bottomRule, horizontalRule(contentWidth, rulePainter))

      const fallbackHint = snap.form
        ? snap.form.footerHint
        : snap.request
          ? t('input.answerKeys')
          : composer.historySearch
            ? t('input.historyKeys')
            : geometry.activityRow === null && snap.queue.count
              ? t('input.queueCount', { count: snap.queue.count })
              : isShellInput
                ? t('shell.hint')
                : snap.busy
                  ? t('run.stopHint')
                  : !shown
                    ? t('status.help')
                    : composer.hasActivePasteChip(shown)
                      ? t('input.pasteChipKeys')
                      : t('input.sendKeys')

      const statusWidth = Math.max(1, contentWidth - 2)
      const metadata = snap.form || snap.request
        ? theme.mutedItalic(truncateAnsi(fallbackHint, statusWidth, '…'))
        : renderStatusLine(snap, statusSnapshot, statusWidth, fallbackHint)
      lines[geometry.statusRow] = indentRow(margin, `  ${metadata}`, usableColumns)

      const cursorInView = position.row >= editorStart && position.row < editorStart + geometry.editorHeight
      if (activeEditor && !snap.showShortcuts && cursorInView) {
        cursor = {
          row: Math.max(0, Math.min(rows - 2, geometry.editorTop + position.row - editorStart)),
          column: Math.min(columns - 2, geometry.textColumn + position.column),
          visible: true,
        }
      }
    }

    this.drawContextualTray(snap, lines, geometry.footerTop, topBreathingRow, margin, contentWidth, usableColumns)
    this.drawSuggestionsMenu(snap, lines, geometry.footerTop, topBreathingRow, margin, contentWidth, usableColumns)

    const frame = createFrame({ columns, rows, lines, cursor })
    const reqVal = snap.request?.value
    const approvalSignature = reqVal
      ? JSON.stringify([reqVal.requestId, reqVal.question, reqVal.options, reqVal.command, reqVal.path, reqVal.reason])
      : undefined
    return { frame, approvalSignature }
  }
}
