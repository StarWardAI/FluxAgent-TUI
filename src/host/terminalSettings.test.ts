import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadTerminalSettings, runStatusLine, saveTerminalSettings, statusLineText } from './terminalSettings'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('terminal settings', () => {
  it('round-trips known fields and ignores the rest', () => {
    const root = mkdtempSync(join(tmpdir(), 'fluxagent-settings-'))
    roots.push(root)
    const path = join(root, 'nested', 'terminal-settings.json')
    expect(loadTerminalSettings(path)).toEqual({})
    saveTerminalSettings(path, { vim: true, reducedMotion: true, statusLine: { command: 'echo hi' } })
    expect(loadTerminalSettings(path)).toEqual({ vim: true, reducedMotion: true, statusLine: { command: 'echo hi' } })
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true)
  })

  it('keeps SGR colors from status-line output and drops every other control sequence', () => {
    expect(statusLineText('\n\x1b[32mgreen\x1b[0m \x1b[2J\x1b[Hmoved\x07 \x1b]0;title\x07end\r\nsecond line')).toBe('\x1b[32mgreen\x1b[0m moved end')
  })

  it('passes session JSON on stdin and returns nothing for failing commands', async () => {
    expect(await runStatusLine(`node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).model))'`, tmpdir(), { model: 'm-1' })).toBe('m-1')
    expect(await runStatusLine('echo nope; exit 3', tmpdir(), {})).toBe('')
  })

  it('scrubs sensitive API key environment variables from status-line child processes', async () => {
    const prevKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-secret-should-not-leak'
    try {
      const leaked = await runStatusLine(`node -e 'console.log(process.env.OPENAI_API_KEY || "SCRUBBED")'`, tmpdir(), {})
      expect(leaked).toBe('SCRUBBED')
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevKey
    }
  })
})
