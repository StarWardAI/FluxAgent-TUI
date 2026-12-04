import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import chalk from 'chalk'
import stripAnsi from 'strip-ansi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, HostStatus, TaskItem, TerminalHost } from '../host/terminalHost'
import { setLocale, t } from '../i18n'
import { displayWidth, type TerminalFrame } from '../terminal/index.js'
import { FLUX_MARK_COMPACT } from './brandMark.js'
import { permissionBadge, reasoningLabel, workspaceLabel } from './startup.js'
import { TerminalApp } from './terminalApp.js'

const baseStatus: HostStatus = {
  model: 'runtime-model',
  provider: 'openai',
  mode: 'vibe',
  approvalPolicy: 'ask',
  capabilityProfile: 'workspace-write',
  busy: false,
  contextTokens: 0,
  contextWindow: 100_000,
  git: { enabled: false, phase: 'disabled', snapshot: null, updatedAt: 0 },
}

const originalColorLevel = chalk.level
const mounted: TerminalApp[] = []
const plain = (frame: TerminalFrame) => frame.lines.map(stripAnsi)
const text = (frame: TerminalFrame) => plain(frame).join('\n')
const tick = () => vi.advanceTimersByTime(35)

class StartupHost {
  readonly config = { model: 'runtime-model', apiKey: 'test-only', baseUrl: 'https://test.invalid' }
  readonly workspacePath = '/Users/example/work/FluxAgent'
  private busy = false
  private readonly listeners = new Set<(event: HostEvent) => void>()
  constructor(private readonly identity: HostStatus) {}
  status(): HostStatus { return { ...this.identity, busy: this.busy } }
  subscribe(listener: (event: HostEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  tasks(): TaskItem[] { return [] }
  listFiles(): Promise<string[]> { return Promise.resolve([]) }
  readonly settings = {}
  usage() { return { input: 0, output: 0 } }
  projectMcp() { return { untrusted: [], digest: null, errors: [] } }
  skills(): [] { return [] }
  backgroundTasks(): [] { return [] }
  emit(event: HostEvent) {
    if (event.type === 'run') this.busy = event.status === 'started'
    this.listeners.forEach(listener => listener(event))
  }
  agent(event: AgentEventType) { this.emit({ type: 'agent', event }) }
  submit(content: string) {
    this.emit({ type: 'run', status: 'started' })
    this.agent({ type: 'turn:start', turn: { id: 'first-user', role: 'user', content, timestamp: Date.now() } })
    this.agent({ type: 'stream:start' })
    return 'started' as const
  }
}

function mount(columns: number, rows: number, overrides: Partial<HostStatus> = {}) {
  const host = new StartupHost({ ...baseStatus, ...overrides })
  const frames: TerminalFrame[] = []
  const app = new TerminalApp({
    host: host as unknown as TerminalHost,
    startup: 'new',
    version: '1.2.3-test',
    columns,
    rows,
    onExit() {},
    onFrame(frame) {
      expect(frame.lines).toHaveLength(rows)
      expect(frame.lines.every(line => !line.includes('\n') && displayWidth(line) <= columns - 1)).toBe(true)
      frames.push(frame)
    },
  })
  mounted.push(app)
  app.start()
  return { app, host, frame: () => frames.at(-1)!, frames }
}

beforeEach(() => { vi.useFakeTimers(); setLocale('en'); chalk.level = 1 })
afterEach(() => {
  mounted.splice(0).forEach(app => app.dispose())
  chalk.level = originalColorLevel
  vi.useRealTimers()
})

describe('condensed startup lockup & wide quick guide', () => {
  it('displays geometric block emblem, version, model, provider, workspace, permissions, and wide quick guide', () => {
    const { frame } = mount(120, 40)
    const content = text(frame())
    for (const value of ['FluxAgent v1.2.3-test', 'runtime-model', 'OpenAI', 'FluxAgent', 'Confirm each action', 'workspace write', 'Quick Guide']) {
      expect(content).toContain(value)
    }
    expect(content).toContain(FLUX_MARK_COMPACT.rows[0]!.trim())
    expect(content).not.toMatch(/[\u2800-\u28ff]/u)
  })

  it('keeps approval policy distinct from access scope and formats effort glyphs cleanly', () => {
    const ask = permissionBadge({ approvalPolicy: 'ask', capabilityProfile: 'danger-full-access' })
    const full = permissionBadge({ approvalPolicy: 'full', capabilityProfile: 'danger-full-access' })
    expect(stripAnsi(ask)).toBe('✓ Confirm each action · full access')
    expect(stripAnsi(full)).toBe('! Full auto · full access')
    expect(reasoningLabel({})).toBe('')
    expect(reasoningLabel({ reasoning: { enabled: false, effort: 'high' } })).toBe('Reasoning off')
    expect(reasoningLabel({ reasoning: { enabled: true, effort: 'high' } })).toContain('Reasoning high')
  })

  it.each(['en', 'zh-CN'] as const)('adapts cleanly to 40x14 narrow viewport in %s', locale => {
    setLocale(locale)
    const { frame } = mount(40, 14)
    expect(text(frame())).toContain('FluxAgent v1.2.3-test')
    expect(text(frame())).toContain('runtime-model')
    expect(text(frame())).toContain(t('identity.approval.ask'))
    expect(frame().cursor).toMatchObject({ row: 11, column: 3 })
  })

  it('abbreviates home prefix and middle-truncates long paths preserving directory basename', () => {
    expect(workspaceLabel('/Users/example/work/FluxAgent', 80, '/Users/example')).toBe('~/work/FluxAgent')
    expect(workspaceLabel('/Users/example-other/work', 80, '/Users/example')).toBe('/Users/example-other/work')
    const clipped = workspaceLabel('/Users/example/a-very-long-path/项目/FluxAgent', 22, '/Users/example')
    expect(clipped).toContain('~')
    expect(clipped).toContain('…')
    expect(clipped.endsWith('FluxAgent')).toBe(true)
    expect(displayWidth(clipped)).toBeLessThanOrEqual(22)
  })

  it('scrolls the startup header smoothly with the conversation instead of abruptly jumping row 1', () => {
    const { app, host, frame } = mount(90, 28)
    const baseline = frame().cursor
    app.write('FIRST_REAL_MESSAGE\r'); tick()
    expect(text(frame())).toContain('FluxAgent v1.2.3-test')
    expect(text(frame())).toContain('FIRST_REAL_MESSAGE')
    expect(frame().cursor).toEqual(baseline)
    host.agent({ type: 'stream:delta', text: 'FIRST_REAL_ANSWER' }); tick()
    host.emit({ type: 'run', status: 'settled', settlement: { outcome: 'completed' } }); tick()
    expect(text(frame())).toContain('FIRST_REAL_ANSWER')
    expect(frame().cursor).toEqual(baseline)
  })
})
