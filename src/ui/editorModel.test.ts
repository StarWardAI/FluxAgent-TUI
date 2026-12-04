import { describe, expect, it } from 'vitest'
import {
  backspace,
  cursorPosition,
  deleteWordBackward,
  EditorHistory,
  emptyEditor,
  home,
  insert,
  killToStart,
  layout,
  moveLeft,
  moveRight,
  moveVertical,
  moveWordLeft,
  moveWordRight,
  offsetAtVisualPosition,
  selectedText,
  selectWordAtOffset,
  visualLineSelectionRange,
} from './editorModel'

describe('editor model', () => {
  it('measures CJK and emoji by display width', () => {
    const lines = layout('你好世界abc', 5)
    expect(lines.map(line => line.text)).toEqual(['你好', '世界a', 'bc'])
    expect(cursorPosition(lines, '你好世界abc'.length)).toEqual({ row: 2, column: 2 })
    expect(cursorPosition(layout('你好', 10), 1)).toEqual({ row: 0, column: 2 })
  })

  it('edits whole graphemes', () => {
    let state = insert(emptyEditor(), '👍🏽好')
    state = backspace(state)
    expect(state.value).toBe('👍🏽')
    state = moveLeft(state)
    expect(state.cursor).toBe(0)
  })

  it('places a wrapped end-of-line cursor on the next row', () => {
    const lines = layout('abcdef', 3)
    expect(cursorPosition(lines, 3)).toEqual({ row: 1, column: 0 })
    expect(cursorPosition(lines, 6)).toEqual({ row: 2, column: 0 })
    const cjk = emptyEditor('中文中文')
    expect(cursorPosition(layout(cjk.value, 4), cjk.cursor)).toEqual({ row: 2, column: 0 })
    expect(moveVertical(cjk, 4, -1)?.cursor).toBe(2)
  })

  it('moves vertically by visual row and reports the edges', () => {
    const state = { value: 'first\nsecond', cursor: 9 }
    expect(moveVertical(state, 20, -1)?.cursor).toBe(3)
    expect(moveVertical(state, 20, 1)).toBeNull()
  })

  it('normalizes pasted line endings and deletes words', () => {
    expect(insert(emptyEditor(), 'a\r\nb').value).toBe('a\nb')
    expect(deleteWordBackward(emptyEditor('run the tests  ')).value).toBe('run the ')
    expect(killToStart({ value: 'one\ntwo', cursor: 7 }).value).toBe('one\n')
    expect(home({ value: '\nfirst', cursor: 0 }).cursor).toBe(0)
    expect(killToStart({ value: '\nfirst', cursor: 0 })).toEqual({ value: '\nfirst', cursor: 0 })
  })

  it('supports Shift selection, mouse visual hit-testing, word selection, replacement and undo/redo', () => {
    const initial = emptyEditor('hello 中文 world')
    const lines = layout(initial.value, 40)
    // Click right before `中` (display col 6)
    expect(offsetAtVisualPosition(lines, 0, 6)).toBe(6)
    // Click on `文` (display col 8)
    expect(offsetAtVisualPosition(lines, 0, 8)).toBe(7)

    const wordSel = selectWordAtOffset(initial.value, 7)
    expect(selectedText(wordSel)).toBe('中文')
    expect(visualLineSelectionRange(lines[0]!, wordSel)).toEqual([6, 10])

    // Typing over selection replaces it cleanly and clears anchor
    const replaced = insert(wordSel, 'Flux')
    expect(replaced).toEqual({ value: 'hello Flux world', cursor: 10 })

    // Shift+Left / Word selection
    let sel = moveWordLeft(replaced, true)
    expect(selectedText(sel)).toBe('Flux')
    sel = moveRight(sel) // Unshifted Right collapses at end of selection
    expect(sel).toEqual({ value: 'hello Flux world', cursor: 10 })
    expect(moveWordRight(sel).cursor).toBe(16)

    // Undo / Redo history
    const history = new EditorHistory()
    const s0 = emptyEditor('draft one')
    const s1 = insert(s0, ' + two')
    history.record(s0, s1, 'discrete')
    const s2 = backspace(selectWordAtOffset(s1.value, 12))
    history.record(s1, s2, 'discrete')
    const undone = history.undo(s2)!
    expect(undone.value).toBe('draft one + two')
    const redone = history.redo(undone)!
    expect(redone.value).toBe(s2.value)
  })
})
