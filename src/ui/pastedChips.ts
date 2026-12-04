import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Locale } from '../i18n.js'
import type { EditorState } from './editorModel.js'
import { theme } from './theme.js'

const PASTE_CHIP_MIN_LINES = 5
const PASTE_CHIP_MIN_CHARS = 280

export function shouldCollapsePaste(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized.length >= PASTE_CHIP_MIN_CHARS) return true
  return normalized.split('\n').length >= PASTE_CHIP_MIN_LINES
}

export function formatPasteChip(id: number, text: string, locale: Locale): string {
  const normalized = text.replace(/\r\n?/g, '\n')
  const trimmed = normalized.replace(/\n$/, '')
  const lineCount = trimmed ? trimmed.split('\n').length : 1
  if (lineCount >= 2) {
    return locale === 'en'
      ? `[Pasted text #${id} · ${lineCount} lines]`
      : `[粘贴文本 #${id} · ${lineCount} 行]`
  }
  return locale === 'en'
    ? `[Pasted text #${id} · ${normalized.length} chars]`
    : `[粘贴文本 #${id} · ${normalized.length} 字]`
}

export function formatFileChip(id: number, filePath: string, locale: Locale): string {
  const name = basename(filePath).replace(/[\r\n[\]]+/g, '') || `file-${id}`
  return locale === 'en'
    ? `[File #${id} · ${name}]`
    : `[文件 #${id} · ${name}]`
}

/**
 * Tokenizes shell-escaped, quoted, or `file://` dropped file paths from a terminal paste.
 * Returns a non-empty array ONLY if every token in `raw` looks like a local filesystem path,
 * preventing ordinary prose or code snippets from being misclassified as file drops.
 */
export function parseDroppedFilePaths(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 16_384) return []

  const tokens: string[] = []
  let i = 0
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i]!)) i++
    if (i >= trimmed.length) break
    const quote = trimmed[i]
    if (quote === "'" || quote === '"') {
      i++
      let buf = ''
      while (i < trimmed.length && trimmed[i] !== quote) {
        if (quote === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
          buf += trimmed[i + 1]!
          i += 2
        } else {
          buf += trimmed[i]!
          i++
        }
      }
      if (trimmed[i] !== quote) return []
      i++
      tokens.push(buf)
    } else {
      let buf = ''
      while (i < trimmed.length && !/\s/.test(trimmed[i]!)) {
        if (trimmed[i] === '\\' && i + 1 < trimmed.length && process.platform !== 'win32') {
          buf += trimmed[i + 1]!
          i += 2
        } else {
          buf += trimmed[i]!
          i++
        }
      }
      tokens.push(buf)
    }
  }

  if (!tokens.length || tokens.length > 24) return []
  const resolved: string[] = []
  for (const token of tokens) {
    let candidate = token.trim()
    if (!candidate) return []
    if (candidate.startsWith('file://')) {
      try {
        candidate = fileURLToPath(candidate)
      } catch {
        return []
      }
    } else if (candidate.startsWith('~/')) {
      candidate = `${homedir()}${candidate.slice(1)}`
    }
    const looksAbsolute = isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)
    if (!looksAbsolute) return []
    resolved.push(candidate)
  }
  return resolved
}

/** Single-pass expansion so pasted content containing `[Pasted text #...]` never recurses. */
export function expandPastedChips(value: string, snippets: ReadonlyMap<string, string>): string {
  if (!snippets.size || !value) return value
  const labels = [...snippets.keys()].sort((a, b) => b.length - a.length)
  let out = ''
  let i = 0
  while (i < value.length) {
    let matched: string | undefined
    if (value[i] === '[') {
      matched = labels.find(label => value.startsWith(label, i))
    }
    if (matched) {
      out += snippets.get(matched) ?? matched
      i += matched.length
    } else {
      out += value[i]!
      i++
    }
  }
  return out
}

export function atomicBackspaceChip(state: EditorState, knownTokens: ReadonlySet<string>): EditorState | null {
  if (!knownTokens.size || state.cursor <= 0) return null
  const before = state.value.slice(0, state.cursor)
  for (const token of knownTokens) {
    const withSpace = `${token} `
    const suffix = before.endsWith(withSpace) ? withSpace : before.endsWith(token) ? token : null
    if (suffix) {
      const nextCursor = state.cursor - suffix.length
      return {
        value: before.slice(0, nextCursor) + state.value.slice(state.cursor),
        cursor: nextCursor,
      }
    }
  }
  return null
}

export function atomicDeleteChip(state: EditorState, knownTokens: ReadonlySet<string>): EditorState | null {
  if (!knownTokens.size || state.cursor >= state.value.length) return null
  const after = state.value.slice(state.cursor)
  for (const token of knownTokens) {
    const withSpace = `${token} `
    const prefix = after.startsWith(withSpace) ? withSpace : after.startsWith(token) ? token : null
    if (prefix) {
      return {
        value: state.value.slice(0, state.cursor) + after.slice(prefix.length),
        cursor: state.cursor,
      }
    }
  }
  return null
}

/** Expands the pasted chip nearest the cursor (or all chips) into inline editable text on `Ctrl+G`. */
export function expandChipAtCursor(state: EditorState, snippets: ReadonlyMap<string, string>): EditorState | null {
  if (!snippets.size) return null
  for (const [label, raw] of snippets) {
    let idx = state.value.indexOf(label)
    while (idx >= 0) {
      const end = idx + label.length
      const endWithSpace = state.value[end] === ' ' ? end + 1 : end
      if (state.cursor >= idx && state.cursor <= endWithSpace) {
        const cleanRaw = raw.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
        const nextValue = state.value.slice(0, idx) + cleanRaw + state.value.slice(end)
        return { value: nextValue, cursor: idx + cleanRaw.length }
      }
      idx = state.value.indexOf(label, idx + 1)
    }
  }
  // Fallback: expand the last chip present in the draft.
  for (const [label, raw] of [...snippets.entries()].reverse()) {
    const idx = state.value.lastIndexOf(label)
    if (idx >= 0) {
      const cleanRaw = raw.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
      return {
        value: state.value.slice(0, idx) + cleanRaw + state.value.slice(idx + label.length),
        cursor: idx + cleanRaw.length,
      }
    }
  }
  return null
}

/** Visually highlights chip tokens in the composer without altering display cell widths. */
export function styleComposerChips(lineText: string, knownTokens: ReadonlySet<string>): string {
  if (!knownTokens.size || !lineText.includes('[')) return lineText
  const labels = [...knownTokens].sort((a, b) => b.length - a.length)
  let out = ''
  let i = 0
  while (i < lineText.length) {
    const matched = lineText[i] === '[' ? labels.find(label => lineText.startsWith(label, i)) : undefined
    if (matched) {
      out += theme.focus(matched)
      i += matched.length
    } else {
      out += lineText[i]!
      i++
    }
  }
  return out
}
