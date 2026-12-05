import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseArguments } from './cli'
import { runHeadless, stripMarkdownJsonFence, TOOL_OUTPUT_PREVIEW_LIMIT, validateJsonSchema } from './headless'
import { setLocale } from './i18n'
import { TerminalHost } from './host/terminalHost'
import { FakeProvider } from './testing/fakeProvider'

let root: string
let provider: FakeProvider
let baseUrl: string
const hosts: TerminalHost[] = []

function sink() {
  let text = ''
  return { write: (chunk: string) => { text += chunk }, get text() { return text } }
}

async function openHost(configure = true): Promise<TerminalHost> {
  const host = await TerminalHost.open({ workspacePath: join(root, 'workspace'), dataRoot: join(root, 'data'), connectMcp: false })
  hosts.push(host)
  if (configure) host.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'local-test-only', model: 'fake-model' })
  return host
}

beforeEach(async () => {
  setLocale('zh-CN')
  root = mkdtempSync(join(tmpdir(), 'fluxagent-tui-print-'))
  mkdirSync(join(root, 'workspace'))
  provider = new FakeProvider()
  baseUrl = await provider.start()
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose()
  await provider.stop()
  rmSync(root, { recursive: true, force: true })
})

describe('print mode', () => {
  it('prints only the final answer as text', async () => {
    const host = await openHost()
    provider.enqueue({ thinking: '想一想', text: '最终回答。' })
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({ host, prompt: '问一下', format: 'text', continueLatest: false, stdout, stderr })
    expect(code).toBe(0)
    expect(stdout.text).toBe('最终回答。\n')
    expect(stderr.text).toBe('')
  })

  it('reports the run as one JSON object', async () => {
    const host = await openHost()
    provider.enqueue({ thinking: '先推演一下', text: 'JSON 回答' })
    const stdout = sink()
    const code = await runHeadless({ host, prompt: '问', format: 'json', continueLatest: false, stdout, stderr: sink() })
    const result = JSON.parse(stdout.text)
    expect(code).toBe(0)
    expect(result).toMatchObject({ type: 'result', outcome: 'completed', result: 'JSON 回答', conversationId: host.conversationId, model: 'fake-model' })
    expect(result.usage.input).toBeGreaterThan(0)
    expect(typeof result.usage.cached).toBe('number')
    expect(typeof result.usage.reasoning).toBe('number')
    expect(typeof result.usage.cacheHitRate).toBe('number')
    expect(result.usage.turns).toBe(1)
  })

  it('denies approval requests by default and continues', async () => {
    const host = await openHost()
    provider.enqueue({ toolCalls: [{ name: 'run_command', arguments: { command: 'echo print-denied' } }] }, { text: '没有执行。' })
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({ host, prompt: '跑一下', format: 'text', continueLatest: false, stdout, stderr })
    expect(code).toBe(0)
    expect(stderr.text).toContain('已拒绝：echo print-denied')
    expect(stdout.text).toBe('没有执行。\n')
    expect(host.turns().flatMap(turn => turn.toolResults ?? []).some(result => result.errorKind === 'permission')).toBe(true)
  })

  it('runs approved tools with --approval full', async () => {
    const host = await openHost()
    provider.enqueue({ toolCalls: [{ name: 'run_command', arguments: { command: 'echo print-allowed' } }] }, { text: '执行完了。' })
    const stderr = sink()
    const code = await runHeadless({ host, prompt: '跑', format: 'text', continueLatest: false, approval: 'full', stdout: sink(), stderr })
    expect(code).toBe(0)
    expect(stderr.text).toBe('')
    const output = host.turns().flatMap(turn => turn.toolResults ?? []).map(result => result.output).join('\n')
    expect(output).toContain('print-allowed')
    expect(host.config.approvalPolicy).toBe('ask')
  })

  it('fails without a configured model', async () => {
    const host = await openHost(false)
    const stderr = sink()
    expect(await runHeadless({ host, prompt: '问', format: 'text', continueLatest: false, stdout: sink(), stderr })).toBe(1)
    expect(stderr.text).toContain('还没有配置模型')
  })

  it('streams real-time NDJSON events in stream-json mode', async () => {
    const host = await openHost()
    provider.enqueue(
      {
        text: '先检查工作区。',
        toolCalls: [{ name: 'run_command', arguments: { command: 'echo stream-ndjson-ok' } }],
      },
      {
        text: '全部完成！',
      },
    )
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({
      host,
      prompt: '执行并汇报',
      format: 'stream-json',
      continueLatest: false,
      approval: 'full',
      stdout,
      stderr,
    })

    expect(code).toBe(0)
    expect(stderr.text).toBe('')

    const lines = stdout.text.trim().split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(6)
    const events = lines.map(line => JSON.parse(line) as Record<string, unknown>)

    expect(events[0]).toMatchObject({
      type: 'system',
      subtype: 'init',
      conversationId: host.conversationId,
      model: 'fake-model',
    })
    expect(typeof events[0]!.timestamp).toBe('number')

    const deltas = events.filter(event => event.type === 'assistant_delta')
    expect(deltas.length).toBeGreaterThan(0)
    expect(deltas.map(item => String(item.text)).join('')).toContain('全部完成！')

    const toolCalls = events.filter(event => event.type === 'tool_call')
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({
      type: 'tool_call',
      name: 'run_command',
      arguments: { command: 'echo stream-ndjson-ok' },
    })
    expect(typeof toolCalls[0]!.id).toBe('string')

    const toolResults = events.filter(event => event.type === 'tool_result')
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]).toMatchObject({
      type: 'tool_result',
      toolCallId: toolCalls[0]!.id,
      name: 'run_command',
      isError: false,
    })
    expect(String(toolResults[0]!.outputPreview)).toContain('stream-ndjson-ok')

    const turnCompletes = events.filter(event => event.type === 'turn_complete')
    expect(turnCompletes).toHaveLength(2)
    expect(typeof turnCompletes[0]!.turnId).toBe('string')
    expect(turnCompletes[0]!.usage).toBeDefined()

    expect(events.at(-1)).toMatchObject({
      type: 'result',
      outcome: 'completed',
      result: '全部完成！',
      conversationId: host.conversationId,
      model: 'fake-model',
    })
    expect(typeof events.at(-1)!.durationMs).toBe('number')
  })

  it('stops cleanly when --max-turns is reached during a multi-turn tool loop', async () => {
    const host = await openHost()
    provider.enqueue(
      {
        text: '第一轮准备调用工具。',
        toolCalls: [{ name: 'run_command', arguments: { command: 'echo turn-1' } }],
      },
      {
        text: '第二轮不应执行。',
      },
    )
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({
      host,
      prompt: '限制一轮',
      format: 'stream-json',
      continueLatest: false,
      approval: 'full',
      maxTurns: 1,
      stdout,
      stderr,
    })

    const events = stdout.text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const turnCompletes = events.filter(event => event.type === 'turn_complete')
    expect(turnCompletes).toHaveLength(1)
    expect(provider.requests).toHaveLength(1)
    expect(code).toBe(1)
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      outcome: 'interrupted',
      conversationId: host.conversationId,
    })
  })

  it('completes normally when answer finishes within --max-turns', async () => {
    const host = await openHost()
    provider.enqueue({ text: '单轮即可答复。' })
    const stdout = sink()
    const code = await runHeadless({
      host,
      prompt: '快速答复',
      format: 'stream-json',
      continueLatest: false,
      maxTurns: 1,
      stdout,
      stderr: sink(),
    })
    const events = stdout.text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(code).toBe(0)
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      outcome: 'completed',
      result: '单轮即可答复。',
    })
  })

  it('parses --output-format stream-json and --max-turns in CLI arguments', () => {
    expect(parseArguments(['-p', 'hello', '--output-format', 'stream-json', '--max-turns', '3'])).toEqual({
      action: 'new',
      print: { prompt: 'hello', format: 'stream-json', maxTurns: 3 },
    })
    expect(parseArguments(['-p', 'hello', '--output-format=stream-json', '--max-turns=2', '--approval=full'])).toEqual({
      action: 'new',
      print: { prompt: 'hello', format: 'stream-json', maxTurns: 2, approval: 'full' },
    })
    expect(parseArguments(['--max-turns', '2'])).toMatchObject({ code: 2 })
    expect(parseArguments(['-p', 'hello', '--max-turns', '0'])).toMatchObject({ code: 2 })
    expect(parseArguments(['-p', 'hello', '--max-turns', 'abc'])).toMatchObject({ code: 2 })
  })

  it('parses headless & interactive CLI flags, hyphen prompts, and positional prompts', () => {
    // Bare -r without -p opens interactive resume picker as before
    expect(parseArguments(['-r'])).toEqual({ action: 'resume' })
    expect(parseArguments(['--resume'])).toEqual({ action: 'resume' })

    // -r <sessionId> without -p directly resumes <sessionId> in interactive TUI; -r without <sessionId> in -p mode is rejected
    expect(parseArguments(['-r', 'conv-123'])).toEqual({ action: 'resume', resumeSessionId: 'conv-123' })
    expect(parseArguments(['--resume=conv-456', '继续排查'])).toEqual({
      action: 'resume',
      resumeSessionId: 'conv-456',
      prompt: '继续排查',
    })
    expect(parseArguments(['-r', ''])).toMatchObject({ code: 2 })
    expect(parseArguments(['-r', '-p', 'hello'])).toMatchObject({ code: 2 })

    // Hyphen-prefixed prompts after -p / --print are preserved instead of swallowed
    expect(parseArguments(['-p', '- 列出三条修复建议'])).toEqual({
      action: 'new',
      print: { prompt: '- 列出三条修复建议', format: 'text' },
    })
    expect(parseArguments(['--print', '--fix-the-test'])).toEqual({
      action: 'new',
      print: { prompt: '--fix-the-test', format: 'text' },
    })

    // Interactive TUI unlocks --model, --approval, --system-prompt, --allowed-tools, --disallowed-tools, and positional prompt
    expect(
      parseArguments([
        '--model',
        'fake-model-large',
        '--approval',
        'agent',
        '--system-prompt',
        '- Concise mode',
        '--allowed-tools',
        'read_file, search_files',
        '--disallowed-tools',
        'run_command',
        '帮我检查并修复测试',
      ]),
    ).toEqual({
      action: 'new',
      prompt: '帮我检查并修复测试',
      model: 'fake-model-large',
      approval: 'agent',
      systemPrompt: '- Concise mode',
      allowedTools: ['read_file', 'search_files'],
      disallowedTools: ['run_command'],
    })

    // Full headless flags combined with -p
    const schema = {
      type: 'object',
      required: ['status', 'items'],
      properties: {
        status: { enum: ['ok', 'error'] },
        items: { type: 'array', items: { type: 'string' } },
      },
    }
    expect(
      parseArguments([
        '-r',
        'conv-xyz',
        '-p',
        'summarize',
        '--model',
        'fake-model-large',
        '--system-prompt',
        '- Always reply in concise technical terms',
        '--allowed-tools',
        'read_file, search_files',
        '--disallowed-tools',
        'run_command',
        '--json-schema',
        JSON.stringify(schema),
        '--output-format',
        'json',
      ]),
    ).toEqual({
      action: 'resume',
      print: {
        prompt: 'summarize',
        format: 'json',
        model: 'fake-model-large',
        systemPrompt: '- Always reply in concise technical terms',
        allowedTools: ['read_file', 'search_files'],
        disallowedTools: ['run_command'],
        jsonSchema: schema,
        resumeSessionId: 'conv-xyz',
      },
    })

    // Print-only enforcement (--output-format, --max-turns, --json-schema) & invalid value rejection
    expect(parseArguments(['--output-format', 'json'])).toMatchObject({ code: 2 })
    expect(parseArguments(['--json-schema', '{"type":"object"}'])).toMatchObject({ code: 2 })
    expect(parseArguments(['--model', '   '])).toMatchObject({ code: 2 })
    expect(parseArguments(['--approval', 'invalid'])).toMatchObject({ code: 2 })
    expect(parseArguments(['--unknown-flag'])).toMatchObject({ code: 2 })
    expect(parseArguments(['-p', 'hi', '--json-schema', '{not-json'])).toMatchObject({ code: 2 })
    expect(parseArguments(['-p', 'hi', '--json-schema', '["array-not-schema"]'])).toMatchObject({ code: 2 })
  })

  it('keeps cli.ts free of top-level heavy runtime/UI static value imports for <60ms --version cold start', () => {
    const cliSource = readFileSync(fileURLToPath(new URL('./cli.ts', import.meta.url)), 'utf8')
    const staticValueImports = cliSource
      .split('\n')
      .filter(line => /^import\s+(?!type\b)/.test(line.trim()))
    for (const forbidden of ['./headless', './host/terminalHost', './terminal', './ui/terminalApp']) {
      expect(staticValueImports.some(line => line.includes(forbidden))).toBe(false)
    }
    expect(parseArguments(['--version'])).toMatchObject({ code: 0, exit: expect.stringMatching(/^FluxAgent /) })
  })

  it('overrides --model ephemerally for the run without mutating saved config.json', async () => {
    const host = await openHost()
    provider.enqueue({ text: '来自大模型的回答' })
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({
      host,
      prompt: '使用临时模型',
      format: 'json',
      continueLatest: false,
      model: 'fake-model-large',
      stdout,
      stderr,
    })

    expect(code).toBe(0)
    expect(stderr.text).toBe('')
    expect(provider.requests[0]?.model).toBe('fake-model-large')
    const parsed = JSON.parse(stdout.text) as Record<string, unknown>
    expect(parsed.model).toBe('fake-model-large')

    // Saved config in memory and on disk remains untouched
    expect(host.config.model).toBe('fake-model')
    await host.dispose()
    const reopened = await openHost(false)
    expect(reopened.config.model).toBe('fake-model')
  })

  it('injects --system-prompt into the model system instructions', async () => {
    const host = await openHost()
    provider.enqueue({ text: '已遵循自定义系统指令。' })
    const stdout = sink()
    const code = await runHeadless({
      host,
      prompt: '检查指令',
      format: 'text',
      continueLatest: false,
      systemPrompt: 'CUSTOM_SYSTEM_SENTINEL_SPEC21',
      stdout,
      stderr: sink(),
    })

    expect(code).toBe(0)
    const messages = (provider.requests[0]?.messages ?? []) as Array<{ role?: string; content?: unknown }>
    const systemText = messages
      .filter(msg => msg.role === 'system')
      .map(msg => (typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)))
      .join('\n')
    expect(systemText).toContain('CUSTOM_SYSTEM_SENTINEL_SPEC21')
  })

  it('enforces --allowed-tools and --disallowed-tools on wire definitions and execution', async () => {
    const host = await openHost()
    provider.enqueue(
      { toolCalls: [{ name: 'run_command', arguments: { command: 'echo should-not-run' } }] },
      { text: '已拦截禁用工具。' },
    )
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({
      host,
      prompt: '尝试执行命令',
      format: 'text',
      continueLatest: false,
      approval: 'full',
      allowedTools: ['read_file', 'run_command'],
      disallowedTools: ['run_command'],
      stdout,
      stderr,
    })

    expect(code).toBe(0)
    const offeredTools = ((provider.requests[0]?.tools ?? []) as Array<{ function?: { name?: string }; name?: string }>)
      .map(tool => tool.function?.name ?? tool.name ?? '')
    expect(offeredTools).toContain('read_file')
    expect(offeredTools).not.toContain('run_command')

    const toolResults = host.turns().flatMap(turn => turn.toolResults ?? [])
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.isError).toBe(true)
    expect(toolResults[0]?.errorKind).toBe('permission')
    expect(toolResults[0]?.output).not.toContain('should-not-run')
  })

  it('validates --json-schema constraints and exits non-zero on invalid JSON or schema violation', async () => {
    const schema = {
      type: 'object',
      required: ['verdict', 'score', 'findings'],
      properties: {
        verdict: { type: 'string', enum: ['pass', 'fail'] },
        score: { type: 'integer' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['file'],
            properties: { file: { type: 'string' } },
          },
        },
      },
    }

    expect(validateJsonSchema({ verdict: 'pass', score: 100, findings: [{ file: 'src/cli.ts' }] }, schema)).toEqual([])
    expect(validateJsonSchema({ verdict: 'unknown', score: 1.5, findings: [{}] }, schema)).toEqual([
      'Invalid value for $.verdict: expected one of pass, fail',
    ])
    expect(validateJsonSchema({ verdict: 'pass', score: 1.5, findings: [{ file: 'src/cli.ts' }] }, schema)).toEqual([
      'Invalid type for $.score: expected integer',
    ])
    expect(validateJsonSchema({ verdict: 'pass', score: 100, findings: [{}] }, schema)).toEqual([
      'Missing required parameter: $.findings[0].file',
    ])

    // 1. Valid output matching schema -> exit 0 + structured_output
    const hostOk = await openHost()
    provider.enqueue({ text: '{"verdict":"pass","score":98,"findings":[{"file":"src/headless.ts"}]}' })
    const okOut = sink(), okErr = sink()
    const okCode = await runHeadless({
      host: hostOk,
      prompt: '输出评审结果',
      format: 'json',
      continueLatest: false,
      jsonSchema: schema,
      stdout: okOut,
      stderr: okErr,
    })
    expect(okCode).toBe(0)
    expect(okErr.text).toBe('')
    const firstReqMessages = JSON.stringify(provider.requests[0]?.messages ?? [])
    expect(firstReqMessages).toContain('JSON Schema')
    const okPayload = JSON.parse(okOut.text) as Record<string, unknown>
    expect(okPayload.outcome).toBe('completed')
    expect(okPayload.structured_output).toEqual({
      verdict: 'pass',
      score: 98,
      findings: [{ file: 'src/headless.ts' }],
    })

    // 2. Non-JSON output on both initial and 1-round repair -> exit 1
    const hostBadJson = await openHost()
    provider.enqueue(
      { text: '这是一段普通文本，不是 JSON' },
      { text: '仍然不是合法 JSON' },
    )
    const badJsonErr = sink()
    const badJsonCode = await runHeadless({
      host: hostBadJson,
      prompt: '输出评审结果',
      format: 'text',
      continueLatest: false,
      jsonSchema: schema,
      stdout: sink(),
      stderr: badJsonErr,
    })
    expect(badJsonCode).toBe(1)
    expect(badJsonErr.text).toContain('JSON')

    // 3. Valid JSON violating schema on both initial and 1-round repair -> exit 1
    const hostViolation = await openHost()
    provider.enqueue(
      { text: '{"verdict":"invalid","findings":[]}' },
      { text: '{"verdict":"invalid","findings":[]}' },
    )
    const violationOut = sink(), violationErr = sink()
    const violationCode = await runHeadless({
      host: hostViolation,
      prompt: '输出评审结果',
      format: 'json',
      continueLatest: false,
      jsonSchema: schema,
      stdout: violationOut,
      stderr: violationErr,
    })
    expect(violationCode).toBe(1)
    expect(violationErr.text).toContain('$.score')
    expect(JSON.parse(violationOut.text)).toMatchObject({ outcome: 'failed' })

    // 4. additionalProperties: false without declared properties rejects any non-empty object keys
    const emptyOnlySchema = { type: 'object', additionalProperties: false }
    expect(validateJsonSchema({}, emptyOnlySchema)).toEqual([])
    expect(validateJsonSchema({ unexpected: 1 }, emptyOnlySchema)).toEqual([
      'Unexpected parameter: $.unexpected',
    ])

    // 5. Strips ```json ... ``` markdown fences automatically without extra round-trip
    expect(stripMarkdownJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}')
    const hostFenced = await openHost()
    const reqsBeforeFence = provider.requests.length
    provider.enqueue({
      text: '```json\n{"verdict":"pass","score":100,"findings":[{"file":"src/cli.ts"}]}\n```',
    })
    const fencedOut = sink(), fencedErr = sink()
    const fencedCode = await runHeadless({
      host: hostFenced,
      prompt: '输出带围栏的评审结果',
      format: 'json',
      continueLatest: false,
      jsonSchema: schema,
      stdout: fencedOut,
      stderr: fencedErr,
    })
    expect(fencedCode).toBe(0)
    expect(fencedErr.text).toBe('')
    expect(provider.requests.length - reqsBeforeFence).toBe(1)
    expect(JSON.parse(fencedOut.text)).toMatchObject({
      outcome: 'completed',
      result: '{"verdict":"pass","score":100,"findings":[{"file":"src/cli.ts"}]}',
      structured_output: { verdict: 'pass', score: 100, findings: [{ file: 'src/cli.ts' }] },
    })

    // 6. Auto-repairs in 1 feedback round when turn 1 violates schema and maxTurns permits
    const hostRepair = await openHost()
    const reqsBeforeRepair = provider.requests.length
    provider.enqueue(
      { text: '{"verdict":"wrong"}' },
      { text: '{"verdict":"fail","score":60,"findings":[{"file":"src/forms.ts"}]}' },
    )
    const repairOut = sink(), repairErr = sink()
    const repairCode = await runHeadless({
      host: hostRepair,
      prompt: '输出评审并自动修复',
      format: 'json',
      continueLatest: false,
      jsonSchema: schema,
      stdout: repairOut,
      stderr: repairErr,
    })
    expect(repairCode).toBe(0)
    expect(repairErr.text).toBe('')
    expect(provider.requests.length - reqsBeforeRepair).toBe(2)
    expect(JSON.parse(repairOut.text)).toMatchObject({
      outcome: 'completed',
      structured_output: { verdict: 'fail', score: 60, findings: [{ file: 'src/forms.ts' }] },
    })

    // 7. Respects maxTurns: 1 (no extra repair round when turn budget is exhausted)
    const hostCapped = await openHost()
    const reqsBeforeCapped = provider.requests.length
    provider.enqueue(
      { text: '{"verdict":"wrong"}' },
      { text: '{"verdict":"pass","score":99,"findings":[]}' },
    )
    const cappedCode = await runHeadless({
      host: hostCapped,
      prompt: '单轮上限不重试',
      format: 'json',
      continueLatest: false,
      maxTurns: 1,
      jsonSchema: schema,
      stdout: sink(),
      stderr: sink(),
    })
    expect(cappedCode).toBe(1)
    expect(provider.requests.length - reqsBeforeCapped).toBe(1)
  })

  it('streams 16KB tool previews with truncated flag, thinking_delta, and subagent events in stream-json mode', async () => {
    expect(TOOL_OUTPUT_PREVIEW_LIMIT).toBe(16_384)
    const host = await openHost()
    const mediumPayload = 'M'.repeat(2_048)
    provider.enqueue(
      {
        thinking: '先思考子任务分工。',
        toolCalls: [{ name: 'run_command', arguments: { command: `printf "%s" "${mediumPayload}"` } }],
      },
      {
        text: '流式事件完成。',
      },
    )
    const stdout = sink(), stderr = sink()

    // Emit synthetic subagent events during the run to verify forwarding alongside real thinking & tool output
    const unsub = host.subscribe(ev => {
      if (ev.type === 'agent' && ev.event.type === 'tool:result') {
        const engine = (host as unknown as { session: { engine: { publishChildAgentSnapshot(s: unknown): void } } }).session.engine
        engine.publishChildAgentSnapshot({
          agentId: 'child-stream-1',
          ownerSessionId: host.conversationId,
          name: 'audit-worker',
          roleId: 'explorer',
          roleLabel: 'Explorer',
          color: 'cyan',
          mode: 'vibe',
          effectiveCapabilityProfile: 'read-only',
          state: 'running',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          revision: 1,
          model: 'fake-model',
          pendingRequests: [],
          lastActivity: 'Inspecting cli.ts',
        })
      }
    })
    let code: number
    try {
      code = await runHeadless({
        host,
        prompt: '验证完整流事件',
        format: 'stream-json',
        continueLatest: false,
        approval: 'full',
        stdout,
        stderr,
      })
    } finally {
      unsub()
    }

    expect(code).toBe(0)
    const events = stdout.text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)

    const thinkingDeltas = events.filter(ev => ev.type === 'thinking_delta')
    expect(thinkingDeltas.length).toBeGreaterThan(0)
    expect(thinkingDeltas.map(ev => String(ev.text)).join('')).toContain('先思考子任务分工。')

    const toolRes = events.find(ev => ev.type === 'tool_result')!
    expect(toolRes).toBeDefined()
    expect(toolRes.truncated).toBe(false)
    expect(String(toolRes.outputPreview)).toContain(mediumPayload)

    const subagentEvents = events.filter(ev => ev.type === 'subagent')
    expect(subagentEvents.length).toBeGreaterThan(0)
    expect(subagentEvents[0]).toMatchObject({
      type: 'subagent',
      subtype: 'update',
      status: 'running',
      agentId: 'child-stream-1',
      name: 'audit-worker',
    })
  })

  it('resumes an explicit session ID when -r <sessionId> is combined with -p', async () => {
    const firstHost = await openHost()
    const targetSessionId = firstHost.conversationId
    provider.enqueue({ text: '已记住暗号 PHOENIX-21。' })
    expect(await runHeadless({
      host: firstHost,
      prompt: '请记住暗号 PHOENIX-21',
      format: 'text',
      continueLatest: false,
      stdout: sink(),
      stderr: sink(),
    })).toBe(0)

    // Create a newer conversation so targetSessionId is NOT the latest conversation
    await firstHost.newConversation()
    provider.enqueue({ text: '另一条无关会话。' })
    expect(await runHeadless({
      host: firstHost,
      prompt: '无关问题 DISTRACTOR-99',
      format: 'text',
      continueLatest: false,
      stdout: sink(),
      stderr: sink(),
    })).toBe(0)
    await firstHost.dispose()

    const resumedHost = await openHost(false)
    provider.enqueue({ text: '你的暗号是 PHOENIX-21。' })
    const stdout = sink(), stderr = sink()
    const code = await runHeadless({
      host: resumedHost,
      prompt: '刚才的暗号是什么？',
      format: 'json',
      continueLatest: false,
      resumeSessionId: targetSessionId,
      stdout,
      stderr,
    })

    expect(code).toBe(0)
    expect(stderr.text).toBe('')
    const result = JSON.parse(stdout.text) as Record<string, unknown>
    expect(result.conversationId).toBe(targetSessionId)
    const resumeWire = JSON.stringify(provider.requests.at(-1)?.messages ?? [])
    expect(resumeWire).toContain('PHOENIX-21')
    expect(resumeWire).not.toContain('DISTRACTOR-99')

    // Missing session ID fails cleanly with code 1
    const missingErr = sink()
    const missingCode = await runHeadless({
      host: resumedHost,
      prompt: '继续',
      format: 'text',
      continueLatest: false,
      resumeSessionId: 'non-existent-session-id',
      stdout: sink(),
      stderr: missingErr,
    })
    expect(missingCode).toBe(1)
    expect(missingErr.text).toContain('non-existent-session-id')
  })
})
