import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Lexer, walkTokens } from 'marked'
import type { ToolCall } from '@fluxos/contracts/agentTypes'
import { getLocale, t } from '../i18n'
import { displayWidth, stripAnsi, truncateAnsi, wrapAnsi } from '../terminal/index.js'
import { markdownBlockSeparator, renderMarkdown } from './markdown.js'
import { runningToolBullet } from './motion.js'
import { highlightCodeLine, inferLanguageFromPath } from './syntax.js'
import { glyphs, osc8Link, theme } from './theme.js'
import {
  classifyExplorationCall,
  compactExplorationTarget,
  compactShellHeaderTarget,
  isBenignExplorationExit,
  isCompactRetrieval,
  resultDiff,
  sanitizeTerminalText,
  toolEvidenceOutput,
  toolInlineBadge,
  toolResultFailed,
  toolResultSummary,
  toolTarget,
  toolTitle,
  type DiffPreviewLine,
} from './toolPresentation.js'
import type { Block, TranscriptState } from './transcript.js'

export interface TranscriptRow {
  id: string
  blockId: string
  kind: Block['kind'] | 'gap'
  text: string
  sourceOffset: number
  sourceLine: number
  toggleable?: boolean
  expanded?: boolean
  groupIds?: readonly string[]
}

export interface TranscriptPresentationOptions {
  width: number
  expanded?: ReadonlySet<string>
  selectedBlockId?: string
  now?: number
  spinnerFrame?: number
  reducedMotion?: boolean
  previewLines?: number
  workspacePath?: string
  pendingToolCallId?: string
  runBusy?: boolean
}

type SourceChunk = {
  source: string
  start: number
  end: number
  type: string
  definitions: string[]
  rendered?: { width: number; text: string }
}

type MarkdownState = {
  source: string
  streaming: boolean
  chunks: SourceChunk[]
  stableCount: number
  references: string
}

type CacheEntry = {
  block: Block
  key: string
  rows: TranscriptRow[]
  markdown?: MarkdownState
}

const en = () => getLocale() === 'en'
const seconds = (value: number | undefined) => Math.max(0, Math.round((value ?? 0) / 1_000))

function markdownState(source: string, streaming: boolean, previous?: MarkdownState): MarkdownState {
  if (previous?.source === source && previous.streaming === streaming) return previous
  const append = streaming && previous?.streaming && source.startsWith(previous.source)
  let chunks = append ? previous.chunks.slice(0, previous.stableCount) : []
  let cursor = chunks.at(-1)?.end ?? 0
  const tail = source.slice(cursor)
  const tokens = new Lexer({ gfm: true }).lex(tail)
  let html = false
  for (const token of tokens) {
    const start = cursor
    cursor += token.raw.length
    if (token.type === 'space') continue
    const definitions: string[] = []
    walkTokens([token], item => { if (item.type === 'def') definitions.push(item.raw) })
    if (html) {
      const chunk = chunks.at(-1)!
      chunks[chunks.length - 1] = {
        ...chunk,
        source: source.slice(chunk.start, cursor),
        end: cursor,
        definitions: [...chunk.definitions, ...definitions],
        rendered: undefined,
      }
      continue
    }
    html = token.type === 'html'
    const old = previous?.chunks.find(
      chunk => chunk.start === start && chunk.end === cursor && chunk.source === token.raw && chunk.type === token.type,
    )
    chunks.push(old && streaming === previous?.streaming ? old : { source: token.raw, start, end: cursor, type: token.type, definitions })
  }
  const references = chunks.flatMap(chunk => chunk.definitions).join('\n')
  if (references !== previous?.references) chunks = chunks.map(chunk => ({ ...chunk, rendered: undefined }))
  const htmlAt = chunks.findIndex(chunk => chunk.type === 'html')
  const semantic = chunks.map((chunk, index) => ({ chunk, index })).filter(({ chunk }) => chunk.type !== 'def')
  const mutableStart = semantic[Math.max(0, semantic.length - 2)]?.index ?? 0
  return {
    source,
    streaming,
    chunks,
    references,
    stableCount: streaming ? Math.max(0, Math.min(mutableStart, htmlAt < 0 ? chunks.length : htmlAt)) : 0,
  }
}

function linesFor(
  block: Block,
  text: string,
  width: number,
  prefix = '',
  rest = ' '.repeat(displayWidth(prefix)),
  sourceStart = 0,
  sourceLineStart = 0,
  preserveIndent = false,
): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  const logical = text.split('\n')
  let logicalOffset = 0
  const railPattern = new RegExp(`^(?:\\x1b\\[[0-9;:]*m)*  ${glyphs.quoteBar} (?:\\x1b\\[[0-9;:]*m)*`)

  for (let line = 0; line < logical.length; line++) {
    const value = logical[line]!
    const initial = line === 0 ? prefix : rest

    let codeRail = ''
    let remainder = value
    if (preserveIndent) {
      const match = railPattern.exec(value)
      if (match) {
        codeRail = match[0]
        remainder = value.slice(codeRail.length)
      }
    }

    const plainRemainder = stripAnsi(remainder)
    const leadingSpaces = preserveIndent ? (/^[ \t]+/.exec(plainRemainder)?.[0] ?? '') : ''
    const afterLeadingPlain = plainRemainder.slice(leadingSpaces.length)
    const listMarker = preserveIndent ? (/^(?:[•◦*-] |[0-9]+\. )/.exec(afterLeadingPlain)?.[0] ?? '') : ''

    // Extract styled body after leading indent & list marker when preserving hanging indent.
    const bodyText = preserveIndent && !codeRail && (leadingSpaces || listMarker)
      ? sliceAnsiAfterPrefix(remainder, leadingSpaces.length + listMarker.length)
      : codeRail && leadingSpaces
        ? sliceAnsiAfterPrefix(remainder, leadingSpaces.length)
        : remainder

    const maxIndent = Math.max(0, width - Math.max(displayWidth(initial), displayWidth(rest)) - displayWidth(codeRail) - 2)
    const safeLeading = truncateAnsi(leadingSpaces, maxIndent)
    const safeHanging = truncateAnsi(leadingSpaces + ' '.repeat(displayWidth(listMarker)), maxIndent)

    const firstPrefix = initial + codeRail + safeLeading + listMarker
    const continuation = rest + codeRail + safeHanging
    const available = Math.max(1, width - Math.max(displayWidth(firstPrefix), displayWidth(continuation)))
    const wrapped = wrapAnsi(bodyText, available)

    let offset = 0
    for (let part = 0; part < wrapped.length; part++) {
      const fragment = wrapped[part]!
      const character = part ? leadingSpaces.length + listMarker.length + offset : 0
      const sourceOffset = sourceStart + logicalOffset + character
      rows.push({
        id: `${block.id}:source:${sourceStart}:line:${line}:char:${character}`,
        blockId: block.id,
        kind: block.kind,
        text: truncateAnsi((part === 0 ? firstPrefix : continuation) + fragment, width),
        sourceOffset,
        sourceLine: sourceLineStart + line,
      })
      offset += stripAnsi(fragment).length
    }
    logicalOffset += stripAnsi(value).length + 1
  }
  return rows
}

/* eslint-disable no-control-regex -- Skip SGR codes when slicing plain prefix chars. */
function sliceAnsiAfterPrefix(styled: string, plainCharsToSkip: number): string {
  if (plainCharsToSkip <= 0) return styled
  let skipped = 0
  let index = 0
  let prefixSgr = ''
  while (index < styled.length && skipped < plainCharsToSkip) {
    if (styled.charCodeAt(index) === 0x1b) {
      const sgr = /^\x1b\[[0-9;:]*m/.exec(styled.slice(index))?.[0]
      if (sgr) {
        prefixSgr += sgr
        index += sgr.length
        continue
      }
    }
    const point = styled.codePointAt(index)!
    const step = point > 0xffff ? 2 : 1
    skipped += step
    index += step
  }
  return prefixSgr + styled.slice(index)
}
/* eslint-enable no-control-regex */

function markdownRows(
  block: Block,
  source: string,
  width: number,
  streaming: boolean,
  previous?: MarkdownState,
  prefix = '',
  rest = '  ',
): { rows: TranscriptRow[]; markdown: MarkdownState } {
  const markdown = markdownState(sanitizeTerminalText(source), streaming, previous)
  const rows: TranscriptRow[] = []
  let preceding: SourceChunk | undefined
  const contentWidth = Math.max(1, width - Math.max(displayWidth(prefix), displayWidth(rest)))

  for (const chunk of markdown.chunks) {
    if (!chunk.rendered || chunk.rendered.width !== contentWidth) {
      chunk.rendered = {
        width: contentWidth,
        text: renderMarkdown(chunk.source + (markdown.references ? `\n\n${markdown.references}` : ''), { width: contentWidth }),
      }
    }
    if (!stripAnsi(chunk.rendered.text).trim()) continue
    const between = preceding ? (preceding.source.match(/\n+$/)?.[0] ?? '') + markdown.source.slice(preceding.end, chunk.start) : ''
    if (preceding && markdownBlockSeparator(preceding.type, chunk.type, between) === '\n\n') {
      rows.push({
        id: `${block.id}:markdown-gap:${chunk.start}`,
        blockId: block.id,
        kind: 'gap',
        text: '',
        sourceOffset: chunk.start,
        sourceLine: markdown.source.slice(0, chunk.start).split('\n').length - 1,
      })
    }
    const startLine = markdown.source.slice(0, chunk.start).split('\n').length - 1
    const preserve = chunk.type === 'code' || chunk.type === 'list'
    for (const row of linesFor(block, chunk.rendered.text, width, rows.length ? rest : prefix, rest, chunk.start, startLine, preserve)) {
      rows.push(row)
    }
    preceding = chunk
  }
  return { rows, markdown }
}

/** Formats a structured diff line with padded line numbers, syntax coloring, word-level spans, and row background tint. */
export function renderDiffLine(line: DiffPreviewLine, availableWidth: number, lang?: string): string {
  if (line.kind === 'gap') return theme.muted('    ⋯')
  const numberText = (line.line === undefined ? '' : String(line.line)).padStart(4)
  if (line.kind === 'context') {
    const raw = sanitizeTerminalText(line.text)
    const colored = lang ? highlightCodeLine(raw, lang) : raw
    return truncateAnsi(`${theme.muted(numberText)}   ${theme.muted(colored)}`, availableWidth, '…')
  }
  const isAdd = line.kind === 'add'
  const sign = isAdd ? '+' : '-'
  const paintFg = isAdd ? theme.add : theme.remove
  const paintWord = isAdd ? theme.diffAddWord : theme.diffRemoveWord
  const paintRow = isAdd ? theme.diffAddSurface : theme.diffRemoveSurface
  const diffMode = isAdd ? 'add' : 'remove'

  const body = line.spans
    ? line.spans.map(span => {
        const safe = sanitizeTerminalText(span.text)
        if (span.highlight) return paintWord(paintFg(safe))
        return paintFg(lang ? highlightCodeLine(safe, lang, { onDiffSurface: diffMode }) : safe)
      }).join('')
    : paintFg(
        lang
          ? highlightCodeLine(sanitizeTerminalText(line.text), lang, { onDiffSurface: diffMode })
          : sanitizeTerminalText(line.text),
      )

  const content = `${theme.muted(numberText)} ${paintFg(sign)} ${body}`
  return paintRow(content, Math.max(1, availableWidth))
}

const FILE_LINK_TOOLS = new Set([
  'read_file', 'write_file', 'replace_file', 'edit_file', 'multi_edit', 'apply_patch', 'list_directory',
])

function linkToolTarget(call: ToolCall, shownText: string, workspacePath?: string): string {
  if (!shownText || !FILE_LINK_TOOLS.has(call.name)) return shownText
  const rawPath = typeof call.arguments.path === 'string' ? call.arguments.path.trim() : ''
  if (!rawPath || rawPath.includes('\n')) return shownText
  const resolved = isAbsolute(rawPath) ? rawPath : workspacePath ? resolve(workspacePath, rawPath) : ''
  if (!resolved) return shownText
  try {
    return osc8Link(shownText, pathToFileURL(resolved).href)
  } catch {
    return shownText
  }
}

function formatChangeSummaryText(
  change: NonNullable<NonNullable<Extract<Block, { kind: 'tool' }>['result']>['changeSummary']>,
): string {
  if (change.operation === 'delete') {
    return change.removedLines
      ? (en()
          ? `Deleted ${theme.heading(String(change.removedLines))} ${change.removedLines === 1 ? 'line' : 'lines'}`
          : `${theme.muted('已删除')} ${theme.heading(String(change.removedLines))} ${theme.muted('行')}`)
      : theme.muted(en() ? 'Deleted' : '已删除')
  }
  const isCreate = Boolean(change.createdNewFile || (change.operation === 'write' && !change.removedLines && !change.before))
  if (isCreate) {
    const count = change.addedLines ?? 0
    return count > 0
      ? (en()
          ? `${theme.muted('Wrote')} ${theme.heading(String(count))} ${theme.muted(count === 1 ? 'line' : 'lines')}`
          : `${theme.muted('已写入')} ${theme.heading(String(count))} ${theme.muted('行')}`)
      : theme.muted(en() ? 'Created file' : '已创建文件')
  }
  const parts: string[] = []
  if (change.addedLines) {
    parts.push(
      en()
        ? `${theme.muted('Added')} ${theme.heading(String(change.addedLines))} ${theme.muted(change.addedLines === 1 ? 'line' : 'lines')}`
        : `${theme.muted('新增')} ${theme.heading(String(change.addedLines))} ${theme.muted('行')}`,
    )
  }
  if (change.removedLines) {
    parts.push(
      en()
        ? `${theme.muted(parts.length ? 'removed' : 'Removed')} ${theme.heading(String(change.removedLines))} ${theme.muted(change.removedLines === 1 ? 'line' : 'lines')}`
        : `${theme.muted('删除')} ${theme.heading(String(change.removedLines))} ${theme.muted('行')}`,
    )
  }
  return parts.join(theme.muted(en() ? ', ' : '，')) || theme.muted(en() ? 'Updated' : '已更新')
}

function withDisclosure(
  rows: TranscriptRow[],
  toggleable: boolean,
  expanded: boolean,
  groupIds?: readonly string[],
): TranscriptRow[] {
  if (!toggleable) return rows
  return rows.map(row => ({
    ...row,
    toggleable: true,
    expanded,
    ...(groupIds && groupIds.length > 1 ? { groupIds } : {}),
  }))
}

function toolRows(block: Extract<Block, { kind: 'tool' }>, options: TranscriptPresentationOptions): TranscriptRow[] {
  const { width } = options
  const selected = options.selectedBlockId === block.id
  const requestedExpanded = options.expanded?.has(block.id) ?? false
  const title = toolTitle(block.call, options.workspacePath)
  const rawTarget = toolTarget(block.call, options.workspacePath)
  const result = block.result
  const summary = result ? toolResultSummary(block.call, result) : undefined
  const diff = result ? resultDiff(result, Infinity) : []
  const declined = result?.errorKind === 'permission'
  const benignExit = isBenignExplorationExit(block.call, result)
  const output = result ? sanitizeTerminalText(declined ? result.output : toolEvidenceOutput(block.call, result)) : ''
  const command = result?.data?.kind === 'command' ? result.data : undefined
  const isShellCall = block.call.name === 'run_command' || Boolean(command)
  const shellHeader = isShellCall ? compactShellHeaderTarget(rawTarget) : undefined
  const target = shellHeader
    ? sanitizeTerminalText(shellHeader.head).replace(/\s+/g, ' ').trim()
    : sanitizeTerminalText(rawTarget).replace(/\s+/g, ' ').trim()
  const scriptExtraLines = shellHeader?.extraLines ?? 0
  const failed = block.status === 'failed' && !declined && !benignExit
  const interrupted = block.status === 'interrupted'

  const elapsedMs = (options.spinnerFrame ?? 0) * 50
  const marker = block.status === 'running'
    ? runningToolBullet(elapsedMs, options.reducedMotion)
    : declined || interrupted
      ? theme.muted(glyphs.bullet)
      : failed
        ? theme.error(glyphs.bullet)
        : theme.ok(glyphs.bullet)

  const exit = command?.process.state === 'exited' ? command.process.exitCode : undefined
  const status = declined
    ? (en() ? '· Denied' : '· 已拒绝')
    : interrupted
      ? (en() ? '· Interrupted' : '· 已中断')
      : failed
        ? (typeof exit === 'number' ? (en() ? `· Exit code ${exit}` : `· 退出码 ${exit}`) : (en() ? '· Failed' : '· 失败'))
        : command?.process.state === 'running'
          ? (en() ? '· background' : '· 后台运行')
          : ''
  const statusPaint = declined ? theme.muted : failed ? theme.error : interrupted ? theme.warning : theme.muted
  const statusText = status ? statusPaint(status) : ''
  const verb = theme.heading(sanitizeTerminalText(title.verb))

  const connector = theme.muted(glyphs.connector)
  const indent = glyphs.connectorIndent
  const evidenceWidth = Math.max(1, width - displayWidth(indent))

  const metadata: string[] = []
  if (command?.cwd && (!options.workspacePath || resolve(command.cwd) !== resolve(options.workspacePath))) {
    metadata.push(`${en() ? 'cwd' : '目录'}: ${sanitizeTerminalText(command.cwd)}`)
  }

  const diffLang = inferLanguageFromPath(
    result?.changeSummary?.path ?? (typeof block.call.arguments.path === 'string' ? block.call.arguments.path : undefined),
  )

  const hasChange = Boolean(result?.changeSummary && !failed && !interrupted && !declined)
  const compactInline = Boolean(result && !failed && !interrupted && !declined && !hasChange && isCompactRetrieval(block.call))

  const buildChangeRows = (limit: number, context: string[] = []): { rows: TranscriptRow[]; truncated: boolean } => {
    const rows: TranscriptRow[] = []
    let firstLine = true
    for (const meta of context) {
      const rendered = linesFor(block, theme.muted(meta), width, firstLine ? connector : indent, indent)
      for (const row of rendered) rows.push({ ...row, id: `${block.id}:meta:${row.id}` })
      firstLine = false
    }
    if (result?.changeSummary) {
      const summaryFormatted = formatChangeSummaryText(result.changeSummary)
      rows.push({
        id: `${block.id}:change-summary`,
        blockId: block.id,
        kind: 'tool',
        text: truncateAnsi((firstLine ? connector : indent) + summaryFormatted, width, '…'),
        sourceOffset: 0,
        sourceLine: 0,
      })
      firstLine = false
    }
    if (result?.changeSummary?.operation === 'delete' || !diff.length || limit <= 0) {
      return { rows, truncated: diff.length > 0 && limit <= 0 }
    }
    // Smart N+1 rule: never replace a single final diff line with "... +1 line".
    const effectiveLimit = Number.isFinite(limit) && diff.length === limit + 1 ? limit + 1 : limit
    const shown = Number.isFinite(effectiveLimit) ? diff.slice(0, effectiveLimit) : diff
    shown.forEach((line, index) => {
      rows.push({
        id: `${block.id}:change:${index}`,
        blockId: block.id,
        kind: 'tool',
        text: indent + renderDiffLine(line, evidenceWidth, diffLang),
        sourceOffset: 0,
        sourceLine: index,
      })
    })
    const hiddenCount = diff.length - shown.length
    if (hiddenCount > 0) {
      const moreLabel = en() ? `${indent}… +${hiddenCount} lines` : `${indent}… +${hiddenCount} 行变更`
      rows.push({
        id: `${block.id}:change-more`,
        blockId: block.id,
        kind: 'tool',
        text: truncateAnsi(theme.muted(moreLabel), width, '…'),
        sourceOffset: 0,
        sourceLine: shown.length,
      })
    }
    return { rows, truncated: hiddenCount > 0 }
  }

  const buildFullRows = (context: string[]): TranscriptRow[] => {
    if (hasChange) return buildChangeRows(Infinity, context).rows
    const rows: TranscriptRow[] = []
    let firstResult = true
    const appendEvidence = (value: string, section: string, paint = (text: string) => text) => {
      if (!value) return
      const rendered = linesFor(block, paint(value.replace(/\n$/, '')), width, firstResult ? connector : indent, indent)
      for (const row of rendered) rows.push({ ...row, id: `${block.id}:${section}:${row.id}` })
      firstResult = false
    }
    appendEvidence(context.join('\n'), 'metadata', theme.muted)
    appendEvidence(output, 'output', failed ? theme.error : text => text)
    if (result && !rows.length) appendEvidence(en() ? '(No output)' : '（无输出）', 'empty', theme.muted)
    return rows
  }

  let inlineDetail = ''
  if (compactInline && result) {
    const badge = sanitizeTerminalText(toolInlineBadge(block.call, result))
    if (badge) inlineDetail = theme.muted(`· ${badge}`)
  } else if (scriptExtraLines > 0 && !failed && !declined && !interrupted) {
    inlineDetail = theme.muted(en() ? `· ${scriptExtraLines + 1}-line script` : `· ${scriptExtraLines + 1} 行脚本`)
  }

  let collapsed: TranscriptRow[] = []
  let diffTruncated = false
  let anyLineClipped = false
  if (declined || compactInline) {
    collapsed = []
  } else if (hasChange) {
    if (options.previewLines === 0) {
      collapsed = []
      diffTruncated = diff.length > 0
    } else {
      const diffBudget = options.previewLines !== undefined ? Math.max(1, options.previewLines) : 8
      const built = buildChangeRows(diffBudget)
      collapsed = built.rows
      diffTruncated = built.truncated
    }
  } else if (!result && block.status === 'running' && block.liveOutput?.trim()) {
    const lastLive = sanitizeTerminalText(block.liveOutput)
      .split('\n')
      .map(line => line.replace(/\s+/g, ' ').trim())
      .findLast(line => line.length > 0 && !/^(?:Process exited with code \d+|log:\s*\S*runtime_shell_)/i.test(line))
    if (lastLive) {
      const liveBudget = Math.max(4, Math.min(evidenceWidth, 96))
      collapsed = [{
        id: `${block.id}:live:0`,
        blockId: block.id,
        kind: 'tool',
        text: `${connector}${theme.muted(truncateAnsi(lastLive, liveBudget, '…'))}`,
        sourceOffset: -1,
        sourceLine: -1,
      }]
    }
  } else if (result) {
    if (!output.trim() && !failed) {
      collapsed = []
    } else {
      const rawPreview = (output || (en() ? '(No output)' : '（无输出）')).replace(/\n$/, '')
      const logicalLines = rawPreview.split('\n')
      const previewLineCap = Math.max(1, Math.min(evidenceWidth, 108))
      const paintPreview = failed ? theme.error : theme.muted
      let charOffset = 0
      const evidence: TranscriptRow[] = logicalLines.map((rawLine, idx) => {
        const safeLine = rawLine.replace(/\t/g, '  ')
        if (displayWidth(safeLine) > previewLineCap) anyLineClipped = true
        const clipped = truncateAnsi(safeLine, previewLineCap, '…')
        const rowPrefix = idx === 0 ? connector : indent
        const row: TranscriptRow = {
          id: `${block.id}:preview:line:${idx}`,
          blockId: block.id,
          kind: 'tool',
          text: truncateAnsi(`${rowPrefix}${paintPreview(clipped)}`, width, '…'),
          sourceOffset: charOffset,
          sourceLine: idx,
        }
        charOffset += rawLine.length + 1
        return row
      })
      const explicitBudget = options.previewLines
      // Show 3 logical lines above the fold (or all 4 when total is 4 so row 4 is never wasted on "... +1 line"),
      // muted in subordinate gray and single-line capped so long JSON/JS outputs never form wide white walls.
      if (explicitBudget !== undefined) {
        const cap = Math.max(0, explicitBudget)
        if (evidence.length <= cap) {
          collapsed = evidence
        } else if (cap > 0) {
          const shown = Math.max(1, cap - 1)
          collapsed = evidence.slice(0, shown)
          const hiddenCount = evidence.length - shown
          const moreText = en() ? `${indent}… +${hiddenCount} lines` : `${indent}… +${hiddenCount} 行`
          collapsed.push({
            id: `${block.id}:preview-more`,
            blockId: block.id,
            kind: 'tool',
            text: truncateAnsi(theme.muted(moreText), width, '…'),
            sourceOffset: evidence[shown]?.sourceOffset ?? 0,
            sourceLine: evidence[shown]?.sourceLine ?? 0,
          })
        }
      } else if (evidence.length <= 4) {
        collapsed = evidence
      } else {
        const shown = 3
        collapsed = evidence.slice(0, shown)
        const hiddenCount = evidence.length - shown
        const moreText = en() ? `${indent}… +${hiddenCount} lines` : `${indent}… +${hiddenCount} 行`
        collapsed.push({
          id: `${block.id}:preview-more`,
          blockId: block.id,
          kind: 'tool',
          text: truncateAnsi(theme.muted(moreText), width, '…'),
          sourceOffset: evidence[shown]?.sourceOffset ?? 0,
          sourceLine: evidence[shown]?.sourceLine ?? 0,
        })
      }
    }
  }

  let fullRows = buildFullRows(metadata)

  const suffix = statusText ? `  ${statusText}` : (inlineDetail ? `  ${inlineDetail}` : '')
  const disclosureHint = (toggleable: boolean, open: boolean) =>
    selected && toggleable
      ? theme.focus(width >= 68 ? `  ${open ? glyphs.collapse : glyphs.expand} Ctrl+O` : ` ${open ? glyphs.collapse : glyphs.expand}`)
      : ''

  const baseUsed = (toggleable: boolean) =>
    2 + displayWidth(verb) + (target ? 1 : 0) + displayWidth(disclosureHint(toggleable, requestedExpanded))
  const targetBudgetWithSuffix = (toggleable: boolean) =>
    Math.max(0, width - baseUsed(toggleable) - displayWidth(suffix))

  const multilineTarget = /\n/.test(rawTarget)
  let toggleable = Boolean(
    result && (
      declined
      || metadata.length
      || (hasChange ? diffTruncated : false)
      || (compactInline ? Boolean(output.trim() || summary?.text) : false)
      || (!hasChange && !compactInline && (anyLineClipped || fullRows.length > collapsed.length))
    ),
  )
  const keepSuffix = !suffix || !target || targetBudgetWithSuffix(toggleable) >= Math.min(displayWidth(target), 16)
  const effectiveSuffix = keepSuffix ? suffix : (statusText ? ` ${statusText}` : '')
  const calcTargetBudget = (tog: boolean) => {
    const rawBudget = Math.max(0, width - baseUsed(tog) - displayWidth(effectiveSuffix))
    return isShellCall ? Math.min(rawBudget, 88) : rawBudget
  }

  if (result && (multilineTarget || displayWidth(target) > calcTargetBudget(toggleable))) toggleable = true
  if (result && target && (multilineTarget || displayWidth(target) > calcTargetBudget(toggleable))) {
    metadata.unshift(`${isShellCall ? '$ ' : ''}${sanitizeTerminalText(rawTarget)}`)
    fullRows = buildFullRows(metadata)
  }

  const expanded = requestedExpanded && toggleable
  const hint = disclosureHint(toggleable, expanded)
  const availableTarget = calcTargetBudget(toggleable)
  const truncatedTarget = target && availableTarget > 0 ? truncateAnsi(target, availableTarget, '…') : ''
  const linkedTarget = truncatedTarget
    ? (isShellCall ? truncatedTarget : linkToolTarget(block.call, truncatedTarget, options.workspacePath))
    : ''
  const shownTarget = linkedTarget ? ` ${linkedTarget}` : ''

  const header: TranscriptRow = {
    id: `${block.id}:header`,
    blockId: block.id,
    kind: 'tool',
    text: truncateAnsi(`${marker} ${verb}${shownTarget}${expanded && !statusText ? '' : effectiveSuffix}${hint}`, width),
    sourceOffset: -1,
    sourceLine: -1,
  }
  return withDisclosure([header, ...(expanded ? fullRows : collapsed)], toggleable, expanded)
}

type ToolBlock = Extract<Block, { kind: 'tool' }>

const FILE_MUTATION_TOOLS = new Set([
  'write_file', 'replace_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file',
])

function isEffectiveToolFailure(block: ToolBlock): boolean {
  if (block.result?.errorKind === 'permission') return false
  if (isBenignExplorationExit(block.call, block.result)) return false
  if (block.status === 'failed') return true
  return Boolean(block.result && toolResultFailed(block.result))
}

type GroupCandidateKind = 'exploration_ok' | 'exploration_err' | 'command_ok' | 'ungroupable'

function classifyGroupCandidate(block: ToolBlock, pendingToolCallId?: string): GroupCandidateKind {
  if (pendingToolCallId && block.call.id === pendingToolCallId) return 'ungroupable'
  if (block.status === 'interrupted') return 'ungroupable'
  if (block.result?.errorKind === 'permission') return 'ungroupable'
  if (block.result?.changeSummary || FILE_MUTATION_TOOLS.has(block.call.name)) return 'ungroupable'
  if (block.result?.data?.kind === 'command' && block.result.data.verification) return 'ungroupable'

  const isExp = classifyExplorationCall(block.call) !== null
  const failed = isEffectiveToolFailure(block)
  if (isExp) return failed ? 'exploration_err' : 'exploration_ok'
  return failed ? 'ungroupable' : 'command_ok'
}

function activeInlineBullet(blinkBucket: number | null, reducedMotion?: boolean): string {
  if (reducedMotion || blinkBucket === null) return theme.brand(glyphs.bullet)
  return blinkBucket % 2 === 0 ? theme.brand(glyphs.bullet) : theme.muted(glyphs.bullet)
}

function collectActivityGroup(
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

  const items: Array<{ block: ToolBlock; kind: Exclude<GroupCandidateKind, 'ungroupable'>; endIdx: number }> = [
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

  if (!items.some(it => it.kind !== 'exploration_err')) return null

  const segmentEnd = cursor
  const anyRunning = items.some(it => it.block.status === 'running')
  const atTail = !hasNonTelemetryAfter(blocks, segmentEnd, pendingToolCallId)
  const isTailActive = atTail && (anyRunning || Boolean(runBusy))

  // State-invariant grouping (same rule active & settled so groups NEVER pop open when prose starts):
  // - >= 3 consecutive groupable tool steps, OR >= 2 consecutive pure commands (unless previewLines === 0)
  // - >= 2 consecutive exploration steps, OR 1 standalone exploration step
  if (
    items.length >= 3
    || (items.length >= 2 && previewLines !== 0 && items.every(it => it.kind === 'command_ok'))
  ) {
    return { group: items.map(it => it.block), nextIndex: segmentEnd, isActiveGroup: isTailActive }
  }

  const expPrefix: typeof items = []
  for (const it of items) {
    if (it.kind === 'exploration_ok' || it.kind === 'exploration_err') expPrefix.push(it)
    else break
  }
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
      case 'recall':
        return { active: 'Recalling', settled: 'Recalled' }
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
    case 'recall':
      return { active: '正在回忆', settled: '已回忆' }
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
function explorationGroupRows(
  group: readonly ToolBlock[],
  options: TranscriptPresentationOptions,
  isActiveGroup: boolean,
  blinkBucket: number | null,
  liveThought?: string,
): TranscriptRow[] {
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
  let memories = 0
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
    } else if (category === 'memory') {
      memories++
    } else {
      inspects++
    }
    const compact = sanitizeTerminalText(compactExplorationTarget(item.call, options.workspacePath)).replace(/\s+/g, ' ').trim()
    if (compact) latestHint = compact
  }
  const reads = uniqueReadPaths.size + extraReads
  const pureCommands = reads + searches + lists + inspects + memories === 0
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
        memories ? `${word('recalled ')}${num(memories)}${word(memories === 1 ? ' memory' : ' memories')}` : '',
        commands ? `${word('ran ')}${num(commands)}${word(commands === 1 ? ' command' : ' commands')}` : '',
      ].filter(Boolean)
      return parts.join(word(', '))
    }
    const parts = [
      reads ? `${word('读取 ')}${num(reads)}${word(' 个文件')}` : '',
      searches ? `${word('搜索 ')}${num(searches)}${word(' 处')}` : '',
      lists ? `${word('列出 ')}${num(lists)}${word(' 个目录')}` : '',
      inspects ? `${word('检查 ')}${num(inspects)}${word(' 项')}` : '',
      memories ? `${word('回忆 ')}${num(memories)}${word(' 条记忆')}` : '',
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
    const itemVerb = item.call.name === 'run_command' && itemCat
      ? (en()
          ? (itemCat === 'read' ? 'Read' : itemCat === 'search' ? 'Search' : itemCat === 'list' ? 'List' : 'Inspect')
          : (itemCat === 'read' ? '读取' : itemCat === 'search' ? '搜索' : itemCat === 'list' ? '列出' : '检查'))
      : toolTitle(item.call, options.workspacePath).verb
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

function latestStreamingThoughtPreview(source: string): string {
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

function renderSingleBlock(
  block: Block,
  options: TranscriptPresentationOptions,
  previous?: MarkdownState,
): { rows: TranscriptRow[]; markdown?: MarkdownState } {
  const width = Math.max(1, Math.floor(options.width))
  const expanded = options.expanded?.has(block.id) ?? false

  switch (block.kind) {
    case 'user': {
      const prefix = theme.muted(`${glyphs.prompt} `)
      const rawRows = linesFor(block, sanitizeTerminalText(block.text), Math.max(1, width - 1), prefix, '  ')
      if (rawRows.length > 8 && !expanded) {
        const shown = rawRows.slice(0, 3).map(row => ({
          ...row,
          text: theme.userSurface(row.text, width),
          toggleable: true,
          expanded: false,
        }))
        const hiddenCount = rawRows.length - 3
        const morePrompt = en()
          ? `  … +${hiddenCount} more input lines`
          : `  … 还有 ${hiddenCount} 行输入内容`
        shown.push({
          id: `${block.id}:user-more`,
          blockId: block.id,
          kind: 'user',
          text: theme.userSurface(theme.muted(truncateAnsi(morePrompt, Math.max(1, width - 1), '…')), width),
          sourceOffset: rawRows[3]?.sourceOffset ?? 0,
          sourceLine: rawRows[3]?.sourceLine ?? 0,
          toggleable: true,
          expanded: false,
        })
        return { rows: shown }
      }
      const toggleable = rawRows.length > 8
      return {
        rows: rawRows.map(row => ({
          ...row,
          text: theme.userSurface(row.text, width),
          ...(toggleable ? { toggleable: true, expanded: true } : {}),
        })),
      }
    }
    case 'assistant': {
      const marker = block.continuation ? '  ' : `${glyphs.bullet} `
      const rendered = markdownRows(block, block.text, width, Boolean(block.streaming), previous, marker, '  ')
      if (!block.interrupted || !rendered.rows.length) return rendered
      return {
        ...rendered,
        rows: [
          ...rendered.rows,
          {
            id: `${block.id}:interrupted`,
            blockId: block.id,
            kind: 'assistant',
            text: truncateAnsi(`${theme.muted(glyphs.connector)}${theme.warning(t('reply.interrupted'))}`, width),
            sourceOffset: -1,
            sourceLine: -1,
          },
        ],
      }
    }
    case 'thinking': {
      const duration = block.active && block.startedAt !== undefined ? (options.now ?? Date.now()) - block.startedAt : block.durationMs
      const secs = seconds(duration)
      const label = block.active
        ? `${en() ? 'Thinking…' : '思考中…'}${secs > 0 ? ` ${secs}s` : ''}`
        : block.durationMs === undefined || secs === 0
          ? (en() ? 'Thought' : '已思考')
          : t('thinking.done', { seconds: secs })
      const interrupted = block.interrupted ? (en() ? ' · interrupted' : ' · 已中断') : ''
      const focusHint = options.selectedBlockId === block.id
        ? theme.focus(`  ${expanded ? glyphs.collapse : glyphs.expand} Ctrl+T`)
        : ''
      const baseStyled = theme.thinking(`${glyphs.thinking} ${label}${interrupted}`)
      const livePreview = !expanded && block.active ? latestStreamingThoughtPreview(block.text) : ''
      const remCols = width - displayWidth(baseStyled) - displayWidth(focusHint) - 4
      const inlinePreview = livePreview && remCols >= 10
        ? theme.muted(` · ${truncateAnsi(livePreview, Math.min(remCols, 72), '…')}`)
        : ''
      const headerRow: TranscriptRow = {
        id: `${block.id}:header`,
        blockId: block.id,
        kind: 'thinking',
        text: truncateAnsi(baseStyled + inlinePreview + focusHint, width),
        sourceOffset: -1,
        sourceLine: -1,
        toggleable: true,
        expanded,
      }
      if (!expanded) {
        return { rows: [headerRow] }
      }
      const rail = theme.muted(`  ${glyphs.quoteBar} `)
      const rendered = markdownRows(block, block.text, width, Boolean(block.active), previous, rail, rail)
      return {
        rows: [
          headerRow,
          ...rendered.rows.map(row => ({
            ...row,
            text: theme.muted(row.text),
            toggleable: true,
            expanded: true,
          })),
        ],
        markdown: rendered.markdown,
      }
    }
    case 'tool':
      return { rows: toolRows(block, { ...options, width }) }
    case 'notice': {
      const icon = block.tone === 'error' ? glyphs.cross : block.tone === 'warning' ? glyphs.warn : block.tone === 'success' ? glyphs.tick : glyphs.system
      const paint = block.tone === 'error' ? theme.error : block.tone === 'warning' ? theme.warning : block.tone === 'success' ? theme.ok : theme.muted
      const localized = block.text === 'Guidance added to the current run.'
        ? (en() ? 'Guidance added to the current task.' : '说明已加入当前任务。')
        : block.text
      return {
        rows: linesFor(block, paint(sanitizeTerminalText(localized)), width, paint(`${icon} `), '  '),
      }
    }
    case 'detail': {
      const cleanTitle = sanitizeTerminalText(block.title)
      const isShell = cleanTitle.startsWith('! ')
      if (isShell) {
        const header = theme.shellSurface(theme.shell(cleanTitle), width)
        const headRow: TranscriptRow = {
          id: `${block.id}:shell-head`,
          blockId: block.id,
          kind: 'detail',
          text: header,
          sourceOffset: 0,
          sourceLine: 0,
        }
        const bodyRows = linesFor(block, sanitizeTerminalText(block.text), width, theme.muted(glyphs.connector), glyphs.connectorIndent)
          .map(row => ({ ...row, id: `${block.id}:detail:${row.id}` }))
        return { rows: [headRow, ...bodyRows] }
      }
      const ruleTail = glyphs.rule.repeat(Math.max(2, Math.min(24, width - displayWidth(cleanTitle) - 5)))
      const titleLine = `${theme.muted('── ')}${theme.focusBold(cleanTitle)}${theme.muted(` ${ruleTail}`)}`
      return {
        rows: [
          ...linesFor(block, titleLine, width),
          ...linesFor(block, sanitizeTerminalText(block.text), width).map(row => ({ ...row, id: `${block.id}:detail:${row.id}` })),
        ],
      }
    }
    case 'divider': {
      const cleanText = sanitizeTerminalText(block.text)
      return { rows: linesFor(block, theme.muted(`── ${cleanText} ──`), width) }
    }
  }
}

type VisualSlot =
  | 'user'
  | 'thinking'
  | 'exploration'
  | 'tool_single'
  | 'tool_card'
  | 'assistant'
  | 'assistant_cont'
  | 'system'

function shouldSeparateSlots(prev: VisualSlot | undefined, curr: VisualSlot): boolean {
  if (!prev) return false
  if (curr === 'assistant_cont' && (prev === 'assistant' || prev === 'assistant_cont')) {
    return false
  }
  if (prev === 'tool_single' && curr === 'tool_single') return false
  return true
}

export function createTranscriptPresentation(maxVariants = 4) {
  let cache = new WeakMap<Block, Map<string, CacheEntry>>()
  const streamingMarkdown = new Map<string, MarkdownState>()
  let last: { blocks: TranscriptState['blocks']; timed: boolean; spinning: boolean; key: string; rows: TranscriptRow[] } | undefined

  return {
    render(state: TranscriptState, options: TranscriptPresentationOptions): TranscriptRow[] {
      const timed = last?.blocks === state.blocks ? last.timed : state.blocks.some(block => block.kind === 'thinking' && block.active)
      const spinning = last?.blocks === state.blocks
        ? last.spinning
        : state.blocks.some(block => block.kind === 'tool' && block.status === 'running')
      const clock = options.now ?? Date.now()
      const blinkBucket = (spinning || options.runBusy) && !options.reducedMotion
        ? Math.floor(((options.spinnerFrame ?? 0) * 50) / 600)
        : null
      const globalKey = JSON.stringify([
        options.width,
        options.selectedBlockId,
        options.previewLines,
        options.reducedMotion,
        options.workspacePath,
        options.pendingToolCallId,
        Boolean(options.runBusy),
        getLocale(),
        [...(options.expanded ?? [])],
        timed ? Math.floor(clock / 1_000) : null,
        blinkBucket,
      ])
      if (last?.blocks === state.blocks && last.key === globalKey) return last.rows

      const rows: TranscriptRow[] = []
      let previousBlock: Block | undefined
      let previousSlot: VisualSlot | undefined
      const activeMarkdownIds = new Set<string>()

      // Chronological segment-scoped reasoning & activity consolidation (modelled on OpenCode `grouping/session.ts`):
      // - NEVER merge thinking across assistant prose or standalone action/error cards (prevents top-of-turn Franken-thinking).
      // - Within a post-prose tool segment, fold intermediate thoughts into that segment's own ActivityGroup and stream active thoughts at the bottom.
      type ThinkingBlock = Extract<Block, { kind: 'thinking' }>
      const suppressedThinkingIds = new Set<string>()
      const mergedThinkingByLeadId = new Map<string, { durationMs?: number; text: string; sig: string }>()
      const liveThoughtByGroupLeadId = new Map<string, string>()

      type SegmentItem =
        | { kind: 'thinking'; block: ThinkingBlock; index: number }
        | { kind: 'tool'; block: ToolBlock; candidate: Exclude<GroupCandidateKind, 'ungroupable'>; index: number }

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
        const hasNonErrTool = tools.some(it => it.candidate !== 'exploration_err')
        const expPrefixLen = (() => {
          let n = 0
          for (const t of tools) {
            if (t.candidate === 'exploration_ok' || t.candidate === 'exploration_err') n++
            else break
          }
          return n
        })()
        const formsCompressedGroup = hasNonErrTool && (
          tools.length >= 3
          || (tools.length >= 2 && options.previewLines !== 0 && tools.every(t => t.candidate === 'command_ok'))
          || (expPrefixLen === tools.length && tools.some(t => t.candidate === 'exploration_ok'))
        )

        const lastSegItem = currentSegment.at(-1)!
        const trailingActiveThought = lastSegItem.kind === 'thinking' && lastSegItem.block.active
          ? (latestStreamingThoughtPreview(lastSegItem.block.text) || (en() ? '…' : '…'))
          : ''

        if (!isOpeningSegment && formsCompressedGroup) {
          // Post-prose / post-card segment: fold segment thoughts into this segment's own ActivityGroup!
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

        // Opening segment (or standalone single command after prose):
        // Keep pre-tool planning thought at the top of THIS segment, and suppress mid-loop thoughts into the group!
        const preToolThoughts = thinkings.filter(it => it.index < firstTool.index).map(it => it.block)
        const postToolThoughts = thinkings.filter(it => it.index > firstTool.index).map(it => it.block)

        if (preToolThoughts.length > 0 && formsCompressedGroup) {
          const allSegThoughts = [...preToolThoughts, ...postToolThoughts]
          // Only fold settled post-tool thoughts into `preToolThoughts[0]`; if a post-tool thought is actively streaming,
          // keep `preToolThoughts[0]` steady and surface the live thought on the bottom active group row!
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

      for (let i = 0; i < state.blocks.length; i++) {
        const item = state.blocks[i]!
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

      for (let index = 0; index < state.blocks.length; index++) {
        const block = state.blocks[index]!
        if (block.kind === 'thinking' && suppressedThinkingIds.has(block.id)) continue

        const collected = collectActivityGroup(
          state.blocks,
          index,
          suppressedThinkingIds,
          options.pendingToolCallId,
          options.runBusy,
          options.previewLines,
        )
        if (collected) {
          const { group, nextIndex: lastToolEnd, isActiveGroup } = collected
          const groupExpanded = group.some(item => options.expanded?.has(item.id))
          const groupSelected = group.some(item => item.id === options.selectedBlockId)
          const liveThought = isActiveGroup ? liveThoughtByGroupLeadId.get(block.id) : undefined
          let variants = cache.get(block)
          if (!variants) { variants = new Map(); cache.set(block, variants) }
          const groupSig = group.map(item => `${item.id}:${item.status}:${Boolean(item.result)}:${item.liveOutput ?? ''}`).join('|')
          const groupKey = `group:${options.width}:${groupExpanded}:${groupSelected}:${isActiveGroup}:${options.previewLines ?? 'auto'}:${Boolean(options.reducedMotion)}:${isActiveGroup ? (blinkBucket ?? 0) : 0}:${options.workspacePath ?? ''}:${getLocale()}:${liveThought ?? ''}:${groupSig}`
          let rendered = variants.get(groupKey)
          if (!rendered) {
            rendered = { rows: explorationGroupRows(group, options, isActiveGroup, blinkBucket, liveThought), block, key: groupKey }
            variants.set(groupKey, rendered)
            while (variants.size > Math.max(1, Math.min(4, maxVariants))) variants.delete(variants.keys().next().value!)
          }
          const currSlot: VisualSlot = 'exploration'
          if (shouldSeparateSlots(previousSlot, currSlot) && previousBlock) {
            rows.push({ id: `gap:${previousBlock.id}:${block.id}`, blockId: block.id, kind: 'gap', text: '', sourceOffset: -2, sourceLine: -2 })
          }
          for (const row of rendered.rows) rows.push(row)
          previousBlock = group.at(-1)
          previousSlot = currSlot
          index = lastToolEnd - 1
          continue
        }

        const mergedThinking = block.kind === 'thinking' ? mergedThinkingByLeadId.get(block.id) : undefined
        const effectiveBlock: Block = mergedThinking && block.kind === 'thinking'
          ? {
              ...block,
              durationMs: mergedThinking.durationMs ?? block.durationMs,
              text: mergedThinking.text || block.text,
            }
          : block

        let variants = cache.get(block)
        if (!variants) { variants = new Map(); cache.set(block, variants) }
        const tick = effectiveBlock.kind === 'tool' && effectiveBlock.status === 'running'
          ? (blinkBucket ?? 0)
          : effectiveBlock.kind === 'thinking' && effectiveBlock.active
            ? Math.floor(clock / 1_000)
            : 0
        const liveSig = effectiveBlock.kind === 'tool' ? (effectiveBlock.liveOutput ?? '') : ''
        const variantKey = `${options.width}:${Boolean(options.expanded?.has(block.id))}:${options.selectedBlockId === block.id}:${options.previewLines ?? 'auto'}:${Boolean(options.reducedMotion)}:${tick}:${options.workspacePath ?? ''}:${getLocale()}:${mergedThinking?.sig ?? ''}:${liveSig}`
        let rendered = variants.get(variantKey)
        if (!rendered) {
          rendered = { ...renderSingleBlock(effectiveBlock, options, streamingMarkdown.get(block.id)), block, key: variantKey }
          variants.set(variantKey, rendered)
          while (variants.size > Math.max(1, Math.min(4, maxVariants))) variants.delete(variants.keys().next().value!)
        }
        const active = (effectiveBlock.kind === 'assistant' && effectiveBlock.streaming) || (effectiveBlock.kind === 'thinking' && effectiveBlock.active)
        if (active && rendered.markdown) {
          streamingMarkdown.set(block.id, rendered.markdown)
          activeMarkdownIds.add(block.id)
        }
        if (!rendered.rows.length || !rendered.rows.some(row => stripAnsi(row.text).trim())) continue

        const currSlot: VisualSlot = effectiveBlock.kind === 'user'
          ? 'user'
          : effectiveBlock.kind === 'thinking'
            ? 'thinking'
            : effectiveBlock.kind === 'assistant'
              ? (effectiveBlock.continuation ? 'assistant_cont' : 'assistant')
              : effectiveBlock.kind === 'tool'
                ? (rendered.rows.length > 1 ? 'tool_card' : 'tool_single')
                : 'system'

        if (shouldSeparateSlots(previousSlot, currSlot) && previousBlock) {
          rows.push({ id: `gap:${previousBlock.id}:${block.id}`, blockId: block.id, kind: 'gap', text: '', sourceOffset: -2, sourceLine: -2 })
        }
        for (const row of rendered.rows) rows.push(row)
        previousBlock = block
        previousSlot = currSlot
      }

      for (const id of streamingMarkdown.keys()) {
        if (!activeMarkdownIds.has(id)) streamingMarkdown.delete(id)
      }
      last = { blocks: state.blocks, timed, spinning, key: globalKey, rows }
      return rows
    },
    clear() {
      cache = new WeakMap()
      streamingMarkdown.clear()
      last = undefined
    },
  }
}

const defaultPresentation = createTranscriptPresentation()
export function renderTranscript(state: TranscriptState, options: TranscriptPresentationOptions): TranscriptRow[] {
  return defaultPresentation.render(state, options)
}
