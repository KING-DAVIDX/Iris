import { z } from 'zod'
import type { IrisTool } from '../types'
import { readSafeLocalFile, requireConfirm, wa } from './helpers'

const inputSchema = z.object({
  action: z.enum(['get_picture', 'get_about', 'set_about', 'set_name', 'set_picture', 'delete_picture', 'get_text_status', 'set_text_status']),
  jid: z.string().optional().describe('Target JID (default: own account where applicable; group JID for group picture)'),
  text: z.string().max(500).optional().describe('About text, display name, or text-status text'),
  emoji: z.string().max(16).optional(),
  picturePath: z.string().optional().describe('Local square JPEG path for set_picture')
})

export function createWhatsAppProfileTool(allowedRoots: readonly string[] = ['./workspace', './data']): IrisTool<typeof inputSchema> {
  return {
    name: 'whatsapp_profile',
    description:
      'WhatsApp profile: get_picture, get_about, set_about, set_name (push name), set_picture/delete_picture (own or group), get/set_text_status (emoji + text). Changes ask owner confirmation.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      switch (input.action) {
        case 'get_picture': {
          if (!input.jid) return 'jid is required for get_picture.'
          const pic = await client.profile.getProfilePicture(input.jid)
          return pic.url ? `Picture: ${pic.url}` : 'No profile picture.'
        }
        case 'get_about': {
          if (!input.jid) return 'jid is required for get_about.'
          const res = await client.profile.getStatus(input.jid)
          return res.status ?? '(no about text)'
        }
        case 'set_about': {
          if (input.text === undefined) return 'text is required for set_about.'
          const denied = await requireConfirm(ctx, `Set About to "${input.text}"?`)
          if (denied) return denied
          await client.profile.setStatus(input.text)
          return 'About updated.'
        }
        case 'set_name': {
          if (!input.text) return 'text (name) is required for set_name.'
          const denied = await requireConfirm(ctx, `Set display name to "${input.text}"?`)
          if (denied) return denied
          await client.profile.setPushName(input.text)
          return 'Display name updated.'
        }
        case 'set_picture': {
          if (!input.picturePath) return 'picturePath is required for set_picture.'
          const denied = await requireConfirm(ctx, `Set profile picture from ${input.picturePath}${input.jid ? ` for ${input.jid}` : ''}?`)
          if (denied) return denied
          const picture = await readSafeLocalFile(allowedRoots, input.picturePath, 5 * 1024 * 1024, ctx, 'set_picture')
          const id = await client.profile.setProfilePicture(picture.bytes, input.jid)
          return `Profile picture updated (${id ?? 'ok'}).`
        }
        case 'delete_picture': {
          const denied = await requireConfirm(ctx, `Delete profile picture${input.jid ? ` for ${input.jid}` : ''}?`)
          if (denied) return denied
          await client.profile.deleteProfilePicture(input.jid)
          return 'Profile picture deleted.'
        }
        case 'get_text_status': {
          if (!input.jid) return 'jid is required for get_text_status.'
          const [res] = await client.profile.getTextStatuses([input.jid])
          return res?.text ? `${res.emoji ?? ''} ${res.text}`.trim() : '(no text status)'
        }
        case 'set_text_status': {
          const denied = await requireConfirm(ctx, `Set text status to "${input.emoji ?? ''} ${input.text ?? ''}"?`)
          if (denied) return denied
          await client.profile.setTextStatus({
            text: input.text ?? null,
            emoji: input.emoji ?? null
          })
          return 'Text status updated.'
        }
      }
    }
  }
}
