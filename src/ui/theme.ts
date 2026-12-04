import chalk from 'chalk'
import { paintSurface } from '../terminal/index.js'

type ColorScheme = 'dark' | 'light'
export type RGB = readonly [number, number, number]

let detectedScheme: ColorScheme | null = null

export function setDetectedColorScheme(scheme: ColorScheme | null): void {
  detectedScheme = scheme
}

/** Detect light vs dark terminal appearance via env override, OSC 11 probe, or COLORFGBG. */
function resolveColorScheme(env: NodeJS.ProcessEnv = process.env): ColorScheme {
  const explicit = env.FLUXAGENT_THEME?.trim().toLowerCase()
  if (explicit === 'light') return 'light'
  if (explicit === 'dark') return 'dark'
  if (detectedScheme) return detectedScheme
  const fgbg = env.COLORFGBG?.trim()
  if (fgbg) {
    const bg = Number(fgbg.split(';').at(-1))
    if (bg === 7 || bg === 15 || bg >= 250) return 'light'
  }
  return 'dark'
}

/** Detect modern terminal emulators that support OSC 8 clickable hyperlinks cleanly. */
function supportsHyperlinks(env: NodeJS.ProcessEnv = process.env): boolean {
  if (chalk.level === 0) return false
  if (env.FORCE_HYPERLINK === '0') return false
  if (env.FORCE_HYPERLINK === '1') return true
  const program = env.TERM_PROGRAM ?? ''
  if (program === 'Apple_Terminal' || env.TERM === 'dumb') return false
  if (['Ghostty', 'iTerm.app', 'WezTerm', 'vscode', 'Hyper', 'WarpTerminal', 'rio'].includes(program)) return true
  if (env.TERM === 'xterm-kitty' || env.TERM === 'xterm-ghostty' || Boolean(env.WT_SESSION) || Boolean(env.VTE_VERSION)) return true
  return false
}

const SAFE_LINK_URI = /^(?:https?|file):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/

/** Wraps visible `label` in a strictly validated OSC 8 hyperlink when supported. */
export function osc8Link(label: string, rawUri: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!label || !rawUri || !supportsHyperlinks(env)) return label
  const encoded = rawUri.trim().replace(/ /g, '%20')
  if (!SAFE_LINK_URI.test(encoded)) return label
  return `\x1b]8;;${encoded}\x07${label}\x1b]8;;\x07`
}

/** Apple Terminal misrenders 24-bit RGB sequences; step down to ANSI 256 / 16 there. */
function effectiveLevel(): 0 | 1 | 2 | 3 {
  if (chalk.level === 0) return 0
  if (process.env.TERM_PROGRAM === 'Apple_Terminal' && chalk.level > 2) return 2
  return chalk.level
}

export function fgRgb([r, g, b]: RGB, fallback: (value: string) => string): (value: string) => string {
  return (value: string) => {
    if (!value) return value
    const level = effectiveLevel()
    if (level === 0) return value
    if (level >= 3) return chalk.rgb(r, g, b)(value)
    if (level === 2) return chalk.ansi256(rgbToAnsi256(r, g, b))(value)
    return fallback(value)
  }
}

function fgSgr([r, g, b]: RGB): string {
  const level = effectiveLevel()
  if (level >= 3) return `\x1b[38;2;${r};${g};${b}m`
  if (level === 2) return `\x1b[38;5;${rgbToAnsi256(r, g, b)}m`
  return ''
}

function bgSgr([r, g, b]: RGB): string {
  const level = effectiveLevel()
  if (level >= 3) return `\x1b[48;2;${r};${g};${b}m`
  if (level === 2) return `\x1b[48;5;${rgbToAnsi256(r, g, b)}m`
  return ''
}

function bgSpan([r, g, b]: RGB, value: string): string {
  if (!value) return value
  const level = effectiveLevel()
  if (level >= 3) return chalk.bgRgb(r, g, b)(value)
  if (level === 2) return chalk.bgAnsi256(rgbToAnsi256(r, g, b))(value)
  return value
}

function rgbToAnsi256(r: number, g: number, b: number): number {
  if (Math.abs(r - g) <= 6 && Math.abs(g - b) <= 6) {
    if (r < 8) return 16
    if (r > 248) return 231
    return Math.round(((r - 8) / 247) * 24) + 232
  }
  const toCube = (channel: number) => Math.max(0, Math.min(5, Math.round((channel / 255) * 5)))
  return 16 + 36 * toCube(r) + 6 * toCube(g) + toCube(b)
}

export function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const clamped = Math.max(0, Math.min(1, t))
  return [
    Math.round(a[0] + (b[0] - a[0]) * clamped),
    Math.round(a[1] + (b[1] - a[1]) * clamped),
    Math.round(a[2] + (b[2] - a[2]) * clamped),
  ]
}

interface PaletteTokens {
  readonly brand: RGB
  readonly brandShimmer: RGB
  readonly brandDeep: RGB
  readonly focus: RGB
  readonly focusShimmer: RGB
  readonly shell: RGB
  readonly plan: RGB
  readonly agent: RGB
  readonly success: RGB
  readonly error: RGB
  readonly warning: RGB
  readonly userBarBg: RGB
  readonly shellBarBg: RGB
  readonly diffAddBg: RGB
  readonly diffAddWordBg: RGB
  readonly diffRemBg: RGB
  readonly diffRemWordBg: RGB
  readonly pillBg: RGB
  readonly selectionBg: RGB
  readonly selectionFg: RGB
  readonly syntaxKeyword: RGB
  readonly syntaxString: RGB
  readonly syntaxStringOnAdd: RGB
  readonly syntaxStringOnRemove: RGB
  readonly syntaxNumber: RGB
  readonly syntaxType: RGB
  readonly syntaxAttr: RGB
}

const DARK_PALETTE: PaletteTokens = {
  brand: [56, 189, 248],          // #38BDF8 FluxAgent electric cyan
  brandShimmer: [186, 230, 253],  // #BAE6FD ice highlight
  brandDeep: [14, 165, 233],      // #0EA5E9 secondary wing
  focus: [165, 180, 252],         // #A5B4FC periwinkle control / code / permission
  focusShimmer: [224, 231, 255],  // #E0E7FF
  shell: [244, 114, 182],         // #F472B6 bash mode accent
  plan: [45, 212, 191],           // #2DD4BF plan mode teal
  agent: [192, 132, 252],         // #C084FC smart approval violet
  success: [74, 222, 128],        // #4ADE80 emerald
  error: [251, 113, 133],         // #FB7185 coral red
  warning: [251, 191, 36],        // #FBBF24 amber
  userBarBg: [46, 50, 58],        // #2E323A subtle slate user message bar
  shellBarBg: [56, 42, 54],       // #382A36 subtle plum bash message bar
  diffAddBg: [24, 62, 40],        // #183E28 full-line diff addition bg
  diffAddWordBg: [40, 118, 70],   // #287646 word-level addition highlight
  diffRemBg: [72, 28, 38],        // #481C26 full-line diff removal bg
  diffRemWordBg: [146, 50, 68],   // #923244 word-level removal highlight
  pillBg: [42, 46, 56],           // #2A2E38 floating scroll pill
  selectionBg: [38, 79, 120],     // #264F78 steel-azure text selection highlight
  selectionFg: [248, 250, 252],   // #F8FAFC crisp high-contrast selection text
  syntaxKeyword: [196, 181, 253],         // #C4B5FD soft violet
  syntaxString: [134, 239, 172],          // #86EFAC mint sage
  syntaxStringOnAdd: [186, 230, 253],     // #BAE6FD ice cyan (high contrast on green diff)
  syntaxStringOnRemove: [253, 224, 71],   // #FDE047 warm gold (high contrast on red diff)
  syntaxNumber: [253, 186, 116],          // #FDBA74 warm peach
  syntaxType: [125, 211, 252],            // #7DD3FC sky cyan
  syntaxAttr: [165, 180, 252],            // #A5B4FC periwinkle
}

const LIGHT_PALETTE: PaletteTokens = {
  brand: [2, 132, 199],           // #0284C7
  brandShimmer: [56, 189, 248],   // #38BDF8
  brandDeep: [3, 105, 161],       // #0369A1
  focus: [79, 70, 229],           // #4F46E5
  focusShimmer: [129, 140, 248],  // #818CF8
  shell: [219, 39, 119],          // #DB2777
  plan: [13, 148, 136],           // #0D9488
  agent: [126, 34, 206],          // #7E22CE
  success: [22, 163, 74],         // #16A34A
  error: [225, 29, 72],           // #E11D48
  warning: [180, 83, 9],          // #B45309
  userBarBg: [238, 240, 244],     // #EEF0F4
  shellBarBg: [249, 236, 244],    // #F9ECF4
  diffAddBg: [220, 252, 231],     // #DCFCE7
  diffAddWordBg: [134, 239, 172], // #86EFAC
  diffRemBg: [254, 226, 226],     // #FEE2E2
  diffRemWordBg: [252, 165, 165], // #FCA5A5
  pillBg: [229, 231, 235],        // #E5E7EB
  selectionBg: [186, 214, 253],   // #BAD6FD macOS light azure selection
  selectionFg: [15, 23, 42],      // #0F172A deep slate ink
  syntaxKeyword: [124, 58, 237],          // #7C3AED
  syntaxString: [21, 128, 61],            // #15803D
  syntaxStringOnAdd: [3, 105, 161],       // #0369A1
  syntaxStringOnRemove: [146, 64, 14],    // #92400E
  syntaxNumber: [194, 65, 12],            // #C2410C
  syntaxType: [3, 105, 161],              // #0369A1
  syntaxAttr: [67, 56, 202],              // #4338CA
}

export function activePalette(): PaletteTokens {
  return resolveColorScheme() === 'light' ? LIGHT_PALETTE : DARK_PALETTE
}

/**
 * Glyph vocabulary modelled on Claude Code, Codex CLI, and Antigravity CLI:
 * crisp Unicode geometry, zero noisy ASCII ladders.
 */
export const glyphs = Object.freeze({
  bullet: process.platform === 'darwin' ? '⏺' : '●',
  dot: '●',
  hollowDot: '○',
  prompt: '❯',
  smallPointer: '›',
  connector: '  ⎿  ',
  connectorIndent: '     ',
  thinking: '∴',
  system: '✻',
  rule: '─',
  dashedRule: '╌',
  paneTop: '▔',
  quoteBar: '▎',
  plan: '⏸',
  fastForward: '⏵⏵',
  bypass: '⏵⏵⏵',
  tick: '✔',
  cross: '✖',
  warn: '⚠',
  down: '↓',
  up: '↑',
  expand: '▸',
  collapse: '▾',
  effort: {
    minimal: '○',
    low: '◔',
    medium: '◐',
    high: '●',
    xhigh: '◉',
    max: '◉',
  } as const,
})

/**
 * Ordinary prose always stays in the terminal's default foreground so both dark
 * and light terminal profiles maintain native contrast without configuration.
 */
export const theme = {
  text: (value: string) => value,
  bold: (value: string) => chalk.bold(value),
  italic: (value: string) => chalk.italic(value),
  muted: (value: string) => chalk.dim(value),
  mutedItalic: (value: string) => chalk.dim.italic(value),
  mutedBold: (value: string) => chalk.dim.bold(value),
  heading: (value: string) => chalk.bold(value),
  headingMajor: (value: string) => chalk.bold.underline(value),
  link: (value: string) => fgRgb(activePalette().focus, chalk.cyan)(chalk.underline(value)),
  code: (value: string) => fgRgb(activePalette().focus, chalk.cyan)(value),
  brand: (value: string) => fgRgb(activePalette().brand, chalk.cyan)(value),
  brandBold: (value: string) => chalk.bold(fgRgb(activePalette().brand, chalk.cyan)(value)),
  brandDeep: (value: string) => fgRgb(activePalette().brandDeep, chalk.cyan)(value),
  accent: (value: string) => fgRgb(activePalette().brand, chalk.cyan)(value),
  focus: (value: string) => fgRgb(activePalette().focus, chalk.cyan)(value),
  focusBold: (value: string) => chalk.bold(fgRgb(activePalette().focus, chalk.cyan)(value)),
  shell: (value: string) => fgRgb(activePalette().shell, chalk.magenta)(value),
  plan: (value: string) => fgRgb(activePalette().plan, chalk.cyan)(value),
  agent: (value: string) => fgRgb(activePalette().agent, chalk.magenta)(value),
  ok: (value: string) => fgRgb(activePalette().success, chalk.green)(value),
  error: (value: string) => fgRgb(activePalette().error, chalk.red)(value),
  warning: (value: string) => fgRgb(activePalette().warning, chalk.yellow)(value),
  thinking: (value: string) => chalk.dim.italic(value),
  add: (value: string) => fgRgb(activePalette().success, chalk.green)(value),
  remove: (value: string) => fgRgb(activePalette().error, chalk.red)(value),
  inverse: (value: string) => chalk.inverse(value),

  /** Syntax highlighting tokens (foreground-only so they compose cleanly over diff surfaces). */
  syntaxComment: (value: string) => chalk.dim.italic(value),
  syntaxKeyword: (value: string) => fgRgb(activePalette().syntaxKeyword, chalk.magenta)(value),
  syntaxKeywordDiff: (value: string) => chalk.bold(fgRgb(activePalette().syntaxKeyword, chalk.magenta)(value)),
  syntaxString: (value: string) => fgRgb(activePalette().syntaxString, chalk.green)(value),
  syntaxStringOnAdd: (value: string) => fgRgb(activePalette().syntaxStringOnAdd, chalk.cyan)(value),
  syntaxStringOnRemove: (value: string) => fgRgb(activePalette().syntaxStringOnRemove, chalk.yellow)(value),
  syntaxNumber: (value: string) => fgRgb(activePalette().syntaxNumber, chalk.yellow)(value),
  syntaxType: (value: string) => fgRgb(activePalette().syntaxType, chalk.cyan)(value),
  syntaxAttr: (value: string) => fgRgb(activePalette().syntaxAttr, chalk.blue)(value),

  /** Surface painters — seamless background bars on 256/truecolor, clean foreground-only on ANSI-16. */
  userSurface: (content: string, width: number) => paintSurface(content, width, bgSgr(activePalette().userBarBg)),
  shellSurface: (content: string, width: number) => paintSurface(content, width, bgSgr(activePalette().shellBarBg)),
  diffAddSurface: (content: string, width: number) => paintSurface(content, width, bgSgr(activePalette().diffAddBg)),
  diffRemoveSurface: (content: string, width: number) => paintSurface(content, width, bgSgr(activePalette().diffRemBg)),
  diffAddWord: (value: string) => effectiveLevel() >= 2 ? bgSpan(activePalette().diffAddWordBg, value) : chalk.bold(fgRgb(activePalette().success, chalk.green)(value)),
  diffRemoveWord: (value: string) => effectiveLevel() >= 2 ? bgSpan(activePalette().diffRemWordBg, value) : chalk.bold(fgRgb(activePalette().error, chalk.red)(value)),
  pill: (content: string) => effectiveLevel() >= 2 ? bgSpan(activePalette().pillBg, content) : chalk.inverse(content),
  selectionSgr: () => {
    const pal = activePalette()
    return effectiveLevel() >= 2 ? `${bgSgr(pal.selectionBg)}${fgSgr(pal.selectionFg)}` : '\x1b[7m'
  },
}
