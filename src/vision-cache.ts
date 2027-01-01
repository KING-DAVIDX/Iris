import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { IrisDb, MediaCacheRow } from './db'
import type { IrisLogger } from './log'
import type { ChatImage } from './providers/types'
import type { ProviderManager } from './providers/manager'

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** Hermes-style media cache: image/sticker bytes saved under data/media,
 *  auxiliary vision description stored in SQLite keyed by message id.
 *  Quote/reply to an old image recovers description (and file) by id. */
export class VisionCache {
  constructor(
    private readonly db: IrisDb,
    private readonly dataDir: string,
    private readonly providers: ProviderManager,
    private readonly log: IrisLogger
  ) {}

  private dir(): string {
    const d = join(this.dataDir, 'media')
    mkdirSync(d, { recursive: true })
    return d
  }

  /** Save normalized image bytes; returns path. */
  saveFile(messageId: string, image: ChatImage): string {
    const safe = messageId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'media'
    const ext = image.mime === 'image/jpeg' ? 'jpg' : 'png'
    const path = join(this.dir(), `${safe}.${ext}`)
    writeFileSync(path, Buffer.from(image.base64, 'base64'))
    return path
  }

  loadFile(row: MediaCacheRow): ChatImage | null {
    if (!row.filePath || !existsSync(row.filePath)) return null
    try {
      return {
        mime: row.mime ?? 'image/png',
        base64: readFileSync(row.filePath).toString('base64')
      }
    } catch {
      return null
    }
  }

  get(chatJid: string, messageId: string): MediaCacheRow | null {
    return this.db.getMediaCache(chatJid, messageId)
  }

  /** Describe (aux vision) + cache. Reuses cached description if present. */
  async describeAndCache(args: {
    chatJid: string
    messageId: string
    kind: string
    image: ChatImage
    caption?: string
    detail?: boolean
  }): Promise<MediaCacheRow> {
    const existing = this.get(args.chatJid, args.messageId)
    if (existing?.description) return existing
    const filePath = this.saveFile(args.messageId, args.image)
    const { description, model } = await this.providers.describeImages(
      [args.image],
      args.kind,
      args.caption ?? '',
      args.detail ?? false,
      args.chatJid
    )
    const row: MediaCacheRow = {
      chatJid: args.chatJid,
      messageId: args.messageId,
      kind: args.kind,
      description,
      filePath,
      mime: args.image.mime,
      caption: args.caption ?? '',
      model,
      createdAtMs: Date.now()
    }
    this.db.saveMediaCache(row)
    this.prune()
    return row
  }

  /** Cache file even when description fails / direct mode, so a later
   *  quote can still recover the image and describe it then. */
  cacheFileOnly(args: {
    chatJid: string
    messageId: string
    kind: string
    image: ChatImage
    caption?: string
  }): void {
    if (this.get(args.chatJid, args.messageId)) return
    try {
      this.db.saveMediaCache({
        chatJid: args.chatJid,
        messageId: args.messageId,
        kind: args.kind,
        description: '',
        filePath: this.saveFile(args.messageId, args.image),
        mime: args.image.mime,
        caption: args.caption ?? '',
        model: '',
        createdAtMs: Date.now()
      })
      this.prune()
    } catch (err) {
      this.log.warn({ err }, 'media cache save failed')
    }
  }

  prune(): void {
    try {
      for (const f of this.db.pruneMediaCache(MAX_AGE_MS)) {
        try { rmSync(f) } catch { /* already gone */ }
      }
    } catch (err) {
      this.log.warn({ err }, 'media cache prune failed')
    }
  }
}

export function visionNote(row: MediaCacheRow): string {
  const label = row.kind === 'sticker' ? 'Sticker' : row.kind === 'video' ? 'Video thumbnail' : 'Image'
  return `[${label} vision description (cached, message ${row.messageId}): ${row.description}]`
}

/** Kind of media inside a raw zapo event, for quoted-message recovery. */
export function rawMediaKind(raw: unknown): 'image' | 'sticker' | 'video' | null {
  const m = (raw as { message?: Record<string, unknown> })?.message
  if (!m) return null
  if (m.imageMessage) return 'image'
  if (m.stickerMessage) return 'sticker'
  if (m.videoMessage) return 'video'
  return null
}
