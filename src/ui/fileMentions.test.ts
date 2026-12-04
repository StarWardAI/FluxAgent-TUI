import { describe, expect, it } from 'vitest'
import { fileMentions } from '../host/terminalHost'
import { insertMention, mentionAt, rankFiles } from './fileMentions'

describe('file mentions', () => {
  it('finds the @ word under the cursor only at a word start', () => {
    expect(mentionAt('look at @src/ma', 15)).toEqual({ start: 8, end: 15, query: 'src/ma' })
    expect(mentionAt('@', 1)).toEqual({ start: 0, end: 1, query: '' })
    expect(mentionAt('mail me@example.com', 19)).toBeNull()
    expect(mentionAt('@done ', 6)).toBeNull()
    expect(mentionAt('edit @src/main.ts now', 9)).toEqual({ start: 5, end: 17, query: 'src' })
  })

  it('replaces the whole word and quotes paths with spaces', () => {
    const token = mentionAt('see @ma please', 7)!
    expect(insertMention('see @ma please', token, 'src/main.ts')).toEqual({ value: 'see @src/main.ts please', cursor: 17 })
    expect(insertMention('@d', mentionAt('@d', 2)!, 'docs/My Notes.md')).toEqual({ value: '@"docs/My Notes.md" ', cursor: 20 })
  })

  it('ranks basename hits, then path substrings, then subsequences', () => {
    const files = ['src/ui/terminalApp.ts', 'docs/app-notes.md', 'src/app.ts', 'apps/tui/package.json', 'README.md']
    expect(rankFiles(files, 'app')[0]).toBe('src/app.ts')
    expect(rankFiles(files, 'termapp')).toEqual(['src/ui/terminalApp.ts'])
    expect(rankFiles(files, 'zzz')).toEqual([])
    expect(rankFiles(files, '', 2)).toEqual(['README.md', 'src/app.ts'])
  })

  it('parses plain and quoted mentions from a prompt', () => {
    expect(fileMentions('compare @a.ts with @"b c.md" but not x@y.z')).toEqual(['a.ts', 'b c.md'])
  })
})
