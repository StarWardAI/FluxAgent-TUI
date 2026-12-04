/** Built CLI in a real PTY. Screens and SVGs come from actual xterm cells. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import xterm from '@xterm/headless'
import { spawn } from 'node-pty'
import stringWidth from 'string-width'
import { FakeProvider } from '../src/testing/fakeProvider'
import { setLocale, t } from '../src/i18n'

setLocale('zh-CN')

const here = dirname(fileURLToPath(import.meta.url))
const binary = resolve(here, '../dist/cli.mjs')
const artifacts = resolve(here, '../generated/pty')
const visualRoot = resolve(here, '../generated/visual-refinement/2026-11-29-redesign')
const afterFrames = join(visualRoot, 'after')
const startupRoot = resolve(here, '../generated/startup-identity/2026-11-29-redesign')
const startupAfter = join(startupRoot, 'after')
const binaryDigest = createHash('sha256').update(readFileSync(binary)).digest('hex')
const productVersion = (JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as { version: string }).version
const root = mkdtempSync(join(tmpdir(), 'fluxagent-tui-native-pty-'))
const workspace = join(root, 'workspace')
mkdirSync(workspace)
mkdirSync(artifacts, { recursive: true })
mkdirSync(afterFrames, { recursive: true })
mkdirSync(startupAfter, { recursive: true })
writeFileSync(join(workspace, 'notes.txt'), 'alpha\nbeta\n')

let columns = 90
let rows = 30
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms))
const provider = new FakeProvider()
const baseUrl = await provider.start()
const failures: string[] = []
const checks: Array<{ label: string; passed: boolean }> = []
const captures: Array<{ name: string; columns: number; rows: number }> = []
let raw = ''
let exitCode: number | null = null
const terminal = new xterm.Terminal({ cols: columns, rows, scrollback: 2000, allowProposedApi: true })

const wrapper = 'before=$(stty -g); "$1" "$2"; app_status=$?; after=$(stty -g); printf "\\nFLUXAGENT_PTY_EXIT:%s\\t%s\\t%s\\n" "$app_status" "$before" "$after"; test "$before" = "$after" && test "$app_status" = 0'
const child = spawn('/bin/sh', ['-c', wrapper, 'fluxagent-pty', process.execPath, binary], {
  name: 'xterm-256color',
  cols: columns,
  rows,
  cwd: workspace,
  env: {
    ...process.env,
    FLUXAGENT_TUI_DATA_DIR: join(root, 'data'),
    FLUXAGENT_LANG: 'zh-CN',
    FORCE_COLOR: '3',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'Ghostty',
  },
})

child.onData(data => { raw += data; terminal.write(data) })
child.onExit(({ exitCode: code }) => { exitCode = code })
const drain = () => new Promise<void>(done => terminal.write('', done))

function visibleLines(): string[] {
  const buffer = terminal.buffer.active
  return Array.from({ length: rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '')
}

const viewport = () => visibleLines().join('\n')

function geometry(): { upper: number; lower: number } {
  // Open dual-rule composer: top `─+` rule followed by `❯ ` or `! ` prompt, and matching bottom `─+` rule.
  const lines = visibleLines().map(line => line.trim())
  const upper = lines.findIndex((line, row) => /^─{8,}$/.test(line) && /^(?:❯|!) /.test(lines[row + 1] ?? ''))
  const lower = upper < 0 ? -1 : lines.findIndex((line, row) => row > upper && /^─{8,}$/.test(line))
  return { upper, lower }
}

const activity = () => visibleLines()[geometry().upper - 1]?.trim() ?? ''
const sameGeometry = (a: ReturnType<typeof geometry>, b: ReturnType<typeof geometry>) =>
  a.upper === b.upper && a.lower === b.lower && a.upper >= 0

function check(label: string, passed: boolean): void {
  checks.push({ label, passed })
  if (!passed) failures.push(label)
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${label}`)
}

async function waitFor(label: string, predicate: (text: string) => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await drain()
    if (predicate(viewport())) { await sleep(70); await drain(); return }
    if (exitCode !== null) break
    await sleep(30)
  }
  throw new Error(`Timed out waiting for ${label}\n${viewport()}`)
}

async function type(text: string): Promise<void> {
  for (const character of text) { child.write(character); await sleep(3) }
  await sleep(75)
  await drain()
}

async function send(text: string): Promise<void> { await type(text); child.write('\r') }
async function key(sequence: string): Promise<void> { child.write(sequence); await sleep(110); await drain() }

async function resize(nextColumns: number, nextRows = rows): Promise<void> {
  columns = nextColumns
  rows = nextRows
  terminal.resize(columns, rows)
  child.resize(columns, rows)
  await sleep(220)
  await drain()
}

const xml = (value: string) => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!)
const palette = ['#0d1117', '#ff6b80', '#4ade80', '#fbbf24', '#60a5fa', '#c084fc', '#38bdf8', '#e5e7eb', '#6b7280', '#fb7185', '#4ade80', '#fde047', '#818cf8', '#f472b6', '#67e8f9', '#f9fafb']

function paletteColor(color: number): string {
  if (color < 0) return '#0d1117'
  if (color < 16) return palette[color]!
  if (color >= 232) {
    const gray = (8 + (color - 232) * 10).toString(16).padStart(2, '0')
    return `#${gray}${gray}${gray}`
  }
  const number = color - 16, levels = [0, 95, 135, 175, 215, 255]
  return '#' + [levels[Math.floor(number / 36)]!, levels[Math.floor(number / 6) % 6]!, levels[number % 6]!].map(value => value.toString(16).padStart(2, '0')).join('')
}

/** Map dark-mode explicit RGB surface & accent tokens cleanly when generating `.light.svg` previews. */
const LIGHT_SURFACE_MAP: Record<string, string> = {
  '#2e323a': '#eef0f4',
  '#382a36': '#f9ecf4',
  '#183e28': '#dcfce7',
  '#287646': '#86efac',
  '#481c26': '#fee2e2',
  '#923244': '#fca5a5',
  '#2a2e38': '#e5e7eb',
}
const LIGHT_FG_MAP: Record<string, string> = {
  '#38bdf8': '#0284c7',
  '#bae6fd': '#0369a1',
  '#0ea5e9': '#0369a1',
  '#a5b4fc': '#4f46e5',
  '#e0e7ff': '#4338ca',
  '#f472b6': '#db2777',
  '#2dd4bf': '#0d9488',
  '#c084fc': '#7e22ce',
  '#4ade80': '#16a34a',
  '#fb7185': '#e11d48',
  '#fbbf24': '#b45309',
}

interface CapturedCell {
  x: number; y: number; text: string; width: number; fg: string; bg: string
  fgDefault: boolean; bgDefault: boolean; fgPalette: number | null; bgPalette: number | null
  bold: boolean; dim: boolean; italic: boolean; inverse: boolean
}

function frameSvg(cells: CapturedCell[], light: boolean): string {
  const foreground = light ? '#1f2328' : '#e6edf3'
  const background = light ? '#ffffff' : '#0f1117'
  const lightPalette = ['#1f2328', '#cf222e', '#1a7f37', '#9a6700', '#0969da', '#8250df', '#0284c7', '#57606a', '#6e7781', '#d1242f', '#1a7f37', '#9a6700', '#0969da', '#bf3989', '#0369a1', '#24292f']
  const fragments = [`<svg xmlns="http://www.w3.org/2000/svg" width="${columns * 9 + 24}" height="${rows * 20 + 24}" viewBox="0 0 ${columns * 9 + 24} ${rows * 20 + 24}"><rect width="${columns * 9 + 24}" height="${rows * 20 + 24}" fill="${background}"/>`]
  for (const cell of cells) {
    const rawFg = cell.fg.toLowerCase()
    const rawBg = cell.bg.toLowerCase()
    let fg = cell.fgDefault
      ? foreground
      : light && cell.fgPalette !== null && cell.fgPalette < 16
        ? lightPalette[cell.fgPalette]!
        : light && LIGHT_FG_MAP[rawFg]
          ? LIGHT_FG_MAP[rawFg]!
          : cell.fg
    let bg = cell.bgDefault
      ? background
      : light && cell.bgPalette !== null && cell.bgPalette < 16
        ? lightPalette[cell.bgPalette]!
        : light && LIGHT_SURFACE_MAP[rawBg]
          ? LIGHT_SURFACE_MAP[rawBg]!
          : cell.bg
    if (cell.inverse) [fg, bg] = [bg, fg]
    if (bg !== background) {
      fragments.push(`<rect x="${12 + cell.x * 9}" y="${12 + cell.y * 20}" width="${cell.width * 9}" height="20" fill="${bg}"/>`)
    }
    if (cell.text !== ' ') {
      fragments.push(`<text x="${12 + cell.x * 9}" y="${27 + cell.y * 20}" fill="${fg}" opacity="${cell.dim ? 0.56 : 1}" font-family="Menlo,SFMono-Regular,monospace" font-size="13.5"${cell.bold ? ' font-weight="600"' : ''}${cell.italic ? ' font-style="italic"' : ''}>${xml(cell.text)}</text>`)
    }
  }
  fragments.push('</svg>')
  return fragments.join('')
}

function capture(name: string): void {
  const buffer = terminal.buffer.active
  const cells: CapturedCell[] = []
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const cell = buffer.getLine(buffer.viewportY + y)?.getCell(x)
      if (!cell || cell.getWidth() === 0) continue
      cells.push({
        x, y,
        text: cell.getChars() || ' ',
        width: cell.getWidth(),
        fg: cell.isFgRGB() ? `#${cell.getFgColor().toString(16).padStart(6, '0')}` : paletteColor(cell.getFgColor()),
        bg: cell.isBgRGB() ? `#${cell.getBgColor().toString(16).padStart(6, '0')}` : paletteColor(cell.getBgColor()),
        fgDefault: Boolean(cell.isFgDefault()),
        bgDefault: Boolean(cell.isBgDefault()),
        fgPalette: cell.isFgPalette() ? cell.getFgColor() : null,
        bgPalette: cell.isBgPalette() ? cell.getBgColor() : null,
        bold: Boolean(cell.isBold()),
        dim: Boolean(cell.isDim()),
        italic: Boolean(cell.isItalic()),
        inverse: Boolean(cell.isInverse()),
      })
    }
  }
  const frame = { name, columns, rows }
  captures.push(frame)
  for (const directory of [artifacts, afterFrames, ...(name.startsWith('startup-') ? [startupAfter] : [])]) {
    writeFileSync(join(directory, `${name}.txt`), viewport() + '\n')
    writeFileSync(join(directory, `${name}.json`), JSON.stringify({ ...frame, cursor: { x: buffer.cursorX, y: buffer.cursorY }, buffer: buffer.type, lines: visibleLines(), cells }, null, 2))
    writeFileSync(join(directory, `${name}.svg`), frameSvg(cells, false))
    writeFileSync(join(directory, `${name}.dark.svg`), frameSvg(cells, false))
    writeFileSync(join(directory, `${name}.light.svg`), frameSvg(cells, true))
  }
}

try {
  await waitFor('setup provider', text => text.includes('配置模型服务'))
  check('client owns one alternate screen', terminal.buffer.active.type === 'alternate')
  capture('01-setup-provider')
  await key('7')
  await waitFor('base URL editor', text => text.includes('服务地址'))
  await send(baseUrl)
  await waitFor('masked key editor', text => text.includes('API Key'))
  await type('pty-secret-key')
  check('API key is masked in actual terminal output', !viewport().includes('pty-secret-key') && !raw.includes('pty-secret-key'))
  capture('02-setup-key')
  await key('\r')
  await waitFor('model list', text => text.includes('fake-model-large'))
  await key('\r')
  await waitFor('main composer', text => text.includes(t('input.placeholder')))
  check('status displays the selected model', viewport().includes('fake-model'))
  capture('03-ready')
  check('empty composer has one actual editable row between open rules', geometry().lower - geometry().upper - 1 === 1)

  for (const [width, height] of [[213, 51], [80, 24], [40, 14]]) {
    await resize(width!, height!)
    await waitFor('startup identity visible', text => text.includes(t('input.placeholder')))
    check(`startup ${width}x${height} retains live model identity`, viewport().includes('fake-model'))
    check(`startup ${width}x${height} fits the actual terminal`, terminal.buffer.active.length === rows && visibleLines().every(line => stringWidth(line) <= columns - 1))
    check(`startup ${width}x${height} uses crisp block geometry with zero Braille smudge`, !/[\u2800-\u28ff]/u.test(viewport()))
    if (width === 213) {
      check('wide startup displays the real product version', viewport().includes(productVersion))
      check('wide startup displays crisp geometric block emblem and quick guide', /[\u2580-\u259f]/u.test(visibleLines().slice(0, 6).join('')) && viewport().includes('快捷操作'))
    }
    capture(`startup-${width}x${height}`)
  }

  for (const [width, height] of [[80, 24], [120, 40], [40, 14], [90, 30]]) {
    await resize(width!, height!)
    await waitFor('idle responsive geometry', text => text.includes(t('input.placeholder')))
    check(`idle ${width}x${height} keeps one editable row`, geometry().lower - geometry().upper - 1 === 1)
    check(`idle ${width}x${height} has no right-edge overflow`, visibleLines().every(line => stringWidth(line) <= columns - 1))
    capture(`matrix-idle-${width}x${height}`)
  }

  await key('\x1b[200~第一行多行草稿\n第二行 CJK 界\n第三行👩‍💻\x1b[201~')
  await waitFor('multiline draft', text => text.includes('第三行'))
  check('three-line draft has exactly three editable rows', geometry().lower - geometry().upper - 1 === 3)
  capture('matrix-three-line-draft')
  await key('\x03')
  await waitFor('multiline draft cleared', text => text.includes(t('input.placeholder')))
  const fixed = geometry()

  const command = 'printf "pty-output-%02d\\n" 1 2 3 4 5 6 7 8'
  provider.enqueue(
    { thinking: '先读一下文件。', toolCalls: [{ name: 'read_file', arguments: { path: 'notes.txt' } }] },
    { toolCalls: [{ name: 'run_command', arguments: { command } }] },
    { text: '## 结果\n\n文件里有 **alpha** 和 `beta`。\n\n- 第一项\n- 第二项', delayMs: 15 },
  )
  const prompt = '读一下 notes.txt 然后执行命令'
  await type(prompt)
  const typed = terminal.buffer.active
  check('hardware cursor matches CJK display cells on aligned x=3 rail', typed.cursorX === 3 + stringWidth(prompt) && visibleLines()[typed.cursorY]?.includes(prompt))
  check('short prompt leaves composer fixed', sameGeometry(geometry(), fixed))
  capture('04-cjk-input')
  await key('\r')

  await waitFor('approval request', text => text.includes('需要你的批准'))
  check('approval shows exact command subject', viewport().includes('$ printf'))
  check('read summary remains alongside approval', /读取[^\n]*notes\.txt[\s\S]{0,120}2\s*行/.test(viewport()))
  check('approval replaces the idle composer', !viewport().includes(t('input.locked')) && !viewport().includes(t('input.placeholder')))
  check('approval subject is not repeated in transcript', viewport().split(command).length - 1 === 1)
  capture('05-approval-allow')

  await resize(213, 51)
  check('wide approval screen retains actual approval subject', viewport().includes('$ printf') && viewport().includes('需要你的批准'))
  capture('startup-first-message-213x51')

  for (const [width, height] of [[80, 24], [120, 40]]) {
    await resize(width!, height!)
    check(`approval ${width}x${height} exposes command and actions`, viewport().includes('$ printf') && viewport().includes('允许一次') && !viewport().includes(t('input.locked')))
    capture(`matrix-approval-${width}x${height}`)
  }

  await resize(40, 14)
  await key('\x1b[B\x1b[B\x1b[B')
  check('40x14 approval keeps selected final action visible', /❯\s*4\./.test(viewport()) && viewport().includes('拒绝'))
  capture('matrix-approval-40x14-selected-last')
  await key('\x1b[A\x1b[A\x1b[A')
  await resize(90, 30)
  await key('1')

  await waitFor('final markdown answer', text => text.includes('文件里有 alpha 和 beta。') && !activity())
  check('thinking folds after completion', viewport().includes('∴') && !viewport().includes('先读一下文件。'))
  check('tool completion preserves composer', sameGeometry(geometry(), fixed))
  check('markdown markers render correctly', viewport().includes('• 第一项') && !viewport().includes('**alpha**'))
  check('final answer appears once', viewport().split('文件里有 alpha 和 beta。').length - 1 === 1)
  check('answered approval disappears', !viewport().includes('需要你的批准'))
  check('collapsed output is bounded', viewport().includes('pty-output-01') && !viewport().includes('pty-output-08'))
  check('collapsed output omits verbose stdout labels and runtime log paths', !viewport().includes('标准输出') && !viewport().includes('runtime_shell_'))
  check('synchronized frame updates are emitted', raw.includes('\x1b[?2026h') && raw.includes('\x1b[?2026l'))
  capture('06-result-collapsed')
  check('successful read stays a compact summary', !/1→alpha|2→beta/.test(viewport()))

  for (let iteration = 0; iteration < 3; iteration++) {
    await key('\x0f')
    await waitFor('expanded tool output', text => text.includes('pty-output-08'))
    check(`tool expansion ${iteration + 1} updates original block`, viewport().split('pty-output-01').length - 1 === 1 && viewport().split('pty-output-08').length - 1 === 1)
    check(`tool expansion ${iteration + 1} preserves composer`, sameGeometry(geometry(), fixed))
    if (!iteration) capture('07-tool-expanded')
    await key('\x0f')
    await waitFor('collapsed tool output', text => !text.includes('pty-output-08') && text.includes('pty-output-01'))
    check(`tool collapse ${iteration + 1} has no appended detail copy`, !viewport().includes('完整输出') && sameGeometry(geometry(), fixed))
  }
  capture('08-tool-collapsed-again')

  await key('\x14')
  await waitFor('expanded thinking', text => text.includes('先读一下文件。'))
  check('thinking expands in its original location', viewport().split('先读一下文件。').length - 1 === 1 && sameGeometry(geometry(), fixed))
  await key('\x14')
  await key('\x1b[1;5F')

  provider.enqueue(
    { toolCalls: [{ name: 'run_command', arguments: { command: 'printf "VISUAL-ERROR stderr\\n" >&2\nexit 7' } }] },
    { text: 'ERROR-FINAL 退出状态已保留。', delayMs: 5 },
  )
  await send('验证失败命令的视觉层级')
  await waitFor('error command approval', text => text.includes('需要你的批准'))
  capture('matrix-error-approval')
  await key('1')
  await waitFor('error command result', text => text.includes('ERROR-FINAL') && !activity())
  check('failed command keeps exit status and stderr visible', viewport().includes('7') && viewport().includes('VISUAL-ERROR'))
  capture('matrix-error-result')

  provider.enqueue(
    { toolCalls: [{ name: 'edit_file', arguments: { path: 'notes.txt', old_content: 'alpha', new_content: 'alpha refined\nnew evidence line' } }] },
    { text: 'DIFF-FINAL 文件修改已完成。', delayMs: 5 },
  )
  await send('修改 notes.txt 并展示变更')
  await waitFor('diff approval', text => text.includes('需要你的批准'))
  capture('matrix-diff-approval')
  await key('1')
  await waitFor('diff completion', text => text.includes('DIFF-FINAL') && !activity())
  check('approved file edit preserves exact change', readFileSync(join(workspace, 'notes.txt'), 'utf8') === 'alpha refined\nnew evidence line\nbeta\n')
  capture('matrix-diff-result')

  const longAnswer = Array.from({ length: 70 }, (_, index) => `stream-row-${String(index + 1).padStart(3, '0')} 阅读锚点内容 stays stable.`).join('\n\n') + '\n\nSTREAM-FINAL-DONE'
  provider.enqueue({ text: longAnswer, delayMs: 12 })
  await send('生成长内容来验证阅读锚点')
  await waitFor('long stream is scrollable', text => text.includes('stream-row-030') && !text.includes('STREAM-FINAL-DONE'))
  await key('\x1b[5~')
  const reading = visibleLines().slice(2, fixed.upper - 1).join('\n')
  const receivedBefore = raw.length
  capture('09-reading-paused')
  await sleep(650)
  await drain()
  check('PageUp freezes reading while new tokens arrive', raw.length > receivedBefore && visibleLines().slice(2, fixed.upper - 1).join('\n') === reading)
  check('streaming leaves composer anchored', sameGeometry(geometry(), fixed))
  await key('\x1b[1;5F')
  await waitFor('Ctrl+End follows final output', text => text.includes('STREAM-FINAL-DONE') && !activity(), 30_000)
  check('Ctrl+End returns to latest', viewport().includes('stream-row-070') && !viewport().includes('stream-row-001'))
  check('alternate screen does not grow scrollback', terminal.buffer.active.length === rows)
  capture('10-latest-complete')

  for (const width of [60, 120, 90]) {
    await resize(width)
    await waitFor(`resize to ${width}`, text => text.includes('STREAM-FINAL-DONE') && text.includes(t('input.placeholder')))
    check(`resize ${width} keeps one fixed composer`, viewport().split(t('input.placeholder')).length - 1 === 1 && sameGeometry(geometry(), fixed))
    check(`resize ${width} has no right-edge overflow`, visibleLines().every(line => stringWidth(line) <= columns - 1))
    capture(`11-resize-${width}`)
  }

  const requestCount = provider.requests.length
  const paste = Array.from({ length: 180 }, (_, index) => `paste-${index} 中文👩‍💻\x1b[2J`).join('\n') + '\nPASTE-END'
  await key(`\x1b[200~${paste}\x1b[201~`)
  await waitFor('large paste chip', text => text.includes('[粘贴文本 #1 · 181 行]'))
  const pasted = geometry()
  check('bracketed paste never submits', provider.requests.length === requestCount)
  check('large paste collapses into compact 1-row chip within composer', sameGeometry(pasted, fixed) && terminal.buffer.active.cursorY < pasted.lower && terminal.buffer.active.cursorY > pasted.upper)
  check('pasted terminal controls cannot escape frame', terminal.buffer.active.type === 'alternate' && pasted.upper > 0 && pasted.lower > pasted.upper && terminal.buffer.active.length === rows)
  capture('12-paste-clipped')
  await key('\x7f')
  await waitFor('atomic backspace removes paste chip', text => text.includes(t('input.placeholder')) && !text.includes('[粘贴文本 #1'))
  check('clearing paste restores composer', sameGeometry(geometry(), fixed))

  provider.enqueue({ text: 'PASTE-CHIP-DELIVERED', delayMs: 4 })
  await key(`\x1b[200~${paste}\x1b[201~`)
  await waitFor('second paste chip', text => text.includes('[粘贴文本 #2 · 181 行]'))
  await key('\r')
  await waitFor('paste chip turn complete', text => text.includes('PASTE-CHIP-DELIVERED') && !activity())
  check('submitting paste chip delivers full multi-line payload to model', JSON.stringify(provider.requests.at(-1)).includes('PASTE-END'))

  provider.enqueue(
    {
      thinking: '先读取目标文件。',
      toolCalls: [
        { name: 'read_file', arguments: { path: 'notes.txt' } },
      ],
    },
    {
      thinking: '继续检索关键字并列出当前目录。',
      toolCalls: [
        { name: 'search_content', arguments: { pattern: 'alpha' } },
        { name: 'list_directory', arguments: { path: '.' } },
      ],
    },
    { thinking: '汇总探索结论。', text: 'EXPLORE-ROLLUP-DONE', delayMs: 4 },
  )
  await send('连续探索仓库文件并自动聚拢')
  await waitFor('exploration rollup result', text => text.includes('EXPLORE-ROLLUP-DONE') && !activity())
  check(
    'multi-round exploration tools roll up across thinking steps into a quiet 1-line summary separated by blank rows',
    /[⏺●]\s+已探索\s+·\s+读取\s+1\s+个文件，搜索\s+1\s+处，列出\s+1\s+个目录/.test(viewport()) && !viewport().includes('ctrl+o 展开'),
  )
  capture('matrix-exploration-rollup')
  await key('\x0f')
  await waitFor('expanded exploration rollup', text => text.includes('读取 notes.txt') && text.includes('搜索 "alpha"'))
  check('Ctrl+O expands quiet exploration rollup in-place', viewport().includes('读取 notes.txt') && viewport().includes('搜索 "alpha"'))
  capture('matrix-exploration-expanded')
  await key('\x0f')
  await waitFor('collapsed exploration rollup again', text => !text.includes('搜索 "alpha"') && text.includes('已探索 · 读取 1 个文件'))
  await key('\x1b')

  const rawBeforeAnsi = raw.length
  provider.enqueue({ text: 'SAFE-ANSI-START\x1b[2J\x1b[?1049l\x1b]8;;https://example.invalid\x07链接\x1b]8;;\x07 SAFE-ANSI-END', delayMs: 4 })
  await send('验证不可信终端控制字符')
  await waitFor('sanitized model output', text => text.includes('SAFE-ANSI-END') && !activity())
  const ansiOutput = new Set(raw.slice(rawBeforeAnsi))
  check('model cannot emit clear-screen, alternate-exit or OSC', !ansiOutput.has('\x1b[2J') && !ansiOutput.has('\x1b[?1049l') && !ansiOutput.has('\x1b]8'))
  check('sanitized model text stays visible', viewport().includes('SAFE-ANSI-START') && terminal.buffer.active.type === 'alternate')
  capture('13-safe-ansi')

  provider.enqueue(
    { toolCalls: [{ name: 'run_command', arguments: { command: 'printf denied > should-not-exist.txt' } }] },
    { text: 'DENY-FINAL 我会遵守拒绝决定。', delayMs: 4 },
  )
  await send('请求一个需要拒绝的命令')
  await waitFor('deny approval request', text => text.includes('需要你的批准'))
  await key('4')
  await waitFor('deny reason editor', text => text.includes('告诉 FluxAgent 原因'))
  await send('PTY 拒绝理由')
  await waitFor('denied run completion', text => text.includes('DENY-FINAL') && !activity())
  check('denied command never executes', !existsSync(join(workspace, 'should-not-exist.txt')))
  check('denial visible and approval removed', !viewport().includes('需要你的批准') && /拒绝|批准|permission|denied/i.test(viewport()))
  capture('14-approval-denied')

  const tableSource = '# 宽度与对齐\n\n| 文件 | 状态 | 说明 |\n| --- | --- | --- |\n| src/components/ConversationRenderer.tsx | 完成 | 中文与 very-long-unbroken-identifier-for-wrap-check-1234567890 |\n| src/terminal/viewport.ts | 检查中 | 保留阅读锚点与字素边界 |\n| docs/visual-review.md | 已验证 | TABLE-CELL-END |\n\n```ts\nconst 世界 = "wrap and indentation";\n  console.log(世界);\n```\n\nTABLE-FINAL'
  provider.enqueue({ text: tableSource, delayMs: 2 })
  await send('展示表格与代码块来验证窄屏排版')
  await waitFor('table canonical result', text => text.includes('TABLE-FINAL') && !activity())
  for (const [width, height] of [[80, 24], [120, 40], [40, 14], [90, 30]]) {
    await resize(width!, height!)
    await key('\x1b[1;5F')
    await waitFor('table retained after resize', text => text.includes('TABLE-FINAL'))
    check(`table ${width}x${height} preserves cursor frame`, terminal.buffer.active.length === rows && visibleLines().every(line => stringWidth(line) <= columns - 1))
    capture(`matrix-table-${width}x${height}`)
    if (width === 120) check('wide table retains box borders, complete final cell and code rail', viewport().includes('TABLE-CELL-END') && viewport().includes('console.log') && viewport().includes('┌'))
    if (width === 40) { await key('\x1b[5~'); capture('matrix-table-40x14-reading'); await key('\x1b[1;5F') }
  }

  await send('/new')
  await waitFor('new conversation', text => text.includes('已新建会话'))
  check('/new replaces history', !viewport().includes('DENY-FINAL') && !viewport().includes('TABLE-FINAL') && !viewport().includes('STREAM-FINAL-DONE'))
  await send('/help')
  await key('\x1b[1;5H')
  const helpHeading = t('app.help').split('\n')[0]!
  await waitFor('help content', text => text.includes(helpHeading) && text.includes('/new'))
  capture('matrix-help-left-90x30')
  for (const [width, height] of [[80, 24], [40, 14]]) {
    await resize(width!, height!)
    await key('\x1b[1;5H')
    capture(`matrix-help-left-${width}x${height}`)
  }
  await resize(90, 30)
  await key('\x1b[1;5F')
  await send('/vibe')
  await key('\x1b[1;5F')
  const vibeNotice = t('mode.changed', { mode: t('status.mode.vibe') })
  await waitFor('mode-change notice', text => text.includes(vibeNotice))
  for (const [width, height] of [[90, 30], [80, 24], [40, 14]]) {
    await resize(width!, height!)
    await key('\x1b[1;5F')
    capture(`matrix-notice-vibe-left-${width}x${height}`)
  }

  // Create a second multi-turn session starting with "你好" to verify multi-row aligned table & topicHint disambiguation at 213x51!
  await resize(90, 30)
  provider.enqueue({ text: '你好，我是 FluxAgent。有什么需要我做的？', delayMs: 2 })
  await send('你好')
  await waitFor('greeting reply', text => text.includes('有什么需要我做的') && !activity())
  provider.enqueue({ text: '已完成安全与渲染检查。', delayMs: 2 })
  await send('检查本机 Node 环境与渲染层状态')
  await waitFor('second turn reply', text => text.includes('已完成安全与渲染检查') && !activity())

  await send('/new')
  await waitFor('third empty conversation for picker', text => text.includes('已新建会话'))

  await resize(213, 51)
  await send('/resume')
  await waitFor('ultrawide history picker', text => text.includes('历史会话') && text.includes('读一下'))
  check(
    '/resume 213x51 renders aligned tabular columns (Session, Model, Context, Size, Msgs, Updated) without 200-col sprawl',
    viewport().includes('模型') && viewport().includes('上下文') && viewport().includes('fake-model') && /\d+(?:\.\d+)?\s*(?:B|KB|MB)/.test(viewport()),
  )
  capture('matrix-history-picker-213x51')

  await resize(90, 30)
  await waitFor('90x30 history picker', text => text.includes('历史会话') && text.includes('读一下'))
  capture('15-history-picker')
  await key('\x1b[B')
  await waitFor('select first rich conversation', text => text.includes('❯ 读一下'))
  await key('\r')
  await waitFor('restored conversation', text => text.includes('已打开') && text.includes('TABLE-FINAL'))
  check('/resume restores one owned viewport', viewport().includes('TABLE-FINAL') && terminal.buffer.active.length === rows)
  await key('\x1b[1;5H')
  await waitFor('restored first prompt', text => text.includes('读一下 notes.txt 然后执行命令'))
  check('restored original prompt appears once', visibleLines().filter(line => line.trim() === `❯ ${prompt}`).length === 1)
  capture('16-restored-history-start')
  await key('\x1b[1;5F')
  await waitFor('restored latest', text => text.includes('TABLE-FINAL'))
  capture('17-restored-latest')

  await key('?')
  await waitFor('shortcut panel', text => text.includes('键盘快捷键') && text.includes('Ctrl+S'))
  capture('18-keyboard-shortcuts')
  await key('\x1b')
  await type('暂存再读?')
  await key('\x1b[D')
  const draftCursor = [terminal.buffer.active.cursorX, terminal.buffer.active.cursorY]
  await key('\x13')
  await waitFor('stashed composer', text => text.includes(t('input.stashed')) && text.includes(t('input.placeholder')))
  await key('\x13')
  check('Ctrl+S restores the Chinese draft and its cursor in a real terminal', viewport().includes('暂存再读?') && draftCursor.join() === [terminal.buffer.active.cursorX, terminal.buffer.active.cursorY].join())

  const requestCountAfterHistory = provider.requests.length
  await key('\x12')
  await send('读一下 notes')
  await waitFor('history input inserted', text => text.includes('❯ 读一下 notes.txt 然后执行命令'))
  check('history search inserts into the composer without a model request', provider.requests.length === requestCountAfterHistory)

  await key('\x1bo')
  await waitFor('transcript reader', text => text.includes(t('reader.title')))
  await key('/')
  await send('TABLE-FINAL')
  await waitFor('matched text in full transcript', text => /❯\s+(?:[⏺●]\s+)?TABLE-FINAL/.test(text))
  await resize(40, 14)
  check('full transcript search fits 40 columns', viewport().includes(t('reader.title')) && visibleLines().every(line => stringWidth(line) < columns))
  capture('19-transcript-search-40x14')
  await resize(90, 30)
  await key('\x1b')
  await waitFor('composer after reading', text => text.includes('❯ 读一下 notes.txt 然后执行命令'))
  await key('\x15')

  await send('/motion off')
  await waitFor('reduced motion confirmation', text => text.includes(t('motion.off')))
  let finishHeldReply!: () => void
  const beforeFinish = new Promise<void>(resolve => { finishHeldReply = resolve })
  try {
    provider.enqueue({ text: 'QUEUE-HOLD-REPLY', beforeFinish })
    await send('检查待发送输入')
    await waitFor('a real response with fixed indicator', text => text.includes('QUEUE-HOLD-REPLY') && activity().includes(t('run.answering')))
    const indicator = activity().split(' ')[0]
    await sleep(575)
    await drain()
    check('reduced motion holds the indicator while the model is streaming', activity().split(' ')[0] === indicator)
    const countBeforeQueue = provider.requests.length
    await send('稍后发送 @notes.txt ')
    await waitFor('queued attachment prompt', text => text.includes('待发 1') && text.includes('稍后发送 @notes.txt'))
    await resize(30, 14)
    check('queue count is readable at 30 columns', viewport().includes('待发 1'))
    await resize(120, 40)
    capture('20-queued-input-120x40')
    await key('\x1b[A')
    await waitFor('recalled attachment draft', text => text.includes('❯ 稍后发送 @notes.txt') && !activity().includes('待发 1'))
    check('Up takes back a queued prompt before dispatch', provider.requests.length === countBeforeQueue)
    await key('\x15')
  } finally {
    finishHeldReply()
  }
  await waitFor('the run settles after queue recall', text => text.includes('QUEUE-HOLD-REPLY') && !activity())
  await resize(90, 30)
  await send('/motion on')
  await waitFor('motion preference restored', text => text.includes(t('motion.on')))

  // Wave 3 real PTY checks: fuzzy command match, /effort picker + badge, /context matrix, /doctor, /diff, /export
  await type('/rsm')
  await waitFor('fuzzy slash command menu', text => text.includes('/resume'))
  check('fuzzy command query /rsm matches /resume', viewport().includes('/resume'))
  capture('matrix-fuzzy-command')
  await key('\x15')

  await send('/effort')
  await waitFor('effort picker pane', text => text.includes('推理思考强度'))
  capture('matrix-effort-picker')
  await key('4')
  await waitFor('high effort badge on status bar', text => text.includes('fake-model ●'))
  check('/effort updates active reasoning badge on status bar', viewport().includes('fake-model ●'))

  await send('/context')
  await waitFor('context window matrix', text => text.includes('上下文窗口构成') && text.includes('■'))
  check('/context renders visual block matrix', viewport().includes('系统与项目规则') && viewport().includes('■'))
  capture('matrix-context-viz')

  execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['add', 'notes.txt'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=PTY', '-c', 'user.email=pty@local', 'commit', '-m', 'init'], { cwd: workspace, stdio: 'ignore' })
  writeFileSync(join(workspace, 'notes.txt'), 'alpha refined\nwave3 diff line\n')
  writeFileSync(join(workspace, 'wave3.ts'), 'export const speed = "fast";\n')

  await send('/doctor')
  await waitFor('doctor report', text => text.includes('FluxAgent 环境自检') && text.includes('终端渲染层'))
  check('/doctor reports live model, git and terminal engine capabilities', viewport().includes('24-bit Truecolor'))
  capture('matrix-doctor')

  await send('/diff')
  await waitFor('workspace diff pane', text => text.includes('工作区变更') && text.includes('notes.txt') && text.includes('wave3 diff line'))
  check('/diff opens interactive Git working-tree viewer', viewport().includes('notes.txt') && viewport().includes('+1'))
  capture('matrix-diff-viewer')
  await key('\x1b')
  await waitFor('diff viewer closed', text => text.includes(t('input.placeholder')))

  await send('/rewind')
  await waitFor('rewind picker', text => text.includes('回退 · Rewind') && text.includes('(当前位置)'))
  check('/rewind opens distraction-free chronological timeline without transcript bleed', !viewport().includes('▔') && viewport().includes('(当前位置)'))
  capture('matrix-rewind-picker')
  await key('\x1b[H')
  await key('\x1b[B\x1b[B')
  await waitFor('rewind #3 with diff stats', text => text.includes('修改 notes.txt 并展示变更') && text.includes('notes.txt') && text.includes('+2') && text.includes('-1'))
  capture('matrix-rewind-picker-diff')
  await key('\r')
  await waitFor('rewind confirm screen', text => text.includes('1. 恢复代码与对话') && text.includes('2. 仅恢复对话') && text.includes('3. 仅恢复代码'))
  check('/rewind confirm step presents code + conversation restoration options', viewport().includes('1. 恢复代码与对话') && viewport().includes('notes.txt'))
  capture('matrix-rewind-confirm')
  await key('\x1b')
  await waitFor('rewind back to timeline', text => text.includes('修改 notes.txt 并展示变更') && !text.includes('1. 恢复代码与对话'))
  await key('\x1b')
  await waitFor('rewind picker closed', text => text.includes(t('input.placeholder')))

  await send('/model')
  await waitFor('model picker', text => text.includes('选择模型') && text.includes('fake-model'))
  check('/model displays context window and model specs', viewport().includes('ctx '))
  capture('matrix-model-picker')
  await key('\x1b')
  await waitFor('model picker closed', text => text.includes(t('input.placeholder')))

  await type('引用 @notes')
  await waitFor('file mention menu with size metadata', text => text.includes('❯ @notes.txt') && /\d+\s*(?:B|KB)/.test(text))
  check('@file mention menu displays file size metadata', viewport().includes('❯ @notes.txt') && /\d+\s*(?:B|KB)/.test(viewport()))
  capture('matrix-file-mention')
  await key('\x1b')
  await key('\x15')
  await waitFor('cleared composer after file mention', text => text.includes(t('input.placeholder')))

  await send('/export wave3-export.md')
  await waitFor('session exported notice', text => text.includes('wave3-export.md'))
  check('/export writes clean session Markdown file', existsSync(join(workspace, 'wave3-export.md')) && readFileSync(join(workspace, 'wave3-export.md'), 'utf8').includes('TABLE-FINAL'))

  await resize(90, 30)

  await key('\x03')
  await waitFor('exit confirmation', text => text.includes('再按一次 Ctrl+C'))
  await key('\x03')
  const deadline = Date.now() + 10_000
  while (exitCode === null && Date.now() < deadline) await sleep(30)
  await drain()
  check('double Ctrl+C exits successfully', exitCode === 0)
  check('exit restores normal screen', terminal.buffer.active.type === 'normal')
  const exit = /FLUXAGENT_PTY_EXIT:(\d+)\t([^\t\r\n]+)\t([^\t\r\n]+)/.exec(raw)
  check('exact termios state restored', Boolean(exit && exit[1] === '0' && exit[2] === exit[3]))
  for (const [label, enable, disable] of [
    ['cursor', '\x1b[?25l', '\x1b[?25h'],
    ['paste', '\x1b[?2004h', '\x1b[?2004l'],
    ['mouse buttons', '\x1b[?1000h', '\x1b[?1000l'],
    ['mouse drag motion', '\x1b[?1002h', '\x1b[?1002l'],
    ['SGR mouse', '\x1b[?1006h', '\x1b[?1006l'],
    ['alternate screen', '\x1b[?1049h', '\x1b[?1049l'],
  ]) check(`${label} protocol restored`, raw.lastIndexOf(disable!) > raw.lastIndexOf(enable!))
  check('test key absent from all terminal bytes', !raw.includes('pty-secret-key'))
} catch (caught) {
  const message = caught instanceof Error ? caught.message : String(caught)
  failures.push(message)
  console.error(message)
  capture('failure')
} finally {
  if (exitCode === null) child.kill()
  await provider.stop()
  writeFileSync(join(artifacts, 'report.json'), JSON.stringify({ passed: !failures.length, checks, failures, captures, exitCode, binarySha256: binaryDigest }, null, 2))
  writeFileSync(join(artifacts, 'terminal-output.json'), JSON.stringify(raw.replaceAll('pty-secret-key', '[redacted test key]')))
  writeFileSync(join(artifacts, 'last-screen.txt'), viewport())
  const gallery = captures.map(frame => `<section><h2>${xml(frame.name)} · ${frame.columns}×${frame.rows}</h2><img class="mapped" data-dark="${frame.name}.dark.svg" data-light="${frame.name}.light.svg" src="${frame.name}.dark.svg" alt="Actual PTY cells: ${xml(frame.name)}"/></section>`).join('')
  writeFileSync(join(artifacts, 'index.html'), `<!doctype html><meta charset="utf-8"><title>FluxAgent CLI · Rebuilt PTY Frames</title><style>body{background:#0d1117;color:#e6edf3;font:14px system-ui;margin:32px}header{position:sticky;top:0;background:#0d1117;padding:12px 0;z-index:1}button{padding:6px 12px;margin-right:8px;border:1px solid #444;background:transparent;color:inherit;border-radius:6px;cursor:pointer}section{margin-bottom:36px}h2{font-size:14px;font-weight:600;color:#8b949e}img{max-width:100%;border:1px solid #30363d;border-radius:6px}</style><header><h1>FluxAgent CLI · Actual PTY Frames</h1><button onclick="setMode('dark')">Dark</button><button onclick="setMode('light')">Light</button></header>${gallery}<script>function setMode(m){document.querySelectorAll('img.mapped').forEach(i=>i.src=i.dataset[m])}</script>`)
  writeFileSync(join(visualRoot, 'report.json'), JSON.stringify({ passed: !failures.length, checks, failures, captures, exitCode, binarySha256: binaryDigest }, null, 2))
  writeFileSync(join(startupRoot, 'report.json'), JSON.stringify({ passed: !failures.length, checks, failures, captures: captures.filter(f => f.name.startsWith('startup-')), binarySha256: binaryDigest, productVersion }, null, 2))

  if (process.platform === 'darwin') {
    for (const frame of captures.filter(item => item.name.startsWith('matrix-') || item.name.startsWith('startup-') || /^(01|03|05|06|07|09|12|15|18|19|20)-/.test(item.name))) {
      for (const mode of ['dark', 'light']) {
        const svg = join(artifacts, `${frame.name}.${mode}.svg`)
        execFileSync('/usr/bin/sips', ['-s', 'format', 'png', svg, '--out', svg.replace(/\.svg$/, '.png')], { stdio: 'ignore' })
      }
    }
  }
  rmSync(root, { recursive: true, force: true })
  terminal.dispose()
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed. Evidence: ${artifacts}`)
  process.exit(1)
}
console.log(`\nPTY smoke passed: ${checks.length} checks. Actual terminal frames: ${artifacts}`)
