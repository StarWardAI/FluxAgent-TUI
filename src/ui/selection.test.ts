import { describe, expect, it } from 'vitest'
import { stripAnsi } from '../terminal/index.js'
import {
  applyRowSelectionHighlight,
  beginSelection,
  extractSelectedText,
  updateSelection,
  wordSpanAtColumn,
  type SelectableRow,
} from './selection.js'

describe('terminal selection & scroll-select extraction engine', () => {
  it('selects exact CJK, emoji and ASCII substrings without splitting graphemes', () => {
    const rows: SelectableRow[] = [
      { id: 'b1:source:0:line:0:char:0', blockId: 'b1', kind: 'assistant', text: '⏺ 你好👩‍💻世界 FluxAgent' },
    ]
    let sel = beginSelection('transcript', rows, 0, 2, 1, 3, 1)
    sel = updateSelection(sel, rows, 0, 12, 1, 13)
    expect(extractSelectedText(sel, rows)).toBe('你好👩‍💻世界')
    const highlighted = applyRowSelectionHighlight(sel, 0, rows[0]!.text, 60)
    expect(stripAnsi(highlighted)).toBe(rows[0]!.text)
  })

  it('double-clicks to snap to CJK words or snake/kebab code identifiers and drags word-by-word', () => {
    const line = '  运行 flux_agent-cli 检查 中文分词引擎 状态'
    expect(wordSpanAtColumn(line, 7)).toEqual({ startCol: 7, endCol: 21 })
    const rows: SelectableRow[] = [{ id: 'r0', text: line }]
    const dbl = beginSelection('transcript', rows, 0, 9, 2, 10, 2)
    expect(extractSelectedText(dbl, rows)).toBe('flux_agent-cli')
    const dragged = updateSelection(dbl, rows, 0, 25, 2, 26)
    expect(extractSelectedText(dragged, rows)).toBe('flux_agent-cli 检查')
  })

  it('triple-clicks a soft-wrapped paragraph/URL and rejoins without fake newlines', () => {
    const rows: SelectableRow[] = [
      { id: 'a1:source:0:line:0:char:0', blockId: 'a1', kind: 'assistant', text: '⏺ https://api.fluxagent.dev/v1/sessions/' },
      { id: 'a1:source:0:line:0:char:38', blockId: 'a1', kind: 'assistant', text: '  9f8e7d6c5b4a3210/export?format=markdown' },
      { id: 'a1:source:0:line:1:char:0', blockId: 'a1', kind: 'assistant', text: '  下一行独立说明' },
    ]
    const triple = beginSelection('transcript', rows, 1, 5, 3, 6, 3)
    expect(extractSelectedText(triple, rows)).toBe('https://api.fluxagent.dev/v1/sessions/9f8e7d6c5b4a3210/export?format=markdown')
  })

  it('strips markdown code-block quote rails and diff line numbers when copying multi-line code', () => {
    const codeRows: SelectableRow[] = [
      { id: 'c:source:0:line:1:char:0', blockId: 'c', kind: 'assistant', text: '    ▎ const x = 42;' },
      { id: 'c:source:0:line:2:char:0', blockId: 'c', kind: 'assistant', text: '    ▎ console.log(x);' },
    ]
    let sel = beginSelection('transcript', codeRows, 0, 0, 1, 1, 1)
    sel = updateSelection(sel, codeRows, 1, 40, 2, 41)
    expect(extractSelectedText(sel, codeRows)).toBe('const x = 42;\nconsole.log(x);')

    const diffRows: SelectableRow[] = [
      { text: '   14 + const enabled = true;' },
      { text: '   15 + return enabled;' },
    ]
    let diffSel = beginSelection('diff', diffRows, 0, 0, 5, 1, 1)
    diffSel = updateSelection(diffSel, diffRows, 1, 50, 6, 51)
    expect(extractSelectedText(diffSel, diffRows)).toBe('const enabled = true;\nreturn enabled;')
  })
})
