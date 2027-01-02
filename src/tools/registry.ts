import { z } from 'zod'
import type { IrisConfig } from '../config'
import type { ToolSpec } from '../providers/types'
import type { ToolCall } from '../providers/types'
import type { ToolContext, IrisTool } from './types'
import { withTimeout } from '../ops/pacing'

export class ToolRegistry {
  private readonly tools = new Map<string, IrisTool>()
  private readonly config: IrisConfig

  constructor(config: IrisConfig) {
    this.config = config
  }

  register(tool: IrisTool): void {
    this.tools.set(tool.name, tool)
  }

  /** Tool specs for a caller. Delegates never even see owner-only tools. */
  specs(isOwner = true): readonly ToolSpec[] {
    return Array.from(this.tools.values())
      .filter((t) => this.config.toolPermissions.has(t.permission))
      .filter((t) => isOwner || !t.ownerOnly)
      .map((t) => ({
        name: t.name,
        description: `${t.description} Example args: ${JSON.stringify(exampleArgs(t.schema))}`,
        parameters: zodToJsonSchema(t.schema)
      }))
  }

  names(): readonly string[] {
    return Array.from(this.tools.keys())
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<string> {
    const tool = this.tools.get(call.name)
    if (!tool) {
      ctx.audit.record({
        actor: ctx.actor,
        kind: 'tool',
        action: call.name,
        target: ctx.chatJid,
        allowed: false,
        detail: { reason: 'unknown_tool' }
      })
      return `Denied: unknown tool "${call.name}". Available tools: ${Array.from(this.tools.keys()).join(', ')}`
    }
    if (tool.ownerOnly && !ctx.isOwner) {
      ctx.audit.record({
        actor: ctx.actor, kind: 'tool', action: call.name, target: ctx.chatJid,
        allowed: false, detail: { reason: 'owner_only' }
      })
      return `Denied: tool "${call.name}" is owner-only. Delegates can chat and use web/skill tools only.`
    }
    if (!this.config.toolPermissions.has(tool.permission)) {
      ctx.audit.record({
        actor: ctx.actor,
        kind: 'tool',
        action: call.name,
        target: ctx.chatJid,
        allowed: false,
        detail: { reason: 'permission_denied', permission: tool.permission }
      })
      return `Denied: tool "${call.name}" requires permission "${tool.permission}".`
    }
    const parsed = tool.schema.safeParse(coerceArguments(tool.schema, call.arguments, ctx))
    if (!parsed.success) {
      const issue = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      ctx.audit.record({
        actor: ctx.actor,
        kind: 'tool',
        action: call.name,
        target: ctx.chatJid,
        allowed: false,
        detail: { reason: 'invalid_arguments', issue }
      })
      return `Denied: invalid arguments for "${call.name}": ${issue}. Retry with args like ${JSON.stringify(exampleArgs(tool.schema))}`
    }
    try {
      const result = await withTimeout(tool.execute(parsed.data, ctx), 135_000, `tool ${call.name}`)
      ctx.audit.record({
        actor: ctx.actor,
        kind: 'tool',
        action: call.name,
        target: ctx.chatJid,
        allowed: true,
        detail: { callId: call.id, permission: tool.permission }
      })
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.audit.record({
        actor: ctx.actor,
        kind: 'tool',
        action: call.name,
        target: ctx.chatJid,
        allowed: false,
        detail: { reason: 'execution_error', message: message.slice(0, 300) }
      })
      return `Tool "${call.name}" failed: ${message}`
    }
  }
}

/** Common key synonyms weaker models emit instead of the schema key. */
const KEY_ALIASES: Record<string, readonly string[]> = {
  url: ['link', 'href', 'uri'],
  query: ['q', 'search', 'searchQuery'],
  text: ['message', 'content', 'body'],
  to: ['recipient', 'chatJid', 'remoteJid'],
  path: ['file', 'filePath', 'filepath'],
  picturePath: ['picture', 'imagePath', 'photoPath'],
  command: ['cmd', 'shell'],
  cron: ['schedule', 'expression', 'cronExpression'],
  prompt: ['task', 'instruction'],
  channelJid: ['channel', 'newsletterJid'],
  groupJid: ['group'],
  userJid: ['user', 'contactJid'],
  messageId: ['id', 'msgId', 'stanzaId'],
  participants: ['people', 'members'],
  recipients: ['audience'],
  options: ['choices'],
  subject: ['title', 'groupName'],
  name: ['title'],
  tasks: ['taskList']
}

function shapeOf(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
  const def = defOf(schema)
  if (def.typeName !== 'ZodObject') return {}
  return typeof def.shape === 'function'
    ? def.shape()
    : (def.shape ?? (schema as unknown as { shape?: Record<string, z.ZodTypeAny> }).shape ?? {})
}

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let cur = schema
  for (;;) {
    const def = defOf(cur)
    if ((def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault' ||
         def.typeName === 'ZodNullable' || def.typeName === 'ZodReadonly') && def.innerType) {
      cur = def.innerType
    } else if (def.typeName === 'ZodEffects' && def.schema) {
      cur = def.schema
    } else return cur
  }
}

/** Forgiving argument coercion: models routinely send "5" for a number,
 *  "true" for a boolean, "a, b" for a list, "Send" for enum `send`, a JSON
 *  string instead of an object, or a synonym key. Fix those shapes here so
 *  one sloppy call does not burn a round; genuinely wrong args still fail
 *  schema validation with an example to retry from. */
export function coerceArguments(
  schema: z.ZodTypeAny,
  raw: unknown,
  ctx?: Pick<ToolContext, 'chatJid' | 'actor'>
): unknown {
  let args: unknown = raw
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return raw }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args
  const shape = shapeOf(schema)
  if (!Object.keys(shape).length) return args
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) }
  for (const [key, aliases] of Object.entries(KEY_ALIASES)) {
    if (!(key in shape) || out[key] !== undefined) continue
    for (const alias of aliases) {
      if (out[alias] !== undefined) { out[key] = out[alias]; break }
    }
  }
  // Sensible defaults: messaging/media/voice default to the current chat.
  if ('to' in shape && out.to === undefined && ctx?.chatJid) out.to = ctx.chatJid
  if ('recipients' in shape && out.recipients === undefined && ctx?.actor) {
    out.recipients = [ctx.actor]
  }
  for (const [key, field] of Object.entries(shape)) {
    if (out[key] === undefined || out[key] === null) continue
    out[key] = coerceValue(unwrap(field), out[key])
  }
  return out
}

function coerceValue(field: z.ZodTypeAny, value: unknown): unknown {
  const def = defOf(field)
  switch (def.typeName) {
    case 'ZodNumber': {
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value)
      }
      return value
    }
    case 'ZodBoolean': {
      if (typeof value === 'string') {
        const v = value.trim().toLowerCase()
        if (['true', 'yes', '1', 'on'].includes(v)) return true
        if (['false', 'no', '0', 'off'].includes(v)) return false
      }
      if (value === 1) return true
      if (value === 0) return false
      return value
    }
    case 'ZodString': {
      return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value
    }
    case 'ZodEnum': {
      if (typeof value !== 'string') return value
      const values = def.values ?? (field as unknown as { options?: string[] }).options ?? []
      const norm = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
      return values.find((v) => v.toLowerCase() === norm) ?? value
    }
    case 'ZodArray': {
      const item = def.type ?? def.innerType
      let list: unknown[]
      if (Array.isArray(value)) list = value
      else if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.startsWith('[')) {
          try {
            const parsed: unknown = JSON.parse(trimmed)
            list = Array.isArray(parsed) ? parsed : [value]
          } catch { list = [value] }
        } else if (trimmed.includes(',')) {
          list = trimmed.split(',').map((s) => s.trim()).filter(Boolean)
        } else list = trimmed ? [trimmed] : []
      } else list = [value]
      return item ? list.map((v) => coerceValue(unwrap(item), v)) : list
    }
    default:
      return value
  }
}

/** Minimal example args object shown to the model in specs and errors. */
export function exampleArgs(schema: z.ZodTypeAny): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(shapeOf(schema))) {
    if (isOptional(field)) continue
    out[key] = exampleValue(unwrap(field), key)
  }
  return out
}

function exampleValue(field: z.ZodTypeAny, key: string): unknown {
  const def = defOf(field)
  switch (def.typeName) {
    case 'ZodEnum': {
      const values = def.values ?? (field as unknown as { options?: string[] }).options ?? []
      return values[0] ?? key
    }
    case 'ZodNumber': return 1
    case 'ZodBoolean': return true
    case 'ZodArray': {
      const item = def.type ?? def.innerType
      return [item ? exampleValue(unwrap(item), key) : key]
    }
    default: return `<${key}>`
  }
}

type ZodDef = {
  typeName?: string
  // Zod v3 stores object shape as a lazy function, not a plain record.
  shape?: Record<string, z.ZodTypeAny> | (() => Record<string, z.ZodTypeAny>)
  innerType?: z.ZodTypeAny
  type?: z.ZodTypeAny
  schema?: z.ZodTypeAny
  valueType?: z.ZodTypeAny
  options?: z.ZodTypeAny[] | Record<string, string | number>
  values?: string[]
  value?: unknown
  checks?: { kind?: string }[]
  description?: string
}

function defOf(schema: z.ZodTypeAny): ZodDef {
  return (schema as unknown as { _def?: ZodDef })._def ?? {}
}

/** Compact JSON Schema conversion for zod schemas used by tool definitions. */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = defOf(schema)
  const description = def.description ?? (schema as { description?: string }).description

  // Unwrap wrappers, keeping the outermost description.
  if (
    (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault' ||
      def.typeName === 'ZodNullable' || def.typeName === 'ZodReadonly') &&
    def.innerType
  ) {
    const inner = zodToJsonSchema(def.innerType)
    if (description) inner.description = description
    return inner
  }
  if (def.typeName === 'ZodEffects' && def.schema) {
    const inner = zodToJsonSchema(def.schema)
    if (description) inner.description = description
    return inner
  }

  let out: Record<string, unknown>
  switch (def.typeName) {
    case 'ZodObject': {
      const shape =
        typeof def.shape === 'function'
          ? def.shape()
          : (def.shape ?? (schema as unknown as { shape?: Record<string, z.ZodTypeAny> }).shape ?? {})
      const properties: Record<string, unknown> = {}
      const required: string[] = []
      for (const [key, field] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(field)
        if (!isOptional(field)) required.push(key)
      }
      out = { type: 'object', properties, required, additionalProperties: false }
      break
    }
    case 'ZodArray': {
      const item = def.type ?? def.innerType
      out = { type: 'array', items: item ? zodToJsonSchema(item) : {} }
      break
    }
    case 'ZodEnum': {
      const values = def.values ?? (schema as unknown as { options?: string[] }).options ?? []
      out = { type: 'string', enum: values }
      break
    }
    case 'ZodNativeEnum': {
      const values = Object.values((def.options ?? {}) as Record<string, string | number>)
        .filter((v, i, arr) => arr.indexOf(v) === i)
      out = { enum: values }
      break
    }
    case 'ZodLiteral':
      out = { const: def.value }
      break
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const options = Array.isArray(def.options) ? def.options : []
      out = { anyOf: options.map((o) => zodToJsonSchema(o)) }
      break
    }
    case 'ZodRecord':
      out = {
        type: 'object',
        additionalProperties: def.valueType ? zodToJsonSchema(def.valueType) : true
      }
      break
    case 'ZodTuple': {
      const items = Array.isArray(def.options) ? def.options : []
      out = { type: 'array', prefixItems: items.map((o) => zodToJsonSchema(o)) }
      break
    }
    case 'ZodNumber':
      out = { type: def.checks?.some((c) => c.kind === 'int') ? 'integer' : 'number' }
      break
    case 'ZodBoolean':
      out = { type: 'boolean' }
      break
    case 'ZodAny':
    case 'ZodUnknown':
      out = {}
      break
    default:
      out = { type: 'string' }
  }
  if (description) out.description = description
  return out
}

function isOptional(field: z.ZodTypeAny): boolean {
  const typeName = defOf(field).typeName
  return typeName === 'ZodOptional' || typeName === 'ZodDefault'
}
