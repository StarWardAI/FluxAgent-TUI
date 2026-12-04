import type { ModelPreset } from '@fluxos/models/config'
import type { TerminalHost } from '../../host/terminalHost'
import { t } from '../../i18n'
import { wrapAnsi } from '../../terminal/index.js'
import { FLUX_MARK_COMPACT } from '../brandMark.js'
import { editInput } from '../editorInput.js'
import { emptyEditor, type EditorState } from '../editorModel.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  PROVIDERS,
  choiceRows,
  clip,
  formatModelSpecBadge,
  formatOptionRow,
  plain,
  validBaseUrl,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

type SetupStep = 'provider' | 'baseUrl' | 'apiKey' | 'discovering' | 'model' | 'manual' | 'saving'

export class SetupForm implements NativeForm {
  readonly kind = 'setup' as const
  readonly stripEditorNewlines = true
  editor: EditorState | null = null
  private step: SetupStep = 'provider'
  private providerIndex = 0
  private baseUrl = ''
  private apiKey = ''
  private models: ModelPreset[] = []
  private modelFilter = ''
  private modelIndex = 0
  private message: string | null = null
  private width = 80
  private generation = 0
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly providerScroll: ScrollWindowState = {}
  private readonly modelScroll: ScrollWindowState = {}

  constructor(private readonly host: TerminalHost, private readonly callbacks: FormCallbacks) {}

  get editorLabel(): string {
    return this.step === 'baseUrl' ? t('setup.baseUrl') : this.step === 'apiKey' ? t('setup.apiKey') : this.step === 'manual' ? t('setup.modelInput') : ''
  }

  get masked(): boolean { return this.step === 'apiKey' }
  get footerHint(): string { return t('setup.hint') }

  private filteredModels(): ModelPreset[] {
    const q = this.modelFilter.trim().toLocaleLowerCase()
    if (!q) return this.models
    return this.models.filter(m =>
      [m.model, m.description ?? '', m.provider ?? ''].join(' ').toLocaleLowerCase().includes(q),
    )
  }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const measure = width
    this.width = Math.max(1, measure - 2)
    const stepBadge = this.step === 'provider' ? '1/4' : this.step === 'baseUrl' ? '2/4' : this.step === 'apiKey' ? '3/4' : '4/4'
    const title = pairedLine(theme.focusBold(t('setup.title')), theme.muted(stepBadge), measure)
    const hint = theme.mutedItalic(t('setup.hint'))
    const tail = this.message ? ['', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []

    if (this.step === 'provider') {
      const introLines = wrapAnsi(theme.muted(t('setup.intro')), Math.min(measure, 74))
      const brandBlock = measure >= 60 && height >= 15
        ? [
            `${theme.brand(FLUX_MARK_COMPACT.rows[0]!)}  ${theme.heading('FluxAgent')}`,
            `${theme.brand(FLUX_MARK_COMPACT.rows[1]!)}  ${introLines[0] ?? ''}`,
            `${theme.brandDeep(FLUX_MARK_COMPACT.rows[2]!)}  ${introLines[1] ?? ''}`,
            ...introLines.slice(2).map(line => `${' '.repeat(FLUX_MARK_COMPACT.width + 2)}${line}`),
          ]
        : [title, '', ...introLines]

      const head = measure >= 60 && height >= 15 ? [...brandBlock, '', title, ''] : [...brandBlock, '']
      const choices = PROVIDERS.map((provider, index) =>
        formatOptionRow(
          index === this.providerIndex,
          `${index + 1}.`,
          provider.label,
          provider.baseUrl ? theme.muted(provider.baseUrl.replace(/^https?:\/\//, '')) : '',
          measure,
        ),
      )
      return clip(choiceRows(head, choices, this.providerIndex, tail, height, this.rowMap, this.providerScroll), width)
    }

    const provider = PROVIDERS[this.providerIndex]!
    const summaryLine = `${theme.muted(`${t('setup.provider')}:`)} ${theme.heading(provider.label)}`
    const head = [title, summaryLine]

    if (this.step === 'model') {
      const visibleModels = this.filteredModels()
      const filterSuffix = this.modelFilter ? theme.brand(` · ⌕ "${plain(this.modelFilter)}"`) : ''
      const urlLine = `${theme.muted(plain(this.baseUrl))}${filterSuffix}`
      const maxIdx = visibleModels.length
      this.modelIndex = Math.max(0, Math.min(this.modelIndex, maxIdx))
      const choices = [
        ...visibleModels.map((preset, index) =>
          formatOptionRow(index === this.modelIndex, '', plain(preset.model), formatModelSpecBadge(preset, false, measure), measure),
        ),
        formatOptionRow(visibleModels.length === this.modelIndex, '', t('setup.modelManual'), '', measure),
      ]
      return clip(choiceRows([...head, urlLine, ''], choices, this.modelIndex, tail, height, this.rowMap, this.modelScroll), width)
    }

    const details: string[] = []
    if (this.step !== 'baseUrl' && this.baseUrl) details.push(`${theme.muted('Endpoint:')} ${theme.muted(plain(this.baseUrl))}`)
    if (this.editorLabel) details.push('', theme.heading(this.editorLabel))
    if (this.step === 'discovering') details.push('', `${theme.brand('✢')} ${theme.brand(t('setup.discovering'))}`)
    if (this.step === 'saving') details.push('', `${theme.brand('✢')} ${theme.brand(t('setup.saving'))}`)

    const body = [...head, ...details, ...tail]
    if (this.message && height < body.length) {
      return clip([`${theme.error(glyphs.cross)} ${theme.error(this.message)}`, ...head, ...details, hint].slice(0, Math.max(0, height)), width)
    }
    return clip(body.slice(0, Math.max(0, height)), width)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    if (this.step === 'provider') {
      if (this.providerIndex === idx) {
        this.baseUrl = PROVIDERS[idx]!.baseUrl
        this.enter('baseUrl', this.baseUrl)
      } else {
        this.providerIndex = idx
      }
      this.changed()
      return true
    }
    if (this.step === 'model') {
      const visibleModels = this.filteredModels()
      if (this.modelIndex === idx) {
        const model = visibleModels[idx]
        if (model) this.finish(model.model, model)
        else this.enter('manual', this.modelFilter)
      } else {
        this.modelIndex = idx
      }
      this.changed()
      return true
    }
    return false
  }

  handle(key: InputKey): void {
    if (this.disposed) return
    if (key.name === 'escape' && !key.paste) {
      if (this.step === 'model' && this.modelFilter) {
        this.modelFilter = ''
        this.modelIndex = 0
        this.changed()
        return
      }
      this.generation++
      this.message = null
      if (this.step === 'provider') return
      if (this.step === 'baseUrl') this.enter('provider')
      else if (this.step === 'apiKey') this.enter('baseUrl', this.baseUrl)
      else if (this.step === 'manual') this.enter(this.models.length ? 'model' : 'apiKey')
      else if (this.step === 'model' || this.step === 'discovering') this.enter('apiKey')
      this.changed()
      return
    }
    if (this.step === 'provider' || this.step === 'model') {
      if (key.paste && key.text) {
        const pastedClean = key.text.replace(/[\r\n]+/g, '').trim()
        if (this.step === 'provider' && /^https?:\/\//i.test(pastedClean)) {
          const matchedIdx = PROVIDERS.findIndex(p => p.baseUrl && pastedClean.startsWith(p.baseUrl))
          this.providerIndex = matchedIdx >= 0 ? matchedIdx : PROVIDERS.length - 1
          this.baseUrl = pastedClean.replace(/\/+$/, '')
          this.enter('baseUrl', this.baseUrl)
          this.changed()
          return
        }
        if (this.step === 'model' && pastedClean) {
          this.modelFilter += pastedClean
          this.modelIndex = 0
          this.changed()
          return
        }
        return
      }
      const providerStep = this.step === 'provider'
      const visibleModels = providerStep ? [] : this.filteredModels()
      const count = providerStep ? PROVIDERS.length : visibleModels.length + 1
      let selected = providerStep ? this.providerIndex : this.modelIndex
      if (key.name === 'up' || key.name === 'wheelup') selected = (selected + count - 1) % count
      else if (key.name === 'down' || key.name === 'wheeldown') selected = (selected + 1) % count
      else if (!providerStep && key.name === 'backspace' && this.modelFilter) {
        this.modelFilter = this.modelFilter.slice(0, -1)
        selected = 0
      } else if (!providerStep && key.ctrl && key.name === 'u' && this.modelFilter) {
        this.modelFilter = ''
        selected = 0
      } else if (!providerStep && key.name === 'text' && key.text && !key.ctrl && !key.alt) {
        this.modelFilter += key.text
        selected = 0
      }
      const numeric = providerStep && key.name === 'text' && !key.ctrl && !key.alt && /^[1-7]$/.test(key.text ?? '')
      if (numeric) selected = Number(key.text) - 1
      if (providerStep) this.providerIndex = selected
      else this.modelIndex = selected
      if (key.name === 'enter' || numeric) {
        if (providerStep) {
          this.baseUrl = PROVIDERS[selected]!.baseUrl
          this.enter('baseUrl', this.baseUrl)
        } else {
          const model = visibleModels[selected]
          if (model) this.finish(model.model, model)
          else this.enter('manual', this.modelFilter)
        }
      }
      this.changed()
      return
    }
    if (!this.editor) return
    if (key.name === 'enter' && !key.paste) {
      const rawTrimmed = this.editor.value.replace(/[\r\n]+/g, '').trim()
      if (!rawTrimmed) { this.message = t('setup.required'); this.changed(); return }
      if (this.step === 'baseUrl') {
        const baseUrl = rawTrimmed.replace(/\/+$/, '')
        if (!validBaseUrl(baseUrl)) { this.message = t('setup.invalidUrl'); this.changed(); return }
        this.baseUrl = baseUrl
        this.message = null
        this.enter('apiKey')
      } else if (this.step === 'apiKey') {
        this.apiKey = rawTrimmed.replace(/^bearer\s+/i, '').trim()
        this.discover()
      } else if (this.step === 'manual') {
        this.finish(rawTrimmed)
      }
    } else {
      this.editor = editInput(this.editor, key, this.width, { stripNewlines: true })
    }
    this.changed()
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.apiKey = ''
    this.editor = null
  }

  private enter(step: SetupStep, initial = ''): void {
    this.step = step
    this.editor = ['baseUrl', 'apiKey', 'manual'].includes(step) ? emptyEditor(initial) : null
  }

  private changed(): void { if (!this.disposed) this.callbacks.onChange() }

  private error(caught: unknown): string {
    let message = caught instanceof Error ? caught.message : String(caught)
    if (this.apiKey) message = message.split(this.apiKey).join('••••')
    return plain(message)
  }

  private discover(): void {
    const generation = ++this.generation
    const input = { provider: PROVIDERS[this.providerIndex]!.id, baseUrl: this.baseUrl, apiKey: this.apiKey }
    this.message = null
    this.models = []
    this.modelFilter = ''
    this.modelIndex = 0
    this.enter('discovering')
    void Promise.resolve().then(() => this.host.discoverModels(input)).then(result => {
      if (this.disposed || generation !== this.generation) return
      this.models = result.models.filter(model => model.model?.trim())
      if (result.error) this.message = t('setup.discoverFailed', { message: this.error(result.error) })
      this.enter(this.models.length ? 'model' : 'manual')
      this.changed()
    }, caught => {
      if (this.disposed || generation !== this.generation) return
      this.message = t('setup.discoverFailed', { message: this.error(caught) })
      this.enter('manual')
      this.changed()
    })
  }

  private finish(model: string, preset?: ModelPreset): void {
    this.enter('saving')
    this.message = null
    try {
      this.host.saveModelConnection({ provider: PROVIDERS[this.providerIndex]!.id, baseUrl: this.baseUrl, apiKey: this.apiKey, model }, preset)
      this.apiKey = ''
      this.callbacks.onClose()
    } catch (caught) {
      this.message = this.error(caught)
      this.enter('manual', model)
    }
    this.changed()
  }
}
