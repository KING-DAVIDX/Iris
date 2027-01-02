/**
 * Telegram adapter over the raw Bot API (fetch + long polling, no deps).
 *
 * Inbound: getUpdates long-poll (message + callback_query). Outbound:
 * sendMessage chunked to 4000 chars, inline-keyboard confirm prompts whose
 * callback_query answers are routed to onConfirmAnswer.
 */
import { chunkText } from './types'
import type { ChannelAdapter, ChannelMessage, ConfirmAnswerHandler, FetchFn } from './types'

export interface TelegramOptions {
  fetchFn?: FetchFn
  /** Default https://api.telegram.org (point at a local Bot API server if wanted). */
  apiBase?: string
  /** If set, only this user (plus allowedIds) may talk to the bot / answer confirms. */
  ownerId?: string | number
  allowedIds?: readonly (string | number)[]
}

interface TelegramUser {
  id: number
  is_bot?: boolean
  first_name?: string
  last_name?: string
  username?: string
}

interface TelegramEntity {
  type: string
  offset: number
  length: number
  user?: TelegramUser
}

interface TelegramFileRef {
  file_id: string
  file_size?: number
  width?: number
  height?: number
  mime_type?: string
  file_name?: string
}

interface TelegramMessage {
  message_id: number
  from?: TelegramUser
  sender_chat?: { id: number; title?: string; username?: string }
  chat: { id: number; type: string; title?: string; username?: string }
  text?: string
  caption?: string
  entities?: TelegramEntity[]
  caption_entities?: TelegramEntity[]
  photo?: TelegramFileRef[]
  voice?: TelegramFileRef
  audio?: TelegramFileRef
  document?: TelegramFileRef
  video?: TelegramFileRef
  reply_to_message?: { from?: TelegramUser }
}

interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
  callback_query?: {
    id: string
    from: TelegramUser
    data?: string
    message?: TelegramMessage
  }
}

export function telegramConfirmKeyboard(): {
  inline_keyboard: { text: string; callback_data: string }[][]
} {
  return {
    inline_keyboard: [
      [
        { text: '✅ Yes', callback_data: 'iris:yes' },
        { text: '❌ No', callback_data: 'iris:no' }
      ]
    ]
  }
}

function mentionsBot(
  text: string,
  entities: TelegramEntity[] | undefined,
  botId: string | undefined,
  botUsername: string | undefined
): boolean {
  const uname = botUsername?.replace(/^@/, '').toLowerCase()
  for (const e of entities ?? []) {
    if (e.type === 'text_mention' && botId !== undefined && String(e.user?.id) === botId) return true
    if ((e.type === 'mention' || e.type === 'bot_command') && uname) {
      const slice = text.slice(e.offset, e.offset + e.length).toLowerCase()
      if (slice === `@${uname}` || slice.endsWith(`@${uname}`)) return true
    }
  }
  return uname ? text.toLowerCase().includes(`@${uname}`) : false
}

/** Pure update → ChannelMessage mapping (null for non-message updates / own messages). */
export function parseTelegramUpdate(
  update: unknown,
  botId?: string | number,
  botUsername?: string
): ChannelMessage | null {
  const u = update as TelegramUpdate | null
  const msg = u?.message
  if (!u || !msg?.chat) return null
  const botIdStr = botId === undefined ? undefined : String(botId)
  if (botIdStr !== undefined && msg.from && String(msg.from.id) === botIdStr) return null

  const text = msg.text ?? msg.caption ?? ''
  let media: ChannelMessage['media']
  if (msg.photo?.length) {
    const largest = [...msg.photo].sort(
      (a, b) =>
        (b.file_size ?? (b.width ?? 0) * (b.height ?? 0)) -
        (a.file_size ?? (a.width ?? 0) * (a.height ?? 0))
    )[0]
    if (largest) media = { kind: 'image', ref: largest.file_id }
  } else if (msg.voice) {
    media = { kind: 'audio', ref: msg.voice.file_id, mimetype: msg.voice.mime_type }
  } else if (msg.audio) {
    media = {
      kind: 'audio',
      ref: msg.audio.file_id,
      mimetype: msg.audio.mime_type,
      fileName: msg.audio.file_name
    }
  } else if (msg.document) {
    media = {
      kind: 'document',
      ref: msg.document.file_id,
      mimetype: msg.document.mime_type,
      fileName: msg.document.file_name
    }
  } else if (msg.video) {
    media = {
      kind: 'document',
      ref: msg.video.file_id,
      mimetype: msg.video.mime_type,
      fileName: msg.video.file_name
    }
  }

  const senderName = msg.from
    ? [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username
    : msg.sender_chat?.title

  return {
    id: String(msg.message_id),
    channel: 'telegram',
    chatId: String(msg.chat.id),
    senderId: String(msg.from?.id ?? msg.sender_chat?.id ?? msg.chat.id),
    senderName,
    text,
    isGroup: msg.chat.type === 'group' || msg.chat.type === 'supergroup' || msg.chat.type === 'channel',
    mentionsBot: mentionsBot(text, msg.entities ?? msg.caption_entities, botIdStr, botUsername),
    replyToBot:
      botIdStr !== undefined &&
      msg.reply_to_message?.from !== undefined &&
      String(msg.reply_to_message.from.id) === botIdStr,
    media,
    raw: update
  }
}

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = 'telegram' as const
  private readonly token: string
  private readonly fetchFn: FetchFn
  private readonly apiBase: string
  private readonly allowed: Set<string> | undefined
  private botIdValue: string | undefined
  private botUsername: string | undefined
  private offset = 0
  private stopped = true
  private abort: AbortController | undefined
  private pollPromise: Promise<void> | undefined
  private wake: (() => void) | undefined
  private onMessage: ((m: ChannelMessage) => Promise<void>) | undefined
  private onConfirmAnswer: ConfirmAnswerHandler | undefined

  constructor(token: string, opts: TelegramOptions = {}) {
    if (!token) throw new Error('TelegramAdapter: token is required')
    this.token = token
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init))
    this.apiBase = (opts.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, '')
    const ids = [...(opts.allowedIds ?? []), ...(opts.ownerId !== undefined ? [opts.ownerId] : [])]
    this.allowed = ids.length > 0 ? new Set(ids.map(String)) : undefined
  }

  botId(): string | undefined {
    return this.botIdValue
  }

  private async api<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchFn(`${this.apiBase}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal
    })
    const body = (await res.json().catch(() => null)) as
      | { ok: boolean; result?: T; description?: string }
      | null
    if (!res.ok || !body?.ok) {
      throw new Error(`Telegram ${method} failed (${res.status}): ${body?.description ?? 'unknown error'}`)
    }
    return body.result as T
  }

  async start(
    onMessage: (m: ChannelMessage) => Promise<void>,
    onConfirmAnswer?: ConfirmAnswerHandler
  ): Promise<void> {
    if (!this.stopped) return
    this.onMessage = onMessage
    this.onConfirmAnswer = onConfirmAnswer
    const me = await this.api<TelegramUser>('getMe', {})
    this.botIdValue = String(me.id)
    this.botUsername = me.username
    this.stopped = false
    this.pollPromise = this.pollLoop()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.abort?.abort()
    this.wake?.()
    await this.pollPromise?.catch(() => undefined)
    this.pollPromise = undefined
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      this.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 1000
    while (!this.stopped) {
      try {
        this.abort = new AbortController()
        const updates = await this.api<TelegramUpdate[]>(
          'getUpdates',
          { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          this.abort.signal
        )
        backoffMs = 1000
        for (const update of updates) {
          this.offset = Math.max(this.offset, update.update_id + 1)
          await this.handleUpdate(update).catch((err) =>
            console.error('[telegram] update handler failed:', err)
          )
        }
      } catch (err) {
        if (this.stopped) break
        console.error(`[telegram] getUpdates failed, retrying in ${backoffMs}ms:`, err)
        await this.sleep(backoffMs)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  }

  private isAllowed(senderId: string): boolean {
    return !this.allowed || this.allowed.has(senderId)
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    const cb = update.callback_query
    if (cb) {
      const approved = cb.data === 'iris:yes' ? true : cb.data === 'iris:no' ? false : undefined
      const chatId = cb.message ? String(cb.message.chat.id) : undefined
      if (approved !== undefined && chatId !== undefined && this.isAllowed(String(cb.from.id))) {
        this.onConfirmAnswer?.(chatId, String(cb.from.id), approved)
      }
      await this.api('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: approved === undefined ? undefined : approved ? 'Approved' : 'Declined'
      }).catch(() => undefined)
      if (approved !== undefined && cb.message) {
        const original = cb.message.text ?? cb.message.caption ?? ''
        await this.api('editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${original}${original ? '\n\n' : ''}${approved ? '✅ Approved' : '❌ Declined'}`,
          reply_markup: { inline_keyboard: [] }
        }).catch(() => undefined)
      }
      return
    }
    const message = parseTelegramUpdate(update, this.botIdValue, this.botUsername)
    if (message && this.isAllowed(message.senderId)) await this.onMessage?.(message)
  }

  async sendText(
    chatId: string,
    text: string,
    opts?: { replyToId?: string }
  ): Promise<string | undefined> {
    let lastId: string | undefined
    const chunks = chunkText(text || ' ', 4000)
    for (const [i, chunk] of chunks.entries()) {
      const replyId = i === 0 && opts?.replyToId ? Number(opts.replyToId) : NaN
      const sent = await this.api<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: chunk,
        ...(Number.isFinite(replyId) ? { reply_parameters: { message_id: replyId } } : {})
      })
      lastId = String(sent.message_id)
    }
    return lastId
  }

  async sendConfirm(chatId: string, description: string): Promise<void> {
    await this.api('sendMessage', {
      chat_id: chatId,
      text: `⚠️ ${description}\n\nApprove?`,
      reply_markup: telegramConfirmKeyboard()
    })
  }

  async sendTyping(chatId: string): Promise<void> {
    await this.api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined)
  }
}
