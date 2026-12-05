import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { SubAgentModelTier } from '@fluxos/agent-runtime/subAgentRegistry'
import type {
  AgentAttachment,
  AgentMode,
  AgentTurn,
  ApprovalPolicy,
  CapabilityProfile,
  NativeReasoningConfig,
  TaskStatus,
} from '@fluxos/contracts/agentTypes'
import type { GitIntegrationState } from '@fluxos/contracts/gitTypes'
import type {
  ConfiguredHookSummary,
  HookSecurityWarning,
  ProjectExecutionTrustBundle,
} from '@fluxos/contracts/hookTypes'
import type { ModelPreset } from '@fluxos/contracts/modelConfigTypes'
import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { SandboxConfig, SandboxRuntimeStatus } from '@fluxos/contracts/sandboxTypes'
import type { SubAgentHandoffReceipt } from '@fluxos/contracts/subAgentTypes'
import type { ConversationMeta } from '@fluxos/conversations/conversations/types'
import type { UntrustedMcpServer } from '@fluxos/extensions/mcp/settings'
import type { FluxAgentConfig, FluxAgentProvider } from '@fluxos/models/config'
import type { RunSettlement } from './conversationSession'
import type { ShellResult } from './shellContext'

export type HostEvent =
  | { type: 'agent'; event: AgentEventType }
  | { type: 'conversation'; reason: 'new' | 'switched' | 'rewound'; conversationId: string; title?: string; turns: AgentTurn[] }
  | { type: 'run'; status: 'started' | 'settled'; settlement?: RunSettlement }
  | { type: 'input'; status: 'steering'; text: string }
  | { type: 'queue'; count: number; latest?: string }
  | { type: 'persistence'; error: string | null }
  | { type: 'config' }
  | { type: 'compaction'; status: 'started' | 'completed' | 'unchanged' | 'interrupted' | 'failed'; before?: number; after?: number; window?: number; error?: string }

export type SubmitResult = 'started' | 'steering' | 'queued'

/** Detects whether an `ask:user` prompt is a tool/action permission confirmation. */
export function isPermissionRequest(request: { options?: readonly string[] }): boolean {
  return Boolean(request.options?.includes('allow-once') && request.options?.includes('deny'))
}

export type RewindMode = 'both' | 'conversation' | 'code'

export interface TurnDiffStats {
  filesChanged: string[]
  insertions: number
  deletions: number
  restorableFiles: number
  unrestorableFiles: number
}

export interface RewindExecutionResult {
  mode: RewindMode
  prompt?: string
  restoredFiles: string[]
  skippedFiles: string[]
}

export interface TaskItem {
  id: string
  title: string
  status: TaskStatus
  depth: number
}

export interface ModelConnectionChoice {
  id: string
  name: string
  model: string
  active: boolean
  provider?: FluxAgentProvider
  baseUrl?: string
  contextWindow?: number
  maxTokens?: number
  maxOutputTokens?: number
  capabilities?: FluxAgentConfig['modelCapabilities']
  reasoning?: NativeReasoningConfig
}

export interface ModelChoices {
  models: ModelPreset[]
  connections: ModelConnectionChoice[]
  error?: string
}

export const SUBAGENT_MODEL_SLOTS = [
  'fast',
  'balanced',
  'deep',
  'explorer',
  'reviewer',
  'verifier',
  'worker',
] as const

export type SubAgentModelSlot = (typeof SUBAGENT_MODEL_SLOTS)[number] | (string & {})

export interface SubAgentSlotDescriptor {
  slot: SubAgentModelSlot
  kind: 'tier' | 'role'
  defaultTier: SubAgentModelTier
  configuredModel?: string
  effectiveModel: string
  inherited: boolean
}

export interface SubAgentRoutingState {
  mainModel: string
  subAgentModels: Record<string, string>
  slots: SubAgentSlotDescriptor[]
  models: ModelPreset[]
  error?: string
}

export interface SubAgentInspectSummary {
  id: string
  agentId?: string
  name?: string
  roleId: string
  label: string
  objective: string
  status: RuntimeTask['status']
  model?: string
  turns: number
  startedAt: number
  endedAt?: number
  elapsedMs: number
  worktreeBranch?: string
  lastActivity?: string
  summaryPreview?: string
  error?: string
  receipt?: SubAgentHandoffReceipt
  canFollowup: boolean
  canStop: boolean
  canClose?: boolean
}

export interface SubAgentTranscriptEntry {
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'status' | 'error'
  text: string
  timestamp?: number
}

export interface SubAgentInspectDetail extends SubAgentInspectSummary {
  finalText?: string
  transcript: SubAgentTranscriptEntry[]
}

export interface ConversationSummary extends ConversationMeta {
  sizeBytes?: number
  contextTokens?: number
  contextEstimated?: boolean
  contextWindow?: number
  toolCount?: number
  topicHint?: string
  lastPreview?: string
  gitBranch?: string
}

export interface SubmitOptions {
  /** Skill emphasized for this turn (by id). */
  skill?: string
  images?: readonly AgentAttachment[]
  imageLabels?: readonly string[]
  shellResults?: readonly ShellResult[]
}

export interface QueuedDraft {
  text: string
  options: SubmitOptions
}

export interface PendingPrompt {
  text: string
  attachments: AgentAttachment[]
  skill?: { id: string; name: string }
  draft: QueuedDraft
}

export type ClipboardContent =
  | { readonly kind: 'files'; readonly paths: string[] }
  | { readonly kind: 'image'; readonly attachment: AgentAttachment }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'empty' }

export interface TerminalHostOptions {
  workspacePath: string
  dataRoot?: string
  connectMcp?: boolean
  idleMaintenanceDelayMs?: number
  /** Writes the clipboard image as PNG to `target`; resolves false when the clipboard holds no image. */
  readClipboardImage?: (target: string) => Promise<boolean>
  /** Reads copied file paths from the system clipboard; resolves [] when none. */
  readClipboardPaths?: () => Promise<string[]>
  /** Reads UTF-8 text from the system clipboard; resolves '' when none. */
  readClipboardText?: () => Promise<string>
  /** Copies UTF-8 text to the system clipboard; resolves false when unavailable. */
  writeClipboardText?: (text: string) => Promise<boolean>
}

export interface RetryableTurnInfo {
  conversationId: string
  prompt: string
  options: SubmitOptions
  error: string
  at: number
}

export interface SkillCommand {
  id: string
  name: string
  command: string
  description: string
}

export interface MemoryFile {
  label: string
  source: string
  items: number
  sizeBytes?: number
}

export interface ProjectMcpTrust {
  untrusted: UntrustedMcpServer[]
  digest: string | null
  errors: string[]
  hasHooks?: boolean
  hookRuleCount?: number
  hasExecPolicy?: boolean
  execPolicyRuleCount?: number
  sources?: string[]
}

export interface TerminalSandboxState {
  config: SandboxConfig
  status: SandboxRuntimeStatus
  capabilityProfile: CapabilityProfile
}

export interface TerminalHooksState {
  hooks: ConfiguredHookSummary[]
  warnings: HookSecurityWarning[]
  bundle: ProjectExecutionTrustBundle
  workspaceTrusted: boolean
  storedDigest: string | null
}

export interface TrustProjectExecutionResult {
  digest: string
  mcpServers: string[]
  hookRuleCount: number
  execPolicyRuleCount: number
}

export interface McpServerStatus {
  name: string
  status: 'connecting' | 'connected' | 'error' | 'closed'
  tools: number
  transport?: string
  endpoint?: string
  error?: string
}

export interface ModelConnectionInput {
  provider: FluxAgentProvider
  baseUrl: string
  apiKey: string
  model?: string
}

export interface HostStatus {
  model: string
  provider: string
  mode: AgentMode
  approvalPolicy: ApprovalPolicy
  capabilityProfile: CapabilityProfile
  /** Current advertised model controls; absent when the model declares none. */
  reasoning?: NativeReasoningConfig
  busy: boolean
  contextTokens: number
  contextWindow: number
  git: GitIntegrationState
}
