import chalk from 'chalk'
import type { FactLedgerSnapshot } from '@fluxos/agent-runtime/factLedger'
import type { ReasoningEffort } from '@fluxos/contracts/agentTypes'
import type { HostStatus, MemoryFile, McpServerStatus, ProjectMcpTrust } from '../host/terminalHost.js'
import { getLocale } from '../i18n.js'
import { formatTokenCount } from './motion.js'
import { glyphs, theme } from './theme.js'
import type { TranscriptState } from './transcript.js'

interface ContextVisualInput {
  readonly status: HostStatus
  readonly usage: { input: number; output: number }
  readonly memoryFiles: readonly MemoryFile[]
  readonly transcript: TranscriptState
  readonly compactedSegments: number
  readonly factLedger?: FactLedgerSnapshot
  readonly width: number
}

/**
 * Renders a visual Context Window Matrix modelled on Claude Code `/context` (`ctx_viz`):
 * splits occupied tokens across System & Memory, Conversation Turns, and Tool Evidence,
 * drawn as a proportional 32-cell colored block grid (`■` / `□`) + category breakdown.
 */
export function renderContextVisualization(input: ContextVisualInput): string {
  const zh = getLocale() === 'zh-CN'
  const { status, usage, memoryFiles, transcript, compactedSegments } = input
  const windowTokens = Math.max(0, status.contextWindow)
  const activeTokens = Math.max(0, status.contextTokens)

  // Estimate relative character weights from transcript & memory to partition activeTokens
  const memoryWeight = Math.max(1_200, memoryFiles.reduce((sum, item) => sum + item.items * 380, 0) + 2_400)
  let proseChars = 0
  let toolChars = 0
  for (const block of transcript.blocks) {
    if (block.kind === 'user' || block.kind === 'assistant' || block.kind === 'thinking') {
      proseChars += block.text.length
    } else if (block.kind === 'tool') {
      toolChars += JSON.stringify(block.call.arguments).length + (block.result?.output.length ?? 0)
    }
  }
  const proseEst = Math.ceil(proseChars / 3.6)
  const toolEst = Math.ceil(toolChars / 3.6)
  const rawTotal = memoryWeight + proseEst + toolEst

  const usedTotal = activeTokens > 0
    ? activeTokens
    : (proseChars + toolChars > 0 ? Math.min(windowTokens || Infinity, Math.round(rawTotal)) : 0)

  const scale = usedTotal > 0 && rawTotal > 0 ? usedTotal / rawTotal : 0
  const sysTokens = usedTotal > 0 ? Math.max(1, Math.round(memoryWeight * scale)) : 0
  const toolTokens = usedTotal > 0 ? Math.round(toolEst * scale) : 0
  const chatTokens = Math.max(0, usedTotal - sysTokens - toolTokens)
  const freeTokens = windowTokens > 0 ? Math.max(0, windowTokens - usedTotal) : 0
  const percent = windowTokens > 0 ? Math.min(100, Math.round((usedTotal / windowTokens) * 100)) : 0

  const gridCells = Math.max(16, Math.min(36, Math.floor((input.width - 14) * 0.6)))
  const denom = Math.max(1, windowTokens || usedTotal || 1)
  let sysCells = usedTotal > 0 ? Math.max(1, Math.round((sysTokens / denom) * gridCells)) : 0
  let chatCells = chatTokens > 0 ? Math.max(1, Math.round((chatTokens / denom) * gridCells)) : 0
  let toolCells = toolTokens > 0 ? Math.max(1, Math.round((toolTokens / denom) * gridCells)) : 0
  while (sysCells + chatCells + toolCells > gridCells) {
    if (chatCells >= toolCells && chatCells >= sysCells && chatCells > 0) chatCells--
    else if (toolCells >= sysCells && toolCells > 0) toolCells--
    else if (sysCells > 0) sysCells--
    else break
  }
  const freeCells = Math.max(0, gridCells - sysCells - chatCells - toolCells)

  const bar = [
    theme.focus('■'.repeat(sysCells)),
    theme.brand('■'.repeat(chatCells)),
    theme.ok('■'.repeat(toolCells)),
    theme.muted('□'.repeat(freeCells)),
  ].join('')

  const pctPaint = percent >= 90 ? theme.error : percent >= 75 ? theme.warning : theme.heading
  const windowDesc = windowTokens > 0
    ? `${formatTokenCount(usedTotal)} / ${formatTokenCount(windowTokens)} tokens (${pctPaint(`${percent}%`)})`
    : `${formatTokenCount(usedTotal)} tokens`

  const pct = (part: number) => (windowTokens > 0 ? `${((part / windowTokens) * 100).toFixed(1)}%` : '—')

  const rows = [
    `${theme.heading(status.model || (zh ? '未配置模型' : 'unconfigured'))} ${theme.muted('·')} ${windowDesc}`,
    `${bar}`,
    '',
    `${theme.focus('■')} ${(zh ? '系统与项目规则' : 'System & Memory').padEnd(zh ? 11 : 18)} ${formatTokenCount(sysTokens).padStart(7)}  ${theme.muted(pct(sysTokens))}`,
    `${theme.brand('■')} ${(zh ? '对话与思考历史' : 'Messages & Thought').padEnd(zh ? 11 : 18)} ${formatTokenCount(chatTokens).padStart(7)}  ${theme.muted(pct(chatTokens))}`,
    `${theme.ok('■')} ${(zh ? '工具调用与输出' : 'Tool Calls & Output').padEnd(zh ? 11 : 18)} ${formatTokenCount(toolTokens).padStart(7)}  ${theme.muted(pct(toolTokens))}`,
    ...(windowTokens > 0
      ? [`${theme.muted('□')} ${(zh ? '剩余可用窗口' : 'Free Capacity').padEnd(zh ? 11 : 18)} ${formatTokenCount(freeTokens).padStart(7)}  ${theme.muted(pct(freeTokens))}`]
      : []),
    '',
    theme.muted(
      zh
        ? `累计计费流量：输入 ${usage.input.toLocaleString()} · 输出 ${usage.output.toLocaleString()} tokens${compactedSegments > 0 ? ` · 已压缩 ${compactedSegments} 段` : ''}`
        : `Cumulative I/O: ${usage.input.toLocaleString()} in · ${usage.output.toLocaleString()} out${compactedSegments > 0 ? ` · ${compactedSegments} compacted segment(s)` : ''}`,
    ),
  ]

  if (input.factLedger) {
    const ledger = input.factLedger
    const vState = ledger.verification.status
    const vBadge = vState === 'verified'
      ? theme.ok(zh ? `${glyphs.tick} 已验证最新` : `${glyphs.tick} verified`)
      : vState === 'stale_after_edit'
        ? theme.warning(zh ? `${glyphs.warn} 改后待重验 (${ledger.verification.dirtyFilesSinceVerify.length} 文件)` : `${glyphs.warn} stale after edit (${ledger.verification.dirtyFilesSinceVerify.length})`)
        : vState === 'failed'
          ? theme.error(zh ? `${glyphs.cross} 验证未通过` : `${glyphs.cross} failed`)
          : theme.muted(zh ? '未运行验证' : 'unverified')
    rows.push(
      '',
      zh
        ? `${theme.heading('事实账本 (FactLedger)')} ${theme.muted('·')} 验证状态 ${vBadge}`
        : `${theme.heading('FactLedger')} ${theme.muted('·')} Verification ${vBadge}`,
      theme.muted(
        zh
          ? `已锁定约束 ${ledger.charter.constraints.length} 条 · 本轮已改文件 ${ledger.mutatedCodeFilesInRun.length} 个 · 失败避坑记录 ${ledger.deadEnds.length} 条`
          : `Pinned constraints: ${ledger.charter.constraints.length} · Modified files: ${ledger.mutatedCodeFilesInRun.length} · Dead-ends: ${ledger.deadEnds.length}`,
      ),
    )
  }

  return rows.join('\n')
}

export const EFFORT_CHOICES: ReadonlyArray<{
  value: ReasoningEffort | 'off'
  glyph: string
  labelZh: string
  labelEn: string
  descZh: string
  descEn: string
}> = [
  { value: 'off', glyph: '○', labelZh: '关闭推理 (off)', labelEn: 'Off', descZh: '最快响应，关闭扩展思考链', descEn: 'Fastest replies, extended thinking disabled' },
  { value: 'low', glyph: '◔', labelZh: '低强度 (low)', labelEn: 'Low', descZh: '轻量思考，适合快速问答与小改动', descEn: 'Light reasoning for quick edits & questions' },
  { value: 'medium', glyph: '◐', labelZh: '标准强度 (medium)', labelEn: 'Medium', descZh: '速度与深度均衡的日常默认档位', descEn: 'Balanced speed and depth for daily coding' },
  { value: 'high', glyph: '●', labelZh: '高强度 (high)', labelEn: 'High', descZh: '深度推理，适合多文件重构与复杂排障', descEn: 'Deep reasoning for multi-file refactors & bugs' },
  { value: 'max', glyph: '◉', labelZh: '极限强度 (max)', labelEn: 'Max', descZh: '最大化思考预算，适合架构设计与疑难攻坚', descEn: 'Maximum thinking budget for hard architecture' },
]

export function parseEffortArg(raw: string): (ReasoningEffort | 'off') | null {
  const norm = raw.trim().toLowerCase()
  if (norm === 'off' || norm === 'none' || norm === 'disable' || norm === '0') return 'off'
  if (norm === 'minimal' || norm === 'low' || norm === 'medium' || norm === 'high' || norm === 'xhigh' || norm === 'max') {
    return norm
  }
  return null
}

interface DoctorDiagnosticInput {
  readonly version?: string
  readonly workspacePath: string
  readonly status: HostStatus
  readonly baseUrl: string
  readonly configured: boolean
  readonly memoryFiles: readonly MemoryFile[]
  readonly skillsCount: number
  readonly mcpServers: readonly McpServerStatus[]
  readonly projectMcp: ProjectMcpTrust
  readonly columns: number
  readonly rows: number
  readonly reducedMotion: boolean
  readonly vimMode: boolean
}

/** Renders a structured `/doctor` (`/status`) environment & runtime health report. */
export function renderDoctorReport(input: DoctorDiagnosticInput): string {
  const zh = getLocale() === 'zh-CN'
  const ok = theme.ok(glyphs.tick)
  const warn = theme.warning(glyphs.warn)
  const err = theme.error(glyphs.cross)

  let hostLabel = '—'
  if (input.baseUrl) {
    try { hostLabel = new URL(input.baseUrl).host } catch { hostLabel = input.baseUrl }
  }

  const colorTier = chalk.level >= 3
    ? (process.env.TERM_PROGRAM === 'Apple_Terminal' ? 'ANSI-256 (Apple_Terminal safe)' : '24-bit Truecolor')
    : chalk.level === 2
      ? 'ANSI-256'
      : chalk.level === 1
        ? 'ANSI-16'
        : 'Monochrome'

  const reasoningText = !input.status.reasoning || input.status.reasoning.enabled === false || input.status.reasoning.effort === 'none'
    ? (zh ? '关闭' : 'off')
    : (input.status.reasoning.effort ?? (zh ? '已开启' : 'enabled'))

  const gitInfo = input.status.git.enabled && input.status.git.snapshot?.branch
    ? `${input.status.git.snapshot.branch}${input.status.git.snapshot.clean ? (zh ? '（干净）' : ' (clean)') : (zh ? '（有未提交改动）' : ' (dirty)')}`
    : (zh ? '非 Git 仓库' : 'not a git repository')

  const connectedMcp = input.mcpServers.filter(s => s.status === 'connected').length
  const errorMcp = input.mcpServers.filter(s => s.status === 'error').length
  const mcpIcon = errorMcp > 0 ? err : input.projectMcp.untrusted.length > 0 ? warn : ok
  const mcpDesc = zh
    ? `已连接 ${connectedMcp}/${input.mcpServers.length} 个服务${input.projectMcp.untrusted.length ? ` · ${input.projectMcp.untrusted.length} 个待信任` : ''}`
    : `${connectedMcp}/${input.mcpServers.length} connected${input.projectMcp.untrusted.length ? ` · ${input.projectMcp.untrusted.length} untrusted` : ''}`

  const lines = [
    `${input.configured ? ok : warn} ${theme.heading(zh ? '模型与服务' : 'Model & Service')}  ${input.status.model || '—'} · ${hostLabel} · ctx ${input.status.contextWindow ? formatTokenCount(input.status.contextWindow) : '—'} · ${zh ? '推理' : 'effort'} ${reasoningText}`,
    `${ok} ${theme.heading(zh ? '工作区环境' : 'Workspace & Git')}  ${input.workspacePath} · ${gitInfo}`,
    `${ok} ${theme.heading(zh ? '指令与技能' : 'Memory & Skills')}  ${zh ? `${input.memoryFiles.length} 组项目说明 · ${input.skillsCount} 个技能命令` : `${input.memoryFiles.length} memory group(s) · ${input.skillsCount} skill(s)`}`,
    `${mcpIcon} ${theme.heading(zh ? 'MCP 扩展服务' : 'MCP Servers')}  ${mcpDesc}`,
    `${ok} ${theme.heading(zh ? '终端渲染层' : 'Terminal Engine')}  FluxAgent ${input.version ?? '1.0.1'} · ${input.columns}×${input.rows} · ${colorTier} · ${input.reducedMotion ? (zh ? '减少动效' : 'reduced motion') : '20fps glimmer'}${input.vimMode ? ' · vim' : ''}`,
  ]
  return lines.join('\n')
}
