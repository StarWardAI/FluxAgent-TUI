import { alignSides, displayWidth, truncateAnsi } from '../terminal/index.js'
import { glyphs, theme } from './theme.js'

/**
 * Unified viewport geometry modelled on Claude Code `FullscreenLayout` + `PromptInput`:
 * - Outer left margin: 1 col on normal terminals (>= 36 cols), 0 col on ultra-narrow.
 * - Composer uses edge-to-edge top & bottom `─` rules (zero side-wall clutter).
 * - Prompt marker `❯ ` occupies 2 cells (`margin..margin+1`), aligning editor text,
 *   user prompts, assistant prose, tool titles, and the status bar on `margin + 2`.
 */
export interface ScreenGeometry {
  readonly columns: number
  readonly rows: number
  readonly usableColumns: number
  readonly margin: number
  readonly contentWidth: number
  readonly textColumn: number
  readonly inputWidth: number
  readonly bodyTop: number
  readonly bodyHeight: number
  readonly footerTop: number
  readonly footerHeight: number
  readonly activityRow: number | null
  readonly topRule: number
  readonly editorTop: number
  readonly editorHeight: number
  readonly bottomRule: number
  readonly statusRow: number
}

export function computeScreenGeometry(columns: number, rows: number, draftRows: number): ScreenGeometry {
  const safeCols = Math.max(2, Math.floor(columns || 80))
  const safeRows = Math.max(1, Math.floor(rows || 24))
  const usableColumns = Math.max(1, safeCols - 1)
  const margin = usableColumns >= 35 ? 1 : 0
  const contentWidth = Math.max(1, usableColumns - margin)
  const textColumn = margin + 2
  const inputWidth = Math.max(1, contentWidth - 2)

  const maxEditorRows = Math.max(1, Math.min(6, Math.floor(safeRows / 2) - 3))
  const editorHeight = Math.max(1, Math.min(draftRows, maxEditorRows))
  const hasActivity = safeRows >= 10
  // Footer stack: [activityRow?] + topRule + editorHeight + bottomRule + statusRow
  const rawFooterHeight = editorHeight + 3 + Number(hasActivity)
  const footerHeight = Math.min(safeRows, rawFooterHeight)
  const footerTop = Math.max(0, safeRows - footerHeight)
  const activityRow = hasActivity && footerHeight >= editorHeight + 4 ? footerTop : null
  const topRule = footerTop + (activityRow !== null ? 1 : 0)
  const editorTop = topRule + 1
  const bottomRule = editorTop + editorHeight
  const statusRow = safeRows - 1
  const bodyTop = 0
  const bodyHeight = Math.max(0, footerTop - bodyTop)

  return {
    columns: safeCols,
    rows: safeRows,
    usableColumns,
    margin,
    contentWidth,
    textColumn,
    inputWidth,
    bodyTop,
    bodyHeight,
    footerTop,
    footerHeight,
    activityRow,
    topRule,
    editorTop,
    editorHeight,
    bottomRule,
    statusRow,
  }
}

export function horizontalRule(
  width: number,
  paint: (text: string) => string = theme.muted,
  badge?: string,
): string {
  const limit = Math.max(0, Math.floor(width))
  if (!limit) return ''
  if (!badge) return paint(glyphs.rule.repeat(limit))
  const badgeWidth = displayWidth(badge)
  if (badgeWidth + 4 > limit) return paint(glyphs.rule.repeat(limit))
  const leftCount = Math.max(2, limit - badgeWidth - 2)
  const rightCount = Math.max(0, limit - leftCount - badgeWidth)
  return paint(glyphs.rule.repeat(leftCount)) + badge + paint(glyphs.rule.repeat(rightCount))
}

export function dashedRule(width: number, paint: (text: string) => string = theme.muted): string {
  return paint(glyphs.dashedRule.repeat(Math.max(0, Math.floor(width))))
}

export function fittingHint(candidates: readonly string[], width: number): string {
  return candidates.find(candidate => displayWidth(candidate) <= width) ?? ''
}

export function pairedLine(left: string, right: string, width: number): string {
  return alignSides(left, right, width, 3)
}

export function indentRow(margin: number, content: string, usableColumns: number): string {
  if (!margin) return truncateAnsi(content, usableColumns)
  return truncateAnsi(' '.repeat(margin) + content, usableColumns)
}
