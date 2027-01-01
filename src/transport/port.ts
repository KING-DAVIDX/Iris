/**
 * Swappable WhatsApp transport boundary. The agent core only sees these
 * normalized events and methods; zapo-specific details stay in the adapter.
 */

export type JidKind = 'pn' | 'lid' | 'group' | 'channel' | 'status' | 'unknown'

export interface InboundMedia {
  readonly kind: 'image' | 'video' | 'audio' | 'document' | 'sticker'
  readonly mimetype?: string
  readonly caption?: string
  readonly fileName?: string
  /** Opaque adapter reference used by WhatsAppPort.downloadMedia. */
  readonly ref: unknown
}

export interface NormalizedMessage {
  readonly id: string
  readonly chatJid: string
  readonly senderJid: string
  readonly senderName?: string
  readonly text: string
  readonly timestampMs: number
  readonly isFromMe: boolean
  readonly isGroup: boolean
  readonly altChatJid?: string
  readonly altSenderJid?: string
  /** JIDs @-mentioned in this message. */
  readonly mentions?: readonly string[]
  /** Author of the quoted message when this is a reply. */
  readonly quotedParticipant?: string
  readonly quotedMessageId?: string
  readonly media?: InboundMedia
  /** The raw adapter event, for raw API access when needed. */
  readonly raw: unknown
}

export interface NormalizedReaction {
  readonly chatJid: string
  readonly senderJid: string
  readonly targetMessageId: string
  readonly emoji?: string
  readonly raw: unknown
}

export interface NormalizedPollVote {
  readonly chatJid: string
  readonly senderJid: string
  readonly pollMessageId: string
  readonly optionNames: readonly string[]
  readonly raw: unknown
}

export interface NormalizedChannelEvent {
  readonly kind: string
  readonly chatJid: string
  readonly actorJid?: string
  readonly text?: string
  readonly raw: unknown
}

export interface NormalizedStatusEvent {
  readonly kind: string
  readonly chatJid: string
  readonly senderJid?: string
  readonly text?: string
  readonly raw: unknown
}

export interface NormalizedPresenceEvent {
  readonly jid: string
  readonly status: string
  readonly lastSeenMs?: number
  readonly raw: unknown
}

export interface NormalizedGroupEvent {
  readonly kind: string
  readonly groupJid: string
  readonly actorJid?: string
  readonly subject?: string
  readonly participants?: readonly string[]
  readonly raw: unknown
}

export interface NormalizedCallEvent {
  readonly type: string
  readonly callerJid?: string
  readonly isVideo: boolean
  readonly groupJid?: string
  readonly raw: unknown
}

export interface NormalizedEventMap {
  message: NormalizedMessage
  reaction: NormalizedReaction
  poll: NormalizedPollVote
  channel: NormalizedChannelEvent
  status: NormalizedStatusEvent
  presence: NormalizedPresenceEvent
  group: NormalizedGroupEvent
  call: NormalizedCallEvent
  connected: { readonly isNewLogin: boolean }
  disconnected: { readonly reason?: string; readonly code?: number; readonly isLogout: boolean }
  loggedOut: { readonly reason?: string }
  qr: { readonly qr: string; readonly ttlMs: number }
  pairingCode: { readonly code: string }
  paired: { readonly jid?: string; readonly lid?: string }
}

export type NormalizedEventName = keyof NormalizedEventMap

export interface SendTextOptions {
  readonly quote?: unknown
  readonly mentions?: readonly string[]
}

export interface WhatsAppPort {
  readonly kind: 'zapo' | 'baileys'
  connect(): Promise<void>
  disconnect(): Promise<void>
  logout(): Promise<void>
  on<K extends NormalizedEventName>(
    event: K,
    listener: (payload: NormalizedEventMap[K]) => void
  ): () => void
  sendText(to: string, text: string, options?: SendTextOptions): Promise<string | undefined>
  sendComposing(to: string, active: boolean): Promise<void>
  setPresenceAvailable(): Promise<void>
  sendReceipt(event: unknown, type?: 'read' | 'received'): Promise<void>
  downloadMedia(ref: unknown): Promise<Uint8Array>
  /** This account's own JIDs (phone + LID), empty before pairing. */
  ownJids(): readonly string[]
  /** Adapter-specific handle for tools that need coordinator APIs directly. */
  readonly raw: unknown
}

export function jidKind(jid: string | undefined): JidKind {
  if (!jid) return 'unknown'
  if (jid.endsWith('@g.us')) return 'group'
  if (jid.endsWith('@newsletter')) return 'channel'
  if (jid === 'status@broadcast') return 'status'
  if (jid.endsWith('@lid')) return 'lid'
  if (jid.endsWith('@s.whatsapp.net')) return 'pn'
  return 'unknown'
}

export function stripDevice(jid: string): string {
  const at = jid.indexOf('@')
  if (at < 0) return jid.split(':')[0] ?? jid
  const local = (jid.slice(0, at).split(':')[0] ?? '')
  return `${local}${jid.slice(at)}`
}

export function bareJid(jid: string): string | undefined {
  const local = stripDevice(jid).split('@')[0]
  return local && /^\d+$/.test(local) ? local : undefined
}
