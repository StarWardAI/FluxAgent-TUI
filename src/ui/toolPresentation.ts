import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { canComputeDiff, computeHunks, type DiffLine } from '@fluxos/presentation/diffCompute'
import { getLocale } from '../i18n'
import { formatByteSize } from './format'

const VERBS: Record<string, string> = {
  read_file: '读取', read_tool_result: '读取输出', write_file: '写入', replace_file: '写入', edit_file: '编辑',
  multi_edit: '编辑', apply_patch: '应用补丁', delete_file: '删除', list_directory: '列出', search_files: '查找文件',
  search_content: '搜索', code_navigation: '代码导航', web_search: '搜索网页', web_fetch: '获取网页',
  run_command: '执行', read_terminal: '读取终端', write_terminal: '写入终端', kill_terminal: '结束终端',
  list_terminals: '列出终端', git_status: 'Git 状态', git_diff: 'Git diff', git_log: 'Git 日志', git_show: 'Git 查看',
  git_stage: 'Git 暂存', git_commit: 'Git 提交', git_restore: 'Git 恢复', git_revert: 'Git 回滚',
  git_create_branch: 'Git 新建分支', git_switch_branch: 'Git 切换分支', git_stash: 'Git stash', git_push: 'Git 推送',
  create_tasks: '创建任务', update_task: '更新任务', list_tasks: '列出任务', remember: '记住', forget: '忘记',
  spawn_agent: '启动子代理', wait_agents: '等待子代理', use_skill: '使用技能',
  swarm_plan: '规划集群', swarm_status: '集群状态', swarm_claim: '认领任务', swarm_complete: '完成集群任务', swarm_message: '集群通信',
}

const VERBS_EN: Record<string, string> = {
  read_file: 'Read', write_file: 'Write', replace_file: 'Write', edit_file: 'Update', multi_edit: 'Update',
  apply_patch: 'Patch', delete_file: 'Delete', list_directory: 'List', search_files: 'Glob', search_content: 'Search',
  code_navigation: 'Navigate',
  web_search: 'WebSearch', web_fetch: 'Fetch', run_command: 'Bash',
}

const HIDDEN_TOOLS = new Set(['set_response_mode', 'ask_user', 'notify_user', 'present_workflow'])
const EXPLORATION_TOOLS = new Set([
  'read_file', 'read_tool_result', 'search_content', 'search_files', 'list_directory', 'code_navigation',
  'git_status', 'git_diff', 'git_log', 'git_show', 'list_tasks', 'list_terminals',
])
const INLINE_METADATA_TOOLS = new Set([
  'read_file', 'read_tool_result', 'list_directory', 'search_files', 'search_content',
  'code_navigation', 'web_search', 'web_fetch',
  'create_tasks', 'update_task', 'list_tasks',
  'remember', 'forget', 'use_skill',
  'spawn_agent', 'wait_agents', 'kill_terminal', 'list_terminals',
  'git_stage', 'git_commit', 'git_restore', 'git_revert',
  'git_create_branch', 'git_switch_branch', 'git_stash', 'git_push',
])

export type ExplorationCategory = 'read' | 'search' | 'list' | 'inspect'

function stripShellOuterWrapper(rawCommand: string): string {
  const trimmed = rawCommand.trim()
  const match = /^(?:\/(?:usr\/local\/|opt\/homebrew\/|usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(trimmed)
  return match ? match[2]!.trim() : trimmed
}

export function isBenignExplorationExit(_call: ToolCall, _result: ToolResult | undefined): boolean {
  return false
}

export function classifyExplorationCall(call: ToolCall): ExplorationCategory | null {
  if (call.name === 'read_file' || call.name === 'read_tool_result') return 'read'
  if (call.name === 'search_content' || call.name === 'search_files' || call.name === 'code_navigation') return 'search'
  if (call.name === 'list_directory') return 'list'
  if (EXPLORATION_TOOLS.has(call.name)) return 'inspect'
  return null
}

export function isHiddenTool(name: string): boolean {
  return HIDDEN_TOOLS.has(name)
}

function english(): boolean {
  return getLocale() === 'en'
}

function oneLine(value: string, max = 96): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function stringArg(call: ToolCall, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = call.arguments[name]
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value) && typeof value[0] === 'string') return value.join(', ')
  }
  return undefined
}

/** Middle-truncates deep paths (`/Applications/…/dist/permissions.js`) while preserving root & basename+ext. */
function compactPathMiddle(displayPath: string, maxChars = 54): string {
  if (displayPath.length <= maxChars) return displayPath
  const parts = displayPath.split('/').filter(Boolean)
  const leadingSlash = displayPath.startsWith('/') ? '/' : ''
  if (parts.length <= 3) return oneLine(displayPath, maxChars)
  const head = `${leadingSlash}${parts[0]!}`
  const tail2 = `${parts[parts.length - 2]!}/${parts[parts.length - 1]!}`
  const candidate2 = `${head}/…/${tail2}`
  if (candidate2.length <= maxChars) return candidate2
  const base = parts[parts.length - 1]!
  const candidate1 = `${head}/…/${base}`
  return candidate1.length <= maxChars ? candidate1 : oneLine(base, maxChars)
}

/** Shortens workspace-internal paths to relative paths and `$HOME` paths to `~/…` like Claude Code `getDisplayPath`. */
export function formatDisplayPath(rawPath: string, workspacePath?: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) return trimmed
  if (workspacePath) {
    const ws = resolve(workspacePath)
    const target = resolve(trimmed)
    if (target === ws) return '.'
    if (target.startsWith(ws + sep)) {
      const rel = relative(ws, target)
      if (rel && !rel.startsWith('..')) return rel
    }
  }
  const home = homedir()
  if (home && (trimmed === home || trimmed.startsWith(home + sep))) {
    return trimmed === home ? '~' : `~${trimmed.slice(home.length)}`
  }
  return trimmed
}

/** Extracts a concise, human-scannable target for exploration items. */
export function compactExplorationTarget(call: ToolCall, workspacePath?: string): string {
  if (call.name === 'run_command') {
    return oneLine(compactShellHeaderTarget(stringArg(call, 'command') ?? '').head, 56)
  }
  const raw = toolTarget(call, workspacePath)
  return call.name === 'search_content' && raw ? `"${oneLine(raw, 48)}"` : compactPathMiddle(raw, 54)
}

/** Keeps collapsed shell execution headers to line 1 only (never flattening multiline heredocs onto row 1). */
export function compactShellHeaderTarget(rawCommand: string): { head: string; extraLines: number } {
  const trimmed = stripShellOuterWrapper(rawCommand)
  if (!trimmed) return { head: '', extraLines: 0 }
  const lines = trimmed.split('\n')
  const firstLine = lines[0]!.replace(/\s+/g, ' ').trim()
  return { head: firstLine, extraLines: Math.max(0, lines.length - 1) }
}

export function toolTarget(call: ToolCall, workspacePath?: string): string {
  if (call.name === 'run_command') {
    return stringArg(call, 'command', 'display_title') ?? ''
  }
  if (call.name === 'search_content' || call.name === 'search_files') {
    const pattern = stringArg(call, 'pattern', 'query')
    const rawScope = stringArg(call, 'path')
    const scope = rawScope ? compactPathMiddle(formatDisplayPath(rawScope, workspacePath), 44) : undefined
    if (pattern) return scope && scope !== '.' ? `${pattern} · ${scope}` : pattern
  }
  const pathVal = stringArg(call, 'path')
  if (pathVal && ['read_file', 'write_file', 'replace_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file', 'list_directory', 'code_navigation'].includes(call.name)) {
    return compactPathMiddle(formatDisplayPath(pathVal, workspacePath), 64)
  }
  return stringArg(call, 'command', 'display_title', 'url', 'host', 'scriptId', 'target', 'operation', 'format', 'path', 'pattern', 'query', 'urls', 'objective', 'name') ?? ''
}

export function toolTitle(call: ToolCall, workspacePath?: string): { verb: string; target: string } {
  const verb = (english() ? VERBS_EN[call.name] : VERBS[call.name]) ?? call.name.replace(/^mcp__/, '').replace(/__/g, ' · ')
  const target = toolTarget(call, workspacePath)
  if (call.name === 'search_content' && target) return { verb, target: `"${oneLine(target, 64)}"` }
  return { verb, target: oneLine(target) }
}

function countLines(text: string): number {
  return text ? text.replace(/\n$/, '').split('\n').length : 0
}

export function toolResultFailed(result: ToolResult): boolean {
  if (result.isError) return true
  const data = result.data
  return data?.kind === 'command' && data.process?.state === 'exited' && typeof data.process.exitCode === 'number'
    && !(data.expectedExitCodes ?? [0]).includes(data.process.exitCode)
}

export function toolResultSummary(call: ToolCall, result: ToolResult): { text: string; tone: 'ok' | 'error' | 'muted' } {
  const data = result.data
  if (result.isError) {
    const first = sanitizeTerminalText(result.output).split('\n').find(line => line.trim()) ?? (english() ? 'failed' : '失败')
    return { text: oneLine(first.replace(/^Error(?: \([^)]*\))?:\s*/, ''), 100), tone: 'error' }
  }
  const change = result.changeSummary
  if (change) {
    if (change.operation === 'delete') return { text: english() ? 'Deleted' : '已删除', tone: 'muted' }
    const plural = (count: number) => count === 1 ? 'line' : 'lines'
    const counts = english()
      ? [change.addedLines ? `Added ${change.addedLines} ${plural(change.addedLines)}` : '', change.removedLines ? `removed ${change.removedLines} ${plural(change.removedLines)}` : '']
      : [change.addedLines ? `新增 ${change.addedLines} 行` : '', change.removedLines ? `删除 ${change.removedLines} 行` : '']
    const baseText = counts.filter(Boolean).join(english() ? ', ' : '，') || (english() ? 'Updated' : '已修改')
    const afterBytes = typeof change.after === 'string' && change.after.length > 0 ? Buffer.byteLength(change.after, 'utf8') : 0
    return {
      text: afterBytes >= 1024 ? `${baseText} · ${formatByteSize(afterBytes)}` : baseText,
      tone: 'muted',
    }
  }
  if (data?.kind === 'command') {
    const process = data.process
    const exit = process?.state === 'exited' ? process.exitCode : undefined
    const lines = countLines(data.stdout) + countLines(data.stderr ?? '')
    const outBytes = Buffer.byteLength(data.stdout ?? '', 'utf8') + Buffer.byteLength(data.stderr ?? '', 'utf8')
    const exitText = process?.state === 'running' ? (english() ? 'process running' : '进程运行中')
      : process?.state === 'aborted' ? (english() ? 'process interrupted' : '进程已中断')
      : exit === undefined || exit === null ? '' : (english() ? `exit ${exit}` : `退出码 ${exit}`)
    const expected = data.expectedExitCodes ?? [0]
    return {
      text: [
        exitText,
        lines ? (english() ? `${lines} lines` : `${lines} 行输出`) : '',
        outBytes >= 1024 ? formatByteSize(outBytes) : '',
      ].filter(Boolean).join(' · '),
      tone: typeof exit === 'number' && !expected.includes(exit) ? 'error' : 'muted',
    }
  }
  const retrieval = result.retrieval
  if (call.name === 'read_file') {
    if (retrieval?.byteRange) {
      const bytes = retrieval.byteRange.endOffset - retrieval.byteRange.offset
      return { text: english() ? `Read ${formatByteSize(bytes)}` : `读取了 ${formatByteSize(bytes)}`, tone: 'muted' }
    }
    const ranges = retrieval?.resources.filter(resource => resource.line !== undefined && resource.endLine !== undefined)
    const lines = ranges?.length ? ranges.reduce((sum, resource) => sum + Math.max(0, resource.endLine! - resource.line! + 1), 0) : countLines(result.output)
    const qualifier = retrieval?.truncated ? (english() ? ' (partial)' : '（部分内容）') : ''
    const outBytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    const rangeTag = ranges?.length === 1 ? ` (L${ranges[0]!.line}–${ranges[0]!.endLine})` : ''
    const base = (english() ? `Read ${lines} lines` : `读取了 ${lines} 行`) + rangeTag + qualifier
    return { text: outBytes >= 1024 ? `${base} · ${formatByteSize(outBytes)}` : base, tone: 'muted' }
  }
  if (['search_content', 'search_files', 'list_directory', 'code_navigation'].includes(call.name)) {
    const known = retrieval?.total ?? retrieval?.resources.length ?? countLines(result.output)
    const qualifier = retrieval && !retrieval.totalIsExact ? (english() ? 'at least ' : '至少 ') : ''
    const zhPrefix = qualifier || ' '
    const label = call.name === 'list_directory' ? (english() ? `Listed ${qualifier}${known} entries` : `列出了${zhPrefix}${known} 项`)
      : call.name === 'search_content' ? (english() ? `Found ${qualifier}${known} matches` : `找到了${zhPrefix}${known} 处匹配`)
      : (english() ? `Found ${qualifier}${known} files` : `找到了${zhPrefix}${known} 个文件`)
    const fileSet = call.name === 'search_content' && retrieval?.resources.length
      ? new Set(retrieval.resources.map(r => r.path).filter(Boolean)).size
      : 0
    const fileSpan = fileSet > 1 ? (english() ? ` · ${fileSet} files` : ` · ${fileSet} 个文件`) : ''
    return { text: label + fileSpan, tone: 'muted' }
  }
  if (result.data?.kind === 'web_search') return { text: english() ? `Found ${result.data.response.results.length} sources` : `找到了 ${result.data.response.results.length} 个来源`, tone: 'muted' }
  return { text: oneLine(result.output.split('\n')[0] ?? '', 80), tone: 'muted' }
}

interface DiffWordSpan {
  readonly text: string
  readonly highlight: boolean
}

export interface DiffPreviewLine {
  readonly kind: DiffLine['kind'] | 'gap'
  readonly text: string
  readonly line?: number
  readonly spans?: readonly DiffWordSpan[]
}

/** Computes inline changed spans between a paired removal and addition when <= 55% changed. */
function pairWordDiff(oldText: string, newText: string): [readonly DiffWordSpan[], readonly DiffWordSpan[]] | null {
  if (!oldText || !newText || oldText === newText) return null
  let prefix = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (prefix < minLen && oldText[prefix] === newText[prefix]) prefix++
  let suffix = 0
  while (
    suffix < oldText.length - prefix
    && suffix < newText.length - prefix
    && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) suffix++

  const total = Math.max(oldText.length, newText.length)
  const isAlphaNum = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9]/.test(ch)
  let snappedPrefix = prefix
  while (
    snappedPrefix > 0
    && isAlphaNum(oldText[snappedPrefix - 1])
    && (isAlphaNum(oldText[snappedPrefix]) || isAlphaNum(newText[snappedPrefix]))
  ) snappedPrefix--

  let snappedSuffix = suffix
  while (
    snappedSuffix > 0
    && isAlphaNum(oldText[oldText.length - snappedSuffix])
    && (isAlphaNum(oldText[oldText.length - snappedSuffix - 1]) || isAlphaNum(newText[newText.length - snappedSuffix - 1]))
  ) snappedSuffix--

  if (snappedPrefix + snappedSuffix > 0 && (total - (snappedPrefix + snappedSuffix)) / total <= 0.55) {
    prefix = snappedPrefix
    suffix = snappedSuffix
  }

  const unchanged = prefix + suffix
  if (unchanged === 0 || (total - unchanged) / total > 0.55) return null

  const build = (source: string): DiffWordSpan[] => {
    const midEnd = source.length - suffix
    const spans: DiffWordSpan[] = []
    if (prefix > 0) spans.push({ text: source.slice(0, prefix), highlight: false })
    if (midEnd > prefix) spans.push({ text: source.slice(prefix, midEnd), highlight: true })
    if (suffix > 0) spans.push({ text: source.slice(midEnd), highlight: false })
    return spans
  }
  return [build(oldText), build(newText)]
}

function annotateInlineSpans(lines: DiffPreviewLine[]): DiffPreviewLine[] {
  const result = [...lines]
  for (let index = 0; index < result.length - 1; index++) {
    const current = result[index]!, next = result[index + 1]!
    if (current.kind === 'remove' && next.kind === 'add' && result[index - 1]?.kind !== 'remove' && result[index + 2]?.kind !== 'add') {
      const paired = pairWordDiff(current.text, next.text)
      if (paired) {
        result[index] = { ...current, spans: paired[0] }
        result[index + 1] = { ...next, spans: paired[1] }
      }
    }
  }
  return result
}

/** Structured diff preview with 1-line hunk context and inline word-level change spans. */
export function diffPreview(before: string, after: string, maxLines = 10, contextLines = 1): DiffPreviewLine[] {
  if (!canComputeDiff(before, after)) return []
  const lines: DiffPreviewLine[] = []
  for (const hunk of computeHunks(before, after, contextLines)) {
    if (lines.length) lines.push({ kind: 'gap', text: '…' })
    for (const line of hunk.lines) {
      const number = line.kind === 'remove' ? line.oldLine : line.newLine ?? line.oldLine
      lines.push({ kind: line.kind, text: line.text, ...(number === undefined ? {} : { line: number }) })
      if (lines.length >= maxLines) return [...annotateInlineSpans(lines), { kind: 'gap', text: '…' }]
    }
  }
  return annotateInlineSpans(lines)
}

export function resultDiff(result: ToolResult, maxLines = 10): DiffPreviewLine[] {
  const change = result.changeSummary
  if (!change || result.isError) return []
  if (typeof change.before === 'string' && typeof change.after === 'string') return diffPreview(change.before, change.after, maxLines)
  if (change.preview) return change.preview.split('\n').slice(0, maxLines).map((text, idx) => ({ kind: 'add' as const, text, line: idx + 1 }))
  return []
}

export function proposedDiff(call: ToolCall | undefined): DiffPreviewLine[] {
  if (!call) return []
  const before = call.arguments.old_content
  const after = call.arguments.new_content
  if (typeof before === 'string' && typeof after === 'string') return diffPreview(before, after, 12, 1)
  const content = call.arguments.content
  if (typeof content === 'string') return content.split('\n').slice(0, 12).map((text, idx) => ({ kind: 'add' as const, text, line: idx + 1 }))
  const patch = call.arguments.patch
  if (typeof patch === 'string') {
    return patch.split('\n').filter(line => /^[+-](?![+-])/.test(line)).slice(0, 12)
      .map(line => ({ kind: line.startsWith('+') ? 'add' as const : 'remove' as const, text: line.slice(1) }))
  }
  return []
}

/* eslint-disable no-control-regex -- Strip terminal control sequences from untrusted text. */
export function sanitizeTerminalText(value: string): string {
  return value
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[P^_][\s\S]*?(?:\x1b\\|$)/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}
/* eslint-enable no-control-regex */

export function toolOutput(call: ToolCall, result: ToolResult): { title: string; text: string } {
  const data = result.data
  if (data?.kind !== 'command') return { title: call.name, text: result.output }
  const parts: string[] = []
  const command = data.command ?? (typeof call.arguments.command === 'string' ? call.arguments.command : undefined)
  if (command) parts.push(`$ ${command}`)
  if (data.cwd) parts.push(`${english() ? 'Directory' : '目录'}: ${data.cwd}`)
  if (data.stdout) parts.push(`${english() ? 'stdout' : '标准输出'}:\n${data.stdout}`)
  if (data.stderr) parts.push(`${english() ? 'stderr' : '标准错误'}:\n${data.stderr}`)
  if (result.output && !data.stdout && !data.stderr) parts.push(result.output)
  else if (result.isError && result.output) {
    let explanation = result.output
    for (const captured of [data.stdout, data.stderr]) if (captured) explanation = explanation.split(captured).join('')
    explanation = explanation.replace(/^Error(?: \([^)]*\))?:\s*/, '').trim()
    if (explanation) parts.push(explanation)
  }
  return { title: call.name, text: parts.join('\n') }
}

export function isCompactRetrieval(call: ToolCall): boolean {
  return INLINE_METADATA_TOOLS.has(call.name)
}

/**
 * Concise, stutter-free single-line inline badge for collapsed tool headers
 * (e.g. `2 行`, `100+ 项`, `5 个文件`, `2 处匹配`), modelled on Claude Code & Codex CLI.
 */
export function toolInlineBadge(call: ToolCall, result: ToolResult): string {
  if (result.isError) return ''
  const retrieval = result.retrieval
  if (call.name === 'read_file' || call.name === 'read_tool_result') {
    if (retrieval?.byteRange) {
      const bytes = Math.max(0, retrieval.byteRange.endOffset - retrieval.byteRange.offset)
      return formatByteSize(bytes)
    }
    const ranges = retrieval?.resources.filter(r => r.line !== undefined && r.endLine !== undefined)
    const lines = ranges?.length
      ? ranges.reduce((sum, r) => sum + Math.max(0, r.endLine! - r.line! + 1), 0)
      : countLines(result.output)
    const explicitWindow = call.arguments.start_line !== undefined
      || call.arguments.end_line !== undefined
      || call.arguments.offset !== undefined
      || call.arguments.limit !== undefined
    const showRange = Boolean(ranges?.length === 1 && (ranges[0]!.line! > 1 || explicitWindow || retrieval?.truncated))
    const rangeTag = showRange ? ` (L${ranges![0]!.line}–${ranges![0]!.endLine})` : ''
    const partial = retrieval?.truncated ? (english() ? ' · partial' : ' · 部分') : ''
    const outBytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    const sizeSuffix = outBytes >= 4096 ? ` · ${formatByteSize(outBytes)}` : ''
    return (english() ? `${lines} ${lines === 1 ? 'line' : 'lines'}` : `${lines} 行`) + rangeTag + partial + sizeSuffix
  }
  if (call.name === 'run_command' && result.data?.kind === 'command') {
    const totalLines = countLines(result.data.stdout) + countLines(result.data.stderr ?? '')
    return totalLines > 0
      ? (english() ? `${totalLines} ${totalLines === 1 ? 'line' : 'lines'}` : `${totalLines} 行`)
      : ''
  }
  if (['list_directory', 'search_files', 'search_content', 'code_navigation'].includes(call.name)) {
    const known = retrieval?.total ?? retrieval?.resources.length ?? countLines(result.output)
    const plus = retrieval && !retrieval.totalIsExact ? '+' : ''
    if (call.name === 'list_directory') {
      return english() ? `${known}${plus} ${known === 1 && !plus ? 'entry' : 'entries'}` : `${known}${plus} 项`
    }
    if (call.name === 'search_content') {
      const fileSet = retrieval?.resources.length
        ? new Set(retrieval.resources.map(r => r.path).filter(Boolean)).size
        : 0
      const fileSpan = fileSet > 1 ? (english() ? ` in ${fileSet} files` : ` · ${fileSet} 个文件`) : ''
      return (english() ? `${known}${plus} ${known === 1 && !plus ? 'match' : 'matches'}` : `${known}${plus} 处匹配`) + fileSpan
    }
    if (call.name === 'code_navigation') {
      return english() ? `${known}${plus} ${known === 1 && !plus ? 'symbol' : 'symbols'}` : `${known}${plus} 处符号`
    }
    return english() ? `${known}${plus} ${known === 1 && !plus ? 'file' : 'files'}` : `${known}${plus} 个文件`
  }
  if (result.data?.kind === 'web_search') {
    const n = result.data.response.results.length
    return english() ? `${n} ${n === 1 ? 'source' : 'sources'}` : `${n} 个来源`
  }
  if (call.name === 'web_fetch') {
    const bytes = result.output ? Buffer.byteLength(result.output, 'utf8') : 0
    return bytes > 0 ? formatByteSize(bytes) : (english() ? 'done' : '完成')
  }
  const summary = toolResultSummary(call, result).text
  return oneLine(summary, 42)
}

function stripInternalShellReceipt(text: string): string {
  return text
    .replace(/^log:\s+.*runtime_shell_[^\s]+\.jsonl\s*$/gm, '')
    .replace(/^Process exited with code 0\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function toolEvidenceOutput(_call: ToolCall, result: ToolResult): string {
  const data = result.data
  if (data?.kind !== 'command') return result.output
  const parts: string[] = []
  const stdout = data.stdout ? data.stdout.replace(/\n$/, '') : ''
  const stderr = data.stderr ? data.stderr.replace(/\n$/, '') : ''
  if (stdout) parts.push(stdout)
  if (stderr) parts.push(stderr)
  const isFailure = result.isError || toolResultFailed(result)
  if (!stdout && !stderr && isFailure) {
    const cleaned = stripInternalShellReceipt(result.output || data.error || '')
    if (cleaned && cleaned !== 'No output') parts.push(cleaned)
  } else if (result.isError && result.output) {
    let explanation = result.output
    for (const captured of [data.stdout, data.stderr]) if (captured) explanation = explanation.split(captured).join('')
    explanation = stripInternalShellReceipt(explanation.replace(/^Error(?: \([^)]*\))?:\s*/, ''))
    if (explanation && explanation !== 'No output') parts.push(explanation)
  }
  return parts.join('\n')
}
