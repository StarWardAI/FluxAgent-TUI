import { describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { blocksFromTurns } from '../ui/transcript'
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
