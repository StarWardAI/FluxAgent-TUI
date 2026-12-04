import { composeRuntimeProfileSystemPrompt } from '@fluxos/agent-runtime/runtime/agentRuntime'
import type { ApprovalPolicy, CapabilityProfile, NativeReasoningConfig, ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { ModelPreset } from '@fluxos/contracts/modelConfigTypes'
import {
  DEFAULT_MAX_TOKENS,
  createApiConfigProfile,
  getActiveApiConfigProfile,
  getApiConfigProfiles,
  saveApiConfigProfile,
  saveConfig,
  switchActiveApiConfig,
  type FluxAgentConfig,
} from '@fluxos/models/config'
import { discoverModelPresets, type ModelDiscoveryResult } from '@fluxos/models/modelDiscovery'
import { normalizeNativeReasoningConfig } from '@fluxos/models/modelRegistry'
import { inferProviderFromBaseUrl } from '@fluxos/models/normalizeBaseUrl'
import { loadProfile } from '@fluxos/models/profile'
import type { ConversationSession } from './conversationSession'
import type { HostEvent, HostStatus, ModelChoices, ModelConnectionInput } from './hostTypes'

export function isModelConfigured(config: FluxAgentConfig): boolean {
  return Boolean(config.apiKey && config.baseUrl && config.model)
}

export function computeHostStatus(
  session: ConversationSession,
  configuration: FluxAgentConfig,
  reasoningOverride?: NativeReasoningConfig,
): HostStatus {
  const engine = session.engine
  const runtime = session.runtime
  const activeModel = runtime.stateProvider.getActiveModel()
  const activeConfig = runtime.stateProvider.getActiveConfig()
  const effectiveProvider = activeConfig?.provider === 'custom'
    ? inferProviderFromBaseUrl(activeConfig.baseUrl, 'custom')
    : activeConfig?.provider
  const reasoning = (activeConfig ? normalizeNativeReasoningConfig(
    activeConfig.defaultModel, activeConfig.reasoning, effectiveProvider, activeConfig.modelCapabilities,
  ) : undefined) ?? reasoningOverride
  const usage = engine.getContextUsage()
  return {
    model: activeModel?.id ?? configuration.model,
    provider: activeModel?.provider ?? configuration.provider,
    mode: engine.getMode(),
    approvalPolicy: engine.getApprovalPolicy(),
    capabilityProfile: runtime.toolExecutor.getCapabilityProfile(),
    ...(reasoning ? { reasoning } : {}),
    busy: session.isBusy(),
    contextTokens: usage.input ?? usage.total ?? 0,
    contextWindow: activeModel?.contextWindow ?? configuration.contextWindow,
    git: engine.getGitState(),
  }
}

export function resolveNextCapabilityForApproval(
  configuration: FluxAgentConfig,
  policy: ApprovalPolicy,
): CapabilityProfile {
  return policy === 'full'
    ? 'danger-full-access'
    : configuration.approvalPolicy === 'full' && configuration.capabilityProfile === 'danger-full-access'
      ? 'workspace-write'
      : (configuration.capabilityProfile ?? 'workspace-write')
}

export function applySessionRuntimeOverrides(
  session: ConversationSession,
  systemPromptOverride?: string,
  allowedToolsOverride?: readonly string[],
  disallowedToolsOverride?: readonly string[],
): void {
  const surfacePrompt = [
    'You are running in the FluxAgent terminal client.',
    'Your replies are rendered as Markdown in a monospace terminal that may be narrow.',
    'Prefer short paragraphs, lists and fenced code blocks. Avoid HTML, wide tables and decorative formatting.',
  ].join(' ')
  if (systemPromptOverride !== undefined) {
    const combined = [surfacePrompt, systemPromptOverride].filter(Boolean).join('\n\n')
    session.engine.updateRuntimeConfiguration({ profileSystemPrompt: composeRuntimeProfileSystemPrompt(loadProfile(), combined) })
  }
  if (allowedToolsOverride !== undefined || disallowedToolsOverride !== undefined) {
    const disallowedSet = new Set(disallowedToolsOverride ?? [])
    if (allowedToolsOverride !== undefined) {
      session.engine.setAllowedTools(allowedToolsOverride.filter(name => !disallowedSet.has(name)))
    }
    if (disallowedToolsOverride !== undefined) {
      session.engine.setDisabledTools([...new Set([...session.engine.getDisabledTools(), ...disallowedToolsOverride])])
    }
  }
}

export async function modelChoices(
  configuration: FluxAgentConfig,
  session: ConversationSession | undefined,
): Promise<ModelChoices> {
  const discovery = await discoverModelPresets(configuration)
  if (!discovery.stale) {
    const apiModels = discovery.models.filter(item => item.availability === 'api')
    session?.engine.setAvailableModelPresets(apiModels.length > 0 ? apiModels : undefined)
  }
  const active = configuration.activeApiConfigId
  return {
    models: discovery.models.filter(model => model.model?.trim()),
    connections: getApiConfigProfiles(configuration).map(profile => ({
      id: profile.id,
      name: profile.name,
      model: profile.model,
      active: profile.id === active,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      contextWindow: profile.contextWindow,
      maxTokens: profile.maxTokens,
      maxOutputTokens: profile.maxOutputTokens,
      capabilities: profile.modelCapabilities,
      reasoning: profile.reasoning,
    })),
    ...(discovery.error ? { error: discovery.error } : {}),
  }
}

export function selectModel(
  configuration: FluxAgentConfig,
  model: string,
  preset?: ModelPreset,
): FluxAgentConfig {
  const active = getActiveApiConfigProfile(configuration)
  if (!active) throw new Error('No model connection is configured')
  const profile = createApiConfigProfile({
    ...active,
    model,
    ...(preset ? {
      contextWindow: preset.contextWindow,
      maxTokens: preset.maxTokens,
      maxOutputTokens: preset.maxOutputTokens,
      modelCapabilities: {
        ...preset.capabilities,
        ...(active.modelCapabilities?.supportedEndpoints?.length ? { supportedEndpoints: [...active.modelCapabilities.supportedEndpoints] } : {}),
      },
      modelMetadataSources: preset.metadataSources,
      reasoning: preset.reasoning,
    } : {}),
  })
  return saveApiConfigProfile(configuration, profile)
}

export function switchConnection(configuration: FluxAgentConfig, id: string): FluxAgentConfig {
  return switchActiveApiConfig(configuration, id)
}

export function buildReasoningEffortConfig(
  configuration: FluxAgentConfig,
  effort: ReasoningEffort | 'off',
): { nextReasoning: NativeReasoningConfig; nextConfig: FluxAgentConfig } {
  const nextReasoning: NativeReasoningConfig = effort === 'off' || effort === 'none'
    ? { enabled: false, effort: 'none' }
    : { enabled: true, effort }
  const active = getActiveApiConfigProfile(configuration)
  if (active) {
    const modelCapabilities = nextReasoning.enabled && active.modelCapabilities?.reasoning === undefined
      ? { ...active.modelCapabilities, reasoning: true }
      : active.modelCapabilities
    const updated = createApiConfigProfile({ ...active, modelCapabilities, reasoning: nextReasoning })
    return {
      nextReasoning: updated.reasoning ?? nextReasoning,
      nextConfig: saveApiConfigProfile({ ...configuration, modelCapabilities, reasoning: nextReasoning }, updated),
    }
  }
  const modelCapabilities = nextReasoning.enabled && configuration.modelCapabilities?.reasoning === undefined
    ? { ...configuration.modelCapabilities, reasoning: true }
    : configuration.modelCapabilities
  return {
    nextReasoning,
    nextConfig: { ...configuration, modelCapabilities, reasoning: nextReasoning },
  }
}

export async function discoverModels(
  configuration: FluxAgentConfig,
  input: ModelConnectionInput,
): Promise<ModelDiscoveryResult> {
  const draft = saveApiConfigProfile(configuration, createApiConfigProfile({ ...input, model: input.model ?? '' }))
  return discoverModelPresets(draft, { force: true })
}

export function saveModelConnection(
  configuration: FluxAgentConfig,
  input: ModelConnectionInput & { model: string },
  preset?: {
    contextWindow?: number
    maxTokens?: number
    maxOutputTokens?: number
    capabilities?: FluxAgentConfig['modelCapabilities']
  },
): FluxAgentConfig {
  const profile = createApiConfigProfile({
    ...input,
    contextWindow: preset?.contextWindow,
    maxTokens: preset?.maxTokens,
    maxOutputTokens: preset?.maxOutputTokens,
    modelCapabilities: preset?.capabilities,
  })
  const firstConnection = !configuration.apiConfigs?.length
  const next = saveApiConfigProfile(configuration, profile)
  return saveConfig(firstConnection
    ? { ...next, approvalPolicy: 'ask', capabilityProfile: 'workspace-write' }
    : next)
}

export function reconcileConfiguredModelInBackground(deps: {
  snapshot: FluxAgentConfig
  canApply: () => boolean
  getConfiguration: () => FluxAgentConfig
  getSession: () => ConversationSession
  commitConfiguration: (next: FluxAgentConfig) => void
}): void {
  void discoverModelPresets(deps.snapshot)
    .then(discovery => {
      if (!deps.canApply()) return
      const session = deps.getSession()
      const apiModels = discovery.models.filter(item => item.availability === 'api')
      if (!discovery.stale && apiModels.length > 0) {
        session.engine.setAvailableModelPresets(apiModels)
      }
      const matched = apiModels.find(item => item.model.trim().toLowerCase() === deps.snapshot.model.trim().toLowerCase())
      if (!matched) return
      const currentConfig = deps.getConfiguration()
      const active = getActiveApiConfigProfile(currentConfig)
      if (!active) return
      const shouldAdoptPresetMaxTokens = active.maxTokens <= 0
        || active.maxTokens === 16_384
        || active.maxTokens >= DEFAULT_MAX_TOKENS
        || (matched.maxOutputTokens !== undefined && active.maxTokens > matched.maxOutputTokens)
      const profile = createApiConfigProfile({
        ...active,
        contextWindow: matched.contextWindow,
        maxTokens: shouldAdoptPresetMaxTokens ? matched.maxTokens : active.maxTokens,
        maxOutputTokens: matched.maxOutputTokens,
        modelCapabilities: {
          ...active.modelCapabilities,
          ...matched.capabilities,
          ...(active.modelCapabilities?.supportedEndpoints?.length
            ? { supportedEndpoints: [...active.modelCapabilities.supportedEndpoints] }
            : {}),
          ...(active.modelCapabilities?.reasoning === true && matched.capabilities?.reasoning === undefined
            ? { reasoning: true }
            : {}),
        },
        modelMetadataSources: matched.metadataSources,
        reasoning: active.reasoning ?? matched.reasoning,
      })
      deps.commitConfiguration(saveApiConfigProfile(currentConfig, profile))
    })
    .catch(() => undefined)
}

export function readDetailedTokenUsage(session: ConversationSession): {
  input: number
  output: number
  cached: number
  reasoning: number
  cacheHitRate: number
  turns: number
} {
  const engine = session.engine as unknown as {
    getDetailedTokenUsage?: () => { input: number; output: number; cached: number; reasoning: number; cacheHitRate: number; turns: number }
  }
  if (typeof engine.getDetailedTokenUsage === 'function') return engine.getDetailedTokenUsage()
  return { ...session.engine.getTokenUsage(), cached: 0, reasoning: 0, cacheHitRate: 0, turns: 0 }
}

export function compactSessionContext(deps: {
  session: ConversationSession
  isCurrentSession: () => boolean
  status: () => HostStatus
  emit: (event: HostEvent) => void
  onFinally: (running: Promise<void>) => void
}): Promise<void> {
  const { session } = deps
  session.cancelIdleMaintenance()
  const { contextTokens: before, contextWindow: window } = deps.status()
  const segments = session.engine.getContextSegments().length
  deps.emit({ type: 'compaction', status: 'started', before, window })
  const running = session.engine.compactContext().then(() => {
    if (!deps.isCurrentSession()) return
    session.conversations.persist(true)
    const status = session.engine.getContextCompactionState()?.phase === 'interrupted' ? 'interrupted'
      : session.engine.getContextSegments().length === segments ? 'unchanged' : 'completed'
    deps.emit({ type: 'compaction', status, before, after: deps.status().contextTokens, window })
  }, error => {
    if (!deps.isCurrentSession()) return
    deps.emit({ type: 'compaction', status: 'failed', before, window, error: error instanceof Error ? error.message : String(error) })
  }).finally(() => deps.onFinally(running))
  return running
}
