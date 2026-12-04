import { homedir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Lexer } from 'marked'
import chalk from 'chalk'
import stripAnsi from 'strip-ansi'
import type { ToolCall, ToolResult } from '@fluxos/contracts/agentTypes'
import { getLocale, setLocale, type Locale } from '../i18n.js'
import { displayWidth } from '../terminal/index.js'
import { createTranscriptPresentation, renderTranscript } from './screenPresentation.js'
import { renderMarkdown } from './markdown.js'
import { shimmerLabel, spinnerFrames } from './motion.js'
import { glyphs } from './theme.js'
import { classifyExplorationCall, formatDisplayPath } from './toolPresentation.js'
import { createTranscript, type Block } from './transcript.js'

const tool: ToolCall = { id: 'a', name: 'run_command', arguments: { command: 'printf hello' } }
const result: ToolResult = {
  toolCallId: 'a',
  name: tool.name,
  output: 'hello',
  isError: false,
  data: {
    kind: 'command',
    command: 'printf hello',
    stdout: 'hello',
    stderr: '',
    process: { state: 'exited', exitCode: 0 },
    expectedExitCodes: [0],
  },
}

const text = (rows: ReturnType<typeof renderTranscript>) => rows.map(row => stripAnsi(row.text)).join('\n')
const transcript = (blocks: Block[]) => ({ ...createTranscript(), blocks })

describe('rebuilt transcript typography, tables, diffs & animations', () => {
  let savedLocale: Locale
  beforeEach(() => {
    savedLocale = getLocale()
    setLocale('zh-CN')
  })
  afterEach(() => {
    setLocale(savedLocale)
  })

  it('places 1 blank row only at semantic boundaries and aligns user/assistant/tool rails', () => {
    const rows = renderTranscript(transcript([
      { id: 'empty', kind: 'assistant', text: '', continuation: false },
      { id: 'u', kind: 'user', text: 'hello' },
      { id: 'a', kind: 'assistant', text: 'first', continuation: false },
      { id: 'b', kind: 'assistant', text: 'continued', continuation: true },
      { id: 't1', kind: 'tool', call: tool, status: 'running' },
      { id: 't2', kind: 'tool', call: { ...tool, id: 'b' }, status: 'completed', result: { ...result, output: '', data: undefined } },
      { id: 'c', kind: 'assistant', text: 'final', continuation: false },
    ]), { width: 80, previewLines: 0 })
    expect(rows[0]?.blockId).toBe('u')
    expect(rows.filter(row => row.kind === 'gap').map(row => row.id)).toEqual(['gap:u:a', 'gap:b:t1', 'gap:t2:c'])
    expect(stripAnsi(rows[0]!.text).trimEnd()).toBe('❯ hello')
    expect(text(rows)).toContain(`${glyphs.bullet} first\n  continued`)
  })

  it('uses the 5-column `  ⎿  ` connector, 3-line preview fold, and omits `(ctrl+o)` spam', () => {
    const fourLines = { ...result, output: 'l1\nl2\nl3\nl4', data: undefined }
    const r4 = renderTranscript(transcript([{ id: 't4', kind: 'tool', call: tool, result: fourLines, status: 'completed' }]), { width: 80 })
    expect(stripAnsi(r4[1]!.text)).toBe('  ⎿  l1')
    expect(stripAnsi(r4[2]!.text)).toBe('     l2')
    expect(stripAnsi(r4[4]!.text)).toBe('     l4')
    expect(r4).toHaveLength(5) // Header + all 4 lines without wasting row 4 on "... +1 line"

    const sixLines = { ...result, output: 'l1\nl2\nl3\nl4\nl5\nl6', data: undefined }
    const r6 = renderTranscript(transcript([{ id: 't6', kind: 'tool', call: tool, result: sixLines, status: 'completed' }]), { width: 80 })
    expect(r6).toHaveLength(5) // Header + 3 lines + clean `… +3 行`
    expect(stripAnsi(r6[4]!.text)).toBe('     … +3 行')
    expect(stripAnsi(r6[4]!.text)).not.toMatch(/ctrl\+o/i)

    const focused = renderTranscript(transcript([{ id: 't6', kind: 'tool', call: tool, result: sixLines, status: 'completed' }]), {
      width: 80,
      selectedBlockId: 't6',
    })
    expect(stripAnsi(focused[0]!.text)).toContain('Ctrl+O')
  })

  it('renders box-drawing tables on wide viewports and clean vertical records on narrow viewports', () => {
    const md = '| 文件 | 状态 | 说明 |\n|---|---|---|\n| src/ui/terminalApp.ts | 完成 | 宽屏方框与窄屏卡片自适应 |\n'
    const wide = stripAnsi(renderMarkdown(md, { width: 90 }))
    expect(wide).toContain('┌')
    expect(wide).toContain('│ 文件')
    expect(wide).toContain('├')
    expect(wide).toContain('└')

    const narrow = stripAnsi(renderMarkdown(md, { width: 32 }))
    expect(narrow).not.toContain('┌')
    expect(narrow).toContain('文件:')
    expect(narrow).toContain('状态: 完成')
  })

  it('renders code blocks with `▎` gutter rail and preserves source indent across wraps', () => {
    const source = '```ts\n  const x = "0123456789abcdefghijklmnopqrstuvwxyz";\n```'
    const rows = renderTranscript(transcript([{ id: 'code', kind: 'assistant', text: source, continuation: false }]), { width: 28 })
    const codeRows = rows.filter(row => stripAnsi(row.text).includes('▎') && !stripAnsi(row.text).endsWith('ts'))
    expect(codeRows.length).toBeGreaterThan(1)
    expect(codeRows.every(row => stripAnsi(row.text).includes('▎   '))).toBe(true)
  })

  it('highlights inline word-level diff changes and seamless user prompt surfaces in truecolor', () => {
    const previousLevel = chalk.level
    const previousTermProgram = process.env.TERM_PROGRAM
    chalk.level = 3
    process.env.TERM_PROGRAM = 'Ghostty'
    try {
      const editCall: ToolCall = { id: 'e1', name: 'edit_file', arguments: { path: 'a.ts' } }
      const editRes: ToolResult = {
        toolCallId: 'e1',
        name: 'edit_file',
        output: 'Updated',
        isError: false,
        changeSummary: {
          path: 'a.ts',
          operation: 'edit',
          addedLines: 1,
          removedLines: 1,
          before: 'const enabled = false;\n',
          after: 'const enabled = true;\n',
        },
      }
      const rows = renderTranscript(transcript([
        { id: 'u1', kind: 'user', text: 'flip flag' },
        { id: 'tool:e1', kind: 'tool', call: editCall, result: editRes, status: 'completed' },
      ]), { width: 70 })
      // User prompt row carries 24-bit surface background.
      expect(rows[0]!.text).toContain('\x1b[48;2;')
      // Diff rows carry both row background and word-highlight background.
      const diffJoined = rows.slice(2).map(r => r.text).join('\n')
      expect(diffJoined).toContain('false')
      expect(diffJoined).toContain('true')
      expect(diffJoined).toContain('\x1b[48;2;')
    } finally {
      chalk.level = previousLevel
      if (previousTermProgram === undefined) delete process.env.TERM_PROGRAM
      else process.env.TERM_PROGRAM = previousTermProgram
    }
  })

  it('drives 12-frame ping-pong starburst and directional glimmer sweep', () => {
    const frames = spinnerFrames({ TERM: 'xterm-256color' })
    expect(frames).toHaveLength(12)
    expect(frames[0]).toBe('·')
    expect(frames[11]).toBe('·')

    const previousLevel = chalk.level
    const previousTermProgram = process.env.TERM_PROGRAM
    chalk.level = 3
    process.env.TERM_PROGRAM = 'Ghostty'
    try {
      const frameA = shimmerLabel('Thinking…', 'thinking', 0)
      const frameB = shimmerLabel('Thinking…', 'thinking', 440)
      expect(stripAnsi(frameA)).toBe('Thinking…')
      expect(frameA).not.toBe(frameB)
    } finally {
      chalk.level = previousLevel
      if (previousTermProgram === undefined) delete process.env.TERM_PROGRAM
      else process.env.TERM_PROGRAM = previousTermProgram
    }
  })

  it('retains WeakMap cache across 650+ blocks during animation ticks', () => {
    const surface = createTranscriptPresentation()
    const blocks: Block[] = Array.from({ length: 650 }, (_, index) => ({
      id: `history-${index}`,
      kind: 'assistant',
      text: `History **${index}**.`,
      continuation: false,
    }))
    blocks.push({ id: 'tool:a', kind: 'tool', call: tool, status: 'running' })
    const state = transcript(blocks)
    const lex = vi.spyOn(Lexer.prototype, 'lex')
    try {
      surface.render(state, { width: 80, spinnerFrame: 0 })
      const count = lex.mock.calls.length
      surface.render(state, { width: 80, spinnerFrame: 15 })
      expect(lex.mock.calls.length).toBe(count)
    } finally {
      lex.mockRestore()
    }
  })

  it('rolls up read-only exploration (including read-only shell commands) into quiet indented telemetry and animates live hint while active', () => {
    const readA: ToolCall = { id: 'r1', name: 'read_file', arguments: { path: 'src/alpha.ts' } }
    const readB: ToolCall = { id: 'r2', name: 'read_file', arguments: { path: 'src/beta.ts' } }
    const searchC: ToolCall = { id: 's1', name: 'search_content', arguments: { pattern: 'renderTable' } }
    const listD: ToolCall = { id: 'l1', name: 'list_directory', arguments: { path: 'src' } }
    const rgCmd: ToolCall = { id: 'rg1', name: 'run_command', arguments: { command: 'rg -n renderTable src' } }
    expect(classifyExplorationCall(rgCmd)).toBe('search')
    expect(classifyExplorationCall({ id: 'mut', name: 'run_command', arguments: { command: 'npm test' } })).toBeNull()

    const blocks: Block[] = [
      { id: 'u-exp', kind: 'user', text: '进入工作区并检索' },
      { id: 'th-1', kind: 'thinking', text: '先读 alpha', durationMs: 1000 },
      { id: 'tool:r1', kind: 'tool', call: readA, result: { toolCallId: 'r1', name: 'read_file', output: 'a\nb\n', isError: false }, status: 'completed' },
      { id: 'th-2', kind: 'thinking', text: '再读 beta 并搜索', durationMs: 2000 },
      { id: 'tool:r2', kind: 'tool', call: readB, result: { toolCallId: 'r2', name: 'read_file', output: 'c\n', isError: false }, status: 'completed' },
      { id: 'tool:s1', kind: 'tool', call: searchC, result: { toolCallId: 's1', name: 'search_content', output: 'm1\nm2\n', isError: false }, status: 'completed' },
      { id: 'th-3', kind: 'thinking', text: '再列目录', durationMs: 1000 },
      { id: 'tool:l1', kind: 'tool', call: listD, result: { toolCallId: 'l1', name: 'list_directory', output: 'alpha.ts\n', isError: false }, status: 'completed' },
    ]
    const active = renderTranscript(transcript(blocks), { width: 110, runBusy: true })
    // Monotonic 1-row active exploration: user + gap + thinking + gap + 1-row exploration = 5 rows (zero 2->1 bounce!)
    expect(active).toHaveLength(5)
    expect(stripAnsi(active[4]!.text)).toContain('正在探索 · 读取 2 个文件，搜索 1 处，列出 1 个目录 · src')

    const collapsed = renderTranscript(transcript(blocks), { width: 110 })
    // User row + gap + consolidated thinking row + gap + settled exploration row = 5 rows!
    expect(collapsed).toHaveLength(5)
    expect(stripAnsi(collapsed[2]!.text)).toContain('已思考 4s')
    expect(collapsed[3]!.kind).toBe('gap')
    expect(stripAnsi(collapsed[4]!.text)).toBe(`${glyphs.bullet} 已探索 · 读取 2 个文件，搜索 1 处，列出 1 个目录`)
    expect(collapsed[4]!.toggleable).toBe(true)

    const expanded = renderTranscript(transcript(blocks), { width: 110, expanded: new Set(['tool:r1']) })
    expect(expanded.map(r => stripAnsi(r.text)).join('\n')).toContain('读取 src/alpha.ts · 2 行')
    expect(expanded.map(r => stripAnsi(r.text)).join('\n')).toContain('搜索 "renderTable" · 2 处匹配')
  })

  it('keeps 1 blank row between thinking, assistant prose, and settled exploration so they never glue together', () => {
    const listCall: ToolCall = { id: 'ld1', name: 'list_directory', arguments: { path: '.' } }
    const listRes: ToolResult = {
      toolCallId: 'ld1',
      name: 'list_directory',
      output: 'a\nb\n',
      isError: false,
      retrieval: { operation: 'list_directory', scope: '.', resources: [], total: 100, totalIsExact: false, truncated: true },
    }
    const deniedCall: ToolCall = {
      id: 'dn1',
      name: 'run_command',
      arguments: { command: 'find . -name "*fluxagent*"', display_title: '查找 fluxagent 目录' },
    }
    const deniedRes: ToolResult = {
      toolCallId: 'dn1',
      name: 'run_command',
      output: 'Error: Blocked by permission policy.',
      isError: true,
      errorKind: 'permission',
    }
    const editA: ToolCall = { id: 'ed1', name: 'edit_file', arguments: { path: '/ws/demo/src/a.ts' } }
    const editARes: ToolResult = {
      toolCallId: 'ed1',
      name: 'edit_file',
      output: 'Updated',
      isError: false,
      changeSummary: { path: '/ws/demo/src/a.ts', operation: 'edit', addedLines: 1, removedLines: 1, before: 'a = 1\n', after: 'a = 2\n' },
    }
    const editB: ToolCall = { id: 'ed2', name: 'edit_file', arguments: { path: '/ws/demo/src/b.ts' } }
    const editBRes: ToolResult = {
      toolCallId: 'ed2',
      name: 'edit_file',
      output: 'Updated',
      isError: false,
      changeSummary: { path: '/ws/demo/src/b.ts', operation: 'edit', addedLines: 1, removedLines: 0, before: '', after: 'export {}\n', createdNewFile: true },
    }
    expect(formatDisplayPath('/ws/demo/src/a.ts', '/ws/demo')).toBe('src/a.ts')

    const rows = renderTranscript(transcript([
      { id: 'th-live', kind: 'thinking', text: '正在分析目录权限\n准备改用文件检索', active: true, startedAt: 1_000 },
      { id: 'as-1', kind: 'assistant', text: '我先查看当前工作区里是否有 fluxagent 目录。', continuation: false },
      { id: 'tool:ld1', kind: 'tool', call: listCall, result: listRes, status: 'completed' },
      { id: 'tool:dn1', kind: 'tool', call: deniedCall, result: deniedRes, status: 'failed' },
      { id: 'tool:ed1', kind: 'tool', call: editA, result: editARes, status: 'completed' },
      { id: 'tool:ed2', kind: 'tool', call: editB, result: editBRes, status: 'completed' },
    ]), { width: 100, now: 3_000, workspacePath: '/ws/demo' })
    const plain = rows.map(row => stripAnsi(row.text).trimEnd()).join('\n')
    // Thinking (1 calm row even while streaming!), assistant prose, and exploration are separated by 1 blank row each
    expect(plain).toContain(
      `∴ 思考中… 2s · 准备改用文件检索\n\n${glyphs.bullet} 我先查看当前工作区里是否有 fluxagent 目录。\n\n${glyphs.bullet} 已列出 . · 100+ 项`,
    )
    // Denied command uses actual shell command, never `执行 查找 fluxagent 目录`
    expect(plain).toContain('执行 find . -name "*fluxagent*"  · 已拒绝')
    expect(plain).not.toContain('执行 查找 fluxagent 目录')
    // Edit cards show structured `⎿ 新增/删除` summary + un-notched diff + 1 blank row between cards
    expect(plain).toContain('编辑 src/a.ts\n  ⎿  新增 1 行，删除 1 行\n        1 - a = 1\n        1 + a = 2\n\n')
    expect(plain).toContain('编辑 src/b.ts\n  ⎿  已写入 1 行')
  })

  it('applies lexical syntax coloring in code blocks and OSC 8 file links on supported terminals', () => {
    const previousLevel = chalk.level
    const previousTermProgram = process.env.TERM_PROGRAM
    const previousHyperlink = process.env.FORCE_HYPERLINK
    chalk.level = 3
    process.env.TERM_PROGRAM = 'Ghostty'
    process.env.FORCE_HYPERLINK = '1'
    try {
      const codeMd = renderMarkdown('```ts\n// comment\nexport const count: number = 42;\n```', { width: 80 })
      expect(stripAnsi(codeMd)).toContain('export const count: number = 42;')
      // Distinct syntax foreground SGR sequences applied to comment, keyword, type, and number
      expect(codeMd).toContain('\x1b[38;2;')
      expect(codeMd).toContain('\x1b[3m')

      const readCall: ToolCall = { id: 'f1', name: 'read_file', arguments: { path: '/workspace/demo/src/index.ts' } }
      const readRes: ToolResult = { toolCallId: 'f1', name: 'read_file', output: 'line1\n', isError: false }
      const rows = renderTranscript(
        transcript([{ id: 'tool:f1', kind: 'tool', call: readCall, result: readRes, status: 'completed' }]),
        { width: 80, workspacePath: '/workspace/demo' },
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]!.text).toContain('\x1b]8;;file:///workspace/demo/src/index.ts\x07')
      expect(stripAnsi(rows[0]!.text)).toBe(`${glyphs.bullet} 已读取 src/index.ts · 1 行`)
    } finally {
      chalk.level = previousLevel
      if (previousTermProgram === undefined) delete process.env.TERM_PROGRAM
      else process.env.TERM_PROGRAM = previousTermProgram
      if (previousHyperlink === undefined) delete process.env.FORCE_HYPERLINK
      else process.env.FORCE_HYPERLINK = previousHyperlink
    }
  })

  it('compresses compound shell pipelines, inline Python inspections, benign grep exit-1, and active mid-loop thinking without popping', () => {
    const sedDeep: ToolCall = {
      id: 'sed-1',
      name: 'run_command',
      arguments: {
        command: "sed -n '1,160p' /Applications/FluxAgent.app/Contents/Resources/app.asar.unpacked/node_modules/@fluxos/tools/dist/permissions.js",
      },
    }
    const pipeGrep: ToolCall = {
      id: 'pipe-1',
      name: 'run_command',
      arguments: {
        command: "ls -1d */ 2>/dev/null | grep -iE 'approv|audit|permission|审批' | head -30",
      },
    }
    const homePosix = homedir().replace(/\\/g, '/')
    const pyInspect: ToolCall = {
      id: 'py-1',
      name: 'run_command',
      arguments: {
        command: `python3 - <<'EOF'\nimport json\np='${homePosix}/.fluxagent/config.json'\nd=json.load(open(p,encoding='utf-8'))\nprint(list(d.keys()))\nEOF`,
      },
    }
    const badRegexProbe: ToolCall = {
      id: 'grep-err',
      name: 'run_command',
      arguments: {
        command: "grep -o '.\\{0,400\\}审批策略' /Applications/FluxAgent.app/Contents/Resources/renderer/assets/index.js",
      },
    }
    const benignGrepMiss: ToolCall = {
      id: 'grep-miss',
      name: 'run_command',
      arguments: {
        command: "ls -la ~/Library/FluxAgent 2>/dev/null | head -20; grep -rl 'approvalPolicy' ~/Library/FluxAgent 2>/dev/null",
      },
    }
    const findTimeout: ToolCall = {
      id: 'find-1',
      name: 'run_command',
      arguments: {
        command: "cd ~/.fluxagent && timeout 20 find . -name '*settings*' -not -path './conversations/*' 2>/dev/null | head -20",
      },
    }
    const pyWriteMutate: ToolCall = {
      id: 'py-mut',
      name: 'run_command',
      arguments: {
        command: "python3 - <<'EOF'\nopen('/tmp/out.json', 'w').write('{}')\nEOF",
      },
    }

    expect(classifyExplorationCall(sedDeep)).toBe('read')
    expect(classifyExplorationCall(pipeGrep)).toBe('search')
    expect(classifyExplorationCall(pyInspect)).toBe('read')
    expect(classifyExplorationCall(benignGrepMiss)).toBe('search')
    expect(classifyExplorationCall(findTimeout)).toBe('search')
    expect(classifyExplorationCall(pyWriteMutate)).toBeNull()

    const cmdData = (command: string, stdout: string, stderr = '', exitCode = 0) => ({
      kind: 'command' as const,
      command,
      stdout,
      stderr,
      process: { state: 'exited' as const, exitCode },
      expectedExitCodes: [0],
    })

    // Single `sed -n` exploration shortens deep paths and strips `sed -n '1,160p'` noise
    const singleSed = renderTranscript(transcript([{
      id: 'tool:sed-1',
      kind: 'tool',
      call: sedDeep,
      status: 'completed',
      result: {
        toolCallId: 'sed-1',
        name: 'run_command',
        output: 'a\nb\n',
        isError: false,
        data: cmdData(String(sedDeep.arguments.command), 'a\nb\n'),
      },
    }]), { width: 120 })
    expect(singleSed).toHaveLength(1)
    expect(stripAnsi(singleSed[0]!.text)).toBe(`${glyphs.bullet} 已读取 /Applications/…/dist/permissions.js · 2 行`)

    // Active mid-loop follower thinking (`th-mid` active=true) NEVER shatters the active exploration group!
    const loopBlocks: Block[] = [
      { id: 'u-loop', kind: 'user', text: '我自己' },
      { id: 'th-lead', kind: 'thinking', text: '先检查配置目录', durationMs: 2_000 },
      { id: 'as-lead', kind: 'assistant', text: '明白了，我去查一下配置实际存放在哪。', continuation: false },
      {
        id: 'tool:sed-1',
        kind: 'tool',
        call: sedDeep,
        status: 'completed',
        result: {
          toolCallId: 'sed-1',
          name: 'run_command',
          output: 'line1\n',
          isError: false,
          data: cmdData(String(sedDeep.arguments.command), 'line1\n'),
        },
      },
      { id: 'th-mid', kind: 'thinking', text: '正在规划下一步正则检索', active: true, startedAt: 4_000 },
      {
        id: 'tool:pipe-1',
        kind: 'tool',
        call: pipeGrep,
        status: 'completed',
        result: {
          toolCallId: 'pipe-1',
          name: 'run_command',
          output: 'Downloads/\n',
          isError: false,
          data: cmdData(String(pipeGrep.arguments.command), 'Downloads/\n'),
        },
      },
      {
        id: 'tool:grep-err',
        kind: 'tool',
        call: badRegexProbe,
        status: 'failed',
        result: {
          toolCallId: 'grep-err',
          name: 'run_command',
          output: 'grep: maximum repetition exceeds 255',
          isError: true,
          data: cmdData(String(badRegexProbe.arguments.command), '', 'grep: maximum repetition exceeds 255\n', 2),
        },
      },
      {
        id: 'tool:py-1',
        kind: 'tool',
        call: pyInspect,
        status: 'completed',
        result: {
          toolCallId: 'py-1',
          name: 'run_command',
          output: "['provider', 'model']\n",
          isError: false,
          data: cmdData(String(pyInspect.arguments.command), "['provider', 'model']\n"),
        },
      },
      {
        id: 'tool:grep-miss',
        kind: 'tool',
        call: benignGrepMiss,
        status: 'failed',
        result: {
          toolCallId: 'grep-miss',
          name: 'run_command',
          output: 'total 488\n',
          isError: false,
          data: cmdData(String(benignGrepMiss.arguments.command), 'total 488\n', '', 1),
        },
      },
      {
        id: 'tool:find-1',
        kind: 'tool',
        call: findTimeout,
        status: 'completed',
        result: {
          toolCallId: 'find-1',
          name: 'run_command',
          output: `Process exited with code 0\nlog: ${homedir().replace(/\\/g, '/')}/.fluxagent/runtime_shell_123.jsonl`,
          isError: false,
          data: cmdData(String(findTimeout.arguments.command), ''),
        },
      },
    ]

    // Mid-segment active thinking streams on the bottom active group row and NEVER inflates `th-lead` above `as-lead`!
    const midThinkingRows = renderTranscript(transcript(loopBlocks.slice(0, 5)), { width: 140, runBusy: true, now: 6_000 })
    const midThinkingPlain = text(midThinkingRows)
    expect(midThinkingPlain).toContain('∴ 已思考 2s')
    expect(midThinkingPlain).toContain('正在读取 /Applications/…/dist/permissions.js · 思考：正在规划下一步正则检索')

    const liveRows = renderTranscript(transcript(loopBlocks), { width: 140, runBusy: true, now: 6_000 })
    const livePlain = text(liveRows)
    // Chronological segment isolation: `th-lead` stays `2s` (never merges post-prose thoughts into a Franken-timer!), and the entire 6-tool loop is 1 calm row!
    expect(livePlain).toContain('∴ 已思考 2s')
    expect(livePlain).not.toContain('思考中…')
    expect(livePlain).toContain('正在探索 · 读取 2 个文件，搜索 4 处 · *settings*')
    expect(livePlain).not.toContain('runtime_shell_')
    expect(livePlain).not.toContain('标准输出')

    // Settled state collapses all 6 commands into 1 single quiet line!
    const settledBlocks: Block[] = [
      ...loopBlocks.map(b => (b.id === 'th-mid' && b.kind === 'thinking' ? { ...b, active: false, durationMs: 2_000 } : b)),
      { id: 'as-final', kind: 'assistant', text: '查到了，三处可调。', continuation: false },
    ]
    const settledRows = renderTranscript(transcript(settledBlocks), { width: 140 })
    const settledPlain = text(settledRows)
    expect(settledPlain).toContain(`${glyphs.bullet} 已探索 · 读取 2 个文件，搜索 4 处\n\n${glyphs.bullet} 查到了，三处可调。`)
    expect(settledPlain).not.toContain('· 失败')

    // Ctrl+O expansion reveals compact per-step targets + `✗` on the transient regex error probe (and benign grep exit-1 stays clean!)
    const expandedRows = renderTranscript(transcript(settledBlocks), { width: 140, expanded: new Set(['tool:sed-1']) })
    const expandedPlain = text(expandedRows)
    expect(expandedPlain).toContain('读取 /Applications/…/dist/permissions.js · 1 行')
    expect(expandedPlain).toContain(`${glyphs.cross} grep: maximum repetition exceeds 255`)
    expect(expandedPlain).toContain('读取 python3 · ~/.fluxagent/config.json · 1 行')
    expect(expandedPlain).toContain('搜索 "approvalPolicy" · 1 行')
  })

  it('keeps standalone shell headers single-line without rainbow clutter, strips internal receipts, caps wide output, and rolls up >=3 command streaks', () => {
    const mutatingPy: ToolCall = {
      id: 'mut-py',
      name: 'run_command',
      arguments: {
        command: "python3 - <<'EOF'\nimport pathlib\npathlib.Path('out.txt').write_text('done')\nprint('A'.repeat if False else 'x' * 160)\nEOF",
      },
    }
    const wideOut = 'k'.repeat(160)
    const standaloneRows = renderTranscript(transcript([{
      id: 'tool:mut-py',
      kind: 'tool',
      call: mutatingPy,
      status: 'completed',
      result: {
        toolCallId: 'mut-py',
        name: 'run_command',
        output: wideOut,
        isError: false,
        data: {
          kind: 'command',
          command: String(mutatingPy.arguments.command),
          stdout: wideOut,
          stderr: 'warn-line',
          process: { state: 'exited', exitCode: 0 },
          expectedExitCodes: [0],
        },
      },
    }]), { width: 200 })

    const plain = text(standaloneRows)
    // Header shows ONLY line 1 + `· 5 行脚本`, never flattening the heredoc body onto row 1!
    expect(stripAnsi(standaloneRows[0]!.text)).toBe(`${glyphs.bullet} 执行 python3 - <<'EOF'  · 5 行脚本`)
    // Zero `标准输出:` / `标准错误:` noise, and 160-char wide line is single-line capped (<= 115 cols total) instead of wrapping!
    expect(plain).not.toContain('标准输出')
    expect(plain).not.toContain('标准错误')
    expect(standaloneRows).toHaveLength(3) // Header + 1 clipped stdout line + 1 stderr line
    expect(displayWidth(standaloneRows[1]!.text)).toBeLessThanOrEqual(115)
    expect(standaloneRows[0]!.toggleable).toBe(true)

    // Empty stdout/stderr with internal `Process exited with code 0\nlog: ...runtime_shell_*.jsonl` stays 1 clean header row!
    const silentCmd: ToolCall = { id: 'silent-1', name: 'run_command', arguments: { command: 'mkdir -p build/tmp' } }
    const silentRows = renderTranscript(transcript([{
      id: 'tool:silent-1',
      kind: 'tool',
      call: silentCmd,
      status: 'completed',
      result: {
        toolCallId: 'silent-1',
        name: 'run_command',
        output: `Process exited with code 0\nlog: ${homedir().replace(/\\/g, '/')}/.fluxagent/runtime_shell_abc.jsonl`,
        isError: false,
        data: { kind: 'command', command: 'mkdir -p build/tmp', stdout: '', stderr: '', process: { state: 'exited', exitCode: 0 }, expectedExitCodes: [0] },
      },
    }]), { width: 120 })
    expect(silentRows).toHaveLength(1)
    expect(stripAnsi(silentRows[0]!.text)).toBe(`${glyphs.bullet} 执行 mkdir -p build/tmp`)

    // >= 2 consecutive non-exploration commands roll up immediately on step 2 (zero step-3 implosion!) and stay 1 row through settlement!
    const cmdStreak: Block[] = ['step-1', 'step-2', 'step-3'].map(name => ({
      id: `tool:${name}`,
      kind: 'tool' as const,
      call: { id: name, name: 'run_command', arguments: { command: `echo ${name}` } },
      status: 'completed' as const,
      result: {
        toolCallId: name,
        name: 'run_command',
        output: `${name}\nl2\nl3\nl4\n`,
        isError: false,
        data: { kind: 'command' as const, command: `echo ${name}`, stdout: `${name}\nl2\nl3\nl4\n`, stderr: '', process: { state: 'exited' as const, exitCode: 0 }, expectedExitCodes: [0] },
      },
    }))
    const liveTwoCmds = renderTranscript(transcript(cmdStreak.slice(0, 2)), { width: 120, runBusy: true })
    expect(liveTwoCmds).toHaveLength(1)
    expect(stripAnsi(liveTwoCmds[0]!.text)).toContain('正在执行 · 运行 2 条命令')
    const settledTwoCmds = renderTranscript(transcript(cmdStreak.slice(0, 2)), { width: 120 })
    expect(settledTwoCmds).toHaveLength(1)
    expect(stripAnsi(settledTwoCmds[0]!.text)).toBe(`${glyphs.bullet} 已执行 · 运行 2 条命令`)
    const streakRows = renderTranscript(transcript(cmdStreak), { width: 120 })
    expect(streakRows).toHaveLength(1)
    expect(stripAnsi(streakRows[0]!.text)).toBe(`${glyphs.bullet} 已执行 · 运行 3 条命令`)
  })
})
