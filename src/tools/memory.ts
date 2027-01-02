import { z } from 'zod'
import type { IrisDb } from '../db'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z.enum(['save', 'recall', 'forget']).describe('Memory operation'),
  text: z.string().max(4000).optional().describe('Text to save (save) or query (recall)'),
  tags: z.array(z.string().max(40)).max(10).optional().describe('Optional tags for saved memory'),
  id: z.number().int().positive().optional().describe('Memory id to delete (forget)'),
  limit: z.number().int().min(1).max(50).optional().describe('Max recalled entries')
})

export function createMemoryTool(db: IrisDb): IrisTool<typeof inputSchema> {
  return {
    name: 'memory',
    description:
      'Owner-only. Save, recall, or forget long-term facts in Iris SQLite memory. Use save for durable preferences or facts; recall to search.',
    ownerOnly: true,
    permission: 'memory',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (input.action === 'save') {
        if (!input.text?.trim()) return 'Nothing to save: text is required.'
        const id = db.saveMemory(input.text.trim(), input.tags ?? [])
        auditMemory(ctx, 'save', String(id))
        return `Saved memory #${id}.`
      }
      if (input.action === 'forget') {
        if (!input.id) return 'Nothing to forget: id is required.'
        const ok = db.forgetMemory(input.id)
        auditMemory(ctx, 'forget', String(input.id))
        return ok ? `Forgot memory #${input.id}.` : `Memory #${input.id} not found.`
      }
      const rows = db.recallMemory(input.text ?? '', input.limit ?? 10)
      auditMemory(ctx, 'recall', input.text ?? '')
      if (!rows.length) return 'No matching memories.'
      return rows
        .map((r) => `#${r.id}: ${r.text}${r.tags.length ? ` [${r.tags.join(', ')}]` : ''}`)
        .join('\n')
    }
  }
}

function auditMemory(ctx: ToolContext, action: string, target: string): void {
  ctx.audit.record({
    actor: ctx.actor,
    kind: 'memory',
    action,
    target,
    allowed: true,
    detail: {}
  })
}
