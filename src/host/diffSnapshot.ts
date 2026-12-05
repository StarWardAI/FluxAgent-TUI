import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

export interface DiffSnapshotLine {
  readonly kind: 'add' | 'remove' | 'context' | 'gap'
  readonly text: string
  readonly line?: number
}

export interface WorkspaceDiffFile {
  readonly path: string
  readonly status: 'M' | 'A' | 'D' | 'R' | '?'
  readonly added: number
  readonly removed: number
  readonly lines: readonly DiffSnapshotLine[]
}

export interface WorkspaceDiffSnapshot {
  readonly gitAvailable: boolean
  readonly branch?: string
  readonly files: readonly WorkspaceDiffFile[]
  readonly totalAdded: number
  readonly totalRemoved: number
}

/** Parses `git diff --no-color --unified=2` + `git status --porcelain=v1` into structured preview files. */
export function parseWorkspaceGitDiff(
  porcelainOutput: string,
  unifiedDiffOutput: string,
  workspacePath: string,
  branch?: string,
): WorkspaceDiffSnapshot {
  const statusMap = new Map<string, WorkspaceDiffFile['status']>()
  const untrackedPaths: string[] = []

  for (const rawLine of porcelainOutput.split('\n')) {
    if (rawLine.length < 4) continue
    const xy = rawLine.slice(0, 2)
    let filePath = rawLine.slice(3).trim()
    const arrow = filePath.indexOf(' -> ')
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim()
    filePath = filePath.replace(/^"(.*)"$/, '$1')
    if (!filePath) continue
    if (xy === '??') {
      statusMap.set(filePath, '?')
      untrackedPaths.push(filePath)
    } else if (xy.includes('D')) statusMap.set(filePath, 'D')
    else if (xy.includes('A')) statusMap.set(filePath, 'A')
    else if (xy.includes('R')) statusMap.set(filePath, 'R')
    else statusMap.set(filePath, 'M')
  }

  const files: WorkspaceDiffFile[] = []
  const chunks = unifiedDiffOutput.split(/^diff --git /m).slice(1)

  for (const chunk of chunks) {
    const rawLines = chunk.split('\n')
    const header = rawLines[0] ?? ''
    const pathMatch = /^a\/(.+?) b\/(.+)$/.exec(header.trim())
    const path = (pathMatch?.[2] ?? header.trim()).replace(/^"(.*)"$/, '$1')
    if (!path) continue

    const previewLines: DiffSnapshotLine[] = []
    let added = 0
    let removed = 0
    let oldLine = 1
    let newLine = 1
    let seenHunk = false

    for (let i = 1; i < rawLines.length; i++) {
      const line = rawLines[i]!
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunkMatch) {
        if (seenHunk && previewLines.at(-1)?.kind !== 'gap') previewLines.push({ kind: 'gap', text: '' })
        seenHunk = true
        oldLine = Number(hunkMatch[1])
        newLine = Number(hunkMatch[2])
        continue
      }
      if (!seenHunk) continue
      if (line.startsWith('\\ No newline')) continue
      if (line.startsWith('+')) {
        added++
        if (previewLines.length < 240) previewLines.push({ kind: 'add', text: line.slice(1), line: newLine })
        newLine++
      } else if (line.startsWith('-')) {
        removed++
        if (previewLines.length < 240) previewLines.push({ kind: 'remove', text: line.slice(1), line: oldLine })
        oldLine++
      } else if (line.startsWith(' ')) {
        if (previewLines.length < 240) previewLines.push({ kind: 'context', text: line.slice(1), line: newLine })
        oldLine++
        newLine++
      }
    }

    const status = statusMap.get(path) ?? (removed === 0 && oldLine === 1 ? 'A' : added === 0 && newLine === 1 ? 'D' : 'M')
    files.push({ path, status, added, removed, lines: previewLines })
  }

  // Include untracked small text files (capped at first 15 untracked files, <= 32KB each)
  const existingPaths = new Set(files.map(f => f.path))
  for (const untracked of untrackedPaths.slice(0, 15)) {
    if (existingPaths.has(untracked)) continue
    try {
      const abs = resolve(workspacePath, untracked)
      const stat = statSync(abs)
      if (!stat.isFile() || stat.size > 32 * 1024) {
        files.push({ path: untracked, status: '?', added: 0, removed: 0, lines: [] })
        continue
      }
      const content = readFileSync(abs, 'utf8')
      if (content.includes('\x00')) {
        files.push({ path: untracked, status: '?', added: 0, removed: 0, lines: [] })
        continue
      }
      const raw = content.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
      const lines: DiffSnapshotLine[] = raw.slice(0, 80).map((text, idx) => ({
        kind: 'add',
        text,
        line: idx + 1,
      }))
      files.push({ path: untracked, status: '?', added: raw.length, removed: 0, lines })
    } catch {
      continue
    }
  }

  const totalAdded = files.reduce((sum, item) => sum + item.added, 0)
  const totalRemoved = files.reduce((sum, item) => sum + item.removed, 0)
  return {
    gitAvailable: true,
    ...(branch ? { branch } : {}),
    files,
    totalAdded,
    totalRemoved,
  }
}
