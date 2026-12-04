import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { AgentTurn } from '@fluxos/contracts/agentTypes'
import { writeFileAtomicSync } from '@fluxos/platform/fileIO'
import { CapabilityBoundary } from '@fluxos/tools/capabilityBoundary'
import type { WorkspaceCheckpointStore } from '@fluxos/tools/workspaceCheckpointStore'
import type { RewindExecutionResult, RewindMode, TurnDiffStats } from './hostTypes'
import { splitShellContext } from './shellContext'

const REWIND_MUTATING_TOOLS = new Set([
  'write_file',
  'replace_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'delete_file',
])

type FileRestoreAction =
  | { kind: 'write_before'; content: string }
  | { kind: 'delete_created' }
  | { kind: 'unrestorable' }

interface RangeRestorePlan {
  stats: TurnDiffStats
  actions: Map<string, { displayPath: string; action: FileRestoreAction }>
}

function normalizeRewindTargetPath(workspacePath: string, rawPath: string): { key: string; display: string } {
  const trimmed = rawPath.trim()
  if (!trimmed) return { key: '', display: '' }
  const root = workspacePath ? resolve(workspacePath) : ''
  const resolved = root ? (isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed)) : trimmed
  const rel = root ? relative(root, resolved) : trimmed
  const display = (!rel || rel.startsWith('..') || isAbsolute(rel) ? trimmed : rel).replaceAll('\\', '/')
  return { key: resolved, display }
}

function collectRangeRestorePlan(
  turns: readonly AgentTurn[],
  workspacePath: string,
  fromIdx: number,
  toIdx = turns.length,
): RangeRestorePlan {
  const actions = new Map<string, { displayPath: string; action: FileRestoreAction }>()
  const handledCallIds = new Set<string>()
  const pendingCalls: Array<{ id: string; name: string; path: string }> = []
  let insertions = 0
  let deletions = 0

  const start = Math.max(0, fromIdx)
  const end = Math.min(turns.length, toIdx)
  for (let i = start; i < end; i++) {
    const turn = turns[i]!
    for (const call of turn.toolCalls ?? []) {
      if (!REWIND_MUTATING_TOOLS.has(call.name)) continue
      const pathArg = typeof call.arguments?.path === 'string' ? call.arguments.path : ''
      pendingCalls.push({ id: call.id, name: call.name, path: pathArg })
    }
    for (const res of turn.toolResults ?? []) {
      if (res.toolCallId) handledCallIds.add(res.toolCallId)
      if (res.changeSummary && !res.isError) {
        const { key, display } = normalizeRewindTargetPath(workspacePath, res.changeSummary.path)
        insertions += res.changeSummary.addedLines ?? 0
        deletions += res.changeSummary.removedLines ?? 0
        if (key && !actions.has(key)) {
          if (res.changeSummary.createdNewFile) {
            actions.set(key, { displayPath: display, action: { kind: 'delete_created' } })
          } else if (res.changeSummary.diffStatus === 'complete' && typeof res.changeSummary.before === 'string') {
            actions.set(key, { displayPath: display, action: { kind: 'write_before', content: res.changeSummary.before } })
          } else {
            actions.set(key, { displayPath: display, action: { kind: 'unrestorable' } })
          }
        }
      } else if (res.data?.kind === 'patch') {
        const beforeSnaps = res.data.beforeSnapshots
        for (const effect of res.data.committed) {
          const { key, display } = normalizeRewindTargetPath(workspacePath, effect.displayPath || effect.path)
          if (key && !actions.has(key)) {
            if (effect.action === 'write' && !effect.beforeVersion) {
              actions.set(key, { displayPath: display, action: { kind: 'delete_created' } })
            } else if (beforeSnaps && typeof beforeSnaps[effect.displayPath] === 'string') {
              actions.set(key, { displayPath: display, action: { kind: 'write_before', content: beforeSnaps[effect.displayPath]! } })
            } else {
              actions.set(key, { displayPath: display, action: { kind: 'unrestorable' } })
            }
          }
        }
      }
    }
  }

  for (const call of pendingCalls) {
    if (handledCallIds.has(call.id) || !call.path) continue
    const { key, display } = normalizeRewindTargetPath(workspacePath, call.path)
    if (key && !actions.has(key)) {
      actions.set(key, { displayPath: display, action: { kind: 'unrestorable' } })
    }
  }

  let restorableFiles = 0
  let unrestorableFiles = 0
  const filesChanged: string[] = []
  for (const entry of actions.values()) {
    filesChanged.push(entry.displayPath)
    if (entry.action.kind === 'unrestorable') unrestorableFiles++
    else restorableFiles++
  }

  return {
    stats: {
      filesChanged,
      insertions,
      deletions,
      restorableFiles,
      unrestorableFiles,
    },
    actions,
  }
}

export function summarizeTurnRangeDiff(
  turns: readonly AgentTurn[],
  workspacePath: string,
  fromIdx: number,
  toIdx = turns.length,
): TurnDiffStats {
  return collectRangeRestorePlan(turns, workspacePath, fromIdx, toIdx).stats
}

export function inspectRewindDiff(
  allTurns: readonly AgentTurn[],
  workspacePath: string,
  checkpointStore: WorkspaceCheckpointStore,
  fromTurnId: string,
  toTurnId?: string,
): TurnDiffStats {
  const startIdx = allTurns.findIndex(turn => turn.id === fromTurnId)
  if (startIdx < 0) {
    return { filesChanged: [], insertions: 0, deletions: 0, restorableFiles: 0, unrestorableFiles: 0 }
  }
  const endIdx = toTurnId ? allTurns.findIndex((turn, idx) => idx > startIdx && turn.id === toTurnId) : allTurns.length
  const resolvedEnd = endIdx >= 0 ? endIdx : allTurns.length
  const fromTree = allTurns[startIdx]?.metadata?.workspaceCheckpointTree
  const toTree = resolvedEnd < allTurns.length ? allTurns[resolvedEnd]?.metadata?.workspaceCheckpointTree : undefined
  if (fromTree && checkpointStore.hasTreeSync(fromTree)) {
    const shadowDiff = checkpointStore.diffTreesSync(fromTree, toTree)
    if (shadowDiff) {
      return {
        filesChanged: shadowDiff.filesChanged,
        insertions: shadowDiff.insertions,
        deletions: shadowDiff.deletions,
        restorableFiles: shadowDiff.filesChanged.length,
        unrestorableFiles: 0,
      }
    }
  }
  return summarizeTurnRangeDiff(allTurns, workspacePath, startIdx, resolvedEnd)
}

export interface RewindExecutionContext {
  turns: readonly AgentTurn[]
  workspacePath: string
  checkpointStore: WorkspaceCheckpointStore
  invalidateObservedFiles(): void
  rewindConversation(turnId: string): AgentTurn
  onConversationRewound(): void
}

export function rewindWithOptions(
  ctx: RewindExecutionContext,
  turnId: string,
  mode: RewindMode = 'conversation',
): RewindExecutionResult {
  const { turns: allTurns, workspacePath, checkpointStore } = ctx
  const targetIdx = allTurns.findIndex(turn => turn.id === turnId && turn.role === 'user' && !turn.metadata?.internal)
  if (targetIdx < 0) throw new Error(`Rewind target turn not found: ${turnId}`)

  const restoredFiles: string[] = []
  const skippedFiles: string[] = []
  if (mode === 'both' || mode === 'code') {
    const targetTree = allTurns[targetIdx]?.metadata?.workspaceCheckpointTree
    const shadowRestored = targetTree && checkpointStore.hasTreeSync(targetTree)
      ? checkpointStore.restoreCheckpointSync(targetTree)
      : null
    if (shadowRestored) {
      restoredFiles.push(...shadowRestored.restoredFiles)
      skippedFiles.push(...shadowRestored.skippedFiles)
    } else {
      const plan = collectRangeRestorePlan(allTurns, workspacePath, targetIdx, allTurns.length)
      const boundary = new CapabilityBoundary(workspacePath, 'workspace-write')
      for (const [targetPath, entry] of plan.actions) {
        if (entry.action.kind === 'unrestorable') {
          skippedFiles.push(entry.displayPath)
          continue
        }
        try {
          const safePath = boundary.resolvePath(targetPath, 'write')
          if (entry.action.kind === 'delete_created') {
            if (existsSync(safePath)) unlinkSync(safePath)
            restoredFiles.push(entry.displayPath)
          } else {
            mkdirSync(dirname(safePath), { recursive: true })
            writeFileAtomicSync(safePath, entry.action.content)
            restoredFiles.push(entry.displayPath)
          }
        } catch {
          skippedFiles.push(entry.displayPath)
        }
      }
    }
    ctx.invalidateObservedFiles()
  }

  let prompt: string | undefined
  if (mode === 'both' || mode === 'conversation') {
    const removed = ctx.rewindConversation(turnId)
    prompt = splitShellContext(removed.content).text
    ctx.onConversationRewound()
  }

  return {
    mode,
    ...(prompt !== undefined ? { prompt } : {}),
    restoredFiles,
    skippedFiles,
  }
}

export function findIncompleteTrailingUserTurn(allTurns: readonly AgentTurn[]): { turnId: string; prompt: string } | null {
  let lastUserIdx = -1
  for (let idx = allTurns.length - 1; idx >= 0; idx--) {
    if (allTurns[idx]!.role === 'user' && !allTurns[idx]!.metadata?.internal) {
      lastUserIdx = idx
      break
    }
  }
  if (lastUserIdx < 0) return null
  const hasCompletedReplyAfterLastUser = allTurns.slice(lastUserIdx + 1).some(turn =>
    turn.role === 'assistant'
    && !turn.metadata?.internal
    && turn.metadata?.internalKind !== 'empty_conclusion'
    && Boolean(turn.content?.trim() || turn.toolCalls?.length),
  )
  if (hasCompletedReplyAfterLastUser) return null
  const targetTurn = allTurns[lastUserIdx]!
  return { turnId: targetTurn.id, prompt: splitShellContext(targetTurn.content).text }
}
