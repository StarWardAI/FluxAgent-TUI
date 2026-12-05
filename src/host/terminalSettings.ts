import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'

/** Terminal-client preferences; they are not part of the kernel configuration. */
export interface TerminalSettings {
  vim?: boolean
  reducedMotion?: boolean
  statusLine?: { command: string }
}

const STATUS_LINE_TIMEOUT_MS = 2_000
const STATUS_LINE_OUTPUT_LIMIT = 4_096

export function loadTerminalSettings(path: string): TerminalSettings {
  if (!existsSync(path)) return {}
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const settings: TerminalSettings = {}
  if (typeof raw.vim === 'boolean') settings.vim = raw.vim
  if (typeof raw.reducedMotion === 'boolean') settings.reducedMotion = raw.reducedMotion
  const statusLine = raw.statusLine as { command?: unknown } | undefined
  if (typeof statusLine?.command === 'string' && statusLine.command.trim()) settings.statusLine = { command: statusLine.command }
  return settings
}

export function saveTerminalSettings(path: string, settings: TerminalSettings): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

/** Keeps SGR colors; every other control sequence or character is dropped. */
export function statusLineText(output: string): string {
  const line = output.split(/\r?\n/).find(item => item.trim()) ?? ''
  return line
    .replace(/\x1b\[[0-9;:]*m|\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|.)/g, sequence => /^\x1b\[[0-9;:]*m$/.test(sequence) ? sequence : '')
    .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, '')
    .trimEnd()
}

/** Runs the user's status-line command with the session state on stdin; '' on failure or timeout. */
export function runStatusLine(command: string, cwd: string, input: unknown): Promise<string> {
  return new Promise(resolve => {
    const env = buildSanitizedChildEnv({ baseEnv: process.env })
    const child = spawn(process.env.SHELL || '/bin/sh', ['-c', command], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
    let output = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('') }, STATUS_LINE_TIMEOUT_MS)
    child.stdout!.on('data', (chunk: Buffer) => { if (output.length < STATUS_LINE_OUTPUT_LIMIT) output += chunk.toString('utf8') })
    child.once('error', () => { clearTimeout(timer); resolve('') })
    child.once('close', code => { clearTimeout(timer); resolve(code === 0 ? statusLineText(output) : '') })
    child.stdin!.on('error', () => {})
    child.stdin!.end(`${JSON.stringify(input)}\n`)
  })
}
