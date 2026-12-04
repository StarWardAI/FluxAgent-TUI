import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationRepositoryV2 } from '@fluxos/conversations/conversations/conversationRepositoryV2'
import type { AgentMode } from '@fluxos/contracts/agentTypes'
import type { ConversationSession } from './conversationSession'
import { InstanceLeases, processAlive } from './instanceLease'
import { FakeProvider } from '../testing/fakeProvider'
import { TerminalHost, type HostEvent } from './terminalHost'

let root: string
let provider: FakeProvider
let baseUrl: string
const hosts: TerminalHost[] = []

function waitFor<T extends HostEvent>(host: TerminalHost, match: (event: HostEvent) => event is T, timeoutMs = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('Timed out waiting for host event')) }, timeoutMs)
    const unsubscribe = host.subscribe(event => {
      if (!match(event)) return
      clearTimeout(timer)
      unsubscribe()
      resolve(event)
    })
  })
}

const settled = (event: HostEvent): event is Extract<HostEvent, { type: 'run' }> => event.type === 'run' && event.status === 'settled'
type AskEvent = Extract<HostEvent, { type: 'agent' }> & { event: { type: 'ask:user'; requestId?: string; options?: string[]; command?: string } }
const asked = (event: HostEvent): event is AskEvent => event.type === 'agent' && event.event.type === 'ask:user'

async function openHost(): Promise<TerminalHost> {
  const host = await TerminalHost.open({ workspacePath: join(root, 'workspace'), dataRoot: join(root, 'data'), connectMcp: false })
  hosts.push(host)
  if (!host.config.model) host.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'local-test-only', model: 'fake-model' })
  return host
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'fluxagent-tui-host-'))
  mkdirSync(join(root, 'workspace'))
  provider = new FakeProvider()
  baseUrl = await provider.start()
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose()
  await provider.stop()
  rmSync(root, { recursive: true, force: true })
})

interface SessionAccess {
  session: ConversationSession
  openSession(conversationId?: string, mode?: AgentMode): Promise<ConversationSession>
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('TerminalHost', () => {
  it('reports live runtime identity and permissions without rewriting saved configuration', async () => {
    const host = await openHost()
    const access = host as unknown as SessionAccess
    const configured = { ...host.config }
    access.session.runtime.applyConfiguration({
      ...host.config, model: 'runtime-selected-model', contextWindow: 123_456,
      approvalPolicy: 'ask', capabilityProfile: 'read-only',
    })
    access.session.engine.setApprovalPolicy('agent')
    expect(host.status()).toMatchObject({
      model: 'runtime-selected-model', provider: 'custom', contextWindow: 123_456,
      approvalPolicy: 'agent', capabilityProfile: 'read-only',
    })
    expect(host.status().reasoning).toBeUndefined()
    access.session.runtime.toolExecutor.setCapabilityProfile('workspace-write')
    access.session.engine.setMode('plan')
    expect(host.status()).toMatchObject({ mode: 'plan', approvalPolicy: 'agent', capabilityProfile: 'workspace-write' })
    expect(host.config).toEqual(configured)
    expect(provider.requests).toHaveLength(0)
  })

  it('reports only advertised reasoning controls from the active runtime model', async () => {
    const host = await openHost()
    const access = host as unknown as SessionAccess
    expect(host.status().reasoning).toBeUndefined()
    const runtimeConfig = {
      ...host.config, model: 'advertised-model', reasoning: { enabled: true, effort: 'high' as const },
      modelCapabilities: { reasoning: true, reasoningEfforts: ['low', 'high'] as Array<'low' | 'high'>, reasoningDefaultEffort: 'low' as const },
    }
    access.session.runtime.applyConfiguration(runtimeConfig)
    expect(host.status().reasoning).toEqual({ enabled: true, effort: 'high', budgetTokens: undefined })
    const reported = host.status().reasoning!
    reported.effort = 'low'
    expect(host.status().reasoning?.effort).toBe('high')
    access.session.runtime.applyConfiguration({ ...runtimeConfig, reasoning: { enabled: false, effort: 'high' } })
    expect(host.status().reasoning?.enabled).toBe(false)
    access.session.runtime.applyConfiguration({ ...runtimeConfig, modelCapabilities: { reasoning: false } })
    expect(host.status().reasoning).toBeUndefined()
    expect(host.config.model).toBe('fake-model')
    expect(provider.requests).toHaveLength(0)
  })

  it('rejects new prompts and overlapping session changes while a replacement is pending', async () => {
    const host = await openHost()
    const access = host as unknown as SessionAccess
    const previous = host.conversationId
    const gate = deferred()
    const open = access.openSession.bind(host)
    const replacement = vi.spyOn(access, 'openSession').mockImplementation(async (...args) => { await gate.promise; return open(...args) })
    const changing = host.newConversation()
    await Promise.resolve()
    expect(host.conversationId).toBe(previous)
    expect(() => host.submit('must not run in the old conversation')).toThrow()
    await expect(host.newConversation()).rejects.toThrow()
    await expect(host.switchConversation('another-session')).rejects.toThrow()
    expect(provider.requests).toHaveLength(0)
    gate.resolve()
    await changing
    expect(host.conversationId).not.toBe(previous)
    expect(replacement).toHaveBeenCalledTimes(1)
    replacement.mockRestore()
  })

  it('waits for an in-flight session replacement when disposing and closes the unbound session', async () => {
    const host = await openHost()
    const access = host as unknown as SessionAccess
    const previous = access.session
    const previousDispose = vi.spyOn(previous, 'dispose')
    const gate = deferred()
    const open = access.openSession.bind(host)
    let next: ConversationSession | undefined
    let nextDispose: ReturnType<typeof vi.spyOn> | undefined
    const replacement = vi.spyOn(access, 'openSession').mockImplementation(async (...args) => {
      await gate.promise
      next = await open(...args)
      nextDispose = vi.spyOn(next, 'dispose')
      return next
    })
    const events: HostEvent[] = []
    host.subscribe(event => events.push(event))
    const changing = host.newConversation()
    const closing = host.dispose()
    let closed = false
    void closing.then(() => { closed = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(closed).toBe(false)
    gate.resolve()
    await Promise.allSettled([changing, closing])
    expect(closed).toBe(true)
    expect(next).toBeDefined()
    expect(nextDispose).toHaveBeenCalledTimes(1)
    expect(previousDispose).toHaveBeenCalledTimes(1)
    expect(events.some(event => event.type === 'conversation')).toBe(false)
    expect(() => host.submit('after disposal')).toThrow()
    replacement.mockRestore()
    nextDispose?.mockRestore()
    previousDispose.mockRestore()
  })

  it('keeps the previous conversation active when replacement metadata cannot be loaded', async () => {
    const host = await openHost()
    provider.enqueue({ text: 'Saved target.' })
    const saved = waitFor(host, settled)
    host.submit('Save the target conversation')
    await saved
    const target = host.conversationId
    await host.newConversation()
    const previous = host.conversationId
    const access = host as unknown as SessionAccess
    const open = access.openSession.bind(host)
    let closeNext: ReturnType<typeof vi.spyOn> | undefined
    const replacement = vi.spyOn(access, 'openSession').mockImplementation(async (...args) => {
      const next = await open(...args)
      vi.spyOn(next.conversations, 'listAsync').mockRejectedValue(new Error('catalog unavailable'))
      closeNext = vi.spyOn(next, 'dispose')
      return next
    })
    const events: HostEvent[] = []
    host.subscribe(event => events.push(event))
    await expect(host.switchConversation(target)).rejects.toThrow('catalog unavailable')
    expect(host.conversationId).toBe(previous)
    expect(closeNext).toHaveBeenCalledTimes(1)
    expect(events.some(event => event.type === 'conversation')).toBe(false)
    replacement.mockRestore()
    closeNext?.mockRestore()
    // A failed preparation must release its acquired conversation lease.
    const other = await openHost()
    await other.switchConversation(target)
    expect(other.conversationId).toBe(target)
  })

  it('publishes the committed conversation and releases the retired lease even if cleanup reports an error', async () => {
    const host = await openHost()
    provider.enqueue({ text: 'Saved previous conversation.' })
    const saved = waitFor(host, settled)
    host.submit('Save this conversation before retiring it')
    await saved
    const access = host as unknown as SessionAccess
    const previous = access.session
    const dispose = previous.dispose.bind(previous)
    const cleanup = vi.spyOn(previous, 'dispose').mockImplementationOnce(async () => { await dispose(); throw new Error('retired cleanup failed') })
    const events: HostEvent[] = []
    host.subscribe(event => events.push(event))
    await host.newConversation()
    const committed = events.find((event): event is Extract<HostEvent, { type: 'conversation' }> => event.type === 'conversation')
    expect(committed?.conversationId).toBe(host.conversationId)
    expect(host.conversationId).not.toBe(previous.id)
    expect(events.some(event => event.type === 'persistence' && event.error?.includes('retired cleanup failed'))).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
    cleanup.mockRestore()
    const other = await openHost()
    await other.switchConversation(previous.id)
    expect(other.conversationId).toBe(previous.id)
  })

  it('streams a reply through the FluxOs engine and settles the run', async () => {
    const host = await openHost()
    provider.enqueue({ thinking: 'Consider the greeting.', text: 'Hello from the fake model.' })
    const deltas: string[] = []
    host.subscribe(event => { if (event.type === 'agent' && event.event.type === 'stream:delta') deltas.push(event.event.text) })
    const done = waitFor(host, settled)
    expect(host.submit('Say hello')).toBe('started')
    const { settlement } = await done
    expect(settlement?.outcome).toBe('completed')
    expect(deltas.join('')).toContain('Hello from the fake model.')
    const assistant = host.turns().filter(turn => turn.role === 'assistant').at(-1)
    expect(assistant?.content).toContain('Hello from the fake model.')
    expect(assistant?.metadata?.thinking?.content).toContain('Consider the greeting.')
  })

  it('asks for approval before running a command and continues after allow-once', async () => {
    const host = await openHost()
    provider.enqueue(
      { toolCalls: [{ name: 'run_command', arguments: { command: 'echo terminal-approval-ok' } }] },
      { text: 'The command printed its marker.' },
    )
    const request = waitFor(host, asked)
    const done = waitFor(host, settled)
    host.submit('Run the marker command')
    const { event } = await request
    expect(event.command).toBe('echo terminal-approval-ok')
    expect(event.options).toContain('allow-session')
    expect(host.respond(event.requestId!, 'allow-once')).toBe(true)
    await done
    const results = host.turns().flatMap(turn => turn.toolResults ?? [])
    expect(results.some(result => !result.isError && result.output.includes('terminal-approval-ok'))).toBe(true)
  })

  it('returns a permission error to the model when the user denies', async () => {
    const host = await openHost()
    provider.enqueue(
      { toolCalls: [{ name: 'run_command', arguments: { command: 'echo should-not-run' } }] },
      { text: 'Understood, I will not run it.' },
    )
    const request = waitFor(host, asked)
    const done = waitFor(host, settled)
    host.submit('Run something')
    const { event } = await request
    expect(host.deny(event.requestId!)).toBe(true)
    await done
    const results = host.turns().flatMap(turn => turn.toolResults ?? [])
    expect(results.some(result => result.isError && result.errorKind === 'permission')).toBe(true)
    expect(results.some(result => result.output.includes('should-not-run') && !result.isError)).toBe(false)
  })

  it('persists conversations and resumes the latest one in a new process', async () => {
    const first = await openHost()
    provider.enqueue({ text: 'First answer.' })
    const done = waitFor(first, settled)
    first.submit('Remember this conversation')
    await done
    const id = first.conversationId
    await first.dispose()
    hosts.splice(hosts.indexOf(first), 1)

    const second = await openHost()
    expect(second.conversationId).not.toBe(id)
    const listed = await second.listConversations()
    expect(listed.map(item => item.id)).toContain(id)
    expect(await second.continueLatest()).toBe(true)
    expect(second.conversationId).toBe(id)
    expect(second.turns().some(turn => turn.role === 'assistant' && turn.content.includes('First answer.'))).toBe(true)

    expect(await second.renameConversation(id, 'Renamed in terminal')).toBe(true)
    expect((await second.listConversations()).find(item => item.id === id)?.title).toBe('Renamed in terminal')
  })

  it('queues a prompt submitted while a task runs and does not let a second terminal open the same conversation', async () => {
    const host = await openHost()
    provider.enqueue({ text: 'Slow answer that streams for a while.', delayMs: 40 }, { text: 'Queued answer.' })
    const firstDone = waitFor(host, settled)
    host.submit('First')
    const result = host.submit('Second')
    expect(['steering', 'queued']).toContain(result)
    await firstDone
    if (result === 'queued') await waitFor(host, settled)
    const id = host.conversationId

    const other = await openHost()
    expect((await other.listConversations()).map(item => item.id)).not.toContain(id)
    await expect(other.switchConversation(id)).rejects.toThrow(/another FluxAgent terminal/)
  })

  it('takes a pending draft back with its original attachment labels and shell output', async () => {
    const host = await openHost()
    let release!: () => void
    const beforeFinish = new Promise<void>(resolve => { release = resolve })
    provider.enqueue({ text: 'Held response', beforeFinish })
    const done = waitFor(host, settled)
    host.submit('Start the held response')
    try {
      const image = { id: 'image-1', type: 'image' as const, path: join(root, 'example.png'), filename: 'example.png', mime: 'image/png', size: 12 }
      const shellResults = [{ command: 'echo fixture', exitCode: 0, output: 'fixture' }]
      const options = { images: [image], imageLabels: ['[Image #4]'], shellResults }
      expect(host.submit('Look at [Image #4]', options)).toBe('queued')
      expect(host.takeQueuedDraft()).toEqual({ text: 'Look at [Image #4]', options })
      expect(host.takeQueuedDraft()).toBeUndefined()
    } finally { release() }
    await done
    expect(provider.requests).toHaveLength(1)
    expect(host.turns().filter(turn => turn.role === 'user').map(turn => turn.content)).toEqual(['Start the held response'])
  })

  it('wires ConversationMemoryHistory for history search/recall and triggers cancellable idle Continuum maintenance', async () => {
    const first = await TerminalHost.open({
      workspacePath: join(root, 'workspace'),
      dataRoot: join(root, 'data'),
      connectMcp: false,
      idleMaintenanceDelayMs: 35,
    })
    hosts.push(first)
    first.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'local-test-only', model: 'fake-model' })

    const access = first as unknown as SessionAccess
    const maintainOrder: string[] = []
    const memSpy = vi.spyOn(access.session.engine, 'maintainMemory').mockImplementation(async () => {
      maintainOrder.push('memory')
      return true
    })
    const contSpy = vi.spyOn(access.session.engine, 'maintainContinuum').mockImplementation(async () => {
      maintainOrder.push('continuum')
      return true
    })

    provider.enqueue({ text: 'Historical sentinel AURORA_MEM_992 recorded.' })
    const done1 = waitFor(first, settled)
    first.submit('Please remember AURORA_MEM_992')
    await done1

    // Wait past idleMaintenanceDelayMs (35ms) and verify sequential maintainMemory -> maintainContinuum
    await new Promise(resolve => setTimeout(resolve, 90))
    expect(maintainOrder).toEqual(['memory', 'continuum'])
    memSpy.mockRestore()
    contSpy.mockRestore()

    // Open a new conversation and invoke search_history tool to verify memoryHistory is wired (not unavailable)
    await first.newConversation()
    first.setApprovalPolicy('full')
    provider.enqueue(
      { toolCalls: [{ name: 'search_history', arguments: { query: 'AURORA_MEM_992' } }] },
      { text: 'Found historical sentinel.' },
    )
    const done2 = waitFor(first, settled)
    first.submit('Search history for AURORA_MEM_992')
    await done2

    const toolOutputs = first.turns().flatMap(t => t.toolResults ?? []).map(r => r.output).join('\n')
    expect(toolOutputs).not.toMatch(/history.*unavailable/i)
    expect(toolOutputs).toContain('AURORA_MEM_992')
  })

  it('detects live Desktop leases in terminal-instances/ and desktop-instances/ (including EPERM) and skips recoverInterruptedConversations', async () => {
    const leaseDirRoot = join(root, 'cross-lease-data')
    mkdirSync(join(leaseDirRoot, 'terminal-instances'), { recursive: true })
    mkdirSync(join(leaseDirRoot, 'desktop-instances'), { recursive: true })

    // 1. Desktop lease file without token in terminal-instances/ -> sole: false
    writeFileSync(
      join(leaseDirRoot, 'terminal-instances', `desktop-${process.pid}.json`),
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    )
    const lease1 = new InstanceLeases(leaseDirRoot)
    expect(lease1.register()).toEqual({ sole: false })
    lease1.releaseAll()
    rmSync(join(leaseDirRoot, 'terminal-instances', `desktop-${process.pid}.json`), { force: true })

    // 2. Desktop lease file in desktop-instances/ + EPERM treated as alive -> sole: false & no global recovery
    const epermPid = 999_991
    writeFileSync(
      join(leaseDirRoot, 'desktop-instances', `desktop-${epermPid}.json`),
      JSON.stringify({ pid: epermPid, startedAt: Date.now() }),
    )
    const realKill = process.kill.bind(process)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === epermPid && signal === 0) {
        const err = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
        throw err
      }
      return realKill(pid, signal as never)
    }) as typeof process.kill)
    const recoverSpy = vi.spyOn(ConversationRepositoryV2.prototype, 'recoverInterruptedConversations')
    try {
      expect(processAlive(epermPid)).toBe(true)
      const hostWithDesktop = await TerminalHost.open({
        workspacePath: join(root, 'workspace'),
        dataRoot: leaseDirRoot,
        connectMcp: false,
      })
      hosts.push(hostWithDesktop)
      expect(recoverSpy).not.toHaveBeenCalled()
    } finally {
      recoverSpy.mockRestore()
      killSpy.mockRestore()
    }
  })

  it('reads the latest 80 subagent transcript items, closes finished resident subagents, and updates subAgentModels safely while busy', async () => {
    const host = await openHost()
    const access = host as unknown as SessionAccess
    const ownerId = host.conversationId

    // Mock ChildAgentController with 135 items to verify tail-80 pagination
    const allItems = Array.from({ length: 135 }, (_, idx) => ({
      kind: 'status' as const,
      detail: `step-entry-${idx + 1}`,
      timestamp: 1_000 + idx,
    }))
    let closedAgentId: string | null = null
    const fakeController = {
      list: () => [
        {
          agentId: 'child-135',
          ownerSessionId: ownerId,
          name: 'deep-tracer',
          roleId: 'explorer',
          roleLabel: 'Explorer',
          color: 'cyan',
          mode: 'vibe',
          effectiveCapabilityProfile: 'read-only',
          state: closedAgentId === 'child-135' ? 'closed' : 'idle',
          createdAt: Date.now() - 10_000,
          updatedAt: Date.now() - 1_000,
          revision: 135,
          model: 'fake-model',
          pendingRequests: [],
        },
      ],
      read: (_id: string, _owner: string, cursor = 0, limit = 40) => {
        const slice = allItems.slice(cursor, cursor + limit)
        return {
          agent: {
            agentId: 'child-135',
            ownerSessionId: ownerId,
            name: 'deep-tracer',
            roleId: 'explorer',
            roleLabel: 'Explorer',
            color: 'cyan',
            mode: 'vibe',
            effectiveCapabilityProfile: 'read-only',
            state: 'idle',
            createdAt: 1000,
            updatedAt: 2000,
            revision: 135,
            model: 'fake-model',
            pendingRequests: [],
            finalText: 'Completed 135 steps.',
          },
          messages: [],
          items: slice,
          total: allItems.length,
          nextCursor: cursor + slice.length < allItems.length ? cursor + slice.length : undefined,
        }
      },
    }
    const ctrlSpy = vi.spyOn(access.session.engine, 'getChildAgentController').mockReturnValue(fakeController as never)
    const closeSpy = vi.spyOn(access.session.engine, 'closeChildAgent').mockImplementation(async id => {
      closedAgentId = id
    })

    const detail = host.readSubAgentDetail('child-135')
    expect(detail).not.toBeNull()
    expect(detail!.transcript).toHaveLength(80)
    expect(detail!.transcript[0]?.text).toBe('step-entry-56')
    expect(detail!.transcript.at(-1)?.text).toBe('step-entry-135')

    await host.closeSubAgent('child-135')
    expect(closeSpy).toHaveBeenCalledWith('child-135')
    expect(host.listSubAgentDetails().find(s => s.agentId === 'child-135')?.canClose).toBe(false)

    ctrlSpy.mockRestore()
    closeSpy.mockRestore()

    // Update subAgentModelSlot safely while a turn is actively streaming
    let releaseTurn!: () => void
    const hold = new Promise<void>(resolve => { releaseTurn = resolve })
    provider.enqueue({ text: 'Streaming in progress...', beforeFinish: hold })
    const runDone = waitFor(host, settled)
    expect(host.submit('Keep streaming while routing changes')).toBe('started')
    expect(host.status().busy).toBe(true)

    const updatedMap = host.setSubAgentModelSlot('explorer', 'fast-explorer-v2')
    expect(updatedMap.explorer).toBe('fast-explorer-v2')
    expect(host.config.subAgentModels?.explorer).toBe('fast-explorer-v2')
    expect(access.session.runtime.stateProvider.getActiveConfig()?.subAgentModels?.explorer).toBe('fast-explorer-v2')

    releaseTurn()
    const finalSettlement = await runDone
    expect(finalSettlement.settlement?.outcome).toBe('completed')
  })

  it('scrubs API credentials from ! user shell env and escalates SIGTERM -> SIGKILL across child process trees (SPEC-27 §2.4)', async () => {
    vi.stubEnv('FLUXAGENT_API_KEY', 'secret-flux-key-999')
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-secret-999')
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-secret-999')
    vi.stubEnv('FLUXAGENT_MANAGED_SECRET', 'managed-secret-999')
    vi.stubEnv('TUI_USER_SAFE_MARKER', 'keep-this-value')
    try {
      const host = await openHost()
      const inspectScript = `console.log(JSON.stringify({ flux: process.env.FLUXAGENT_API_KEY ?? null, openai: process.env.OPENAI_API_KEY ?? null, anthropic: process.env.ANTHROPIC_API_KEY ?? null, managed: process.env.FLUXAGENT_MANAGED_SECRET ?? null, safe: process.env.TUI_USER_SAFE_MARKER ?? null }))`
      const envRes = await host.runShell(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(inspectScript)}`)
      expect(envRes.exitCode).toBe(0)
      const parsedEnv = JSON.parse(envRes.output.trim()) as Record<string, string | null>
      expect(parsedEnv).toEqual({
        flux: null,
        openai: null,
        anthropic: null,
        managed: null,
        safe: 'keep-this-value',
      })

      // Spawn a SIGTERM-ignoring process tree and verify stopShell() reaps both root and child via SIGKILL escalation
      const pidsFile = join(root, 'stubborn-pids.json')
      const childCode = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`
      const parentCode = [
        `const { spawn } = require('node:child_process');`,
        `const { writeFileSync } = require('node:fs');`,
        `process.on('SIGTERM', () => {});`,
        `const sub = spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ parentPid: process.pid, childPid: sub.pid }));`,
        `setInterval(() => {}, 1000);`,
      ].join(' ')

      const shellPromise = host.runShell(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(parentCode)}`)
      await vi.waitFor(() => expect(existsSync(pidsFile)).toBe(true), { timeout: 5_000 })
      const { parentPid, childPid } = JSON.parse(readFileSync(pidsFile, 'utf8')) as { parentPid: number; childPid: number }
      expect(processAlive(parentPid)).toBe(true)
      expect(processAlive(childPid)).toBe(true)

      host.stopShell()
      await shellPromise

      await vi.waitFor(() => {
        expect(processAlive(parentPid)).toBe(false)
        expect(processAlive(childPid)).toBe(false)
      }, { timeout: 3_000 })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('trusts hooks-only project bundles live and invalidates trust immediately upon disk tamper (SPEC-27 §2.1)', async () => {
    const hooksPath = join(root, 'workspace', '.fluxagent', 'hooks.json')
    mkdirSync(join(root, 'workspace', '.fluxagent'), { recursive: true })
    writeFileSync(
      hooksPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{
            hooks: [{ type: 'flux_script', code: 'return { additionalContext: "hook-v1" }' }],
          }],
        },
      }),
    )

    const host = await openHost()
    const before = host.hooksStatus()
    expect(before.workspaceTrusted).toBe(false)
    expect(before.bundle.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(before.hooks.some(h => h.source === 'project' && !h.trusted)).toBe(true)
    expect(before.warnings.some(w => w.code === 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED')).toBe(true)

    const trusted = host.trustProjectExecution()
    expect(trusted.digest).toBe(before.bundle.digest)
    expect(trusted.hookRuleCount).toBe(1)

    const afterTrust = host.hooksStatus()
    expect(afterTrust.workspaceTrusted).toBe(true)
    expect(afterTrust.hooks.some(h => h.source === 'project' && h.trusted)).toBe(true)
    expect(afterTrust.warnings.some(w => w.code === 'UNTRUSTED_WORKSPACE_HOOKS_SKIPPED')).toBe(false)

    // Tamper hooks.json on disk -> trust immediately revoked without clearing binding manually
    writeFileSync(
      hooksPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{
            hooks: [{ type: 'command', command: 'echo tampered' }],
          }],
        },
      }),
    )
    const afterTamper = host.hooksStatus()
    expect(afterTamper.workspaceTrusted).toBe(false)
    expect(afterTamper.bundle.digest).not.toBe(before.bundle.digest)
  })
})
