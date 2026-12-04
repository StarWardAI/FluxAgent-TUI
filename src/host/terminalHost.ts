import { join, resolve } from 'node:path'
import type { FactLedgerSnapshot } from '@fluxos/agent-runtime/factLedger'
import type { AgentAttachment, AgentMode, AgentTurn, ApprovalPolicy, NativeReasoningConfig, ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { ModelPreset } from '@fluxos/contracts/modelConfigTypes'
import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { SandboxConfig, SandboxNetworkMode } from '@fluxos/contracts/sandboxTypes'
import { loadConfig, saveConfig, setConfigValue, type FluxAgentConfig } from '@fluxos/models/config'
import type { ModelDiscoveryResult } from '@fluxos/models/modelDiscovery'
import { defaultActiveProfilePaths } from '@fluxos/platform/profilePaths'
import type { ProfileContext, WorkspaceBindingRecord, WorkspaceBindingService } from '@fluxos/profiles'
import { WorkspaceCheckpointStore } from '@fluxos/tools/workspaceCheckpointStore'
import type { WorkspaceDiffSnapshot } from '../ui/diffViewer'
import { WorkspaceFileIndex, appendWorkspaceMemoryNote, collectWorkRunTasks, conversationDiskBytes, listConversations, loadWorkspaceMemoryFiles, openManagedConversationSession, replaceManagedConversationSession, sessionSizeBytes } from './conversationCatalogReader'
import type { ConversationSession, RunSettlement } from './conversationSession'
import { ExecutionGovernance, bootstrapHostProfileAndBinding } from './executionGovernance'
import type { ClipboardContent, ConversationSummary, HostEvent, HostStatus, McpServerStatus, MemoryFile, ModelChoices, ModelConnectionInput, PendingPrompt, ProjectMcpTrust, QueuedDraft, RetryableTurnInfo, RewindExecutionResult, RewindMode, SkillCommand, SubAgentInspectDetail, SubAgentInspectSummary, SubAgentModelSlot, SubAgentRoutingState, SubmitOptions, SubmitResult, TaskItem, TerminalHooksState, TerminalHostOptions, TerminalSandboxState, TrustProjectExecutionResult, TurnDiffStats } from './hostTypes'
import { InstanceLeases } from './instanceLease'
import { applySessionRuntimeOverrides, buildReasoningEffortConfig, compactSessionContext, computeHostStatus, discoverModels, isModelConfigured, modelChoices, readDetailedTokenUsage, reconcileConfiguredModelInBackground, resolveNextCapabilityForApproval, saveModelConnection, selectModel, switchConnection } from './modelConnectionManager'
import { findIncompleteTrailingUserTurn, inspectRewindDiff, rewindWithOptions } from './rewindPlanner'
import { formatShellContext, type ShellResult } from './shellContext'
import { ShellRunner, collectWorkspaceGitDiff } from './shellRunner'
import { closeSubAgent, followupSubAgent, listSubAgentDetails, readSubAgentDetail, setSubAgentModelSlot, stopSubAgent, subAgentRoutingState } from './subAgentInspector'
import { attachmentsForMentions, fileAttachment, imageAttachment, pasteClipboard, pasteImage, readSystemClipboardImage, readSystemClipboardPaths, readSystemClipboardText, writeSystemClipboardText } from './systemClipboard'
import { loadTerminalSettings, runStatusLine, saveTerminalSettings, type TerminalSettings } from './terminalSettings'

export * from './hostTypes'
export { isModelConfigured } from './modelConnectionManager'
export { summarizeTurnRangeDiff } from './rewindPlanner'
export { fileMentions } from './systemClipboard'

const TASK_OUTPUT_TAIL = 4_000

function loadSettings(path: string): TerminalSettings {
  try { return loadTerminalSettings(path) }
  catch (error) { throw new Error(`Cannot read terminal settings ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
}

function terminalDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.FLUXAGENT_TUI_DATA_DIR || defaultActiveProfilePaths().configRoot)
}

export class TerminalHost {
  private readonly listeners = new Set<(event: HostEvent) => void>()
  private activeDraft: { conversationId: string; draft: QueuedDraft } | null = null
  private retryableTurn: RetryableTurnInfo | null = null
  private session!: ConversationSession
  private readonly queue: PendingPrompt[] = []
  private disposed = false
  private sessionChange: Promise<void> | null = null
  private compacting: Promise<void> | null = null
  private approvalOverride?: ApprovalPolicy
  private reasoningOverride?: NativeReasoningConfig
  private modelOverride?: string
  private systemPromptOverride?: string
  private allowedToolsOverride?: string[]
  private disallowedToolsOverride?: string[]
  private pendingConfigSync = false
  private readonly fileIndex: WorkspaceFileIndex
  private readonly checkpointStore: WorkspaceCheckpointStore
  private readonly shellRunner: ShellRunner
  private readonly governance: ExecutionGovernance

  private constructor(
    readonly workspacePath: string,
    private readonly profile: ProfileContext,
    private readonly binding: WorkspaceBindingRecord,
    bindings: WorkspaceBindingService,
    private readonly overlayRoot: string,
    private readonly leases: InstanceLeases,
    private configuration: FluxAgentConfig,
    private readonly connectMcp: boolean,
    private readonly idleMaintenanceDelayMs: number | undefined,
    private readonly readClipboardImage: (target: string) => Promise<boolean>,
    private readonly readClipboardPaths: () => Promise<string[]>,
    private readonly readClipboardText: () => Promise<string>,
    private readonly writeClipboardText: (text: string) => Promise<boolean>,
    private readonly settingsPath: string,
    private preferences: TerminalSettings,
  ) {
    this.fileIndex = new WorkspaceFileIndex(workspacePath)
    this.checkpointStore = new WorkspaceCheckpointStore(workspacePath)
    this.shellRunner = new ShellRunner(workspacePath, () => this.disposed)
    this.governance = new ExecutionGovernance({
      workspacePath, binding, bindings, connectMcp,
      getSession: () => this.session,
      getConfiguration: () => this.configuration,
      getEffectiveConfig: () => this.effectiveConfig,
      setConfiguration: next => { this.configuration = next },
      emitConfig: () => this.emit({ type: 'config' }),
    })
  }

  static async open(options: TerminalHostOptions): Promise<TerminalHost> {
    const workspacePath = resolve(options.workspacePath)
    const dataRoot = resolve(options.dataRoot ?? terminalDataRoot())
    const leases = new InstanceLeases(dataRoot)
    const { sole } = leases.register()
    try {
      const { profile, bindings, binding, overlayRoot } = await bootstrapHostProfileAndBinding(workspacePath, dataRoot, sole)
      const customClipboard = Boolean(options.readClipboardImage || options.readClipboardPaths || options.readClipboardText)
      const settingsPath = join(dataRoot, 'terminal-settings.json')
      const host = new TerminalHost(
        workspacePath, profile, binding, bindings, overlayRoot, leases,
        await loadConfig(), options.connectMcp ?? true, options.idleMaintenanceDelayMs,
        options.readClipboardImage ?? (customClipboard ? async () => false : readSystemClipboardImage),
        options.readClipboardPaths ?? (customClipboard ? async () => [] : readSystemClipboardPaths),
        options.readClipboardText ?? (customClipboard ? async () => '' : readSystemClipboardText),
        options.writeClipboardText ?? writeSystemClipboardText,
        settingsPath, loadSettings(settingsPath),
      )
      host.session = await host.openSession()
      if (options.connectMcp !== false && isModelConfigured(host.configuration) && !host.configuration.maxOutputTokens) {
        const snapshot = host.configuration
        reconcileConfiguredModelInBackground({
          snapshot,
          canApply: () => !host.disposed && host.configuration === snapshot && !host.modelOverride && !host.compacting && !host.sessionChange && !host.session.isBusy(),
          getConfiguration: () => host.configuration,
          getSession: () => host.session,
          commitConfiguration: next => host.commitConfiguration(next),
        })
      }
      return host
    } catch (error) {
      leases.releaseAll()
      throw error
    }
  }

  get config(): FluxAgentConfig { return this.configuration }
  get effectiveConfig(): FluxAgentConfig {
    return this.modelOverride ? setConfigValue(this.configuration, 'model', this.modelOverride) : this.configuration
  }
  get conversationId(): string { return this.session.id }
  get mcpSettingsPath(): string { return this.profile.storage.settingsPath }
  get settings(): Readonly<TerminalSettings> { return this.preferences }
  get shellRunning(): boolean { return this.shellRunner.running }

  failedTurn(): RetryableTurnInfo | null {
    return this.retryableTurn && this.retryableTurn.conversationId === this.session.id ? this.retryableTurn : null
  }
  clearFailedTurn(): void { this.retryableTurn = null }

  retryLastTurn(): SubmitResult {
    this.assertIdle()
    if (this.shellRunner.running) throw new Error('A shell command is still running')
    const saved = this.failedTurn()
    const trailing = findIncompleteTrailingUserTurn(this.session.turns())
    if (trailing) {
      this.session.rewind(trailing.turnId)
      this.retryableTurn = null
      this.emit({ type: 'conversation', reason: 'rewound', conversationId: this.session.id, turns: this.session.turns() })
      return this.submit(saved?.prompt || trailing.prompt, saved?.options ?? {})
    }
    if (saved) {
      this.retryableTurn = null
      return this.submit(saved.prompt, saved.options)
    }
    throw new Error('No failed turn to retry')
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  status(): HostStatus { return computeHostStatus(this.session, this.configuration, this.reasoningOverride) }
  turns(): AgentTurn[] { return this.session.turns() }

  submit(prompt: string, options: SubmitOptions = {}): SubmitResult {
    this.assertOpen()
    if (this.shellRunner.running) throw new Error('A shell command is still running')
    const typed = prompt.trim()
    if (!typed) throw new Error('Prompt cannot be empty')
    if (!isModelConfigured(this.effectiveConfig)) throw new Error('No model is configured')
    const skill = options.skill ? this.session.runtime.skillRuntime.getById(options.skill) : undefined
    if (options.skill && !skill) throw new Error(`Skill not found: ${options.skill}`)
    const shellResults = [...(options.shellResults ?? []), ...this.shellRunner.consumePendingResults()]
    const context = formatShellContext(shellResults)
    const text = context ? `${context}\n\n${typed}` : typed
    const pending: PendingPrompt = {
      text,
      attachments: [...attachmentsForMentions(this.workspacePath, typed), ...(options.images ?? [])],
      ...(skill ? { skill: { id: skill.id, name: skill.name } } : {}),
      draft: { text: typed, options: { ...options, shellResults } },
    }
    if (this.compacting || this.session.isBusy()) {
      if (!this.compacting && this.queue.length === 0 && !pending.attachments.length && !pending.skill && this.session.steer(text)) {
        this.emit({ type: 'input', status: 'steering', text })
        return 'steering'
      }
      this.queue.push(pending)
      this.reportQueue()
      return 'queued'
    }
    this.start(pending)
    return 'started'
  }

  takeQueuedDraft(): QueuedDraft | undefined {
    const pending = this.queue.pop()
    if (pending) this.reportQueue()
    return pending?.draft
  }

  private reportQueue(): void {
    this.emit({ type: 'queue', count: this.queue.length, latest: this.queue.at(-1)?.draft.text })
  }

  respond(requestId: string, response: string): boolean { return this.session.engine.submitAskUserResponse(response, requestId) }

  deny(requestId: string, reason?: string): boolean {
    const resolved = this.respond(requestId, 'deny')
    if (resolved && reason?.trim()) this.session.steer(reason.trim())
    return resolved
  }

  stop(): void {
    if (this.queue.length) { this.queue.length = 0; this.reportQueue() }
    this.session.stop()
  }

  setMode(mode: AgentMode): void { this.assertOpen(); this.session.engine.setMode(mode) }

  setApprovalPolicy(policy: ApprovalPolicy, persist = false): void {
    this.assertOpen()
    const nextCapability = resolveNextCapabilityForApproval(this.configuration, policy)
    if (persist) {
      this.configuration = saveConfig({ ...this.configuration, approvalPolicy: policy, capabilityProfile: nextCapability })
      this.approvalOverride = undefined
    } else {
      this.approvalOverride = policy
    }
    this.session.runtime.toolExecutor.setCapabilityProfile(nextCapability)
    this.session.engine.updateRuntimeConfiguration({ approvalPolicy: policy, capabilityProfile: nextCapability })
    this.emit({ type: 'config' })
  }

  cyclePermissionMode(): void {
    const engine = this.session.engine
    if (engine.getMode() === 'plan') { this.setMode('vibe'); this.setApprovalPolicy('ask') }
    else if (engine.getApprovalPolicy() === 'ask') this.setApprovalPolicy('agent')
    else { this.setMode('plan'); this.emit({ type: 'config' }) }
  }

  usage(): { input: number; output: number } { return this.session.engine.getTokenUsage() }
  detailedUsage(): { input: number; output: number; cached: number; reasoning: number; cacheHitRate: number; turns: number } {
    return readDetailedTokenUsage(this.session)
  }
  setMaxToolRounds(maxToolRounds: number | undefined): void {
    this.assertOpen()
    this.session.engine.updateRuntimeConfiguration({ maxToolRounds })
  }
  compactedSegmentsCount(): number { return this.session.engine.getContextSegments().length }
  copyText(text: string): Promise<boolean> { return this.writeClipboardText(text) }

  setReasoningEffort(effort: ReasoningEffort | 'off'): NativeReasoningConfig {
    this.assertIdle()
    const { nextReasoning, nextConfig } = buildReasoningEffortConfig(this.configuration, effort)
    this.reasoningOverride = nextReasoning
    this.commitConfiguration(nextConfig)
    return nextReasoning
  }

  workspaceDiff(): Promise<WorkspaceDiffSnapshot> { return collectWorkspaceGitDiff(this.workspacePath) }

  compact(): void {
    this.assertIdle()
    const session = this.session
    this.compacting = compactSessionContext({
      session,
      isCurrentSession: () => !this.disposed && session === this.session,
      status: () => this.status(),
      emit: event => this.emit(event),
      onFinally: running => {
        if (this.compacting === running) this.compacting = null
        if (this.disposed || session !== this.session) return
        if (this.pendingConfigSync && !session.isBusy()) { this.pendingConfigSync = false; this.applyConfiguration(session) }
        const next = this.queue.shift()
        if (next) { this.reportQueue(); this.start(next) }
      },
    })
  }

  modelChoices(): Promise<ModelChoices> { return modelChoices(this.configuration, this.session) }

  selectModel(model: string, preset?: ModelPreset): void {
    this.assertIdle()
    const next = selectModel(this.configuration, model, preset)
    this.modelOverride = undefined
    this.reasoningOverride = undefined
    this.commitConfiguration(next)
  }

  switchConnection(id: string): void {
    this.assertIdle()
    const next = switchConnection(this.configuration, id)
    this.modelOverride = undefined
    this.reasoningOverride = undefined
    this.commitConfiguration(next)
  }

  tasks(): TaskItem[] { return collectWorkRunTasks(this.session) }
  listFiles(): Promise<string[]> { return this.fileIndex.listFiles() }
  fileSize(relativePath: string): number | undefined { return this.fileIndex.fileSize(relativePath) }

  updateSettings(patch: { vim?: boolean; reducedMotion?: boolean; statusLine?: TerminalSettings['statusLine'] | null }): void {
    const next: TerminalSettings = { ...this.preferences }
    if (patch.vim !== undefined) next.vim = patch.vim
    if (patch.reducedMotion !== undefined) next.reducedMotion = patch.reducedMotion
    if (patch.statusLine === null) delete next.statusLine
    else if (patch.statusLine) next.statusLine = patch.statusLine
    saveTerminalSettings(this.settingsPath, next)
    this.preferences = next
    this.emit({ type: 'config' })
  }

  statusLine(input: unknown): Promise<string> {
    const command = this.preferences.statusLine?.command
    return command ? runStatusLine(command, this.workspacePath, input) : Promise.resolve('')
  }

  factLedger(): FactLedgerSnapshot { return this.session.engine.getFactLedgerSnapshot() }

  inspectRewindDiff(fromTurnId: string, toTurnId?: string): TurnDiffStats {
    return inspectRewindDiff(this.session.turns(), this.workspacePath, this.checkpointStore, fromTurnId, toTurnId)
  }

  rewindWithOptions(turnId: string, mode: RewindMode = 'conversation'): RewindExecutionResult {
    this.assertIdle()
    if (this.shellRunner.running) throw new Error('A shell command is still running')
    return rewindWithOptions({
      turns: this.session.turns(), workspacePath: this.workspacePath, checkpointStore: this.checkpointStore,
      invalidateObservedFiles: () => this.session.invalidateObservedFiles(),
      rewindConversation: id => this.session.rewind(id),
      onConversationRewound: () => {
        this.queue.length = 0
        this.shellRunner.clearPendingResults()
        this.retryableTurn = null
        this.emit({ type: 'conversation', reason: 'rewound', conversationId: this.session.id, turns: this.session.turns() })
      },
    }, turnId, mode)
  }

  rewindTo(turnId: string): string { return this.rewindWithOptions(turnId, 'conversation').prompt ?? '' }

  skills(): SkillCommand[] {
    return this.session.runtime.skillRuntime.getAll()
      .filter(skill => skill.command?.trim())
      .map(skill => ({ id: skill.id, name: skill.name, command: skill.command!.replace(/^\//, ''), description: skill.description ?? '' }))
  }

  runShell(command: string): Promise<ShellResult> { this.assertOpen(); return this.shellRunner.run(command) }
  stopShell(): void { this.shellRunner.stop() }
  memoryFiles(): MemoryFile[] { return loadWorkspaceMemoryFiles(this.workspacePath, this.overlayRoot, this.profile.storage.globalMemoryRoot) }
  remember(note: string): string { return appendWorkspaceMemoryNote(this.workspacePath, note) }

  backgroundTasks(): RuntimeTask[] {
    return this.session.runtime.runtimeTaskManager.listTasks({ kind: 'terminal' })
      .sort((left, right) => right.startedAt - left.startedAt)
  }

  setEphemeralModel(model?: string): void {
    this.assertOpen()
    const trimmed = model?.trim()
    if (model !== undefined && !trimmed) throw new Error('Model cannot be empty')
    this.modelOverride = trimmed || undefined
    if (!this.session.isBusy()) this.applyConfiguration(this.session)
    this.emit({ type: 'config' })
  }

  setSystemPromptOverride(systemPrompt?: string): void {
    this.assertOpen()
    this.systemPromptOverride = systemPrompt?.trim() || undefined
    applySessionRuntimeOverrides(this.session, this.systemPromptOverride, this.allowedToolsOverride, this.disallowedToolsOverride)
  }

  setToolRestrictions(restrictions: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] }): void {
    this.assertOpen()
    this.allowedToolsOverride = restrictions.allowedTools ? [...new Set(restrictions.allowedTools.map(item => item.trim()).filter(Boolean))] : undefined
    this.disallowedToolsOverride = restrictions.disallowedTools ? [...new Set(restrictions.disallowedTools.map(item => item.trim()).filter(Boolean))] : undefined
    applySessionRuntimeOverrides(this.session, this.systemPromptOverride, this.allowedToolsOverride, this.disallowedToolsOverride)
  }

  subAgentRoutingState(): Promise<SubAgentRoutingState> {
    this.assertOpen()
    return subAgentRoutingState({ configuration: this.configuration, effectiveConfig: this.effectiveConfig, session: this.session, modelChoices: () => this.modelChoices() })
  }

  setSubAgentModelSlot(slot: SubAgentModelSlot, model: string | null): Record<string, string> {
    this.assertOpen()
    return setSubAgentModelSlot({
      configuration: this.configuration, getEffectiveConfig: () => this.effectiveConfig,
      isBusyOrCompacting: Boolean(this.compacting || this.session.isBusy()), session: this.session,
      status: () => this.status(),
      setSavedConfigOnly: saved => { this.configuration = saved; this.pendingConfigSync = true },
      commitConfiguration: next => this.commitConfiguration(next), emitConfig: () => this.emit({ type: 'config' }),
    }, slot, model)
  }

  listSubAgentDetails(): SubAgentInspectSummary[] { this.assertOpen(); return listSubAgentDetails(this.session) }
  readSubAgentDetail(id: string): SubAgentInspectDetail | null { this.assertOpen(); return readSubAgentDetail(this.session, id) }
  followupSubAgent(id: string, message: string): string { this.assertOpen(); return followupSubAgent(this.session, id, message) }
  closeSubAgent(id: string): Promise<void> { this.assertOpen(); return closeSubAgent(this.session, id) }
  stopSubAgent(id: string): Promise<RuntimeTask> { this.assertOpen(); return stopSubAgent(this.session, id) }

  taskOutput(id: string): string {
    const output = this.session.runtime.runtimeTaskManager.readTaskOutput(id, 0, 1024 * 1024).content
    return output.length > TASK_OUTPUT_TAIL ? `…${output.slice(-TASK_OUTPUT_TAIL)}` : output
  }
  stopTask(id: string): Promise<RuntimeTask> { return this.session.runtime.runtimeTaskManager.stopTask(id, 'Stopped from the terminal') }

  mcpServers(): McpServerStatus[] { return this.governance.mcpServers() }
  projectMcp(): ProjectMcpTrust { return this.governance.projectMcp() }
  trustProjectExecution(digest?: string): TrustProjectExecutionResult { this.assertOpen(); return this.governance.trustProjectExecution(digest) }
  trustProjectMcp(digest: string): string[] { this.assertOpen(); return this.governance.trustProjectMcp(digest) }
  sandboxState(): TerminalSandboxState { this.assertOpen(); return this.governance.sandboxState() }
  updateSandboxConfig(patchOrUpdater: Partial<SandboxConfig> | ((current: SandboxConfig) => SandboxConfig)): SandboxConfig {
    this.assertOpen()
    return this.governance.updateSandboxConfig(patchOrUpdater)
  }
  setSandboxNetworkMode(mode: SandboxNetworkMode): SandboxConfig { return this.governance.setSandboxNetworkMode(mode) }
  setSandboxLocalBinding(allowLocalBinding: boolean): SandboxConfig { return this.governance.setSandboxLocalBinding(allowLocalBinding) }
  addSandboxAllowedDomain(rawDomain: string): { domain: string; added: boolean; config: SandboxConfig } {
    this.assertOpen()
    return this.governance.addSandboxAllowedDomain(rawDomain)
  }
  hooksStatus(): TerminalHooksState { this.assertOpen(); return this.governance.hooksStatus() }
  reloadHooks(): TerminalHooksState { this.assertOpen(); return this.governance.reloadHooks() }

  pasteImage(): Promise<AgentAttachment | null> { return pasteImage(this.overlayRoot, this.readClipboardImage) }
  pasteClipboard(options: { textOnly?: boolean } = {}): Promise<ClipboardContent> {
    return pasteClipboard({
      overlayRoot: this.overlayRoot, readClipboardImage: this.readClipboardImage,
      readClipboardPaths: this.readClipboardPaths, readClipboardText: this.readClipboardText,
    }, options)
  }
  imageAttachment(path: string): AgentAttachment | null { return imageAttachment(path) }
  fileAttachment(path: string): AgentAttachment | null { return fileAttachment(path) }

  conversationDiskBytes(conversationId: string): number { return conversationDiskBytes(this.profile.storage, conversationId) }
  sessionSizeBytes(): number { return sessionSizeBytes(this.profile.storage, this.session.id, this.turns()) }
  listConversations(): Promise<ConversationSummary[]> {
    return listConversations({
      session: this.session, storage: this.profile.storage, leases: this.leases,
      configuration: this.configuration, status: () => this.status(), turns: () => this.turns(),
    })
  }

  async newConversation(): Promise<void> { await this.replaceSession(undefined, 'new') }
  async switchConversation(id: string): Promise<void> { if (id !== this.session.id) await this.replaceSession(id, 'switched') }
  async continueLatest(): Promise<boolean> {
    const [latest] = await this.listConversations()
    if (!latest) return false
    await this.switchConversation(latest.id)
    return true
  }
  renameConversation(id: string, title: string): Promise<boolean> { return this.session.conversations.renameAsync(id, title, 'custom') }
  async deleteConversation(id: string): Promise<boolean> {
    if (id === this.session.id) return false
    this.leases.acquire(id)
    try { return await this.session.conversations.deleteAsync(id) }
    finally { this.leases.release(id) }
  }

  discoverModels(input: ModelConnectionInput): Promise<ModelDiscoveryResult> { return discoverModels(this.configuration, input) }

  saveModelConnection(input: ModelConnectionInput & { model: string }, preset?: { contextWindow?: number; maxTokens?: number; maxOutputTokens?: number; capabilities?: FluxAgentConfig['modelCapabilities'] }): void {
    this.modelOverride = undefined
    this.configuration = saveModelConnection(this.configuration, input, preset)
    if (!this.session.isBusy()) this.applyConfiguration(this.session)
    else this.pendingConfigSync = true
    this.emit({ type: 'config' })
  }

  private commitConfiguration(config: FluxAgentConfig): void {
    this.configuration = saveConfig(config)
    this.pendingConfigSync = false
    this.applyConfiguration(this.session)
    this.emit({ type: 'config' })
  }

  private applyConfiguration(session: ConversationSession): void {
    session.applyConfiguration(this.effectiveConfig)
    if (this.approvalOverride) session.engine.setApprovalPolicy(this.approvalOverride)
    applySessionRuntimeOverrides(session, this.systemPromptOverride, this.allowedToolsOverride, this.disallowedToolsOverride)
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error('The terminal session is closed')
    if (this.sessionChange) throw new Error('The conversation is changing; try again when it opens')
  }
  private assertIdle(): void {
    this.assertOpen()
    if (this.compacting || this.session.isBusy()) throw new Error('A task is still running')
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    const shellStopped = this.shellRunner.stopAsync()
    try {
      await shellStopped
      await this.sessionChange?.catch(() => undefined)
      await this.session?.dispose()
    } finally {
      this.leases.releaseAll()
      this.listeners.clear()
    }
  }

  private start(prompt: PendingPrompt): void {
    this.governance.syncProjectExecutionTrust()
    const session = this.session
    this.activeDraft = { conversationId: session.id, draft: prompt.draft }
    this.retryableTurn = null
    this.emit({ type: 'run', status: 'started' })
    session.run(prompt.text, {
      attachments: prompt.attachments,
      ...(prompt.skill ? { capabilities: { items: [{ type: 'skill', id: prompt.skill.id, name: prompt.skill.name }] } } : {}),
    }).then(
      settlement => this.settle(session, settlement),
      error => this.settle(session, { outcome: 'failed', error: error instanceof Error ? error.message : String(error) }),
    )
  }

  private settle(session: ConversationSession, settlement: RunSettlement): void {
    const draft = this.activeDraft?.conversationId === session.id ? this.activeDraft.draft : undefined
    if (this.activeDraft?.conversationId === session.id) this.activeDraft = null
    if (this.disposed || session !== this.session) return
    if (settlement.outcome === 'failed' && draft) {
      this.retryableTurn = { conversationId: session.id, prompt: draft.text, options: draft.options, error: settlement.error ?? '', at: Date.now() }
    } else if (settlement.outcome === 'completed') {
      this.retryableTurn = null
    }
    this.emit({ type: 'run', status: 'settled', settlement })
    const queued = this.queue.length
    const abortQueue = settlement.outcome === 'interrupted' || settlement.outcome === 'failed'
    const next = abortQueue ? undefined : this.queue.shift()
    if (abortQueue) this.queue.length = 0
    if (queued !== this.queue.length) this.reportQueue()
    if (next) this.start(next)
    else if (this.pendingConfigSync && !this.compacting && !session.isBusy()) {
      this.pendingConfigSync = false
      this.applyConfiguration(session)
    }
  }

  private replaceSession(conversationId: string | undefined, reason: 'new' | 'switched'): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The terminal session is closed'))
    if (this.sessionChange) return Promise.reject(new Error('A conversation is already opening'))
    if (this.session.isBusy()) return Promise.reject(new Error('A task is still running'))
    const previous = this.session
    const pending = replaceManagedConversationSession({
      previous, conversationId, reason, leases: this.leases,
      isDisposed: () => this.disposed,
      openNext: () => this.openSession(conversationId, previous.engine.getMode()),
      activateSession: next => {
        this.session = next
        this.governance.resetSyncedTrustDigest()
        this.queue.length = 0
        this.shellRunner.clearPendingResults()
        this.activeDraft = null
        this.retryableTurn = null
      },
      emit: event => this.emit(event),
    }).finally(() => { if (this.sessionChange === pending) this.sessionChange = null })
    this.sessionChange = pending
    return pending
  }

  private async openSession(conversationId?: string, mode?: AgentMode): Promise<ConversationSession> {
    return openManagedConversationSession({
      workspacePath: this.workspacePath, effectiveConfig: this.effectiveConfig, storage: this.profile.storage,
      binding: this.binding, overlayRoot: this.overlayRoot, leases: this.leases, conversationId, mode,
      connectMcp: this.connectMcp, trustedProjectMcpDigest: this.governance.trustedProjectMcpDigest(),
      idleMaintenanceDelayMs: this.idleMaintenanceDelayMs, approvalOverride: this.approvalOverride,
      systemPromptOverride: this.systemPromptOverride, allowedToolsOverride: this.allowedToolsOverride,
      disallowedToolsOverride: this.disallowedToolsOverride,
      isCurrentOpenSession: opened => this.session === opened && !this.disposed,
      onAgentEvent: event => this.emit({ type: 'agent', event }),
      onPersistenceError: error => this.emit({ type: 'persistence', error }),
    })
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
