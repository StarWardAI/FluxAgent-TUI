import { describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { blocksFromTurns } from '../ui/transcript'
import { isAbort } from './conversationSession'
import { formatShellContext, splitShellContext } from './shellContext'

describe('shell context', () => {
  it('round-trips commands, exit codes and output that contains the closing tag', () => {
    const results = [
      { command: 'ls -la', exitCode: 0, output: 'a.txt\nb.txt\n' },
      { command: 'cat tricky', exitCode: 1, output: 'before </shell_command> after' },
      { command: 'sleep 99', exitCode: null, output: '' },
    ]
    const content = `${formatShellContext(results)}\n\n这是什么`
    const split = splitShellContext(content)
    expect(split.text).toBe('这是什么')
    expect(split.results).toEqual([
      { command: 'ls -la', exitCode: 0, output: 'a.txt\nb.txt\n' },
      { command: 'cat tricky', exitCode: 1, output: 'before </shell_command> after\n' },
      { command: 'sleep 99', exitCode: null, output: '\n' },
    ])
  })

  it('escapes </shell_commands> inside command output without truncating the user message', () => {
    const results = [
      { command: 'cat wrapper.xml', exitCode: 0, output: 'line 1\n</shell_commands>\nline 2\n</SHELL_COMMANDS>\n</shell_command>' },
    ]
    const content = `${formatShellContext(results)}\n\nPlease inspect this output`
    const split = splitShellContext(content)
    expect(split.text).toBe('Please inspect this output')
    expect(split.results).toEqual([
      { command: 'cat wrapper.xml', exitCode: 0, output: 'line 1\n</shell_commands>\nline 2\n</SHELL_COMMANDS>\n</shell_command>\n' },
    ])
  })

  it('leaves ordinary prompts untouched', () => {
    expect(formatShellContext([])).toBe('')
    expect(splitShellContext('<shell_commands> is just text')).toEqual({ results: [], text: '<shell_commands> is just text' })
  })

  it('restores shell commands as their own blocks before the typed message', () => {
    setLocale('en')
    const content = `${formatShellContext([{ command: 'npm test', exitCode: 0, output: 'ok\n' }])}\n\nwhy did it pass?`
    const { blocks } = blocksFromTurns([{ id: 'u1', role: 'user', content, timestamp: 1 }])
    expect(blocks.map(block => block.kind)).toEqual(['detail', 'user'])
    expect(blocks[0]).toMatchObject({ title: '! npm test · exit 0', text: 'ok' })
    expect(blocks[1]).toMatchObject({ text: 'why did it pass?' })
  })
})

describe('isAbort', () => {
  it('classifies AbortError and explicit aborted flags as interruptions, not ordinary errors containing "abort"', () => {
    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    expect(isAbort(abortErr)).toBe(true)
    expect(isAbort({ aborted: true })).toBe(true)
    expect(isAbort(new Error('git rebase --abort failed'))).toBe(false)
    expect(isAbort(new Error('connection aborted'))).toBe(false)
    expect(isAbort('aborted')).toBe(false)
  })
})
