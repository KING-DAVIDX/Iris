import { z } from 'zod'
import type { IrisConfig } from '../config'
import type { ToolSpec } from '../providers/types'
import type { ToolCall } from '../providers/types'
import type { ToolContext, IrisTool } from './types'

export class ToolRegistry {
  private readonly tools = new Map<string, IrisTool>()
  private readonly config: IrisConfig

  constructor(config: IrisConfig) {
    this.config = config
  }

  register(tool: IrisTool): void {
    this.tools.set(tool.name, tool)
  }

  specs(): readonly ToolSpec[] {
    return Array.from(this.tools.values())
      .filter((t) => this.config.toolPermissions.has(t.permission))
      .map((t) => ({
        name: t.name,
        description: t.description,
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
    const parsed = tool.schema.safeParse(call.arguments)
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
      return `Denied: invalid arguments for "${call.name}": ${issue}`
    }
    try {
      const result = await tool.execute(parsed.data, ctx)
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
