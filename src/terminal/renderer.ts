import type { TerminalFrame } from './frame.js'
import { decomposeLineCells } from './text.js'

export interface TerminalOutput {
  write(text: string): boolean | void
  columns?: number
  rows?: number
  isTTY?: boolean
  once?(event: 'drain', listener: () => void): unknown
  on?(event: string, listener: () => void): unknown
  removeListener?(event: string, listener: () => void): unknown
}

/** Retained front/back frames, absolute row patches, and one latest pending frame. */
export class NativeTerminalRenderer {
  private front: TerminalFrame | null = null
  private pending: TerminalFrame | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastDraw = -Infinity
  private blocked = false
  private disposed = false
  private readonly interval: number
  private readonly drain = () => { this.blocked = false; this.schedule() }

  constructor(private readonly options: { output: TerminalOutput; fps?: number; synchronizedUpdates?: boolean }) {
    this.interval = 1000 / Math.max(1, Math.min(30, options.fps || 30))
  }

  render(frame: TerminalFrame): void { if (!this.disposed) { this.pending = frame; this.schedule() } }
  invalidate(): void { this.front = null }
  /** Approval input is enabled only after this exact frame reached an unblocked output. */
  isPresented(frame: TerminalFrame): boolean { return this.front === frame && !this.blocked }

  private schedule(): void {
    if (this.disposed || this.blocked || this.timer !== undefined || !this.pending) return
    this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, Math.max(0, this.lastDraw + this.interval - performance.now()))
  }

  /**
   * Computes a minimal row update: uses grapheme-safe inline span diffing when
   * only a small interior slice changed on an equal-width row (e.g. 20fps glimmer
   * sweep or token counter), falling back to full-line `\x1b[2K` erase otherwise.
   */
  private patchRow(row: number, oldLine: string | undefined, newLine: string, resized: boolean): string {
    if (resized || oldLine === undefined) {
      return `\x1b[${row + 1};1H\x1b[0m\x1b[2K${newLine}\x1b[0m`
    }
    if (oldLine === newLine) return ''

    const oldCells = decomposeLineCells(oldLine)
    const newCells = decomposeLineCells(newLine)
    const oldWidth = oldCells.reduce((sum, cell) => sum + cell.width, 0)
    const newWidth = newCells.reduce((sum, cell) => sum + cell.width, 0)

    if (oldWidth === newWidth && oldWidth >= 16) {
      const minLen = Math.min(oldCells.length, newCells.length)
      let prefix = 0
      while (
        prefix < minLen
        && oldCells[prefix]!.char === newCells[prefix]!.char
        && oldCells[prefix]!.width === newCells[prefix]!.width
        && oldCells[prefix]!.style === newCells[prefix]!.style
        && oldCells[prefix]!.link === newCells[prefix]!.link
      ) prefix++

      let suffix = 0
      while (
        suffix < oldCells.length - prefix
        && suffix < newCells.length - prefix
        && oldCells[oldCells.length - 1 - suffix]!.char === newCells[newCells.length - 1 - suffix]!.char
        && oldCells[oldCells.length - 1 - suffix]!.width === newCells[newCells.length - 1 - suffix]!.width
        && oldCells[oldCells.length - 1 - suffix]!.style === newCells[newCells.length - 1 - suffix]!.style
        && oldCells[oldCells.length - 1 - suffix]!.link === newCells[newCells.length - 1 - suffix]!.link
      ) suffix++

      const changedCount = newCells.length - prefix - suffix
      if (changedCount > 0 && changedCount <= Math.floor(newCells.length * 0.65)) {
        let startCol = 0
        for (let idx = 0; idx < prefix; idx++) startCol += newCells[idx]!.width
        let span = ''
        let prevStyle = ''
        let prevLink = ''
        for (let idx = prefix; idx < newCells.length - suffix; idx++) {
          const cell = newCells[idx]!
          if (cell.link !== prevLink) {
            span += cell.link || '\x1b]8;;\x07'
            prevLink = cell.link
          }
          if (cell.style !== prevStyle) {
            span += '\x1b[0m' + cell.style
            prevStyle = cell.style
          }
          span += cell.char
        }
        if (prevLink) span += '\x1b]8;;\x07'
        return `\x1b[${row + 1};${startCol + 1}H\x1b[0m${span}\x1b[0m`
      }
    }

    return `\x1b[${row + 1};1H\x1b[0m\x1b[2K${newLine}\x1b[0m`
  }

  /** Flush is explicit for shutdown/tests; scheduled draws are capped at thirty per second. */
  flush(): void {
    if (this.disposed || this.blocked || !this.pending) return
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    const next = this.pending
    this.pending = null
    const resized = !this.front || this.front.columns !== next.columns || this.front.rows !== next.rows
    let patch = ''
    if (resized) patch += '\x1b[0m\x1b[2J'
    for (let row = 0; row < next.rows; row++) {
      patch += this.patchRow(row, this.front?.lines[row], next.lines[row]!, resized)
    }
    const oldCursor = this.front?.cursor, cursor = next.cursor
    if (patch || oldCursor?.row !== cursor?.row || oldCursor?.column !== cursor?.column || oldCursor?.visible !== cursor?.visible) {
      patch = '\x1b[?25l' + patch
      // Always park the physical terminal cursor at (row, column) whenever a cursor anchor
      // is provided (even when hardware blink is hidden) so CJK IME candidate windows dock
      // directly under the active input caret instead of jumping to the last patched row.
      if (cursor) {
        patch += `\x1b[${cursor.row + 1};${cursor.column + 1}H${cursor.visible ? '\x1b[?25h' : ''}`
      }
    }
    if (patch) {
      if (this.options.synchronizedUpdates !== false) patch = '\x1b[?2026h' + patch + '\x1b[?2026l'
      const accepted = this.options.output.write(patch)
      if (accepted === false) { this.blocked = true; this.options.output.once?.('drain', this.drain) }
      this.lastDraw = performance.now()
    }
    this.front = next
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.pending = null
    this.front = null
    this.options.output.removeListener?.('drain', this.drain)
  }
}
