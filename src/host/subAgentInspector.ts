import { resolveSubAgentModel, type SubAgentModelTier } from '@fluxos/agent-runtime/subAgentRegistry'
import type { ChildAgentSnapshot, ChildTranscriptItem } from '@fluxos/contracts/childAgentTypes'
import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { SubAgentResult } from '@fluxos/contracts/subAgentTypes'
import { saveConfig, setConfigValue, type FluxAgentConfig } from '@fluxos/models/config'
import type { ConversationSession } from './conversationSession'
import {
  SUBAGENT_MODEL_SLOTS,
  type HostStatus,
  type ModelChoices,
  type SubAgentInspectDetail,
  type SubAgentInspectSummary,
  type SubAgentModelSlot,
  type SubAgentRoutingState,
  type SubAgentSlotDescriptor,
  type SubAgentTranscriptEntry,
} from './hostTypes'
import { isModelConfigured } from './modelConnectionManager'
import { cleanPreviewSnippet } from './previewText'

function stripSubAgentXmlTags(raw: string): string {
  return raw
    .replace(/<subagent_directive[\s\S]*?<\/subagent_directive>/gi, '')
    .replace(/<subagent_receipt[\s\S]*?<\/subagent_receipt>/gi, '')
    .replace(/<worktree_isolation[\s\S]*?<\/worktree_isolation>/gi, '')
    .trim()
}

function summarizeCompactJson(value: unknown, maxLen = 80): string {
  if (value === undefined || value === null) return ''
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value)
    const flat = raw.replace(/\s+/g, ' ').trim()
    return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat
  } catch {
    return ''
  }
}

function mapChildTranscriptItem(item: ChildTranscriptItem): SubAgentTranscriptEntry | null {
  if (item.kind === 'message') {
    const cleaned = stripSubAgentXmlTags(item.turn.content ?? '')
    if (!cleaned) return null
    return {
      kind: item.turn.role === 'user' ? 'user' : 'assistant',
      text: cleaned,
      timestamp: item.timestamp,
    }
  }
  if (item.kind === 'tool_call') {
    return {
      kind: 'tool_call',
      text: `${item.toolCall.name}(${summarizeCompactJson(item.toolCall.arguments)})`,
      timestamp: item.timestamp,
    }
  }
  if (item.kind === 'tool_result') {
    const firstLine = (item.toolResult.output ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)
    return {
      kind: item.toolResult.isError ? 'error' : 'tool_result',
      text: firstLine ? `${item.toolResult.name}: ${firstLine}` : item.toolResult.name,
      timestamp: item.timestamp,
    }
  }
  if (item.kind === 'status') {
    const detail = (item.detail || item.phase || '').trim()
    return detail ? { kind: 'status', text: detail, timestamp: item.timestamp } : null
  }
  return null
}

export async function subAgentRoutingState(deps: {
  configuration: FluxAgentConfig
  effectiveConfig: FluxAgentConfig
  session: ConversationSession
  modelChoices: () => Promise<ModelChoices>
}): Promise<SubAgentRoutingState> {
  let choices: ModelChoices = { models: [], connections: [] }
  if (isModelConfigured(deps.effectiveConfig)) {
    try {
      choices = await deps.modelChoices()
    } catch (error) {
      choices = {
        models: [],
        connections: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const subAgentModels = { ...(deps.configuration.subAgentModels ?? {}) }
  const mainModel = deps.effectiveConfig.model
  const parentProvider = deps.effectiveConfig.provider
  const definitions = new Map(deps.session.engine.getAgentDefinitions().map(def => [def.id, def]))
  const roleDefaultTiers: Record<string, SubAgentModelTier> = {
    explorer: 'fast',
    reviewer: 'balanced',
    verifier: 'fast',
    worker: 'inherit',
  }
  const extraSlots = Object.keys(subAgentModels).filter(
    key => !(SUBAGENT_MODEL_SLOTS as readonly string[]).includes(key),
  )
  const allSlotNames = [...SUBAGENT_MODEL_SLOTS, ...extraSlots]
  const slots: SubAgentSlotDescriptor[] = allSlotNames.map(slot => {
    const isTier = slot === 'fast' || slot === 'balanced' || slot === 'deep'
    const configuredModel = subAgentModels[slot]?.trim() || undefined
    const def = definitions.get(slot)
    const defaultTier: SubAgentModelTier = isTier
      ? (slot as SubAgentModelTier)
      : (def?.modelTier ?? roleDefaultTiers[slot] ?? 'inherit')
    const probeDef = isTier
      ? {
          id: `__tier_${slot}__`,
          label: slot,
          description: '',
          systemPrompt: '',
          maxTurns: 1,
          maxParallel: 1,
          modelTier: slot as SubAgentModelTier,
        }
      : (def ?? {
          id: slot,
          label: slot,
          description: '',
          systemPrompt: '',
          maxTurns: 8,
          maxParallel: 2,
          modelTier: defaultTier,
        })
    const resolved = resolveSubAgentModel({
      definition: probeDef,
      parentProvider,
      parentModel: mainModel,
      subAgentModels,
      availablePresets: choices.models,
    })
    const effectiveModel = configuredModel || resolved.model || mainModel
    return {
      slot,
      kind: isTier ? 'tier' : 'role',
      defaultTier,
      ...(configuredModel ? { configuredModel } : {}),
      effectiveModel,
      inherited: !configuredModel && resolved.inheritedParentModel,
    }
  })
  return {
    mainModel,
    subAgentModels,
    slots,
    models: choices.models,
    ...(choices.error ? { error: choices.error } : {}),
  }
}

export function setSubAgentModelSlot(
  deps: {
    configuration: FluxAgentConfig
    getEffectiveConfig: () => FluxAgentConfig
    isBusyOrCompacting: boolean
    session: ConversationSession
    status: () => HostStatus
    setSavedConfigOnly: (saved: FluxAgentConfig) => void
    commitConfiguration: (next: FluxAgentConfig) => void
    emitConfig: () => void
  },
  slot: SubAgentModelSlot,
  model: string | null,
): Record<string, string> {
  const cleanSlot = slot.trim()
  if (!cleanSlot) throw new Error('Subagent slot cannot be empty')
  const target = model?.trim() ? model.trim() : 'inherit'
  const next = setConfigValue(deps.configuration, `subAgentModel.${cleanSlot}`, target)
  if (deps.isBusyOrCompacting) {
    const saved = saveConfig(next)
    deps.setSavedConfigOnly(saved)
    const activeStatus = deps.status()
    const effectiveConfig = deps.getEffectiveConfig()
    deps.session.runtime.stateProvider.updateConfig({
      ...effectiveConfig,
      approvalPolicy: activeStatus.approvalPolicy,
      capabilityProfile: activeStatus.capabilityProfile,
      subAgentModels: saved.subAgentModels,
    })
    deps.session.conversations.updateConfig(effectiveConfig)
    deps.emitConfig()
    return { ...(saved.subAgentModels ?? {}) }
  }
  deps.commitConfiguration(next)
  return { ...(next.subAgentModels ?? {}) }
}

export function listSubAgentDetails(session: ConversationSession): SubAgentInspectSummary[] {
  const now = Date.now()
  const ownerId = session.id
  const tasks = session.runtime.subAgentTaskManager
    .listTasks()
    .filter(task => !task.ownerSessionId || task.ownerSessionId === ownerId)
  const childController = session.engine.getChildAgentController()
  const children = childController ? childController.list(ownerId) : []
  const childByAgentId = new Map<string, ChildAgentSnapshot>()
  const childByExecId = new Map<string, ChildAgentSnapshot>()
  for (const child of children) {
    childByAgentId.set(child.agentId, child)
    if (child.executionId) childByExecId.set(child.executionId, child)
  }

  const activeStatuses = new Set<RuntimeTask['status']>(['starting', 'running', 'stopping'])
  const seenAgentIds = new Set<string>()
  const summaries: SubAgentInspectSummary[] = []

  for (const task of tasks) {
    const child = (task.agentSessionId ? childByAgentId.get(task.agentSessionId) : undefined)
      ?? childByExecId.get(task.id)
    const agentId = task.agentSessionId ?? child?.agentId
    if (agentId) seenAgentIds.add(agentId)
    const res = task.result as SubAgentResult | undefined
    const childRunning = child?.state === 'running'
    const status = childRunning ? 'running' : task.runtimeTask.status
    const endedAt = childRunning ? undefined : task.runtimeTask.endedAt
    const elapsedMs = Math.max(0, (endedAt ?? now) - task.startedAt)
    const receipt = res?.receipt ?? child?.receipt
    const rawFinal = res?.finalText ?? child?.finalText ?? ''
    const cleanedFinal = stripSubAgentXmlTags(rawFinal)
    const summaryPreview = cleanPreviewSnippet(cleanedFinal || child?.streamingText || child?.lastActivity || task.objective, 110) || undefined
    const error = task.runtimeTask.error ?? res?.error ?? child?.error
    const turns = Math.max(task.stats?.turns ?? 0, res?.turns ?? 0)
    const isClosed = child?.state === 'closed'
    const isActive = activeStatuses.has(status)
    summaries.push({
      id: task.id,
      ...(agentId ? { agentId } : {}),
      ...(child?.name ? { name: child.name } : {}),
      roleId: task.agentType || child?.roleId || 'default',
      label: task.label || child?.roleLabel || task.agentType,
      objective: task.objective,
      status,
      ...(child?.model ? { model: child.model } : {}),
      turns,
      startedAt: task.startedAt,
      ...(endedAt ? { endedAt } : {}),
      elapsedMs,
      ...(child?.worktreeBranch ? { worktreeBranch: child.worktreeBranch } : {}),
      ...(child?.lastActivity ? { lastActivity: child.lastActivity } : {}),
      ...(summaryPreview ? { summaryPreview } : {}),
      ...(error ? { error } : {}),
      ...(receipt ? { receipt } : {}),
      canFollowup: Boolean(agentId && childController && !isClosed),
      canStop: isActive,
      canClose: Boolean(agentId && childController && !isClosed && !isActive),
    })
  }

  for (const child of children) {
    if (seenAgentIds.has(child.agentId)) continue
    const status: RuntimeTask['status'] = child.state === 'running'
      ? 'running'
      : child.lastOutcome === 'failed'
        ? 'failed'
        : child.lastOutcome === 'interrupted'
          ? 'interrupted'
          : 'completed'
    const cleanedFinal = stripSubAgentXmlTags(child.finalText ?? '')
    const summaryPreview = cleanPreviewSnippet(cleanedFinal || child.streamingText || child.lastActivity || '', 110) || undefined
    summaries.push({
      id: child.executionId || child.agentId,
      agentId: child.agentId,
      name: child.name,
      roleId: child.roleId,
      label: child.roleLabel || child.roleId,
      objective: summaryPreview || child.name,
      status,
      model: child.model,
      turns: 0,
      startedAt: child.createdAt,
      ...(child.state !== 'running' ? { endedAt: child.updatedAt } : {}),
      elapsedMs: Math.max(0, (child.state === 'running' ? now : child.updatedAt) - child.createdAt),
      ...(child.worktreeBranch ? { worktreeBranch: child.worktreeBranch } : {}),
      ...(child.lastActivity ? { lastActivity: child.lastActivity } : {}),
      ...(summaryPreview ? { summaryPreview } : {}),
      ...(child.error ? { error: child.error } : {}),
      ...(child.receipt ? { receipt: child.receipt } : {}),
      canFollowup: Boolean(childController && child.state !== 'closed'),
      canStop: child.state === 'running',
      canClose: Boolean(childController && child.state !== 'closed' && child.state !== 'running'),
    })
  }

  return summaries.sort((left, right) => {
    const leftActive = activeStatuses.has(left.status) ? 1 : 0
    const rightActive = activeStatuses.has(right.status) ? 1 : 0
    if (leftActive !== rightActive) return rightActive - leftActive
    return right.startedAt - left.startedAt
  })
}

const MAX_CURSOR_PAGES = 200

export function readSubAgentDetail(session: ConversationSession, id: string): SubAgentInspectDetail | null {
  const summary = listSubAgentDetails(session).find(item => item.id === id || item.agentId === id)
  if (!summary) return null

  const ownerId = session.id
  const childController = session.engine.getChildAgentController()
  const transcript: SubAgentTranscriptEntry[] = []
  let finalText: string | undefined
  const TAIL_LIMIT = 80
  let childReadError: unknown

  if (summary.agentId && childController) {
    try {
      let detail = childController.read(summary.agentId, ownerId, 0, TAIL_LIMIT)
      if (detail.total > TAIL_LIMIT || detail.nextCursor !== undefined) {
        const tailCursor = Math.max(0, detail.total - TAIL_LIMIT)
        detail = childController.read(summary.agentId, ownerId, tailCursor, TAIL_LIMIT)
        let collected = [...detail.items]
        let cursor = tailCursor
        let pages = 0
        while (detail.nextCursor !== undefined && pages < MAX_CURSOR_PAGES) {
          if (detail.nextCursor === cursor) break
          cursor = detail.nextCursor
          pages++
          detail = childController.read(summary.agentId, ownerId, cursor, TAIL_LIMIT)
          collected = [...collected, ...detail.items].slice(-TAIL_LIMIT)
        }
        detail = { ...detail, items: collected.slice(-TAIL_LIMIT) }
      }
      if (detail.agent.finalText) finalText = stripSubAgentXmlTags(detail.agent.finalText)
      for (const item of detail.items) {
        const entry = mapChildTranscriptItem(item)
        if (entry) transcript.push(entry)
      }
    } catch (error: unknown) {
      childReadError = error
    }
  }

  let taskReadError: unknown
  const task = session.runtime.subAgentTaskManager.getTask(summary.id)
  if (task) {
    const res = task.result as SubAgentResult | undefined
    if (!finalText && res?.finalText) finalText = stripSubAgentXmlTags(res.finalText)
    if (transcript.length === 0) {
      try {
        const rawTranscript = session.runtime.subAgentTaskManager.readTranscript(task.id, { limit: TAIL_LIMIT })
        for (const rec of rawTranscript.records) {
          if (rec.type === 'event' && rec.event && typeof rec.event === 'object') {
            const ev = rec.event as Record<string, unknown>
            if (ev.type === 'tool_call' && typeof ev.tool === 'string') {
              transcript.push({ kind: 'tool_call', text: `${ev.tool}(${summarizeCompactJson(ev.args)})`, timestamp: rec.timestamp })
            } else if (ev.type === 'tool_result' && typeof ev.tool === 'string') {
              const line = typeof ev.summary === 'string' ? ev.summary.replace(/\s+/g, ' ').trim().slice(0, 140) : ''
              transcript.push({ kind: 'tool_result', text: line ? `${ev.tool}: ${line}` : ev.tool, timestamp: rec.timestamp })
            } else if (ev.type === 'final' && typeof ev.text === 'string') {
              transcript.push({ kind: 'assistant', text: stripSubAgentXmlTags(ev.text), timestamp: rec.timestamp })
            } else if (ev.type === 'error' && typeof ev.message === 'string') {
              transcript.push({ kind: 'error', text: ev.message, timestamp: rec.timestamp })
            }
          } else if (rec.type === 'result' && rec.error) {
            transcript.push({ kind: 'error', text: rec.error, timestamp: rec.timestamp })
          }
        }
      } catch (error: unknown) {
        taskReadError = error
      }
    }
  }

  if (transcript.length === 0 && (childReadError || taskReadError)) {
    const err = taskReadError ?? childReadError
    const message = err instanceof Error ? err.message : String(err)
    transcript.push({ kind: 'error', text: `Unable to load subagent transcript: ${message}` })
  }

  return {
    ...summary,
    ...(finalText ? { finalText } : {}),
    transcript: transcript.slice(-TAIL_LIMIT),
  }
}

export function followupSubAgent(session: ConversationSession, id: string, message: string): string {
  const trimmed = message.trim()
  if (!trimmed) throw new Error('Follow-up message cannot be empty')
  const matched = listSubAgentDetails(session).find(item => item.id === id || item.agentId === id)
  const targetAgentId = matched?.agentId ?? id
  return session.engine.followupChildAgent(targetAgentId, trimmed)
}

export async function closeSubAgent(session: ConversationSession, id: string): Promise<void> {
  const matched = listSubAgentDetails(session).find(item => item.id === id || item.agentId === id)
  if (matched && (matched.status === 'starting' || matched.status === 'running' || matched.status === 'stopping')) {
    throw new Error('Stop the running subagent before closing it')
  }
  const targetAgentId = matched?.agentId ?? id
  await session.engine.closeChildAgent(targetAgentId)
}

export async function stopSubAgent(session: ConversationSession, id: string): Promise<RuntimeTask> {
  const matched = listSubAgentDetails(session).find(item => item.id === id || item.agentId === id)
  const targetId = matched?.id ?? id
  try {
    return await session.engine.stopSubAgentTask(targetId)
  } catch (engineError: unknown) {
    try {
      return await session.runtime.subAgentTaskManager.stopTask(targetId, 'Stopped from terminal')
    } catch (fallbackError: unknown) {
      const engineMsg = engineError instanceof Error ? engineError.message : String(engineError)
      const fallbackMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
      throw new Error(`Failed to stop subagent ${targetId}: ${fallbackMsg} (engine: ${engineMsg})`)
    }
  }
}
