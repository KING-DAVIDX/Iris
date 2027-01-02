import { z } from 'zod'
import { toWhatsApp } from '../../agent/format'
import type { WaSendMessageContent, WaSendMessageOptions } from 'zapo-js'
import type { IrisTool, ToolContext } from '../types'
import { requireConfirm, wa } from './helpers'

const inputSchema = z.object({
  action: z.enum(['send', 'reply', 'react', 'poll', 'revoke', 'pin', 'unpin']),
  to: z.string().min(3).describe('Recipient JID (user, group or channel)'),
  text: z.string().max(4000).optional().describe('Text for send/reply or poll question'),
  messageId: z.string().optional().describe('Target message id for reply/react/revoke/pin'),
  fromMe: z.boolean().optional().describe('Whether the target message was sent by this account'),
  participant: z.string().optional().describe('Group participant JID of the target message'),
  options: z.array(z.string().min(1).max(100)).max(12).optional().describe('Poll options'),
  selectableCount: z.number().int().min(1).max(12).optional()
})

function target(ctx: ToolContext, input: z.infer<typeof inputSchema>) {
  return {
    remoteJid: input.to,
    id: input.messageId ?? '',
    fromMe: input.fromMe ?? false,
    ...(input.participant ? { participant: input.participant } : {})
  }
}

export function createWhatsAppMessageTool(): IrisTool<typeof inputSchema> {
  return {
    name: 'whatsapp_message',
    description:
      'Send or manage WhatsApp messages: send text, reply, react, create a poll, revoke (delete for everyone), pin, or unpin.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      const sendOpts: WaSendMessageOptions | undefined =
        input.action === 'reply' && input.messageId
          ? { quote: target(ctx, input) }
          : undefined

      switch (input.action) {
        case 'send': {
          if (!input.text) return 'text is required for send.'
          const res = await client.message.send(input.to, toWhatsApp(input.text), sendOpts)
          return `Sent message ${res.id ?? ''} to ${input.to}.`
        }
        case 'reply': {
          if (!input.text || !input.messageId) return 'text and messageId are required for reply.'
          const content: WaSendMessageContent = { type: 'text', text: toWhatsApp(input.text) }
          const res = await client.message.send(input.to, content, sendOpts)
          return `Replied with message ${res.id ?? ''}.`
        }
        case 'react': {
          if (!input.messageId || input.text === undefined) {
            return 'messageId and text (emoji, or empty to unreact) are required for react.'
          }
          const res = await client.message.send(input.to, {
            type: 'reaction',
            emoji: input.text,
            target: target(ctx, input)
          })
          return `Reaction sent (${res.id ?? ''}).`
        }
        case 'poll': {
          if (!input.text || !input.options?.length) {
            return 'text (question) and options are required for poll.'
          }
          const res = await client.message.send(input.to, {
            type: 'poll',
            name: input.text,
            options: input.options,
            selectableCount: input.selectableCount ?? 1
          })
          return `Poll sent (${res.id ?? ''}).`
        }
        case 'revoke': {
          if (!input.messageId) return 'messageId is required for revoke.'
          const denied = await requireConfirm(
            ctx,
            `Delete message ${input.messageId} for everyone in ${input.to}?`
          )
          if (denied) return denied
          await client.message.send(input.to, {
            type: 'revoke',
            target: target(ctx, input)
          })
          return 'Message revoked for everyone.'
        }
        case 'pin':
        case 'unpin': {
          if (!input.messageId) return 'messageId is required for pin/unpin.'
          await client.message.send(input.to, {
            type: input.action,
            target: target(ctx, input)
          })
          return `Message ${input.action}ned.`
        }
      }
    }
  }
}
