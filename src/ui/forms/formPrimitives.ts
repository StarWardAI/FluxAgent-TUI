import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { FluxAgentProvider, ModelPreset } from '@fluxos/models/config'
import type { RewindMode } from '../../host/terminalHost'
import { getLocale, t } from '../../i18n'
import { displayWidth, stripAnsi, truncateAnsi } from '../../terminal/index.js'
import type { EditorState } from '../editorModel.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { formatTokenCount } from '../motion.js'
import { glyphs, theme } from '../theme.js'

export interface NativeForm {
  readonly kind: 'setup' | 'resume' | 'model' | 'bashes' | 'rewind' | 'effort' | 'diff' | 'subagents'
  rows(width: number, height: number): string[]
  editor: EditorState | null
  editorLabel: string
  readonly stripEditorNewlines?: boolean
  masked: boolean
  readonly footerHint: string
  handleClick?(relRow: number, col: number): boolean
  hasSelection?(): boolean
  copySelection?(): string
  clearSelection?(): boolean
  handle(key: InputKey): void
  dispose(): void
}

export interface FormCallbacks {
  onChange: () => void
  onClose: () => void
  onNotice?: (text: string) => void
  onCopy?: (text: string) => void
  onSetup?: () => void
  onDetail?: (title: string, text: string) => void
  onRewind?: (turnId: string, mode?: RewindMode) => void
}

export const PROVIDERS: ReadonlyArray<{ id: FluxAgentProvider; label: string; baseUrl: string }> = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'kimi', label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1' },
  { id: 'glm', label: 'GLM (Zhipu)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'custom', label: 'OpenAI-compatible / custom', baseUrl: '' },
]

export const ACTIVE_TASK = new Set<RuntimeTask['status']>(['starting', 'running', 'stopping'])

export function plain(value: string): string {
  return stripAnsi(truncateAnsi(value.replace(/[\r\n\t]+/g, ' '), 100_000))
}

export function clip(rows: string[], width: number): string[] {
  return rows.map(row => truncateAnsi(row, Math.max(0, width), '…'))
}

/** Left-aligned fixed-width cell with CJK-accurate display-width padding. */
export function padRightCell(content: string, targetWidth: number, style?: (value: string) => string): string {
  const fitted = truncateAnsi(content, Math.max(0, targetWidth), '…')
  const pad = Math.max(0, targetWidth - displayWidth(fitted))
  return (style ? style(fitted) : fitted) + ' '.repeat(pad)
}

/** Right-aligned fixed-width cell with CJK-accurate display-width padding. */
export function padLeftCell(content: string, targetWidth: number, style?: (value: string) => string): string {
  const fitted = truncateAnsi(content, Math.max(0, targetWidth), '…')
  const pad = Math.max(0, targetWidth - displayWidth(fitted))
  return ' '.repeat(pad) + (style ? style(fitted) : fitted)
}

interface WindowedSlice {
  start: number
  end: number
  headCount: number
  tailCount: number
}

export interface ScrollWindowState {
  start?: number
}

export function clampWindowStart(selected: number, total: number, budget: number, state?: ScrollWindowState): number {
  const index = Math.max(0, Math.min(selected, Math.max(0, total - 1)))
  const maxStart = Math.max(0, total - budget)
  if (!state) return Math.max(0, Math.min(index - Math.floor(budget / 2), maxStart))
  let start: number
  if (state.start === undefined) {
    start = Math.max(0, Math.min(index - Math.floor(budget / 2), maxStart))
  } else {
    start = Math.max(0, Math.min(state.start, maxStart))
    if (index < start) start = index
    else if (index >= start + budget) start = index - budget + 1
  }
  state.start = start
  return start
}

/** Computes visible `[start, end)` window while keeping headers, footers, and the active row intact. */
export function computeChoiceWindow(
  headLen: number,
  choiceLen: number,
  selected: number,
  tailLen: number,
  height: number,
  scrollState?: ScrollWindowState,
): WindowedSlice {
  const limit = Math.max(0, Math.floor(height))
  if (!limit || !choiceLen) {
    const headCount = Math.min(headLen, limit)
    const tailCount = Math.min(tailLen, Math.max(0, limit - headCount))
    return { start: 0, end: 0, headCount, tailCount }
  }
  const headCount = limit >= 3 ? Math.min(headLen, Math.max(1, limit - Math.min(choiceLen, 4) - tailLen)) : 0
  const tailCount = Math.min(tailLen, Math.max(0, limit - headCount - 2))
  const budget = Math.max(1, limit - headCount - tailCount)
  const start = clampWindowStart(selected, choiceLen, budget, scrollState)
  const end = Math.min(choiceLen, start + budget)
  return { start, end, headCount, tailCount }
}

/** Keeps the active option visible even in a 1-row viewport while preserving headers & errors. */
export function choiceRows(
  head: string[],
  choices: string[],
  selected: number,
  tail: string[],
  height: number,
  rowMap?: Map<number, number>,
  scrollState?: ScrollWindowState,
): string[] {
  rowMap?.clear()
  const limit = Math.max(0, Math.floor(height))
  if (!limit) return []
  if (!choices.length) return [...head, ...tail].slice(0, limit)
  const win = computeChoiceWindow(head.length, choices.length, selected, tail.length, limit, scrollState)
  if (rowMap) {
    for (let idx = win.start; idx < win.end; idx++) {
      const renderedRow = win.headCount + (idx - win.start)
      if (renderedRow < limit) rowMap.set(renderedRow, idx)
    }
  }
  return [
    ...head.slice(0, win.headCount),
    ...choices.slice(win.start, win.end),
    ...tail.slice(0, win.tailCount),
  ].slice(0, limit)
}

export function rowIndicator(isSelected: boolean, showUp: boolean, showDown: boolean): string {
  if (isSelected) return theme.focus(glyphs.prompt)
  if (showUp) return theme.muted('↑')
  if (showDown) return theme.muted('↓')
  return ' '
}

export function formatOptionRow(selected: boolean, numberPrefix: string, label: string, meta = '', width = 80): string {
  const indicator = selected ? theme.focus(glyphs.prompt) : ' '
  const num = numberPrefix ? (selected ? theme.focus(`${numberPrefix} `) : theme.muted(`${numberPrefix} `)) : ''
  const metaWidth = meta ? displayWidth(meta) + 3 : 0
  const labelBudget = Math.max(4, width - 2 - displayWidth(num) - metaWidth)
  const fittedLabel = truncateAnsi(label, labelBudget, '…')
  const styledLabel = selected ? theme.focusBold(fittedLabel) : fittedLabel
  const left = `${indicator} ${num}${styledLabel}`
  return meta ? pairedLine(left, meta, width) : left
}

export function formatModelSpecBadge(
  spec: {
    provider?: string
    baseUrl?: string
    contextWindow?: number
    maxTokens?: number
    maxOutputTokens?: number
    capabilities?: ModelPreset['capabilities']
    reasoning?: ModelPreset['reasoning']
  },
  isCurrent: boolean,
  width: number,
  includeEndpoint = false,
): string {
  const zh = getLocale() === 'zh-CN'
  const parts: string[] = []
  if (includeEndpoint && spec.provider && spec.provider !== 'custom') parts.push(plain(spec.provider))
  if (includeEndpoint && spec.baseUrl) {
    try { parts.push(new URL(spec.baseUrl).host) } catch {}
  }
  if (spec.contextWindow && spec.contextWindow > 0) parts.push(`ctx ${formatTokenCount(spec.contextWindow)}`)
  const maxOut = spec.maxOutputTokens ?? spec.maxTokens
  if (maxOut && maxOut > 0 && width >= 68) parts.push(`out ${formatTokenCount(maxOut)}`)
  if (width >= 60) {
    const hasReasoning = Boolean(
      spec.capabilities?.reasoning
      || (spec.reasoning && spec.reasoning.enabled !== false && spec.reasoning.effort !== 'none'),
    )
    if (hasReasoning) parts.push(zh ? '◐ 推理' : '◐ reasoning')
    if (spec.capabilities?.vision) parts.push(zh ? '视觉' : 'vision')
  }
  const specText = parts.length ? theme.muted(parts.join(' · ')) : ''
  const currentBadge = isCurrent ? theme.ok(`${glyphs.tick} ${t('model.current')}`) : ''
  if (specText && currentBadge) return `${specText}  ${currentBadge}`
  return currentBadge || specText
}

export function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}
