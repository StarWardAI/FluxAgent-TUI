import chalk from 'chalk'
import { splitGraphemes } from '../terminal/index.js'
import { activePalette, fgRgb, glyphs, lerpRgb, theme, type RGB } from './theme.js'

export type ActivityPhase =
  | 'requesting'
  | 'thinking'
  | 'responding'
  | 'tool'
  | 'compacting'
  | 'waiting'
  | 'paused'
  | 'stopping'

/**
 * 12-frame ping-pong starburst sequence (`120ms`/step, `1440ms` full cycle),
 * holding endpoints for 2 frames so the pulse breathes naturally.
 */
const DARWIN_BASE = ['·', '✢', '✳', '✶', '✻', '✽'] as const
const SAFE_BASE = ['·', '✢', '*', '✶', '✻', '*'] as const

function baseCharacters(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  if (env.TERM === 'xterm-ghostty') return SAFE_BASE
  return process.platform === 'darwin' ? DARWIN_BASE : SAFE_BASE
}

export function spinnerFrames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const base = baseCharacters(env)
  return [...base, ...[...base].reverse()]
}

export const ANIMATION_TICK_MS = 50
const SPINNER_STEP_MS = 120
const TOOL_BLINK_MS = 600
const STALL_THRESHOLD_MS = 3_500

export function activityGlyph(
  phase: ActivityPhase,
  elapsedMs: number,
  options: { reducedMotion?: boolean; stalled?: boolean; env?: NodeJS.ProcessEnv } = {},
): string {
  if (phase === 'paused') return theme.warning(glyphs.plan)
  if (phase === 'waiting') return theme.warning('◇')
  if (phase === 'stopping') return theme.warning('×')
  if (options.reducedMotion) return theme.brand(glyphs.dot)
  const frames = spinnerFrames(options.env)
  const frame = frames[Math.max(0, Math.floor(elapsedMs / SPINNER_STEP_MS)) % frames.length]!
  if (options.stalled) return theme.warning(frame)
  if (phase === 'compacting') return theme.focus(frame)
  return theme.brand(frame)
}

/** Smooth 600ms heartbeat on in-progress tool bullets without hiding the column anchor. */
export function runningToolBullet(elapsedMs: number, reducedMotion = false): string {
  if (reducedMotion) return theme.brand(glyphs.bullet)
  const bright = Math.floor(Math.max(0, elapsedMs) / TOOL_BLINK_MS) % 2 === 0
  return bright ? theme.brand(glyphs.bullet) : theme.muted(glyphs.bullet)
}

/**
 * Directional 3-grapheme glimmer sweep & sine-wave tool pulse modelled on
 * Claude Code's `GlimmerMessage`:
 * - `requesting`: fast Left -> Right sweep (`55ms`/char)
 * - `thinking` | `responding` | `compacting`: calm Right -> Left sweep (`140ms`/char)
 * - `tool`: smooth 2000ms sine-wave luminance breath across the whole phrase
 * - `stalled`: warm amber transition when stream stalls > 3.5s
 */
export function shimmerLabel(
  text: string,
  phase: ActivityPhase,
  elapsedMs: number,
  options: { reducedMotion?: boolean; stallMs?: number } = {},
): string {
  if (!text) return ''
  if (phase === 'waiting' || phase === 'paused' || phase === 'stopping') return theme.warning(text)
  const palette = activePalette()
  const baseColor: RGB = phase === 'compacting' ? palette.focus : palette.brand
  const peakColor: RGB = phase === 'compacting' ? palette.focusShimmer : palette.brandShimmer
  const fallback = phase === 'compacting' ? chalk.cyan : chalk.cyan

  const stallMs = options.stallMs ?? 0
  if (stallMs >= STALL_THRESHOLD_MS) {
    const intensity = Math.min(1, (stallMs - STALL_THRESHOLD_MS) / 2_000)
    return fgRgb(lerpRgb(baseColor, palette.warning, intensity), chalk.yellow)(text)
  }

  if (options.reducedMotion || chalk.level < 2) {
    return fgRgb(baseColor, fallback)(text)
  }

  if (phase === 'tool') {
    const wave = (Math.sin((Math.max(0, elapsedMs) / 1_000) * Math.PI) + 1) / 2
    return fgRgb(lerpRgb(baseColor, peakColor, wave * 0.85), fallback)(text)
  }

  const chars = splitGraphemes(text)
  const len = chars.length
  const restSteps = 4
  const cycle = len + restSteps + 2
  const stepMs = phase === 'requesting' ? 55 : 110
  const rawStep = Math.floor(Math.max(0, elapsedMs) / stepMs) % cycle
  // Start sweep immediately at the word edge on t=0, with a brief calm rest at the end of each pass.
  const center = phase === 'requesting' ? rawStep : (len - 1) - rawStep

  let output = ''
  for (let index = 0; index < len; index++) {
    const distance = Math.abs(index - center)
    if (distance === 0) output += fgRgb(peakColor, chalk.cyanBright)(chars[index]!)
    else if (distance === 1) output += fgRgb(lerpRgb(baseColor, peakColor, 0.55), fallback)(chars[index]!)
    else output += fgRgb(baseColor, fallback)(chars[index]!)
  }
  return output
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens))
  if (safe >= 10_000) return `${Math.round(safe / 1_000)}k`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`
  return String(safe)
}

/** Smoothly advances displayed token counter toward actual output count on 50ms ticks. */
export function stepDisplayedTokens(displayed: number, actual: number): number {
  if (actual <= displayed) return actual
  const gap = actual - displayed
  if (gap <= 4) return displayed + 1
  if (gap < 60) return displayed + 3
  if (gap < 240) return displayed + Math.max(8, Math.ceil(gap * 0.18))
  return displayed + Math.max(40, Math.ceil(gap * 0.25))
}
