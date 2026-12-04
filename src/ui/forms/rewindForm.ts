import { basename } from 'node:path'
import { summarizeTurnRangeDiff, type RewindMode, type TerminalHost, type TurnDiffStats } from '../../host/terminalHost'
import { splitShellContext } from '../../host/shellContext'
import { getLocale, t } from '../../i18n'
import { displayWidth, stripAnsi, truncateAnsi, wrapAnsi } from '../../terminal/index.js'
import type { EditorState } from '../editorModel.js'
import { cleanPreviewSnippet, formatRelativeAge } from '../format.js'
import type { InputKey } from '../input.js'
import { pairedLine } from '../layout.js'
import { glyphs, theme } from '../theme.js'
import {
  choiceRows,
  clampWindowStart,
  clip,
  formatOptionRow,
  padRightCell,
  plain,
  type FormCallbacks,
  type NativeForm,
  type ScrollWindowState,
} from './formPrimitives.js'

const MUTATING_TOOLS = new Set(['write_file', 'replace_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file'])

interface RewindEntry {
  id: string
  promptNumber: number
  timestamp: number
  text: string
  fullText: string
  isBash: boolean
  droppedTurns: number
  turnEdits: number
  droppedEdits: number
  turnDiff: TurnDiffStats
  restoreDiff: TurnDiffStats
  replyPreview: string
}

interface RewindConfirmOption {
  key: RewindMode | 'cancel'
  label: string
  description: string
}

function shortRewindFile(filePath: string): string {
  return displayWidth(filePath) <= 28 ? filePath : basename(filePath)
}

function formatDiffCounts(insertions: number, deletions: number): string {
  const parts: string[] = []
  if (insertions > 0) parts.push(theme.add(`+${insertions}`))
  if (deletions > 0) parts.push(theme.remove(`-${deletions}`))
  return parts.join(' ')
}

function formatTurnDiffInline(stats: TurnDiffStats, fallbackEdits: number, zh: boolean, selected: boolean): string {
  const count = stats.filesChanged.length
  if (count === 0) {
    if (fallbackEdits > 0) {
      const label = zh ? `${fallbackEdits} 处文件改动` : `${fallbackEdits} file edit${fallbackEdits === 1 ? '' : 's'}`
      return selected ? theme.focus(label) : theme.muted(label)
    }
    return theme.muted(zh ? '无代码变更' : 'No code changes')
  }
  const filesLabel = count === 1
    ? shortRewindFile(stats.filesChanged[0]!)
    : count === 2
      ? `${shortRewindFile(stats.filesChanged[0]!)}, ${shortRewindFile(stats.filesChanged[1]!)}`
      : zh ? `${count} 个文件变更` : `${count} files changed`
  const styledFiles = selected ? theme.code(filesLabel) : theme.muted(filesLabel)
  const counts = formatDiffCounts(stats.insertions, stats.deletions)
  return counts ? `${styledFiles} ${counts}` : styledFiles
}

function formatRestoreImpactLine(stats: TurnDiffStats, zh: boolean): string {
  const count = stats.filesChanged.length
  const fileText = count === 1
    ? theme.code(shortRewindFile(stats.filesChanged[0]!))
    : count === 2
      ? theme.code(`${shortRewindFile(stats.filesChanged[0]!)}, ${shortRewindFile(stats.filesChanged[1]!)}`)
      : theme.code(zh ? `${count} 个文件` : `${count} files`)
  const counts = formatDiffCounts(stats.insertions, stats.deletions)
  const countsSuffix = counts ? ` (${counts})` : ''
  const skippedSuffix = stats.unrestorableFiles > 0
    ? theme.warning(zh ? ` · 另有 ${stats.unrestorableFiles} 个文件无快照保留不变` : ` · ${stats.unrestorableFiles} without snapshot kept`)
    : ''
  return zh
    ? `${theme.muted('代码影响：')}将还原 ${fileText}${countsSuffix}${skippedSuffix}`
    : `${theme.muted('Code: ')}Restores ${fileText}${countsSuffix}${skippedSuffix}`
}

export class RewindForm implements NativeForm {
  readonly kind = 'rewind' as const
  editor: EditorState | null = null
  readonly masked = false
  readonly editorLabel = ''
  private readonly messages: RewindEntry[]
  private selected = 0
  private confirming: RewindEntry | null = null
  private confirmIndex = 0
  private disposed = false
  private readonly rowMap = new Map<number, number>()
  private readonly listScroll: ScrollWindowState = {}
  private readonly confirmScroll: ScrollWindowState = {}

  constructor(host: TerminalHost, private readonly callbacks: FormCallbacks) {
    const allTurns = host.turns()
    const workspacePath = (host as { workspacePath?: string }).workspacePath ?? ''
    const userIndices: number[] = []
    for (let idx = 0; idx < allTurns.length; idx++) {
      const turn = allTurns[idx]!
      if (turn.role === 'user' && !turn.metadata?.internal) userIndices.push(idx)
    }

    const entries: RewindEntry[] = []
    for (let pos = 0; pos < userIndices.length; pos++) {
      const idx = userIndices[pos]!
      const nextUserIdx = userIndices[pos + 1] ?? allTurns.length
      const turn = allTurns[idx]!
      const rawText = splitShellContext(turn.content).text
      const cleanFull = stripAnsi(rawText.replace(/\r\n?/g, '\n')).trim()
      const isBash = rawText.trimStart().startsWith('!')
      let turnEdits = 0
      let droppedEdits = 0
      let replyPreview = ''

      for (let j = idx + 1; j < nextUserIdx; j++) {
        const stepTurn = allTurns[j]!
        if (stepTurn.role === 'assistant' && !replyPreview && stepTurn.content.trim()) {
          replyPreview = cleanPreviewSnippet(stepTurn.content, 110)
        }
        for (const call of stepTurn.toolCalls ?? []) {
          if (MUTATING_TOOLS.has(call.name)) turnEdits++
        }
      }
      for (let j = idx; j < allTurns.length; j++) {
        for (const call of allTurns[j]!.toolCalls ?? []) {
          if (MUTATING_TOOLS.has(call.name)) droppedEdits++
        }
      }

      const nextTurnId = userIndices[pos + 1] !== undefined ? allTurns[userIndices[pos + 1]!]!.id : undefined
      const turnDiff = typeof host.inspectRewindDiff === 'function'
        ? host.inspectRewindDiff(turn.id, nextTurnId)
        : summarizeTurnRangeDiff(allTurns, workspacePath, idx, nextUserIdx)
      const restoreDiff = typeof host.inspectRewindDiff === 'function'
        ? host.inspectRewindDiff(turn.id)
        : summarizeTurnRangeDiff(allTurns, workspacePath, idx, allTurns.length)

      entries.push({
        id: turn.id,
        promptNumber: pos + 1,
        timestamp: turn.timestamp,
        text: plain(rawText),
        fullText: cleanFull,
        isBash,
        droppedTurns: userIndices.length - pos,
        turnEdits,
        droppedEdits,
        turnDiff,
        restoreDiff,
        replyPreview,
      })
    }

    this.messages = entries
    // Focus the most recent user message right above `(current)`, matching Claude Code.
    this.selected = Math.max(0, entries.length - 1)
  }

  get footerHint(): string {
    return t(this.confirming ? 'rewind.confirmHint' : 'rewind.hint')
  }

  private buildConfirmOptions(entry: RewindEntry, zh: boolean): RewindConfirmOption[] {
    if (entry.restoreDiff.restorableFiles > 0) {
      return [
        {
          key: 'both',
          label: zh ? '恢复代码与对话' : 'Restore code and conversation',
          description: zh ? '回退对话历史，并将工作区文件还原至此消息之前' : 'Rewind conversation and restore workspace files',
        },
        {
          key: 'conversation',
          label: zh ? '仅恢复对话' : 'Restore conversation',
          description: zh ? '仅撤回后续对话历史，保留当前磁盘代码不变' : 'Rewind conversation only; keep current files',
        },
        {
          key: 'code',
          label: zh ? '仅恢复代码' : 'Restore code',
          description: zh ? '仅还原工作区文件改动，保留完整对话记录' : 'Restore workspace files only; keep conversation',
        },
        {
          key: 'cancel',
          label: zh ? '放弃并退出' : 'Never mind',
          description: zh ? '不做任何修改，直接返回会话' : 'Return to session without changes',
        },
      ]
    }
    return [
      {
        key: 'conversation',
        label: zh ? '恢复对话' : 'Restore conversation',
        description: zh ? '撤回此条及后续对话，并将原提问放回输入框' : 'Rewind to before this message and restore prompt to input',
      },
      {
        key: 'cancel',
        label: zh ? '放弃并退出' : 'Never mind',
        description: zh ? '不做任何修改，直接返回会话' : 'Return to session without changes',
      },
    ]
  }

  rows(width: number, height: number): string[] {
    this.rowMap.clear()
    const limit = Math.max(0, Math.floor(height))
    if (!limit) return []
    const tableW = Math.max(1, width)
    const locale = getLocale()
    const zh = locale === 'zh-CN'
    const now = Date.now()
    const topRule = theme.focus(glyphs.rule.repeat(tableW))

    if (!this.messages.length) {
      return clip([topRule, theme.focusBold(t('rewind.title')), '', theme.muted(t('rewind.empty'))].slice(0, limit), width)
    }

    if (this.confirming) {
      return this.renderConfirmRows(this.confirming, tableW, limit, locale, zh, now)
    }

    const totalItems = this.messages.length + 1
    const activeEntry = this.selected < this.messages.length ? this.messages[this.selected] : undefined
    const statusBadge = activeEntry
      ? theme.muted(zh ? `共 ${this.messages.length} 条提问 · #${activeEntry.promptNumber}` : `${this.messages.length} prompts · #${activeEntry.promptNumber}`)
      : theme.muted(zh ? `共 ${this.messages.length} 条提问 · 当前位置` : `${this.messages.length} prompts · current`)

    const head: string[] = []
    if (limit >= 6) head.push(topRule)
    if (limit >= 3) head.push(pairedLine(theme.focusBold(t('rewind.title')), statusBadge, tableW))
    if (limit >= 6) head.push(theme.muted(t('rewind.subtitle')))
    if (limit >= 9) head.push('')

    const bodyBudget = Math.max(1, limit - head.length)
    const ordPad = this.messages.length >= 10 ? 3 : 2
    const prefixCols = 4 + ordPad

    if (bodyBudget < 3) {
      const compactChoices = Array.from({ length: totalItems }, (_, idx) => {
        const isSelected = idx === this.selected
        if (idx === this.messages.length) {
          return formatOptionRow(isSelected, glyphs.hollowDot, t('rewind.current'), '', tableW)
        }
        const msg = this.messages[idx]!
        return formatOptionRow(isSelected, `#${msg.promptNumber}`, msg.text || '…', '', tableW)
      })
      return clip(choiceRows(head, compactChoices, this.selected, [], limit, this.rowMap, this.listScroll), width)
    }

    const useSpacer = bodyBudget >= 14
    const stride = useSpacer ? 3 : 2
    const fitsAll = useSpacer
      ? totalItems * 2 + Math.max(0, totalItems - 1) <= bodyBudget
      : totalItems * 2 <= bodyBudget

    let start = 0
    let end = totalItems
    if (!fitsAll) {
      const indicatorReserve = Math.min(2, Math.max(0, bodyBudget - 2))
      const availForCards = Math.max(2, bodyBudget - indicatorReserve)
      const maxCards = Math.max(1, Math.floor((availForCards + (useSpacer ? 1 : 0)) / stride))
      start = clampWindowStart(this.selected, totalItems, maxCards, this.listScroll)
      end = Math.min(totalItems, start + maxCards)
    }

    const out: string[] = [...head]
    if (start > 0) {
      out.push(theme.muted(zh ? `  ${glyphs.up} 更早还有 ${start} 条消息` : `  ${glyphs.up} ${start} earlier message${start === 1 ? '' : 's'}`))
    }

    for (let idx = start; idx < end; idx++) {
      if (idx > start && useSpacer && out.length + 3 <= limit) {
        out.push('')
      }
      const isSelected = idx === this.selected
      const pointer = isSelected ? theme.focusBold(glyphs.prompt) : ' '

      if (idx === this.messages.length) {
        const dotRaw = glyphs.hollowDot.padEnd(ordPad, ' ')
        const dotStyled = isSelected ? theme.brandBold(dotRaw) : theme.muted(dotRaw)
        const curTitle = isSelected ? theme.focusBold(t('rewind.current')) : theme.mutedBold(t('rewind.current'))
        this.rowMap.set(out.length, idx)
        out.push(`${pointer} ${dotStyled}  ${curTitle}`)
        this.rowMap.set(out.length, idx)
        out.push(`${' '.repeat(prefixCols)}${theme.muted(truncateAnsi(t('rewind.currentDetail'), Math.max(8, tableW - prefixCols), '…'))}`)
        continue
      }

      const message = this.messages[idx]!
      const ordRaw = `#${message.promptNumber}`.padEnd(ordPad, ' ')
      const ordStyled = isSelected ? theme.brandBold(ordRaw) : theme.muted(ordRaw)
      const ageStr = message.timestamp > 0 ? formatRelativeAge(message.timestamp, locale, now) : ''
      const ageStyled = ageStr ? (isSelected ? theme.focus(ageStr) : theme.muted(ageStr)) : ''
      const ageReserve = ageStr ? displayWidth(ageStr) + 3 : 0
      const promptBudget = Math.max(10, tableW - prefixCols - ageReserve)
      const fittedPrompt = truncateAnsi(message.text || '…', promptBudget, '…')
      const promptStyled = message.isBash
        ? (isSelected ? theme.bold(theme.shell(fittedPrompt)) : theme.shell(fittedPrompt))
        : (isSelected ? theme.focusBold(fittedPrompt) : fittedPrompt)
      const left1 = `${pointer} ${ordStyled}  ${promptStyled}`
      this.rowMap.set(out.length, idx)
      out.push(ageStyled ? pairedLine(left1, ageStyled, tableW) : left1)

      const subBudget = Math.max(8, tableW - prefixCols)
      const diffInline = formatTurnDiffInline(message.turnDiff, message.turnEdits, zh, isSelected)
      let subContent = diffInline
      if (message.replyPreview) {
        const remCols = subBudget - displayWidth(diffInline) - 5
        if (remCols >= 12) {
          const snippet = truncateAnsi(plain(message.replyPreview), remCols, '…')
          subContent = `${diffInline}${theme.muted('  ·  ')}${isSelected ? snippet : theme.muted(snippet)}`
        }
      }
      this.rowMap.set(out.length, idx)
      out.push(`${' '.repeat(prefixCols)}${truncateAnsi(subContent, subBudget, '…')}`)
    }

    const hiddenAfter = totalItems - end
    if (hiddenAfter > 0 && out.length < limit) {
      out.push(theme.muted(zh ? `  ${glyphs.down} 后续还有 ${hiddenAfter} 个节点` : `  ${glyphs.down} ${hiddenAfter} newer item${hiddenAfter === 1 ? '' : 's'}`))
    }

    return clip(out.slice(0, limit), width)
  }

  private renderConfirmRows(
    entry: RewindEntry,
    tableW: number,
    limit: number,
    locale: ReturnType<typeof getLocale>,
    zh: boolean,
    now: number,
  ): string[] {
    const options = this.buildConfirmOptions(entry, zh)
    const selectedOpt = options[this.confirmIndex] ?? options[0]!
    const ageStr = entry.timestamp > 0 ? formatRelativeAge(entry.timestamp, locale, now) : ''
    const rightBadge = theme.muted([`#${entry.promptNumber}`, ...(ageStr ? [ageStr] : [])].join(' · '))

    const head: string[] = [
      theme.focus(glyphs.rule.repeat(tableW)),
      pairedLine(theme.focusBold(t('rewind.title')), rightBadge, tableW),
      theme.muted(zh ? '确认恢复到发送这条消息之前的状态：' : 'Confirm you want to restore to the point before you sent this message:'),
      '',
    ]

    const quoteWidth = Math.max(16, tableW - 6)
    const wrappedQuote = wrapAnsi(entry.fullText || entry.text || '…', quoteWidth)
    const quoteLines = wrappedQuote.slice(0, 3).map((line, i) => {
      const clipped = i === 2 && wrappedQuote.length > 3 ? truncateAnsi(`${line}…`, quoteWidth, '…') : line
      const styled = entry.isBash ? theme.shell(clipped) : theme.bold(clipped)
      return `  ${theme.focus(glyphs.quoteBar)} ${styled}`
    })
    head.push(...quoteLines, '')

    const convImpact = selectedOpt.key === 'both' || selectedOpt.key === 'conversation'
      ? (zh
          ? `${theme.muted('对话影响：')}撤回此条及后续共 ${theme.focusBold(String(entry.droppedTurns))} 轮消息，原提问放回输入框`
          : `${theme.muted('Conversation: ')}Rewinds ${theme.focusBold(String(entry.droppedTurns))} turn${entry.droppedTurns === 1 ? '' : 's'} and restores prompt to input`)
      : selectedOpt.key === 'code'
        ? theme.muted(zh ? '对话影响：对话历史将完整保留' : 'Conversation: The conversation will be unchanged.')
        : theme.muted(zh ? '对话影响：不作任何更改' : 'Conversation: Unchanged.')

    const codeImpact = selectedOpt.key === 'both' || selectedOpt.key === 'code'
      ? formatRestoreImpactLine(entry.restoreDiff, zh)
      : (entry.restoreDiff.filesChanged.length > 0 || entry.droppedEdits > 0)
        ? theme.muted(zh ? '代码影响：工作区文件将保持当前状态（不撤销磁盘改动）' : 'Code: The code will be unchanged.')
        : theme.muted(zh ? '代码影响：该节点之后无代码文件变更' : 'Code: No code changes after this point.')

    head.push(`  ${truncateAnsi(convImpact, Math.max(12, tableW - 2), '…')}`)
    head.push(`  ${truncateAnsi(codeImpact, Math.max(12, tableW - 2), '…')}`)
    head.push('')

    const labelColW = Math.max(...options.map((opt, i) => displayWidth(`${i + 1}. ${opt.label}`))) + 3
    const showDesc = tableW >= labelColW + 24
    const choices = options.map((opt, idx) => {
      const isSelected = idx === this.confirmIndex
      const pointer = isSelected ? theme.focusBold(glyphs.prompt) : ' '
      const numbered = `${idx + 1}. ${opt.label}`
      if (!showDesc) {
        return `${pointer} ${isSelected ? theme.focusBold(numbered) : numbered}`
      }
      const paddedLabel = padRightCell(numbered, labelColW, isSelected ? theme.focusBold : undefined)
      const descBudget = Math.max(8, tableW - 2 - labelColW)
      const descText = truncateAnsi(opt.description, descBudget, '…')
      return `${pointer} ${paddedLabel}${isSelected ? theme.focus(descText) : theme.muted(descText)}`
    })

    const tail: string[] = []
    if (selectedOpt.key === 'both' || selectedOpt.key === 'code') {
      const warnNote = zh
        ? `${glyphs.warn} 回退仅还原文件编辑工具记录的快照改动，不影响手动修改或终端命令产生的副作用。`
        : `${glyphs.warn} Rewind restores file-tool snapshots only; manual edits or shell command side effects are unaffected.`
      tail.push('', `  ${theme.muted(truncateAnsi(warnNote, Math.max(12, tableW - 2), '…'))}`)
    }

    return clip(choiceRows(head, choices, this.confirmIndex, tail, limit, this.rowMap, this.confirmScroll), tableW)
  }

  handleClick(relRow: number): boolean {
    if (this.disposed) return false
    const idx = this.rowMap.get(relRow)
    if (idx === undefined) return false
    if (this.confirming) {
      const zh = getLocale() === 'zh-CN'
      const options = this.buildConfirmOptions(this.confirming, zh)
      const chosen = options[idx]
      if (!chosen) return false
      if (this.confirmIndex === idx) this.executeConfirmChoice(this.confirming, chosen)
      else {
        this.confirmIndex = idx
        this.callbacks.onChange()
      }
      return true
    }
    if (this.selected === idx) {
      if (idx >= this.messages.length) {
        this.callbacks.onClose()
      } else {
        const target = this.messages[idx]
        if (target) {
          this.confirming = target
          this.confirmIndex = 0
          this.callbacks.onChange()
        }
      }
      return true
    }
    this.selected = idx
    this.callbacks.onChange()
    return true
  }

  private executeConfirmChoice(entry: RewindEntry, option: RewindConfirmOption): void {
    if (option.key === 'cancel') {
      this.callbacks.onClose()
      return
    }
    this.callbacks.onClose()
    this.callbacks.onRewind?.(entry.id, option.key)
  }

  handle(key: InputKey): void {
    if (this.disposed || key.paste) return

    if (this.confirming) {
      const zh = getLocale() === 'zh-CN'
      const options = this.buildConfirmOptions(this.confirming, zh)
      if (key.name === 'escape' || key.name === 'backspace' || key.name === 'left') {
        this.confirming = null
        this.confirmIndex = 0
        this.callbacks.onChange()
        return
      }
      if (key.name === 'up' || key.name === 'wheelup' || (!key.ctrl && !key.alt && key.text === 'k')) {
        this.confirmIndex = Math.max(0, this.confirmIndex - 1)
        this.callbacks.onChange()
        return
      }
      if (key.name === 'down' || key.name === 'wheeldown' || (!key.ctrl && !key.alt && key.text === 'j')) {
        this.confirmIndex = Math.min(options.length - 1, this.confirmIndex + 1)
        this.callbacks.onChange()
        return
      }
      if (!key.ctrl && !key.alt && key.text && /^[1-4]$/.test(key.text)) {
        const idx = Number(key.text) - 1
        if (idx >= 0 && idx < options.length) {
          this.executeConfirmChoice(this.confirming, options[idx]!)
          return
        }
      }
      if (key.name === 'enter') {
        const chosen = options[this.confirmIndex]
        if (chosen) this.executeConfirmChoice(this.confirming, chosen)
        return
      }
      return
    }

    if (key.name === 'escape') {
      this.callbacks.onClose()
      return
    }
    if (!this.messages.length) return

    const maxIndex = this.messages.length // includes `(current)` anchor at `messages.length`
    if (key.name === 'up' || key.name === 'wheelup' || (!key.ctrl && !key.alt && key.text === 'k')) {
      this.selected = Math.max(0, this.selected - 1)
    } else if (key.name === 'down' || key.name === 'wheeldown' || (!key.ctrl && !key.alt && key.text === 'j')) {
      this.selected = Math.min(maxIndex, this.selected + 1)
    } else if (key.name === 'pageup') {
      this.selected = Math.max(0, this.selected - 5)
    } else if (key.name === 'pagedown') {
      this.selected = Math.min(maxIndex, this.selected + 5)
    } else if (key.name === 'home') {
      this.selected = 0
    } else if (key.name === 'end') {
      this.selected = maxIndex
    } else if (key.name === 'enter') {
      if (this.selected >= this.messages.length) {
        this.callbacks.onClose()
        return
      }
      const target = this.messages[this.selected]
      if (target) {
        this.confirming = target
        this.confirmIndex = 0
        this.callbacks.onChange()
      }
      return
    }
    this.callbacks.onChange()
  }

  dispose(): void { this.disposed = true }
}
