import type { ApprovalPolicy } from '@fluxos/contracts/agentTypes'
import { validateSchemaValue } from '@fluxos/platform/schemaValidation'
import { t } from './i18n'
import { isModelConfigured, isPermissionRequest, type HostEvent, type TerminalHost } from './host/terminalHost'
import type { RunSettlement } from './host/conversationSession'

export type OutputFormat = 'text' | 'json' | 'stream-json'

export interface HeadlessOptions {
  host: TerminalHost
  prompt: string
  format: OutputFormat
  continueLatest?: boolean
  resumeSessionId?: string
  approval?: ApprovalPolicy
  maxTurns?: number
  model?: string
  systemPrompt?: string
  allowedTools?: readonly string[]
  disallowedTools?: readonly string[]
  jsonSchema?: Record<string, unknown> | string
  stdout: { write(text: string): unknown }
  stderr: { write(text: string): unknown }
  /** Resolves when the caller wants the run stopped (for example on SIGINT). */
  interrupted?: Promise<void>
}

const NO_ANSWER = 'The user is not available in this non-interactive run. Continue without this answer, or explain what is needed.'
export const TOOL_OUTPUT_PREVIEW_LIMIT = 16_384

function formatToolOutputPreview(output: string | undefined): { outputPreview: string; truncated: boolean } {
  if (!output) return { outputPreview: '', truncated: false }
  if (output.length > TOOL_OUTPUT_PREVIEW_LIMIT) {
    return {
      outputPreview: `${output.slice(0, TOOL_OUTPUT_PREVIEW_LIMIT)}…`,
      truncated: true,
    }
  }
  return { outputPreview: output, truncated: false }
}

/** Strips outer or embedded ```json ... ``` markdown code fences when models wrap structured JSON. */
export function stripMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const outerMatch = /^```(?:json|jsonc)?(?:\s*\r?\n|\s+)([\s\S]*?)\r?\n?```$/i.exec(trimmed)
  if (outerMatch) return outerMatch[1]!.trim()
  const embeddedMatch = /```(?:json|jsonc)?(?:\s*\r?\n|\s+)([\s\S]*?)\r?\n?```/i.exec(trimmed)
  if (embeddedMatch) return embeddedMatch[1]!.trim()
  return trimmed
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates a parsed JSON value against a JSON Schema using `@fluxos/platform/schemaValidation`. */
export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): string[] {
  const result = validateSchemaValue(schema, value, path)
  return result.valid ? [] : [result.error ?? `${path}: schema validation failed`]
}

function resolveSchemaOption(raw: Record<string, unknown> | string | undefined): { schema?: Record<string, unknown>; error?: string } {
  if (raw === undefined) return {}
  if (isPlainObject(raw)) return { schema: raw }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!isPlainObject(parsed)) {
        return { error: t('cli.invalidValue', { option: '--json-schema', value: raw }) }
      }
      return { schema: parsed }
    } catch {
      return { error: t('cli.invalidValue', { option: '--json-schema', value: raw }) }
    }
  }
  return { error: t('cli.invalidValue', { option: '--json-schema', value: String(raw) }) }
}

/** One prompt, no terminal UI: emits text, single JSON, or real-time NDJSON (`stream-json`). */
export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const { host, stdout, stderr } = options
  const resolvedSchema = resolveSchemaOption(options.jsonSchema)
  if (resolvedSchema.error) {
    stderr.write(`${resolvedSchema.error}\n`)
    return 1
  }
  const schemaObj = resolvedSchema.schema

  if (options.model !== undefined) {
    try {
      host.setEphemeralModel(options.model)
    } catch (error) {
      stderr.write(`${t('cli.invalidValue', { option: '--model', value: error instanceof Error ? error.message : String(error) })}\n`)
      return 1
    }
  }

  if (!isModelConfigured(host.effectiveConfig ?? host.config)) {
    stderr.write(`${t('print.notConfigured')}\n`)
    return 1
  }

  if (options.resumeSessionId) {
    try {
      await host.switchConversation(options.resumeSessionId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const formatted = t('print.resumeNotFound', { id: options.resumeSessionId, message })
      stderr.write(`${formatted}\n`)
      if (options.format === 'json' || options.format === 'stream-json') {
        stdout.write(`${JSON.stringify({
          type: 'result',
          outcome: 'failed',
          result: '',
          conversationId: options.resumeSessionId,
          model: host.status().model,
          usage: host.usage(),
          durationMs: 0,
          error: formatted,
        })}\n`)
      }
      return 1
    }
  } else if (options.continueLatest) {
    await host.continueLatest()
  }

  if (options.approval) host.setApprovalPolicy(options.approval)
  if (options.maxTurns !== undefined) host.setMaxToolRounds?.(options.maxTurns)
  if (options.systemPrompt !== undefined) host.setSystemPromptOverride(options.systemPrompt)
  if (options.allowedTools !== undefined || options.disallowedTools !== undefined) {
    host.setToolRestrictions({
      allowedTools: options.allowedTools,
      disallowedTools: options.disallowedTools,
    })
  }

  const effectivePrompt = schemaObj
    ? `${options.prompt}\n\nIMPORTANT: Respond ONLY with raw valid JSON (no markdown code fences or commentary) conforming to this JSON Schema:\n${JSON.stringify(schemaObj)}`
    : options.prompt

  const startedAt = Date.now()
  const writeJsonLine = (payload: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(payload)}\n`)
  }
  if (options.format === 'stream-json') {
    writeJsonLine({
      type: 'system',
      subtype: 'init',
      conversationId: host.conversationId,
      model: host.status().model,
      timestamp: startedAt,
    })
  }

  let completedAssistantTurns = 0
  let interruptedByCaller = false
  void options.interrupted?.then(() => {
    interruptedByCaller = true
    host.stop()
  })

  const runPass = async (promptToSubmit: string): Promise<RunSettlement> => {
    let stoppedForMaxTurns = false
    let unsubscribe = () => {}
    const settled = new Promise<RunSettlement>(resolve => {
      unsubscribe = host.subscribe((event: HostEvent) => {
        if (event.type === 'run' && event.status === 'settled') {
          resolve(event.settlement ?? { outcome: 'completed' })
          return
        }
        if (event.type !== 'agent') return
        const agentEvent = event.event

        if (options.format === 'stream-json') {
          if (agentEvent.type === 'stream:delta' && agentEvent.text) {
            writeJsonLine({
              type: 'assistant_delta',
              text: agentEvent.text,
            })
          } else if (agentEvent.type === 'stream:thinking_delta' && agentEvent.text) {
            writeJsonLine({
              type: 'thinking_delta',
              text: agentEvent.text,
            })
          } else if (agentEvent.type === 'tool:call') {
            writeJsonLine({
              type: 'tool_call',
              id: agentEvent.toolCall.id,
              name: agentEvent.toolCall.name,
              arguments: agentEvent.toolCall.arguments,
            })
          } else if (agentEvent.type === 'tool:result') {
            const { outputPreview, truncated } = formatToolOutputPreview(agentEvent.toolResult.output)
            writeJsonLine({
              type: 'tool_result',
              toolCallId: agentEvent.toolResult.toolCallId,
              name: agentEvent.toolResult.name,
              isError: Boolean(agentEvent.toolResult.isError),
              outputPreview,
              truncated,
            })
          } else if (agentEvent.type === 'subagent:start') {
            writeJsonLine({
              type: 'subagent',
              subtype: 'start',
              status: 'running',
              agentId: agentEvent.agentId,
              agentType: agentEvent.agentType,
              label: agentEvent.label,
              objective: agentEvent.objective,
            })
          } else if (agentEvent.type === 'subagent:progress') {
            writeJsonLine({
              type: 'subagent',
              subtype: 'progress',
              status: 'running',
              agentId: agentEvent.agentId,
              agentType: agentEvent.agentType,
              label: agentEvent.label,
              event: agentEvent.event,
            })
          } else if (agentEvent.type === 'subagent:end') {
            writeJsonLine({
              type: 'subagent',
              subtype: 'end',
              status: agentEvent.ok ? 'completed' : 'failed',
              agentId: agentEvent.agentId,
              agentType: agentEvent.agentType,
              ok: agentEvent.ok,
              elapsedMs: agentEvent.elapsedMs,
            })
          } else if (agentEvent.type === 'child-agent:update') {
            writeJsonLine({
              type: 'subagent',
              subtype: 'update',
              status: agentEvent.agent.state,
              agentId: agentEvent.agent.agentId,
              name: agentEvent.agent.name,
              agentType: agentEvent.agent.roleId,
              label: agentEvent.agent.roleLabel,
              ...(agentEvent.agent.model ? { model: agentEvent.agent.model } : {}),
              ...(agentEvent.agent.lastActivity ? { lastActivity: agentEvent.agent.lastActivity } : {}),
              ...(agentEvent.agent.error ? { error: agentEvent.agent.error } : {}),
            })
          } else if (
            agentEvent.type === 'turn:complete'
            && agentEvent.turn.role === 'assistant'
            && !agentEvent.turn.metadata?.internal
          ) {
            writeJsonLine({
              type: 'turn_complete',
              turnId: agentEvent.turn.id,
              usage: agentEvent.turn.metadata?.tokens ?? host.usage(),
            })
          }
        }

        if (
          agentEvent.type === 'turn:complete'
          && agentEvent.turn.role === 'assistant'
          && !agentEvent.turn.metadata?.internal
        ) {
          completedAssistantTurns += 1
          if (
            options.maxTurns !== undefined
            && options.maxTurns > 0
            && completedAssistantTurns >= options.maxTurns
            && !stoppedForMaxTurns
            && Boolean(agentEvent.turn.toolCalls?.length)
          ) {
            stoppedForMaxTurns = true
            host.stop()
          }
        }

        if (agentEvent.type !== 'ask:user' || !agentEvent.requestId) return
        const request = agentEvent
        const permission = isPermissionRequest(request)
        if (permission) stderr.write(`${t('print.denied', { subject: request.command || request.path || request.toolName || request.question })}\n`)
        // The coordinator registers the request before announcing it; answer after this dispatch completes.
        setImmediate(() => host.respond(request.requestId!, permission ? 'deny' : NO_ANSWER))
      })
    })

    try {
      host.submit(promptToSubmit)
      return await settled
    } finally {
      unsubscribe()
    }
  }

  const readLatestAssistantText = (): string =>
    host.turns().findLast(turn => turn.role === 'assistant' && !turn.metadata?.internal && turn.content.trim())?.content.trim() ?? ''

  const evaluateSchema = (
    rawText: string,
    targetSchema: Record<string, unknown>,
  ): { ok: true; parsed: unknown; cleanText: string } | { ok: false; error: string; feedbackReason: string } => {
    let parsed: unknown
    let cleanText = rawText
    try {
      parsed = JSON.parse(rawText)
    } catch (directError) {
      const stripped = stripMarkdownJsonFence(rawText)
      if (stripped && stripped !== rawText) {
        try {
          parsed = JSON.parse(stripped)
          cleanText = stripped
        } catch {
          const message = directError instanceof Error ? directError.message : String(directError)
          return {
            ok: false,
            error: t('print.schemaInvalidJson', { message }),
            feedbackReason: `Invalid JSON (${message})`,
          }
        }
      } else {
        const message = directError instanceof Error ? directError.message : String(directError)
        return {
          ok: false,
          error: t('print.schemaInvalidJson', { message }),
          feedbackReason: `Invalid JSON (${message})`,
        }
      }
    }
    const violations = validateJsonSchema(parsed, targetSchema)
    if (violations.length > 0) {
      return {
        ok: false,
        error: t('print.schemaViolation', { errors: violations.join('; ') }),
        feedbackReason: `JSON Schema violations: ${violations.join('; ')}`,
      }
    }
    return { ok: true, parsed, cleanText }
  }

  let settlement = await runPass(effectivePrompt)
  let result = readLatestAssistantText()

  let schemaError: string | undefined
  let parsedStructuredOutput: unknown
  if (schemaObj && settlement.outcome === 'completed') {
    let check = evaluateSchema(result, schemaObj)
    const canRepair = !check.ok
      && !interruptedByCaller
      && (options.maxTurns === undefined || completedAssistantTurns < options.maxTurns)
    if (canRepair && !check.ok) {
      const repairPrompt = [
        `Your previous response failed JSON Schema validation (${check.feedbackReason}).`,
        'Respond ONLY with raw valid JSON (no markdown code fences or extra commentary) conforming strictly to this JSON Schema:',
        JSON.stringify(schemaObj),
      ].join('\n')
      settlement = await runPass(repairPrompt)
      result = readLatestAssistantText()
      if (settlement.outcome === 'completed') {
        check = evaluateSchema(result, schemaObj)
      }
    }
    if (settlement.outcome === 'completed') {
      if (check.ok) {
        parsedStructuredOutput = check.parsed
        result = check.cleanText
      } else {
        schemaError = check.error
      }
    }
  }

  const effectiveOutcome = schemaError ? 'failed' : settlement.outcome
  const effectiveError = schemaError ?? settlement.error

  if (options.format === 'json' || options.format === 'stream-json') {
    writeJsonLine({
      type: 'result',
      outcome: effectiveOutcome,
      result,
      ...(schemaObj && parsedStructuredOutput !== undefined && !schemaError ? { structured_output: parsedStructuredOutput } : {}),
      conversationId: host.conversationId,
      model: host.status().model,
      usage: host.detailedUsage ? host.detailedUsage() : host.usage(),
      durationMs: Date.now() - startedAt,
      ...(effectiveError ? { error: effectiveError } : {}),
    })
    if (schemaError) stderr.write(`${schemaError}\n`)
  } else {
    if (result && !schemaError) stdout.write(`${result}\n`)
    if (schemaError) {
      stderr.write(`${schemaError}\n`)
    } else if (settlement.outcome !== 'completed') {
      stderr.write(`${settlement.error ? t('run.failed', { message: settlement.error }) : t('run.stopped')}\n`)
    }
  }
  return effectiveOutcome === 'completed' ? 0 : 1
}
