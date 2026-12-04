import { backspace, deleteForward, end, home, insert, killToEnd, moveLeft, moveRight, moveVertical, type EditorState } from './editorModel'
import type { InputKey } from './input'

type VimMode = 'insert' | 'normal'

export interface VimState {
  mode: VimMode
  /** An operator waiting for its motion (`d` or `c`). */
  pending: '' | 'd' | 'c'
}

export interface VimResult {
  editor: EditorState
  vim: VimState
  submit?: boolean
  /** `j`/`k` reached the draft's edge: browse input history instead. */
  history?: -1 | 1
  /** The key keeps its ordinary meaning (insert-mode typing, Esc in normal mode, history, scrolling…). */
  passthrough?: boolean
}

export const initialVim = (): VimState => ({ mode: 'insert', pending: '' })

const WORD = /[\p{L}\p{N}_]/u
const kind = (character: string | undefined) => character === undefined ? 'end' : /\s/.test(character) ? 'space' : WORD.test(character) ? 'word' : 'punct'

function lineStart(value: string, cursor: number): number {
  return value.lastIndexOf('\n', cursor - 1) + 1
}

function lineEnd(value: string, cursor: number): number {
  const index = value.indexOf('\n', cursor)
  return index < 0 ? value.length : index
}

/** Start of the next word (vim `w`), crossing whitespace and line breaks. */
export function nextWord(value: string, cursor: number): number {
  let index = cursor
  const start = kind(value[index])
  if (start !== 'space') while (index < value.length && kind(value[index]) === start) index++
  while (index < value.length && kind(value[index]) === 'space') index++
  return index
}

/** Start of the current or previous word (vim `b`). */
export function previousWord(value: string, cursor: number): number {
  let index = cursor
  while (index > 0 && kind(value[index - 1]) === 'space') index--
  const target = kind(value[index - 1])
  while (index > 0 && kind(value[index - 1]) === target) index--
  return index
}

/** Last character of the current or next word (vim `e`). */
export function wordEnd(value: string, cursor: number): number {
  let index = Math.min(value.length, cursor + 1)
  while (index < value.length && kind(value[index]) === 'space') index++
  const target = kind(value[index])
  while (index + 1 < value.length && kind(value[index + 1]) === target) index++
  return Math.min(index, Math.max(0, value.length - 1))
}

const at = (value: string, cursor: number): EditorState => ({ value, cursor: Math.max(0, Math.min(value.length, cursor)) })
const remove = (state: EditorState, from: number, to: number): EditorState => at(state.value.slice(0, from) + state.value.slice(to), from)

function deleteLine(state: EditorState): EditorState {
  const start = lineStart(state.value, state.cursor)
  const finish = lineEnd(state.value, state.cursor)
  if (finish < state.value.length) return remove(state, start, finish + 1)
  return remove(state, Math.max(0, start - 1), finish)
}

function operate(state: EditorState, operator: 'd' | 'c', motion: string): EditorState | null {
  if (motion === operator) {
    if (operator === 'd') return deleteLine(state)
    const start = lineStart(state.value, state.cursor)
    return remove(state, start, lineEnd(state.value, state.cursor))
  }
  if (motion === 'w') return remove(state, state.cursor, operator === 'c' ? wordEnd(state.value, state.cursor - 1) + 1 : nextWord(state.value, state.cursor))
  if (motion === '$') return killToEnd(state)
  if (motion === 'b') { const start = previousWord(state.value, state.cursor); return remove(state, start, state.cursor) }
  return null
}

/** Normal-mode editing over the composer. Insert mode only reacts to Esc. */
export function vimKey(editor: EditorState, vim: VimState, key: InputKey, width: number): VimResult {
  if (vim.mode === 'insert') {
    if (key.name === 'escape' && !key.paste) {
      const start = lineStart(editor.value, editor.cursor)
      return { editor: editor.cursor > start ? moveLeft(editor) : editor, vim: { mode: 'normal', pending: '' } }
    }
    return { editor, vim, passthrough: true }
  }
  const normal = { mode: 'normal', pending: '' } as const
  const insertMode = { mode: 'insert', pending: '' } as const
  if (key.paste || key.ctrl || key.alt) return { editor, vim: normal, passthrough: true }
  if (key.name === 'enter') return { editor, vim: normal, submit: true }
  if (key.name !== 'text' || !key.text) {
    if (key.name === 'escape' && vim.pending) return { editor, vim: normal }
    return { editor, vim: normal, passthrough: true }
  }
  const character = key.text
  if (vim.pending) {
    const next = operate(editor, vim.pending, character)
    if (!next) return { editor, vim: normal }
    return { editor: next, vim: vim.pending === 'c' ? insertMode : normal }
  }
  const { value, cursor } = editor
  switch (character) {
    case 'h': return { editor: cursor > lineStart(value, cursor) ? moveLeft(editor) : editor, vim: normal }
    case 'l': return { editor: cursor < lineEnd(value, cursor) ? moveRight(editor) : editor, vim: normal }
    case 'j': case 'k': {
      const moved = moveVertical(editor, width, character === 'k' ? -1 : 1)
      return moved ? { editor: moved, vim: normal } : { editor, vim: normal, history: character === 'k' ? -1 : 1 }
    }
    case '0': return { editor: home(editor), vim: normal }
    case '^': { const start = lineStart(value, cursor); return { editor: at(value, start + (/^[ \t]*/.exec(value.slice(start))![0].length)), vim: normal } }
    case '$': return { editor: end(editor), vim: normal }
    case 'w': return { editor: at(value, nextWord(value, cursor)), vim: normal }
    case 'b': return { editor: at(value, previousWord(value, cursor)), vim: normal }
    case 'e': return { editor: at(value, wordEnd(value, cursor)), vim: normal }
    case 'x': return { editor: deleteForward(editor), vim: normal }
    case 'X': return { editor: backspace(editor), vim: normal }
    case 'D': return { editor: killToEnd(editor), vim: normal }
    case 'C': return { editor: killToEnd(editor), vim: insertMode }
    case 'd': case 'c': return { editor, vim: { mode: 'normal', pending: character } }
    case 'i': return { editor, vim: insertMode }
    case 'a': return { editor: cursor < lineEnd(value, cursor) ? moveRight(editor) : editor, vim: insertMode }
    case 'I': { const start = lineStart(value, cursor); return { editor: at(value, start + (/^[ \t]*/.exec(value.slice(start))![0].length)), vim: insertMode } }
    case 'A': return { editor: end(editor), vim: insertMode }
    case 'o': return { editor: insert(at(value, lineEnd(value, cursor)), '\n'), vim: insertMode }
    case 'O': { const start = lineStart(value, cursor); return { editor: at(insert(at(value, start), '\n').value, start), vim: insertMode } }
    default: return { editor, vim: normal }
  }
}
