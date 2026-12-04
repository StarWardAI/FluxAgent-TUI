import type { ModelPreset } from '@fluxos/models/config'
import {
  SUBAGENT_MODEL_SLOTS,
  type SubAgentInspectDetail,
  type SubAgentInspectSummary,
  type SubAgentRoutingState,
  type SubAgentSlotDescriptor,
  type TerminalHost,
} from '../../host/terminalHost'
import { getLocale, t } from '../../i18n'
import { displayWidth, stripAnsi, truncateAnsi, wrapAnsi } from '../../terminal/index.js'
import { editInput } from '../editorInput.js'
import { emptyEditor, type EditorState } from '../editorModel.js'
import { cleanModelName, formatShortDuration } from '../format.js'
import type { InputKey } from '../input.js'
import { dashedRule, pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  ACTIVE_TASK,
  choiceRows,
  clip,
  formatModelSpecBadge,
  formatOptionRow,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

export type SubAgentsTab = 'inspector' | 'routing'

type SlotPickerEntry =
  | { kind: 'inherit' }
  | { kind: 'preset'; preset: ModelPreset }
  | { kind: 'custom'; model: string }

const SLOT_DESCRIPTIONS: Record<string, { zh: string; en: string }> = {
  fast: { zh: '快速档位（默认用于 explorer / verifier）', en: 'Fast tier (default for explorer & verifier)' },
  balanced: { zh: '均衡档位（默认用于 reviewer）', en: 'Balanced tier (default for reviewer)' },
  deep: { zh: '深度推理档位', en: 'Deep reasoning tier' },
  explorer: { zh: '代码路径追踪与取证子代理', en: 'Codebase explorer subagent' },
  reviewer: { zh: '缺陷与回归审查子代理', en: 'Code & diff reviewer subagent' },
  verifier: { zh: '构建、类型检查与测试验证子代理', en: 'Build, type-check & test verifier' },
  worker: { zh: '代码实现与修改执行子代理', en: 'Implementation worker subagent' },
}

function formatVerificationBadge(
  status: NonNullable<SubAgentInspectSummary['receipt']>['verificationStatus'],
  zh: boolean,
): string {
  switch (status) {
    case 'verified':
      return theme.ok(`${glyphs.tick} ${zh ? '已验证 (verified)' : 'verified'}`)
    case 'failed':
      return theme.error(`${glyphs.cross} ${zh ? '验证失败 (failed)' : 'failed'}`)
    case 'stale_after_edit':
      return theme.warning(`${glyphs.warn} ${zh ? '改动后待重验 (stale_after_edit)' : 'stale_after_edit'}`)
    default:
      return theme.muted(zh ? '未验证 (none)' : 'none')
  }
}

function buildFallbackRoutingState(host: TerminalHost): SubAgentRoutingState {
  const cfg = (host as { config?: { model?: string; subAgentModels?: Record<string, string> } }).config
  const mainModel = cfg?.model ?? ''
  const subAgentModels = { ...(cfg?.subAgentModels ?? {}) }
  const roleDefaultTiers: Record<string, SubAgentSlotDescriptor['defaultTier']> = {
    explorer: 'fast',
    reviewer: 'balanced',
    verifier: 'fast',
    worker: 'inherit',
  }
  const slots: SubAgentSlotDescriptor[] = SUBAGENT_MODEL_SLOTS.map(slot => {
    const isTier = slot === 'fast' || slot === 'balanced' || slot === 'deep'
    const defaultTier: SubAgentSlotDescriptor['defaultTier'] = isTier ? slot : (roleDefaultTiers[slot] ?? 'inherit')
    const configuredModel = subAgentModels[slot]?.trim() || undefined
    const inheritedTierModel = !isTier && defaultTier !== 'inherit' ? subAgentModels[defaultTier]?.trim() : undefined
    const effectiveModel = configuredModel || inheritedTierModel || mainModel
    return {
      slot,
      kind: isTier ? 'tier' : 'role',
      defaultTier,
      ...(configuredModel ? { configuredModel } : {}),
      effectiveModel,
      inherited: !configuredModel && !inheritedTierModel,
    }
  })
  return {
    mainModel,
    subAgentModels,
    slots,
    models: [],
  }
}

export class SubAgentsForm implements NativeForm {
  readonly kind = 'subagents' as const
  readonly stripEditorNewlines = true
  editor: EditorState | null = null
  readonly masked = false
  private tab: SubAgentsTab
  private items: SubAgentInspectSummary[] = []
  private selectedIndex = 0
  private detailItem: SubAgentInspectDetail | null = null
  private detailScroll = 0
  private followupTarget: SubAgentInspectSummary | null = null
  private routing: SubAgentRoutingState
  private routingLoading = true
  private slotIndex = 0
  private pickingSlot: string | null = null
  private pickerIndex = 0
  private message: string | null = null
  private width = 80
  private disposed = false
  private generation = 0
  private tickTimer?: ReturnType<typeof setInterval>
  private readonly unsubscribe?: () => void
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}
  private readonly slotScroll: ScrollWindowState = {}
  private readonly pickerScroll: ScrollWindowState = {}

  constructor(
    private readonly host: TerminalHost,
    private readonly callbacks: FormCallbacks,
    initialTab: SubAgentsTab = 'inspector',
  ) {
    this.tab = initialTab
    this.routing = buildFallbackRoutingState(host)
    this.refreshInspector()
    this.loadRouting()
    if (typeof (host as { subscribe?: TerminalHost['subscribe'] }).subscribe === 'function') {
      this.unsubscribe = host.subscribe(event => {
        if (this.disposed) return
        if (event.type === 'config') {
          this.loadRouting()
          this.changed()
          return
        }
        if (event.type === 'agent') {
          const tType = event.event.type
          if (tType.startsWith('subagent:') || tType.startsWith('runtime-task:') || tType === 'child-agent:update') {
            this.refreshInspector()
            this.changed()
          }
        }
      })
    }
  }

  get editorLabel(): string {
    if (this.followupTarget) {
      return t('subagents.followupPrompt', { name: plain(this.followupTarget.name || this.followupTarget.label) })
    }
    if (this.pickingSlot) {
      return t('subagents.filterModels', { slot: plain(this.pickingSlot) })
    }
    return ''
  }

  get footerHint(): string {
    if (this.followupTarget) return t('input.answerKeys')
    if (this.pickingSlot) return t('subagents.hintPickModel')
    if (this.tab === 'routing') return t('subagents.hintRouting')
    const closeSuffix = this.canCloseAgent(this.detailItem ?? this.items[this.selectedIndex])
      ? (getLocale() === 'zh-CN' ? ' · c 关闭' : ' · c close')
      : ''
    if (this.detailItem) return `${t('subagents.hintDetail')}${closeSuffix}`
    return `${t('subagents.hintBrowse')}${closeSuffix}`
  }

  private canCloseAgent(target: SubAgentInspectSummary | undefined): boolean {
    if (!target) return false
    if (target.canClose !== undefined) return target.canClose
    return !ACTIVE_TASK.has(target.status) && Boolean(target.canFollowup || target.agentId)
  }

  private syncLiveTicker(): void {
    const hasRunning = !this.disposed && this.items.some(item => ACTIVE_TASK.has(item.status))
    if (hasRunning) {
      if (!this.tickTimer) {
        this.tickTimer = setInterval(() => {
          if (this.disposed) {
            this.stopLiveTicker()
            return
          }
          this.refreshInspector()
          this.changed()
        }, 1_000)
        this.tickTimer.unref?.()
      }
    } else {
      this.stopLiveTicker()
    }
  }

  private stopLiveTicker(): void {
    if (this.tickTimer !== undefined) {
      clearInterval(this.tickTimer)
      this.tickTimer = undefined
    }
  }

  private refreshInspector(): void {
    if (typeof this.host.listSubAgentDetails === 'function') {
      try {
        this.items = this.host.listSubAgentDetails()
      } catch {
        this.items = []
      }
    }
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, this.items.length - 1)))
    if (this.detailItem && typeof this.host.readSubAgentDetail === 'function') {
      const updated = this.host.readSubAgentDetail(this.detailItem.id)
      if (updated) this.detailItem = updated
    }
    this.syncLiveTicker()
  }

  private loadRouting(): void {
    const gen = ++this.generation
    if (typeof this.host.subAgentRoutingState !== 'function') {
      this.routingLoading = false
      this.routing = buildFallbackRoutingState(this.host)
      return
    }
    this.routingLoading = true
    void Promise.resolve()
      .then(() => this.host.subAgentRoutingState())
      .then(
        state => {
          if (this.disposed || gen !== this.generation) return
          this.routing = state
          this.routingLoading = false
          this.slotIndex = Math.max(0, Math.min(this.slotIndex, Math.max(0, state.slots.length - 1)))
          this.changed()
        },
        caught => {
          if (this.disposed || gen !== this.generation) return
          this.routingLoading = false
          this.message = plain(caught instanceof Error ? caught.message : String(caught))
          this.changed()
        },
      )
  }

  private renderTabHeader(measure: number): string {
    const zh = getLocale() === 'zh-CN'
    const runningCount = this.items.filter(item => ACTIVE_TASK.has(item.status)).length
    const inspectorLabel = `${t('subagents.tabInspector')}${this.items.length ? ` (${this.items.length})` : ''}`
    const routingLabel = t('subagents.tabRouting')
    const tab1 = this.tab === 'inspector' ? theme.focusBold(`[1 ${inspectorLabel}]`) : theme.muted(` 1 ${inspectorLabel} `)
    const tab2 = this.tab === 'routing' ? theme.focusBold(`[2 ${routingLabel}]`) : theme.muted(` 2 ${routingLabel} `)
    const left = `${theme.brandBold(`◈ ${t('subagents.title')}`)}  ${tab1} ${tab2}`
    const right = this.tab === 'inspector'
      ? (this.items.length
          ? theme.muted(zh ? `${runningCount} 运行中 · 共 ${this.items.length} 个` : `${runningCount} running · ${this.items.length} total`)
          : '')
      : (this.routing.mainModel ? theme.muted(`${zh ? '主模型' : 'main'}: ${cleanModelName(plain(this.routing.mainModel))}`) : '')
    return pairedLine(left, right, measure)
  }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const limit = Math.max(0, Math.floor(height))
    if (!limit) return []
    const measure = Math.max(1, width)
    this.width = Math.max(1, measure - 2)

    if (this.pickingSlot) {
      return this.renderSlotPickerRows(measure, limit)
    }
    if (this.tab === 'routing') {
      return this.renderRoutingRows(measure, limit)
    }
    if (this.detailItem) {
      return this.renderDetailRows(this.detailItem, measure, limit)
    }
    return this.renderInspectorListRows(measure, limit)
  }

  private renderInspectorListRows(measure: number, limit: number): string[] {
    const zh = getLocale() === 'zh-CN'
    const head = [this.renderTabHeader(measure), '']
    const errTail = this.message ? ['', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []
    if (!this.items.length) {
      return clip([...head, theme.muted(t('subagents.empty')), ...errTail].slice(0, limit), measure)
    }

    const choices = this.items.map((item, idx) => {
      const selected = idx === this.selectedIndex
      const indicator = selected ? theme.focus(glyphs.prompt) : ' '
      const dot = ACTIVE_TASK.has(item.status)
        ? theme.ok(glyphs.dot)
        : item.status === 'completed'
          ? theme.ok(glyphs.tick)
          : item.status === 'failed'
            ? theme.error(glyphs.cross)
            : theme.muted(glyphs.hollowDot)
      const displayName = item.name ? `${plain(item.name)} · ${plain(item.roleId)}` : `${plain(item.label)} (${plain(item.roleId)})`
      const modelTag = item.model ? cleanModelName(plain(item.model)) : ''
      const receiptParts: string[] = []
      if (item.receipt) {
        receiptParts.push(item.receipt.verificationStatus)
        if (item.receipt.changedFiles.length > 0) {
          receiptParts.push(zh ? `${item.receipt.changedFiles.length} 文件` : `${item.receipt.changedFiles.length} file${item.receipt.changedFiles.length === 1 ? '' : 's'}`)
        }
      }
      const liveElapsedMs = ACTIVE_TASK.has(item.status) && !item.endedAt && item.startedAt > 0
        ? Math.max(item.elapsedMs, Date.now() - item.startedAt)
        : item.elapsedMs
      const metaParts = [
        ...(modelTag && measure >= 68 ? [modelTag] : []),
        ...(receiptParts.length ? [receiptParts.join(' · ')] : []),
        ...(item.turns > 0 ? [`${item.turns}t`] : []),
        `${plain(item.status)} · ${formatShortDuration(liveElapsedMs)}`,
      ]
      const meta = theme.muted(metaParts.join(' · '))
      const leftBudget = Math.max(8, measure - 4 - displayWidth(meta) - 3)
      const fittedTitle = truncateAnsi(displayName, leftBudget, '…')
      const left = `${indicator} ${dot} ${selected ? theme.focusBold(fittedTitle) : fittedTitle}`
      return pairedLine(left, meta, measure)
    })

    const focused = this.items[this.selectedIndex]
    const tail: string[] = []
    if (focused && !this.message && limit >= 8 && measure >= 46) {
      const previewText = plain(focused.summaryPreview || focused.objective)
      if (previewText) {
        tail.push('', truncateAnsi(`  ${theme.muted('↳')} ${theme.muted(previewText)}`, measure, '…'))
      }
    }
    tail.push(...errTail)

    return clip(choiceRows(head, choices, this.selectedIndex, tail, limit, this.rowMap, this.listScroll), measure)
  }

  private renderDetailRows(detail: SubAgentInspectDetail, measure: number, limit: number): string[] {
    const zh = getLocale() === 'zh-CN'
    const header = this.renderTabHeader(measure)
    const nameTitle = detail.name ? `${plain(detail.name)} (${plain(detail.roleId)})` : `${plain(detail.label)} (${plain(detail.roleId)})`
    const liveDetailElapsedMs = ACTIVE_TASK.has(detail.status) && !detail.endedAt && detail.startedAt > 0
      ? Math.max(detail.elapsedMs, Date.now() - detail.startedAt)
      : detail.elapsedMs
    const subParts = [
      plain(detail.status),
      ...(detail.model ? [cleanModelName(plain(detail.model))] : []),
      ...(detail.turns > 0 ? [zh ? `${detail.turns} 轮` : `${detail.turns} turns`] : []),
      formatShortDuration(liveDetailElapsedMs),
      ...(detail.worktreeBranch ? [`⎇ ${plain(detail.worktreeBranch)}`] : []),
    ]
    const bodyLines: string[] = [
      pairedLine(`  ${theme.focusBold(nameTitle)}`, theme.muted(subParts.join(' · ')), measure),
      dashedRule(measure, theme.muted),
    ]

    for (const line of wrapAnsi(`${theme.muted(zh ? '目标：' : 'Objective: ')}${plain(detail.objective)}`, Math.max(12, measure - 4))) {
      bodyLines.push(`  ${line}`)
    }

    if (detail.receipt) {
      bodyLines.push('')
      const receipt = detail.receipt
      const vBadge = formatVerificationBadge(receipt.verificationStatus, zh)
      const deadEndsSuffix = receipt.deadEndsCount > 0 ? theme.muted(` · deadEnds: ${receipt.deadEndsCount}`) : ''
      bodyLines.push(`  ${theme.heading('Receipt')} · ${theme.muted('verificationStatus:')} ${vBadge}${deadEndsSuffix}`)
      if (receipt.verificationSummary) {
        bodyLines.push(`  ${theme.muted('  verification: ')}${plain(receipt.verificationSummary)}`)
      }
      const filesList = receipt.changedFiles.length > 0 ? receipt.changedFiles.map(plain).join(', ') : (zh ? '无 (none)' : 'none')
      for (const line of wrapAnsi(`${theme.muted(`  changedFiles (${receipt.changedFiles.length}): `)}${theme.code(filesList)}`, Math.max(12, measure - 4))) {
        bodyLines.push(`  ${line}`)
      }
      if (receipt.worktree) {
        bodyLines.push(`  ${theme.muted('  worktree: ')}${plain(receipt.worktree.branchName)} (${plain(receipt.worktree.headSha.slice(0, 8))})`)
      }
    }

    const summaryText = detail.finalText || detail.summaryPreview || detail.error
    if (summaryText) {
      bodyLines.push('')
      bodyLines.push(`  ${theme.heading(zh ? '对话摘要' : 'Summary')}`)
      for (const rawLine of summaryText.split(/\r?\n/).slice(0, 24)) {
        const cleaned = stripAnsi(rawLine).trimEnd()
        if (!cleaned) continue
        for (const wrapped of wrapAnsi(cleaned, Math.max(12, measure - 6))) {
          bodyLines.push(`    ${wrapped}`)
        }
      }
    }

    if (detail.transcript.length > 0) {
      bodyLines.push('')
      bodyLines.push(`  ${theme.heading(zh ? `执行轨迹 (${detail.transcript.length})` : `Transcript (${detail.transcript.length})`)}`)
      for (const entry of detail.transcript.slice(-80)) {
        const prefix = entry.kind === 'user'
          ? theme.focus('▸ ')
          : entry.kind === 'assistant'
            ? theme.brand('◆ ')
            : entry.kind === 'tool_call'
              ? theme.muted('⚙ ')
              : entry.kind === 'error'
                ? theme.error(`${glyphs.cross} `)
                : theme.muted('↳ ')
        const lineText = truncateAnsi(plain(entry.text), Math.max(10, measure - 8), '…')
        bodyLines.push(`    ${prefix}${entry.kind === 'error' ? theme.error(lineText) : lineText}`)
      }
    }

    if (this.message) {
      bodyLines.push('', `  ${theme.error(glyphs.cross)} ${theme.error(this.message)}`)
    }

    const chromeHeight = limit >= 3 ? 2 : 1
    const viewportBudget = Math.max(1, limit - chromeHeight)
    const maxScroll = Math.max(0, bodyLines.length - viewportBudget)
    this.detailScroll = Math.max(0, Math.min(this.detailScroll, maxScroll))
    const visibleBody = bodyLines.slice(this.detailScroll, this.detailScroll + viewportBudget)
    const topRows = limit >= 3 ? [header, ''] : [header]
    return clip([...topRows, ...visibleBody].slice(0, limit), measure)
  }

  private renderRoutingRows(measure: number, limit: number): string[] {
    const zh = getLocale() === 'zh-CN'
    const head = [this.renderTabHeader(measure), '']
    const slots = this.routing.slots
    const mainClean = this.routing.mainModel ? cleanModelName(plain(this.routing.mainModel)) : ''

    const choices = slots.map((slot, idx) => {
      const selected = idx === this.slotIndex
      const kindTag = slot.kind === 'tier'
        ? (zh ? '档位' : 'tier')
        : (zh ? '角色' : 'role')
      const desc = SLOT_DESCRIPTIONS[slot.slot]
      const descSuffix = desc && measure >= 86 ? theme.muted(` · ${zh ? desc.zh : desc.en}`) : ''
      const label = `${slot.slot}${theme.muted(` [${kindTag}]`)}${descSuffix}`

      let bindingBadge: string
      if (slot.configuredModel) {
        bindingBadge = theme.ok(`${glyphs.tick} ${cleanModelName(plain(slot.configuredModel))}`)
      } else if (!slot.inherited && slot.effectiveModel && slot.effectiveModel !== this.routing.mainModel) {
        bindingBadge = theme.muted(`${t('subagents.inheritModel')} → ${cleanModelName(plain(slot.effectiveModel))}`)
      } else {
        bindingBadge = theme.muted(`${t('subagents.inheritModel')}${mainClean ? ` (${mainClean})` : ''}`)
      }
      return formatOptionRow(selected, `${idx + 1}.`, label, bindingBadge, measure)
    })

    const tail: string[] = []
    if (this.routingLoading && !this.routing.models.length) {
      tail.push('', `  ${theme.brand('✢')} ${theme.muted(t('model.loading'))}`)
    }
    if (this.message) {
      tail.push('', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`)
    }
    return clip(choiceRows(head, choices, this.slotIndex, tail, limit, this.rowMap, this.slotScroll), measure)
  }

  private pickerEntries(): SlotPickerEntry[] {
    const needle = (this.editor?.value ?? '').trim()
    const lower = needle.toLocaleLowerCase()
    const entries: SlotPickerEntry[] = []
    if (!lower || 'inherit main model default reset 继承主模型'.includes(lower)) {
      entries.push({ kind: 'inherit' })
    }
    for (const preset of this.routing.models) {
      const hay = [preset.model, preset.description ?? '', preset.provider ?? ''].join(' ').toLocaleLowerCase()
      if (!lower || hay.includes(lower)) {
        entries.push({ kind: 'preset', preset })
      }
    }
    if (needle && !entries.some(e => (e.kind === 'preset' && e.preset.model.toLocaleLowerCase() === lower) || (e.kind === 'inherit' && lower === 'inherit'))) {
      entries.push({ kind: 'custom', model: needle })
    }
    return entries
  }

  private renderSlotPickerRows(measure: number, limit: number): string[] {
    const slotName = this.pickingSlot!
    const slotInfo = this.routing.slots.find(item => item.slot === slotName)
    const currentConfigured = slotInfo?.configuredModel
    const mainClean = this.routing.mainModel ? cleanModelName(plain(this.routing.mainModel)) : ''
    const head = [
      pairedLine(
        `${theme.focusBold(`${t('subagents.tabRouting')} · ${plain(slotName)}`)}`,
        currentConfigured ? theme.ok(cleanModelName(plain(currentConfigured))) : theme.muted(t('subagents.inheritModel')),
        measure,
      ),
      '',
    ]
    const entries = this.pickerEntries()
    this.pickerIndex = Math.max(0, Math.min(this.pickerIndex, Math.max(0, entries.length - 1)))

    const choices = entries.map((entry, idx) => {
      const selected = idx === this.pickerIndex
      if (entry.kind === 'inherit') {
        const isCurrent = !currentConfigured
        const metaParts = [
          ...(mainClean ? [theme.muted(mainClean)] : []),
          ...(isCurrent ? [theme.ok(`${glyphs.tick} ${t('model.current')}`)] : []),
        ]
        return formatOptionRow(selected, '', t('subagents.inheritModel'), metaParts.join('  '), measure)
      }
      if (entry.kind === 'preset') {
        const isCurrent = entry.preset.model === currentConfigured
        return formatOptionRow(selected, '', plain(entry.preset.model), formatModelSpecBadge(entry.preset, isCurrent, measure), measure)
      }
      return formatOptionRow(selected, '+', plain(entry.model), '', measure)
    })

    const tail = this.message ? ['', `${theme.error(glyphs.cross)} ${theme.error(this.message)}`] : []
    return clip(choiceRows(head, choices, this.pickerIndex, tail, limit, this.rowMap, this.pickerScroll), measure)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    if (relRow === 0 && !this.pickingSlot && !this.followupTarget) {
      this.tab = this.tab === 'inspector' ? 'routing' : 'inspector'
      this.detailItem = null
      this.message = null
      this.changed()
      return true
    }
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false

    if (this.pickingSlot) {
      const entries = this.pickerEntries()
      const chosen = entries[idx]
      if (!chosen) return false
      if (this.pickerIndex === idx) this.commitPickerChoice(chosen)
      else {
        this.pickerIndex = idx
        this.changed()
      }
      return true
    }

    if (this.tab === 'routing') {
      const slot = this.routing.slots[idx]
      if (!slot) return false
      if (this.slotIndex === idx) this.openSlotPicker(slot)
      else {
        this.slotIndex = idx
        this.changed()
      }
      return true
    }

    if (!this.detailItem) {
      const item = this.items[idx]
      if (!item) return false
      if (this.selectedIndex === idx) this.openDetail(item)
      else {
        this.selectedIndex = idx
        this.changed()
      }
      return true
    }
    return false
  }

  private openDetail(item: SubAgentInspectSummary): void {
    this.message = null
    this.detailScroll = 0
    this.detailItem = typeof this.host.readSubAgentDetail === 'function'
      ? (this.host.readSubAgentDetail(item.id) ?? { ...item, transcript: [] })
      : { ...item, transcript: [] }
    this.changed()
  }

  private openSlotPicker(slot: SubAgentSlotDescriptor): void {
    this.message = null
    this.pickingSlot = slot.slot
    this.editor = emptyEditor('')
    const entries = this.pickerEntries()
    const matchIdx = slot.configuredModel
      ? entries.findIndex(e => e.kind === 'preset' && e.preset.model === slot.configuredModel)
      : 0
    this.pickerIndex = matchIdx >= 0 ? matchIdx : 0
    this.changed()
  }

  private commitPickerChoice(entry: SlotPickerEntry): void {
    const slot = this.pickingSlot
    if (!slot) return
    const targetModel = entry.kind === 'inherit' ? null : entry.kind === 'preset' ? entry.preset.model : entry.model
    if (this.applySlotBinding(slot, targetModel)) {
      this.pickingSlot = null
      this.editor = null
    }
    this.changed()
  }

  private applySlotBinding(slot: string, model: string | null): boolean {
    this.message = null
    try {
      const nextMap = this.host.setSubAgentModelSlot(slot, model)
      this.routing = {
        ...this.routing,
        subAgentModels: nextMap,
        slots: this.routing.slots.map(item => {
          if (item.slot !== slot) return item
          const configured = nextMap[slot]?.trim() || undefined
          return {
            ...item,
            configuredModel: configured,
            effectiveModel: configured || this.routing.mainModel,
            inherited: !configured,
          }
        }),
      }
      this.loadRouting()
      if (model) {
        this.callbacks.onNotice?.(t('subagents.slotSaved', { slot: plain(slot), model: plain(model) }))
      } else {
        this.callbacks.onNotice?.(t('subagents.slotReset', { slot: plain(slot) }))
      }
      return true
    } catch (caught) {
      this.message = plain(caught instanceof Error ? caught.message : String(caught))
      return false
    }
  }

  private stopAgent(target: SubAgentInspectSummary): void {
    if (!target.canStop) return
    this.message = null
    void Promise.resolve()
      .then(() => this.host.stopSubAgent(target.id))
      .then(
        () => {
          if (this.disposed) return
          this.callbacks.onNotice?.(t('subagents.stopped', { name: plain(target.name || target.label) }))
          this.refreshInspector()
          this.changed()
        },
        caught => {
          if (this.disposed) return
          this.message = plain(caught instanceof Error ? caught.message : String(caught))
          this.changed()
        },
      )
  }

  private closeAgent(target: SubAgentInspectSummary): void {
    if (!this.canCloseAgent(target)) return
    const closeFn = (this.host as { closeSubAgent?: TerminalHost['closeSubAgent'] }).closeSubAgent
    if (typeof closeFn !== 'function') return
    this.message = null
    const zh = getLocale() === 'zh-CN'
    const label = plain(target.name || target.label)
    void Promise.resolve()
      .then(() => closeFn.call(this.host, target.agentId ?? target.id))
      .then(
        () => {
          if (this.disposed) return
          this.callbacks.onNotice?.(zh ? `已关闭子代理：${label}` : `Closed subagent: ${label}`)
          this.refreshInspector()
          if (this.detailItem && (this.detailItem.id === target.id || (target.agentId && this.detailItem.agentId === target.agentId))) {
            this.detailItem = { ...this.detailItem, canFollowup: false, canClose: false }
          }
          this.changed()
        },
        caught => {
          if (this.disposed) return
          this.message = plain(caught instanceof Error ? caught.message : String(caught))
          this.changed()
        },
      )
  }

  handle(key: InputKey): void {
    if (this.disposed) return

    if (this.followupTarget && this.editor) {
      if (key.name === 'escape' && !key.paste) {
        this.followupTarget = null
        this.editor = null
        this.message = null
        this.changed()
        return
      }
      if (key.name === 'enter' && !key.paste) {
        const text = this.editor.value.replace(/[\r\n]+/g, ' ').trim()
        if (!text) {
          this.message = t('setup.required')
          this.changed()
          return
        }
        const target = this.followupTarget
        try {
          this.host.followupSubAgent(target.agentId ?? target.id, text)
          this.followupTarget = null
          this.editor = null
          this.message = null
          this.callbacks.onNotice?.(t('subagents.followupSent', { name: plain(target.name || target.label) }))
          this.refreshInspector()
        } catch (caught) {
          this.message = plain(caught instanceof Error ? caught.message : String(caught))
        }
        this.changed()
        return
      }
      this.editor = editInput(this.editor, key, this.width, { stripNewlines: true })
      this.changed()
      return
    }

    if (this.pickingSlot && this.editor) {
      if (key.name === 'escape' && !key.paste) {
        this.pickingSlot = null
        this.editor = null
        this.message = null
        this.changed()
        return
      }
      const entries = this.pickerEntries()
      const move = { up: -1, wheelup: -1, down: 1, wheeldown: 1, pageup: -8, pagedown: 8 }[key.name as 'up']
      if (move !== undefined && !key.paste) {
        if (entries.length) {
          this.pickerIndex = Math.max(0, Math.min(entries.length - 1, this.pickerIndex + move))
        }
        this.changed()
        return
      }
      if (key.name === 'enter' && !key.paste) {
        const chosen = entries[this.pickerIndex]
        if (chosen) this.commitPickerChoice(chosen)
        return
      }
      const prev = this.editor.value
      this.editor = editInput(this.editor, key, this.width, { stripNewlines: true })
      if (this.editor.value !== prev) this.pickerIndex = 0
      this.changed()
      return
    }

    if (key.paste) return

    if (key.name === 'tab') {
      this.tab = this.tab === 'inspector' ? 'routing' : 'inspector'
      this.detailItem = null
      this.message = null
      this.changed()
      return
    }

    if (this.tab === 'routing') {
      if (key.name === 'escape') {
        this.callbacks.onClose()
        return
      }
      if (key.name === 'left') {
        this.tab = 'inspector'
        this.message = null
        this.changed()
        return
      }
      const slots = this.routing.slots
      if (!slots.length) return
      if (key.name === 'up' || key.name === 'wheelup') {
        this.slotIndex = (this.slotIndex + slots.length - 1) % slots.length
      } else if (key.name === 'down' || key.name === 'wheeldown') {
        this.slotIndex = (this.slotIndex + 1) % slots.length
      } else if (key.name === 'text' && !key.ctrl && !key.alt && /^[1-9]$/.test(key.text ?? '')) {
        const idx = Number(key.text) - 1
        if (idx >= 0 && idx < slots.length) this.slotIndex = idx
      } else if (key.name === 'enter') {
        const slot = slots[this.slotIndex]
        if (slot) this.openSlotPicker(slot)
        return
      } else if (
        (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'r' || key.text === 'R'))
        || key.name === 'backspace'
        || key.name === 'delete'
      ) {
        const slot = slots[this.slotIndex]
        if (slot) this.applySlotBinding(slot.slot, null)
      }
      this.changed()
      return
    }

    // Inspector tab
    if (this.detailItem) {
      if (key.name === 'escape' || key.name === 'backspace') {
        this.detailItem = null
        this.message = null
        this.changed()
        return
      }
      if (key.name === 'up' || key.name === 'wheelup') this.detailScroll = Math.max(0, this.detailScroll - 2)
      else if (key.name === 'down' || key.name === 'wheeldown') this.detailScroll += 2
      else if (key.name === 'pageup') this.detailScroll = Math.max(0, this.detailScroll - 8)
      else if (key.name === 'pagedown') this.detailScroll += 8
      else if (key.name === 'home') this.detailScroll = 0
      else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'f' || key.text === 'F') && this.detailItem.canFollowup) {
        this.followupTarget = this.detailItem
        this.editor = emptyEditor('')
        this.message = null
      } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'k' || key.text === 'x') && this.detailItem.canStop) {
        this.stopAgent(this.detailItem)
      } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'c' || key.text === 'C') && this.canCloseAgent(this.detailItem)) {
        this.closeAgent(this.detailItem)
      }
      this.changed()
      return
    }

    if (key.name === 'escape') {
      this.callbacks.onClose()
      return
    }
    if (key.name === 'right') {
      this.tab = 'routing'
      this.message = null
      this.changed()
      return
    }

    const active = this.items[this.selectedIndex]
    if (key.name === 'up' || key.name === 'wheelup') {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1)
    } else if (key.name === 'down' || key.name === 'wheeldown') {
      this.selectedIndex = Math.min(Math.max(0, this.items.length - 1), this.selectedIndex + 1)
    } else if (key.name === 'enter' && active) {
      this.openDetail(active)
      return
    } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'f' || key.text === 'F') && active?.canFollowup) {
      this.followupTarget = active
      this.editor = emptyEditor('')
      this.message = null
    } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'k' || key.text === 'x') && active?.canStop) {
      this.stopAgent(active)
    } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'c' || key.text === 'C') && this.canCloseAgent(active)) {
      this.closeAgent(active!)
    } else if (key.name === 'text' && !key.ctrl && !key.alt && (key.text === 'm' || key.text === 'M')) {
      this.tab = 'routing'
      this.message = null
    }
    this.changed()
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.editor = null
    this.stopLiveTicker()
    this.unsubscribe?.()
  }

  private changed(): void {
    if (!this.disposed) this.callbacks.onChange()
  }
}

export function createSubAgentsForm(
  host: TerminalHost,
  callbacks: FormCallbacks,
  initialTab: SubAgentsTab = 'inspector',
): SubAgentsForm {
  return new SubAgentsForm(host, callbacks, initialTab)
}
