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

/** Compact JSON Schema conversion for zod object schemas used by tool definitions. */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = (schema as unknown as {
    _def?: { typeName?: string; shape?: Record<string, z.ZodTypeAny>; innerType?: z.ZodTypeAny; description?: string }
  })._def
  if (def?.typeName === 'ZodObject' && def.shape) {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, field] of Object.entries(def.shape)) {
      properties[key] = zodToJsonSchema(field)
      if (!isOptional(field)) required.push(key)
    }
    return { type: 'object', properties, required, additionalProperties: false }
  }
  let type = 'string'
  if (def?.typeName === 'ZodNumber') type = 'number'
  else if (def?.typeName === 'ZodBoolean') type = 'boolean'
  else if (def?.typeName === 'ZodArray') {
    return {
      type: 'array',
      items: def.innerType ? zodToJsonSchema(def.innerType) : {}
    }
  } else if (def?.typeName === 'ZodEnum') {
    const values = (schema as unknown as { options?: string[] }).options ?? []
    return { type: 'string', enum: values }
  }
  const out: Record<string, unknown> = { type }
  if (def?.description) out.description = def.description
  return out
}

function isOptional(field: z.ZodTypeAny): boolean {
  const typeName = (field as unknown as { _def?: { typeName?: string } })._def?.typeName
  return typeName === 'ZodOptional' || typeName === 'ZodDefault'
}
