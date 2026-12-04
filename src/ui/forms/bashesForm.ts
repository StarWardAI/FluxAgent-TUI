import type { RuntimeTask } from '@fluxos/contracts/runtimeTaskTypes'
import type { TerminalHost } from '../../host/terminalHost'
import { getLocale, t } from '../../i18n'
import { truncateAnsi } from '../../terminal/index.js'
import type { EditorState } from '../editorModel.js'
import { formatByteSize, formatShortDuration } from '../format.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  ACTIVE_TASK,
  choiceRows,
  clip,
  padLeftCell,
  padRightCell,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

export class BashesForm implements NativeForm {
  readonly kind = 'bashes' as const
  editor: EditorState | null = null
  readonly masked = false
  readonly editorLabel = ''
  private tasks: RuntimeTask[]
  private selected = 0
  private message: string | null = null
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) {
    this.tasks = host.backgroundTasks()
  }

  get footerHint(): string { return t('bashes.hint') }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const limit = Math.max(0, Math.floor(height))
    if (!limit) return []
    const tableW = width
    const zh = getLocale() === 'zh-CN'
    const runningCount = this.tasks.filter(task => ACTIVE_TASK.has(task.status)).length
    const countBadge = this.tasks.length
      ? theme.muted(zh ? `${runningCount} 运行中 · 共 ${this.tasks.length} 个` : `${runningCount} running · ${this.tasks.length} total`)
      : ''
    const head = [pairedLine(theme.focusBold(t('bashes.title')), countBadge, tableW), '']
    if (!this.tasks.length) return clip([...head, theme.muted(t('bashes.empty'))].slice(0, limit), width)

    const now = Date.now()
    const gapW = tableW >= 160 ? 4 : tableW >= 120 ? 3 : 2
    const gap = ' '.repeat(gapW)
    const pidW = tableW >= 72 ? (tableW >= 150 ? 14 : 10) : 0
    const sizeW = tableW >= 60 ? (tableW >= 150 ? 12 : 9) : 0
    const stateW = tableW >= 150 ? 22 : tableW >= 60 ? 16 : 14
    const gaps = ((pidW ? 1 : 0) + (sizeW ? 1 : 0) + 1) * gapW
    const cmdW = Math.max(10, tableW - 4 - gaps - pidW - sizeW - stateW)

    if (limit >= 8 && tableW >= 60) {
      const hdr = [
        `    ${padRightCell(zh ? '命令' : 'Command', cmdW, theme.muted)}`,
        ...(pidW ? [padLeftCell('PID', pidW, theme.muted)] : []),
        ...(sizeW ? [padLeftCell(zh ? '输出' : 'Output', sizeW, theme.muted)] : []),
        padLeftCell(zh ? '状态' : 'Status', stateW, theme.muted),
      ].join(gap)
      head.push(hdr, `  ${theme.muted(glyphs.rule.repeat(Math.max(1, tableW - 2)))}`)
    }

    const tail: string[] = []
    const focused = this.tasks[this.selected]
    if (focused && !this.message && limit >= 9 && tableW >= 50) {
      const sample = this.safeTaskSample(focused.id)
      const lastOutLine = sample.split(/\r?\n/).map(line => plain(line).trim()).findLast(Boolean)
      const previewParts = [
        ...(focused.cwd ? [plain(focused.cwd)] : []),
        ...(lastOutLine ? [lastOutLine] : []),
      ]
      if (previewParts.length) {
        tail.push('', truncateAnsi(`  ${theme.muted('↳')} ${theme.muted(previewParts.join('  ·  '))}`, tableW, '…'))
      }
    }
    if (this.message) tail.push('', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`)

    const choices = this.tasks.map((task, index) => {
      const isSelected = index === this.selected
      const active = ACTIVE_TASK.has(task.status)
      const elapsedMs = Math.max(0, (task.endedAt ?? now) - task.startedAt)
      const dot = active ? theme.ok(glyphs.dot) : theme.muted(glyphs.hollowDot)
      const indicator = isSelected ? theme.focus(glyphs.prompt) : ' '
      const sample = this.safeTaskSample(task.id)
      const bytes = task.outputBytes ?? task.outputOffset ?? (sample ? Buffer.byteLength(sample, 'utf8') : 0)
      const stateStr = `${t(active ? 'bashes.running' : 'bashes.finished')}${task.exitCode !== undefined && task.exitCode !== null ? ` (${task.exitCode})` : ''} · ${formatShortDuration(elapsedMs)}`

      const cells = [
        `${indicator} ${dot} ${padRightCell(plain(task.command ?? task.id), cmdW, isSelected ? theme.focusBold : undefined)}`,
        ...(pidW ? [padLeftCell(task.pid ? `PID ${task.pid}` : '—', pidW, isSelected ? theme.focus : theme.muted)] : []),
        ...(sizeW ? [padLeftCell(bytes > 0 ? formatByteSize(bytes) : '—', sizeW, isSelected ? theme.focus : theme.muted)] : []),
        padLeftCell(stateStr, stateW, isSelected ? theme.focus : theme.muted),
      ]
      return cells.join(gap)
    })

    return clip(choiceRows(head, choices, this.selected, tail, limit, this.rowMap, this.listScroll), width)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    const task = this.tasks[idx]
    if (!task) return false
    if (this.selected === idx) {
      this.callbacks.onDetail?.(t('bashes.output', { command: plain(task.command ?? task.id) }), this.host.taskOutput(task.id) || t('shell.empty'))
      this.callbacks.onClose()
      return true
    }
    this.selected = idx
    this.changed()
    return true
  }

  private safeTaskSample(id: string): string {
    try { return this.host.taskOutput(id) } catch { return '' }
  }

  handle(key: InputKey): void {
    if (this.disposed || key.paste) return
    if (key.name === 'escape') { this.callbacks.onClose(); return }
    const task = this.tasks[this.selected]
    if (key.name === 'up' || key.name === 'wheelup') this.selected = Math.max(0, this.selected - 1)
    else if (key.name === 'down' || key.name === 'wheeldown') this.selected = Math.min(Math.max(0, this.tasks.length - 1), this.selected + 1)
    else if (key.name === 'enter' && task) {
      this.callbacks.onDetail?.(t('bashes.output', { command: plain(task.command ?? task.id) }), this.host.taskOutput(task.id) || t('shell.empty'))
      this.callbacks.onClose()
      return
    } else if (key.name === 'text' && key.text === 'k' && task && ACTIVE_TASK.has(task.status)) {
      this.message = null
      void this.host.stopTask(task.id).then(() => {
        if (this.disposed) return
        this.callbacks.onNotice?.(t('bashes.stopped', { command: plain(task.command ?? task.id) }))
        this.tasks = this.host.backgroundTasks()
        this.changed()
      }, caught => {
        if (this.disposed) return
        this.message = plain(caught instanceof Error ? caught.message : String(caught))
        this.changed()
      })
    }
    this.changed()
  }

  dispose(): void { this.disposed = true }

  private changed(): void { if (!this.disposed) this.callbacks.onChange() }
}
