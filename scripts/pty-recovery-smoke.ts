import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'
import { spawn } from 'node-pty'
import { TerminalHost } from '../src/host/terminalHost'
import { FakeProvider } from '../src/testing/fakeProvider'

const binary = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url))
const artifacts = fileURLToPath(new URL('../generated/pty-recovery/', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'fluxagent-pty-recovery-'))
const dataRoot = join(root, 'data')
const workspacePath = join(root, 'workspace')
const otherWorkspace = join(root, 'other-workspace')
mkdirSync(workspacePath)
mkdirSync(otherWorkspace)
const placeholder = '输入问题开始'
const idle = (frame: string) => frame.includes(placeholder) && !frame.includes('esc 中断')

function openTerminal(cwd: string, args: string[] = [], cols = 80, rows = 24) {
  const terminal = new xterm.Terminal({ cols, rows, allowProposedApi: true })
  const child = spawn(process.execPath, [binary, ...args], {
    cwd, name: 'xterm-256color', cols, rows,
    env: { ...process.env, FLUXAGENT_TUI_DATA_DIR: dataRoot, FLUXAGENT_LANG: 'zh-CN' },
  })
  let stopped = false
  const exited = new Promise<{ exitCode: number; signal?: number }>(resolve => child.onExit(result => {
    stopped = true
    resolve(result)
  }))
  child.onData(data => terminal.write(data))
  const screen = () => Array.from({ length: rows }, (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '').join('\n')
  async function waitFor(label: string, ready: (frame: string) => boolean) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && !stopped) {
      const frame = screen()
      if (ready(frame)) return frame
      await delay(25)
    }
    throw new Error(`PTY did not show ${label}\n${screen()}`)
  }
  async function send(prompt: string) {
    child.write(`\x1b[200~${prompt}\x1b[201~`)
    await waitFor('the draft', frame => frame.includes(prompt))
    child.write('\r')
  }
  return {
    child, exited, screen, send, waitFor,
    async close() {
      if (!stopped) child.kill('SIGKILL')
      await exited
      terminal.dispose()
    },
  }
}

const provider = new FakeProvider()
const terminals: ReturnType<typeof openTerminal>[] = []
let finishStream!: () => void
const beforeFinish = new Promise<void>(resolve => { finishStream = resolve })
try {
  const baseUrl = await provider.start()
  const setup = await TerminalHost.open({ workspacePath, dataRoot, connectMcp: false })
  try {
    setup.saveModelConnection({ provider: 'custom', baseUrl, apiKey: 'pty-recovery-test-key', model: 'fake-model' })
  } finally { await setup.dispose() }

  const original = openTerminal(workspacePath)
  terminals.push(original)
  await original.waitFor('the composer', frame => frame.includes(placeholder))
  provider.enqueue({ text: '上一轮已正常完成。' })
  await original.send('第一轮问题')
  await original.waitFor('the completed response', frame => frame.includes('上一轮已正常完成。') && idle(frame))

  // Keep another owner of this data directory alive, including during resume.
  const other = openTerminal(otherWorkspace)
  terminals.push(other)
  await other.waitFor('the other terminal', frame => frame.includes(placeholder))

  const prompt = '这一轮会被强制退出'
  const reply = ['已显示的第一行正文。', '保留第二行 **加粗正文** 和 `代码`。']
  const secondLine = '保留第二行 加粗正文 和 代码。'
  provider.enqueue({ text: reply.join('\n'), delayMs: 70, beforeFinish })
  await original.send(prompt)
  const before = await original.waitFor('both streamed lines on screen', frame => frame.includes(reply[0]!) && frame.includes(secondLine))
  assert.ok(!before.includes('已中断'))
  original.child.kill('SIGKILL')
  assert.equal((await original.exited).signal, 9)
  finishStream()
  const requestCount = provider.requests.length

  const resumed = openTerminal(workspacePath, ['-c'], 40, 18)
  terminals.push(resumed)
  const after = await resumed.waitFor('the restored transcript', frame => frame.includes('已中断') && frame.includes(placeholder))
  assert.equal(after.split(prompt).length - 1, 1)
  assert.equal(after.split(reply[0]!).length - 1, 1)
  assert.equal(after.split(secondLine).length - 1, 1)
  assert.equal(after.split('已中断').length - 1, 1)
  assert.equal(after.split('上一轮已正常完成。').length - 1, 1)
  const lines = after.split('\n')
  assert.match(lines[lines.findIndex(line => line.includes(secondLine)) + 1]?.trim() ?? '', /^(?:⎿\s+)?已中断$/)
  assert.equal(provider.requests.length, requestCount, 'opening the conversation does not send a model request')
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(join(artifacts, 'before-kill.txt'), before)
  writeFileSync(join(artifacts, 'after-resume.txt'), after)

  provider.enqueue({ text: '恢复后的新回复。' })
  await resumed.send('恢复后继续提问')
  await resumed.waitFor('a new answer in the same conversation', frame => frame.includes('恢复后的新回复。') && idle(frame))
  resumed.child.write('\x04')
  assert.equal((await resumed.exited).exitCode, 0)
  assert.ok(other.screen().includes(placeholder), 'the other terminal is still running')
  other.child.write('\x04')
  assert.equal((await other.exited).exitCode, 0)

  const again = openTerminal(workspacePath, ['-c'])
  terminals.push(again)
  const reopened = await again.waitFor('the same conversation after a second restart', frame => frame.includes('恢复后的新回复。') && frame.includes(placeholder))
  assert.equal(reopened.split(reply[0]!).length - 1, 1)
  assert.equal(reopened.split('已中断').length - 1, 1)
  console.log('PTY crash recovery passed: visible reply, adjacent interruption, live second terminal, and continued conversation.')
} finally {
  finishStream()
  await Promise.all(terminals.map(terminal => terminal.close()))
  await provider.stop()
  rmSync(root, { recursive: true, force: true })
}
