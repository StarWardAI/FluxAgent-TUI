import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationMeta } from '@fluxos/conversations/conversations/types'
import type { ModelPreset } from '@fluxos/models/config'
import stripAnsi from 'strip-ansi'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SUBAGENT_MODEL_SLOTS, TerminalHost, type SubAgentInspectDetail, type SubAgentInspectSummary } from '../host/terminalHost'
import { setLocale } from '../i18n'
import { FakeProvider } from '../testing/fakeProvider'
import { displayWidth, TerminalSession } from '../terminal/index.js'
import { matchCommands } from './commands.js'
import { emptyEditor } from './editorModel.js'
import { cleanModelName, cleanPreviewSnippet, describeFileEntry, formatByteSize, formatContextCell, formatShortDuration } from './format.js'
import { BashesForm, ModelForm, ResumeForm, RewindForm, SetupForm, SubAgentsForm, createSubAgentsForm, validBaseUrl } from './forms.js'
import { TerminalApp } from './terminalApp.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function settle(): Promise<void> { for (let i = 0; i < 8; i++) await Promise.resolve() }

function setup(discovery = vi.fn().mockResolvedValue({ models: [] })) {
  const saveModelConnection = vi.fn()
  const callbacks = { onChange: vi.fn(), onClose: vi.fn() }
  const host = { discoverModels: discovery, saveModelConnection } as unknown as TerminalHost
  const form = new SetupForm(host, callbacks)
  const enter = (value: string) => { form.editor = emptyEditor(value); form.handle({ name: 'enter' }) }
  const connect = () => {
    form.handle({ name: 'text', text: '7' })
    enter('https://example.test/v1/')
    enter('private-key-123')
  }
  return { form, callbacks, saveModelConnection, enter, connect }
}

function conversation(index: number): ConversationMeta {
  return {
    id: `c${index}`,
    title: `Conversation ${index}`,
    workspacePath: '/workspace',
    createdAt: 100,
    updatedAt: Date.now() - index * 60_000,
    mode: 'vibe',
    model: 'model',
    provider: 'custom',
    turnCount: index + 1,
  }
}

function resume(items = Array.from({ length: 25 }, (_, index) => conversation(index))) {
  const callbacks = { onChange: vi.fn(), onClose: vi.fn() }
  const listConversations = vi.fn().mockImplementation(async () => [...items])
  const switchConversation = vi.fn().mockResolvedValue(undefined)
  const renameConversation = vi.fn().mockImplementation(async (id: string, title: string) => {
    const item = items.find(entry => entry.id === id)
    if (!item) return false
    item.title = title
    return true
  })
  const deleteConversation = vi.fn().mockImplementation(async (id: string) => {
    const index = items.findIndex(entry => entry.id === id)
    if (index < 0) return false
    items.splice(index, 1)
    return true
  })
  const host = {
    conversationId: 'current',
    listConversations,
    switchConversation,
    renameConversation,
    deleteConversation,
    status: () => ({ busy: false }),
  } as unknown as TerminalHost
  const form = new ResumeForm(host, callbacks)
  return { form, host, callbacks, listConversations, switchConversation, renameConversation, deleteConversation }
}

beforeEach(() => setLocale('en'))

describe('rebuilt interactive panes (Setup & Resume)', () => {
  it('validates endpoints, masks keys, and redacts secrets in error messages', async () => {
    expect(validBaseUrl('https://example.test/v1')).toBe(true)
    for (const value of ['file:///tmp/model', 'https://user:pass@example.test/v1', 'https://example.test?v=1']) {
      expect(validBaseUrl(value)).toBe(false)
    }
    const { form, saveModelConnection, enter, connect } = setup(vi.fn().mockRejectedValue(new Error('Denied private-key-123\x1b[2J')))
    connect()
    await settle()
    const rows = stripAnsi(form.rows(80, 8).join('\n'))
    expect(rows).toContain('Denied ••••')
    expect(rows).not.toContain('private-key-123')
    saveModelConnection.mockImplementation(() => { throw new Error('Failed private-key-123') })
    enter('manual-id')
    expect(stripAnsi(form.rows(80, 8).join('\n'))).toContain('Failed ••••')
  })

  it('keeps active provider visible in 1-row viewport and ignores pasted numbers', () => {
    const { form } = setup()
    form.handle({ name: 'text', text: '7', paste: true })
    expect(form.editor).toBe(null)
    for (let i = 0; i < 6; i++) form.handle({ name: 'down' })
    const rows = form.rows(36, 1)
    expect(rows).toHaveLength(1)
    expect(stripAnsi(rows[0]!)).toContain('❯ 7.')
    expect(displayWidth(rows[0]!)).toBeLessThanOrEqual(36)
  })

  it('discovers models and saves exact preset', async () => {
    const models = [{ id: 'one', model: 'provider-exact-id' }] as ModelPreset[]
    const discovery = vi.fn().mockResolvedValue({ models })
    const { form, callbacks, saveModelConnection, connect } = setup(discovery)
    connect()
    await settle()
    expect(stripAnsi(form.rows(80, 8).join('\n'))).toContain('provider-exact-id')
    form.handle({ name: 'enter' })
    expect(saveModelConnection).toHaveBeenCalledWith(
      { provider: 'custom', baseUrl: 'https://example.test/v1', apiKey: 'private-key-123', model: 'provider-exact-id' },
      models[0],
    )
    expect(callbacks.onClose).toHaveBeenCalledTimes(1)
  })

  it('searches, renames, and safely confirms deletion in history pane', async () => {
    const { form, deleteConversation, renameConversation, switchConversation } = resume()
    const opening = deferred<void>()
    switchConversation.mockReturnValue(opening.promise)
    await settle()

    form.handle({ name: 'down' })
    form.handle({ name: 'text', text: 'r' })
    form.editor = emptyEditor('  新标题👩‍💻  ')
    form.handle({ name: 'enter' })
    await settle()
    expect(renameConversation).toHaveBeenCalledWith('c1', '新标题👩‍💻')
    expect(stripAnsi(form.rows(80, 8).join('\n'))).toContain('❯ 新标题👩‍💻')

    // Paste 'y' never deletes
    form.handle({ name: 'text', text: 'd' })
    form.handle({ name: 'text', text: 'y', paste: true })
    await settle()
    expect(deleteConversation).not.toHaveBeenCalled()

    form.handle({ name: 'text', text: 'd' })
    form.handle({ name: 'text', text: 'y' })
    await settle()
    expect(deleteConversation).toHaveBeenCalledWith('c1')
  })

  it('renders aligned tabular columns, strips thinking/error noise, and caps width cleanly across pickers', async () => {
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(25_600)).toBe('25 KB')
    expect(formatByteSize(1_887_436)).toBe('1.8 MB')
    expect(cleanModelName('anthropic/claude-opus-5-5')).toBe('claude-opus-5-5')
    expect(cleanModelName('custom/deepseek-v4.1-flash')).toBe('deepseek-v4.1-flash')
    expect(cleanModelName('openrouter/anthropic/claude-sonnet-4-5')).toBe('claude-sonnet-4-5')
    expect(cleanModelName('minimax/MiniMax-M2.5')).toBe('MiniMax-M2.5')
    expect(cleanModelName('qwen/qwen3-coder-plus')).toBe('qwen3-coder-plus')
    expect(cleanModelName('xai/grok-4')).toBe('grok-4')
    expect(cleanModelName('mistral/mistral-large-latest')).toBe('mistral-large-latest')
    expect(cleanModelName('deepseek/deepseek-r1')).toBe('deepseek-r1')
    expect(formatContextCell(14_200, 200_000, false)).toBe('14k (7%)')
    expect(formatContextCell(341_000, 200_000, false)).toBe('341k')
    expect(formatContextCell(473, 200_000, true)).toBe('—')
    expect(formatContextCell(3_800, 128_000, true)).toBe('~3.8k')
    expect(formatShortDuration(3_250)).toBe('3.3s')
    expect(describeFileEntry('apps/tui/src/ui/forms.ts', 35_840)).toBe('apps/tui/src/ui/ · TS · 35 KB')
    expect(cleanPreviewSnippet('<think>内部推理冲突 Kiro</think>**安全评估**：已完成检查。')).toBe('安全评估：已完成检查。')
    expect(cleanPreviewSnippet('Request Error** All compatible model protocols failed: HTTP 403')).toBe('')

    const richItems = [
      {
        id: 'conv-rich-1',
        title: '你好',
        topicHint: '重构终端选择器排版',
        workspacePath: '/workspace',
        createdAt: Date.now() - 3_600_000,
        updatedAt: Date.now() - 120_000,
        mode: 'plan' as const,
        model: 'anthropic/claude-sonnet-4-5',
        provider: 'anthropic',
        turnCount: 18,
        sizeBytes: 49_152,
        contextTokens: 28_400,
        contextWindow: 200_000,
        toolCount: 6,
        gitBranch: 'feat/tui-wave4',
        lastPreview: '已完成对齐分栏表格与单行安静预览。',
      },
    ]
    const { form: resumeForm } = resume(richItems)
    await settle()
    const resumeRows = resumeForm.rows(210, 18)
    // Header, table divider, and tabular rows span the full 210-column viewport width edge-to-edge
    expect(displayWidth(resumeRows[0]!)).toBe(210)
    expect(displayWidth(resumeRows[3]!)).toBe(210)
    expect(displayWidth(resumeRows[4]!)).toBe(210)
    const resumeOut = stripAnsi(resumeRows.join('\n'))
    expect(resumeOut).toContain('Session')
    expect(resumeOut).toContain('Model')
    expect(resumeOut).toContain('Context')
    expect(resumeOut).toContain('你好 · 重构终端选择器排版')
    expect(resumeOut).toContain('claude-sonnet-4-5')
    expect(resumeOut).not.toContain('anthropic/claude-sonnet-4-5')
    expect(resumeOut).toContain('28k (14%)')
    expect(resumeOut).toContain('48 KB')
    expect(resumeOut).toContain('18 msgs')
    expect(resumeOut).toContain('⎇ feat/tui-wave4')
    expect(resumeOut).toContain('已完成对齐分栏表格与单行安静预览。')

    // Search filters by model name, topicHint, and preview snippet, not just title
    resumeForm.handle({ name: 'text', text: '/' })
    resumeForm.editor = emptyEditor('sonnet-4-5')
    resumeForm.handle({ name: 'enter' })
    expect(stripAnsi(resumeForm.rows(110, 14).join('\n'))).toContain('你好 · 重构终端选择器排版')

    // ModelForm displays context window, max output, reasoning & vision badges within clean measure
    const modelHost = {
      config: { model: 'claude-sonnet-4-5', provider: 'anthropic', contextWindow: 200_000 },
      status: () => ({ busy: false }),
      modelChoices: vi.fn().mockResolvedValue({
        models: [
          {
            id: 'm1',
            name: 'Claude Sonnet 4.5',
            model: 'claude-sonnet-4-5',
            provider: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1',
            contextWindow: 200_000,
            maxTokens: 64_000,
            maxOutputTokens: 64_000,
            description: 'High-throughput coding & agentic model',
            capabilities: { reasoning: true, vision: true, tools: true },
          },
        ],
        connections: [],
      }),
    } as unknown as TerminalHost
    const modelForm = new ModelForm(modelHost, { onChange: vi.fn(), onClose: vi.fn() })
    await settle()
    const modelOut = stripAnsi(modelForm.rows(100, 14).join('\n'))
    expect(modelOut).toContain('ctx 200k')
    expect(modelOut).toContain('out 64k')
    expect(modelOut).toContain('◐ reasoning')
    expect(modelOut).toContain('vision')
    expect(modelOut).toContain('High-throughput coding & agentic model')

    // RewindForm renders chronological timeline (#1 -> #2 -> (current)), diff stats, and two-step confirm
    const now = Date.now()
    const rewindHost = {
      turns: () => [
        { id: 'u1', role: 'user', content: '先读取配置', timestamp: now - 180_000 },
        { id: 'a1', role: 'assistant', content: '配置读取完毕。', timestamp: now - 170_000, toolCalls: [{ id: 'tc1', name: 'read_file', arguments: {} }] },
        { id: 'u2', role: 'user', content: '修改 forms.ts 并补齐测试', timestamp: now - 60_000 },
        {
          id: 'a2',
          role: 'assistant',
          content: '已完成 forms.ts 升级并通过单测。',
          timestamp: now - 40_000,
          toolCalls: [{ id: 'tc2', name: 'edit_file', arguments: { path: 'forms.ts' } }],
          toolResults: [{
            toolCallId: 'tc2',
            name: 'edit_file',
            output: 'File edited: forms.ts',
            isError: false,
            changeSummary: {
              path: 'forms.ts',
              operation: 'edit',
              diffStatus: 'complete',
              before: 'old\n',
              after: 'new1\nnew2\n',
              addedLines: 4,
              removedLines: 1,
            },
          }],
        },
      ],
    } as unknown as TerminalHost
    const rewindForm = new RewindForm(rewindHost, { onChange: vi.fn(), onClose: vi.fn() })
    const rewindOut = stripAnsi(rewindForm.rows(100, 18).join('\n'))
    expect(rewindOut).toMatch(/#1\s+先读取配置[\s\S]*❯\s+#2\s+修改 forms\.ts 并补齐测试[\s\S]*○\s+\(current\)/)
    expect(rewindOut).toContain('forms.ts +4 -1')
    expect(rewindOut).toContain('已完成 forms.ts 升级并通过单测。')
    rewindForm.handle({ name: 'enter' })
    const confirmOut = stripAnsi(rewindForm.rows(100, 18).join('\n'))
    expect(confirmOut).toContain('1. Restore code and conversation')
    expect(confirmOut).toContain('2. Restore conversation')
    expect(confirmOut).toContain('3. Restore code')
    expect(confirmOut).toContain('4. Never mind')
    rewindForm.handle({ name: 'escape' })
    expect(stripAnsi(rewindForm.rows(100, 18).join('\n'))).toContain('(current)')

    // BashesForm renders aligned tabular columns + single quiet bottom preview
    const bashHost = {
      backgroundTasks: () => [
        {
          id: 't1',
          kind: 'terminal',
          status: 'running',
          command: 'npm run watch',
          cwd: '/workspace/apps/tui',
          pid: 48210,
          startedAt: now - 15_000,
          updatedAt: now,
          outputBytes: 12_800,
          interactive: false,
          restartPolicy: 'never',
        },
      ],
      taskOutput: () => 'Compiling...\nWatching for file changes.',
    } as unknown as TerminalHost
    const bashesForm = new BashesForm(bashHost, { onChange: vi.fn(), onClose: vi.fn() })
    const bashesOut = stripAnsi(bashesForm.rows(100, 12).join('\n'))
    expect(bashesOut).toContain('PID 48210')
    expect(bashesOut).toContain('12.5 KB')
    expect(bashesOut).toContain('Watching for file changes.')
  })

  it('registers /subagents command and supports SubAgentsForm inspector, receipt view, follow-up, stop, and role-model routing', async () => {
    expect(matchCommands('sub').some(cmd => cmd.name === 'subagents')).toBe(true)

    const now = Date.now()
    const subagentItems: SubAgentInspectSummary[] = [
      {
        id: 'task-running-1',
        agentId: 'agent-explorer-1',
        name: 'trace-cli',
        roleId: 'explorer',
        label: 'Explorer',
        objective: 'Trace CLI headless argument parsing',
        status: 'running',
        model: 'claude-haiku-4-5',
        turns: 2,
        startedAt: now - 4_200,
        elapsedMs: 4_200,
        summaryPreview: 'Inspecting parseArguments in src/cli.ts',
        canFollowup: true,
        canStop: true,
      },
      {
        id: 'task-done-2',
        agentId: 'agent-worker-2',
        name: 'impl-schema',
        roleId: 'worker',
        label: 'Worker',
        objective: 'Implement JSON Schema validator in headless mode',
        status: 'completed',
        model: 'claude-sonnet-4-5',
        turns: 4,
        startedAt: now - 25_000,
        endedAt: now - 5_000,
        elapsedMs: 20_000,
        worktreeBranch: 'worktree/impl-schema',
        summaryPreview: 'Implemented validateJsonSchema and verified tests.',
        receipt: {
          verificationStatus: 'verified',
          verificationSummary: 'vitest run src/headless.test.ts passed',
          changedFiles: ['apps/tui/src/cli.ts', 'apps/tui/src/headless.ts'],
          deadEndsCount: 0,
          worktree: {
            branchName: 'worktree/impl-schema',
            worktreePath: '/tmp/wt-schema',
            baseSha: '11111111',
            headSha: '22222222',
            clean: false,
          },
        },
        canFollowup: true,
        canStop: false,
      },
    ]

    const detailMap: Record<string, SubAgentInspectDetail> = {
      'task-done-2': {
        ...subagentItems[1]!,
        finalText: 'Completed JSON Schema validator with full type/required/enum/items checks.',
        transcript: [
          { kind: 'user', text: 'Implement JSON Schema validator in headless mode', timestamp: now - 24_000 },
          { kind: 'tool_call', text: 'edit_file({"path":"apps/tui/src/headless.ts"})', timestamp: now - 15_000 },
          { kind: 'assistant', text: 'Validator implemented and verified.', timestamp: now - 6_000 },
        ],
      },
    }

    const subAgentModels: Record<string, string> = {}
    const discoveredPresets: ModelPreset[] = [
      { id: 'p-sonnet', name: 'Claude Sonnet 4.5', model: 'claude-sonnet-4-5', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', contextWindow: 200_000, maxTokens: 64_000, description: 'Balanced model' },
      { id: 'p-haiku', name: 'Claude Haiku 4.5', model: 'claude-haiku-4-5', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', contextWindow: 200_000, maxTokens: 16_384, description: 'Fast model' },
    ]
    const followupSubAgent = vi.fn().mockReturnValue('Follow-up accepted')
    const stopSubAgent = vi.fn().mockImplementation(async (id: string) => {
      const hit = subagentItems.find(item => item.id === id)
      if (hit) {
        hit.status = 'stopped'
        hit.canStop = false
      }
      return { id, status: 'stopped' }
    })
    const setSubAgentModelSlot = vi.fn().mockImplementation((slot: string, model: string | null) => {
      if (model) subAgentModels[slot] = model
      else delete subAgentModels[slot]
      return { ...subAgentModels }
    })
    const subAgentRoutingState = vi.fn().mockImplementation(async () => ({
      mainModel: 'claude-sonnet-4-5',
      subAgentModels: { ...subAgentModels },
      slots: SUBAGENT_MODEL_SLOTS.map(slot => ({
        slot,
        kind: (slot === 'fast' || slot === 'balanced' || slot === 'deep' ? 'tier' : 'role') as 'tier' | 'role',
        defaultTier: 'inherit' as const,
        ...(subAgentModels[slot] ? { configuredModel: subAgentModels[slot] } : {}),
        effectiveModel: subAgentModels[slot] || 'claude-sonnet-4-5',
        inherited: !subAgentModels[slot],
      })),
      models: discoveredPresets,
    }))

    const notices: string[] = []
    const host = {
      config: { model: 'claude-sonnet-4-5', subAgentModels },
      listSubAgentDetails: () => subagentItems,
      readSubAgentDetail: (id: string) => detailMap[id] ?? { ...subagentItems.find(i => i.id === id)!, transcript: [] },
      followupSubAgent,
      stopSubAgent,
      subAgentRoutingState,
      setSubAgentModelSlot,
    } as unknown as TerminalHost

    const form = createSubAgentsForm(host, {
      onChange: vi.fn(),
      onClose: vi.fn(),
      onNotice: text => notices.push(text),
    })
    expect(form).toBeInstanceOf(SubAgentsForm)
    await settle()

    // 1. Inspector list view shows running & completed subagents
    const listOut = stripAnsi(form.rows(110, 14).join('\n'))
    expect(listOut).toContain('trace-cli · explorer')
    expect(listOut).toContain('impl-schema · worker')
    expect(listOut).toContain('verified · 2 files')

    // 2. Stop running subagent via 'k'
    form.handle({ name: 'text', text: 'k' })
    await settle()
    expect(stopSubAgent).toHaveBeenCalledWith('task-running-1')
    expect(notices.some(n => n.includes('Stopped subagent'))).toBe(true)

    // 3. Move down to completed worker, press Enter to inspect receipt & transcript
    form.handle({ name: 'down' })
    form.handle({ name: 'enter' })
    const detailOut = stripAnsi(form.rows(110, 22).join('\n'))
    expect(detailOut).toContain('Receipt · verificationStatus:')
    expect(detailOut).toContain('verified')
    expect(detailOut).toContain('vitest run src/headless.test.ts passed')
    expect(detailOut).toContain('apps/tui/src/cli.ts, apps/tui/src/headless.ts')
    expect(detailOut).toContain('Completed JSON Schema validator')
    expect(detailOut).toContain('edit_file({"path":"apps/tui/src/headless.ts"})')

    // 4. Send follow-up to child subagent via 'f'
    form.handle({ name: 'text', text: 'f' })
    expect(form.editor).not.toBeNull()
    expect(form.editorLabel).toContain('impl-schema')
    form.editor = emptyEditor('  Also verify nested array items  ')
    form.handle({ name: 'enter' })
    expect(followupSubAgent).toHaveBeenCalledWith('agent-worker-2', 'Also verify nested array items')
    expect(form.editor).toBeNull()

    // Return to list, then press Tab to switch to Model Routing
    form.handle({ name: 'escape' })
    form.handle({ name: 'tab' })
    await settle()
    const routingOut = stripAnsi(form.rows(110, 16).join('\n'))
    for (const slot of ['fast', 'balanced', 'deep', 'explorer', 'reviewer', 'verifier', 'worker']) {
      expect(routingOut).toContain(slot)
    }
    expect(routingOut).toContain('Inherit main model')

    // 5. Bind 'fast' slot to 'claude-haiku-4-5', then reset back to 'Inherit main model' via 'r'
    form.handle({ name: 'enter' })
    expect(form.editor).not.toBeNull()
    const pickerOut = stripAnsi(form.rows(110, 14).join('\n'))
    expect(pickerOut).toContain('Inherit main model')
    expect(pickerOut).toContain('claude-haiku-4-5')
    // Move from index 0 (Inherit) -> index 1 (sonnet) -> index 2 (haiku)
    form.handle({ name: 'down' })
    form.handle({ name: 'down' })
    form.handle({ name: 'enter' })
    await settle()
    expect(setSubAgentModelSlot).toHaveBeenCalledWith('fast', 'claude-haiku-4-5')
    expect(stripAnsi(form.rows(110, 16).join('\n'))).toContain('claude-haiku-4-5')

    form.handle({ name: 'text', text: 'r' })
    await settle()
    expect(setSubAgentModelSlot).toHaveBeenCalledWith('fast', null)
    form.dispose()
  })

  it('persists subAgentModels slots via TerminalHost and applies them immediately to runtime', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'fluxagent-subagent-slots-'))
    mkdirSync(join(tmpRoot, 'workspace'))
    const opened: TerminalHost[] = []
    try {
      const host = await TerminalHost.open({
        workspacePath: join(tmpRoot, 'workspace'),
        dataRoot: join(tmpRoot, 'data'),
        connectMcp: false,
      })
      opened.push(host)
      host.saveModelConnection({
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:59999/v1',
        apiKey: 'test-key',
        model: 'main-flagship-model',
      })

      host.setSubAgentModelSlot('fast', 'fast-mini-model')
      host.setSubAgentModelSlot('reviewer', 'balanced-review-model')

      expect(host.config.subAgentModels).toEqual({
        fast: 'fast-mini-model',
        reviewer: 'balanced-review-model',
      })

      const state = await host.subAgentRoutingState()
      expect(state.slots.find(s => s.slot === 'fast')?.configuredModel).toBe('fast-mini-model')
      expect(state.slots.find(s => s.slot === 'explorer')?.effectiveModel).toBe('fast-mini-model')
      expect(state.slots.find(s => s.slot === 'reviewer')?.configuredModel).toBe('balanced-review-model')
      expect(state.slots.find(s => s.slot === 'worker')?.inherited).toBe(true)

      // Reset 'fast' to Inherit main model
      host.setSubAgentModelSlot('fast', null)
      expect(host.config.subAgentModels).toEqual({ reviewer: 'balanced-review-model' })
      await host.dispose()
      opened.length = 0

      // Reopen TerminalHost from disk to verify persistence
      const reopened = await TerminalHost.open({
        workspacePath: join(tmpRoot, 'workspace'),
        dataRoot: join(tmpRoot, 'data'),
        connectMcp: false,
      })
      opened.push(reopened)
      expect(reopened.config.subAgentModels).toEqual({ reviewer: 'balanced-review-model' })
    } finally {
      for (const h of opened) await h.dispose()
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('refreshes running subagent elapsed seconds on a 1s ticker and closes finished resident subagents via c key', async () => {
    vi.useFakeTimers()
    try {
      const startTime = Date.now() - 4_000
      let closed = false
      let running = true
      const listSubAgentDetails = vi.fn((): SubAgentInspectSummary[] => [
        {
          id: 'task-live-1',
          agentId: 'agent-live-1',
          name: 'live-worker',
          roleId: 'worker',
          label: 'Worker',
          objective: 'Run live task',
          status: running ? 'running' : 'completed',
          model: 'claude-sonnet-4-5',
          turns: 1,
          startedAt: startTime,
          ...(running ? {} : { endedAt: startTime + 6_000 }),
          elapsedMs: running ? Date.now() - startTime : 6_000,
          canFollowup: !closed,
          canStop: running,
          canClose: !running && !closed,
        },
      ])
      const closeSubAgent = vi.fn().mockImplementation(async (id: string) => {
        closed = true
        return { id, status: 'closed' }
      })
      const onChange = vi.fn()
      const notices: string[] = []
      const host = {
        config: { model: 'claude-sonnet-4-5', subAgentModels: {} },
        listSubAgentDetails,
        readSubAgentDetail: (id: string) => ({ ...listSubAgentDetails().find(i => i.id === id)!, transcript: [] }),
        closeSubAgent,
        followupSubAgent: vi.fn(),
        stopSubAgent: vi.fn(),
        subAgentRoutingState: vi.fn().mockResolvedValue({ mainModel: 'claude-sonnet-4-5', subAgentModels: {}, slots: [], models: [] }),
        setSubAgentModelSlot: vi.fn(),
      } as unknown as TerminalHost

      const form = createSubAgentsForm(host, {
        onChange,
        onClose: vi.fn(),
        onNotice: text => notices.push(text),
      })
      await Promise.resolve()
      expect(stripAnsi(form.rows(110, 12).join('\n'))).toContain('running · 4s')

      onChange.mockClear()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(onChange).toHaveBeenCalled()
      expect(stripAnsi(form.rows(110, 12).join('\n'))).toContain('running · 6s')

      // Transition to completed resident subagent and close via 'c'
      running = false
      await vi.advanceTimersByTimeAsync(1_000)
      form.handle({ name: 'text', text: 'c' })
      await settle()
      expect(closeSubAgent).toHaveBeenCalledWith('agent-live-1')
      expect(notices).toContain('Closed subagent: live-worker')

      // Ticker stops once no subagent is running
      onChange.mockClear()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(onChange).not.toHaveBeenCalled()
      form.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes open form on Ctrl+C without exiting or stopping background turn, and supports resumeSessionId + initialPrompt', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'fluxagent-tui-ctrlc-'))
    mkdirSync(join(tmpRoot, 'workspace'))
    const provider = new FakeProvider()
    const baseUrl = await provider.start()
    const opened: TerminalHost[] = []
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const waitFor = async (read: () => string, pred: (s: string) => boolean) => {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const cur = stripAnsi(read())
        if (pred(cur)) return cur
        await sleep(20)
      }
      throw new Error(`Timed out waiting for frame:\n${stripAnsi(read())}`)
    }

    try {
      // Seed an existing session to verify resumeSessionId + initialPrompt
      const seedHost = await TerminalHost.open({
        workspacePath: join(tmpRoot, 'workspace'),
        dataRoot: join(tmpRoot, 'data'),
        connectMcp: false,
      })
      opened.push(seedHost)
      seedHost.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'test-key', model: 'fake-model' })
      provider.enqueue({ text: 'Seed reply.' })
      const seedDone = new Promise<void>(resolve => seedHost.subscribe(e => { if (e.type === 'run' && e.status === 'settled') resolve() }))
      seedHost.submit('Seed question')
      await seedDone
      const targetSessionId = seedHost.conversationId
      await seedHost.dispose()
      opened.length = 0

      // Reopen with resumeSessionId + initialPrompt (slow reply so we can open /subagents mid-run and hit Ctrl+C)
      const host = await TerminalHost.open({
        workspacePath: join(tmpRoot, 'workspace'),
        dataRoot: join(tmpRoot, 'data'),
        connectMcp: false,
      })
      opened.push(host)
      const stopSpy = vi.spyOn(host, 'stop')
      const onExit = vi.fn()
      provider.enqueue({ text: 'Auto initial prompt reply completed.', delayMs: 250 })

      let frame = ''
      const app = new TerminalApp({
        host,
        startup: 'new',
        resumeSessionId: targetSessionId,
        initialPrompt: 'Follow-up from positional CLI prompt',
        columns: 110,
        rows: 32,
        onFrame: next => { frame = next.lines.join('\n') },
        onExit,
      })
      app.start()

      try {
        // Wait until resumed conversation + initialPrompt starts running
        await waitFor(() => frame, f => f.includes('Seed question') && f.includes('Follow-up from positional CLI prompt'))
        expect(host.conversationId).toBe(targetSessionId)

        // Open /subagents form while the turn is actively streaming, then press Ctrl+C (\x03)
        for (const ch of '/subagents') app.write(ch)
        app.write('\r')
        await waitFor(() => frame, f => f.includes('Subagents'))

        app.write('\x03')
        await sleep(30)
        // Form is closed, neither onExit nor host.stop() was triggered!
        expect(onExit).not.toHaveBeenCalled()
        expect(stopSpy).not.toHaveBeenCalled()
        expect(stripAnsi(frame)).not.toContain('Subagents ·')

        // Background turn completes uninterrupted
        await waitFor(() => frame, f => f.includes('Auto initial prompt reply completed.'))
        expect(onExit).not.toHaveBeenCalled()
      } finally {
        app.dispose()
      }
    } finally {
      for (const h of opened) await h.dispose()
      await provider.stop()
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('restores alternate screen buffer (\\x1b[?1049h) on SIGCONT resume in TerminalSession', () => {
    const emitter = new EventEmitter()
    const setRawMode = vi.fn<(raw: boolean) => void>()
    const resume = vi.fn<() => void>()
    const input = Object.assign(emitter, { setRawMode, resume })
    const chunks: string[] = []
    const output = {
      columns: 100,
      rows: 30,
      write: (text: string) => { chunks.push(text); return true },
    }
    const onResume = vi.fn()
    const session = new TerminalSession({
      input,
      output,
      onInput: vi.fn(),
      onResume,
      handleSignals: true,
    })
    session.start()
    try {
      chunks.length = 0
      setRawMode.mockClear()
      process.emit('SIGCONT')
      const written = chunks.join('')
      expect(written).toContain('\x1b[?1049h')
      expect(written).toContain('\x1b[?25l')
      expect(written).toContain('\x1b[?2004h')
      expect(setRawMode).toHaveBeenCalledWith(true)
      expect(onResume).toHaveBeenCalledTimes(1)
    } finally {
      session.stop()
    }
  })
})
