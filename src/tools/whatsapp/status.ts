import { z } from 'zod'
import type { IrisTool } from '../types'
import { requireConfirm, wa } from './helpers'

const inputSchema = z.object({
  action: z.enum(['post_text', 'revoke', 'set_privacy', 'mute_user', 'unmute_user']),
  text: z.string().max(700).optional().describe('Status text for post_text'),
  recipients: z.array(z.string()).optional()
    .describe('Recipient JIDs who receive the status fanout (required by WhatsApp; pass at least the owner JID)'),
  messageId: z.string().optional().describe('Status message id for revoke'),
  privacy: z.enum(['contacts', 'allowlist', 'denylist', 'close_friends']).optional(),
  userJid: z.string().optional().describe('Contact JID for mute_user/unmute_user')
})

export function createWhatsAppStatusTool(): IrisTool<typeof inputSchema> {
  return {
    name: 'whatsapp_status',
    description:
      'WhatsApp Status (24h broadcast): post_text, revoke, set_privacy (contacts/allowlist/denylist/close_friends), mute/unmute a contact\'s status. Posting asks owner confirmation.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      switch (input.action) {
        case 'post_text': {
          if (!input.text) return 'text is required for post_text.'
          const recipients = input.recipients?.length ? input.recipients : [ctx.actor]
          const denied = await requireConfirm(ctx, `Post status: "${input.text.slice(0, 200)}"?`)
          if (denied) return denied
          const res = await client.status.send({
            content: { type: 'text', text: input.text },
            recipients,
            statusSetting: input.privacy ?? 'contacts'
          })
          return `Status posted (${res.id}).`
        }
        case 'revoke': {
          if (!input.messageId) return 'messageId is required for revoke.'
          const recipients = input.recipients?.length ? input.recipients : [ctx.actor]
          await client.status.revokeStatus({ messageId: input.messageId, recipients })
          return 'Status revoked.'
        }
        case 'set_privacy': {
          if (!input.privacy) return 'privacy is required for set_privacy.'
          const mode = { contacts: 'CONTACTS', allowlist: 'ALLOW_LIST', denylist: 'DENY_LIST', close_friends: 'CLOSE_FRIENDS' } as const
          await client.status.setPrivacy({ mode: mode[input.privacy] })
          return `Status privacy set to ${input.privacy}.`
        }
        case 'mute_user':
        case 'unmute_user': {
          if (!input.userJid) return `userJid is required for ${input.action}.`
          await client.status.setUserMuted(input.userJid, input.action === 'mute_user')
          return `Status ${input.action === 'mute_user' ? 'muted' : 'unmuted'} for ${input.userJid}.`
        }
      }
    }
  }
}
