import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { AgentRunState, AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import type { ConversationRunOutcome } from '@fluxos/contracts/conversationEvent'
import { splitShellContext, type ShellResult } from '../host/shellContext'
import { t } from '../i18n'
import { isHiddenTool, toolOutput, toolResultFailed } from './toolPresentation'

/** Source blocks retain their identities from the first delta through settlement.
 * A tool occupies its call position; asynchronous results amend that same block.
 * Rendering, disclosure choices and viewport position are deliberately separate.
 */
export type Block =
  | { id: string; kind: 'user'; text: string; turnId?: string }
  | { id: string; kind: 'assistant'; text: string; continuation: boolean; streaming?: boolean; interrupted?: boolean; turnId?: string }
  | { id: string; kind: 'thinking'; durationMs?: number; text: string; active?: boolean; interrupted?: boolean; turnId?: string; startedAt?: number }
  | { id: string; kind: 'tool'; call: ToolCall; result?: ToolResult; liveOutput?: string; status: 'running' | 'completed' | 'failed' | 'interrupted' }
  | { id: string; kind: 'notice'; tone: 'info' | 'success' | 'warning' | 'error'; text: string }
  | { id: string; kind: 'detail'; title: string; text: string }
  | { id: string; kind: 'divider'; text: string }

interface LiveState {
  streaming: boolean
  thinking: string
  thinkingStartedAt?: number
  thinkingEndedAt?: number
  thinkingId?: string
  text: string
  textId?: string
  /** Whether a preceding answer segment belongs to this same model response. */
  flushed: boolean
}

export interface TranscriptState {
  blocks: Block[]
  live: LiveState
  running: ToolCall[]
  calls: Record<string, ToolCall>
  runState?: AgentRunState
  lastThinking?: string
  lastToolOutput?: { title: string; text: string }
  /** IDs of the last model response, retained until its canonical turn arrives. */
  responseBlockIds: string[]
  sequence: number
}

const emptyLive = (): LiveState => ({ streaming: false, thinking: '', text: '', flushed: false })

export function createTranscript(): TranscriptState {
  return { blocks: [], live: emptyLive(), running: [], calls: {}, responseBlockIds: [], sequence: 0 }
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never
export function appendBlock(state: TranscriptState, block: DistributiveOmit<Block, 'id'>): TranscriptState {
  const sequence = state.sequence + 1
  return { ...state, sequence, blocks: [...state.blocks, { ...block, id: `${block.kind}-${sequence}` } as Block] }
}

function amend(state: TranscriptState, id: string, update: (block: Block) => Block): TranscriptState {
  const index = state.blocks.findIndex(block => block.id === id)
  if (index < 0) return state
  const blocks = [...state.blocks]
  blocks[index] = update(blocks[index]!)
  return { ...state, blocks }
}

function finishThinking(state: TranscriptState, now: number, interrupted = false): TranscriptState {
  if (!state.live.thinkingId) return state
  const durationMs = state.live.thinkingStartedAt === undefined ? undefined : Math.max(0, now - state.live.thinkingStartedAt)
  const next = amend(state, state.live.thinkingId, block => block.kind === 'thinking' ? { ...block, active: false, durationMs, interrupted } : block)
  return { ...next, lastThinking: state.live.thinking, live: { ...next.live, thinkingEndedAt: now } }
}

/** Ending a model response does not settle independently running tool calls. */
function finishResponse(state: TranscriptState, interrupted: boolean, now: number): TranscriptState {
  let next = state.live.thinkingId && state.live.thinkingEndedAt === undefined ? finishThinking(state, now, interrupted) : state
  const blocks = next.blocks.map(block => {
    if (block.kind === 'assistant' && block.streaming) return { ...block, streaming: false, interrupted }
    if (block.kind === 'thinking' && block.active) return { ...block, active: false, interrupted, durationMs: block.startedAt === undefined ? block.durationMs : Math.max(0, now - block.startedAt) }
    return block
  })
  return { ...next, blocks, live: { ...next.live, streaming: false } }
}

/** Settle the existing source, including partial text, when the host stops or fails.
 * Unconfirmed tools say interrupted; they are never fabricated as successes.
 */
export function settleTranscript(state: TranscriptState, outcome: ConversationRunOutcome = 'interrupted', now = Date.now()): TranscriptState {
  const next = finishResponse(state, outcome !== 'completed', now)
  return { ...next, running: [], blocks: next.blocks.map(block => block.kind === 'tool' && block.status === 'running' ? { ...block, status: 'interrupted' as const } : block) }
}

function addTool(state: TranscriptState, call: ToolCall): TranscriptState {
  if (isHiddenTool(call.name)) return state
  const id = `tool:${call.id}`, existing = state.blocks.find(block => block.id === id)
  const next = { ...state, calls: { ...state.calls, [call.id]: call } }
  if (existing?.kind === 'tool') return amend(next, id, block => block.kind === 'tool' ? { ...block, call } : block)
  return { ...next, blocks: [...next.blocks, { id, kind: 'tool', call, status: 'running' }], running: [...next.running, call] }
}

function applyResult(state: TranscriptState, result: ToolResult): TranscriptState {
  const call = state.calls[result.toolCallId] ?? { id: result.toolCallId, name: result.name, arguments: {} }
  if (isHiddenTool(call.name)) return state
  const next = addTool(state, call)
  const amended = amend(next, `tool:${call.id}`, block => block.kind === 'tool'
    ? { ...block, result, liveOutput: undefined, status: result.interruption || result.errorKind === 'abort' || result.data?.kind === 'command' && result.data.process?.state === 'aborted' ? 'interrupted' : toolResultFailed(result) ? 'failed' : 'completed' } : block)
  return { ...amended, running: amended.running.filter(item => item.id !== call.id), lastToolOutput: toolOutput(call, result) }
}

function canonicalTurn(state: TranscriptState, turn: AgentTurn): TranscriptState {
  if (turn.metadata?.internal) return state
  if (turn.role === 'user') {
    if (state.blocks.some(block => block.kind === 'user' && block.turnId === turn.id)) return state
    // Shell context was shown when the command ran; the message shows only what the user typed.
    return { ...state, blocks: [...state.blocks, { id: `user:${turn.id}`, kind: 'user', text: splitShellContext(turn.content).text, turnId: turn.id }] }
  }
  if (turn.role !== 'assistant') {
    let next = state
    for (const result of turn.toolResults ?? []) next = applyResult(next, result)
    return next
  }
  const existing = state.blocks.filter(block => (block.kind === 'assistant' || block.kind === 'thinking') && block.turnId === turn.id)
  const response = existing.length ? existing : state.blocks.filter(block => state.responseBlockIds.includes(block.id))
  let next = state
  const thinking = turn.metadata?.thinking
  const thoughtRows = response.filter((block): block is Extract<Block, { kind: 'thinking' }> => block.kind === 'thinking')
  const textRows = response.filter((block): block is Extract<Block, { kind: 'assistant' }> => block.kind === 'assistant')
  const lastTextRow = textRows.at(-1)
  for (const block of response) next = amend(next, block.id, item => item.kind === 'assistant' ? { ...item, turnId: turn.id, streaming: false, interrupted: item.id === lastTextRow?.id && Boolean(turn.metadata?.interrupted || item.interrupted) }
    : item.kind === 'thinking' ? { ...item, turnId: turn.id, active: false, interrupted: Boolean(turn.metadata?.interrupted || item.interrupted) } : item)
  // A non-streaming model turn and a recovered final chunk use the same source
  // representation. Exact streamed segments keep their identities and order.
  if (thinking?.content?.trim() && !thoughtRows.length) next = { ...next, blocks: [...next.blocks, { id: `thinking:${turn.id}`, kind: 'thinking', text: thinking.content, durationMs: thinking.durationMs, turnId: turn.id }] }
  else if (thoughtRows.length && thinking?.content !== undefined) {
    let offset = 0
    for (let index = 0; index < thoughtRows.length; index++) {
      const row = thoughtRows[index]!, end = index === thoughtRows.length - 1 ? thinking.content.length : Math.min(thinking.content.length, offset + row.text.length)
      const text = thinking.content.slice(offset, end)
      next = amend(next, row.id, block => block.kind === 'thinking' ? { ...block, text, durationMs: thoughtRows.length === 1 ? thinking.durationMs ?? block.durationMs : block.durationMs } : block)
      offset = end
    }
  }
  if (turn.content.trim() && !textRows.length) next = { ...next, blocks: [...next.blocks, { id: `assistant:${turn.id}`, kind: 'assistant', text: turn.content, continuation: false, turnId: turn.id, interrupted: Boolean(turn.metadata?.interrupted) }] }
  else if (textRows.length) {
    let offset = 0
    for (let index = 0; index < textRows.length; index++) {
      const row = textRows[index]!, end = index === textRows.length - 1 ? turn.content.length : Math.min(turn.content.length, offset + row.text.length)
      const text = turn.content.slice(offset, end)
      next = amend(next, row.id, block => block.kind === 'assistant' ? { ...block, text } : block)
      offset = end
    }
  }
  // Complete tool calls are authoritative, but execution rows start at tool:call.
  // There is no public kernel event carrying incremental tool output.
  const calls = { ...next.calls }
  for (const call of turn.toolCalls ?? []) if (!isHiddenTool(call.name)) calls[call.id] = call
  next = { ...next, calls }
  for (const result of turn.toolResults ?? []) next = applyResult(next, result)
  return { ...next, responseBlockIds: [] }
}

export function reduceAgentEvent(state: TranscriptState, event: AgentEventType, now = Date.now()): TranscriptState {
  switch (event.type) {
    case 'stream:start': {
      const next = finishResponse(state, true, now)
      return { ...next, responseBlockIds: [], live: { ...emptyLive(), streaming: true } }
    }
    case 'stream:thinking_delta': {
      if (!event.text) return state
      let next = state
      let { live } = next
      // A provider may alternate reasoning and answer segments. Preserve that
      // order instead of moving all reasoning above already displayed prose.
      if (live.textId) {
        next = amend(next, live.textId, block => block.kind === 'assistant' ? { ...block, streaming: false } : block)
        live = { ...next.live, textId: undefined, text: '', flushed: true, thinkingId: undefined, thinking: '', thinkingStartedAt: undefined, thinkingEndedAt: undefined }
      }
      const text = live.thinking + event.text
      if (live.thinkingId && live.thinkingEndedAt === undefined) next = amend(next, live.thinkingId, block => block.kind === 'thinking' ? { ...block, text } : block)
      else {
        next = appendBlock(next, { kind: 'thinking', text: event.text, active: true, startedAt: now })
        const id = next.blocks.at(-1)!.id
        live = { ...live, thinkingId: id, thinking: '', thinkingStartedAt: now, thinkingEndedAt: undefined }
        next = { ...next, responseBlockIds: [...next.responseBlockIds, id] }
      }
      return { ...next, live: { ...live, streaming: true, thinking: text } }
    }
    case 'stream:delta': {
      if (!event.text) return state
      let next = state.live.thinkingId && state.live.thinkingEndedAt === undefined ? finishThinking(state, now) : state
      const text = next.live.text + event.text
      if (next.live.textId) next = amend(next, next.live.textId, block => block.kind === 'assistant' ? { ...block, text, streaming: true } : block)
      else {
        const previous = next.blocks.at(-1)
        next = appendBlock(next, { kind: 'assistant', text, continuation: next.live.flushed && previous?.kind === 'assistant', streaming: true })
        const id = next.blocks.at(-1)!.id
        next = { ...next, responseBlockIds: [...next.responseBlockIds, id], live: { ...next.live, textId: id } }
      }
      return { ...next, live: { ...next.live, streaming: true, text } }
    }
    case 'stream:end':
      return finishResponse(state, Boolean(event.interrupted), now)
    case 'turn:start':
      return event.turn.role === 'user' ? canonicalTurn(state, event.turn) : state
    case 'turn:complete':
      return canonicalTurn(state, event.turn)
    case 'tool:call':
      return addTool(state.live.streaming ? finishResponse(state, false, now) : state, event.toolCall)
    case 'tool:result':
      return applyResult(state, event.toolResult)
    case 'runtime-task:updated': {
      const livePreview = typeof event.task.metadata?.livePreview === 'string'
        ? event.task.metadata.livePreview
        : ''
      if (event.task.kind !== 'shell' || !livePreview) return state
      const isRunningShellBlock = (block: Block): block is Extract<Block, { kind: 'tool' }> =>
        block.kind === 'tool'
        && block.status === 'running'
        && block.call.name === 'run_command'
      const taskToolCallId = typeof event.task.metadata?.toolCallId === 'string' && event.task.metadata.toolCallId
        ? event.task.metadata.toolCallId
        : undefined
      const taskId = typeof event.task.metadata?.taskId === 'string' && event.task.metadata.taskId
        ? event.task.metadata.taskId
        : event.task.id
      const runningShells = [...state.blocks].reverse().filter(isRunningShellBlock)
      const targetBlock =
        (taskToolCallId ? runningShells.find(block => block.call.id === taskToolCallId) : undefined)
        ?? (taskId ? runningShells.find(block => block.call.id === taskId) : undefined)
        ?? (!taskToolCallId
          ? runningShells.find(block => !event.task.command || block.call.arguments?.command === event.task.command)
          : undefined)
      if (!targetBlock || targetBlock.liveOutput === livePreview) return state
      return amend(state, targetBlock.id, block => block.kind === 'tool' ? { ...block, liveOutput: livePreview } : block)
    }
    case 'run:state': {
      const next = { ...state, runState: event.state }
      return event.state.phase === 'completed' ? settleTranscript(next, 'completed', now) : next
    }
    case 'error':
      return appendBlock(settleTranscript(state, 'failed', now), { kind: 'notice', tone: 'error', text: event.error })
    case 'notification':
      return appendBlock(state, { kind: 'notice', tone: event.level, text: event.message })
    default:
      return state
  }
}

/** Restored calls are inserted in call order before any of their result turns. */
export function shellBlock(result: ShellResult): DistributiveOmit<Block, 'id'> {
  const command = result.command.replace(/\s+/g, ' ')
  return {
    kind: 'detail',
    title: result.exitCode === null ? t('shell.killed', { command }) : t('shell.title', { command, code: result.exitCode }),
    text: result.output.replace(/\n+$/, '') || t('shell.empty'),
  }
}

export function blocksFromTurns(turns: readonly AgentTurn[]): TranscriptState {
  let state = createTranscript()
  for (const turn of turns) {
    if (turn.metadata?.internal) continue
    if (turn.role === 'user') for (const result of splitShellContext(turn.content).results) state = appendBlock(state, shellBlock(result))
    state = canonicalTurn(state, turn)
    if (turn.role === 'assistant') for (const call of turn.toolCalls ?? []) state = addTool(state, call)
  }
  return settleTranscript(state, 'interrupted')
}
