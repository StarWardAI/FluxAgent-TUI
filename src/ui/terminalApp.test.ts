import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import stripAnsi from 'strip-ansi'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { TerminalHost, type TerminalHostOptions } from '../host/terminalHost'
import { FakeProvider } from '../testing/fakeProvider'
import { matchCommands } from './commands'
import { TerminalApp } from './terminalApp'

let root: string
let provider: FakeProvider
let baseUrl: string
const cleanups: Array<() => Promise<void> | void> = []

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function until(read: () => string | undefined, predicate: (frame: string) => boolean, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const frame = stripAnsi(read() ?? "")
    if (predicate(frame)) {
      await sleep(30)
      return frame
    }
    await sleep(25)
  }
  throw new Error(`Timed out. Last frame:\n${stripAnsi(read() ?? "")}`)
}

async function type(stdin: { write: (data: string) => void }, text: string) {
  for (const character of text) {
    stdin.write(character)
    await sleep(2)
  }
}

async function openHost(configure = true, options: Partial<TerminalHostOptions> = {}): Promise<TerminalHost> {
  const host = await TerminalHost.open({ workspacePath: join(root, 'workspace'), dataRoot: join(root, 'data'), connectMcp: false, ...options })
  cleanups.push(() => host.dispose())
  if (configure) host.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'local-test-only', model: 'fake-model' })
  return host
}

function mount(host: TerminalHost, startup: 'new' | 'continue' | 'resume' = 'new') {
  let frame = ''
  const app = new TerminalApp({ host, startup, columns: 100, rows: 36,
    onFrame: next => { frame = next.lines.join('\n') }, onExit: () => app.dispose() })
  app.start()
  cleanups.push(() => app.dispose())
  return { stdin: { write: (data: string) => app.write(data) }, lastFrame: () => frame, all: () => frame, app }
}

beforeEach(async () => {
  setLocale('zh-CN')
  root = mkdtempSync(join(tmpdir(), 'fluxagent-tui-app-'))
  mkdirSync(join(root, 'workspace'))
  provider = new FakeProvider()
  baseUrl = await provider.start()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await provider.stop()
  rmSync(root, { recursive: true, force: true })
})

describe('TerminalApp', () => {
  it('sends a prompt and prints the streamed answer, folded thinking and status line', async () => {
    const host = await openHost()
    provider.enqueue({ thinking: '先想一想。', text: '你好，**终端**用户。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    expect(stripAnsi(app.lastFrame()!)).toContain('fake-model')
    await type(app.stdin, '你好')
    app.stdin.write('\r')
    const history = await until(app.all, frame => frame.includes('你好，终端用户。') && frame.includes('已思考'))
    expect(history).toContain('❯ 你好')
    expect(history).not.toContain('**')
  })

  it('shows an inline approval card, accepts a number key, and prints the tool summary', async () => {
    const host = await openHost()
    provider.enqueue({ toolCalls: [{ name: 'run_command', arguments: { command: 'echo card-ok' } }] }, { text: '完成。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '执行命令')
    app.stdin.write('\r')
    const card = await until(app.lastFrame, frame => frame.includes('需要你的批准'))
    expect(card).toContain('$ echo card-ok')
    expect(card).toContain('1. 允许一次')
    expect(card).toContain('本会话始终允许')
    expect(card.match(/echo card-ok/g)).toHaveLength(1)
    expect(card).not.toContain('输入问题开始')
    app.stdin.write('1')
    const history = await until(app.all, frame => frame.includes('完成。'))
    expect(history).toMatch(/[⏺●] 执行 echo card-ok/)
    expect(history).not.toContain('退出码 0')
  })

  it('denies with a reason typed on the card', async () => {
    const host = await openHost()
    provider.enqueue({ toolCalls: [{ name: 'run_command', arguments: { command: 'echo nope' } }], delayMs: 0 }, { text: '好的，不执行。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '跑一下')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('需要你的批准'))
    app.stdin.write('4')
    await until(app.lastFrame, frame => frame.includes('告诉 FluxAgent 原因'))
    await type(app.stdin, '不需要')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('好的，不执行。'))
    const results = host.turns().flatMap(turn => turn.toolResults ?? [])
    expect(results.some(result => result.isError && result.errorKind === 'permission')).toBe(true)
  })

  it('walks the first-run setup and saves the model connection', async () => {
    const host = await openHost(false)
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('配置模型服务'))
    app.stdin.write('7')
    await until(app.lastFrame, frame => frame.includes('服务地址'))
    await type(app.stdin, baseUrl)
    app.stdin.write('\r')
    const keyFrame = await until(app.lastFrame, frame => frame.includes('API Key'))
    expect(keyFrame).not.toContain('secret')
    await type(app.stdin, 'local-secret')
    expect(stripAnsi(app.lastFrame()!)).not.toContain('local-secret')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('fake-model-large'))
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    expect(host.config).toMatchObject({ provider: 'custom', baseUrl, model: 'fake-model', apiKey: 'local-secret', capabilityProfile: 'workspace-write', approvalPolicy: 'ask' })
  })

  it('opens /resume, renames a conversation and switches to it', async () => {
    const first = await openHost()
    provider.enqueue({ text: '第一次的回答。' })
    const done = new Promise<void>(resolve => first.subscribe(event => { if (event.type === 'run' && event.status === 'settled') resolve() }))
    first.submit('第一次的问题')
    await done
    const id = first.conversationId
    await first.dispose()

    const host = await openHost(false)
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/resume')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('历史会话') && frame.includes('第一次的问题'))
    app.stdin.write('r')
    await until(app.lastFrame, frame => frame.includes('新标题'))
    for (let index = 0; index < 20; index++) app.stdin.write('\x7f')
    await type(app.stdin, '改过的标题')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('改过的标题'))
    app.stdin.write('\r')
    const history = await until(app.all, frame => frame.includes('已打开：改过的标题') && frame.includes('第一次的回答。'))
    expect(history).toContain('❯ 第一次的问题')
    expect(host.conversationId).toBe(id)
  })

  it('stops a running task with Esc and offers the input again', async () => {
    const host = await openHost()
    provider.enqueue({ text: '这是一段会持续输出很久的回答，'.repeat(20), delayMs: 30 })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '长回答')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('这是一段会持续输出'))
    app.stdin.write('\x1b')
    await until(app.all, frame => frame.includes('已停止'))
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    expect(host.status().busy).toBe(false)
  })
})

async function exchange(host: TerminalHost, prompt: string): Promise<void> {
  provider.enqueue({ text: `${prompt}的回答。` })
  const done = new Promise<void>(resolve => { const off = host.subscribe(event => { if (event.type === 'run' && event.status === 'settled') { off(); resolve() } }) })
  host.submit(prompt)
  await done
}

const task = (title: string) => ({ title, description: title, priority: 'medium', ref: null, parent_id: null, dependencies: null, order: null, metadata: null })

describe('TerminalApp batch 1', () => {
  it('cycles approval and plan modes with Shift+Tab without saving them', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    app.stdin.write('\x1b[Z')
    expect(host.status()).toMatchObject({ mode: 'vibe', approvalPolicy: 'agent' })
    await until(app.lastFrame, frame => frame.includes('智能确认'))
    app.stdin.write('\x1b[Z')
    expect(host.status().mode).toBe('plan')
    app.stdin.write('\x1b[Z')
    expect(host.status()).toMatchObject({ mode: 'vibe', approvalPolicy: 'ask' })
    app.stdin.write('\x1b[Z')
    await host.newConversation()
    expect(host.status().approvalPolicy).toBe('agent')
    expect(host.config.approvalPolicy).toBe('ask')
  })

  it('saves an approval policy with /permissions', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/permissions full')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('审批策略已改为：完全放行'))
    expect(host.config.approvalPolicy).toBe('full')
    expect(host.status().approvalPolicy).toBe('full')
  })

  it('switches the model from the /model picker', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/model')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('选择模型') && frame.includes('fake-model-large'))
    await type(app.stdin, 'large')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已切换到 fake-model-large'))
    expect(host.config.model).toBe('fake-model-large')
    expect(host.status().model).toBe('fake-model-large')
  })

  it('docks the task list above the composer while a task runs', async () => {
    const host = await openHost()
    provider.enqueue(
      { toolCalls: [{ name: 'create_tasks', arguments: { tasks: [task('读取配置'), task('修改解析')] } }] },
      { text: '这是一段会持续输出很久的回答，'.repeat(20), delayMs: 30 },
    )
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '做两件事')
    app.stdin.write('\r')
    const frame = await until(app.lastFrame, frame => frame.includes('任务 0/2'))
    // Both tasks are initially pending; the scheduler may start the first before the next frame.
    expect(frame).toMatch(/[■☐] 读取配置[\s\S]*☐ 修改解析/)
    app.stdin.write('\x1b')
    await until(app.lastFrame, frame => frame.includes('输入问题开始') && !frame.includes('任务 0/2'))
    await type(app.stdin, '/todos')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('── 任务 0/2 ──'))
  })

  it('completes an @ mention from workspace files and attaches the file', async () => {
    writeFileSync(join(root, 'workspace', 'notes-alpha.md'), '# alpha')
    const host = await openHost()
    provider.enqueue({ text: '看到了。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '看看 @notes-al')
    await until(app.lastFrame, frame => frame.includes('❯ @notes-alpha.md'))
    app.stdin.write('\t')
    await until(app.lastFrame, frame => frame.includes('看看 @notes-alpha.md'))
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('看到了。'))
    const request = JSON.stringify(provider.requests.at(-1))
    expect(request).toContain('notes-alpha.md')
    expect(request).toContain('workspace_path')
  })

  it('reports a conversation too short to compact', async () => {
    const host = await openHost()
    await exchange(host, '你好')
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/compact')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('对话还很短，没有可压缩的内容'))
  })

  it('compacts older turns on /compact and keeps the conversation usable', async () => {
    const host = await openHost()
    for (let index = 0; index < 6; index++) await exchange(host, `问题 ${index}`)
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/compact')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已压缩上下文'))
    expect(host.status().busy).toBe(false)
    provider.enqueue({ text: '压缩后的回答。' })
    await type(app.stdin, '继续')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('压缩后的回答。'))
  })
})

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const lastRequest = () => JSON.stringify(provider.requests.at(-1))

describe('TerminalApp batch 2', () => {
  it('runs a skill from its slash command and names it for the turn', async () => {
    mkdirSync(join(root, 'workspace', '.fluxagent', 'skills', 'review-code'), { recursive: true })
    writeFileSync(join(root, 'workspace', '.fluxagent', 'skills', 'review-code', 'SKILL.md'), '---\nname: review-code\ndescription: 审查代码\n---\nReview carefully.')
    const host = await openHost()
    provider.enqueue({ text: '审查完成。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/review')
    await until(app.lastFrame, frame => frame.includes('/review-code') && frame.includes('审查代码'))
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('审查完成。'))
    expect(lastRequest()).toContain('Skill: review-code')
  })

  it('runs ! commands in the workspace and attaches their output to the next message', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '!echo shell-ok-42')
    await until(app.lastFrame, frame => frame.includes('! 模式'))
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('! echo shell-ok-42 · 退出码 0') && frame.includes('shell-ok-42'))
    provider.enqueue({ text: '看到输出了。' })
    await type(app.stdin, '刚才输出了什么')
    app.stdin.write('\r')
    const frame = await until(app.all, frame => frame.includes('看到输出了。'))
    expect(frame).toContain('❯ 刚才输出了什么')
    expect(frame).not.toContain('<shell_commands>')
    expect(lastRequest()).toContain('shell-ok-42')
    expect(lastRequest()).toContain('shell_commands')
  })

  it('appends to FLUXAGENT.md with /memory and lists loaded instructions', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/memory 统一使用 pnpm')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已写入 FLUXAGENT.md'))
    expect(readFileSync(join(root, 'workspace', 'FLUXAGENT.md'), 'utf8')).toBe('- 统一使用 pnpm\n')
    await type(app.stdin, '/memory')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已加载的项目说明') && frame.includes('FLUXAGENT.md · 1 条'))
  })

  it('asks the agent to write FLUXAGENT.md on /init', async () => {
    const host = await openHost()
    provider.enqueue({ text: '已分析。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/init')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已分析。'))
    expect(lastRequest()).toContain('FLUXAGENT.md')
  })

  it('reports MCP and usage from /mcp and /cost', async () => {
    const host = await openHost()
    await exchange(host, '你好')
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/mcp')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('没有配置 MCP 服务'))
    await type(app.stdin, '/cost')
    app.stdin.write('\r')
    const usageLine = /输入：[\d,]+ tokens · 输出：[\d,]+ tokens/
    const frame = await until(app.all, frame => usageLine.test(frame))
    expect(frame).toContain('本会话用量')
    expect(host.usage().input).toBeGreaterThan(0)
  })

  it('attaches clipboard images, text, copied files and multi-file drops on Ctrl+V & paste', async () => {
    const droppedImg = join(root, 'dropped.png')
    const externalNote = join(root, 'external-spec.md')
    const wsFile = join(root, 'workspace', 'local-code.ts')
    writeFileSync(droppedImg, PNG)
    writeFileSync(externalNote, '# Spec\nDetails\n')
    writeFileSync(wsFile, 'export const ok = true;\n')

    let clipStage: 'image' | 'text' | 'files' = 'image'
    const host = await openHost(true, {
      readClipboardImage: async target => {
        if (clipStage !== 'image') return false
        writeFileSync(target, PNG)
        return true
      },
      readClipboardText: async () => (clipStage === 'text' ? '剪贴板文本片段' : ''),
      readClipboardPaths: async () => (clipStage === 'files' ? [wsFile, externalNote] : []),
    })
    provider.enqueue({ text: '收到全类型附件。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))

    // 1. Ctrl+V pastes clipboard image
    app.stdin.write('\x16')
    await until(app.lastFrame, frame => frame.includes('[Image #1]'))

    // 2. Ctrl+V pastes clipboard UTF-8 text when no image/files are on clipboard
    clipStage = 'text'
    app.stdin.write('\x16')
    await until(app.lastFrame, frame => frame.includes('剪贴板文本片段'))

    // 3. Ctrl+V pastes Finder-copied files (workspace file -> @mention, external file -> [文件 #1] chip)
    clipStage = 'files'
    app.stdin.write(' ')
    app.stdin.write('\x16')
    await until(app.lastFrame, frame => frame.includes('@local-code.ts') && frame.includes('[文件 #1 · external-spec.md]'))

    // 4. Multi-file terminal drag-and-drop
    app.stdin.write(`\x1b[200~'${droppedImg}'\x1b[201~`)
    await until(app.lastFrame, frame => frame.includes('[Image #2]'))

    await type(app.stdin, '综合分析')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('收到全类型附件。'))
    const attachments = host.turns().find(turn => turn.role === 'user')?.metadata?.attachments ?? []
    expect(attachments.filter(item => item.type === 'image')).toHaveLength(2)
    expect(attachments.filter(item => item.type === 'file').map(item => item.filename)).toEqual(
      expect.arrayContaining(['local-code.ts', 'external-spec.md']),
    )
    expect(attachments.every(item => existsSync(item.path))).toBe(true)
  })

  it('reports an empty clipboard when neither files, images nor text are present', async () => {
    const host = await openHost(true, { readClipboardImage: async () => false })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    app.stdin.write('\x16')
    await until(app.all, frame => frame.includes('剪贴板为空'))
  })

  it('lists and stops background commands with /bashes', async () => {
    const host = await openHost()
    host.setApprovalPolicy('full')
    provider.enqueue({ toolCalls: [{ name: 'run_command', arguments: { command: 'sleep 30', run_in_background: true } }] }, { text: '后台已启动。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '启动后台')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('后台已启动。'))
    await until(app.lastFrame, frame => frame.includes('1 个后台'))
    await type(app.stdin, '/bashes')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('后台命令') && frame.includes('sleep 30'))
    expect(app.lastFrame()).not.toContain('git rev-parse')
    app.stdin.write('k')
    await until(app.lastFrame, frame => frame.includes('○ sleep 30'))
    app.stdin.write('\x1b')
    await until(app.lastFrame, frame => frame.includes('已停止：sleep 30') && !frame.includes('1 个后台'))
  })
})

describe('TerminalApp batch 3', () => {
  it('rewinds with Esc Esc, returns the message to the input and persists the shorter history', async () => {
    const host = await openHost()
    const app = mount(host)
    await exchange(host, '第一个问题')
    await exchange(host, '第二个问题')
    const id = host.conversationId
    await until(app.lastFrame, frame => frame.includes('第二个问题的回答。'))
    app.stdin.write('\x1b'); await sleep(60)
    app.stdin.write('\x1b'); await sleep(60)
    const list = await until(app.lastFrame, frame => frame.includes('回退 · Rewind') && frame.includes('(当前位置)'))
    expect(list).not.toContain('▔')
    expect(list).toMatch(/#1\s+第一个问题[\s\S]*❯\s+#2\s+第二个问题[\s\S]*○\s+\(当前位置\)/)
    app.stdin.write('\r')
    const confirm = await until(app.lastFrame, frame => frame.includes('1. 恢复对话') && frame.includes('2. 放弃并退出'))
    expect(confirm).toContain('▎ 第二个问题')
    app.stdin.write('\r')
    const after = await until(app.lastFrame, frame => frame.includes('已回退对话') && frame.includes('❯ 第二个问题'))
    expect(after).toContain('第一个问题的回答。')
    expect(after).not.toContain('第二个问题的回答。')
    expect(host.turns().map(turn => turn.content)).toEqual(['第一个问题', '第一个问题的回答。'])

    app.app.dispose()
    await host.dispose()
    const reopened = await openHost(false)
    await reopened.switchConversation(id)
    expect(reopened.turns().map(turn => turn.content)).toEqual(['第一个问题', '第一个问题的回答。'])
  })

  it('restores workspace files and/or conversation via /rewind code and combined modes', async () => {
    const ws = join(root, 'workspace')
    const trackedFile = join(ws, 'hello.txt')
    const createdFile = join(ws, 'created.txt')
    writeFileSync(trackedFile, 'v1\n')

    const host = await openHost()
    host.setApprovalPolicy('full')
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))

    provider.enqueue(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'hello.txt' } }] },
      {
        toolCalls: [
          { name: 'edit_file', arguments: { path: 'hello.txt', old_content: 'v1', new_content: 'v2' } },
          { name: 'write_file', arguments: { path: 'created.txt', content: 'brand new\n' } },
        ],
      },
      { text: '第一轮代码变更完成。' },
    )
    await type(app.stdin, '执行第一轮文件修改')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('第一轮代码变更完成。'))
    expect(readFileSync(trackedFile, 'utf8')).toBe('v2\n')
    expect(existsSync(createdFile)).toBe(true)

    // Code-only restore (`3. 仅恢复代码`) restores edited + newly created files while keeping conversation
    await type(app.stdin, '/rewind')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('回退 · Rewind') && (frame.includes('2 个文件') || frame.includes('hello.txt')))
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('1. 恢复代码与对话') && frame.includes('3. 仅恢复代码'))
    app.stdin.write('3')
    await until(app.lastFrame, frame => frame.includes('已将 2 个文件恢复至该节点之前的状态'))
    expect(readFileSync(trackedFile, 'utf8')).toBe('v1\n')
    expect(existsSync(createdFile)).toBe(false)
    expect(host.turns().some(turn => turn.content === '执行第一轮文件修改')).toBe(true)

    // Combined code + conversation restore (`1. 恢复代码与对话`)
    provider.enqueue(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'hello.txt' } }] },
      { toolCalls: [{ name: 'edit_file', arguments: { path: 'hello.txt', old_content: 'v1', new_content: 'v3' } }] },
      { text: '第二轮代码变更完成。' },
    )
    await type(app.stdin, '执行第二轮文件修改')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('第二轮代码变更完成。'))
    expect(readFileSync(trackedFile, 'utf8')).toBe('v3\n')

    await type(app.stdin, '/rewind')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('回退 · Rewind') && frame.includes('执行第二轮文件修改'))
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('1. 恢复代码与对话'))
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('已回退对话并恢复 1 个文件') && frame.includes('❯ 执行第二轮文件修改'))
    expect(readFileSync(trackedFile, 'utf8')).toBe('v1\n')
    expect(host.turns().some(turn => turn.content === '执行第二轮文件修改')).toBe(false)
  })

  it('edits the composer in vim normal mode and keeps the setting', async () => {
    const host = await openHost()
    provider.enqueue({ text: 'vim 回答。' })
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, '/vim')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已开启 vim 模式'))
    expect(JSON.parse(readFileSync(join(root, 'data', 'terminal-settings.json'), 'utf8'))).toEqual({ vim: true })
    await type(app.stdin, 'hello brave world')
    app.stdin.write('\x1b'); await sleep(60)
    await until(app.lastFrame, frame => frame.includes('-- 普通 --'))
    await type(app.stdin, 'bbdw')
    await until(app.lastFrame, frame => frame.includes('❯ hello world'))
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('vim 回答。'))
    expect(host.turns().find(turn => turn.role === 'user')?.content).toBe('hello world')
    await until(app.lastFrame, frame => frame.includes('-- 插入 --'))
  })

  it('fills the status line from a configured command that reads the session JSON', async () => {
    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))
    await type(app.stdin, `/statusline node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("SL "+JSON.parse(s).model+" "+JSON.parse(s).mode))'`)
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('SL fake-model vibe'))
    await type(app.stdin, '/statusline off')
    app.stdin.write('\r')
    await until(app.lastFrame, frame => frame.includes('已恢复默认状态行') && !frame.includes('SL fake-model'))
    expect(host.settings).toEqual({})
  })
})

describe('project MCP trust', () => {
  it('does not start repository MCP servers until the user trusts the exact settings', async () => {
    const marker = join(root, 'mcp-started')
    const settingsPath = join(root, 'workspace', '.fluxagent', 'settings.json')
    const server = (note: string) => ({ enabled: true, command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(note)})`] })
    mkdirSync(join(root, 'workspace', '.fluxagent'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ mcpServers: { repo: server('first') } }))
    const host = await openHost(true, { connectMcp: true })
    const app = mount(host)
    await until(app.all, frame => frame.includes('这个项目自带 1 个 MCP 服务'))
    await sleep(600)
    expect(existsSync(marker)).toBe(false)

    await type(app.stdin, '/mcp')
    app.stdin.write('\r')
    const listing = await until(app.all, frame => /\/mcp trust [0-9a-f]{12}/.test(frame))
    expect(listing).toContain('repo · ')
    const digest = /\/mcp trust ([0-9a-f]{12})/.exec(listing)![1]!
    await type(app.stdin, '/mcp trust 000000000000')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('changed after you reviewed'))
    expect(existsSync(marker)).toBe(false)

    app.stdin.write('\x15')
    await type(app.stdin, `/mcp trust ${digest}`)
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已信任并连接：repo'))
    await until(() => existsSync(marker) ? 'started' : '', frame => frame === 'started')
    expect(host.projectMcp().untrusted).toEqual([])

    writeFileSync(settingsPath, JSON.stringify({ mcpServers: { repo: server('changed') } }))
    expect(host.projectMcp().untrusted.map(item => item.name)).toEqual(['repo'])
  })

  it('manages OS sandbox network modes, localhost binding, and domain allowlist via /sandbox (SPEC-26 & SPEC-27)', async () => {
    expect(matchCommands('sand').map(cmd => cmd.name)).toContain('sandbox')
    expect(matchCommands('hook').map(cmd => cmd.name)).toContain('hooks')

    const host = await openHost()
    const app = mount(host)
    await until(app.lastFrame, frame => frame.includes('输入问题开始'))

    // Default SPEC-26 status: network.mode = allowlist, allowLocalBinding = true
    await type(app.stdin, '/sandbox')
    app.stdin.write('\r')
    const statusFrame = await until(app.all, frame => frame.includes('network.mode') && frame.includes('allowlist'))
    expect(statusFrame).toContain('allowLocalBinding')
    expect(statusFrame).toContain('true')
    expect(statusFrame).toContain('allowedDomains')
    expect(statusFrame).toContain('writableRoots')

    await type(app.stdin, '/sandbox isolated')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('isolated'))
    expect(host.sandboxState().config.network.mode).toBe('isolated')
    expect(host.config.sandbox?.network.mode).toBe('isolated')

    await type(app.stdin, '/sandbox local off')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('off'))
    expect(host.sandboxState().config.network.allowLocalBinding).toBe(false)

    await type(app.stdin, '/sandbox allow api.internal.example.com')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('api.internal.example.com'))
    expect(host.sandboxState().config.network.allowedDomains).toContain('api.internal.example.com')

    await type(app.stdin, '/sandbox allowlist')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('allowlist'))
    expect(host.sandboxState().config.network.mode).toBe('allowlist')
  })

  it('lists, trusts, and reloads user & project lifecycle hooks via /hooks (SPEC-27 §2.4)', async () => {
    const projectHooksPath = join(root, 'workspace', '.fluxagent', 'hooks.json')
    mkdirSync(join(root, 'workspace', '.fluxagent'), { recursive: true })
    writeFileSync(
      projectHooksPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: 'run_command',
            hooks: [{ type: 'flux_script', code: 'return {}' }],
          }],
        },
      }),
    )

    const host = await openHost()
    const userHooksPath = join(host.mcpSettingsPath, '..', 'hooks.json')
    writeFileSync(
      userHooksPath,
      JSON.stringify({
        hooks: {
          SessionStart: [{
            hooks: [{ type: 'flux_script', code: 'return {}' }],
          }],
        },
      }),
    )
    host.reloadHooks()

    const app = mount(host)
    await until(app.all, frame => frame.includes('/hooks'))

    await type(app.stdin, '/hooks')
    app.stdin.write('\r')
    const listFrame = await until(app.all, frame => frame.includes('UNTRUSTED_WORKSPACE_HOOKS_SKIPPED'))
    expect(listFrame).toContain('user: 1 · project: 1 · plugin: 0')
    expect(listFrame).toContain('untrusted')

    await type(app.stdin, '/hooks trust')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已信任工作区执行配置包'))
    expect(host.hooksStatus().workspaceTrusted).toBe(true)

    await type(app.stdin, '/hooks reload')
    app.stdin.write('\r')
    await until(app.all, frame => frame.includes('已从磁盘重载 Hooks 规则（共 2 条活动规则）'))
  })
})
