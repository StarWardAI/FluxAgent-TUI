import { getLocale, t, type MessageKey } from '../i18n'
import type { SkillCommand } from '../host/terminalHost'

export interface TerminalCommand {
  name: string
  description: string
  argHint?: string
  skill?: string
  matchedIndices?: readonly number[]
}

const BUILTIN: ReadonlyArray<{ name: string; description: MessageKey; argZh?: string; argEn?: string }> = [
  { name: 'new', description: 'command.new' },
  { name: 'clear', description: 'command.clear' },
  { name: 'resume', description: 'command.resume' },
  { name: 'rename', description: 'command.rename', argZh: '<标题>', argEn: '<title>' },
  { name: 'plan', description: 'command.plan' },
  { name: 'vibe', description: 'command.vibe' },
  { name: 'model', description: 'command.model', argZh: '[模型]', argEn: '[model]' },
  { name: 'setup', description: 'command.setup' },
  { name: 'retry', description: 'command.retry' },
  { name: 'effort', description: 'command.effort', argZh: '[low|medium|high|max|off]', argEn: '[low|medium|high|max|off]' },
  { name: 'permissions', description: 'command.permissions', argZh: '[ask|agent|full]', argEn: '[ask|agent|full]' },
  { name: 'sandbox', description: 'command.sandbox', argZh: '[status|isolated|allowlist|open|local|allow <域名>]', argEn: '[status|isolated|allowlist|open|local|allow <domain>]' },
  { name: 'hooks', description: 'command.hooks', argZh: '[list|trust|reload]', argEn: '[list|trust|reload]' },
  { name: 'context', description: 'command.context' },
  { name: 'compact', description: 'command.compact' },
  { name: 'diff', description: 'command.diff' },
  { name: 'copy', description: 'command.copy', argZh: '[序号|reply]', argEn: '[n|reply]' },
  { name: 'export', description: 'command.export', argZh: '[文件.md]', argEn: '[file.md]' },
  { name: 'editor', description: 'command.editor' },
  { name: 'todos', description: 'command.todos' },
  { name: 'bashes', description: 'command.bashes' },
  { name: 'subagents', description: 'command.subagents' },
  { name: 'memory', description: 'command.memory', argZh: '[内容]', argEn: '[note]' },
  { name: 'init', description: 'command.init' },
  { name: 'mcp', description: 'command.mcp' },
  { name: 'cost', description: 'command.cost' },
  { name: 'doctor', description: 'command.doctor' },
  { name: 'rewind', description: 'command.rewind' },
  { name: 'vim', description: 'command.vim' },
  { name: 'statusline', description: 'command.statusline', argZh: '[命令|off]', argEn: '[cmd|off]' },
  { name: 'motion', description: 'command.motion', argZh: '[on|off]', argEn: '[on|off]' },
  { name: 'transcript', description: 'command.transcript' },
  { name: 'help', description: 'command.help' },
  { name: 'exit', description: 'command.exit' },
]

const BUILTIN_NAMES = new Set(BUILTIN.map(command => command.name))
const BUILTIN_ALIASES = ['status', 'quit'] as const

/** Single source of truth for built-in slash commands that execute directly on Enter. */
export const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_NAMES,
  ...BUILTIN_ALIASES,
])

function scoreCommandMatch(targetRaw: string, needle: string): { score: number; indices: number[] } | null {
  if (!needle) return { score: 1, indices: [] }
  const target = targetRaw.toLowerCase()
  if (target.startsWith(needle)) {
    return {
      score: 1_000 - target.length,
      indices: Array.from({ length: needle.length }, (_, idx) => idx),
    }
  }
  // Multi-word commands only match from the leading command prefix.
  if (target.includes(' ') || needle.length < 2) return null

  const sub = target.indexOf(needle)
  if (sub > 0) {
    return {
      score: 650 - sub * 12 - target.length,
      indices: Array.from({ length: needle.length }, (_, idx) => sub + idx),
    }
  }

  // Ordered subsequence fuzzy match (e.g. `rsm` -> `resume`, `ctx` -> `context`, `prm` -> `permissions`)
  const indices: number[] = []
  let cursor = 0
  let consecutiveBonus = 0
  for (let nIdx = 0; nIdx < needle.length; nIdx++) {
    const ch = needle[nIdx]!
    const found = target.indexOf(ch, cursor)
    if (found < 0) return null
    if (indices.length > 0 && found === indices.at(-1)! + 1) consecutiveBonus += 25
    if (found === 0 || target[found - 1] === ' ' || target[found - 1] === '-') consecutiveBonus += 35
    indices.push(found)
    cursor = found + 1
  }
  const span = indices.at(-1)! - indices[0]! + 1
  if (needle.length / span < 0.35) return null
  return {
    score: 300 + consecutiveBonus - indices[0]! * 15 - (span - needle.length) * 8,
    indices,
  }
}

export function matchCommands(prefix: string, skills: readonly SkillCommand[] = []): TerminalCommand[] {
  const needle = prefix.toLowerCase()
  const zh = getLocale() === 'zh-CN'
  const commands: TerminalCommand[] = [
    ...BUILTIN.map(command => {
      const argHint = zh ? command.argZh : command.argEn
      return {
        name: command.name,
        description: t(command.description),
        ...(argHint ? { argHint } : {}),
      }
    }),
    ...skills
      .filter(skill => !BUILTIN_NAMES.has(skill.command.toLowerCase()))
      .map(skill => ({
        name: skill.command,
        description: skill.description || skill.name,
        skill: skill.id,
      })),
  ]
  if (!needle) return commands
  const scored: Array<{ cmd: TerminalCommand; score: number }> = []
  for (const cmd of commands) {
    const match = scoreCommandMatch(cmd.name, needle)
    if (match) {
      scored.push({
        cmd: { ...cmd, matchedIndices: match.indices },
        score: match.score,
      })
    }
  }
  return scored.sort((a, b) => b.score - a.score).map(entry => entry.cmd)
}

export function parseCommand(raw: string): { name: string; args: string } {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(raw.trim())
  return { name: (match?.[1] ?? '').toLowerCase(), args: (match?.[2] ?? '').trim() }
}
