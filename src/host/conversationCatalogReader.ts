import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { TaskTreeNode } from '@fluxos/agent-runtime/taskManager'
import type { AgentMode, AgentTurn, ApprovalPolicy } from '@fluxos/contracts/agentTypes'
import { ConversationRepositoryV2 } from '@fluxos/conversations/conversations/conversationRepositoryV2'
import type { ConversationMeta } from '@fluxos/conversations/conversations/types'
import { getApiConfigProfiles, type FluxAgentConfig } from '@fluxos/models/config'
import type { ProfileContext, WorkspaceBindingRecord } from '@fluxos/profiles'
import { FLUXAGENT_RULE_FILES, loadAllMemoryGroups } from '@fluxos/tools/memory/loaders'
import { WorkspaceSearch } from '@fluxos/tools/workspaceSearch'
import { ConversationSession } from './conversationSession'
import type { ConversationSummary, HostEvent, HostStatus, MemoryFile, TaskItem } from './hostTypes'
import type { InstanceLeases } from './instanceLease'
import { applySessionRuntimeOverrides } from './modelConnectionManager'
import { cleanPreviewSnippet, isErrorPreviewNoise } from './previewText'
import { splitShellContext } from './shellContext'

const FILE_INDEX_TTL_MS = 10_000
const FILE_INDEX_LIMIT = 10_000

export class WorkspaceFileIndex {
  private fileIndex?: { at: number; files: Promise<string[]> }
  private readonly fileSizeCache = new Map<string, number>()

  constructor(private readonly workspacePath: string) {}

  listFiles(): Promise<string[]> {
    const now = Date.now()
    if (!this.fileIndex || now - this.fileIndex.at > FILE_INDEX_TTL_MS) {
      this.fileSizeCache.clear()
      this.fileIndex = { at: now, files: this.indexFiles() }
    }
    return this.fileIndex.files
  }

  fileSize(relativePath: string): number | undefined {
    const cached = this.fileSizeCache.get(relativePath)
    if (cached !== undefined) return cached >= 0 ? cached : undefined
    try {
      const target = resolve(this.workspacePath, relativePath)
      const inside = relative(this.workspacePath, target)
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
        this.fileSizeCache.set(relativePath, -1)
        return undefined
      }
      const stat = statSync(target)
      const size = stat.isFile() ? stat.size : -1
      this.fileSizeCache.set(relativePath, size)
      return size >= 0 ? size : undefined
    } catch {
      this.fileSizeCache.set(relativePath, -1)
      return undefined
    }
  }

  private async indexFiles(): Promise<string[]> {
    const search = new WorkspaceSearch()
    const files: string[] = []
    let cursor: string | undefined
    do {
      const page = await search.files('**/*', this.workspacePath, cursor ? { cursor, limit: 500 } : { limit: 500 })
      if (!page.success || !page.data) break
      for (const path of page.data.matches) files.push(relative(this.workspacePath, path))
      cursor = page.data.nextCursor
    } while (cursor && files.length < FILE_INDEX_LIMIT)
    return files
  }
}

export function collectWorkRunTasks(session: ConversationSession): TaskItem[] {
  const engine = session.engine
  const manager = engine.getTaskManager()
  const runId = engine.getWorkExecutionSnapshot().currentRunId
  const scoped = runId ? new Set(manager.getTasksForWorkRun(runId).map(task => task.id)) : null
  const items: TaskItem[] = []
  const walk = (nodes: readonly TaskTreeNode[], depth: number) => {
    for (const node of [...nodes].sort((left, right) => left.order - right.order)) {
      const included = !scoped || scoped.has(node.id)
      if (included) items.push({ id: node.id, title: node.title, status: node.status, depth })
      walk(node.children, included ? depth + 1 : depth)
    }
  }
  walk(manager.getFullTree(), 0)
  return items
}

export function loadWorkspaceMemoryFiles(
  workspacePath: string,
  overlayRoot: string,
  globalMemoryRoot: string,
): MemoryFile[] {
  const { groups } = loadAllMemoryGroups(workspacePath, {
    privateMemoryRoot: join(overlayRoot, 'memory'),
    globalMemoryRoot,
  })
  return groups.map(group => {
    let sizeBytes: number | undefined
    try {
      const candidate = isAbsolute(group.source) ? group.source : resolve(workspacePath, group.source)
      const stat = statSync(candidate)
      if (stat.isFile()) sizeBytes = stat.size
    } catch {}
    return {
      label: group.label,
      source: group.source,
      items: group.items.length,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    }
  })
}

export function appendWorkspaceMemoryNote(workspacePath: string, note: string): string {
  const text = note.replace(/\s+/g, ' ').trim()
  if (!text) throw new Error('Nothing to remember')
  const existing = FLUXAGENT_RULE_FILES.map(name => join(workspacePath, name)).find(path => existsSync(path))
  const path = existing ?? join(workspacePath, 'FLUXAGENT.md')
  const current = existsSync(path) ? readFileSync(path, 'utf8') : ''
  appendFileSync(path, `${current && !current.endsWith('\n') ? '\n' : ''}- ${text}\n`)
  return relative(workspacePath, path)
}

/** On-disk byte size of a conversation's persisted journal/snapshot. */
export function conversationDiskBytes(storage: ProfileContext['storage'], conversationId: string): number {
  const safeSize = (filePath: string): number => {
    try {
      const stat = statSync(filePath)
      return stat.isFile() ? stat.size : 0
    } catch {
      return 0
    }
  }
  const v2Events = safeSize(join(storage.conversationsV2Root, 'events', `${conversationId}.jsonl`))
  if (v2Events > 0) return v2Events
  const v2Snap = safeSize(join(storage.conversationsV2Root, 'snapshots', `${conversationId}.json`))
  if (v2Snap > 0) return v2Snap
  const v1Journal = safeSize(join(storage.conversationsRoot, `${conversationId}.jsonl`))
  const v1Json = safeSize(join(storage.conversationsRoot, `${conversationId}.json`))
  return v1Journal || v1Json
}

/** On-disk (or live UTF-8 fallback) byte size of the currently open conversation. */
export function sessionSizeBytes(
  storage: ProfileContext['storage'],
  conversationId: string,
  turns: readonly AgentTurn[],
): number {
  const disk = conversationDiskBytes(storage, conversationId)
  if (disk > 0) return disk
  return turns.length ? Buffer.byteLength(JSON.stringify(turns), 'utf8') : 0
}

export async function listConversations(deps: {
  session: ConversationSession
  storage: ProfileContext['storage']
  leases: InstanceLeases
  configuration: FluxAgentConfig
  status: () => HostStatus
  turns: () => AgentTurn[]
}): Promise<ConversationSummary[]> {
  const items = await deps.session.conversations.listAsync(true)
  const sorted = items
    .filter(item => item.turnCount > 0 && !deps.leases.isHeldElsewhere(item.id))
    .sort((left, right) => right.updatedAt - left.updatedAt)

  const profiles = getApiConfigProfiles(deps.configuration)
  const resolveWindow = (model: string, provider: string, usedTokens?: number): number | undefined => {
    const matched = profiles.find(p => p.model === model && p.provider === provider)
      ?? profiles.find(p => p.model === model)
    const win = matched?.contextWindow ?? (model === deps.configuration.model ? deps.configuration.contextWindow : undefined)
    if (!win || win <= 0) return undefined
    if (usedTokens && usedTokens > win) return undefined
    return win
  }

  const isTrivialGreeting = (text: string): boolean =>
    /^(?:hi|hello|hey|yo|你好|您好|在吗|嗨|哈喽|测试|test)[!！。.,?？~\s]*$/i.test(text.trim())

  let repository: ConversationRepositoryV2 | undefined
  const getRepo = () => (repository ??= new ConversationRepositoryV2(deps.storage.conversationsV2Root))

  return sorted.map((meta, index) => {
    const diskBytes = conversationDiskBytes(deps.storage, meta.id)

    if (meta.id === deps.session.id) {
      const status = deps.status()
      const turns = deps.turns()
      const toolCount = turns.reduce((sum, turn) => sum + (turn.toolCalls?.length ?? 0), 0)
      const userMessages = turns
        .filter(turn => turn.role === 'user' && !turn.metadata?.internal)
        .map(turn => splitShellContext(turn.content).text.trim())
        .filter(Boolean)
      const topicHint = meta.titleSource !== 'custom' && isTrivialGreeting(meta.title)
        ? cleanPreviewSnippet(userMessages.find(msg => !isTrivialGreeting(msg)) ?? '', 64) || undefined
        : undefined
      const lastTurn = [...turns]
        .reverse()
        .find(turn => (turn.role === 'assistant' || turn.role === 'user') && turn.content.trim() && !isErrorPreviewNoise(turn.content))
      const lastPreview = lastTurn ? cleanPreviewSnippet(splitShellContext(lastTurn.content).text) || undefined : undefined
      const charEst = turns.reduce((sum, turn) => sum + turn.content.length + (turn.toolResults?.reduce((s, r) => s + r.output.length, 0) ?? 0), 0)
      const liveTokens = status.contextTokens > 0 ? status.contextTokens : (charEst >= 2_400 ? Math.round(charEst / 3.8) : undefined)
      const contextWindow = resolveWindow(meta.model, meta.provider, liveTokens)
      const sizeBytes = diskBytes > 0 ? diskBytes : (turns.length ? Buffer.byteLength(JSON.stringify(turns), 'utf8') : undefined)
      const gitBranch = status.git.enabled ? status.git.snapshot?.branch : undefined
      return {
        ...meta,
        ...(sizeBytes ? { sizeBytes } : {}),
        ...(liveTokens ? { contextTokens: liveTokens, contextEstimated: status.contextTokens <= 0 } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(toolCount > 0 ? { toolCount } : {}),
        ...(topicHint ? { topicHint } : {}),
        ...(lastPreview ? { lastPreview } : {}),
        ...(gitBranch ? { gitBranch } : {}),
      }
    }

    if (index < 60 && existsSync(join(deps.storage.conversationsV2Root, 'events', `${meta.id}.jsonl`))) {
      try {
        const detail = getRepo().selectProjection(meta.id, projection => {
          let toolCount = 0
          let lastAssistant = ''
          let lastUser = ''
          const userTexts: string[] = []
          let totalChars = 0
          for (const item of projection.items) {
            if (item.status === 'redacted') continue
            if (item.kind === 'tool_call') {
              toolCount++
              totalChars += JSON.stringify(item.payload.arguments ?? {}).length
            } else if (item.kind === 'tool_result') {
              totalChars += item.payload.output?.length ?? 0
            } else if (item.kind === 'assistant_message') {
              const txt = item.payload.text ?? ''
              totalChars += txt.length
              if (txt.trim() && !isErrorPreviewNoise(txt)) {
                const cleaned = cleanPreviewSnippet(txt)
                if (cleaned) lastAssistant = cleaned
              }
            } else if (item.kind === 'user_message') {
              const txt = splitShellContext(item.payload.text ?? '').text.trim()
              totalChars += txt.length
              if (txt) {
                userTexts.push(txt)
                lastUser = txt
              }
            }
          }
          let exactTokens: number | undefined
          const requests = projection.modelRequests ?? []
          for (let i = requests.length - 1; i >= 0; i--) {
            const req = requests[i]
            if (req?.purpose !== 'turn') continue
            const val = req.usage?.input ?? req.usage?.total
            if (val && val > 0) { exactTokens = val; break }
          }
          if (!exactTokens) {
            for (let i = projection.turns.length - 1; i >= 0; i--) {
              const tok = projection.turns[i]?.metadata?.tokens
              if (typeof tok === 'number' && tok > 0) { exactTokens = tok; break }
            }
          }
          let gitBranch: string | undefined
          for (let i = projection.turns.length - 1; i >= 0; i--) {
            const rt = projection.turns[i]?.metadata?.runtimeContext as { git?: { branch?: string } } | undefined
            if (rt?.git?.branch) { gitBranch = rt.git.branch; break }
          }
          const topicHint = meta.titleSource !== 'custom' && isTrivialGreeting(meta.title)
            ? cleanPreviewSnippet(userTexts.find(msg => !isTrivialGreeting(msg)) ?? '', 64) || undefined
            : undefined
          const lastPreview = lastAssistant || (lastUser ? cleanPreviewSnippet(lastUser) : '') || undefined
          const estTokens = !exactTokens && totalChars >= 2_400 ? Math.round(totalChars / 3.8) : undefined
          return {
            toolCount,
            contextTokens: exactTokens ?? estTokens,
            contextEstimated: !exactTokens && Boolean(estTokens),
            topicHint,
            lastPreview,
            gitBranch,
          }
        })
        const contextWindow = resolveWindow(meta.model, meta.provider, detail.contextTokens)
        return {
          ...meta,
          ...(diskBytes > 0 ? { sizeBytes: diskBytes } : {}),
          ...(detail.contextTokens ? { contextTokens: detail.contextTokens, contextEstimated: detail.contextEstimated } : {}),
          ...(contextWindow ? { contextWindow } : {}),
          ...(detail.toolCount > 0 ? { toolCount: detail.toolCount } : {}),
          ...(detail.topicHint ? { topicHint: detail.topicHint } : {}),
          ...(detail.lastPreview ? { lastPreview: detail.lastPreview } : {}),
          ...(detail.gitBranch ? { gitBranch: detail.gitBranch } : {}),
        }
      } catch {}
    }

    const contextWindow = resolveWindow(meta.model, meta.provider)
    return {
      ...meta,
      ...(diskBytes > 0 ? { sizeBytes: diskBytes } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    }
  })
}

export async function openManagedConversationSession(deps: {
  workspacePath: string
  effectiveConfig: FluxAgentConfig
  storage: ProfileContext['storage']
  binding: WorkspaceBindingRecord
  overlayRoot: string
  leases: InstanceLeases
  conversationId?: string
  mode?: AgentMode
  connectMcp: boolean
  trustedProjectMcpDigest: string | null
  idleMaintenanceDelayMs?: number
  approvalOverride?: ApprovalPolicy
  systemPromptOverride?: string
  allowedToolsOverride?: string[]
  disallowedToolsOverride?: string[]
  isCurrentOpenSession: (opened: ConversationSession) => boolean
  onAgentEvent: (event: AgentEventType) => void
  onPersistenceError: (message: string | null) => void
}): Promise<ConversationSession> {
  const { conversationId, leases } = deps
  if (conversationId) leases.acquire(conversationId)
  try {
    if (conversationId) new ConversationRepositoryV2(deps.storage.conversationsV2Root).recoverInterruptedConversation(conversationId)
    let opened: ConversationSession | undefined
    const { session } = await ConversationSession.open({
      workspacePath: deps.workspacePath, config: deps.effectiveConfig, storage: deps.storage,
      binding: deps.binding, overlayRoot: deps.overlayRoot, conversationId, mode: deps.mode,
      connectMcp: deps.connectMcp, trustedProjectMcpDigest: deps.trustedProjectMcpDigest,
      ...(deps.idleMaintenanceDelayMs !== undefined ? { idleMaintenanceDelayMs: deps.idleMaintenanceDelayMs } : {}),
      onAgentEvent: event => {
        if (!opened || !deps.isCurrentOpenSession(opened)) return
        deps.onAgentEvent(event)
      },
      onPersistenceError: error => { if (opened && deps.isCurrentOpenSession(opened)) deps.onPersistenceError(error?.message ?? null) },
    })
    opened = session
    leases.acquire(session.id)
    if (deps.approvalOverride) session.engine.setApprovalPolicy(deps.approvalOverride)
    applySessionRuntimeOverrides(session, deps.systemPromptOverride, deps.allowedToolsOverride, deps.disallowedToolsOverride)
    return session
  } catch (error) {
    if (conversationId) leases.release(conversationId)
    throw error
  }
}

export async function replaceManagedConversationSession(deps: {
  previous: ConversationSession
  conversationId: string | undefined
  reason: 'new' | 'switched'
  leases: InstanceLeases
  isDisposed: () => boolean
  openNext: () => Promise<ConversationSession>
  activateSession: (next: ConversationSession, meta: ConversationMeta | undefined) => void
  emit: (event: HostEvent) => void
}): Promise<void> {
  const next = await deps.openNext()
  let meta: ConversationMeta | undefined
  try {
    if (!deps.isDisposed() && deps.conversationId) meta = (await next.conversations.listAsync()).find(item => item.id === deps.conversationId)
  } catch (error) {
    try { await next.dispose() } finally { deps.leases.release(next.id) }
    throw error
  }
  if (deps.isDisposed()) {
    try { await next.dispose() } finally { deps.leases.release(next.id) }
    return
  }
  deps.activateSession(next, meta)
  deps.emit({ type: 'conversation', reason: deps.reason, conversationId: next.id, title: meta?.title, turns: next.turns() })
  try { await deps.previous.dispose() }
  catch (error) { deps.emit({ type: 'persistence', error: error instanceof Error ? error.message : String(error) }) }
  finally { deps.leases.release(deps.previous.id) }
}
