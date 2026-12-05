import { pathToFileURL } from 'node:url'
import type { FluxAgentConfig } from '@fluxos/models/config'
import { isModelConfigured, type SubmitOptions, type TerminalHost } from '../host/terminalHost'
import { getLocale, t } from '../i18n'
import { splitGraphemes, truncateAnsi } from '../terminal/index.js'
import { POLICIES, TASK_MARKS, clean, policyLabel, type FormKind, type Tone } from './appTypes.js'
import { buildOsc52Sequence, exportSessionToFile, extractCopyTarget } from './clipboardExport.js'
import { parseCommand } from './commands.js'
import { EFFORT_CHOICES, parseEffortArg, renderContextVisualization, renderDoctorReport } from './diagnostics.js'
import { formatByteSize } from './format.js'
import { BashesForm, DiffForm, EffortForm, ModelForm, ResumeForm, RewindForm, SetupForm, SubAgentsForm, type FormCallbacks, type NativeForm } from './forms.js'
import { glyphs, osc8Link, theme } from './theme.js'
import type { TranscriptState } from './transcript.js'

export function copyTextWithClipboards(deps: {
  host: TerminalHost
  text: string
  mode?: 'copy' | 'cut'
  isDestroyed: () => boolean
  onOsc52?: (sequence: string) => void
  showToast: (text: string) => void
  notice: (tone: Tone, text: string) => void
}): void {
  const { host, text, mode = 'copy' } = deps
  if (!text) return
  const osc52 = buildOsc52Sequence(text)
  if (osc52) deps.onOsc52?.(osc52)
  const lineCount = text.split('\n').length
  const charCount = splitGraphemes(text).length
  const summary = getLocale() === 'zh-CN'
    ? (lineCount > 1 ? `${lineCount} 行 · ${charCount} 字` : `${charCount} 字`)
    : (lineCount > 1 ? `${lineCount} lines · ${charCount} chars` : `${charCount} chars`)
  const msg = t(mode === 'cut' ? 'copy.cutOk' : 'copy.selectionOk', { summary })
  const copyHost = host as { copyText?: (value: string) => Promise<boolean> }
  if (typeof copyHost.copyText !== 'function') {
    if (osc52) deps.showToast(msg)
    return
  }
  copyHost.copyText(text).then(
    ok => { if (!deps.isDestroyed()) { if (ok || osc52) deps.showToast(msg); else deps.notice('warning', t('copy.failed')) } },
    () => { if (!deps.isDestroyed()) { if (osc52) deps.showToast(msg); else deps.notice('warning', t('copy.failed')) } },
  )
}

export function executeTurnRecoveryAction(
  actionIndex: number,
  deps: {
    host: TerminalHost
    retryFailedTurn: () => boolean
    openRemediation: (kind: 'model' | 'setup') => void
    notice: (tone: Tone, text: string) => void
    report: (error: unknown) => void
  },
): void {
  if (actionIndex === 0) { deps.retryFailedTurn(); return }
  if (actionIndex === 1) { deps.openRemediation('model'); return }
  if (actionIndex === 2) {
    const enabled = deps.host.status().reasoning?.enabled !== false
    try {
      deps.host.setReasoningEffort(enabled ? 'off' : 'high')
      const choice = EFFORT_CHOICES.find(item => item.value === (enabled ? 'off' : 'high'))
      const label = choice ? (getLocale() === 'zh-CN' ? choice.labelZh : choice.labelEn) : (enabled ? 'off' : 'high')
      deps.notice('info', t('effort.saved', { effort: label }))
      deps.retryFailedTurn()
    } catch (error) { deps.report(error) }
    return
  }
  if (actionIndex === 3) deps.openRemediation('setup')
}

export interface SlashCommandContext {
  readonly host: TerminalHost
  readonly version?: string
  readonly columns: number
  readonly rows: number
  readonly busy: boolean
  readonly shellCommand: string | null
  readonly transcript: TranscriptState
  getTitle: () => string
  setTitle: (title: string) => void
  isDestroyed: () => boolean
  effectiveHostConfig: () => FluxAgentConfig
  setTransition: (active: boolean) => void
  invalidate: () => void
  notice: (tone: Tone, text: string) => void
  detail: (title: string, text: string) => void
  report: (error: unknown) => void
  openForm: (kind: FormKind, subAgentsTab?: 'inspector' | 'routing') => void
  openReader: () => void
  retryFailedTurn: () => boolean
  resetVimState: () => void
  send: (prompt: string, options?: SubmitOptions) => void
  launchExternalEditor: () => boolean
  onOsc52?: (sequence: string) => void
  onExit: () => void
}

export function copyFromTranscript(ctx: SlashCommandContext, rawArg = ''): void {
  const extracted = extractCopyTarget(ctx.transcript, rawArg)
  if (!extracted) {
    ctx.notice('info', t('copy.empty'))
    return
  }
  const osc52 = buildOsc52Sequence(extracted.text)
  if (osc52) ctx.onOsc52?.(osc52)
  const reportSuccess = () => {
    if (extracted.kind === 'code') {
      const lang = extracted.language ? ` · ${extracted.language}` : ''
      ctx.notice('success', t('copy.codeOk', { index: extracted.index ?? 1, lang, lines: extracted.lineCount }))
    } else {
      ctx.notice('success', t('copy.replyOk', { lines: extracted.lineCount }))
    }
  }
  ctx.host.copyText(extracted.text).then(ok => {
    if (ctx.isDestroyed()) return
    if (ok || osc52) reportSuccess()
    else ctx.notice('warning', t('copy.failed'))
  }, () => {
    if (ctx.isDestroyed()) return
    if (osc52) reportSuccess()
    else ctx.notice('warning', t('copy.failed'))
  })
}

function handleSandboxCommand(ctx: SlashCommandContext, rawArgs: string): boolean {
  const { host } = ctx
  const trimmed = rawArgs.trim()
  const lower = trimmed.toLowerCase()
  const zh = getLocale() === 'zh-CN'

  if (!trimmed || lower === 'status') {
    const state = host.sandboxState()
    const { config, status, capabilityProfile } = state
    const active = config.enabled && status.available && capabilityProfile !== 'danger-full-access'
    const badge = active ? theme.ok(glyphs.tick) : theme.warning(glyphs.warn)
    const writableRoots = [host.workspacePath, ...config.filesystem.writableRoots]
    const previewDomains = config.network.allowedDomains.slice(0, 5).join(', ')
    const moreCount = Math.max(0, config.network.allowedDomains.length - 5)
    const domainSummary = previewDomains
      ? `${config.network.allowedDomains.length} (${previewDomains}${moreCount > 0 ? `, +${moreCount}` : ''})`
      : '0'
    const lines = [
      `${badge} ${theme.heading(zh ? '内核后端 (backend)' : 'Backend')}  ${status.backend} · ${status.available ? 'available' : 'unavailable'}${status.reason ? ` (${clean(status.reason)})` : ''}`,
      `  ${theme.heading('enabled')}            ${String(config.enabled)} · profile: ${capabilityProfile}`,
      `  ${theme.heading('network.mode')}       ${config.network.mode}`,
      `  ${theme.heading('allowLocalBinding')}  ${String(config.network.allowLocalBinding)}`,
      `  ${theme.heading('allowedDomains')}     ${domainSummary}`,
      `  ${theme.heading('writableRoots')}      ${writableRoots.map(root => clean(root)).join(', ')}`,
      '',
      theme.muted(zh
        ? '切换命令：/sandbox isolated | allowlist | open · /sandbox local on|off · /sandbox allow <域名>'
        : 'Commands: /sandbox isolated | allowlist | open · /sandbox local on|off · /sandbox allow <domain>'),
    ]
    ctx.detail(t('sandbox.title'), lines.join('\n'))
    return true
  }

  const modeMatch = /^(?:mode\s+)?(isolated|allowlist|open)$/i.exec(trimmed)
  if (modeMatch) {
    const mode = modeMatch[1]!.toLowerCase() as 'isolated' | 'allowlist' | 'open'
    host.setSandboxNetworkMode(mode)
    ctx.notice('success', t('sandbox.modeSaved', { mode }))
    return true
  }

  const localMatch = /^local(?:\s+(\S+))?$/i.exec(trimmed)
  if (localMatch) {
    const rawToggle = localMatch[1]?.toLowerCase()
    let nextValue: boolean
    if (!rawToggle) {
      nextValue = !host.sandboxState().config.network.allowLocalBinding
    } else if (rawToggle === 'on' || rawToggle === 'true' || rawToggle === '1') {
      nextValue = true
    } else if (rawToggle === 'off' || rawToggle === 'false' || rawToggle === '0') {
      nextValue = false
    } else {
      ctx.notice('warning', t('sandbox.invalid'))
      return false
    }
    host.setSandboxLocalBinding(nextValue)
    ctx.notice('success', t('sandbox.localSaved', { state: nextValue ? 'on' : 'off' }))
    return true
  }

  const allowMatch = /^(?:allow|allow-domain)\s+([\s\S]+)$/i.exec(trimmed)
  if (allowMatch) {
    const rawDomain = allowMatch[1]!.trim()
    try {
      const result = host.addSandboxAllowedDomain(rawDomain)
      ctx.notice(
        'success',
        t(result.added ? 'sandbox.domainAdded' : 'sandbox.domainExists', {
          domain: result.domain,
          count: result.config.network.allowedDomains.length,
        }),
      )
      return true
    } catch {
      ctx.notice('warning', t('sandbox.domainInvalid', { domain: clean(rawDomain) }))
      return false
    }
  }

  ctx.notice('warning', t('sandbox.invalid'))
  return false
}

function handleHooksCommand(ctx: SlashCommandContext, rawArgs: string): boolean {
  const { host } = ctx
  const trimmed = rawArgs.trim()
  const lower = trimmed.toLowerCase()
  const zh = getLocale() === 'zh-CN'

  if (!trimmed || lower === 'list') {
    const state = host.hooksStatus()
    const { bundle, hooks, warnings, workspaceTrusted } = state
    const trustLine = !bundle.digest
      ? `${theme.ok(glyphs.tick)} ${theme.heading(zh ? '工作区信任 (bundle)' : 'Workspace bundle')}  ${bundle.errors.length > 0 ? 'error' : (zh ? '无项目级执行配置 (trusted: n/a)' : 'none (no repo execution bundle)')}`
      : workspaceTrusted
        ? `${theme.ok(glyphs.tick)} ${theme.heading(zh ? '工作区信任 (bundle)' : 'Workspace bundle')}  trusted · ${bundle.digest.slice(0, 12)} · hooks:${bundle.summary.hookRuleCount} mcp:${bundle.summary.mcpServerNames.length} execPolicy:${bundle.summary.execPolicyTotalRuleCount}`
        : `${theme.warning(glyphs.warn)} ${theme.heading(zh ? '工作区信任 (bundle)' : 'Workspace bundle')}  untrusted · ${bundle.digest.slice(0, 12)} · hooks:${bundle.summary.hookRuleCount} mcp:${bundle.summary.mcpServerNames.length} execPolicy:${bundle.summary.execPolicyTotalRuleCount}`

    const scopes = ['user', 'project', 'plugin'] as const
    const scopeSummary = scopes
      .map(scope => `${scope}: ${hooks.filter(item => item.source === scope).length}`)
      .join(' · ')
    const runtimeCount = hooks.filter(item => item.source === 'runtime').length

    const lines: string[] = [
      trustLine,
      `  ${theme.heading(zh ? '作用域统计 (scopes)' : 'Scopes')}  ${scopeSummary}${runtimeCount > 0 ? ` · runtime: ${runtimeCount}` : ''}`,
    ]

    if (hooks.length > 0) {
      lines.push('')
      for (const item of hooks) {
        const mark = item.trusted ? theme.ok(glyphs.tick) : theme.warning(glyphs.warn)
        const matcherLabel = item.matcher ? `(${clean(item.matcher)})` : '(*)'
        const pluginTag = item.pluginId ? ` · plugin:${clean(item.pluginId)}` : ''
        const statusTag = item.trusted ? 'trusted' : 'untrusted'
        lines.push(
          `  ${mark} [${item.source}] ${item.event} ${matcherLabel} · ${item.handlerTypes.join(',')} (${item.handlerCount}) · ${statusTag}${pluginTag}`,
        )
      }
    } else {
      lines.push(`  ${theme.muted(zh ? '当前未配置任何生命周期 Hook 规则' : 'No lifecycle hook rules configured')}`)
    }

    if (warnings.length > 0 || bundle.errors.length > 0) {
      lines.push('', theme.heading(zh ? '安全告警与诊断 (warnings)' : 'Security warnings'))
      for (const warning of warnings) {
        lines.push(`  ${theme.warning(glyphs.warn)} [${warning.code}] ${clean(warning.message)}`)
      }
      for (const err of bundle.errors) {
        lines.push(`  ${theme.error(glyphs.cross)} [BUNDLE_ERROR] ${clean(err)}`)
      }
    }

    if (bundle.digest && !workspaceTrusted) {
      lines.push(
        '',
        theme.muted(zh
          ? `确认信任当前项目配置包后可执行：/hooks trust ${bundle.digest.slice(0, 12)}（或直接输入 /hooks trust）`
          : `To trust this workspace bundle, run: /hooks trust ${bundle.digest.slice(0, 12)} (or /hooks trust)`),
      )
    }

    ctx.detail(t('hooks.title'), lines.join('\n'))
    return true
  }

  if (/^trust(\s|$)/i.test(trimmed)) {
    const digestArg = trimmed.slice(5).trim()
    const current = host.hooksStatus()
    if (!current.bundle.digest && current.bundle.errors.length === 0) {
      ctx.notice('info', t('hooks.nothingToTrust'))
      return true
    }
    const trusted = host.trustProjectExecution(digestArg || undefined)
    ctx.notice('success', t('hooks.trusted', { digest: trusted.digest.slice(0, 12) }))
    return true
  }

  if (lower === 'reload') {
    const state = host.reloadHooks()
    const activeCount = state.hooks.filter(item => item.trusted).length
    ctx.notice('success', t('hooks.reloaded', { count: activeCount }))
    return true
  }

  ctx.notice('warning', t('hooks.invalid'))
  return false
}

export function executeSlashCommand(ctx: SlashCommandContext, raw: string): boolean {
  const { name, args } = parseCommand(raw)
  const { host } = ctx
  switch (name) {
    case 'new':
    case 'clear': {
      if (ctx.busy) { ctx.notice('warning', t('conversation.busy')); return false }
      const normalizedArgs = args.replace(/\s+/g, ' ').trim()
      if (normalizedArgs) {
        ctx.notice('warning', t('conversation.newUsage'))
        return false
      }
      ctx.setTransition(true)
      host.newConversation().catch(error => ctx.report(error)).finally(() => {
        ctx.setTransition(false)
        ctx.invalidate()
      })
      return true
    }
    case 'resume':
      if (ctx.busy) { ctx.notice('warning', t('conversation.busy')); return false }
      ctx.openForm('resume')
      return true
    case 'rename': {
      if (!args) { ctx.notice('info', t('conversation.renameUsage')); return false }
      const id = host.conversationId
      host.renameConversation(id, args).then(ok => {
        if (ok && !ctx.isDestroyed() && host.conversationId === id) {
          ctx.setTitle(args)
          ctx.notice('success', t('conversation.renamed', { title: args }))
        }
      }, error => ctx.report(error))
      return true
    }
    case 'plan':
    case 'vibe':
      host.setMode(name)
      ctx.notice('info', t('mode.changed', { mode: t(name === 'plan' ? 'status.mode.plan' : 'status.mode.vibe') }))
      return true
    case 'model': {
      if (!args) { ctx.openForm('model'); return true }
      if (ctx.busy) { ctx.notice('warning', t('model.busy')); return false }
      host.modelChoices().then(choices => {
        if (ctx.isDestroyed()) return
        host.selectModel(args, choices.models.find(model => model.model === args))
        ctx.notice('success', t('model.changed', { model: clean(args) }))
      }).catch(error => {
        if (!ctx.isDestroyed()) ctx.report(error)
      })
      return true
    }
    case 'setup':
      if (ctx.busy) { ctx.notice('warning', t('model.busy')); return false }
      ctx.openForm('setup')
      return true
    case 'retry':
      return ctx.retryFailedTurn()
    case 'permissions': {
      if (!args) { ctx.notice('info', t('permission.current', { policy: policyLabel(host.status().approvalPolicy) })); return true }
      const policy = POLICIES[args.toLowerCase()]
      if (!policy) { ctx.notice('warning', t('permission.invalid', { value: clean(args) })); return false }
      host.setApprovalPolicy(policy, true)
      ctx.notice(policy === 'full' ? 'warning' : 'success', t('permission.saved', { policy: policyLabel(policy) }) + (policy === 'full' ? ` ${t('permission.fullWarning')}` : ''))
      return true
    }
    case 'sandbox':
      return handleSandboxCommand(ctx, args)
    case 'hooks':
      return handleHooksCommand(ctx, args)
    case 'compact':
      if (ctx.busy) { ctx.notice('warning', t('compact.busy')); return false }
      host.compact()
      return true
    case 'todos': {
      const tasks = host.tasks()
      if (!tasks.length) { ctx.notice('info', t('todos.empty')); return true }
      const done = tasks.filter(task => task.status === 'completed').length
      const text = tasks.map(task => `${'  '.repeat(task.depth)}${TASK_MARKS[task.status]} ${clean(task.title)}`).join('\n')
      ctx.detail(t('todos.title', { done, total: tasks.length }), text)
      return true
    }
    case 'bashes':
      ctx.openForm('bashes')
      return true
    case 'subagents':
      ctx.openForm('subagents', /^(?:models?|routing)$/i.test(args.trim()) ? 'routing' : 'inspector')
      return true
    case 'rewind':
      if (ctx.busy || ctx.shellCommand) { ctx.notice('warning', t('shell.busy')); return false }
      ctx.openForm('rewind')
      return true
    case 'vim': {
      const enabled = !host.settings.vim
      host.updateSettings({ vim: enabled })
      ctx.resetVimState()
      ctx.notice('info', t(enabled ? 'vim.on' : 'vim.off'))
      return true
    }
    case 'statusline': {
      if (!args) {
        const current = host.settings.statusLine?.command
        ctx.notice('info', current ? t('statusline.current', { command: clean(current) }) : t('statusline.none'))
      } else if (args.toLowerCase() === 'off' || args.toLowerCase() === 'reset' || args.toLowerCase() === 'delete') {
        host.updateSettings({ statusLine: null })
        ctx.notice('success', t('statusline.off'))
      } else {
        host.updateSettings({ statusLine: { command: args } })
        ctx.notice('success', t('statusline.saved'))
      }
      return true
    }
    case 'memory': {
      if (args) { ctx.notice('success', t('memory.saved', { path: host.remember(args) })); return true }
      const files = host.memoryFiles()
      if (!files.length) { ctx.notice('info', t('memory.none')); return true }
      const rows = files.map(file => {
        const base = t('memory.row', { label: file.label, source: file.source, count: file.items })
        return file.sizeBytes !== undefined ? `${base} · ${formatByteSize(file.sizeBytes)}` : base
      })
      ctx.detail(t('memory.title'), rows.join('\n'))
      return true
    }
    case 'init':
      ctx.send(t('init.prompt'))
      return true
    case 'mcp': {
      if (/^trust(\s|$)/i.test(args)) {
        const trustedNames = host.trustProjectMcp(args.slice(5).trim())
        if (trustedNames.length > 0) {
          ctx.notice('success', t('mcp.trusted', { names: trustedNames.join(', ') }))
        } else {
          const digest = host.hooksStatus?.().bundle.digest?.slice(0, 12) ?? args.slice(5).trim().slice(0, 12)
          ctx.notice('success', t('hooks.trusted', { digest }))
        }
        return true
      }
      const project = host.projectMcp()
      const lines = host.mcpServers().map(server => {
        const base = t('mcp.row', { name: server.name, status: server.status, tools: server.tools })
        const endpoint = server.endpoint ? ` (${truncateAnsi(clean(server.endpoint), 52, '…')})` : ''
        const transportInfo = server.transport ? ` · ${server.transport}${endpoint}` : ''
        return base + transportInfo + (server.error ? `\n  ${server.error}` : '')
      })
      if (project.digest && project.untrusted.length) {
        lines.push('', t('mcp.untrustedTitle'))
        for (const server of project.untrusted) lines.push(`  ${server.name} · ${server.url || [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}`)
        lines.push(t('mcp.trustHint', { digest: project.digest.slice(0, 12) }))
      }
      for (const error of project.errors) lines.push(t('mcp.settingsError', { error }))
      if (!lines.length) { ctx.notice('info', t('mcp.none', { path: host.mcpSettingsPath })); return true }
      ctx.detail(t('mcp.title'), lines.join('\n').replace(/^\n+/, ''))
      return true
    }
    case 'cost': {
      const zh = getLocale() === 'zh-CN'
      const usage = host.usage()
      const status = host.status()
      const pct = status.contextWindow > 0 && status.contextTokens > 0
        ? ` (${Math.min(100, Math.round((status.contextTokens / status.contextWindow) * 100))}%)`
        : ''
      const context = status.contextWindow > 0
        ? `${status.contextTokens.toLocaleString()} / ${status.contextWindow.toLocaleString()} tokens${pct}`
        : '—'
      const userTurns = ctx.transcript.blocks.filter(b => b.kind === 'user').length
      const toolCalls = ctx.transcript.blocks.filter(b => b.kind === 'tool').length
      const sizeBytes = host.sessionSizeBytes?.() ?? 0
      const statsLine = zh
        ? `会话统计：${userTurns} 轮提问 · ${toolCalls} 次工具${sizeBytes > 0 ? ` · 存储 ${formatByteSize(sizeBytes)}` : ''}`
        : `Session: ${userTurns} turn(s) · ${toolCalls} tool call(s)${sizeBytes > 0 ? ` · ${formatByteSize(sizeBytes)} on disk` : ''}`
      const body = t('cost.body', {
        model: status.provider ? `${status.provider} / ${status.model}` : status.model,
        input: usage.input.toLocaleString(),
        output: usage.output.toLocaleString(),
        context,
      })
      ctx.detail(t('cost.title'), `${body}\n${statsLine}`)
      return true
    }
    case 'context': {
      ctx.detail(t('context.title'), renderContextVisualization({
        status: host.status(),
        usage: host.usage(),
        detailedUsage: host.detailedUsage?.(),
        memoryFiles: host.memoryFiles(),
        transcript: ctx.transcript,
        compactedSegments: host.compactedSegmentsCount(),
        width: Math.max(40, ctx.columns - 6),
      }))
      return true
    }
    case 'effort': {
      if (!args) {
        if (ctx.busy) { ctx.notice('warning', t('effort.busy')); return false }
        ctx.openForm('effort')
        return true
      }
      if (ctx.busy) { ctx.notice('warning', t('effort.busy')); return false }
      const parsed = parseEffortArg(args)
      if (!parsed) { ctx.notice('warning', t('effort.invalid', { value: clean(args) })); return false }
      host.setReasoningEffort(parsed)
      const choice = EFFORT_CHOICES.find(item => item.value === parsed)
      const zh = getLocale() === 'zh-CN'
      const label = choice ? (zh ? choice.labelZh : choice.labelEn) : parsed
      ctx.notice('success', t('effort.saved', { effort: label }))
      return true
    }
    case 'diff':
      ctx.openForm('diff')
      return true
    case 'copy':
      copyFromTranscript(ctx, args)
      return true
    case 'export': {
      if (!ctx.transcript.blocks.length) {
        ctx.notice('info', t('export.empty'))
        return true
      }
      const exported = exportSessionToFile({
        workspacePath: host.workspacePath,
        rawTarget: args,
        title: ctx.getTitle(),
        model: host.status().model,
        transcript: ctx.transcript,
      })
      let linkedPath = exported.displayPath
      try { linkedPath = osc8Link(exported.displayPath, pathToFileURL(exported.fullPath).href) } catch {}
      ctx.notice('success', t('export.saved', { path: linkedPath, count: exported.blockCount }))
      return true
    }
    case 'doctor':
    case 'status': {
      const cfg = ctx.effectiveHostConfig()
      ctx.detail(t('doctor.title'), renderDoctorReport({
        version: ctx.version,
        workspacePath: host.workspacePath,
        status: host.status(),
        baseUrl: cfg.baseUrl ?? '',
        configured: isModelConfigured(cfg),
        memoryFiles: host.memoryFiles(),
        skillsCount: host.skills().length,
        mcpServers: host.mcpServers(),
        projectMcp: host.projectMcp(),
        columns: ctx.columns,
        rows: ctx.rows,
        reducedMotion: Boolean(host.settings.reducedMotion),
        vimMode: Boolean(host.settings.vim),
      }))
      return true
    }
    case 'editor':
      return ctx.launchExternalEditor()
    case 'motion': {
      if (args && args !== 'on' && args !== 'off') { ctx.notice('warning', t('motion.usage')); return false }
      if (args) host.updateSettings({ reducedMotion: args === 'off' })
      ctx.notice('info', t(host.settings.reducedMotion ? 'motion.off' : 'motion.on'))
      return true
    }
    case 'transcript':
      ctx.openReader()
      return true
    case 'help': {
      const skills = host.skills()
      ctx.detail('FluxAgent', t('app.help') + (skills.length ? `\n\n${t('help.skills', { commands: skills.map(skill => `/${skill.command}`).join('  ') })}` : ''))
      return true
    }
    case 'exit':
    case 'quit':
      ctx.onExit()
      return true
    default: {
      const skill = host.skills().find(item => item.command.toLowerCase() === name)
      if (skill) { ctx.send(args || t('skill.use', { name: skill.name }), { skill: skill.id }); return true }
      ctx.notice('warning', t('command.unknown', { name: `/${name}` }))
      return false
    }
  }
}

export function instantiateForm(
  kind: FormKind,
  host: TerminalHost,
  callbacks: FormCallbacks,
  subAgentsTab?: 'inspector' | 'routing',
): NativeForm {
  switch (kind) {
    case 'setup': return new SetupForm(host, callbacks)
    case 'resume': return new ResumeForm(host, callbacks)
    case 'model': return new ModelForm(host, callbacks)
    case 'bashes': return new BashesForm(host, callbacks)
    case 'subagents': return new SubAgentsForm(host, callbacks, subAgentsTab)
    case 'effort': return new EffortForm(host, callbacks)
    case 'diff': return new DiffForm(host, callbacks)
    case 'rewind': return new RewindForm(host, callbacks)
  }
}
