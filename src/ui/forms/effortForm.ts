import type { TerminalHost } from '../../host/terminalHost'
import { getLocale, t } from '../../i18n'
import { EFFORT_CHOICES } from '../diagnostics.js'
import type { EditorState } from '../editorModel.js'
import { cleanModelName } from '../format.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  choiceRows,
  clip,
  formatOptionRow,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

export class EffortForm implements NativeForm {
  readonly kind = 'effort' as const
  editor: EditorState | null = null
  readonly masked = false
  readonly editorLabel = ''
  private selected: number
  private message: string | null = null
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) {
    const current = host.status().reasoning
    const currentKey = !current || current.enabled === false || current.effort === 'none'
      ? 'off'
      : (current.effort === 'minimal' ? 'low' : current.effort === 'xhigh' ? 'max' : (current.effort ?? 'medium'))
    const idx = EFFORT_CHOICES.findIndex(item => item.value === currentKey)
    this.selected = idx >= 0 ? idx : 2
  }

  get footerHint(): string { return t('effort.hint') }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const measure = width
    const zh = getLocale() === 'zh-CN'
    const current = this.host.status().reasoning
    const activeVal = !current || current.enabled === false || current.effort === 'none' ? 'off' : (current.effort ?? 'medium')
    const head = [pairedLine(theme.focusBold(t('effort.title')), theme.muted(cleanModelName(plain(this.host.status().model))), measure), '']
    const tail = this.message ? ['', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []
    const choices = EFFORT_CHOICES.map((item, index) => {
      const label = `${item.glyph} ${zh ? item.labelZh : item.labelEn}`
      const isCurrent = item.value === activeVal
      const right = isCurrent
        ? theme.ok(`${glyphs.tick} ${t('model.current')}`)
        : theme.muted(zh ? item.descZh : item.descEn)
      return formatOptionRow(index === this.selected, `${index + 1}.`, label, right, measure)
    })
    return clip(choiceRows(head, choices, this.selected, tail, height, this.rowMap, this.listScroll), width)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    const choice = EFFORT_CHOICES[idx]
    if (!choice) return false
    if (this.selected === idx) {
      try {
        this.host.setReasoningEffort(choice.value)
        const zh = getLocale() === 'zh-CN'
        this.callbacks.onNotice?.(t('effort.saved', { effort: zh ? choice.labelZh : choice.labelEn }))
        this.callbacks.onClose()
      } catch (caught) {
        this.message = plain(caught instanceof Error ? caught.message : String(caught))
        this.callbacks.onChange()
      }
      return true
    }
    this.selected = idx
    this.callbacks.onChange()
    return true
  }

  handle(key: InputKey): void {
    if (this.disposed || key.paste) return
    if (key.name === 'escape') { this.callbacks.onClose(); return }
    if (key.name === 'up' || key.name === 'wheelup') {
      this.selected = (this.selected + EFFORT_CHOICES.length - 1) % EFFORT_CHOICES.length
    } else if (key.name === 'down' || key.name === 'wheeldown') {
      this.selected = (this.selected + 1) % EFFORT_CHOICES.length
    } else if (!key.ctrl && !key.alt && (key.name === 'enter' || (key.name === 'text' && /^[1-5]$/.test(key.text ?? '')))) {
      const index = key.name === 'enter' ? this.selected : Number(key.text) - 1
      const choice = EFFORT_CHOICES[index]
      if (!choice) return
      try {
        this.host.setReasoningEffort(choice.value)
        const zh = getLocale() === 'zh-CN'
        this.callbacks.onNotice?.(t('effort.saved', { effort: zh ? choice.labelZh : choice.labelEn }))
        this.callbacks.onClose()
        return
      } catch (caught) {
        this.message = plain(caught instanceof Error ? caught.message : String(caught))
      }
    }
    this.callbacks.onChange()
  }

  dispose(): void { this.disposed = true }
}
