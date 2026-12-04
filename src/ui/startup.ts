import { homedir } from 'node:os'
import type { HostStatus } from '../host/terminalHost'
import { getLocale, t } from '../i18n'
import { displayWidth, middleTruncate, padEndAnsi, truncateAnsi } from '../terminal/index.js'
import { FLUX_MARK_COMPACT, FLUX_MARK_TIGHT } from './brandMark.js'
import { glyphs, theme } from './theme.js'
import { sanitizeTerminalText } from './toolPresentation.js'

const plain = (value: string) => sanitizeTerminalText(value).replace(/[\r\n\t]+/g, ' ')

const PROVIDERS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  glm: 'GLM',
  openrouter: 'OpenRouter',
}

/** Abbreviates only the exact home directory prefix and middle-truncates long paths. */
export function workspaceLabel(path: string, width: number, home = homedir()): string {
  const normalized = plain(path).replaceAll('\\', '/')
  const root = home.replaceAll('\\', '/').replace(/\/$/, '')
  const value = normalized === root ? '~' : normalized.startsWith(`${root}/`) ? `~${normalized.slice(root.length)}` : normalized
  return middleTruncate(value, width)
}

function accessLabel(profile: HostStatus['capabilityProfile']): string {
  return t(profile === 'read-only' ? 'identity.access.readOnly' : profile === 'workspace-write' ? 'identity.access.workspace' : 'identity.access.full')
}

export function permissionBadge(status: Pick<HostStatus, 'approvalPolicy' | 'capabilityProfile'>, compact = false): string {
  const policy = status.approvalPolicy
  const text = t(policy === 'full' ? 'identity.approval.full' : policy === 'agent' ? 'identity.approval.agent' : 'identity.approval.ask')
  const paint = policy === 'full' ? theme.error : policy === 'agent' ? theme.agent : theme.ok
  const icon = policy === 'full' ? '!' : policy === 'agent' ? '◇' : '✓'
  const label = paint(`${icon} ${text}`)
  if (compact) return label
  return `${label}${theme.muted(` · ${accessLabel(status.capabilityProfile)}`)}`
}

export function reasoningLabel(status: Pick<HostStatus, 'reasoning'>): string {
  const reasoning = status.reasoning
  if (!reasoning) return ''
  if (reasoning.enabled === false || reasoning.effort === 'none') return t('identity.reasoning.off')
  if (reasoning.effort) {
    const levels = {
      minimal: 'identity.effort.minimal',
      low: 'identity.effort.low',
      medium: 'identity.effort.medium',
      high: 'identity.effort.high',
      xhigh: 'identity.effort.xhigh',
      max: 'identity.effort.max',
    } as const
    const dot = glyphs.effort[reasoning.effort]
    return `${dot} ${t('identity.reasoning.effort', { effort: t(levels[reasoning.effort]) })}`
  }
  return reasoning.enabled ? t('identity.reasoning.on') : ''
}

export interface StartupHeaderOptions {
  width: number
  maxRows: number
  version?: string
  workspacePath: string
  status: HostStatus
}

function paintMarkRow(row: string, index: number, total: number): string {
  return index === total - 1 ? theme.brandDeep(row) : theme.brand(row)
}

/**
 * Borderless Condensed Startup Header modelled on Claude Code `CondensedLogo` + `LogoV2`
 * and Codex CLI `session.rs`:
 * - Wide (>= 88 cols): Brand emblem + 3-line session identity | subtle `│` | 3-line quick guide.
 * - Medium (44..87 cols): Brand emblem + 3..4-line session identity.
 * - Narrow (< 44 cols): Crisp stacked text lines spending 100% of width on live session facts.
 */
export function startupHeader({ width, maxRows, version, workspacePath, status }: StartupHeaderOptions): string[] {
  if (maxRows < 3 || width < 20) return []

  const title = theme.heading('FluxAgent') + (version ? theme.muted(` v${plain(version)}`) : '')
  const providerName = PROVIDERS[status.provider] ?? (status.provider === 'custom' ? t('identity.provider.custom') : plain(status.provider))
  const providerPart = providerName ? `${providerName} · API` : 'API'
  const reasoning = reasoningLabel(status)
  const modelRaw = plain(status.model || t('status.noModel'))
  const gitBranch = status.git.enabled && status.git.snapshot?.branch
    ? `${plain(status.git.snapshot.branch)}${status.git.snapshot.clean ? '' : '*'}`
    : ''

  const mark = width >= 54 && maxRows >= 4 ? FLUX_MARK_COMPACT : width >= 44 && maxRows >= 3 ? FLUX_MARK_TIGHT : null
  const markPrefixWidth = mark ? mark.width + 2 : 0
  const showQuickGuide = width >= 92 && maxRows >= 4 && Boolean(mark)
  const guideWidth = showQuickGuide ? Math.min(36, Math.floor(width * 0.36)) : 0
  const dividerWidth = showQuickGuide ? 5 : 0
  const infoWidth = Math.max(12, width - markPrefixWidth - dividerWidth - guideWidth)

  const reasoningPart = reasoning ? ` · ${theme.brand(reasoning)}` : ''
  const providerSuffix = theme.muted(` · ${providerPart}`)
  const fullModelLine = `${modelRaw}${reasoningPart}${providerSuffix}`
  const compactModelLine = displayWidth(fullModelLine) <= infoWidth
    ? fullModelLine
    : reasoning
      ? truncateAnsi(modelRaw, Math.max(6, infoWidth - displayWidth(reasoningPart) - 1), '…') + reasoningPart
      : truncateAnsi(modelRaw, Math.max(6, infoWidth - displayWidth(providerSuffix)), '…') + providerSuffix

  const permissions = permissionBadge(status)
  const branchPrefix = gitBranch ? theme.muted(` · ${gitBranch}`) : ''
  const cwdBudgetWithPerms = infoWidth - displayWidth(permissions) - displayWidth(branchPrefix) - 3

  let infoLines: string[]
  if (cwdBudgetWithPerms >= 14 && maxRows === 3) {
    const cwdText = theme.muted(workspaceLabel(workspacePath, cwdBudgetWithPerms)) + branchPrefix
    infoLines = [
      truncateAnsi(title, infoWidth, '…'),
      truncateAnsi(compactModelLine, infoWidth, '…'),
      truncateAnsi(`${cwdText}${theme.muted(' · ')}${permissions}`, infoWidth, '…'),
    ]
  } else {
    const cwdText = theme.muted(workspaceLabel(workspacePath, Math.max(8, infoWidth - displayWidth(branchPrefix)))) + branchPrefix
    const permRows = displayWidth(permissions) <= infoWidth
      ? [permissions]
      : [permissionBadge(status, true), theme.muted(accessLabel(status.capabilityProfile))]
    const candidate = [
      truncateAnsi(title, infoWidth, '…'),
      truncateAnsi(compactModelLine, infoWidth, '…'),
      truncateAnsi(cwdText, infoWidth, '…'),
      ...permRows.map(line => truncateAnsi(line, infoWidth, '…')),
    ]
    infoLines = candidate.slice(0, maxRows)
  }

  const leftRows = infoLines.map((line, index) => {
    if (!mark) return line
    const art = mark.rows[index] ?? ' '.repeat(mark.width)
    return `${paintMarkRow(art, index, mark.height)}  ${line}`
  })

  if (!showQuickGuide) return leftRows

  const zh = getLocale() === 'zh-CN'
  const guideLines = zh
    ? [
        theme.focusBold('快捷操作'),
        theme.muted('/ 命令与技能 · @ 引用文件 · ! 终端'),
        theme.muted('Shift+Tab 切换模式 · Alt+O 全文检索'),
        theme.muted('Ctrl+R 历史输入 · ? 键盘快捷键'),
      ]
    : [
        theme.focusBold('Quick Guide'),
        theme.muted('/ commands · @ files · ! shell'),
        theme.muted('Shift+Tab mode · Alt+O transcript'),
        theme.muted('Ctrl+R history · ? shortcuts'),
      ]

  const leftColWidth = markPrefixWidth + infoWidth
  const totalRows = Math.max(leftRows.length, Math.min(maxRows, guideLines.length))
  const combined: string[] = []
  const dividerGlyph = theme.muted('│')
  for (let row = 0; row < totalRows; row++) {
    const left = padEndAnsi(leftRows[row] ?? '', leftColWidth)
    const right = truncateAnsi(guideLines[row] ?? '', guideWidth, '…')
    combined.push(`${left}  ${dividerGlyph}  ${right}`)
  }
  return combined
}
