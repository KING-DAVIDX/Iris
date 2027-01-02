import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import type { WaSendMessageContent } from 'zapo-js'
import type { IrisTool } from '../types'
import { readSafeLocalFile, requireConfirm, wa } from './helpers'
import { fetchPublicBytes } from '../web'

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024

const inputSchema = z.object({
  action: z.enum(['send_image', 'send_video', 'send_audio', 'send_document', 'send_sticker', 'download']),
  to: z.string().optional().describe('Recipient JID for sends'),
  path: z.string().optional().describe('Local file path (inside Iris workspace/data dirs)'),
  url: z.string().optional().describe('Remote media URL to fetch and send'),
  caption: z.string().max(1000).optional(),
  messageId: z.string().optional().describe('Inbound message id for download'),
  voiceNote: z.boolean().optional().describe('Send audio as voice note (ptt)')
})

const KIND = {
  send_image: 'image',
  send_video: 'video',
  send_audio: 'audio',
  send_document: 'document',
  send_sticker: 'sticker'
} as const

export function createWhatsAppMediaTool(allowedRoots: readonly string[]): IrisTool<typeof inputSchema> {
  const roots = allowedRoots.map((r) => resolve(r))
  return {
    name: 'whatsapp_media',
    description:
      'Owner-only. Send WhatsApp media (image/video/audio/document/sticker) from a local file in the Iris workspace/data dirs or a public URL (SSRF-guarded, 25MB cap), or download media from a recent inbound message by messageId.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      if (input.action === 'download') {
        if (!input.messageId) return 'messageId is required for download.'
        const event = ctx.resolveMessageEvent?.(input.messageId)
        if (!event) return 'Message not in recent cache; cannot download.'
        const bytes = await ctx.transport.downloadMedia(event)
        if (bytes.length > MAX_MEDIA_BYTES) return `Download too large (${bytes.length}B > ${MAX_MEDIA_BYTES}B cap).`
        const dir = join(roots[roots.length - 1] ?? '.', 'media')
        mkdirSync(dir, { recursive: true })
        const safeId = input.messageId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'media'
        const out = join(dir, `${safeId}.bin`)
        writeFileSync(out, bytes)
        return `Downloaded ${bytes.length} bytes to ${out}.`
      }
      if (!input.to) return 'to is required for sends.'
      if (!input.path && !input.url) return 'path or url is required for sends.'
      // Sending media outside the current chat is externally visible: confirm.
      if (input.to !== ctx.chatJid) {
        const denied = await requireConfirm(ctx, `Send ${input.action.replace('send_', '')} to ${input.to}?`)
        if (denied) return denied
      }
      let media: Uint8Array
      let fileName: string | undefined
      if (input.path) {
        const local = await readSafeLocalFile(roots, input.path, MAX_MEDIA_BYTES, ctx, 'whatsapp_media')
        media = local.bytes
        fileName = local.fileName
      } else {
        const denied = await requireConfirm(ctx, `Fetch and send media from ${input.url} to ${input.to}?`)
        if (denied) return denied
        // SSRF-guarded (private IPs + redirect hops blocked), timeout + size cap.
        const fetched = await fetchPublicBytes(input.url!, MAX_MEDIA_BYTES, 20_000)
        media = fetched.bytes
        fileName = basename(new URL(fetched.url).pathname) || undefined
      }
      const kind = KIND[input.action]
      const content = {
        type: kind,
        media,
        ...(input.caption && kind !== 'audio' && kind !== 'sticker' ? { caption: input.caption } : {}),
        ...(kind === 'document' && fileName ? { fileName } : {}),
        ...(kind === 'audio' && input.voiceNote ? { ptt: true } : {})
      } as unknown as WaSendMessageContent
      const res = await client.message.send(input.to, content)
      return `Sent ${kind} (${res.id}) to ${input.to}.`
    }
  }
}
