import type { ModelPreset } from '@fluxos/models/config'
import type { ModelChoices, ModelConnectionChoice, TerminalHost } from '../../host/terminalHost'
import { t } from '../../i18n'
import { truncateAnsi } from '../../terminal/index.js'
import { editInput } from '../editorInput.js'
import { emptyEditor, type EditorState } from '../editorModel.js'
import { cleanModelName } from '../format.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { formatTokenCount } from '../motion.js'
import { glyphs, theme } from '../theme.js'
import {
  choiceRows,
  clip,
  formatModelSpecBadge,
  formatOptionRow,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

type ModelEntry =
  | { kind: 'model'; preset: ModelPreset }
  | { kind: 'connection'; connection: ModelConnectionChoice }
  | { kind: 'setup' }

export class ModelForm implements NativeForm {
  readonly kind = 'model' as const
  editor: EditorState | null = emptyEditor()
  readonly masked = false
  private choices: ModelChoices | null = null
  private selected = 0
  private message: string | null = null
  private width = 80
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) {
    void Promise.resolve().then(() => this.host.modelChoices()).then(choices => {
      if (this.disposed) return
      this.choices = choices
      if (choices.error && !choices.models.length) this.message = plain(choices.error)
      this.selected = Math.max(0, this.entries().findIndex(entry => entry.kind === 'model' && entry.preset.model === this.host.config.model))
      this.changed()
    }, caught => {
      if (this.disposed) return
      this.choices = { models: [], connections: [] }
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
      this.changed()
    })
  }

  get editorLabel(): string { return t('model.filter') }
  get footerHint(): string { return t('model.hint') }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const measure = width
    this.width = Math.max(1, measure - 2)
    const cfg = this.host.config
    const current = cfg.model
    const headerRightParts = [
      cfg.provider && cfg.provider !== 'custom' ? plain(cfg.provider) : '',
      current ? cleanModelName(plain(current)) : '',
      cfg.contextWindow && cfg.contextWindow > 0 ? `ctx ${formatTokenCount(cfg.contextWindow)}` : '',
    ].filter(Boolean)
    const head = [pairedLine(theme.focusBold(t('model.title')), theme.muted(headerRightParts.join(' · ')), measure), '']
    const errTail = this.message ? ['', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []
    if (!this.choices) return clip([...head, `${theme.brand('✢')} ${theme.muted(t('model.loading'))}`].slice(0, Math.max(0, height)), width)
    const entries = this.entries()
    if (!entries.length) return clip([...head, theme.muted(t('model.empty')), ...errTail].slice(0, Math.max(0, height)), width)

    const rows = entries.map((entry, index) => {
      const label = entry.kind === 'model'
        ? plain(entry.preset.model)
        : entry.kind === 'connection'
          ? t('model.connection', { name: plain(entry.connection.name), model: cleanModelName(plain(entry.connection.model)) })
          : `+ ${t('model.newConnection')}`
      const isCurrent = entry.kind === 'model' && entry.preset.model === current
      const meta = entry.kind === 'model'
        ? formatModelSpecBadge(entry.preset, isCurrent, measure)
        : entry.kind === 'connection'
          ? formatModelSpecBadge(entry.connection, false, measure, true)
          : ''
      return formatOptionRow(index === this.selected, '', label, meta, measure)
    })

    const tail = [...errTail]
    const activeEntry = entries[this.selected]
    if (!this.message && activeEntry?.kind === 'model' && activeEntry.preset.description && height >= 10 && measure >= 54) {
      tail.unshift('', truncateAnsi(`  ${theme.muted('↳')} ${theme.muted(plain(activeEntry.preset.description))}`, measure, '…'))
    }
    return clip(choiceRows(head, rows, this.selected, tail, height, this.rowMap, this.listScroll), width)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    const entries = this.entries()
    const target = entries[idx]
    if (!target) return false
    if (this.selected === idx) this.choose(target)
    else this.selected = idx
    this.changed()
    return true
  }

  handle(key: InputKey): void {
    if (this.disposed) return
    if (key.name === 'escape' && !key.paste) { this.callbacks.onClose(); return }
    const count = this.entries().length
    const move = { up: -1, wheelup: -1, down: 1, wheeldown: 1, pageup: -8, pagedown: 8 }[key.name as 'up']
    if (move !== undefined && !key.paste) {
      if (count) this.selected = Math.max(0, Math.min(count - 1, this.selected + move))
    } else if (key.name === 'enter' && !key.paste) {
      const entry = this.entries()[this.selected]
      if (entry) this.choose(entry)
    } else if (this.editor) {
      const query = this.editor.value
      this.editor = editInput(this.editor, key, this.width, false)
      if (this.editor.value !== query) this.selected = 0
    }
    this.changed()
  }

  dispose(): void { this.disposed = true; this.editor = null }

  private changed(): void { if (!this.disposed) this.callbacks.onChange() }

  private entries(): ModelEntry[] {
    const needle = (this.editor?.value ?? '').trim().toLocaleLowerCase()
    const matches = (text: string) => !needle || text.toLocaleLowerCase().includes(needle)
    const choices = this.choices ?? { models: [], connections: [] }
    return [
      ...choices.models
        .filter(preset => matches([
          preset.model,
          preset.description ?? '',
          preset.provider ?? '',
          preset.capabilities?.reasoning || preset.reasoning?.enabled ? 'reasoning 推理' : '',
          preset.capabilities?.vision ? 'vision 视觉' : '',
        ].join(' ')))
        .map(preset => ({ kind: 'model', preset }) as const),
      ...choices.connections
        .filter(item => !item.active && (matches(item.name) || matches(item.model) || matches(item.provider ?? '')))
        .map(connection => ({ kind: 'connection', connection }) as const),
      ...(needle ? [] : [{ kind: 'setup' } as const]),
    ]
  }

  private choose(entry: ModelEntry): void {
    if (entry.kind === 'setup') { this.callbacks.onSetup?.(); return }
    if (this.host.status().busy) { this.message = t('model.busy'); return }
    try {
      if (entry.kind === 'model') {
        this.host.selectModel(entry.preset.model, entry.preset)
        this.callbacks.onNotice?.(t('model.changed', { model: plain(entry.preset.model) }))
      } else {
        this.host.switchConnection(entry.connection.id)
        this.callbacks.onNotice?.(t('model.connectionChanged', { name: plain(entry.connection.name), model: plain(entry.connection.model) }))
      }
      this.callbacks.onClose()
    } catch (caught) {
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
    }
  }
}
