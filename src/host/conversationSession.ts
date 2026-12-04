import { mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import { createAgentRuntime, type AgentRuntime } from '@fluxos/agent-runtime/runtime/agentRuntime'
import type { AgentAttachment, AgentCapabilitySelection, AgentMode, AgentTurn } from '@fluxos/contracts/agentTypes'
import type { AnyAppendConversationEventInput, AnyConversationEvent, ConversationRunOutcome } from '@fluxos/contracts/conversationEvent'
import type { FluxAgentConfig } from '@fluxos/models/config'
import { loadProfile } from '@fluxos/models/profile'
import { ConversationMemoryHistory } from '@fluxos/conversations/conversations/conversationMemoryHistory'
import { ConversationRepositoryV2 } from '@fluxos/conversations/conversations/conversationRepositoryV2'
import { ConversationManager } from '@fluxos/conversations/conversations/manager'
import type { PersistedConversation } from '@fluxos/conversations/conversations/types'
import { ConversationEventLog, ConversationEventNormalizer } from '@fluxos/conversations/events/index'
import { redactComputerAgentEvent } from '@fluxos/conversations/privacy/computerPrivacy'
import type { ProfileStorageLayout, WorkspaceBindingRecord } from '@fluxos/profiles'

const TERMINAL_SURFACE_PROMPT = [
  'You are running in the FluxAgent terminal client.',
  'Your replies are rendered as Markdown in a monospace terminal that may be narrow.',
  'Prefer short paragraphs, lists and fenced code blocks. Avoid HTML, wide tables and decorative formatting.',
].join(' ')
const ANSWER_FLUSH_MS = 16
const IDLE_MAINTENANCE_DELAY_MS = 15_000

export interface ConversationSessionOptions {
  workspacePath: string
  config: FluxAgentConfig
  storage: ProfileStorageLayout
  binding: WorkspaceBindingRecord
  overlayRoot: string
  conversationId?: string
  mode?: AgentMode
  connectMcp: boolean
  trustedProjectMcpDigest: string | null
  idleMaintenanceDelayMs?: number
  onAgentEvent: (event: AgentEventType) => void
  onPersistenceError: (error: Error | null) => void
}

export interface RunInput {
  attachments?: readonly AgentAttachment[]
  capabilities?: AgentCapabilitySelection
}

export interface RunSettlement {
  outcome: ConversationRunOutcome
  error?: string
}

function inputId(): string {
  return `terminal-input-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isAbort(error: unknown): boolean {
  return (error as { aborted?: boolean } | null)?.aborted === true
    || /abort/i.test(error instanceof Error ? error.message : String(error))
}

/** One conversation bound to one FluxOs runtime, journaled through canonical events. */
export class ConversationSession {
  readonly runtime: AgentRuntime
  readonly conversations: ConversationManager
  private readonly memoryHistory: ConversationMemoryHistory
  private readonly log: ConversationEventLog
  private readonly normalizer: ConversationEventNormalizer
  private generation = 0
  private activeRun: Promise<RunSettlement> | null = null
  private readonly unsubscribe: () => void
  private disposed: Promise<void> | null = null
  private answer: Extract<AgentEventType, { type: 'stream:delta' }> | undefined
  private answerTimer: ReturnType<typeof setTimeout> | undefined
  private maintenanceTimer: ReturnType<typeof setTimeout> | undefined
  private maintenanceController: AbortController | null = null
  private maintenanceRunning: Promise<void> | null = null

  private constructor(private readonly options: ConversationSessionOptions) {
    mkdirSync(options.storage.conversationsV2Root, { recursive: true })
    const repository = new ConversationRepositoryV2(options.storage.conversationsV2Root)
    this.memoryHistory = new ConversationMemoryHistory(
      repository,
      join(options.storage.globalMemoryRoot, 'recall-index'),
      options.binding.id,
    )
    this.runtime = createAgentRuntime({
      workspacePath: options.workspacePath,
      workspaceName: basename(options.workspacePath) || 'workspace',
      config: options.config,
      runtimeStoragePath: `${options.overlayRoot}/runtime`,
      userSkillsRoot: options.storage.userSkillsRoot,
      memoryRoot: `${options.overlayRoot}/memory`,
      globalMemoryRoot: options.storage.globalMemoryRoot,
      memoryHistory: this.memoryHistory,
      memoryWorkspaceId: options.binding.id,
      runtimeLogsRoot: `${options.overlayRoot}/runtime/runtime-logs`,
      conversationId: options.conversationId,
      conversationPrefix: 'terminal',
      mode: options.mode,
      approvalPolicy: options.config.approvalPolicy,
      capabilityProfile: options.config.capabilityProfile,
      connectMcp: options.connectMcp,
      mcpServers: options.connectMcp ? ['all'] : undefined,
      trustedProjectMcpDigest: options.trustedProjectMcpDigest,
      profile: loadProfile(),
      surfaceSystemPrompt: TERMINAL_SURFACE_PROMPT,
    })
    const id = this.runtime.sessionRegistry.getCurrentId()
    this.log = new ConversationEventLog(id, id)
    this.normalizer = new ConversationEventNormalizer(id, id)
    this.conversations = new ConversationManager(
      this.runtime.engine,
      options.config,
      options.workspacePath,
      error => options.onPersistenceError(error),
      this.runtime.sessionRegistry,
      {
        batchJournalStreaming: true,
        persistAnswerDeltas: true,
        conversationsRoot: options.storage.conversationsRoot,
        profileId: options.storage.profileId,
        interactionRoot: options.storage.interactionRoot,
        conversationV2Root: options.storage.conversationsV2Root,
        workspaceId: options.binding.id,
      },
    )
    // Canonical events are the only durable record; the legacy recorder stays off.
    this.runtime.engine.setEventRecorder(null)
    this.unsubscribe = this.runtime.engine.subscribe(event => this.handleAgentEvent(event))
  }

  static async open(options: ConversationSessionOptions): Promise<{ session: ConversationSession; restored: PersistedConversation | null }> {
    const session = new ConversationSession(options)
    try {
      const restored = options.conversationId ? await session.restore() : null
      await session.initialize()
      return { session, restored }
    } catch (error) {
      await session.dispose().catch(() => undefined)
      throw error
    }
  }

  get id(): string {
    return this.runtime.sessionRegistry.getCurrentId()
  }

  get engine() {
    return this.runtime.engine
  }

  isBusy(): boolean {
    return Boolean(this.activeRun || this.engine.isRunning() || this.engine.isContextCompacting())
  }

  turns(): AgentTurn[] {
    return this.engine.getFullConversationTurns()
  }

  applyConfiguration(config: FluxAgentConfig): void {
    this.runtime.applyConfiguration(config)
    this.conversations.updateConfig(config)
  }

  run(prompt: string, input: RunInput = {}): Promise<RunSettlement> {
    if (this.activeRun) throw new Error('This conversation already has a running task')
    if (!this.conversations.isPersistenceHealthy()) {
      throw new Error(this.conversations.getPersistenceHealth().error || 'Conversation persistence is degraded')
    }
    this.cancelIdleMaintenance()
    const running = this.execute(prompt, input).finally(() => {
      if (this.activeRun === running) this.activeRun = null
      if (!this.disposed && !this.isBusy()) {
        this.scheduleIdleMaintenance()
      }
    })
    this.activeRun = running
    return running
  }

  cancelIdleMaintenance(): void {
    if (this.maintenanceTimer !== undefined) {
      clearTimeout(this.maintenanceTimer)
      this.maintenanceTimer = undefined
    }
    this.maintenanceController?.abort()
    this.maintenanceController = null
  }

  private scheduleIdleMaintenance(): void {
    if (this.disposed) return
    if (this.maintenanceTimer !== undefined) {
      clearTimeout(this.maintenanceTimer)
      this.maintenanceTimer = undefined
    }
    const delayMs = this.options.idleMaintenanceDelayMs ?? IDLE_MAINTENANCE_DELAY_MS
    this.maintenanceTimer = setTimeout(() => {
      this.maintenanceTimer = undefined
      if (this.disposed || this.isBusy() || this.maintenanceRunning) return
      const controller = new AbortController()
      this.maintenanceController = controller
      const task = (async () => {
        try {
          await this.engine.maintainMemory(controller.signal)
        } catch {
          // Silently swallow background memory maintenance errors
        }
        if (controller.signal.aborted || this.disposed || this.isBusy()) return
        try {
          await this.engine.maintainContinuum(controller.signal)
        } catch {
          // Silently swallow background continuum maintenance errors
        }
      })().finally(() => {
        if (this.maintenanceController === controller) this.maintenanceController = null
        if (this.maintenanceRunning === task) this.maintenanceRunning = null
      })
      this.maintenanceRunning = task
    }, delayMs)
    this.maintenanceTimer.unref?.()
  }

  /** Clears cached observed-file SHA-256 hashes when host rewinds files on disk. */
  invalidateObservedFiles(): void {
    this.engine.clearObservedFiles()
  }

  /** Drops the user turn `turnId` and everything after it. Files on disk are not touched. */
  rewind(turnId: string): AgentTurn {
    if (this.isBusy()) throw new Error('This conversation has a running task')
    this.cancelIdleMaintenance()
    const turns = this.turns()
    const index = turns.findIndex(turn => turn.id === turnId && turn.role === 'user')
    if (index < 0) throw new Error('The message is no longer in this conversation')
    const retained = turns.slice(0, index)
    const engine = this.engine
    const previous = {
      events: [...this.log.getEvents()],
      generation: this.generation,
      segments: engine.getContextSegments(),
      reservoir: engine.getContextReservoir(),
      compaction: engine.getContextCompactionState(),
    }
    const apply = (history: AgentTurn[], events?: readonly AnyConversationEvent[]) => {
      const id = this.id
      this.normalizer.activate(id, id)
      this.log.activate(id, id)
      if (events) this.log.replay(events)
      else {
        this.generation += 1
        this.log.replay([])
        this.append(this.normalizer.restoreTurns(history))
      }
      this.conversations.replaceCanonicalEvents(this.log.getEvents())
      engine.restoreFromTurns(history, { emitRunState: false, emitRuntimeEvents: false })
    }
    try {
      apply(retained)
      engine.setContextSegments([])
      engine.setContextReservoir([])
      engine.setContextCompactionState(null)
      this.conversations.rewriteCurrentSnapshot()
    } catch (error) {
      this.generation = previous.generation
      apply(turns, previous.events)
      engine.setContextSegments(previous.segments)
      engine.setContextReservoir(previous.reservoir)
      engine.setContextCompactionState(previous.compaction)
      throw error
    }
    return turns[index]!
  }

  steer(text: string): boolean {
    return this.engine.submitSteeringMessage(text, inputId())
  }

  stop(): void {
    this.cancelIdleMaintenance()
    this.engine.abort()
  }

  async dispose(): Promise<void> {
    this.disposed ??= (async () => {
      this.cancelIdleMaintenance()
      this.engine.abort()
      await this.activeRun?.catch(() => undefined)
      await this.maintenanceRunning?.catch(() => undefined)
      await this.engine.waitUntilIdle().catch(() => undefined)
      this.flushAnswer()
      this.unsubscribe()
      this.conversations.destroy()
      this.memoryHistory.close()
      await this.runtime.destroy()
    })()
    return this.disposed
  }

  private async initialize(): Promise<void> {
    await this.engine.initializeGit()
    this.runtime.skillRuntime.reload()
    this.engine.setEnabledSkills(this.runtime.skillRuntime.getAll().map(skill => ({
      id: skill.id, name: skill.name, command: skill.command, description: skill.description, systemPrompt: skill.systemPrompt,
    })))
    this.engine.reloadAgents()
  }

  private async restore(): Promise<PersistedConversation> {
    const conversation = await this.conversations.loadCurrentAsync()
    if (!conversation) throw new Error(`Conversation not found in this workspace: ${this.options.conversationId}`)
    const id = conversation.id
    this.normalizer.activate(id, id)
    this.log.activate(id, id)
    if (conversation.canonicalEvents?.length) {
      this.generation = conversation.canonicalEvents.reduce((value, event) => Math.max(value, event.generation ?? 0), 0)
      this.log.replay(conversation.canonicalEvents)
    } else {
      this.generation += 1
      this.log.replay([])
      this.append(this.normalizer.restoreTurns(conversation.turns))
      this.conversations.replaceCanonicalEvents(this.log.getEvents())
    }
    return conversation
  }

  private async execute(prompt: string, input: RunInput): Promise<RunSettlement> {
    const runId = inputId()
    this.publish(this.normalizer.startRun({ runId, objective: prompt }))
    let outcome: ConversationRunOutcome = 'completed'
    let error: string | undefined
    try {
      const turns = await this.engine.run(prompt, {
        userTurnId: runId,
        ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
        ...(input.capabilities?.items.length ? { capabilities: input.capabilities } : {}),
      })
      const emptyConclusion = turns.findLast(turn => turn.role === 'assistant' && turn.metadata?.internalKind === 'empty_conclusion')
      if (emptyConclusion) {
        outcome = 'failed'
        error = emptyConclusion.content
      } else if (turns.some(turn => turn.role === 'assistant' && turn.metadata?.interrupted)) {
        outcome = 'interrupted'
      }
      await this.engine.waitUntilIdle()
    } catch (caught) {
      outcome = isAbort(caught) ? 'interrupted' : 'failed'
      error = outcome === 'failed' ? (caught instanceof Error ? caught.message : String(caught)) : undefined
    }
    const run = this.engine.getWorkExecutionSnapshot().runs.find(item => item.id === runId)
    this.flushAnswer()
    this.publish(this.normalizer.finishRun({
      outcome,
      error,
      run,
      state: {
        ...this.engine.getRunState(),
        phase: outcome === 'failed' ? 'recoverable_error' : 'completed',
        updatedAt: run?.completedAt ?? Date.now(),
      },
      at: run?.completedAt,
    }))
    this.conversations.persist(true)
    return { outcome, error }
  }

  private handleAgentEvent(event: AgentEventType): void {
    const projected = redactComputerAgentEvent(
      event,
      event.type === 'context:segment_created' ? this.engine.getFullConversationTurns() : [],
    )
    if (projected.type === 'stream:delta') {
      if (this.answer && this.answer.turnId !== projected.turnId) this.flushAnswer()
      if (this.answer) this.answer.text += projected.text
      else this.answer = { ...projected }
      this.answerTimer ??= setTimeout(() => this.flushAnswer(), ANSWER_FLUSH_MS)
      return
    }
    this.flushAnswer()
    const committed = this.publish(this.normalizer.normalizeAgent(projected, { at: Date.now() }))
    if (!committed && projected.type === 'turn:complete' && projected.turn.role === 'assistant') return
    this.options.onAgentEvent(projected)
  }

  private flushAnswer(): void {
    clearTimeout(this.answerTimer)
    this.answerTimer = undefined
    const answer = this.answer
    this.answer = undefined
    // Never hand text to the renderer before the V2 journal has accepted it.
    if (answer && this.publish(this.normalizer.normalizeAgent(answer, { at: Date.now() }))) this.options.onAgentEvent(answer)
  }

  private append(inputs: readonly AnyAppendConversationEventInput[]): readonly AnyConversationEvent[] {
    return this.log.appendMany(inputs.map(input => ({ ...input, generation: this.generation })))
  }

  private publish(inputs: readonly AnyAppendConversationEventInput[]): boolean {
    let committed = true
    for (const event of this.append(inputs)) {
      try {
        this.conversations.recordCanonicalEvent(event)
      } catch (error) {
        committed = false
        this.options.onPersistenceError(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return committed
  }
}
