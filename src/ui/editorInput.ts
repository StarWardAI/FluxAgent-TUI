import {
  backspace,
  deleteForward,
  deleteWordBackward,
  deleteWordForward,
  end,
  home,
  insert,
  killToEnd,
  killToStart,
  moveLeft,
  moveRight,
  moveVertical,
  moveWordLeft,
  moveWordRight,
  selectAll,
  type EditorState,
} from './editorModel'
import type { InputKey } from './input'
import { sanitizeTerminalText } from './toolPresentation'

export interface EditInputOptions {
  readonly multiline?: boolean
  /** Strip newlines without inserting spaces (for URLs, API keys, model IDs). */
  readonly stripNewlines?: boolean
}

/** Editing only: submission and history belong to the active form/controller. */
export function editInput(
  state: EditorState,
  key: InputKey,
  width: number,
  multilineOrOptions: boolean | EditInputOptions = false,
): EditorState {
  const multiline = typeof multilineOrOptions === 'boolean' ? multilineOrOptions : Boolean(multilineOrOptions.multiline)
  const stripNewlines = typeof multilineOrOptions === 'object' && Boolean(multilineOrOptions.stripNewlines)

  if (key.paste) {
    const text = sanitizeTerminalText(key.text ?? '')
    const normalized = multiline
      ? text
      : stripNewlines
        ? text.replace(/[\r\n]+/g, '').trim()
        : text.replace(/\s*\n\s*/g, ' ')
    return insert(state, normalized)
  }
  if ((key.name === 'enter' && (key.shift || key.alt) && multiline) || (key.ctrl && key.name === 'j' && multiline)) {
    return insert(state, '\n')
  }
  if (key.super && key.name === 'a') return selectAll(state)
  if (key.name === 'left') {
    if (key.super) return home(state, Boolean(key.shift))
    if (key.ctrl || key.alt) return moveWordLeft(state, Boolean(key.shift))
    return moveLeft(state, Boolean(key.shift))
  }
  if (key.name === 'right') {
    if (key.super) return end(state, Boolean(key.shift))
    if (key.ctrl || key.alt) return moveWordRight(state, Boolean(key.shift))
    return moveRight(state, Boolean(key.shift))
  }
  if (key.alt && !key.ctrl && key.text === 'b') return moveWordLeft(state, Boolean(key.shift))
  if (key.alt && !key.ctrl && key.text === 'f') return moveWordRight(state, Boolean(key.shift))
  if (key.alt && !key.ctrl && key.text === 'd') return deleteWordForward(state)
  if (key.name === 'up' || key.name === 'down') {
    return moveVertical(state, width, key.name === 'up' ? -1 : 1, Boolean(key.shift)) ?? state
  }
  if (key.name === 'home') return home(state, Boolean(key.shift))
  if (key.ctrl && key.name === 'a') return home(state)
  if (key.name === 'end') return end(state, Boolean(key.shift))
  if (key.ctrl && key.name === 'e') return end(state)
  if (key.name === 'backspace') {
    if (key.super) return killToStart(state)
    return key.alt ? deleteWordBackward(state) : backspace(state)
  }
  if (key.name === 'delete') return key.alt || key.ctrl ? deleteWordForward(state) : deleteForward(state)
  if (key.ctrl && key.name === 'u') return killToStart(state)
  if (key.ctrl && key.name === 'k') return killToEnd(state)
  if (key.ctrl && key.name === 'w') return deleteWordBackward(state)
  if (key.name === 'text' && key.text && !key.ctrl && !key.alt && !key.super) {
    return insert(state, multiline ? key.text : key.text.replace(/\n/g, stripNewlines ? '' : ' '))
  }
  return state
}
