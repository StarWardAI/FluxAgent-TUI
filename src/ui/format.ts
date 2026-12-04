import { basename, dirname, extname } from 'node:path'
import type { Locale } from '../i18n.js'
import { formatTokenCount } from './motion.js'

/** Formats raw byte counts into compact, human-readable units (`B`, `KB`, `MB`, `GB`). */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 100) return `${kb.toFixed(1).replace(/\.0$/, '')} KB`
  if (kb < 1024) return `${Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 100) return `${mb.toFixed(1).replace(/\.0$/, '')} MB`
  if (mb < 1024) return `${Math.round(mb)} MB`
  const gb = mb / 1024
  return `${gb.toFixed(2).replace(/\.?0+$/, '')} GB`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Full local date-time (`YYYY-MM-DD HH:mm`) for detail inspector lines. */
export function formatFullDateTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '—'
  const date = new Date(at)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** Single, calm relative or short calendar age (`刚刚`, `30 分钟前`, `昨天`, `11-13`). */
export function formatRelativeAge(at: number, locale: Locale, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return '—'
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  const zh = locale === 'zh-CN'
  if (minutes < 1) return zh ? '刚刚' : 'just now'
  if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days === 1) return zh ? '昨天' : 'yesterday'
  if (days < 7) return zh ? `${days} 天前` : `${days}d ago`
  const date = new Date(at)
  const mmdd = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
  const current = new Date(now)
  return date.getFullYear() === current.getFullYear() ? mmdd : `${date.getFullYear()}-${mmdd}`
}

/** Strips redundant provider/gateway prefixes (`anthropic/`, `openrouter/`, `custom/`) for uniform model columns. */
export function cleanModelName(model: string): string {
  const trimmed = model.trim()
  if (!trimmed) return ''
  return trimmed.replace(/^(?:(?:anthropic|openai|custom|deepseek|google|moonshot|kimi|glm|zhipu|openrouter|minimax|qwen|xai|mistral)\/)+/i, '')
}

/**
 * Formats a clean tabular Context cell (`14k (7%)`, `1.2k`, `341k`, `~3.8k`, or `—`).
 * Never emits noisy `ctx ~473/200k (<1%)` or impossible `341k/200k` ratios.
 */
export function formatContextCell(
  contextTokens?: number,
  contextWindow?: number,
  estimated = false,
): string {
  const used = contextTokens && contextTokens > 0 ? contextTokens : 0
  if (used <= 0) return '—'
  if (estimated) {
    if (used < 600) return '—'
    return `~${formatTokenCount(used)}`
  }
  const tok = formatTokenCount(used)
  if (contextWindow && contextWindow >= used && contextWindow > 0) {
    const pct = Math.round((used / contextWindow) * 100)
    return pct >= 1 ? `${tok} (${pct}%)` : tok
  }
  return tok
}

/** Compact duration for commands and tasks (`420ms`, `3.2s`, `2m 14s`, `1h 05m`). */
export function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`
  if (ms < 10_000) return `${(ms / 1_000).toFixed(1).replace(/\.0$/, '')}s`
  const totalSeconds = Math.round(ms / 1_000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return remMin > 0 ? `${hours}h ${pad2(remMin)}m` : `${hours}h`
}

const EXT_LABELS: Record<string, string> = {
  '.ts': 'TS',
  '.tsx': 'TSX',
  '.mts': 'TS',
  '.cts': 'TS',
  '.js': 'JS',
  '.jsx': 'JSX',
  '.mjs': 'JS',
  '.cjs': 'JS',
  '.json': 'JSON',
  '.jsonl': 'JSONL',
  '.md': 'Markdown',
  '.mdx': 'MDX',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.sh': 'Shell',
  '.zsh': 'Shell',
  '.bash': 'Shell',
  '.yml': 'YAML',
  '.yaml': 'YAML',
  '.toml': 'TOML',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.html': 'HTML',
  '.sql': 'SQL',
  '.png': 'PNG',
  '.jpg': 'JPEG',
  '.jpeg': 'JPEG',
  '.webp': 'WebP',
  '.gif': 'GIF',
  '.svg': 'SVG',
}

/** Short file category + parent directory hint for `@file` autocomplete rows. */
export function describeFileEntry(relativePath: string, sizeBytes?: number): string {
  const normalized = relativePath.replace(/\\/g, '/')
  const ext = extname(normalized).toLowerCase()
  const base = basename(normalized)
  const dir = dirname(normalized)
  const kind = EXT_LABELS[ext] ?? (/^dockerfile$/i.test(base) ? 'Docker' : /^makefile$/i.test(base) ? 'Make' : ext ? ext.slice(1).toUpperCase() : '')
  const dirHint = dir && dir !== '.' ? `${dir}/` : ''
  const sizeHint = sizeBytes !== undefined && sizeBytes >= 0 ? formatByteSize(sizeBytes) : ''
  return [dirHint, kind, sizeHint].filter(Boolean).join(' · ')
}

export { cleanPreviewSnippet } from '../host/previewText.js'
