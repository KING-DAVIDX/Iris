import type { z } from 'zod'
import type { AuditLog } from '../security/audit'
import type { IrisLogger } from '../log'
import type { WhatsAppPort } from '../transport/port'

export interface ToolContext {
  readonly actor: string
  /** True when the actor is the configured owner (exec/fs gate). */
  readonly isOwner: boolean
  readonly chatJid: string
  readonly audit: AuditLog
  readonly log: IrisLogger
  readonly transport: WhatsAppPort
  /** Ask the owner to confirm a destructive action in chat. */
  readonly confirm: (description: string) => Promise<boolean>
  /** Visible side-note to the chat (e.g. self-improvement review). */
  readonly notify?: (text: string) => Promise<void>
  /** Adapter-specific raw client (e.g. zapo WaClient), when needed. */
  readonly raw: unknown
  /** Resolve a recent inbound message event by its stanza id (for media download). */
  readonly resolveMessageEvent?: (id: string) => unknown
}

export interface IrisTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly name: string
  readonly description: string
  /** Permission tag checked against config.toolPermissions. */
  readonly permission: string
  /** Owner-only tools are hidden from delegates and denied if called anyway. */
  readonly ownerOnly?: boolean
  readonly schema: TSchema
  execute(
    input: z.infer<TSchema>,
    ctx: ToolContext
  ): Promise<string>
}
