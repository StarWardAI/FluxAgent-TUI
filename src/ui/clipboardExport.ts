import { writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { getLocale } from '../i18n.js'
import { sanitizeTerminalText, toolResultSummary, toolTitle } from './toolPresentation.js'
import type { Block, TranscriptState } from './transcript.js'

interface CopyExtraction {
  readonly kind: 'code' | 'reply'
  readonly text: string
  readonly language?: string
  readonly index?: number
  readonly totalCodeBlocks?: number
  readonly lineCount: number
}

interface ExtractedFence {
  readonly code: string
  readonly language: string
}

function extractFencesFromMarkdown(markdown: string): ExtractedFence[] {
  const fences: ExtractedFence[] = []
  const pattern = /```([^\n`]*)\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(markdown)) !== null) {
    const language = (match[1] ?? '').trim().split(/\s+/)[0] ?? ''
    const code = (match[2] ?? '').replace(/\n$/, '')
    if (code.trim()) fences.push({ code, language })
  }
  return fences
}

/**
 * Extracts raw lossless code or assistant prose from the transcript:
 * - `/copy` (no args): copies the latest fenced code block if the most recent assistant
 *   turn contains code, otherwise copies the latest assistant reply verbatim.
 * - `/copy <n>` (1-based from newest): copies the n-th most recent fenced code block.
 * - `/copy reply` | `/copy text`: copies the latest assistant reply verbatim.
 */
export function extractCopyTarget(transcript: TranscriptState, rawArg = ''): CopyExtraction | null {
  const arg = rawArg.trim().toLowerCase()
  const assistantBlocks = transcript.blocks.filter((b): b is Extract<Block, { kind: 'assistant' }> => b.kind === 'assistant' && Boolean(b.text.trim()))
  if (!assistantBlocks.length) return null

  // Group continuation assistant blocks belonging to the latest turn
  const latestReplyParts: string[] = []
  for (let idx = assistantBlocks.length - 1; idx >= 0; idx--) {
    const item = assistantBlocks[idx]!
    latestReplyParts.unshift(item.text.trim())
    if (!item.continuation) break
  }
  const latestReply = latestReplyParts.join('\n\n')

  if (arg === 'reply' || arg === 'text' || arg === 'all') {
    return {
      kind: 'reply',
      text: latestReply,
      lineCount: latestReply.split('\n').length,
    }
  }

  const allFences = assistantBlocks.flatMap(block => extractFencesFromMarkdown(block.text)).reverse()

  if (/^\d+$/.test(arg)) {
    const requested = Math.max(1, Number(arg))
    const chosen = allFences[requested - 1]
    if (!chosen) return null
    return {
      kind: 'code',
      text: chosen.code,
      language: chosen.language || undefined,
      index: requested,
      totalCodeBlocks: allFences.length,
      lineCount: chosen.code.split('\n').length,
    }
  }

  const latestFences = extractFencesFromMarkdown(latestReply)
  if (latestFences.length > 0) {
    const newest = latestFences.at(-1)!
    return {
      kind: 'code',
      text: newest.code,
      language: newest.language || undefined,
      index: 1,
      totalCodeBlocks: allFences.length,
      lineCount: newest.code.split('\n').length,
    }
  }

  return {
    kind: 'reply',
    text: latestReply,
    lineCount: latestReply.split('\n').length,
  }
}

/** Encodes text as a bounded OSC 52 terminal clipboard sequence (< 72KB raw). */
export function buildOsc52Sequence(text: string): string | null {
  const bytes = Buffer.from(text, 'utf8')
  if (!bytes.length || bytes.length > 72 * 1024) return null
  return `\x1b]52;c;${bytes.toString('base64')}\x07`
}

function defaultExportFilename(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `fluxagent-session-${stamp}.md`
}

function formatSessionMarkdown(options: {
  title?: string
  model: string
  workspacePath: string
  transcript: TranscriptState
}): string {
  const zh = getLocale() === 'zh-CN'
  const heading = options.title?.trim() || (zh ? 'FluxAgent 会话记录' : 'FluxAgent Session Export')
  const lines: string[] = [
    `# ${heading}`,
    '',
    `- **${zh ? '模型' : 'Model'}**: \`${options.model || '—'}\``,
    `- **${zh ? '工作区' : 'Workspace'}**: \`${options.workspacePath}\``,
    `- **${zh ? '导出时间' : 'Exported'}**: ${new Date().toISOString()}`,
    '',
    '---',
    '',
  ]

  for (const block of options.transcript.blocks) {
    switch (block.kind) {
      case 'user':
        lines.push(`## ❯ ${zh ? '用户' : 'User'}`, '', block.text.trim(), '')
        break
      case 'thinking':
        if (block.text.trim()) {
          lines.push(
            '<details>',
            `<summary>${zh ? '思考过程' : 'Thinking'}</summary>`,
            '',
            block.text.trim(),
            '',
            '</details>',
            '',
          )
        }
        break
      case 'assistant':
        if (!block.continuation) lines.push(`## ⏺ FluxAgent`, '')
        lines.push(block.text.trim(), '')
        break
      case 'tool': {
        const title = toolTitle(block.call)
        const summary = block.result ? toolResultSummary(block.call, block.result).text : block.status
        const target = title.target ? ` \`${sanitizeTerminalText(title.target)}\`` : ''
        lines.push(`- **${sanitizeTerminalText(title.verb)}**${target}${summary ? ` — ${sanitizeTerminalText(summary)}` : ''}`)
        if (block.result?.changeSummary?.after !== undefined && block.result.changeSummary.before !== undefined) {
          lines.push('  ```diff')
          const pathLabel = block.result.changeSummary.path
          lines.push(`  --- a/${pathLabel}`, `  +++ b/${pathLabel}`)
          lines.push(`  @@ +${block.result.changeSummary.addedLines} -${block.result.changeSummary.removedLines} @@`)
          lines.push('  ```')
        }
        lines.push('')
        break
      }
      case 'detail':
        if (block.title.startsWith('! ')) {
          lines.push(`### \`${sanitizeTerminalText(block.title)}\``, '', '```text', block.text.trimEnd(), '```', '')
        }
        break
      default:
        break
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

export function exportSessionToFile(options: {
  workspacePath: string
  rawTarget?: string
  title?: string
  model: string
  transcript: TranscriptState
}): { fullPath: string; displayPath: string; blockCount: number } {
  const targetName = options.rawTarget?.trim() || defaultExportFilename()
  const withExt = /\.[a-z0-9]+$/i.test(targetName) ? targetName : `${targetName}.md`
  const fullPath = isAbsolute(withExt) ? resolve(withExt) : resolve(options.workspacePath, withExt)
  const markdown = formatSessionMarkdown(options)
  writeFileSync(fullPath, markdown, 'utf8')
  const rel = relative(options.workspacePath, fullPath)
  const displayPath = !rel.startsWith('..') && !isAbsolute(rel) ? rel : fullPath
  return {
    fullPath,
    displayPath,
    blockCount: options.transcript.blocks.length,
  }
}
