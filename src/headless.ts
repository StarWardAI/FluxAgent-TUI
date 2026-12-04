import type { ApprovalPolicy } from '@fluxos/contracts/agentTypes'
import { t } from './i18n'
import { isModelConfigured, type HostEvent, type TerminalHost } from './host/terminalHost'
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

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, idx) => deepEqual(item, right[idx]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

function matchesSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

/**
 * Lightweight structural JSON Schema validator supporting `type`, `required`,
 * `properties`, `additionalProperties`, `enum`, `const`, `items`, `minItems`/`maxItems`,
 * `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`, and `allOf`/`anyOf`/`oneOf`.
 */
export function validateJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): string[] {
  const errors: string[] = []

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type)
      ? schema.type.filter((item): item is string => typeof item === 'string')
      : typeof schema.type === 'string'
        ? [schema.type]
        : []
    if (types.length > 0 && !types.some(expected => matchesSchemaType(value, expected))) {
      errors.push(`${path}: expected type ${types.join(' | ')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
      return errors
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`)
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => deepEqual(value, candidate))) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in enum [${schema.enum.map(v => JSON.stringify(v)).join(', ')}]`)
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`${path}: string does not match pattern /${schema.pattern}/`)
        }
      } catch {}
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`)
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push(`${path}.${reqKey}: missing required property`)
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined
    if (properties) {
      for (const [propKey, propSchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(value, propKey) && isPlainObject(propSchema)) {
          errors.push(...validateJsonSchema(value[propKey], propSchema, `${path}.${propKey}`))
        }
      }
    }
    if (schema.additionalProperties === false) {
      const allowedProps = properties ?? {}
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(allowedProps, key)) {
          errors.push(`${path}.${key}: unexpected additional property`)
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (!properties || !Object.prototype.hasOwnProperty.call(properties, key)) {
          errors.push(...validateJsonSchema(value[key], schema.additionalProperties, `${path}.${key}`))
        }
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`)
    }
    if (isPlainObject(schema.items)) {
      const itemSchema = schema.items
      value.forEach((element, idx) => {
        errors.push(...validateJsonSchema(element, itemSchema, `${path}[${idx}]`))
      })
    } else if (Array.isArray(schema.items)) {
      schema.items.forEach((tupleSchema, idx) => {
        if (idx < value.length && isPlainObject(tupleSchema)) {
          errors.push(...validateJsonSchema(value[idx], tupleSchema, `${path}[${idx}]`))
        }
      })
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (isPlainObject(branch)) errors.push(...validateJsonSchema(value, branch, path))
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branches = schema.anyOf.filter(isPlainObject)
    if (branches.length > 0 && !branches.some(branch => validateJsonSchema(value, branch, path).length === 0)) {
      errors.push(`${path}: did not match any schema in anyOf`)
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const branches = schema.oneOf.filter(isPlainObject)
    const matched = branches.filter(branch => validateJsonSchema(value, branch, path).length === 0).length
    if (branches.length > 0 && matched !== 1) {
      errors.push(`${path}: expected exactly 1 matching schema in oneOf, matched ${matched}`)
    }
  }

  return errors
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
        const permission = request.options?.includes('deny') ?? false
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
