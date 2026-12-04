/** The `@` word under the cursor: it starts the input or follows whitespace and has no whitespace yet. */
export interface MentionToken {
  start: number
  end: number
  query: string
}

export function mentionAt(value: string, cursor: number): MentionToken | null {
  const before = value.slice(0, cursor)
  const match = /(?:^|\s)@([^\s@"]*)$/.exec(before)
  if (!match) return null
  const start = cursor - match[1]!.length - 1
  const rest = /^[^\s]*/.exec(value.slice(cursor))![0]
  return { start, end: cursor + rest.length, query: match[1]! }
}

export function insertMention(value: string, token: MentionToken, path: string): { value: string; cursor: number } {
  const mention = /\s/.test(path) ? `@"${path}" ` : `@${path} `
  const after = value.slice(token.end).replace(/^ /, '')
  return { value: value.slice(0, token.start) + mention + after, cursor: token.start + mention.length }
}

/** Subsequence match; contiguous runs, basename hits and shorter paths rank first. */
export function rankFiles(files: readonly string[], query: string, limit = 50): string[] {
  const needle = query.toLowerCase()
  if (!needle) return [...files].sort((left, right) => depth(left) - depth(right) || left.length - right.length || left.localeCompare(right)).slice(0, limit)
  const scored: Array<{ path: string; score: number }> = []
  for (const path of files) {
    const score = matchScore(path, needle)
    if (score !== null) scored.push({ path, score })
  }
  return scored.sort((left, right) => right.score - left.score || left.path.length - right.path.length || left.path.localeCompare(right.path))
    .slice(0, limit).map(item => item.path)
}

function depth(path: string): number {
  return path.split('/').length
}

function matchScore(path: string, needle: string): number | null {
  const haystack = path.toLowerCase()
  const nameStart = haystack.lastIndexOf('/') + 1
  const direct = haystack.indexOf(needle, nameStart)
  if (direct >= 0) return 1000 - (direct - nameStart) - path.length / 100
  const anywhere = haystack.indexOf(needle)
  if (anywhere >= 0) return 500 - path.length / 100
  let score = 0
  let position = 0
  let previous = -2
  for (const character of needle) {
    const found = haystack.indexOf(character, position)
    if (found < 0) return null
    score += found === previous + 1 ? 5 : 1
    if (found >= nameStart) score += 2
    previous = found
    position = found + 1
  }
  return score - path.length / 100
}
