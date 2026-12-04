import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalPolicy } from '@fluxos/contracts/agentTypes'
import { t } from './i18n'
import type { OutputFormat } from './headless'
import type { StartupAction } from './ui/terminalApp'

function version(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
  } catch {
    return 'unknown'
  }
}

export interface PrintOptions {
  prompt: string
  format: OutputFormat
  approval?: ApprovalPolicy
  maxTurns?: number
  model?: string
  systemPrompt?: string
  allowedTools?: string[]
  disallowedTools?: string[]
  jsonSchema?: Record<string, unknown>
  resumeSessionId?: string
}

export interface ParsedCliArguments {
  action: StartupAction
  print?: PrintOptions
  prompt?: string
  approval?: ApprovalPolicy
  model?: string
  systemPrompt?: string
  allowedTools?: string[]
  disallowedTools?: string[]
  resumeSessionId?: string
}

const FORMATS: ReadonlySet<string> = new Set<OutputFormat>(['text', 'json', 'stream-json'])
const POLICIES: ReadonlySet<string> = new Set<ApprovalPolicy>(['ask', 'agent', 'full'])
const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '--continue',
  '-r',
  '--resume',
  '-p',
  '--print',
  '--output-format',
  '--approval',
  '--max-turns',
  '--model',
  '--system-prompt',
  '--allowed-tools',
  '--disallowed-tools',
  '--json-schema',
  '-h',
  '--help',
  '-v',
  '--version',
])

function isKnownCliFlag(token: string): boolean {
  if (token === '--') return true
  const eqIndex = token.startsWith('--') ? token.indexOf('=') : -1
  const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token
  return KNOWN_FLAGS.has(flagName)
}

function splitToolList(rawValues: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawValues) {
    for (const part of raw.split(/[\s,]+/)) {
      const trimmed = part.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
    }
  }
  return out
}

export function parseArguments(argv: readonly string[]): ParsedCliArguments | { exit: string; code: number } {
  let action: StartupAction = 'new'
  let print: { prompt: string } | undefined
  let format: string | undefined
  let approval: string | undefined
  let maxTurnsRaw: string | undefined
  let modelRaw: string | undefined
  let systemPromptRaw: string | undefined
  const allowedToolsRaw: string[] = []
  const disallowedToolsRaw: string[] = []
  let jsonSchemaRaw: string | undefined
  let resumeRaw: string | undefined
  const positionalRaw: string[] = []
  let endOfFlags = false
  const usageError = (message: string) => ({ exit: `${message}\n\n${t('cli.usage')}`, code: 2 })
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (endOfFlags) {
      positionalRaw.push(argument)
      continue
    }
    if (argument === '--') {
      endOfFlags = true
      continue
    }
    const [flag, inline] = argument.startsWith('--') && argument.includes('=')
      ? [argument.slice(0, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)]
      : [argument, undefined]
    const value = () => inline ?? (argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('-') ? argv[++index] : undefined)
    const textValue = () => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next === undefined || isKnownCliFlag(next)) return undefined
      index += 1
      return next
    }
    if (flag === '-c' || flag === '--continue') action = 'continue'
    else if (flag === '-r' || flag === '--resume') {
      action = 'resume'
      const candidate = value()
      if (candidate !== undefined) resumeRaw = candidate
    }
    else if (flag === '-p' || flag === '--print') print = { prompt: textValue() ?? '' }
    else if (flag === '--output-format') format = value() ?? ''
    else if (flag === '--approval') approval = value() ?? ''
    else if (flag === '--max-turns') maxTurnsRaw = value() ?? ''
    else if (flag === '--model') modelRaw = value() ?? ''
    else if (flag === '--system-prompt') systemPromptRaw = textValue() ?? ''
    else if (flag === '--allowed-tools') allowedToolsRaw.push(value() ?? '')
    else if (flag === '--disallowed-tools') disallowedToolsRaw.push(value() ?? '')
    else if (flag === '--json-schema') jsonSchemaRaw = textValue() ?? ''
    else if (flag === '-h' || flag === '--help') return { exit: t('cli.usage'), code: 0 }
    else if (flag === '-v' || flag === '--version') return { exit: `FluxAgent ${version()}`, code: 0 }
    else if (!argument.startsWith('-') || argument === '-') positionalRaw.push(argument)
    else return usageError(t('cli.unknownOption', { option: argument }))
  }

  if (!print) {
    if (format !== undefined) return usageError(t('cli.printOnly', { option: '--output-format' }))
    if (maxTurnsRaw !== undefined) return usageError(t('cli.printOnly', { option: '--max-turns' }))
    if (jsonSchemaRaw !== undefined) return usageError(t('cli.printOnly', { option: '--json-schema' }))
  }

  if (format !== undefined && !FORMATS.has(format)) return usageError(t('cli.invalidValue', { option: '--output-format', value: format }))
  if (approval !== undefined && !POLICIES.has(approval)) return usageError(t('cli.invalidValue', { option: '--approval', value: approval }))

  let maxTurns: number | undefined
  if (maxTurnsRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(maxTurnsRaw)) return usageError(t('cli.invalidValue', { option: '--max-turns', value: maxTurnsRaw }))
    maxTurns = Number(maxTurnsRaw)
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
      return usageError(t('cli.invalidValue', { option: '--max-turns', value: maxTurnsRaw }))
    }
  }

  let resumeSessionId: string | undefined
  if (action === 'resume') {
    if (print) {
      const trimmedResume = resumeRaw?.trim() ?? ''
      if (!trimmedResume) return usageError(t('cli.invalidValue', { option: '--resume', value: resumeRaw ?? '' }))
      resumeSessionId = trimmedResume
    } else if (resumeRaw !== undefined) {
      const trimmedResume = resumeRaw.trim()
      if (!trimmedResume) return usageError(t('cli.invalidValue', { option: '--resume', value: resumeRaw }))
      resumeSessionId = trimmedResume
    }
  }

  let model: string | undefined
  if (modelRaw !== undefined) {
    model = modelRaw.trim()
    if (!model) return usageError(t('cli.invalidValue', { option: '--model', value: modelRaw }))
  }

  let systemPrompt: string | undefined
  if (systemPromptRaw !== undefined) {
    systemPrompt = systemPromptRaw.trim()
    if (!systemPrompt) return usageError(t('cli.invalidValue', { option: '--system-prompt', value: systemPromptRaw }))
  }

  let allowedTools: string[] | undefined
  if (allowedToolsRaw.length > 0) {
    if (allowedToolsRaw.some(entry => !entry.trim())) {
      return usageError(t('cli.invalidValue', { option: '--allowed-tools', value: allowedToolsRaw.join(',') }))
    }
    allowedTools = splitToolList(allowedToolsRaw)
    if (!allowedTools.length) return usageError(t('cli.invalidValue', { option: '--allowed-tools', value: allowedToolsRaw.join(',') }))
  }

  let disallowedTools: string[] | undefined
  if (disallowedToolsRaw.length > 0) {
    if (disallowedToolsRaw.some(entry => !entry.trim())) {
      return usageError(t('cli.invalidValue', { option: '--disallowed-tools', value: disallowedToolsRaw.join(',') }))
    }
    disallowedTools = splitToolList(disallowedToolsRaw)
    if (!disallowedTools.length) return usageError(t('cli.invalidValue', { option: '--disallowed-tools', value: disallowedToolsRaw.join(',') }))
  }

  if (!print) {
    const interactivePrompt = positionalRaw.map(part => part.trim()).filter(Boolean).join(' ') || undefined
    return {
      action,
      ...(interactivePrompt ? { prompt: interactivePrompt } : {}),
      ...(approval ? { approval: approval as ApprovalPolicy } : {}),
      ...(model ? { model } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }
  }

  let jsonSchema: Record<string, unknown> | undefined
  if (jsonSchemaRaw !== undefined) {
    const trimmedSchema = jsonSchemaRaw.trim()
    if (!trimmedSchema) return usageError(t('cli.invalidValue', { option: '--json-schema', value: jsonSchemaRaw }))
    try {
      const parsed = JSON.parse(trimmedSchema) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return usageError(t('cli.invalidValue', { option: '--json-schema', value: jsonSchemaRaw }))
      }
      jsonSchema = parsed as Record<string, unknown>
    } catch {
      return usageError(t('cli.invalidValue', { option: '--json-schema', value: jsonSchemaRaw }))
    }
  }

  const combinedPrintPrompt = [print.prompt, ...positionalRaw].map(part => part.trim()).filter(Boolean).join(' ')
  return {
    action,
    print: {
      prompt: combinedPrintPrompt,
      format: (format ?? 'text') as OutputFormat,
      ...(approval ? { approval: approval as ApprovalPolicy } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(model ? { model } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      ...(jsonSchema ? { jsonSchema } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    },
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  let text = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) text += chunk
  return text
}

async function printMode(action: StartupAction, options: PrintOptions): Promise<number> {
  const piped = (await readStdin()).trim()
  const prompt = [options.prompt.trim(), piped].filter(Boolean).join('\n\n')
  if (!prompt) {
    process.stderr.write(`${t('print.noPrompt')}\n`)
    return 2
  }
  const [{ runHeadless }, { TerminalHost }] = await Promise.all([
    import('./headless'),
    import('./host/terminalHost'),
  ])
  const host = await TerminalHost.open({ workspacePath: process.cwd() })
  let interrupt!: () => void
  const interrupted = new Promise<void>(resolve => { interrupt = resolve })
  const onStdoutError = (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE') interrupt()
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  process.stdout.on('error', onStdoutError)
  try {
    return await runHeadless({
      host,
      prompt,
      format: options.format,
      continueLatest: action === 'continue' && !options.resumeSessionId,
      resumeSessionId: options.resumeSessionId,
      approval: options.approval,
      maxTurns: options.maxTurns,
      model: options.model,
      systemPrompt: options.systemPrompt,
      allowedTools: options.allowedTools,
      disallowedTools: options.disallowedTools,
      jsonSchema: options.jsonSchema,
      stdout: process.stdout,
      stderr: process.stderr,
      interrupted,
    })
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', interrupt)
    process.stdout.removeListener('error', onStdoutError)
    await host.dispose()
  }
}

async function main(): Promise<number> {
  const parsed = parseArguments(process.argv.slice(2))
  if ('exit' in parsed) {
    ;(parsed.code === 0 ? process.stdout : process.stderr).write(`${parsed.exit}\n`)
    return parsed.code
  }
  if (parsed.print) return printMode(parsed.action, parsed.print)
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(`${t('error.notTty')}\n`)
    return 2
  }

  const [{ TerminalHost }, { NativeTerminalRenderer, TerminalSession }, { TerminalApp }] = await Promise.all([
    import('./host/terminalHost'),
    import('./terminal'),
    import('./ui/terminalApp'),
  ])

  const host = await TerminalHost.open({ workspacePath: process.cwd() })
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await host.dispose()
  }
  if (parsed.model !== undefined) {
    try {
      host.setEphemeralModel(parsed.model)
    } catch (error) {
      await dispose()
      process.stderr.write(`${t('cli.invalidValue', { option: '--model', value: error instanceof Error ? error.message : String(error) })}\n`)
      return 2
    }
  }
  if (parsed.approval) host.setApprovalPolicy(parsed.approval)
  if (parsed.systemPrompt !== undefined) host.setSystemPromptOverride(parsed.systemPrompt)
  if (parsed.allowedTools !== undefined || parsed.disallowedTools !== undefined) {
    host.setToolRestrictions({
      allowedTools: parsed.allowedTools,
      disallowedTools: parsed.disallowedTools,
    })
  }

  const renderer = new NativeTerminalRenderer({ output: process.stdout, fps: 30 })
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  let presentedApproval: string | undefined
  let session!: InstanceType<typeof TerminalSession>
  const app = new TerminalApp({
    host,
    startup: parsed.action,
    resumeSessionId: parsed.resumeSessionId,
    initialPrompt: parsed.prompt,
    version: version(),
    columns: process.stdout.columns,
    rows: process.stdout.rows,
    onFrame: (frame, signature) => {
      renderer.render(frame)
      if (!signature) { presentedApproval = undefined; return }
      if (signature === presentedApproval) return true
      // Present a new consent subject before accepting an action for it.
      renderer.flush()
      const shown = renderer.isPresented(frame)
      if (shown) presentedApproval = signature
      return shown
    },
    onExit: () => finish(),
    onInvalidate: () => renderer.invalidate(),
    onOsc52: sequence => {
      if (process.env.SSH_TTY || process.env.SSH_CONNECTION || process.env.TERM_PROGRAM !== 'Apple_Terminal') {
        process.stdout.write(sequence)
      }
    },
    onExternalEditor: initialDraft => session.suspendAround(() => {
      const dir = mkdtempSync(join(tmpdir(), 'fluxagent-edit-'))
      const file = join(dir, 'prompt.md')
      try {
        writeFileSync(file, initialDraft, 'utf8')
        const rawCmd = (process.env.VISUAL || process.env.EDITOR || 'vi').trim()
        const res = spawnSync(process.env.SHELL || '/bin/sh', ['-c', `${rawCmd} "$1"`, 'fluxagent-editor', file], {
          stdio: 'inherit',
        })
        if (res.status !== 0) return null
        return readFileSync(file, 'utf8')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }),
  })
  session = new TerminalSession({
    input: process.stdin, output: process.stdout,
    onInput: data => app.write(data),
    onResize: (columns, rows) => { renderer.invalidate(); app.resize(columns, rows) },
    mouseTracking: true,
    probeBackground: !process.env.FLUXAGENT_THEME && !process.env.COLORFGBG && process.env.TERM !== 'dumb',
    onResume: () => { renderer.invalidate(); app.resize(process.stdout.columns, process.stdout.rows) },
    onInterrupt: () => finish(),
  })
  try {
    session.start()
    app.start()
    await done
  } finally {
    app.dispose()
    renderer.dispose()
    session.stop()
    await dispose()
  }
  return 0
}

const isTestWorkerImport = Boolean(process.env.VITEST)
  && !process.argv[1]?.endsWith('cli.ts')
  && !process.argv[1]?.endsWith('cli.mjs')

if (!isTestWorkerImport) {
  main().then(code => process.exit(code), error => {
    process.stderr.write(`${t('error.prefix', { message: error instanceof Error ? error.stack || error.message : String(error) })}\n`)
    process.exit(1)
  })
}
