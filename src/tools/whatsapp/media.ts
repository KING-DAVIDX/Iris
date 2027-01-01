import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { WaSendMessageContent } from 'zapo-js'
import type { IrisTool } from '../types'
import { requireConfirm, wa } from './helpers'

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
  const safePath = (p: string): string => {
    const full = resolve(p)
    if (!roots.some((r) => full === r || full.startsWith(r + sep))) {
      throw new Error(`Path outside allowed dirs (${roots.join(', ')}): ${p}`)
    }
    return full
  }
  return {
    name: 'whatsapp_media',
    description:
      'Send WhatsApp media (image/video/audio/document/sticker) from a local file in the Iris workspace/data dirs or a URL, or download media from a recent inbound message by messageId.',
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      if (input.action === 'download') {
        if (!input.messageId) return 'messageId is required for download.'
        const event = ctx.resolveMessageEvent?.(input.messageId)
        if (!event) return 'Message not in recent cache; cannot download.'
        const bytes = await ctx.transport.downloadMedia(event)
        const dir = join(roots[roots.length - 1] ?? '.', 'media')
        mkdirSync(dir, { recursive: true })
        const out = join(dir, `${input.messageId}.bin`)
        writeFileSync(out, bytes)
        return `Downloaded ${bytes.length} bytes to ${out}.`
      }
      if (!input.to) return 'to is required for sends.'
      if (!input.path && !input.url) return 'path or url is required for sends.'
      let media: Uint8Array
      let fileName: string | undefined
      if (input.path) {
        const full = safePath(input.path)
        media = new Uint8Array(readFileSync(full))
        fileName = basename(full)
      } else {
        const denied = await requireConfirm(ctx, `Fetch and send media from ${input.url} to ${input.to}?`)
        if (denied) return denied
        const res = await fetch(input.url!)
        if (!res.ok) return `Fetch failed: HTTP ${res.status}`
        media = new Uint8Array(await res.arrayBuffer())
        fileName = basename(new URL(input.url!).pathname) || undefined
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
