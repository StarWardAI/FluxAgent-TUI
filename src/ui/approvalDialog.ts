import type { AgentEventType } from '@fluxos/agent-runtime/agentEngine'
import type { ToolCall } from '@fluxos/contracts/agentTypes'
import type { TerminalHost } from '../host/terminalHost'
import { t } from '../i18n'
import { wrapAnsi } from '../terminal/index.js'
import {
  PERMISSION_KEYS,
  clean,
  isPermission,
  type ApprovalBodyLayout,
  type PendingRequest,
  type RequestState,
  type Tone,
} from './appTypes.js'
import { editInput } from './editorInput.js'
import { clearSelection, emptyEditor, selectionRange } from './editorModel.js'
import type { InputKey } from './input.js'
import { dashedRule, horizontalRule } from './layout.js'
import { renderDiffLine } from './screenPresentation.js'
import { applyRowSelectionHighlight, type SelectionState } from './selection.js'
import { highlightCodeLine, inferLanguageFromPath } from './syntax.js'
import { glyphs, theme } from './theme.js'
import { formatDisplayPath, proposedDiff, toolTitle } from './toolPresentation.js'
import type { TranscriptState } from './transcript.js'

export function requestOptions(request: PendingRequest): Array<{ value: string; label: string }> {
  return request.options.map(value => {
    const label = isPermission(request) && value in PERMISSION_KEYS
      ? t(PERMISSION_KEYS[value as keyof typeof PERMISSION_KEYS])
      : value
    return { value, label }
  })
}

export function answerApprovalRequest(
  deps: {
    host: TerminalHost
    getRequest: () => RequestState | null
    clearRequest: () => void
    notice: (tone: Tone, text: string) => void
  },
  answer: string,
  reason?: string,
): void {
  const id = deps.getRequest()?.value.requestId
  if (!id) return
  const accepted = answer === 'deny' ? deps.host.deny(id, reason) : deps.host.respond(id, answer)
  if (!accepted) deps.notice('warning', t('approval.expired'))
  else if (deps.getRequest()?.value.requestId === id) deps.clearRequest()
}

export function syncApprovalRequestFromAgentEvent(
  current: RequestState | null,
  agent: AgentEventType,
  onOpeningPrompt: () => void,
): RequestState | null {
  if (agent.type === 'ask:user' && agent.requestId) {
    onOpeningPrompt()
    const value = { ...agent, requestId: agent.requestId, options: agent.options ?? [] }
    return current && current.value.requestId === value.requestId
      ? {
          ...current,
          value,
          mode: !value.options.length && current.mode === 'select' ? 'answer' : current.mode,
          selected: Math.min(current.selected, Math.max(0, value.options.length - 1)),
        }
      : { value, selected: 0, mode: value.options.length ? 'select' : 'answer', editor: emptyEditor(), scroll: 0 }
  }
  if (agent.type === 'approval:state' && agent.state !== 'requested' && current?.value.requestId === agent.requestId) {
    return null
  }
  return current
}

export function handleApprovalRequestKey(
  deps: {
    request: RequestState
    inputWidth: number
    visibleRequestActions: ReadonlySet<number>
    stopHost: () => void
    answer: (answer: string, reason?: string) => void
  },
  key: InputKey,
): void {
  const { request, inputWidth, visibleRequestActions } = deps
  // Pasted digits MUST NEVER auto-approve a permission prompt; for non-permission questions,
  // pasting switches directly into the freeform answer editor.
  if (key.paste && request.mode === 'select') {
    if (!isPermission(request.value) && key.text) {
      request.mode = 'answer'
      request.editor = editInput(emptyEditor(), key, inputWidth, true)
    }
    return
  }
  if (request.mode !== 'select') {
    if (key.name === 'escape' && !key.paste) {
      if (selectionRange(request.editor)) { request.editor = clearSelection(request.editor); return }
      if (request.value.options.length) { request.mode = 'select'; request.editor = emptyEditor() }
      else deps.stopHost()
    } else if (key.name === 'enter' && !key.alt && !key.shift && !key.paste) {
      if (request.mode === 'deny') deps.answer('deny', request.editor.value.trim())
      else if (request.editor.value.trim()) deps.answer(request.editor.value.trim())
    } else {
      request.editor = editInput(request.editor, key, inputWidth, true)
    }
    return
  }
  const options = requestOptions(request.value)
  if (key.name === 'escape') { deps.stopHost(); return }
  if (key.name === 'up') request.selected = (request.selected + options.length - 1) % options.length
  else if (key.name === 'down') request.selected = (request.selected + 1) % options.length
  else if (key.name === 'tab' && !isPermission(request.value)) request.mode = 'answer'
  else if (!key.ctrl && !key.alt && !key.shift && (key.name === 'enter' || (key.name === 'text' && /^[1-9]$/.test(key.text ?? '')))) {
    const index = key.name === 'enter' ? request.selected : Number(key.text) - 1
    const option = options[index]
    if (!option) return
    if (!visibleRequestActions.has(index)) {
      request.selected = index
      return
    }
    if (option.value === 'deny') { request.mode = 'deny'; request.editor = emptyEditor() }
    else deps.answer(option.value)
  }
}

export interface RenderedApprovalDialog {
  rows: string[]
  hiddenDetails: number
  bodyLayout: ApprovalBodyLayout | null
}

/**
 * Permission & Question Dialog modelled on Claude Code `PermissionDialog.tsx`:
 * single top horizontal rule in `focus` accent, bold header + action subtitle,
 * indented command or dashed-frame diff preview, numbered choices (`❯ 1. ...`).
 */
export function renderApprovalDialog(params: {
  state: RequestState
  transcript: TranscriptState
  workspacePath: string
  selection: SelectionState | null
  visibleRequestActions: Set<number>
  width: number
  height: number
}): RenderedApprovalDialog {
  const { state, transcript, workspacePath, selection, visibleRequestActions, width, height } = params
  const request = state.value
  const call: ToolCall | undefined = transcript.calls[request.requestId]
  const title = call ? toolTitle(call, workspacePath) : { verb: request.toolName ?? t('question.title'), target: '' }
  const permission = isPermission(request)

  visibleRequestActions.clear()
  if (height < (permission ? 5 : 3) || width < 22) {
    return {
      rows: height ? [theme.warning(t('approval.resize'))] : [],
      hiddenDetails: 0,
      bodyLayout: null,
    }
  }

  const hasTopRule = height >= 6
  const innerBudget = hasTopRule ? height - 1 : height
  const headingLine = permission
    ? `${theme.focusBold(t('approval.title'))}${title.verb ? theme.muted(` · ${clean(title.verb)}`) : ''}`
    : theme.focusBold(t('question.title'))

  const shownPath = request.path ? formatDisplayPath(request.path, workspacePath) : ''
  const subject = request.command ? `$ ${request.command}` : shownPath || title.target || request.question
  const diff = proposedDiff(call)
  const approvalLang = inferLanguageFromPath(
    request.path ?? (typeof call?.arguments.path === 'string' ? call.arguments.path : undefined),
  )
  const body: string[] = []
  for (const line of wrapAnsi(clean(subject), Math.max(1, width - 3))) {
    body.push(`  ${request.command ? theme.heading(highlightCodeLine(line, 'sh')) : line}`)
  }
  if (diff.length) {
    const useDashed = innerBudget >= 10
    if (useDashed) body.push(dashedRule(width))
    for (const diffLine of diff) {
      body.push('  ' + renderDiffLine(diffLine, Math.max(1, width - 2), approvalLang))
    }
    if (useDashed) body.push(dashedRule(width))
  }
  if (request.reason && !['Operation requires approval', 'Request approval mode:'].some(prefix => request.reason!.startsWith(prefix))) {
    for (const line of wrapAnsi(theme.muted(clean(request.reason)), Math.max(1, width - 3))) body.push(`  ${line}`)
  }
  if (request.queuedCount) body.push(theme.muted(`  ${t('approval.queued', { count: request.queuedCount })}`))

  const choices = state.mode === 'select'
    ? requestOptions(request).map((item, index) => {
        const active = index === state.selected
        const pointer = active ? theme.focus(glyphs.prompt) : ' '
        const num = active ? theme.focus(`${index + 1}.`) : theme.muted(`${index + 1}.`)
        const label = active ? theme.focusBold(clean(item.label)) : clean(item.label)
        return `${pointer} ${num} ${label}`
      })
    : []

  const roomy = innerBudget >= 8
  const maxChoices = Math.max(1, innerBudget - 2 - (roomy ? 2 : 0))
  const choiceStart = Math.max(0, Math.min(state.selected - maxChoices + 1, choices.length - maxChoices))
  const visibleChoices = choices.slice(choiceStart, choiceStart + maxChoices)
  const bodyHeight = Math.max(1, innerBudget - visibleChoices.length - 1 - (roomy ? 2 : 0))
  const hiddenDetails = Math.max(0, body.length - bodyHeight)
  const scroll = Math.min(state.scroll, Math.max(0, body.length - bodyHeight))
  state.scroll = scroll
  const approvalSelection = selection?.surface === 'approval' ? selection : null
  const visibleBody = body
    .slice(scroll, scroll + bodyHeight)
    .map((line, idx) => applyRowSelectionHighlight(approvalSelection, scroll + idx, line, width))
  const bodyLayout: ApprovalBodyLayout = {
    offsetInCard: (hasTopRule ? 1 : 0) + 1 + (roomy ? 1 : 0),
    screenTop: 0,
    height: visibleBody.length,
    rows: body.map(text => ({ text })),
  }

  const content = [
    headingLine,
    ...(roomy ? [''] : []),
    ...visibleBody,
    ...(roomy && visibleChoices.length ? [''] : []),
    ...visibleChoices,
  ].slice(0, innerBudget)

  if (state.mode === 'select') {
    visibleChoices.forEach((line, index) => {
      if (content.includes(line)) visibleRequestActions.add(choiceStart + index)
    })
  }

  return {
    rows: hasTopRule ? [horizontalRule(width, theme.focus), ...content] : content,
    hiddenDetails,
    bodyLayout,
  }
}
