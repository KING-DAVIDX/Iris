/**
 * Channel adapter boundary. WhatsApp is the original channel; Telegram and
 * Discord adapters normalize into the same shapes so the agent core never
 * sees platform-specific payloads (except via `raw`, kept for escape hatches).
 */

export type ChannelKind = 'whatsapp' | 'telegram' | 'discord'

export interface ChannelMessage {
  id: string
  channel: ChannelKind
  chatId: string
  senderId: string
  senderName?: string
  text: string
  isGroup: boolean
  mentionsBot?: boolean
  replyToBot?: boolean
  media?: {
    kind: 'image' | 'audio' | 'document'
    url?: string
    /** Opaque platform reference (e.g. a Telegram file_id) for later download. */
    ref?: unknown
    mimetype?: string
    fileName?: string
  }
  raw: unknown
}

/** Called when a user answers a sendConfirm prompt. */
export type ConfirmAnswerHandler = (chatId: string, senderId: string, approved: boolean) => void

/** Minimal fetch shape adapters depend on; injectable for tests. */
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export interface ChannelAdapter {
  kind: ChannelKind
  /**
   * Begin receiving. Resolves once the adapter is started (polling loop /
   * gateway connection kicked off), not when it stops — call stop() to end.
   */
  start(
    onMessage: (m: ChannelMessage) => Promise<void>,
    onConfirmAnswer?: ConfirmAnswerHandler
  ): Promise<void>
  stop(): Promise<void>
  /** Send text (chunked to the platform limit). Returns the last message id, if known. */
  sendText(chatId: string, text: string, opts?: { replyToId?: string }): Promise<string | undefined>
  /** Ask the chat to approve/decline an action; the answer arrives via onConfirmAnswer. */
  sendConfirm(chatId: string, description: string): Promise<void>
  sendTyping?(chatId: string): Promise<void>
  botId?(): string | undefined
}

/**
 * Split text into chunks of at most `limit` chars, preferring to break on a
 * newline, then a space, in the back half of the window; hard-cut otherwise.
 */
export function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n')
    if (cut < limit / 2) cut = window.lastIndexOf(' ')
    if (cut < limit / 2) cut = limit
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks.filter((c) => c.length > 0)
}
