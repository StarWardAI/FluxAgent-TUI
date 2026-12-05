import { describe, expect, it } from 'vitest'
import stripAnsi from 'strip-ansi'
import type { AgentTurn, ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { DIRECT_COMMAND_NAMES } from './appTypes'
import { renderMarkdown } from './markdown'
import { blocksFromTurns, createTranscript, reduceAgentEvent, settleTranscript } from './transcript'
import { diffPreview, proposedDiff, sanitizeTerminalText, toolResultSummary } from './toolPresentation'

const call = (id: string): ToolCall => ({ id, name: 'read_file', arguments: { path: `src/${id}.ts` } })
const result = (id: string, output = `${id} output`): ToolResult => ({ toolCallId: id, name: 'read_file', output, isError: false })

describe('retained transcript source', () => {
  it('keeps every streamed paragraph in one stable block through canonical settlement', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'stream:start' }, 0)
    state = reduceAgentEvent(state, { type: 'stream:delta', text: 'first\n\nsecond\n\n```ts\n' }, 1)
    const id = state.blocks[0]!.id
    state = reduceAgentEvent(state, { type: 'stream:delta', text: 'const x = 1\n\nconst y = 2\n```\n\nfinal' }, 2)
    expect(state.blocks).toHaveLength(1)
    expect(state.blocks[0]!.id).toBe(id)
    expect(state.blocks[0]).toMatchObject({ streaming: true, text: 'first\n\nsecond\n\n```ts\nconst x = 1\n\nconst y = 2\n```\n\nfinal' })
    state = reduceAgentEvent(state, { type: 'stream:end' }, 3)
    const text = state.live.text
    state = reduceAgentEvent(state, { type: 'turn:complete', turn: { id: 'answer', role: 'assistant', content: text, timestamp: 3 } }, 3)
    expect(state.blocks).toHaveLength(1)
    expect(state.blocks[0]).toMatchObject({ id, text, turnId: 'answer', streaming: false })
  })

  it('retains thinking identity, exact measured zero and its place before prose', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'stream:start' }, 0)
    state = reduceAgentEvent(state, { type: 'stream:thinking_delta', text: 'plan' }, 0)
    const id = state.blocks[0]!.id
    state = reduceAgentEvent(state, { type: 'stream:thinking_delta', text: ' carefully' }, 0)
    state = reduceAgentEvent(state, { type: 'stream:delta', text: 'Answer' }, 0)
    expect(state.blocks.map(block => block.kind)).toEqual(['thinking', 'assistant'])
    expect(state.blocks[0]).toMatchObject({ id, text: 'plan carefully', durationMs: 0, active: false })
    expect(state.lastThinking).toBe('plan carefully')
  })

  it('preserves alternating reasoning and prose chronology', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'stream:start' }, 1)
    for (const event of [
      { type: 'stream:thinking_delta' as const, text: 'plan one' }, { type: 'stream:delta' as const, text: 'answer one' },
      { type: 'stream:thinking_delta' as const, text: 'plan two' }, { type: 'stream:delta' as const, text: 'answer two' },
    ]) state = reduceAgentEvent(state, event, 2)
    expect(state.blocks.map(block => block.kind)).toEqual(['thinking', 'assistant', 'thinking', 'assistant'])
    expect(state.blocks.map(block => 'text' in block ? block.text : '')).toEqual(['plan one', 'answer one', 'plan two', 'answer two'])
    expect(new Set(state.blocks.map(block => block.id)).size).toBe(4)
  })

  it('reconciles a canonical final chunk across alternating source segments without duplication', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'stream:start' }, 1)
    for (const event of [
      { type: 'stream:thinking_delta' as const, text: 'one' }, { type: 'stream:delta' as const, text: 'first' },
      { type: 'stream:thinking_delta' as const, text: 'two' }, { type: 'stream:delta' as const, text: 'second' },
    ]) state = reduceAgentEvent(state, event, 2)
    const ids = state.blocks.map(block => block.id)
    state = reduceAgentEvent(state, { type: 'stream:end', interrupted: true }, 3)
    state = reduceAgentEvent(state, { type: 'turn:complete', turn: { id: 'canonical', role: 'assistant', content: 'firstsecond final chunk', timestamp: 4,
      metadata: { thinking: { content: 'onetwo canonical suffix', durationMs: 2 } } } }, 4)
    expect(state.blocks.map(block => block.id)).toEqual(ids)
    expect(state.blocks.filter(block => block.kind === 'assistant').map(block => block.text).join('')).toBe('firstsecond final chunk')
    expect(state.blocks.filter(block => block.kind === 'thinking').map(block => block.text).join('')).toBe('onetwo canonical suffix')
    expect(state.blocks.at(-1)).toMatchObject({ interrupted: true })
  })

  it('allocates parallel tools in call order and amends out-of-order results in place', () => {
    let state = createTranscript()
    for (const id of ['a', 'b']) state = reduceAgentEvent(state, { type: 'tool:call', toolCall: call(id) })
    const ids = state.blocks.map(block => block.id)
    state = reduceAgentEvent(state, { type: 'tool:result', toolResult: result('b') })
    state = reduceAgentEvent(state, { type: 'tool:result', toolResult: result('a') })
    expect(state.blocks.map(block => block.id)).toEqual(ids)
    expect(state.blocks.map(block => block.kind === 'tool' ? block.result?.output : '')).toEqual(['a output', 'b output'])
    expect(state.running).toEqual([])
    expect(state.blocks.every(block => block.kind === 'tool' && block.status === 'completed')).toBe(true)
  })

  it('keeps tools running across model stream boundaries and approval/paused states', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'tool:call', toolCall: call('a') })
    for (const event of [
      { type: 'stream:start' as const }, { type: 'stream:delta' as const, text: 'waiting' }, { type: 'stream:end' as const },
      { type: 'run:state' as const, state: { phase: 'awaiting_approval' as const, updatedAt: 1 } },
      { type: 'run:state' as const, state: { phase: 'paused' as const, updatedAt: 2 } },
      { type: 'stream:start' as const },
    ]) state = reduceAgentEvent(state, event)
    expect(state.running.map(item => item.id)).toEqual(['a'])
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', status: 'running' })
  })

  it('settles a stopped response and pending tools without dropping or duplicating partial source', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'stream:start' }, 0)
    state = reduceAgentEvent(state, { type: 'stream:delta', text: 'partial\n\nanswer' }, 2)
    state = reduceAgentEvent(state, { type: 'tool:call', toolCall: call('a') }, 3)
    state = settleTranscript(state, 'interrupted', 5)
    expect(state.blocks[0]).toMatchObject({ text: 'partial\n\nanswer', streaming: false })
    expect(state.blocks[1]).toMatchObject({ kind: 'tool', status: 'interrupted' })
    expect(state.running).toEqual([])
    state = reduceAgentEvent(state, { type: 'turn:complete', turn: { id: 'p', role: 'assistant', content: 'partial\n\nanswer', timestamp: 6, metadata: { interrupted: true } } }, 6)
    expect(state.blocks).toHaveLength(2)
    expect(state.blocks[0]).toMatchObject({ text: 'partial\n\nanswer', interrupted: true })
  })

  it('records canonical non-streaming output and preserves results with a missing call event', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'turn:complete', turn: { id: 'a', role: 'assistant', content: 'recoverable response', timestamp: 1,
      toolResults: [result('orphan')] } })
    expect(state.blocks.map(block => block.kind)).toEqual(['assistant', 'tool'])
    expect(state.calls.orphan?.id).toBe('orphan')
    state = reduceAgentEvent(state, { type: 'turn:complete', turn: { id: 'a', role: 'assistant', content: 'recoverable response', timestamp: 1 } })
    expect(state.blocks).toHaveLength(2)
  })

  it('does not paint an unexpected command exit or aborted process as successful', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'tool:result', toolResult: { ...result('a'), data: { kind: 'command', stdout: '', process: { state: 'exited', exitCode: 7 }, expectedExitCodes: [0] } } })
    state = reduceAgentEvent(state, { type: 'tool:result', toolResult: { ...result('b'), data: { kind: 'command', stdout: 'partial', process: { state: 'aborted', exitCode: null }, expectedExitCodes: [0] } } })
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', status: 'failed' })
    expect(state.blocks[1]).toMatchObject({ kind: 'tool', status: 'interrupted' })
  })

  it('hides protocol controls while retaining a real tool whose result is empty', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'tool:call', toolCall: { id: 'hidden', name: 'set_response_mode', arguments: {} } })
    state = reduceAgentEvent(state, { type: 'tool:result', toolResult: { toolCallId: 'hidden', name: 'set_response_mode', output: '', isError: false } })
    state = reduceAgentEvent(state, { type: 'tool:result', toolResult: result('a', '') })
    expect(state.blocks).toHaveLength(1)
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', status: 'completed', result: { output: '' } })
  })

  it('reconstructs tool call order even when persisted results finish in reverse order', () => {
    const turns: AgentTurn[] = [
      { id: 'u', role: 'user', content: 'hi', timestamp: 1 },
      { id: 'a', role: 'assistant', content: 'hello', timestamp: 2, metadata: { thinking: { content: 'plan', durationMs: 2000 } }, toolCalls: [call('a'), call('b')] },
      { id: 'r', role: 'tool_result', content: '', timestamp: 3, toolResults: [result('b'), result('a')] },
      { id: 'i', role: 'user', content: 'internal', timestamp: 4, metadata: { internal: true } },
    ]
    const state = blocksFromTurns(turns)
    expect(state.blocks.map(block => block.kind)).toEqual(['user', 'thinking', 'assistant', 'tool', 'tool'])
    expect(state.blocks.filter(block => block.kind === 'tool').map(block => block.call.id)).toEqual(['a', 'b'])
    expect(state.blocks.map(block => block.id)).toEqual(blocksFromTurns(turns).blocks.map(block => block.id))
  })

  it('does not duplicate a user turn when a resumable run re-emits turn:start', () => {
    const event = { type: 'turn:start' as const, turn: { id: 'u', role: 'user' as const, content: 'hello', timestamp: 1 } }
    const state = reduceAgentEvent(reduceAgentEvent(createTranscript(), event), event)
    expect(state.blocks).toHaveLength(1)
  })

  it('streams live command output into a running run_command block and clears it on settlement', () => {
    const cmdCall = { id: 'cmd-1', name: 'run_command', arguments: { command: 'npm test' } }
    let state = reduceAgentEvent(createTranscript(), { type: 'tool:call', toolCall: cmdCall })
    state = reduceAgentEvent(state, {
      type: 'runtime-task:updated',
      task: {
        id: 'task-1',
        kind: 'shell',
        status: 'running',
        command: 'npm test',
        startedAt: 1,
        updatedAt: 2,
        interactive: false,
        restartPolicy: 'never',
        metadata: { livePreview: 'PASS src/a.test.ts\nPASS src/b.test.ts' },
      },
    })
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'running',
      liveOutput: 'PASS src/a.test.ts\nPASS src/b.test.ts',
    })
    state = reduceAgentEvent(state, {
      type: 'tool:result',
      toolResult: { toolCallId: 'cmd-1', name: 'run_command', output: 'All passed', isError: false },
    })
    expect(state.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'completed',
      liveOutput: undefined,
    })
  })

  it('matches runtime-task:updated live previews by toolCallId/taskId before falling back to command equality', () => {
    let state = reduceAgentEvent(createTranscript(), { type: 'tool:call', toolCall: { id: 'cmd-1', name: 'run_command', arguments: { command: 'npm test' } } })
    state = reduceAgentEvent(state, { type: 'tool:call', toolCall: { id: 'cmd-2', name: 'run_command', arguments: { command: 'npm test' } } })
    state = reduceAgentEvent(state, {
      type: 'runtime-task:updated',
      task: {
        id: 'task-a',
        kind: 'shell',
        status: 'running',
        command: 'npm test',
        startedAt: 1,
        updatedAt: 2,
        interactive: false,
        restartPolicy: 'never',
        metadata: { toolCallId: 'cmd-1', livePreview: 'first runner output' },
      },
    })
    expect(state.blocks[0]).toMatchObject({ kind: 'tool', liveOutput: 'first runner output' })
    const secondBlock = state.blocks[1]
    expect(secondBlock?.kind).toBe('tool')
    if (secondBlock?.kind === 'tool') {
      expect(secondBlock.liveOutput).toBeUndefined()
    }

    state = reduceAgentEvent(state, {
      type: 'runtime-task:updated',
      task: {
        id: 'cmd-2',
        kind: 'shell',
        status: 'running',
        command: 'npm test',
        startedAt: 1,
        updatedAt: 3,
        interactive: false,
        restartPolicy: 'never',
        metadata: { livePreview: 'second runner output' },
      },
    })
    expect(state.blocks[1]).toMatchObject({ kind: 'tool', liveOutput: 'second runner output' })
  })
})

describe('terminal Markdown and tool evidence', () => {
  it('renders real terminal Markdown and keeps a code block readable', () => {
    const text = stripAnsi(renderMarkdown('# 标题\n\n- **粗体** 和 `code`\n- [链接](https://example.com)\n\n```js\nlet a\n```'))
    expect(text).toContain('标题')
    expect(text).toContain('• 粗体 和 code')
    expect(text).toContain('链接 (https://example.com)')
    expect(text).toContain('  ▎ let a')
    expect(text).not.toContain('**')
  })
  it('counts blank output lines and honors the tool declared acceptable exit codes', () => {
    const value: ToolResult = { ...result('a'), data: { kind: 'command', stdout: 'a\n\nb\n', process: { state: 'exited', exitCode: 1 }, expectedExitCodes: [0, 1] } }
    expect(toolResultSummary({ ...call('a'), name: 'run_command' }, value)).toMatchObject({ tone: 'muted' })
    expect(toolResultSummary({ ...call('a'), name: 'run_command' }, value).text).toContain('3')
  })
  it('strips cursor controls, hyperlinks and raw SGR from untrusted source', () => {
    expect(sanitizeTerminalText('before\x1b[2J\x1b[31mred\x1b[0m\x1b]8;;https://bad\x07link\x1b]8;;\x07\x00after')).toBe('beforeredlinkafter')
  })
  it('previews changed lines with context and line numbers', () => {
    expect(diffPreview('a\nb\nc\n', 'a\nB\nc\n')).toEqual([
      { kind: 'context', text: 'a', line: 1 },
      { kind: 'remove', text: 'b', line: 2 },
      { kind: 'add', text: 'B', line: 2 },
      { kind: 'context', text: 'c', line: 3 },
    ])
  })
  it('keeps added/removed code lines starting with ++ or -- in proposedDiff while skipping diff headers', () => {
    const patch = [
      '--- a/src/counter.ts',
      '+++ b/src/counter.ts',
      '@@ -1,3 +1,3 @@',
      '---flag',
      '+++count',
      '-old',
      '+new',
    ].join('\n')
    expect(proposedDiff({ id: 'p1', name: 'apply_patch', arguments: { patch } })).toEqual([
      { kind: 'remove', text: '--flag' },
      { kind: 'add', text: '++count' },
      { kind: 'remove', text: 'old' },
      { kind: 'add', text: 'new' },
    ])
  })
  it('includes sandbox and hooks in DIRECT_COMMAND_NAMES derived from built-in commands', () => {
    expect(DIRECT_COMMAND_NAMES.has('sandbox')).toBe(true)
    expect(DIRECT_COMMAND_NAMES.has('hooks')).toBe(true)
    expect(DIRECT_COMMAND_NAMES.has('quit')).toBe(true)
    expect(DIRECT_COMMAND_NAMES.has('status')).toBe(true)
  })
})
