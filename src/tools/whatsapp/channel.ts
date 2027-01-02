import { z } from 'zod'
import type { IrisTool } from '../types'
import { readSafeLocalFile, requireConfirm, wa } from './helpers'

const inputSchema = z.object({
  action: z.enum(['info', 'list', 'post', 'post_poll', 'update', 'create', 'follow', 'unfollow', 'mute', 'unmute', 'delete']),
  channelJid: z.string().optional().describe('Channel JID, e.g. 120363…@newsletter'),
  text: z.string().max(4000).optional().describe('Post text, or poll question'),
  options: z.array(z.string().min(1).max(100)).max(12).optional().describe('Poll options'),
  name: z.string().max(100).optional().describe('Channel name for create/update'),
  description: z.string().max(500).optional(),
  picturePath: z.string().optional().describe('Local JPEG/PNG path for channel picture (update/create)')
})

export function createWhatsAppChannelTool(allowedRoots: readonly string[] = ['./workspace', './data']): IrisTool<typeof inputSchema> {
  return {
    name: 'whatsapp_channel',
    description:
      'Manage WhatsApp Channels (newsletters): info, list subscribed, post text/poll, update name/description/picture, create, follow/unfollow, mute/unmute, delete. Posting and profile changes ask owner confirmation.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      const jid = input.channelJid ?? ''
      switch (input.action) {
        case 'list': {
          const channels = await client.newsletter.listSubscribed()
          if (!channels.length) return 'No subscribed channels.'
          return channels
            .map((c) => `${c.name ?? '(unnamed)'} — ${c.jid} — ${c.subscribersCount ?? '?'} subscribers — role ${c.viewerRole ?? '?'}`)
            .join('\n')
        }
        case 'info': {
          if (!jid) return 'channelJid is required for info.'
          const c = await client.newsletter.fetch(jid)
          return JSON.stringify({
            jid: c.jid, name: c.name, description: c.description,
            subscribers: c.subscribersCount, role: c.viewerRole,
            invite: c.invite, verification: c.verification
          })
        }
        case 'post': {
          if (!jid || !input.text) return 'channelJid and text are required for post.'
          const denied = await requireConfirm(ctx, `Post to channel ${jid}?\n"${input.text.slice(0, 200)}"`)
          if (denied) return denied
          const res = await client.newsletter.send(jid, { type: 'text', text: input.text })
          return `Posted to channel (${res.id}).`
        }
        case 'post_poll': {
          if (!jid || !input.text || !input.options?.length) return 'channelJid, text and options are required for post_poll.'
          const denied = await requireConfirm(ctx, `Post poll to channel ${jid}: "${input.text}"?`)
          if (denied) return denied
          const res = await client.newsletter.send(jid, {
            type: 'poll', name: input.text, options: input.options, selectableCount: 1
          })
          return `Poll posted to channel (${res.id}).`
        }
        case 'update': {
          if (!jid) return 'channelJid is required for update.'
          if (!input.name && !input.description && !input.picturePath) return 'Give name, description and/or picturePath.'
          const denied = await requireConfirm(ctx, `Update channel ${jid} (${[input.name && 'name', input.description && 'description', input.picturePath && 'picture'].filter(Boolean).join(', ')})?`)
          if (denied) return denied
          const picture = input.picturePath
            ? (await readSafeLocalFile(allowedRoots, input.picturePath, 5 * 1024 * 1024, ctx, 'channel picture')).bytes
            : undefined
          const c = await client.newsletter.update(jid, {
            ...(input.name ? { name: input.name } : {}),
            ...(input.description ? { description: input.description } : {}),
            ...(picture ? { picture } : {})
          })
          return `Channel updated: ${c.name ?? jid}.`
        }
        case 'create': {
          if (!input.name) return 'name is required for create.'
          const denied = await requireConfirm(ctx, `Create channel "${input.name}"?`)
          if (denied) return denied
          const picture = input.picturePath
            ? (await readSafeLocalFile(allowedRoots, input.picturePath, 5 * 1024 * 1024, ctx, 'channel picture')).bytes
            : undefined
          const c = await client.newsletter.create({
            name: input.name,
            ...(input.description ? { description: input.description } : {}),
            ...(picture ? { picture } : {})
          })
          return `Channel created: ${c.name ?? input.name} — ${c.jid}.`
        }
        case 'follow':
        case 'unfollow': {
          if (!jid) return `channelJid is required for ${input.action}.`
          if (input.action === 'follow') await client.newsletter.follow(jid)
          else await client.newsletter.unfollow(jid)
          return `${input.action === 'follow' ? 'Following' : 'Unfollowed'} ${jid}.`
        }
        case 'mute':
        case 'unmute': {
          if (!jid) return `channelJid is required for ${input.action}.`
          await client.newsletter.mute({ newsletterJid: jid, mute: input.action === 'mute' })
          return `Channel ${input.action}d.`
        }
        case 'delete': {
          if (!jid) return 'channelJid is required for delete.'
          const denied = await requireConfirm(ctx, `DELETE channel ${jid} permanently?`)
          if (denied) return denied
          await client.newsletter.delete(jid)
          return 'Channel deleted.'
        }
      }
    }
  }
}
