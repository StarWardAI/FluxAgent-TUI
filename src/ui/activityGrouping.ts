import type { ToolCall } from '@fluxos/contracts/agentTypes'
import { MUTATING_FILE_TOOLS } from '../host/toolNames.js'
import { getLocale } from '../i18n'
import { displayWidth, truncateAnsi } from '../terminal/index.js'
import type { TranscriptPresentationOptions, TranscriptRow } from './screenPresentation.js'
import { glyphs, theme } from './theme.js'
import {
  classifyExplorationCall,
  compactExplorationTarget,
  compactShellHeaderTarget,
  sanitizeTerminalText,
  toolEvidenceOutput,
  toolInlineBadge,
  toolResultFailed,
  toolResultSummary,
  toolTarget,
  toolTitle,
} from './toolPresentation.js'
import type { Block } from './transcript.js'

export type ToolBlock = Extract<Block, { kind: 'tool' }>
export type ThinkingBlock = Extract<Block, { kind: 'thinking' }>

export type GroupCandidateKind = 'exploration_ok' | 'exploration_err' | 'command_ok' | 'ungroupable'
export type GroupableCandidateKind = Exclude<GroupCandidateKind, 'ungroupable'>

export interface ActivityGroupHelpers {
  linesFor: (
    block: Block,
    text: string,
    width: number,
    prefix?: string,
    rest?: string,
    sourceStart?: number,
    sourceLineStart?: number,
    preserveIndent?: boolean,
  ) => TranscriptRow[]
  linkToolTarget: (call: ToolCall, shownText: string, workspacePath?: string) => string
  withDisclosure: (
    rows: TranscriptRow[],
    toggleable: boolean,
    expanded: boolean,
    groupIds?: readonly string[],
  ) => TranscriptRow[]
}

export interface ActivitySegmentPlan {
  suppressedThinkingIds: Set<string>
  mergedThinkingByLeadId: Map<string, { durationMs?: number; text: string; sig: string }>
  liveThoughtByGroupLeadId: Map<string, string>
}

const en = () => getLocale() === 'en'

export function isEffectiveToolFailure(block: ToolBlock): boolean {
  if (block.result?.errorKind === 'permission') return false
  if (block.status === 'failed') return true
  return Boolean(block.result && toolResultFailed(block.result))
}

export function explorationPrefixLength(kinds: readonly GroupableCandidateKind[]): number {
  let count = 0
  for (const kind of kinds) {
    if (kind === 'exploration_ok' || kind === 'exploration_err') count++
    else break
  }
  return count
}

export function meetsFullActivityGroupThreshold(
  kinds: readonly GroupableCandidateKind[],
  previewLines?: number,
): boolean {
  return kinds.length >= 3
    || (kinds.length >= 2 && previewLines !== 0 && kinds.every(kind => kind === 'command_ok'))
}

export function classifyGroupCandidate(block: ToolBlock, pendingToolCallId?: string): GroupCandidateKind {
  if (pendingToolCallId && block.call.id === pendingToolCallId) return 'ungroupable'
  if (block.status === 'interrupted') return 'ungroupable'
  if (block.result?.errorKind === 'permission') return 'ungroupable'
  if (block.result?.changeSummary || MUTATING_FILE_TOOLS.has(block.call.name)) return 'ungroupable'

  const isExp = classifyExplorationCall(block.call) !== null
  const failed = isEffectiveToolFailure(block)
  if (isExp) return failed ? 'exploration_err' : 'exploration_ok'
  return failed ? 'ungroupable' : 'command_ok'
}

function activeInlineBullet(blinkBucket: number | null, reducedMotion?: boolean): string {
  if (reducedMotion || blinkBucket === null) return theme.brand(glyphs.bullet)
  return blinkBucket % 2 === 0 ? theme.brand(glyphs.bullet) : theme.muted(glyphs.bullet)
}

function hasNonTelemetryAfter(blocks: readonly Block[], afterIndex: number, pendingToolCallId?: string): boolean {
  for (let i = afterIndex; i < blocks.length; i++) {
    const candidate = blocks[i]!
    if (candidate.kind === 'thinking') continue
    if (candidate.kind === 'tool' && classifyGroupCandidate(candidate, pendingToolCallId) !== 'ungroupable') continue
    if (candidate.kind === 'assistant' && !candidate.text.trim()) continue
    return true
  }
  return false
}

export function collectActivityGroup(
  blocks: readonly Block[],
  startIndex: number,
  suppressedThinkingIds: ReadonlySet<string>,
  pendingToolCallId?: string,
  runBusy?: boolean,
  previewLines?: number,
): { group: ToolBlock[]; nextIndex: number; isActiveGroup: boolean } | null {
  const first = blocks[startIndex]
  if (!first || first.kind !== 'tool') return null
  const firstKind = classifyGroupCandidate(first, pendingToolCallId)
  if (firstKind === 'ungroupable') return null

  const items: Array<{ block: ToolBlock; kind: GroupableCandidateKind; endIdx: number }> = [
    { block: first, kind: firstKind, endIdx: startIndex + 1 },
  ]
  let cursor = startIndex + 1
  while (cursor < blocks.length) {
    const candidate = blocks[cursor]!
    if (candidate.kind === 'thinking' && suppressedThinkingIds.has(candidate.id)) {
      cursor++
      continue
    }
    if (candidate.kind === 'tool') {
      const kind = classifyGroupCandidate(candidate, pendingToolCallId)
      if (kind !== 'ungroupable') {
        cursor++
        items.push({ block: candidate, kind, endIdx: cursor })
        continue
      }
    }
    break
  }

  const kinds = items.map(it => it.kind)
  if (!kinds.some(kind => kind !== 'exploration_err')) return null

  const segmentEnd = cursor
  const anyRunning = items.some(it => it.block.status === 'running')
  const atTail = !hasNonTelemetryAfter(blocks, segmentEnd, pendingToolCallId)
  const isTailActive = atTail && (anyRunning || Boolean(runBusy))

  // State-invariant grouping (same rule active & settled so groups NEVER pop open when prose starts):
  // - >= 3 consecutive groupable tool steps, OR >= 2 consecutive pure commands (unless previewLines === 0)
  // - >= 2 consecutive exploration steps, OR 1 standalone exploration step
  if (meetsFullActivityGroupThreshold(kinds, previewLines)) {
    return { group: items.map(it => it.block), nextIndex: segmentEnd, isActiveGroup: isTailActive }
  }

  const expPrefix = items.slice(0, explorationPrefixLength(kinds))
  if (expPrefix.length >= 2 && expPrefix.some(it => it.kind === 'exploration_ok')) {
    const prefixEnd = expPrefix.at(-1)!.endIdx
    const prefixAtTail = !hasNonTelemetryAfter(blocks, prefixEnd, pendingToolCallId) && prefixEnd === segmentEnd
    return {
      group: expPrefix.map(it => it.block),
      nextIndex: prefixEnd,
      isActiveGroup: prefixAtTail && isTailActive,
    }
  }
  if (items[0]!.kind === 'exploration_ok') {
    const singleEnd = items[0]!.endIdx
    const singleAtTail = !hasNonTelemetryAfter(blocks, singleEnd, pendingToolCallId) && items.length === 1
    return {
      group: [items[0]!.block],
      nextIndex: singleEnd,
      isActiveGroup: singleAtTail && (items[0]!.block.status === 'running' || Boolean(runBusy)),
    }
  }
  return null
}

function singleExplorationVerbs(call: ToolCall): { active: string; settled: string } {
  const category = classifyExplorationCall(call)
  if (en()) {
    switch (call.name) {
      case 'read_file':
      case 'read_tool_result':
        return { active: 'Reading', settled: 'Read' }
      case 'list_directory':
        return { active: 'Listing', settled: 'Listed' }
      case 'search_files':
        return { active: 'Searching files', settled: 'Searched files' }
      case 'search_content':
        return { active: 'Searching', settled: 'Searched' }
      case 'code_navigation':
        return { active: 'Navigating', settled: 'Navigated' }
      default:
        return category === 'read'
          ? { active: 'Reading', settled: 'Read' }
          : category === 'list'
            ? { active: 'Listing', settled: 'Listed' }
            : category === 'search'
              ? { active: 'Searching', settled: 'Searched' }
              : { active: 'Inspecting', settled: 'Inspected' }
    }
  }
  switch (call.name) {
    case 'read_file':
    case 'read_tool_result':
      return { active: '正在读取', settled: '已读取' }
    case 'list_directory':
      return { active: '正在列出', settled: '已列出' }
    case 'search_files':
      return { active: '正在查找', settled: '已查找' }
    case 'search_content':
      return { active: '正在搜索', settled: '已搜索' }
    case 'code_navigation':
      return { active: '正在定位', settled: '已定位' }
    default:
      return category === 'read'
        ? { active: '正在读取', settled: '已读取' }
        : category === 'list'
          ? { active: '正在列出', settled: '已列出' }
          : category === 'search'
            ? { active: '正在搜索', settled: '已搜索' }
            : { active: '正在检查', settled: '已检查' }
  }
}

/**
 * Quiet 1-row trajectory & exploration group modelled on OpenCode `InlineToolRow` / `ActivityGroup`,
 * Antigravity CLI, and Codex CLI `Explored`:
 * - Monotonic 1-row height from first active tool call through settlement (zero `1 -> 2 -> 1` or `11 -> 2` bounce).
 * - Calm breathing `⏺` dot + muted typography while active so it never fights the bottom status spinner or prose.
 * - Expandable in-place via `Ctrl+O`, `Alt+↑/↓` + `Ctrl+O`, or mouse click.
 */
export function explorationGroupRows(
  group: readonly ToolBlock[],
  options: TranscriptPresentationOptions,
  isActiveGroup: boolean,
  blinkBucket: number | null,
  helpers: ActivityGroupHelpers,
  liveThought?: string,
): TranscriptRow[] {
  const { linesFor, linkToolTarget, withDisclosure } = helpers
  const width = Math.max(1, Math.floor(options.width))
  const lead = group[0]!
  const selected = group.some(item => item.id === options.selectedBlockId)
  const requestedExpanded = group.some(item => options.expanded?.has(item.id))
  const connector = theme.muted(glyphs.connector)
  const indent = glyphs.connectorIndent

  const focusHint = (toggleable: boolean, open: boolean) =>
    selected && toggleable
      ? theme.focus(width >= 68 ? `  ${open ? glyphs.collapse : glyphs.expand} Ctrl+O` : ` ${open ? glyphs.collapse : glyphs.expand}`)
      : ''

  if (group.length === 1) {
    const item = lead
    const itemCategory = classifyExplorationCall(item.call)
    const isCommandItem = itemCategory === null
    const verbs = isCommandItem
      ? { active: en() ? 'Running' : '正在执行', settled: en() ? 'Ran' : '已执行' }
      : singleExplorationVerbs(item.call)
    const formattedTarget = isCommandItem
      ? sanitizeTerminalText(compactShellHeaderTarget(toolTarget(item.call, options.workspacePath)).head).replace(/\s+/g, ' ').trim()
      : sanitizeTerminalText(compactExplorationTarget(item.call, options.workspacePath)).replace(/\s+/g, ' ').trim()
    const evidenceText = item.result ? sanitizeTerminalText(toolEvidenceOutput(item.call, item.result)).replace(/\n$/, '') : ''
    const toggleable = Boolean(item.result && evidenceText.trim())
    const expanded = requestedExpanded && toggleable
    const hint = focusHint(toggleable, expanded)

    if (isActiveGroup && !expanded) {
      const marker = activeInlineBullet(blinkBucket, options.reducedMotion)
      const avail = Math.max(0, Math.min(width - 2 - displayWidth(verbs.active) - 3 - displayWidth(hint), 64))
      const shortTarget = formattedTarget && avail > 4 ? truncateAnsi(formattedTarget, avail, '…') : ''
      const linked = shortTarget
        ? (isCommandItem ? theme.muted(shortTarget) : linkToolTarget(item.call, theme.muted(shortTarget), options.workspacePath))
        : ''
      const baseLine = `${marker} ${theme.mutedBold(verbs.active)}${linked ? ` ${linked}` : ''}`
      const liveExtra = liveThought
        ? (en() ? `thinking: ${liveThought}` : `思考：${liveThought}`)
        : (item.liveOutput?.trim()
            ? sanitizeTerminalText(item.liveOutput).split('\n').map(s => s.replace(/\s+/g, ' ').trim()).findLast(Boolean) ?? ''
            : '')
      const remCols = width - displayWidth(baseLine) - displayWidth(hint) - 5
      const extraSuffix = liveExtra && remCols >= 12
        ? `${theme.muted(' · ')}${liveThought ? theme.thinking(truncateAnsi(liveExtra, Math.min(remCols, 48), '…')) : theme.muted(truncateAnsi(liveExtra, Math.min(remCols, 48), '…'))}`
        : theme.muted('…')
      return withDisclosure([{
        id: `${lead.id}:group-header`,
        blockId: lead.id,
        kind: 'tool',
        text: truncateAnsi(`${baseLine}${extraSuffix}${hint}`, width, '…'),
        sourceOffset: -1,
        sourceLine: -1,
      }], toggleable, false)
    }

    const badge = item.result ? sanitizeTerminalText(toolInlineBadge(item.call, item.result)) : ''
    const badgeSuffix = badge ? ` · ${badge}` : ''
    const avail = Math.max(0, Math.min(width - 2 - displayWidth(verbs.settled) - (formattedTarget ? 1 : 0) - displayWidth(badgeSuffix) - displayWidth(hint), 76))
    const shortTarget = formattedTarget && avail > 3 ? truncateAnsi(formattedTarget, avail, '…') : ''
    const linked = shortTarget ? linkToolTarget(item.call, theme.muted(shortTarget), options.workspacePath) : ''
    const settledMarker = theme.muted(glyphs.bullet)
    const settledLine = `${settledMarker} ${theme.muted(verbs.settled)}${linked ? ` ${linked}` : ''}${badgeSuffix ? theme.muted(badgeSuffix) : ''}${hint}`
    const headerRow: TranscriptRow = {
      id: `${lead.id}:group-header`,
      blockId: lead.id,
      kind: 'tool',
      text: truncateAnsi(settledLine, width, '…'),
      sourceOffset: -1,
      sourceLine: -1,
    }
    if (!expanded) return withDisclosure([headerRow], toggleable, false)

    const allEvidence = linesFor(lead, theme.muted(evidenceText), width, connector, indent)
      .map(row => ({ ...row, id: `${lead.id}:exp-single:${row.id}` }))
    const inlineCap = options.previewLines === Infinity ? Infinity : 60
    const bodyRows = allEvidence.length > inlineCap
      ? [
          ...allEvidence.slice(0, inlineCap),
          {
            id: `${lead.id}:exp-single-more`,
            blockId: lead.id,
            kind: 'tool' as const,
            text: truncateAnsi(
              theme.muted(
                en()
                  ? `${indent}… +${allEvidence.length - inlineCap} lines (Alt+O for full transcript)`
                  : `${indent}… +${allEvidence.length - inlineCap} 行（Alt+O 查看会话全文）`,
              ),
              width,
              '…',
            ),
            sourceOffset: 0,
            sourceLine: inlineCap,
          },
        ]
      : allEvidence
    return withDisclosure([headerRow, ...bodyRows], true, true)
  }

  const uniqueReadPaths = new Set<string>()
  let extraReads = 0
  let searches = 0
  let lists = 0
  let inspects = 0
  let commands = 0
  let latestHint = ''

  for (const item of group) {
    const category = classifyExplorationCall(item.call)
    if (category === null) {
      commands++
      const head = compactShellHeaderTarget(toolTarget(item.call, options.workspacePath)).head
      const cleanHead = sanitizeTerminalText(head).replace(/\s+/g, ' ').trim()
      if (cleanHead) latestHint = cleanHead
      continue
    }
    if (category === 'read') {
      const p = typeof item.call.arguments.path === 'string' ? item.call.arguments.path.trim() : ''
      if (p) uniqueReadPaths.add(p)
      else extraReads++
    } else if (category === 'search') {
      searches++
    } else if (category === 'list') {
      lists++
    } else {
      inspects++
    }
    const compact = sanitizeTerminalText(compactExplorationTarget(item.call, options.workspacePath)).replace(/\s+/g, ' ').trim()
    if (compact) latestHint = compact
  }
  const reads = uniqueReadPaths.size + extraReads
  const pureCommands = reads + searches + lists + inspects === 0
  const expanded = requestedExpanded
  const hint = focusHint(true, expanded)
  const groupIds = group.map(item => item.id)

  const formatCounts = (): string => {
    const num = (n: number) => theme.mutedBold(String(n))
    const word = (s: string) => theme.muted(s)
    if (en()) {
      const parts = [
        reads ? `${word('Read ')}${num(reads)}${word(reads === 1 ? ' file' : ' files')}` : '',
        searches ? `${word('searched ')}${num(searches)}${word(searches === 1 ? ' pattern' : ' patterns')}` : '',
        lists ? `${word('listed ')}${num(lists)}${word(lists === 1 ? ' dir' : ' dirs')}` : '',
        inspects ? `${word('inspected ')}${num(inspects)}${word(inspects === 1 ? ' item' : ' items')}` : '',
        commands ? `${word('ran ')}${num(commands)}${word(commands === 1 ? ' command' : ' commands')}` : '',
      ].filter(Boolean)
      return parts.join(word(', '))
    }
    const parts = [
      reads ? `${word('读取 ')}${num(reads)}${word(' 个文件')}` : '',
      searches ? `${word('搜索 ')}${num(searches)}${word(' 处')}` : '',
      lists ? `${word('列出 ')}${num(lists)}${word(' 个目录')}` : '',
      inspects ? `${word('检查 ')}${num(inspects)}${word(' 项')}` : '',
      commands ? `${word(pureCommands ? '运行 ' : '执行 ')}${num(commands)}${word(' 条命令')}` : '',
    ].filter(Boolean)
    return parts.join(word('，'))
  }

  if (isActiveGroup && !expanded) {
    const marker = activeInlineBullet(blinkBucket, options.reducedMotion)
    const leadWord = theme.mutedBold(
      pureCommands
        ? (en() ? 'Running' : '正在执行')
        : (en() ? 'Exploring' : '正在探索'),
    )
    const clauses = formatCounts()
    const baseHeader = `${marker} ${leadWord}${clauses ? ` ${theme.muted('·')} ${clauses}` : ''}`
    const liveDetail = liveThought
      ? (en() ? `thinking: ${liveThought}` : `思考：${liveThought}`)
      : latestHint
    const remCols = width - displayWidth(baseHeader) - displayWidth(hint) - 4
    const tailSuffix = liveDetail && remCols >= 10
      ? `${theme.muted(' · ')}${liveThought ? theme.thinking(truncateAnsi(liveDetail, Math.min(remCols, 52), '…')) : theme.muted(truncateAnsi(liveDetail, Math.min(remCols, 48), '…'))}`
      : theme.muted('…')
    return withDisclosure([{
      id: `${lead.id}:group-header`,
      blockId: lead.id,
      kind: 'tool',
      text: truncateAnsi(`${baseHeader}${tailSuffix}${hint}`, width, '…'),
      sourceOffset: -1,
      sourceLine: -1,
    }], true, false, groupIds)
  }

  const settledMarker = theme.muted(glyphs.bullet)
  const settledLead = theme.muted(
    pureCommands
      ? (en() ? 'Executed · ' : '已执行 · ')
      : (en() ? 'Explored · ' : '已探索 · '),
  )
  const settledBody = formatCounts()
  const settledHeader = `${settledMarker} ${settledLead}${settledBody}${hint}`
  const headerRow: TranscriptRow = {
    id: `${lead.id}:group-header`,
    blockId: lead.id,
    kind: 'tool',
    text: truncateAnsi(settledHeader, width, '…'),
    sourceOffset: -1,
    sourceLine: -1,
  }
  if (!expanded) return withDisclosure([headerRow], true, false, groupIds)

  const detailRows: TranscriptRow[] = group.map((item, idx) => {
    const itemCat = classifyExplorationCall(item.call)
    const itemVerb = toolTitle(item.call, options.workspacePath).verb
    const compactTarget = itemCat
      ? compactExplorationTarget(item.call, options.workspacePath)
      : compactShellHeaderTarget(toolTarget(item.call, options.workspacePath)).head
    const rawTarget = truncateAnsi(sanitizeTerminalText(compactTarget).replace(/\s+/g, ' ').trim(), 68, '…')
    const linked = linkToolTarget(item.call, rawTarget, options.workspacePath)
    const itemFailed = isEffectiveToolFailure(item)
    const errText = itemFailed && item.result
      ? truncateAnsi(sanitizeTerminalText(toolResultSummary(item.call, item.result).text), 44, '…')
      : (en() ? 'failed' : '失败')
    const badge = !itemFailed
      ? (item.result ? sanitizeTerminalText(toolInlineBadge(item.call, item.result)) : (en() ? 'running…' : '进行中…'))
      : ''
    const statusSuffix = itemFailed
      ? ` ${theme.muted('·')} ${theme.error(`${glyphs.cross} ${errText}`)}`
      : (badge ? theme.muted(` · ${badge}`) : '')
    const linePrefix = idx === 0 ? connector : indent
    const lineContent = `${theme.mutedBold(sanitizeTerminalText(itemVerb))}${linked ? ` ${theme.muted(linked)}` : ''}${statusSuffix}`
    return {
      id: `${lead.id}:group-item:${item.id}`,
      blockId: lead.id,
      kind: 'tool',
      text: truncateAnsi(linePrefix + lineContent, width, '…'),
      sourceOffset: 0,
      sourceLine: idx,
    }
  })
  return withDisclosure([headerRow, ...detailRows], true, true, groupIds)
}

export function latestStreamingThoughtPreview(source: string): string {
  const lines = sanitizeTerminalText(source).split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(/^\s*(?:#{1,6}|[-*+]|[0-9]+\.)\s+/, '')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned
  }
  return ''
}

/**
 * Chronological segment-scoped reasoning & activity consolidation:
 * - Never merges thinking across assistant prose or standalone action/error cards.
 * - Within a post-prose tool segment, folds intermediate thoughts into that segment's
 *   ActivityGroup and surfaces active streaming thoughts at the bottom.
 */
export function planActivitySegments(
  blocks: readonly Block[],
  options: TranscriptPresentationOptions,
  clock: number,
): ActivitySegmentPlan {
  const suppressedThinkingIds = new Set<string>()
  const mergedThinkingByLeadId = new Map<string, { durationMs?: number; text: string; sig: string }>()
  const liveThoughtByGroupLeadId = new Map<string, string>()

  type SegmentItem =
    | { kind: 'thinking'; block: ThinkingBlock; index: number }
    | { kind: 'tool'; block: ToolBlock; candidate: GroupableCandidateKind; index: number }

  let currentSegment: SegmentItem[] = []
  let isOpeningSegment = true

  const mergeThinkingSlice = (slice: ThinkingBlock[]) => {
    if (slice.length < 2) return
    const lead = slice[0]!
    const followers = slice.slice(1)
    if (followers.some(item => options.expanded?.has(item.id) || item.interrupted)) return
    let totalDuration = 0
    let hasDuration = false
    const texts: string[] = []
    for (const item of slice) {
      const itemDuration = item.active && item.startedAt !== undefined
        ? Math.max(0, clock - item.startedAt)
        : item.durationMs
      if (itemDuration !== undefined) {
        totalDuration += itemDuration
        hasDuration = true
      }
      if (item.text.trim()) texts.push(item.text.trim())
    }
    for (const follower of followers) suppressedThinkingIds.add(follower.id)
    mergedThinkingByLeadId.set(lead.id, {
      ...(hasDuration ? { durationMs: totalDuration } : {}),
      text: texts.join('\n\n'),
      sig: `${slice.length}:${Math.floor(totalDuration / 1_000)}:${texts.reduce((n, s) => n + s.length, 0)}`,
    })
  }

  const flushSegment = () => {
    if (!currentSegment.length) return
    const thinkings = currentSegment.filter((it): it is Extract<SegmentItem, { kind: 'thinking' }> => it.kind === 'thinking')
    const tools = currentSegment.filter((it): it is Extract<SegmentItem, { kind: 'tool' }> => it.kind === 'tool')

    if (!tools.length) {
      mergeThinkingSlice(thinkings.map(it => it.block))
      currentSegment = []
      return
    }

    const firstTool = tools[0]!
    const kinds = tools.map(it => it.candidate)
    const hasNonErrTool = kinds.some(kind => kind !== 'exploration_err')
    const expPrefixLen = explorationPrefixLength(kinds)
    const formsCompressedGroup = hasNonErrTool && (
      meetsFullActivityGroupThreshold(kinds, options.previewLines)
      || (expPrefixLen === kinds.length && kinds.some(kind => kind === 'exploration_ok'))
    )

    const lastSegItem = currentSegment.at(-1)!
    const trailingActiveThought = lastSegItem.kind === 'thinking' && lastSegItem.block.active
      ? (latestStreamingThoughtPreview(lastSegItem.block.text) || '…')
      : ''

    if (!isOpeningSegment && formsCompressedGroup) {
      const foldable = thinkings.filter(it => !options.expanded?.has(it.block.id) && !it.block.interrupted)
      if (foldable.length === thinkings.length) {
        for (const it of foldable) suppressedThinkingIds.add(it.block.id)
        if (trailingActiveThought) {
          liveThoughtByGroupLeadId.set(firstTool.block.id, trailingActiveThought)
        }
        currentSegment = []
        return
      }
    }

    const preToolThoughts = thinkings.filter(it => it.index < firstTool.index).map(it => it.block)
    const postToolThoughts = thinkings.filter(it => it.index > firstTool.index).map(it => it.block)

    if (preToolThoughts.length > 0 && formsCompressedGroup) {
      const allSegThoughts = [...preToolThoughts, ...postToolThoughts]
      const settledPost = postToolThoughts.filter(b => !b.active)
      const activePost = postToolThoughts.filter(b => b.active && !options.expanded?.has(b.id) && !b.interrupted)
      mergeThinkingSlice([...preToolThoughts, ...settledPost])
      for (const b of activePost) suppressedThinkingIds.add(b.id)
      if (trailingActiveThought && allSegThoughts.length > preToolThoughts.length) {
        liveThoughtByGroupLeadId.set(firstTool.block.id, trailingActiveThought)
      }
    } else {
      mergeThinkingSlice(preToolThoughts)
      if (formsCompressedGroup) {
        for (const b of postToolThoughts) {
          if (!options.expanded?.has(b.id) && !b.interrupted) suppressedThinkingIds.add(b.id)
        }
        if (trailingActiveThought) {
          liveThoughtByGroupLeadId.set(firstTool.block.id, trailingActiveThought)
        }
      } else {
        mergeThinkingSlice(postToolThoughts)
      }
    }
    currentSegment = []
  }

  for (let i = 0; i < blocks.length; i++) {
    const item = blocks[i]!
    if (item.kind === 'user') {
      flushSegment()
      isOpeningSegment = true
      continue
    }
    if (item.kind === 'divider' || item.kind === 'notice' || item.kind === 'detail') {
      flushSegment()
      isOpeningSegment = false
      continue
    }
    if (item.kind === 'assistant') {
      if (item.text.trim()) {
        flushSegment()
        isOpeningSegment = false
      }
      continue
    }
    if (item.kind === 'thinking') {
      currentSegment.push({ kind: 'thinking', block: item, index: i })
      continue
    }
    if (item.kind === 'tool') {
      const cand = classifyGroupCandidate(item, options.pendingToolCallId)
      if (cand === 'ungroupable') {
        flushSegment()
        isOpeningSegment = false
      } else {
        currentSegment.push({ kind: 'tool', block: item, candidate: cand, index: i })
      }
    }
  }
  flushSegment()

  return { suppressedThinkingIds, mergedThinkingByLeadId, liveThoughtByGroupLeadId }
}
