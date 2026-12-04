import { truncateAnsi } from './text.js'

export interface TerminalCursor { row: number; column: number; visible?: boolean }
export interface TerminalFrame {
  readonly columns: number
  readonly rows: number
  readonly usableColumns: number
  readonly lines: readonly string[]
  readonly cursor: Readonly<TerminalCursor> | null
}

function dimension(value: number): number { return Math.max(1, Math.min(4096, Number.isFinite(value) ? Math.floor(value) : 1)) }

/** Frames own exactly the viewport; the final physical column is never written. */
export function createFrame(input: { columns: number; rows: number; lines: readonly string[]; cursor?: TerminalCursor | null }): TerminalFrame {
  const columns = dimension(input.columns), rows = dimension(input.rows), usableColumns = columns - 1
  const lines = Object.freeze(Array.from({ length: rows }, (_, index) => truncateAnsi(input.lines[index] || '', usableColumns)))
  const cursor = input.cursor ? Object.freeze({
    row: Math.max(0, Math.min(rows - 1, Math.floor(input.cursor.row) || 0)),
    column: Math.max(0, Math.min(usableColumns, Math.floor(input.cursor.column) || 0)),
    visible: input.cursor.visible !== false,
  }) : null
  return Object.freeze({ columns, rows, usableColumns, lines, cursor })
}
