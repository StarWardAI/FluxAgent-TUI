import { isModelConfigured, type HostEvent, type RewindMode, type SubmitOptions, type TaskItem } from '../host/terminalHost'
import { t, type MessageKey } from '../i18n'
import { splitGraphemes, type TerminalFrame } from '../terminal/index.js'
import { AppCompositor } from './appCompositor.js'
import { ACTIVE_BACKGROUND, STATUS_REFRESH_MS, applySubagentProgressEvent, formatCompactionNotice, resolveAgentActivityLabel, type ActiveEditorRef, type FormKind, type RemediationState, type RequestState, type StartupAction, type SubagentView, type TerminalAppOptions, type Tone, type TurnRecoveryState } from './appTypes.js'
import { answerApprovalRequest, handleApprovalRequestKey, syncApprovalRequestFromAgentEvent } from './approvalDialog.js'
import { ComposerController } from './composerController.js'
import { emptyEditor } from './editorModel.js'
import type { NativeForm } from './forms.js'
import { InputDecoder } from './input.js'
import { KeybindingDispatcher } from './keybindingDispatcher.js'
import { computeScreenGeometry } from './layout.js'
import { ANIMATION_TICK_MS, stepDisplayedTokens } from './motion.js'
import { MouseSelectionController } from './mouseSelectionController.js'
import { expandPastedChips } from './pastedChips.js'
import { copyFromTranscript, copyTextWithClipboards, executeSlashCommand, executeTurnRecoveryAction, instantiateForm, type SlashCommandContext } from './slashCommandHandler.js'
import { appendBlock, blocksFromTurns, createTranscript, reduceAgentEvent, settleTranscript, shellBlock } from './transcript.js'
import { TranscriptReader } from './transcriptReader.js'
import { initialVim } from './vim.js'

export type { StartupAction, TerminalAppOptions }

export class TerminalApp {
  private transcript = createTranscript()
  private readonly compositor = new AppCompositor()
  private readonly composer = new ComposerController()
  private readonly mouse: MouseSelectionController
  private readonly keys: KeybindingDispatcher
  private showShortcuts = false
  private reader?: TranscriptReader
  private queue: { count: number; latest?: string } = { count: 0 }
  private request: RequestState | null = null
  private form: NativeForm | null = null
  private busy = false
  private compacting = false
  private tasks: TaskItem[] = []
  private shellCommand: string | null = null
  private readonly subagents = new Map<string, SubagentView>()
  private backgroundRunning = 0
  private copyToast: { text: string; until: number } | null = null
  private copyToastTimer?: ReturnType<typeof setTimeout>
  private pendingStreamBuffer = ''
  private streamDrainTimer?: ReturnType<typeof setTimeout>
  private customStatus = ''
  private statusRunning = false
  private statusQueued = false
  private statusTimer?: ReturnType<typeof setInterval>
  private runStartedAt = 0
  private lastActivityAt = 0
  private runStartOutput = 0
  private displayedTokens = 0
  private activityLabel: MessageKey = 'run.preparing'
  private columns: number
  private rows: number
  private title = ''
  private exitArmed = false
  private exitTimer?: ReturnType<typeof setTimeout>
  private drawTimer?: ReturnType<typeof setTimeout>
  private approvalRetry?: ReturnType<typeof setTimeout>
  private animation?: ReturnType<typeof setInterval>
  private pendingRemediation: RemediationState | null = null
  private turnRecovery: TurnRecoveryState | null = null
  private suppressRewindEventNotice = false
  private unsubscribe?: () => void
  private destroyed = false
  private transition = false
  private current?: TerminalFrame
  private readonly decoder: InputDecoder

  private get inputWidth(): number { return computeScreenGeometry(this.columns, this.rows, 1).inputWidth }
  private effectiveHostConfig() { return this.options.host.effectiveConfig ?? this.options.host.config }

  constructor(private readonly options: TerminalAppOptions) {
    this.columns = options.columns
    this.rows = options.rows
    const sharedBridge = {
      compositor: this.compositor, composer: this.composer,
      getForm: () => this.form, getRequest: () => this.request,
      getTurnRecovery: () => this.turnRecovery,
      getShowShortcuts: () => this.showShortcuts, setShowShortcuts: (value: boolean) => { this.showShortcuts = value },
      getActiveEditorRef: () => this.getActiveEditorRef(),
      commandSuggestions: () => this.commandSuggestions(), fileSuggestions: () => this.fileSuggestions(),
      copyTextToClipboards: (text: string, mode?: 'copy' | 'cut') => this.copyTextToClipboards(text, mode),
      submit: () => this.submit(), executeTurnRecovery: (idx: number) => this.executeTurnRecovery(idx),
      invalidate: () => this.invalidate(),
    }
    this.mouse = new MouseSelectionController({
      ...sharedBridge,
      getColumns: () => this.columns, getRows: () => this.rows,
      toggleBlockDisclosure: (blockId, source) => this.compositor.toggleBlockDisclosure(blockId, source, () => this.drawImmediate()),
      answerRequest: (answer, reason) => this.answerRequest(answer, reason),
    })
    this.keys = new KeybindingDispatcher({
      ...sharedBridge,
      host: options.host, mouse: this.mouse,
      getInputWidth: () => this.inputWidth, getTranscript: () => this.transcript,
      getReader: () => this.reader, closeReader: () => { this.reader = undefined }, openReader: () => this.openReader(),
      closeForm: () => this.closeForm(), openForm: kind => this.openForm(kind),
      handleRequest: reqKey => {
        if (!this.request) return
        handleApprovalRequestKey({
          request: this.request, inputWidth: this.inputWidth,
          visibleRequestActions: this.compositor.visibleRequestActions,
          stopHost: () => this.options.host.stop(), answer: (answer, reason) => this.answerRequest(answer, reason),
        }, reqKey)
      },
      clearTurnRecovery: () => { this.turnRecovery = null },
      getBusy: () => this.busy, getShellCommand: () => this.shellCommand, getQueueCount: () => this.queue.count,
      flushStreamBuffer: () => this.flushStreamBuffer(),
      onInvalidateCallback: this.options.onInvalidate, onExit: () => this.options.onExit(),
      armCtrlCExit: () => this.armCtrlCExit(), triggerSystemPaste: () => this.triggerSystemPaste(),
      copyFromTranscript: arg => copyFromTranscript(this.slashContext(), arg),
      launchExternalEditor: () => this.launchExternalEditor(),
      toggle: kind => this.compositor.toggleKind(kind, this.transcript, (tone, msg) => this.notice(tone, msg), () => this.drawImmediate()),
      selectTool: dir => this.compositor.selectTool(dir, this.transcript, () => this.drawImmediate()),
      notice: (tone, text) => this.notice(tone, text), report: error => this.report(error), draw: () => this.draw(),
    })
    this.decoder = new InputDecoder(key => this.keys.handle(key))
  }

  private submitInitialPrompt(prompt: string): void {
    const trimmed = prompt.trim()
    if (!trimmed || this.destroyed) return
    this.composer.editor = emptyEditor(trimmed)
    this.submit()
  }

  start(): void {
    this.unsubscribe = this.options.host.subscribe(event => this.onHostEvent(event))
    this.refreshStatus()
    const project = this.options.host.projectMcp()
    if (project.untrusted.length) this.notice('warning', t('mcp.untrustedNotice', { count: project.untrusted.length }))
    else if (project.digest && (project.hasHooks || project.hasExecPolicy)) this.notice('warning', t('hooks.untrustedNotice'))
    this.statusTimer = setInterval(() => { if (!this.busy) this.refreshStatus() }, STATUS_REFRESH_MS)
    const initialPrompt = this.options.initialPrompt?.trim() || ''
    const resumeId = this.options.resumeSessionId?.trim() || ''
    if (!isModelConfigured(this.effectiveHostConfig())) {
      if (initialPrompt) this.composer.editor = emptyEditor(initialPrompt)
      this.openForm('setup')
    } else if (resumeId) {
      this.options.host.switchConversation(resumeId).then(() => {
        if (this.destroyed) return
        if (!this.transcript.blocks.length && this.options.host.turns().length) {
          this.transcript = blocksFromTurns(this.options.host.turns())
          this.compositor.viewport.followTail()
        }
        if (initialPrompt) this.submitInitialPrompt(initialPrompt)
        this.invalidate()
      }, error => this.report(error))
    } else if (this.options.startup === 'resume') {
      this.openForm('resume')
    } else if (this.options.startup === 'continue') {
      this.options.host.continueLatest().then(found => {
        if (this.destroyed) return
        if (!found) this.notice('info', t('conversation.notFound'))
        if (initialPrompt) this.submitInitialPrompt(initialPrompt)
        this.invalidate()
      }, error => this.report(error))
    } else if (initialPrompt) {
      this.submitInitialPrompt(initialPrompt)
    }
    this.draw()
  }

  get frame(): TerminalFrame | undefined { return this.current }
  write(data: string): void { if (!this.destroyed) this.decoder.write(data) }
  resize(columns: number, rows: number): void { this.columns = columns; this.rows = rows; this.invalidate() }

  dispose(): void {
    this.destroyed = true
    this.mouse.stopAutoScroll()
    this.unsubscribe?.()
    this.form?.dispose()
    this.reader?.dispose()
    this.compositor.dispose()
    this.decoder.dispose()
    clearTimeout(this.drawTimer)
    clearTimeout(this.approvalRetry)
    clearTimeout(this.exitTimer)
    clearTimeout(this.streamDrainTimer)
    clearTimeout(this.copyToastTimer)
    clearInterval(this.animation)
    clearInterval(this.statusTimer)
  }

  private armCtrlCExit(): void {
    if (this.exitArmed) { this.options.onExit(); return }
    this.exitArmed = true
    this.exitTimer = setTimeout(() => { this.exitArmed = false; this.invalidate() }, 1_500)
    this.invalidate()
  }

  private drawImmediate(): void { clearTimeout(this.drawTimer); this.drawTimer = undefined; this.draw() }

  private flushStreamBuffer(): void {
    clearTimeout(this.streamDrainTimer)
    this.streamDrainTimer = undefined
    if (!this.pendingStreamBuffer) return
    const chunk = this.pendingStreamBuffer
    this.pendingStreamBuffer = ''
    this.transcript = reduceAgentEvent(this.transcript, { type: 'stream:delta', text: chunk }, Date.now())
  }

  private scheduleStreamDrain(): void {
    if (this.streamDrainTimer || !this.pendingStreamBuffer || this.destroyed) return
    this.streamDrainTimer = setTimeout(() => {
      this.streamDrainTimer = undefined
      if (this.destroyed || !this.pendingStreamBuffer) return
      const step = Math.max(24, Math.ceil(this.pendingStreamBuffer.length * 0.55))
      const points = splitGraphemes(this.pendingStreamBuffer)
      const slice = points.slice(0, step).join('')
      this.pendingStreamBuffer = points.slice(step).join('')
      if (slice) {
        this.transcript = reduceAgentEvent(this.transcript, { type: 'stream:delta', text: slice }, Date.now())
        this.invalidate()
      }
      if (this.pendingStreamBuffer) this.scheduleStreamDrain()
    }, 14)
  }

  private configSignature(): string {
    const cfg = this.effectiveHostConfig()
    const status = this.options.host.status()
    return JSON.stringify([cfg.activeApiConfigId ?? '', cfg.provider ?? '', cfg.baseUrl ?? '', cfg.model ?? '', cfg.apiKey ?? '', status.reasoning?.enabled ?? null, status.reasoning?.effort ?? ''])
  }

  private invalidate(): void {
    if (this.destroyed || this.drawTimer) return
    this.drawTimer = setTimeout(() => { this.drawTimer = undefined; if (!this.destroyed) this.draw() }, 16)
  }

  private notice(tone: Tone, text: string): void {
    this.transcript = appendBlock(this.transcript, { kind: 'notice', tone, text })
    this.invalidate()
  }
  private report(error: unknown): void {
    this.notice('error', t('error.prefix', { message: error instanceof Error ? error.message : String(error) }))
  }
  private detail(title: string, text: string): void {
    this.transcript = appendBlock(this.transcript, { kind: 'detail', title, text })
    this.compositor.viewport.followTail()
  }

  private onHostEvent(event: HostEvent): void {
    const now = Date.now()
    switch (event.type) {
      case 'agent': {
        const agent = event.event
        this.lastActivityAt = now
        this.request = syncApprovalRequestFromAgentEvent(this.request, agent, () => {
          if (this.reader || this.composer.historySearch || this.showShortcuts || this.form) this.decoder.discardPendingEscape()
          this.closeReadingPanels()
          this.form?.dispose()
          this.form = null
          this.compositor.visibleRequestActions.clear()
        })
        this.activityLabel = resolveAgentActivityLabel(this.activityLabel, agent)
        if (agent.type.startsWith('task:') || agent.type === 'work:execution') this.tasks = this.options.host.tasks()
        if (agent.type.startsWith('runtime-task:')) this.countBackground()
        applySubagentProgressEvent(this.subagents, agent, now)
        if (agent.type === 'stream:delta' && !this.options.host.settings.reducedMotion && agent.text.length > 36) {
          const graphemes = splitGraphemes(agent.text)
          const immediateCount = Math.max(16, Math.ceil(graphemes.length * 0.45))
          this.pendingStreamBuffer += graphemes.slice(immediateCount).join('')
          this.transcript = reduceAgentEvent(this.transcript, { type: 'stream:delta', text: immediateCount ? graphemes.slice(0, immediateCount).join('') : '' }, now)
          this.scheduleStreamDrain()
        } else {
          this.flushStreamBuffer()
          this.transcript = reduceAgentEvent(this.transcript, agent, now)
        }
        break
      }
      case 'run':
        this.flushStreamBuffer()
        this.busy = event.status === 'started'
        if (this.busy) {
          this.turnRecovery = null
          this.tasks = this.options.host.tasks()
          this.subagents.clear()
          this.startActivity()
        } else {
          clearInterval(this.animation)
          this.request = null
          const outcome = event.settlement?.outcome ?? 'completed'
          this.transcript = settleTranscript(this.transcript, outcome, now)
          if (outcome === 'interrupted' || outcome === 'cancelled') this.notice('warning', t('run.stopped'))
          if (outcome === 'failed') {
            const errText = event.settlement?.error ?? ''
            const lastBlock = this.transcript.blocks.at(-1)
            if (lastBlock?.kind === 'notice' && lastBlock.tone === 'error') {
              if (errText && !lastBlock.text.includes(errText)) {
                this.transcript = { ...this.transcript, blocks: [...this.transcript.blocks.slice(0, -1), { ...lastBlock, text: t('run.failed', { message: errText }) }] }
              }
            } else {
              this.notice('error', t('run.failed', { message: errText }))
            }
            if (this.options.host.failedTurn?.()) this.turnRecovery = { selected: 0, error: errText }
          }
        }
        break
      case 'input': this.notice('info', t('run.steered')); break
      case 'queue': this.queue = event; break
      case 'conversation': {
        this.closeReadingPanels()
        this.turnRecovery = null
        this.pendingRemediation = null
        this.queue = { count: 0 }
        if (event.reason !== 'rewound') this.composer.resetConversationDrafts()
        this.mouse.clear()
        this.transcript = blocksFromTurns(event.turns)
        if (event.reason !== 'rewound') this.title = event.title ?? ''
        this.tasks = this.options.host.tasks()
        this.countBackground()
        this.request = null
        this.compositor.resetForConversation()
        if (event.reason !== 'rewound') {
          this.notice('info', event.reason === 'new' ? t('conversation.new') : t('conversation.switched', { title: event.title || t('resume.untitled') }))
        } else if (!this.suppressRewindEventNotice) {
          this.notice('warning', t('rewind.done'))
        }
        break
      }
      case 'persistence': if (event.error) this.notice('error', t('error.persistence', { message: event.error })); break
      case 'config': this.scheduleActivity(); break
      case 'compaction': {
        if (event.status === 'started') { this.busy = this.compacting = true; this.startActivity() }
        else {
          this.busy = this.compacting = false
          clearInterval(this.animation)
          const formatted = formatCompactionNotice(event)
          this.notice(formatted.tone, formatted.text)
        }
        break
      }
    }
    if (event.type !== 'agent' && event.type !== 'input' && event.type !== 'queue' && event.type !== 'persistence') {
      this.refreshStatus()
    }
    this.invalidate()
  }

  private refreshStatus(): void {
    const host = this.options.host
    if (!host.settings.statusLine?.command) { this.customStatus = ''; return }
    if (this.statusRunning) { this.statusQueued = true; return }
    this.statusRunning = true
    const status = host.status()
    const percent = status.contextWindow > 0 ? Math.min(100, Math.round((status.contextTokens / status.contextWindow) * 100)) : null
    host.statusLine({
      model: status.model, provider: status.provider, mode: status.mode, approvalPolicy: status.approvalPolicy,
      workspace: host.workspacePath, conversationId: host.conversationId, title: this.title, busy: this.busy,
      context: { tokens: status.contextTokens, window: status.contextWindow, percent }, usage: host.usage(),
      git: status.git.enabled && status.git.snapshot ? { branch: status.git.snapshot.branch, clean: status.git.snapshot.clean } : null,
    }).then(text => {
      if (!this.destroyed) { this.customStatus = text; this.invalidate() }
    }).finally(() => {
      this.statusRunning = false
      if (this.statusQueued && !this.destroyed) { this.statusQueued = false; this.refreshStatus() }
    })
  }

  private countBackground(): void {
    this.backgroundRunning = this.options.host.backgroundTasks().filter(task => ACTIVE_BACKGROUND.has(task.status)).length
  }

  private startActivity(): void {
    const now = Date.now()
    this.runStartedAt = now
    this.lastActivityAt = now
    this.runStartOutput = this.options.host.usage().output
    this.displayedTokens = 0
    this.activityLabel = 'run.preparing'
    this.scheduleActivity()
  }

  private scheduleActivity(): void {
    clearInterval(this.animation)
    if (!this.busy && !this.shellCommand) return
    const reduced = Boolean(this.options.host.settings.reducedMotion)
    this.animation = setInterval(() => {
      if (!this.form && !this.request && !this.reader && !this.composer.historySearch && !this.showShortcuts && this.compositor.viewport.following) {
        if (!this.shellCommand) {
          const actual = Math.max(0, this.options.host.usage().output - this.runStartOutput)
          this.displayedTokens = reduced ? actual : stepDisplayedTokens(this.displayedTokens, actual)
        }
        this.invalidate()
      }
    }, reduced ? 1_000 : ANIMATION_TICK_MS)
  }

  private closeForm(): void {
    if (!this.form) return
    this.form.dispose()
    this.form = null
    this.mouse.clear()
    const remediation = this.pendingRemediation
    this.pendingRemediation = null
    if (remediation) {
      const changed = this.configSignature() !== remediation.configSig
      if (remediation.context === 'turn' && changed && isModelConfigured(this.effectiveHostConfig())) {
        this.retryFailedTurn()
      }
    }
    this.invalidate()
  }

  private openForm(kind: FormKind, subAgentsTab?: 'inspector' | 'routing'): void {
    this.closeReadingPanels()
    this.mouse.clear()
    this.form?.dispose()
    this.form = instantiateForm(kind, this.options.host, {
      onChange: () => this.invalidate(), onClose: () => this.closeForm(),
      onNotice: (text: string) => this.notice('success', text),
      onCopy: (text: string) => this.copyTextToClipboards(text, 'copy'),
      onSetup: () => this.openForm('setup'),
      onDetail: (title: string, text: string) => this.detail(title, text),
      onRewind: (turnId: string, mode?: RewindMode) => this.rewind(turnId, mode),
    }, subAgentsTab)
    this.invalidate()
  }

  private showToast(text: string, durationMs = 2_200): void {
    clearTimeout(this.copyToastTimer)
    this.copyToast = { text, until: Date.now() + durationMs }
    this.copyToastTimer = setTimeout(() => {
      this.copyToastTimer = undefined
      if (this.copyToast && Date.now() >= this.copyToast.until) { this.copyToast = null; this.invalidate() }
    }, durationMs + 30)
    this.invalidate()
  }

  private copyTextToClipboards(text: string, mode: 'copy' | 'cut' = 'copy'): void {
    copyTextWithClipboards({
      host: this.options.host, text, mode, isDestroyed: () => this.destroyed,
      onOsc52: this.options.onOsc52, showToast: msg => this.showToast(msg),
      notice: (tone, msg) => this.notice(tone, msg),
    })
  }

  private slashContext(): SlashCommandContext {
    return {
      host: this.options.host, version: this.options.version, columns: this.columns, rows: this.rows,
      busy: this.busy, shellCommand: this.shellCommand, transcript: this.transcript,
      getTitle: () => this.title, setTitle: title => { this.title = title },
      isDestroyed: () => this.destroyed,
      effectiveHostConfig: () => this.effectiveHostConfig(), setTransition: active => { this.transition = active },
      invalidate: () => this.invalidate(), notice: (tone, text) => this.notice(tone, text),
      detail: (title, text) => this.detail(title, text), report: error => this.report(error),
      openForm: (kind, tab) => this.openForm(kind, tab), openReader: () => this.openReader(),
      retryFailedTurn: () => this.retryFailedTurn(), resetVimState: () => { this.composer.vim = initialVim() },
      send: (prompt, opts) => this.send(prompt, opts), launchExternalEditor: () => this.launchExternalEditor(),
      onOsc52: this.options.onOsc52, onExit: () => this.options.onExit(),
    }
  }

  private launchExternalEditor(): boolean {
    return this.composer.launchExternalEditor({
      onExternalEditor: this.options.onExternalEditor, isDestroyed: () => this.destroyed,
      notice: (tone, text) => this.notice(tone, text), report: error => this.report(error), invalidate: () => this.invalidate(),
    })
  }

  private triggerSystemPaste(): void {
    this.composer.triggerSystemPaste({
      host: this.options.host, textOnly: Boolean(this.reader || this.form || this.request || this.composer.historySearch),
      isDestroyed: () => this.destroyed, showToast: text => this.showToast(text),
      notice: (tone, text) => this.notice(tone, text), report: error => this.report(error),
      invalidate: () => this.invalidate(), onKey: key => this.keys.handle(key),
    })
  }

  private submit(): void {
    if (this.transition) return
    const rawValue = this.composer.editor.value.trim()
    if (!rawValue) return
    const value = expandPastedChips(rawValue, this.composer.pastedSnippets)
    let accepted = true
    try {
      if (!this.composer.draftSubmitOptions && value.startsWith('/') && !value.startsWith('//')) {
        accepted = executeSlashCommand(this.slashContext(), value)
      } else if (!this.composer.draftSubmitOptions && value.startsWith('!') && value.slice(1).trim()) {
        accepted = this.runShell(value.slice(1).trim())
      } else {
        const images = [...this.composer.images].filter(([label]) => value.includes(label))
        const prompt = !this.composer.draftSubmitOptions && value.startsWith('//') ? value.slice(1) : value
        this.send(prompt, { ...this.composer.draftSubmitOptions, images: images.map(([, image]) => image), imageLabels: images.map(([label]) => label) })
        this.composer.images.clear()
        this.composer.pastedSnippets.clear()
        this.composer.draftSubmitOptions = undefined
      }
    } catch (error) {
      accepted = false
      this.report(error)
    }
    if (accepted) this.composer.recordAcceptedSubmit(value)
  }

  private rewind(turnId: string, mode: RewindMode = 'conversation'): void {
    try {
      const host = this.options.host
      this.suppressRewindEventNotice = true
      const result = typeof host.rewindWithOptions === 'function'
        ? host.rewindWithOptions(turnId, mode)
        : { mode: 'conversation' as const, prompt: host.rewindTo(turnId), restoredFiles: [], skippedFiles: [] }
      if (result.mode === 'both' || result.mode === 'conversation') this.composer.restoreRewindPrompt(result.prompt ?? '')
      if (result.mode === 'both') this.notice('success', t('rewind.doneBoth', { count: result.restoredFiles.length }))
      else if (result.mode === 'code') this.notice('success', t('rewind.doneCode', { count: result.restoredFiles.length }))
      else this.notice('info', t('rewind.done'))
      if (result.skippedFiles.length > 0) this.notice('warning', t('rewind.skippedFiles', { count: result.skippedFiles.length }))
    } catch (error) {
      this.report(error)
    } finally {
      this.suppressRewindEventNotice = false
    }
  }

  private retryFailedTurn(): boolean {
    if (this.busy || this.shellCommand) { this.notice('warning', t('shell.busy')); return false }
    try {
      this.turnRecovery = null
      this.suppressRewindEventNotice = true
      if (typeof this.options.host.retryLastTurn !== 'function') { this.notice('info', t('retry.none')); return false }
      this.options.host.retryLastTurn()
      this.compositor.selectedBlockId = undefined
      this.compositor.viewport.followTail()
      return true
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (/no failed turn/i.test(msg)) this.notice('info', t('retry.none'))
      else this.report(error)
      return false
    } finally {
      this.suppressRewindEventNotice = false
    }
  }

  private executeTurnRecovery(actionIndex: number): void {
    executeTurnRecoveryAction(actionIndex, {
      host: this.options.host, retryFailedTurn: () => this.retryFailedTurn(),
      openRemediation: kind => { this.pendingRemediation = { context: 'turn', configSig: this.configSignature() }; this.openForm(kind) },
      notice: (tone, text) => this.notice(tone, text), report: error => this.report(error),
    })
  }

  private send(prompt: string, options: SubmitOptions = {}): void {
    this.turnRecovery = null
    this.options.host.clearFailedTurn?.()
    this.options.host.submit(prompt, options)
    this.compositor.selectedBlockId = undefined
    this.compositor.viewport.followTail()
  }

  private runShell(command: string): boolean {
    if (this.busy || this.shellCommand) { this.notice('warning', t('shell.busy')); return false }
    this.shellCommand = command
    this.startActivity()
    this.options.host.runShell(command).then(
      result => { this.transcript = appendBlock(this.transcript, shellBlock(result)) },
      error => this.report(error),
    ).finally(() => {
      this.shellCommand = null
      clearInterval(this.animation)
      this.compositor.viewport.followTail()
      this.invalidate()
    })
    this.compositor.viewport.followTail()
    return true
  }

  private closeReadingPanels(): void {
    this.reader?.dispose()
    this.reader = undefined
    this.composer.historySearch = undefined
    this.showShortcuts = false
  }

  private openReader(): void {
    this.closeReadingPanels()
    this.mouse.clear()
    this.reader = new TranscriptReader({
      onCopy: text => this.copyTextToClipboards(text, 'copy'),
      onRequestPaste: () => this.triggerSystemPaste(),
      onInvalidate: () => this.invalidate(),
    })
  }

  private getActiveEditorRef(): ActiveEditorRef {
    if (this.form) return { get: () => this.form?.editor ?? null, set: next => { if (this.form?.editor) this.form.editor = next }, masked: Boolean(this.form.masked), isMainComposer: false }
    if (this.request) return { get: () => (this.request?.mode === 'select' ? null : (this.request?.editor ?? null)), set: next => { if (this.request && this.request.mode !== 'select') this.request.editor = next }, masked: false, isMainComposer: false }
    if (this.composer.historySearch) return { get: () => this.composer.historySearch?.editor ?? null, set: next => { if (this.composer.historySearch) this.composer.historySearch.editor = next }, masked: false, isMainComposer: false }
    return { get: () => this.composer.editor, set: next => { this.composer.editor = next }, masked: false, isMainComposer: true }
  }

  private commandSuggestions() {
    return this.composer.commandSuggestions(this.options.host, Boolean(this.form || this.request || this.showShortcuts))
  }
  private fileSuggestions(): string[] {
    return this.composer.fileSuggestions(this.options.host, Boolean(this.form || this.request || this.showShortcuts), () => this.invalidate())
  }
  private answerRequest(answer: string, reason?: string): void {
    answerApprovalRequest(
      { host: this.options.host, getRequest: () => this.request, clearRequest: () => { this.request = null }, notice: (tone, text) => this.notice(tone, text) },
      answer, reason,
    )
  }

  private draw(): void {
    clearTimeout(this.approvalRetry)
    const now = Date.now()
    const toastText = this.copyToast && now < this.copyToast.until ? this.copyToast.text : ''
    if (this.reader) {
      this.compositor.queueWasPresented = false
      this.current = this.reader.draw(this.transcript, Math.max(2, this.columns || 80), Math.max(1, this.rows || 24), toastText)
      this.options.onFrame(this.current)
      return
    }
    const { frame, approvalSignature } = this.compositor.composeFrame({
      host: this.options.host, version: this.options.version, columns: this.columns, rows: this.rows,
      now, title: this.title, busy: this.busy, compacting: this.compacting, shellCommand: this.shellCommand,
      runStartedAt: this.runStartedAt, lastActivityAt: this.lastActivityAt, runStartOutput: this.runStartOutput,
      displayedTokens: this.displayedTokens, activityLabel: this.activityLabel, exitArmed: this.exitArmed,
      customStatus: this.customStatus, backgroundRunning: this.backgroundRunning, tasks: this.tasks,
      subagents: this.subagents, queue: this.queue, showShortcuts: this.showShortcuts, turnRecovery: this.turnRecovery,
      form: this.form, request: this.request, selection: this.mouse.selection, toastText, transcript: this.transcript,
      composer: this.composer,
      commandSuggestions: () => this.commandSuggestions(), fileSuggestions: () => this.fileSuggestions(),
    })
    this.current = frame
    if (this.options.onFrame(this.current, approvalSignature) === false && approvalSignature) {
      this.compositor.visibleRequestActions.clear()
      this.approvalRetry = setTimeout(() => this.invalidate(), 70)
    }
  }
}
