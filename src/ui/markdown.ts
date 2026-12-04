import { Lexer, type Token, type Tokens } from 'marked'
import { displayWidth, padEndAnsi, sanitizeText, stripAnsi, wrapAnsi } from '../terminal/index.js'
import { highlightCodeBlock } from './syntax.js'
import { glyphs, osc8Link, theme } from './theme.js'

function decode(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function inline(tokens: Token[] | undefined): string {
  if (!tokens) return ''
  return tokens.map(token => {
    switch (token.type) {
      case 'strong': return theme.bold(inline((token as Tokens.Strong).tokens))
      case 'em': return theme.italic(inline((token as Tokens.Em).tokens))
      case 'del': {
        const del = token as Tokens.Del
        // Guard single-tilde paths (`~/foo`) from accidental GFM strikethrough.
        if (!del.raw.startsWith('~~')) return decode(del.raw)
        return theme.muted(inline(del.tokens))
      }
      case 'codespan': return theme.code(decode((token as Tokens.Codespan).text))
      case 'br': return '\n'
      case 'link': {
        const link = token as Tokens.Link
        const label = inline(link.tokens)
        const styled = osc8Link(theme.link(label), link.href ?? '')
        return link.href && link.href !== link.text
          ? `${styled} ${theme.muted(`(${link.href})`)}`
          : styled
      }
      case 'image': return theme.muted(`[${(token as Tokens.Image).text || 'image'}]`)
      case 'escape':
      case 'text': {
        const text = token as Tokens.Text
        return text.tokens ? inline(text.tokens) : decode(text.text)
      }
      case 'html': return decode((token as Tokens.HTML).text)
      default: return 'raw' in token ? String(token.raw) : ''
    }
  }).join('')
}

function indentLines(text: string, prefix: string, continuation = ' '.repeat(displayWidth(prefix))): string {
  return text.split('\n').map((line, index) => (index === 0 ? prefix : continuation) + line).join('\n')
}

/**
 * Relational block spacing: headings introduce their immediate body with zero
 * extra gap; paragraphs introducing a list couple tightly; standalone paragraphs,
 * code blocks, tables, and rules breathe with 1 blank row.
 */
export function markdownBlockSeparator(previousType: string, nextType: string, sourceBetween = ''): string {
  if (previousType === 'heading' || (nextType === 'list' && previousType === 'paragraph')) return '\n'
  if (nextType === 'heading' || [previousType, nextType].some(type => ['code', 'table', 'hr', 'blockquote'].includes(type))) return '\n\n'
  if ((previousType === 'paragraph' && nextType === 'paragraph') || previousType === 'list' || /\n[ \t]*\n/.test(sourceBetween)) return '\n\n'
  return '\n'
}

function renderList(token: Tokens.List, depth: number, width: number): string {
  return token.items.map((item, index) => {
    const marker = token.ordered
      ? `${Number(token.start || 1) + index}.`
      : depth % 2 === 0 ? '•' : '◦'
    const checkbox = item.task ? (item.checked ? `${theme.ok('✔')} ` : `${theme.muted('☐')} `) : ''
    const innerWidth = Math.max(1, width - displayWidth(marker) - 1)
    const body = item.tokens.map(child => {
      if (child.type === 'list') return renderList(child as Tokens.List, depth + 1, innerWidth)
      if (child.type === 'text') return inline((child as Tokens.Text).tokens ?? [child])
      return renderBlock(child, depth + 1, innerWidth)
    }).filter(Boolean).join('\n')
    return indentLines(`${checkbox}${body}`, `${marker} `)
  }).join('\n')
}

/**
 * Content-aware box-drawing Markdown table (`┌─┬─┐`, `│ cell │`, `├─┼─┤`, `└─┴─┘`)
 * modelled on Claude Code `MarkdownTable.tsx`:
 * 1. Measures each column's natural max width & minimum token width across header and cells.
 * 2. Shrinks to natural width when the whole table fits without wrapping (`sum(max) <= available`).
 * 3. Allocates surplus proportionally to `sqrt(max - min)` when wrapping is needed so compact
 *    columns (`状态`, IDs, counts) never waste space while prose columns maximize single-line room.
 * 4. Falls back to vertical labeled cards on ultra-narrow viewports.
 */
function renderTable(token: Tokens.Table, width: number): string {
  const headings = token.header.map(cell => inline(cell.tokens))
  const values = token.rows.map(row => row.map(cell => inline(cell.tokens)))
  const count = headings.length
  if (!count) return ''

  const borderOverhead = 3 * count + 1
  const available = width - borderOverhead

  const naturalMax = headings.map((heading, col) => {
    let maxW = Math.max(3, displayWidth(heading))
    for (const row of values) {
      const cell = row[col] ?? ''
      for (const line of cell.split('\n')) {
        maxW = Math.max(maxW, displayWidth(line))
      }
    }
    return maxW
  })

  const minCols = headings.map((heading, col) => {
    const headW = displayWidth(heading)
    let tokenMin = Math.min(12, Math.max(3, headW))
    for (const row of values) {
      const plain = stripAnsi(row[col] ?? '')
      for (const word of plain.split(/[\s/\\-]+/)) {
        if (!word) continue
        tokenMin = Math.max(tokenMin, Math.min(10, displayWidth(word)))
      }
    }
    return Math.min(naturalMax[col]!, tokenMin)
  })

  const minSum = minCols.reduce((sum, w) => sum + w, 0)
  if (available < minSum || width < 36) {
    const records = values.length ? values : [headings.map(() => '')]
    const divider = theme.muted(glyphs.rule.repeat(Math.max(4, Math.min(width, 28))))
    return records.map(row => headings.map((heading, column) => {
      const label = `${theme.heading(heading)}: `
      return wrapAnsi(label + (row[column] ?? ''), width).join('\n')
    }).join('\n')).join(`\n${divider}\n`)
  }

  const maxSum = naturalMax.reduce((sum, w) => sum + w, 0)
  let widths: number[]
  if (maxSum <= available) {
    widths = [...naturalMax]
  } else {
    widths = [...minCols]
    let remaining = available - minSum
    const weights = naturalMax.map((maxW, col) => Math.sqrt(Math.max(0, maxW - widths[col]!)))
    const weightSum = weights.reduce((sum, w) => sum + w, 0)
    if (weightSum > 0) {
      for (let col = 0; col < count; col++) {
        const extra = Math.min(
          naturalMax[col]! - widths[col]!,
          Math.floor((remaining * weights[col]!) / weightSum),
        )
        widths[col]! += extra
      }
      remaining = available - widths.reduce((sum, w) => sum + w, 0)
      while (remaining > 0) {
        let progressed = false
        for (let col = 0; col < count && remaining > 0; col++) {
          if (widths[col]! < naturalMax[col]!) {
            widths[col]!++
            remaining--
            progressed = true
          }
        }
        if (!progressed) break
      }
    }
  }

  const border = (left: string, mid: string, right: string) =>
    theme.muted(left + widths.map(w => glyphs.rule.repeat(w + 2)).join(mid) + right)

  const vBar = theme.muted('│')
  const formatRow = (row: string[]) => {
    const wrappedCells = headings.map((_, column) => wrapAnsi(row[column] ?? '', widths[column]!))
    const height = Math.max(1, ...wrappedCells.map(cell => cell.length))
    return Array.from({ length: height }, (_, lineIndex) => {
      const lineCells = headings.map((_, column) => ` ${padEndAnsi(wrappedCells[column]![lineIndex] ?? '', widths[column]!)} `)
      return vBar + lineCells.join(vBar) + vBar
    }).join('\n')
  }

  const lines = [
    border('┌', '┬', '┐'),
    formatRow(headings.map(heading => theme.heading(heading))),
    border('├', '┼', '┤'),
  ]
  values.forEach((row, index) => {
    lines.push(formatRow(row))
    if (index < values.length - 1) lines.push(border('├', '┼', '┤'))
  })
  lines.push(border('└', '┴', '┘'))
  return lines.join('\n')
}

function renderBlock(token: Token, depth: number, width: number): string {
  switch (token.type) {
    case 'heading': {
      const heading = token as Tokens.Heading
      const content = inline(heading.tokens)
      return heading.depth === 1 ? theme.headingMajor(content) : theme.heading(content)
    }
    case 'paragraph': return inline((token as Tokens.Paragraph).tokens)
    case 'text': return inline((token as Tokens.Text).tokens ?? [token])
    case 'code': {
      const code = token as Tokens.Code
      const rail = theme.muted(`  ${glyphs.quoteBar} `)
      const label = code.lang ? `${theme.muted(`  ${glyphs.quoteBar} ${code.lang}`)}\n` : ''
      const highlighted = highlightCodeBlock(code.text, code.lang)
      return label + highlighted.split('\n').map(line => rail + line).join('\n')
    }
    case 'blockquote':
      return (token as Tokens.Blockquote).tokens
        .map(child => renderBlock(child, depth, Math.max(1, width - 2)))
        .join('\n')
        .split('\n')
        .map(line => `${theme.muted(`${glyphs.quoteBar} `)}${theme.italic(line)}`)
        .join('\n')
    case 'list': return renderList(token as Tokens.List, depth, width)
    case 'table': return renderTable(token as Tokens.Table, width)
    case 'hr': return theme.muted(glyphs.rule.repeat(Math.max(4, Math.min(width, 32))))
    case 'html': return decode((token as Tokens.HTML).text).trimEnd()
    case 'space':
    case 'def': return ''
    default: return 'raw' in token ? String(token.raw).trimEnd() : ''
  }
}

export function renderMarkdown(source: string, options: { width?: number } = {}): string {
  const width = Math.max(1, Math.floor(options.width ?? 80))
  const cleanSource = sanitizeText(source)
  const tokens = new Lexer({ gfm: true }).lex(cleanSource)
  let output = '', previousType = '', between = ''
  for (const token of tokens) {
    const rendered = renderBlock(token, 0, width)
    if (!rendered) { between += token.raw; continue }
    if (output) output += markdownBlockSeparator(previousType, token.type, between)
    output += rendered
    previousType = token.type
    between = token.raw.match(/\n+$/)?.[0] ?? ''
  }
  return output.replace(/\n+$/, '')
}
