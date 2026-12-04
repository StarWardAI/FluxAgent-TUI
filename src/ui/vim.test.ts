import { describe, expect, it } from 'vitest'
import type { EditorState } from './editorModel'
import { initialVim, nextWord, previousWord, vimKey, wordEnd, type VimState } from './vim'

function press(editor: EditorState, vim: VimState, keys: string) {
  let state = { editor, vim, submit: false }
  for (const key of keys) {
    const result = vimKey(state.editor, state.vim, key === '\x1b' ? { name: 'escape' } : key === '\r' ? { name: 'enter' } : { name: 'text', text: key }, 80)
    state = { editor: result.editor, vim: result.vim, submit: state.submit || Boolean(result.submit) }
  }
  return state
}

const normal: VimState = { mode: 'normal', pending: '' }
const at = (value: string, cursor: number): EditorState => ({ value, cursor })

describe('vim composer', () => {
  it('starts in insert mode and leaves it with Esc, stepping back one column', () => {
    expect(initialVim()).toEqual({ mode: 'insert', pending: '' })
    expect(vimKey(at('abc', 3), initialVim(), { name: 'text', text: 'x' }, 80).passthrough).toBe(true)
    expect(vimKey(at('abc', 3), initialVim(), { name: 'escape' }, 80)).toEqual({ editor: at('abc', 2), vim: normal })
  })

  it('moves by words across punctuation and spaces', () => {
    const text = 'foo.bar  baz中文 qux'
    expect(nextWord(text, 0)).toBe(3)
    expect(nextWord(text, 3)).toBe(4)
    expect(nextWord(text, 4)).toBe(9)
    expect(previousWord(text, 9)).toBe(4)
    expect(wordEnd(text, 9)).toBe(13)
    expect(press(at(text, 0), normal, 'ww').editor.cursor).toBe(4)
    expect(press(at(text, 0), normal, '$').editor.cursor).toBe(text.length)
  })

  it('applies operators and enters insert mode where vim does', () => {
    expect(press(at('one two three', 4), normal, 'dw').editor).toEqual(at('one three', 4))
    expect(press(at('one two three', 4), normal, 'cw').editor).toEqual(at('one  three', 4))
    expect(press(at('one two three', 4), normal, 'cw').vim.mode).toBe('insert')
    expect(press(at('one two three', 4), normal, 'd$').editor).toEqual(at('one ', 4))
    expect(press(at('first\nsecond\nthird', 8), normal, 'dd').editor).toEqual(at('first\nthird', 6))
    expect(press(at('first\nlast', 8), normal, 'dd').editor).toEqual(at('first', 5))
    expect(press(at('abc', 1), normal, 'x').editor).toEqual(at('ac', 1))
    expect(press(at('  indented', 6), normal, 'I').editor.cursor).toBe(2)
    expect(press(at('line', 2), normal, 'o').editor).toEqual(at('line\n', 5))
    expect(press(at('line', 2), normal, 'O').editor).toEqual(at('\nline', 0))
  })

  it('submits on Enter and ignores unknown letters in normal mode', () => {
    const result = press(at('ship it', 2), normal, 'zq\r')
    expect(result.submit).toBe(true)
    expect(result.editor).toEqual(at('ship it', 2))
    expect(vimKey(at('one line', 3), normal, { name: 'text', text: 'k' }, 80)).toMatchObject({ history: -1, editor: at('one line', 3) })
  })

  it('passes Esc through in normal mode so the app can stop or rewind', () => {
    expect(vimKey(at('', 0), normal, { name: 'escape' }, 80).passthrough).toBe(true)
    expect(vimKey(at('a', 0), { mode: 'normal', pending: 'd' }, { name: 'escape' }, 80)).toEqual({ editor: at('a', 0), vim: normal })
  })
})
