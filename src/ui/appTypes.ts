import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { AgentAttachment, AgentRunPhase, ApprovalPolicy } from '@fluxos/contracts/agentTypes'
import type { HostEvent, SubmitOptions, TaskItem, TerminalHost } from '../host/terminalHost'
import { t, type MessageKey } from '../i18n'
import { sanitizeText, truncateAnsi, type TerminalFrame } from '../terminal/index.js'
import type { EditorState } from './editorModel.js'
import type { ActivityPhase } from './motion.js'
import type { SelectableRow } from './selection.js'
import { theme } from './theme.js'
import type { Block } from './transcript.js'
import type { initialVim } from './vim.js'

export type StartupAction = 'new' | 'continue' | 'resume'
export type Tone = Extract<Block, { kind: 'notice' }>['tone']
export type FormKind = 'setup' | 'resume' | 'model' | 'bashes' | 'rewind' | 'effort' | 'diff' | 'subagents'

export interface PendingRequest {
  requestId: string
  question: string
  options: string[]
  reason?: string
  command?: string
  path?: string
  toolName?: string
  queuedCount?: number
}

export interface RequestState {
  value: PendingRequest
  selected: number
  mode: 'select' | 'deny' | 'answer'
  editor: EditorState
  scroll: number
}

export interface SubagentView {
  label: string
  turn: number
  activity: string
  startedAt: number
  endedAt?: number
  done: boolean
  ok: boolean
}

export interface StashedDraft {
  editor: EditorState
  images: Map<string, AgentAttachment>
  pastedSnippets: Map<string, string>
  vim: ReturnType<typeof initialVim>
  submitOptions?: SubmitOptions
}

export interface HistorySearchState {
  editor: EditorState
  matches: string[]
  selected: number
  scroll: number
}

export interface ApprovalBodyLayout {
  offsetInCard: number
  screenTop: number
  height: number
  rows: SelectableRow[]
}

export type PendingViewportAction =
  | {
      kind: 'disclosure'
      blockId: string
      action: 'expand' | 'collapse'
      source: 'keyboard' | 'pointer'
      headerScreenRow: number
      wasHeaderVisible: boolean
    }
  | {
      kind: 'reveal'
      blockId: string
    }

export interface ActiveEditorRef {
  get: () => EditorState | null
  set: (next: EditorState) => void
  masked: boolean
  isMainComposer: boolean
}

export interface RemediationState {
  context: 'turn'
  configSig: string
}

export interface TurnRecoveryState {
  selected: number
  error: string
}

export interface TerminalAppOptions {
  host: TerminalHost
  startup: StartupAction
  resumeSessionId?: string
  initialPrompt?: string
  version?: string
  columns: number
  rows: number
  onFrame: (frame: TerminalFrame, approvalSignature?: string) => boolean | void
  onExit: () => void
  onInvalidate?: () => void
  onOsc52?: (sequence: string) => void
  onExternalEditor?: (initialDraft: string) => Promise<string | null>
}

const RUN_PHASE_LABEL: Partial<Record<AgentRunPhase, MessageKey>> = {
  thinking: 'run.thinking',
  compacting: 'compact.running',
  tool_running: 'run.tool',
  awaiting_approval: 'run.waiting',
  awaiting_input: 'run.waiting',
  paused: 'run.paused',
  aborting: 'run.stopping',
}

export const TASK_MARKS = {
  completed: '✓',
  in_progress: '■',
  failed: '✗',
  pending: '☐',
} satisfies Record<TaskItem['status'], string>

export const PERMISSION_KEYS = {
  'allow-once': 'approval.allowOnce',
  'allow-run': 'approval.allowRun',
  'allow-session': 'approval.allowSession',
  deny: 'approval.deny',
} as const

export const POLICIES: Record<string, ApprovalPolicy> = { ask: 'ask', agent: 'agent', full: 'full' }

export const DIRECT_COMMAND_NAMES = new Set([
  'new', 'clear', 'resume', 'rename',
  'plan', 'vibe', 'model', 'setup', 'retry', 'effort', 'permissions', 'context', 'compact', 'diff', 'copy',
  'export', 'editor', 'todos', 'bashes', 'subagents', 'memory', 'init', 'mcp', 'cost', 'doctor', 'status',
  'rewind', 'vim', 'statusline', 'motion', 'transcript', 'help', 'exit', 'quit',
])

export const ACTIVE_BACKGROUND = new Set(['starting', 'running', 'stopping'])
export const FILE_REFRESH_MS = 10_000
export const DOUBLE_ESCAPE_MS = 600
export const STATUS_REFRESH_MS = 10_000

export const isPermission = (request: PendingRequest): boolean =>
  request.options.includes('allow-once') && request.options.includes('deny')

export const clean = (text: string): string => sanitizeText(text)

export const policyLabel = (policy: ApprovalPolicy): string =>
  t(policy === 'full' ? 'identity.approval.full' : policy === 'agent' ? 'identity.approval.agent' : 'identity.approval.ask')

export function todoLine(item: TaskItem, width: number): string {
  const indent = '  '.repeat(Math.min(item.depth, 4))
  const title = clean(item.title).replace(/\s+/g, ' ')
  const raw = (icon: string) => truncateAnsi(`  ${indent}${icon} ${title}`, width, '…')
  if (item.status === 'completed') return theme.muted(raw(TASK_MARKS.completed))
  if (item.status === 'in_progress') return theme.brand(raw(TASK_MARKS.in_progress))
  if (item.status === 'failed') return theme.error(raw(TASK_MARKS.failed))
  return raw(TASK_MARKS.pending)
}

export function mapActivityPhase(key: MessageKey, compacting: boolean, shell: boolean): ActivityPhase {
  if (compacting) return 'compacting'
  if (shell) return 'tool'
  switch (key) {
    case 'run.preparing':
    case 'run.awaitModel':
      return 'requesting'
    case 'run.thinking':
      return 'thinking'
    case 'run.answering':
      return 'responding'
    case 'run.tool':
      return 'tool'
    case 'run.waiting':
      return 'waiting'
    case 'run.paused':
      return 'paused'
    case 'run.stopping':
      return 'stopping'
    default:
      return 'responding'
  }
}

export function resolveAgentActivityLabel(current: MessageKey, agent: AgentEventType): MessageKey {
  if (agent.type === 'run:state') return RUN_PHASE_LABEL[agent.state.phase] ?? current
  if (agent.type === 'stream:start') return current === 'run.preparing' ? 'run.awaitModel' : current
  if (agent.type === 'stream:thinking_delta') return 'run.thinking'
  if (agent.type === 'stream:delta') return 'run.answering'
  if (agent.type === 'tool:call') return 'run.tool'
  return current
}

export function applySubagentProgressEvent(
  subagents: Map<string, SubagentView>,
  agent: AgentEventType,
  now: number,
): void {
  if (agent.type === 'subagent:start') {
    subagents.set(agent.agentId, {
      label: agent.label || agent.agentType,
      turn: 0,
      activity: agent.objective,
      startedAt: now,
      done: false,
      ok: true,
    })
  } else if (agent.type === 'subagent:progress') {
    const view = subagents.get(agent.agentId)
    if (!view) return
    if (agent.event.type === 'turn_start') view.turn = agent.event.turn
    else if (agent.event.type === 'tool_call') view.activity = agent.event.tool
    else if (agent.event.type === 'tool_result') view.activity = agent.event.summary || agent.event.tool
    else if (agent.event.type === 'error') view.activity = agent.event.message
  } else if (agent.type === 'subagent:end') {
    const view = subagents.get(agent.agentId)
    if (view) { view.done = true; view.ok = agent.ok; view.endedAt = now }
  }
}

export function formatCompactionNotice(
  event: Extract<HostEvent, { type: 'compaction' }>,
): { tone: Tone; text: string } {
  const percent = (tokens?: number) => event.window && tokens ? Math.min(100, Math.round((tokens / event.window) * 100)) : null
  const before = percent(event.before)
  const after = percent(event.after)
  if (event.status === 'completed') {
    return {
      tone: 'success',
      text: before !== null && after !== null && after < before ? t('compact.done', { before, after }) : t('compact.doneUnknown'),
    }
  }
  if (event.status === 'unchanged') return { tone: 'info', text: t('compact.unchanged') }
  if (event.status === 'interrupted') return { tone: 'warning', text: t('compact.interrupted') }
  return { tone: 'error', text: t('compact.failed', { message: event.error ?? '' }) }
}
