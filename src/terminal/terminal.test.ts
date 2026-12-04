import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { createFrame, displayWidth, NativeTerminalRenderer, TerminalSession, TranscriptViewportModel, truncateAnsi, wrapAnsi, sanitizeText } from './index.js'

class Output extends EventEmitter {
  columns = 16
  rows = 5
  isTTY = true
  writes: string[] = []
  accepting = true
  write(text: string) { this.writes.push(text); return this.accepting }
}
class Input extends EventEmitter {
  isRaw = false
  paused = true
  modes: boolean[] = []
  setRawMode(raw: boolean) { this.isRaw = raw; this.modes.push(raw) }
  resume() { this.paused = false }
  pause() { this.paused = true }
  isPaused() { return this.paused }
}
afterEach(() => vi.useRealTimers())

describe('safe display cells', () => {
  it('keeps combining characters, CJK, emoji and ZWJ graphemes intact', () => {
    expect(displayWidth('á中👩‍💻')).toBe(5)
    expect(wrapAnsi('á中👩‍💻', 3)).toEqual(['á中', '👩‍💻'])
    expect(truncateAnsi('á中👩‍💻', 4, '…')).toBe('á中…')
  })
  it('carries SGR over wraps and isolates every row', () => {
    const rows = wrapAnsi('\x1b[31m红色abc\x1b[0m', 4)
    expect(rows[0]).toBe('\x1b[31m红色\x1b[0m')
    expect(rows[1]).toBe('\x1b[31mabc\x1b[0m')
    expect(rows.map(displayWidth)).toEqual([4, 3])
    expect(truncateAnsi('\x1b[31m中文abc', 3)).toBe('\x1b[31m中\x1b[0m')
  })
  it('rejects cursor escapes and terminal commands from model text', () => {
    expect(truncateAnsi('safe\x1b[2J\x1b[5;9H\x1b]0;title\x07end\x07', 80)).toBe('safeend')
    expect(wrapAnsi('a\r\nb\tc', 3)).toEqual(['a', 'b  ', 'c'])
    expect(wrapAnsi('中', 1)).toEqual(['�'])
    expect(truncateAnsi('two\nlines', 80)).toBe('two')
    expect(sanitizeText('a\x1b[2J\t\x1b[31mb\x1b[0m\r\nc')).toBe('a  \x1b[31mb\x1b[0m\nc')
  })
  it('retains bounded effective style state across hundreds of repeated SGR updates', () => {
    const rows = wrapAnsi('\x1b[31m' + '\x1b[1m'.repeat(400) + 'abcdef', 3)
    expect(rows[1]).toBe('\x1b[31;1mdef\x1b[0m')
    expect(wrapAnsi('\x1b[1;38;2;255;0;128mabc\x1b[22mdef', 3)[1]).toBe('\x1b[38;2;255;0;128mdef\x1b[0m')
  })
  it('frames are bounded, immutable, and reserve the auto-wrap column', () => {
    const lines = ['123456', '中中中', '\x1b[2Jevil']
    const frame = createFrame({ columns: 5, rows: 2, lines, cursor: { row: 50, column: 50 } })
    lines[0] = 'mutated'
    expect(frame.lines).toEqual(['1234', '中中'])
    expect(frame.cursor).toEqual({ row: 1, column: 4, visible: true })
    expect(Object.isFrozen(frame) && Object.isFrozen(frame.lines) && Object.isFrozen(frame.cursor)).toBe(true)
    expect(createFrame({ columns: 1, rows: 1, lines: ['X'] }).lines).toEqual([''])
  })
  it('isolates validated OSC 8 hyperlinks across wraps and truncations while rejecting untrusted OSC', () => {
    const oscLink = '\x1b]8;;https://example.com/docs\x07abcdef\x1b]8;;\x07'
    expect(displayWidth(oscLink)).toBe(6)
    const wrapped = wrapAnsi(oscLink, 3)
    expect(wrapped).toEqual([
      '\x1b]8;;https://example.com/docs\x07abc\x1b]8;;\x07',
      '\x1b]8;;https://example.com/docs\x07def\x1b]8;;\x07',
    ])
    expect(truncateAnsi(oscLink, 4, '…')).toBe('\x1b]8;;https://example.com/docs\x07abc\x1b]8;;\x07…')
    expect(sanitizeText('\x1b]8;;https://evil.example\x07bad\x1b]8;;\x07')).toBe('bad')
  })
})

describe('retained frame patches and scheduling', () => {
  it('patches only changed rows and suppresses identical frames', () => {
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    const first = createFrame({ columns: 16, rows: 5, lines: ['header', 'long original', 'footer'] })
    renderer.render(first)
    expect(renderer.isPresented(first)).toBe(false)
    renderer.flush()
    expect(renderer.isPresented(first)).toBe(true)
    expect(output.writes).toHaveLength(1)
    renderer.render(first); renderer.flush()
    expect(output.writes).toHaveLength(1)
    renderer.render(createFrame({ columns: 16, rows: 5, lines: ['header', 'short', 'footer'] })); renderer.flush()
    expect(output.writes[1]).toContain('\x1b[2;1H\x1b[0m\x1b[2Kshort')
    expect(output.writes[1]).not.toContain('header')
    expect(output.writes[1]).not.toContain('footer')
    expect(output.writes[1]).not.toContain('\n')
    renderer.dispose()
  })
  it('coalesces rapid events into the latest frame at no more than 30fps', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    for (let index = 0; index < 100; index++) renderer.render(createFrame({ columns: 16, rows: 5, lines: [String(index)] }))
    vi.advanceTimersByTime(1)
    expect(output.writes).toHaveLength(1)
    expect(output.writes[0]).toContain('99')
    renderer.render(createFrame({ columns: 16, rows: 5, lines: ['next'] }))
    vi.advanceTimersByTime(30)
    expect(output.writes).toHaveLength(1)
    vi.advanceTimersByTime(4)
    expect(output.writes).toHaveLength(2)
    renderer.dispose()
  })
  it('holds one latest frame while stdout has backpressure', () => {
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    output.accepting = false
    const blockedFrame = createFrame({ columns: 16, rows: 5, lines: ['blocked'] })
    renderer.render(blockedFrame); renderer.flush()
    expect(renderer.isPresented(blockedFrame)).toBe(false)
    for (let index = 0; index < 500; index++) { renderer.render(createFrame({ columns: 16, rows: 5, lines: [String(index)] })); renderer.flush() }
    expect(output.writes).toHaveLength(1)
    output.accepting = true; output.emit('drain'); renderer.flush()
    expect(renderer.isPresented(blockedFrame)).toBe(false)
    expect(output.writes).toHaveLength(2)
    expect(output.writes[1]).toContain('499')
    renderer.dispose()
    expect(output.listenerCount('drain')).toBe(0)
  })
  it('bounds output even when a blocked writer has no drain API', () => {
    const writes: string[] = []
    const renderer = new NativeTerminalRenderer({ output: { write(text) { writes.push(text); return false } } })
    for (let index = 0; index < 100; index++) { renderer.render(createFrame({ columns: 10, rows: 4, lines: [String(index)] })); renderer.flush() }
    expect(writes).toHaveLength(1)
    renderer.dispose()
  })
  it('rebuilds a resized physical viewport and cancels pending draws when disposed', async () => {
    const require = createRequire(import.meta.url), { Terminal } = require('@xterm/headless')
    const terminal = new Terminal({ cols: 16, rows: 5, allowProposedApi: true })
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    await new Promise<void>(resolve => terminal.write('\x1b[?1049h', resolve))
    renderer.render(createFrame({ columns: 16, rows: 5, lines: ['old', 'old2', 'old3', 'old4', 'old5'] })); renderer.flush()
    await new Promise<void>(resolve => terminal.write(output.writes.at(-1)!, resolve))
    terminal.resize(8, 3)
    renderer.render(createFrame({ columns: 8, rows: 3, lines: ['new', '中中中中', 'tail'] })); renderer.flush()
    await new Promise<void>(resolve => terminal.write(output.writes.at(-1)!, resolve))
    expect(terminal.buffer.active.getLine(0).translateToString(true)).toBe('new')
    expect(terminal.buffer.active.getLine(1).translateToString(true)).toBe('中中中')
    expect(terminal.buffer.active.getLine(2).translateToString(true)).toBe('tail')
    const count = output.writes.length
    renderer.render(createFrame({ columns: 8, rows: 3, lines: ['disposed'] })); renderer.dispose(); renderer.flush()
    expect(output.writes).toHaveLength(count)
    terminal.dispose()
  })
  it('erases shortened wide text and respects the framebuffer in a terminal emulator', async () => {
    const require = createRequire(import.meta.url), { Terminal } = require('@xterm/headless')
    const terminal = new Terminal({ cols: 10, rows: 4, allowProposedApi: true })
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    const draw = async (lines: string[]) => {
      renderer.render(createFrame({ columns: 10, rows: 4, lines, cursor: { row: 3, column: 8 } })); renderer.flush()
      const patch = output.writes.at(-1)!
      await new Promise<void>(resolve => terminal.write(patch, resolve))
    }
    await draw(['标题中中', '\x1b[41m中文中文\x1b[0m', 'footer', 'last line'])
    await draw(['标题中中', '短', 'footer', 'done'])
    expect(terminal.buffer.active.getLine(1).translateToString(true)).toBe('短')
    expect(terminal.buffer.active.getLine(1).getCell(1).isBgDefault()).toBe(true)
    expect(terminal.buffer.active.getLine(2).translateToString(true)).toBe('footer')
    expect(terminal.buffer.active.getLine(3).translateToString(true)).toBe('done')
    expect(terminal.buffer.active.baseY).toBe(0)
    expect(terminal.buffer.active.cursorY).toBe(3)
    expect(terminal.buffer.active.cursorX).toBe(8)
    renderer.dispose(); terminal.dispose()
  })
  it('uses inline span diffing without full-line erase when only interior glimmer cells change', async () => {
    const require = createRequire(import.meta.url), { Terminal } = require('@xterm/headless')
    const terminal = new Terminal({ cols: 48, rows: 3, allowProposedApi: true })
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    output.columns = 48; output.rows = 3
    const first = ' ✻ \x1b[36m正在回复…\x1b[39m (2s · ↓ 128 tokens · esc 中断)'
    const second = ' ✻ 正在\x1b[96m回\x1b[39m\x1b[36m复…\x1b[39m (2s · ↓ 128 tokens · esc 中断)'
    renderer.render(createFrame({ columns: 48, rows: 3, lines: [first, 'stable row', 'status'] })); renderer.flush()
    await new Promise<void>(resolve => terminal.write(output.writes.at(-1)!, resolve))
    renderer.render(createFrame({ columns: 48, rows: 3, lines: [second, 'stable row', 'status'] })); renderer.flush()
    const spanPatch = output.writes.at(-1)!
    expect(spanPatch).not.toContain('\x1b[2K')
    expect(spanPatch).not.toContain('tokens')
    await new Promise<void>(resolve => terminal.write(spanPatch, resolve))
    expect(terminal.buffer.active.getLine(0).translateToString(true)).toBe(' ✻ 正在回复… (2s · ↓ 128 tokens · esc 中断)')
    renderer.dispose(); terminal.dispose()
  })
  it('docks the physical terminal cursor at the input caret even when hardware blink is hidden for CJK IME candidate windows', async () => {
    const require = createRequire(import.meta.url), { Terminal } = require('@xterm/headless')
    const terminal = new Terminal({ cols: 40, rows: 4, allowProposedApi: true })
    const output = new Output(), renderer = new NativeTerminalRenderer({ output })
    output.columns = 40; output.rows = 4
    renderer.render(createFrame({
      columns: 40,
      rows: 4,
      lines: ['header', 'body', '❯ 你好', 'status bar'],
      cursor: { row: 2, column: 6, visible: false },
    }))
    renderer.flush()
    await new Promise<void>(resolve => terminal.write(output.writes.at(-1)!, resolve))
    expect(terminal.buffer.active.cursorY).toBe(2)
    expect(terminal.buffer.active.cursorX).toBe(6)
    renderer.dispose(); terminal.dispose()
  })
})

describe('terminal ownership', () => {
  it('restores prior raw mode, paused input, screen, paste and cursor exactly once', () => {
    const input = new Input(), output = new Output(), received: string[] = [], resized: number[][] = []
    input.isRaw = true
    const session = new TerminalSession({ input, output, onInput: value => received.push(value), onResize: (cols, rows) => resized.push([cols, rows]), handleSignals: false })
    session.start(); session.start()
    const data = Buffer.from('中')
    input.emit('data', data.subarray(0, 1)); input.emit('data', data.subarray(1))
    input.emit('data', '\x1b[200~hello\x1b[201~')
    expect(received).toEqual(['中', '\x1b[200~hello\x1b[201~'])
    output.emit('resize'); expect(resized).toEqual([[16, 5]])
    session.stop(); session.stop()
    expect(input.isRaw).toBe(true); expect(input.paused).toBe(true)
    expect(input.listenerCount('data')).toBe(0); expect(output.listenerCount('resize')).toBe(0)
    expect(output.writes).toHaveLength(2)
    expect(output.writes[1]).toContain('\x1b[?2004l\x1b[?25h\x1b[?1049l')
  })
  it('restores raw input after output fails during startup', () => {
    const input = new Input(), output = new Output()
    output.write = () => { throw new Error('closed output') }
    const session = new TerminalSession({ input, output, onInput() {}, handleSignals: false })
    expect(() => session.start()).toThrow('closed output')
    expect(input.isRaw).toBe(false)
    expect(input.paused).toBe(true)
    expect(input.listenerCount('data')).toBe(0)
  })
  it('tracks mouse only when requested and cleans signal handlers on hangup', () => {
    const input = new Input(), output = new Output(), interrupted = vi.fn(), resumed = vi.fn()
    const previousHangup = process.listenerCount('SIGHUP'), previousContinue = process.listenerCount('SIGCONT')
    const session = new TerminalSession({ input, output, onInput() {}, mouseTracking: true, onInterrupt: interrupted, onResume: resumed })
    session.start()
    expect(output.writes[0]).toContain('\x1b[?1000h\x1b[?1002h\x1b[?1006h')
    process.emit('SIGCONT', 'SIGCONT'); expect(resumed).toHaveBeenCalledTimes(1)
    process.emit('SIGHUP', 'SIGHUP'); expect(interrupted).toHaveBeenCalledWith('SIGHUP')
    expect(output.writes.at(-1)).toContain('\x1b[?1000l\x1b[?1002l\x1b[?1006l')
    expect(input.isRaw).toBe(false)
    expect(process.listenerCount('SIGHUP')).toBe(previousHangup)
    expect(process.listenerCount('SIGCONT')).toBe(previousContinue)
  })
  it('suspends and restores raw mode, alternate screen, mouse and paste protocols around external editor', async () => {
    const input = new Input(), output = new Output(), resumed = vi.fn()
    const session = new TerminalSession({ input, output, onInput() {}, mouseTracking: true, onResume: resumed, handleSignals: false })
    session.start()
    let rawInside = true
    const result = await session.suspendAround(async () => {
      rawInside = input.isRaw
      return 'edited prompt'
    })
    expect(result).toBe('edited prompt')
    expect(rawInside).toBe(false)
    expect(input.isRaw).toBe(true)
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(output.writes.some(w => w.includes('\x1b[?1049l'))).toBe(true)
    expect(output.writes.at(-1)).toContain('\x1b[?1049h')
    session.stop()
  })
})

describe('semantic reading anchors', () => {
  it('follows the tail until the user reads older content, then preserves its key', () => {
    const model = new TranscriptViewportModel(3)
    model.setRows(Array.from({ length: 10 }, (_, index) => ({ key: String(index) })))
    expect(model.offset).toBe(7)
    model.scroll(-4); expect(model.range).toMatchObject({ start: 3, end: 6, following: false })
    model.setRows([{ key: 'inserted', height: 5 }, ...Array.from({ length: 11 }, (_, index) => ({ key: String(index) }))])
    expect(model.offset).toBe(8)
    expect(model.range).toMatchObject({ start: 4, end: 7, following: false })
    model.resize(4); expect(model.offset).toBe(8)
    model.scroll(100); expect(model.following).toBe(true)
    model.setRows([{ key: 'new', height: 30 }]); expect(model.offset).toBe(26)
  })
  it('preserves an anchor offset inside a wrapped block and clamps removed anchors', () => {
    const model = new TranscriptViewportModel(3)
    model.setRows([{ key: 'a', height: 10 }, { key: 'b', height: 10 }]); model.scroll(-13)
    expect(model.range).toMatchObject({ start: 0, offset: 4 })
    model.setRows([{ key: 'first', height: 5 }, { key: 'a', height: 12 }, { key: 'b', height: 10 }])
    expect(model.offset).toBe(9)
    model.setRows([{ key: 'remaining', height: 2 }]); expect(model.offset).toBe(0)
    expect(model.following).toBe(false)
    model.followTail(); expect(model.following).toBe(true)
  })
  it('keeps a large reading window stable across repeated geometry and incremental appends', () => {
    const rows = Array.from({ length: 50_000 }, (_, index) => ({ key: `history-${index}`, height: index % 5 + 1 }))
    const model = new TranscriptViewportModel(20)
    model.setRows(rows); model.scroll(-9000)
    const reading = model.range, offset = model.offset
    for (let index = 0; index < 20; index++) model.setRows(rows)
    expect(model.range).toEqual(reading)
    model.setRows([...rows, { key: 'new-output', height: 100 }])
    expect(model.offset).toBe(offset); expect(model.range.start).toBe(reading.start); expect(model.following).toBe(false)
    model.followTail(); const end = model.offset
    model.setRows([...rows, { key: 'new-output', height: 100 }, { key: 'next-output', height: 7 }])
    expect(model.offset).toBe(end + 7)
    // Input records are snapshots: mutating a caller-owned row only takes
    // effect in a later update, where rows before the anchor rebase it.
    model.scroll(-500)
    const beforeResize = model.offset
    rows[0]!.height = 6
    expect(model.offset).toBe(beforeResize)
    model.setRows([...rows, { key: 'new-output', height: 100 }, { key: 'next-output', height: 7 }])
    expect(model.offset).toBe(beforeResize + 5)
  })
})
