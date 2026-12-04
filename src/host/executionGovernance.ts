import { join } from 'node:path'
import type { HookSecurityWarning } from '@fluxos/contracts/hookTypes'
import {
  DEFAULT_SANDBOX_CONFIG,
  normalizeDomainPattern,
  normalizeSandboxConfig,
  type SandboxConfig,
  type SandboxNetworkMode,
  type SandboxRuntimeStatus,
} from '@fluxos/contracts/sandboxTypes'
import { ConversationRepositoryV2 } from '@fluxos/conversations/conversations/conversationRepositoryV2'
import type { HookEngine } from '@fluxos/extensions/hooks/hookEngine'
import {
  computeProjectExecutionTrustDigest,
  isProjectExecutionTrusted,
  loadMcpSettings,
} from '@fluxos/extensions/mcp/settings'
import { saveConfig, type FluxAgentConfig } from '@fluxos/models/config'
import { configureActiveProfilePaths } from '@fluxos/platform/profilePaths'
import {
  InstallationProfileRegistry,
  ProfileArchiveImporter,
  ProfileLifecycleCoordinator,
  WorkspaceBindingService,
  type ProfileContext,
  type WorkspaceBindingRecord,
} from '@fluxos/profiles'
import type { ConversationSession } from './conversationSession'
import type {
  McpServerStatus,
  ProjectMcpTrust,
  TerminalHooksState,
  TerminalSandboxState,
  TrustProjectExecutionResult,
} from './hostTypes'

export async function bootstrapHostProfileAndBinding(
  workspacePath: string,
  dataRoot: string,
  sole: boolean,
): Promise<{
  profile: ProfileContext
  bindings: WorkspaceBindingService
  binding: WorkspaceBindingRecord
  overlayRoot: string
}> {
  const registry = new InstallationProfileRegistry(dataRoot, { deviceRoot: join(dataRoot, 'device') })
  registry.initialize()
  if (sole) {
    await new ProfileArchiveImporter({ registry }).recoverTransactions()
    new ProfileLifecycleCoordinator({ registry }).recoverTransactions()
  }
  const context = registry.activeContext()
  if (sole) new ConversationRepositoryV2(context.storage.conversationsV2Root).recoverInterruptedConversations()
  registry.setState(context.profile.id, 'ready')
  const profile = registry.activeContext()
  configureActiveProfilePaths({
    configRoot: profile.storage.configRoot,
    conversationsRoot: profile.storage.conversationsRoot,
    userSkillsRoot: profile.storage.userSkillsRoot,
    globalMcpSettingsPath: profile.storage.settingsPath,
  })
  const bindings = new WorkspaceBindingService(profile.storage)
  const binding = bindings.ensureBound(workspacePath)
  return { profile, bindings, binding, overlayRoot: bindings.overlayRoot(binding.id) }
}

export interface ExecutionGovernanceContext {
  readonly workspacePath: string
  readonly binding: WorkspaceBindingRecord
  readonly bindings: WorkspaceBindingService
  readonly connectMcp: boolean
  getSession(): ConversationSession | undefined
  getConfiguration(): FluxAgentConfig
  getEffectiveConfig(): FluxAgentConfig
  setConfiguration(next: FluxAgentConfig): void
  emitConfig(): void
}

function resolveHookEngine(session: ConversationSession | undefined): HookEngine | null {
  if (!session) return null
  const runtimeWithHooks = session.runtime as typeof session.runtime & { hookEngine?: HookEngine | null }
  if (runtimeWithHooks.hookEngine) return runtimeWithHooks.hookEngine
  const engineWithHooks = session.engine as unknown as {
    getHookEngine?: () => HookEngine | null
    hookEngine?: HookEngine | null
  }
  return engineWithHooks.getHookEngine?.() ?? engineWithHooks.hookEngine ?? null
}

export class ExecutionGovernance {
  private lastSyncedTrustDigest: string | null | undefined = undefined

  constructor(private readonly ctx: ExecutionGovernanceContext) {}

  resetSyncedTrustDigest(): void {
    this.lastSyncedTrustDigest = undefined
  }

  storedProjectExecutionTrustDigest(): string | null {
    return this.ctx.bindings.get(this.ctx.binding.id)?.projectSettingsTrust?.digest ?? null
  }

  trustedProjectMcpDigest(): string | null {
    const stored = this.storedProjectExecutionTrustDigest()
    if (!stored) return null
    return isProjectExecutionTrusted(this.ctx.workspacePath, stored) ? stored : null
  }

  syncProjectExecutionTrust(
    verifiedDigest: string | null = this.trustedProjectMcpDigest(),
    forceReload = false,
  ): void {
    const session = this.ctx.getSession()
    if (!session) return
    const trusted = verifiedDigest !== null
    const hookEngine = resolveHookEngine(session)
    if (
      !forceReload
      && this.lastSyncedTrustDigest === verifiedDigest
      && hookEngine
      && hookEngine.isWorkspaceTrusted() === trusted
    ) {
      return
    }
    this.lastSyncedTrustDigest = verifiedDigest
    const extensibleRuntime = session.runtime as typeof session.runtime & {
      refreshProjectExecutionTrust?: (trustedProjectDigest: string | null) => void
    }
    extensibleRuntime.refreshProjectExecutionTrust?.(verifiedDigest)
    if (hookEngine) {
      hookEngine.setWorkspaceTrusted(trusted)
      if (forceReload) hookEngine.reload()
    }
    const engineInternal = session.engine as unknown as {
      permissions?: { setWorkspaceTrusted?: (isTrusted: boolean) => void }
    }
    engineInternal.permissions?.setWorkspaceTrusted?.(trusted)
  }

  mcpServers(): McpServerStatus[] {
    const session = this.ctx.getSession()!
    const verifiedDigest = this.trustedProjectMcpDigest()
    this.syncProjectExecutionTrust(verifiedDigest, false)
    const settings = loadMcpSettings(this.ctx.workspacePath, verifiedDigest)
    return session.runtime.mcpClient.getAllConnections()
      .filter(connection => !connection.system)
      .map(connection => {
        const cfg = settings.mcpServers[connection.name]
        const transport = cfg?.url ? 'http' : cfg?.command ? 'stdio' : undefined
        const endpoint = cfg?.url
          ? cfg.url
          : cfg?.command
            ? [cfg.command, ...(cfg.args ?? [])].filter(Boolean).join(' ')
            : undefined
        return {
          name: connection.name,
          status: connection.status,
          tools: connection.tools.length,
          ...(transport ? { transport } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...(connection.error ? { error: connection.error } : {}),
        }
      })
  }

  projectMcp(): ProjectMcpTrust {
    const verifiedDigest = this.trustedProjectMcpDigest()
    this.syncProjectExecutionTrust(verifiedDigest, false)
    const loaded = loadMcpSettings(this.ctx.workspacePath, verifiedDigest)
    const bundle = loaded.trustBundle
    const isTrusted = verifiedDigest !== null && bundle.digest === verifiedDigest
    const hasUntrustedExecutionConfig = !isTrusted && bundle.digest !== null
    return {
      untrusted: loaded.untrustedProjectServers,
      digest: hasUntrustedExecutionConfig ? bundle.digest : null,
      errors: loaded.errors,
      ...(hasUntrustedExecutionConfig && bundle.hasHooks
        ? { hasHooks: true, hookRuleCount: bundle.summary.hookRuleCount }
        : {}),
      ...(hasUntrustedExecutionConfig && bundle.hasExecPolicy
        ? { hasExecPolicy: true, execPolicyRuleCount: bundle.summary.execPolicyTotalRuleCount }
        : {}),
      ...(hasUntrustedExecutionConfig && bundle.sources.length > 0
        ? { sources: [...bundle.sources] }
        : {}),
    }
  }

  trustProjectExecution(digest?: string): TrustProjectExecutionResult {
    const session = this.ctx.getSession()!
    const bundle = computeProjectExecutionTrustDigest(this.ctx.workspacePath)
    if (bundle.errors.length > 0) {
      throw new Error(`Project execution settings contain errors: ${bundle.errors[0]}`)
    }
    if (!bundle.digest) {
      throw new Error('This workspace defines no repository hooks, MCP servers, or execPolicy rules to trust')
    }
    if (digest !== undefined && digest.trim().length > 0) {
      const normalized = digest.trim().toLowerCase()
      if (normalized.length < 8 || !bundle.digest.startsWith(normalized)) {
        throw new Error('The project execution settings changed after you reviewed them; run /hooks or /mcp again')
      }
    }
    const previousTrusted = this.trustedProjectMcpDigest()
    const beforeLoaded = loadMcpSettings(this.ctx.workspacePath, previousTrusted)
    this.ctx.bindings.trustProjectSettings(this.ctx.binding.id, bundle.digest)
    const loaded = loadMcpSettings(this.ctx.workspacePath, bundle.digest)
    if (this.ctx.connectMcp && beforeLoaded.untrustedProjectServers.length > 0) {
      const client = session.runtime.mcpClient
      for (const server of beforeLoaded.untrustedProjectServers) {
        const config = loaded.mcpServers[server.name]
        if (config?.enabled && !client.getConnection(server.name)) {
          void client.connect(server.name, config).catch(() => {})
        }
      }
    }
    this.syncProjectExecutionTrust(bundle.digest, true)
    this.ctx.emitConfig()
    return {
      digest: bundle.digest,
      mcpServers: beforeLoaded.untrustedProjectServers.map(server => server.name),
      hookRuleCount: bundle.summary.hookRuleCount,
      execPolicyRuleCount: bundle.summary.execPolicyTotalRuleCount,
    }
  }

  trustProjectMcp(digest: string): string[] {
    const current = this.projectMcp()
    if (!current.digest) throw new Error('This project has no untrusted MCP servers')
    const normalized = digest.trim().toLowerCase()
    if (normalized.length < 8 || !current.digest.startsWith(normalized)) {
      throw new Error('The project MCP settings changed after you reviewed them; run /mcp again')
    }
    return this.trustProjectExecution(normalized).mcpServers
  }

  sandboxState(): TerminalSandboxState {
    const session = this.ctx.getSession()!
    const executor = session.runtime.toolExecutor
    const config = normalizeSandboxConfig(
      executor.getSandboxConfig?.() ?? this.ctx.getConfiguration().sandbox ?? DEFAULT_SANDBOX_CONFIG,
    )
    const status: SandboxRuntimeStatus = executor.getSandboxStatus?.() ?? {
      available: false,
      backend: 'none',
      platform: process.platform,
      capabilities: {
        filesystemReadDeny: false,
        filesystemWriteAllowlist: false,
        protectedSubpathCarveouts: false,
        networkIsolation: false,
        proxyDomainFiltering: false,
        violationTelemetry: false,
      },
    }
    return {
      config,
      status,
      capabilityProfile: executor.getCapabilityProfile(),
    }
  }

  updateSandboxConfig(patchOrUpdater: Partial<SandboxConfig> | ((current: SandboxConfig) => SandboxConfig)): SandboxConfig {
    const session = this.ctx.getSession()!
    const configuration = this.ctx.getConfiguration()
    const current = normalizeSandboxConfig(
      session.runtime.toolExecutor.getSandboxConfig?.() ?? configuration.sandbox ?? DEFAULT_SANDBOX_CONFIG,
    )
    const rawNext = typeof patchOrUpdater === 'function'
      ? patchOrUpdater(current)
      : {
          ...current,
          ...patchOrUpdater,
          filesystem: { ...current.filesystem, ...(patchOrUpdater.filesystem ?? {}) },
          network: { ...current.network, ...(patchOrUpdater.network ?? {}) },
        }
    const next = normalizeSandboxConfig(rawNext)
    const saved = saveConfig({ ...configuration, sandbox: next })
    this.ctx.setConfiguration(saved)
    session.runtime.toolExecutor.setSandboxConfig(next)
    resolveHookEngine(session)?.setSandboxConfig(next)
    session.engine.updateRuntimeConfiguration({ sandbox: next })
    const effectiveConfig = this.ctx.getEffectiveConfig()
    session.runtime.stateProvider.updateConfig({
      ...effectiveConfig,
      approvalPolicy: session.engine.getApprovalPolicy(),
      capabilityProfile: session.runtime.toolExecutor.getCapabilityProfile(),
      sandbox: next,
    })
    session.conversations.updateConfig(effectiveConfig)
    this.ctx.emitConfig()
    return next
  }

  setSandboxNetworkMode(mode: SandboxNetworkMode): SandboxConfig {
    return this.updateSandboxConfig(current => ({
      ...current,
      network: { ...current.network, mode },
    }))
  }

  setSandboxLocalBinding(allowLocalBinding: boolean): SandboxConfig {
    return this.updateSandboxConfig(current => ({
      ...current,
      network: { ...current.network, allowLocalBinding },
    }))
  }

  addSandboxAllowedDomain(rawDomain: string): { domain: string; added: boolean; config: SandboxConfig } {
    const normalized = normalizeDomainPattern(rawDomain)
    if (!normalized) {
      throw new Error(`Invalid domain pattern: ${rawDomain.trim() || '(empty)'}`)
    }
    const current = this.sandboxState().config
    if (current.network.allowedDomains.includes(normalized)) {
      return { domain: normalized, added: false, config: current }
    }
    const config = this.updateSandboxConfig(prev => ({
      ...prev,
      network: {
        ...prev.network,
        allowedDomains: [...prev.network.allowedDomains, normalized],
      },
    }))
    return { domain: normalized, added: true, config }
  }

  hooksStatus(): TerminalHooksState {
    const session = this.ctx.getSession()
    const storedDigest = this.storedProjectExecutionTrustDigest()
    const verifiedDigest = this.trustedProjectMcpDigest()
    this.syncProjectExecutionTrust(verifiedDigest, false)
    const bundle = computeProjectExecutionTrustDigest(this.ctx.workspacePath)
    const hookEngine = resolveHookEngine(session)
    if (
      hookEngine
      && bundle.hasHooks
      && hookEngine.listConfiguredHooks().filter(item => item.source === 'project').length === 0
    ) {
      hookEngine.reload()
    }
    const hooks = hookEngine ? hookEngine.listConfiguredHooks() : []
    const rawWarnings = hookEngine ? hookEngine.getSecurityWarnings() : []
    const seenWarnings = new Set<string>()
    const warnings: HookSecurityWarning[] = []
    for (const warning of rawWarnings) {
      const key = `${warning.code}|${warning.sourcePath ?? ''}|${warning.event ?? ''}|${warning.message}`
      if (!seenWarnings.has(key)) {
        seenWarnings.add(key)
        warnings.push(warning)
      }
    }
    return {
      hooks,
      warnings,
      bundle,
      workspaceTrusted: verifiedDigest !== null,
      storedDigest,
    }
  }

  reloadHooks(): TerminalHooksState {
    this.syncProjectExecutionTrust(this.trustedProjectMcpDigest(), true)
    return this.hooksStatus()
  }
}
