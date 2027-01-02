/**
 * Discord adapter over the raw Gateway WebSocket + REST API (no deps).
 *
 * Inbound: MESSAGE_CREATE plus slash-command / button INTERACTION_CREATE.
 * Slash commands are acked as deferred, then the agent's first sendText (or
 * sendConfirm) to that chat is delivered as the interaction followup.
 * Outbound: REST messages chunked to 1900 chars, button confirm prompts.
 *
 * Note: reading message text requires the privileged Message Content intent
 * to be enabled for the bot in the Discord developer portal.
 */
import { chunkText } from './types'
import type { ChannelAdapter, ChannelMessage, ConfirmAnswerHandler, FetchFn } from './types'

export interface DiscordOptions {
  fetchFn?: FetchFn
  /** Default wss://gateway.discord.gg/?v=10&encoding=json */
  gatewayUrl?: string
  /** Default https://discord.com/api/v10 */
  apiBase?: string
  /** Needed for slash-command registration; learned from READY/interactions if omitted. */
  applicationId?: string
  /** Injectable for tests; defaults to the global WebSocket (Bun). */
  webSocketCtor?: typeof WebSocket
}

// Guilds | GuildMessages | DirectMessages | MessageContent
const INTENTS = 1 | 512 | 4096 | 32768
/** Gateway close codes that will never succeed on retry (bad token/intents/etc.). */
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])

interface DiscordUser {
  id: string
  username?: string
  global_name?: string
  bot?: boolean
}

interface DiscordAttachment {
  url: string
  filename?: string
  content_type?: string
}

interface DiscordMessageData {
  id: string
  channel_id: string
  guild_id?: string
  author: DiscordUser
  member?: { nick?: string }
  content?: string
  mentions?: { id: string }[]
  referenced_message?: { author?: DiscordUser } | null
  attachments?: DiscordAttachment[]
}

interface DiscordInteractionData {
  id: string
  application_id?: string
  type: number
  token: string
  channel_id?: string
  guild_id?: string
  member?: { user?: DiscordUser; nick?: string }
  user?: DiscordUser
  data?: {
    name?: string
    custom_id?: string
    options?: { name: string; value?: unknown }[]
  }
  message?: { id: string; content?: string }
}

/** Slash commands registered by registerSlashCommands(). */
export function discordSlashCommands(): Record<string, unknown>[] {
  const textOption = (description: string) => [
    { name: 'text', description, type: 3, required: false }
  ]
  return [
    { name: 'iris', description: 'Ask Iris anything', type: 1, options: textOption('Your message') },
    { name: 'new', description: 'Start a new conversation', type: 1 },
    { name: 'model', description: 'Show or switch the model', type: 1, options: textOption('Model name') },
    { name: 'status', description: 'Show Iris status', type: 1 },
    { name: 'help', description: 'Show help', type: 1 },
    { name: 'link', description: 'Link this chat', type: 1, options: textOption('Link code') }
  ]
}

export function discordConfirmComponents(): Record<string, unknown>[] {
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 3, label: '✅ Yes', custom_id: 'iris:yes' },
        { type: 2, style: 4, label: '❌ No', custom_id: 'iris:no' }
      ]
    }
  ]
}

/** Pure MESSAGE_CREATE data → ChannelMessage mapping (null for bot authors). */
export function parseDiscordMessage(data: unknown, botId?: string): ChannelMessage | null {
  const d = data as DiscordMessageData | null
  if (!d?.id || !d.channel_id || !d.author || d.author.bot) return null
  const text = d.content ?? ''
  const attachment = d.attachments?.[0]
  let media: ChannelMessage['media']
  if (attachment) {
    const ct = attachment.content_type ?? ''
    media = {
      kind: ct.startsWith('image/') ? 'image' : ct.startsWith('audio/') ? 'audio' : 'document',
      url: attachment.url,
      ref: attachment.url,
      mimetype: attachment.content_type,
      fileName: attachment.filename
    }
  }
  return {
    id: d.id,
    channel: 'discord',
    chatId: d.channel_id,
    senderId: d.author.id,
    senderName: d.member?.nick ?? d.author.global_name ?? d.author.username,
    text,
    isGroup: Boolean(d.guild_id),
    mentionsBot:
      botId !== undefined &&
      (Boolean(d.mentions?.some((m) => m.id === botId)) ||
        text.includes(`<@${botId}>`) ||
        text.includes(`<@!${botId}>`)),
    replyToBot: botId !== undefined && d.referenced_message?.author?.id === botId,
    media,
    raw: data
  }
}

/** Pure slash-command interaction → synthesized ChannelMessage (null if not one). */
export function parseDiscordInteraction(data: unknown): ChannelMessage | null {
  const d = data as DiscordInteractionData | null
  if (!d || d.type !== 2 || !d.data?.name || !d.channel_id) return null
  const user = d.member?.user ?? d.user
  if (!user) return null
  const arg = d.data.options?.find((o) => o.name === 'text' || o.name === 'name')?.value
  const argText = typeof arg === 'string' ? arg.trim() : ''
  const name = d.data.name
  const text =
    name === 'iris'
      ? argText || '/help'
      : `/${name}${argText ? ` ${argText}` : ''}`
  return {
    id: d.id,
    channel: 'discord',
    chatId: d.channel_id,
    senderId: user.id,
    senderName: d.member?.nick ?? user.global_name ?? user.username,
    text,
    isGroup: Boolean(d.guild_id),
    mentionsBot: true,
    replyToBot: false,
    raw: data
  }
}

interface PendingInteraction {
  applicationId: string
  token: string
}

export class DiscordAdapter implements ChannelAdapter {
  readonly kind = 'discord' as const
  private readonly token: string
  private readonly fetchFn: FetchFn
  private readonly apiBase: string
  private readonly webSocketCtor: typeof WebSocket
  private gatewayUrl: string
  private applicationId: string | undefined
  private botIdValue: string | undefined
  private ws: WebSocket | undefined
  private stopped = true
  private seq: number | null = null
  private sessionId: string | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private heartbeatJitterTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatAcked = true
  private backoffMs = 1000
  private onMessage: ((m: ChannelMessage) => Promise<void>) | undefined
  private onConfirmAnswer: ConfirmAnswerHandler | undefined
  /** Deferred slash interactions awaiting their first reply, FIFO per chat. */
  private readonly pending = new Map<string, PendingInteraction[]>()

  constructor(token: string, opts: DiscordOptions = {}) {
    if (!token) throw new Error('DiscordAdapter: token is required')
    this.token = token
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init))
    this.apiBase = (opts.apiBase ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
    this.gatewayUrl = opts.gatewayUrl ?? 'wss://gateway.discord.gg/?v=10&encoding=json'
    this.applicationId = opts.applicationId
    this.webSocketCtor = opts.webSocketCtor ?? WebSocket
  }

  botId(): string | undefined {
    return this.botIdValue
  }

  private async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bot ${this.token}`,
        'content-type': 'application/json',
        'user-agent': 'Iris (https://github.com/KING-DAVIDX/Iris, 0.1.0)'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    if (res.status === 204) return undefined as T
    const parsed = (await res.json().catch(() => null)) as T | { message?: string } | null
    if (!res.ok) {
      const detail = (parsed as { message?: string } | null)?.message ?? 'unknown error'
      throw new Error(`Discord ${method} ${path} failed (${res.status}): ${detail}`)
    }
    return parsed as T
  }

  /** Register (overwrite) the global slash commands for this application. */
  async registerSlashCommands(): Promise<unknown> {
    if (!this.applicationId) {
      const app = await this.rest<{ id: string }>('GET', '/oauth2/applications/@me')
      this.applicationId = app.id
    }
    return this.rest('PUT', `/applications/${this.applicationId}/commands`, discordSlashCommands())
  }

  async start(
    onMessage: (m: ChannelMessage) => Promise<void>,
    onConfirmAnswer?: ConfirmAnswerHandler
  ): Promise<void> {
    if (!this.stopped) return
    this.onMessage = onMessage
    this.onConfirmAnswer = onConfirmAnswer
    this.stopped = false
    this.connect()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.clearTimers()
    this.ws?.close(1000)
    this.ws = undefined
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.heartbeatJitterTimer) clearTimeout(this.heartbeatJitterTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.heartbeatTimer = this.heartbeatJitterTimer = this.reconnectTimer = undefined
  }

  private connect(): void {
    if (this.stopped) return
    const ws = new this.webSocketCtor(this.gatewayUrl)
    this.ws = ws
    ws.addEventListener('message', (event) => {
      try {
        this.handlePayload(JSON.parse(String((event as MessageEvent).data)))
      } catch (err) {
        console.error('[discord] bad gateway payload:', err)
      }
    })
    ws.addEventListener('close', (event) => {
      const code = (event as CloseEvent).code
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      if (this.heartbeatJitterTimer) clearTimeout(this.heartbeatJitterTimer)
      this.heartbeatTimer = this.heartbeatJitterTimer = undefined
      if (this.stopped) return
      if (FATAL_CLOSE_CODES.has(code)) {
        console.error(`[discord] gateway closed with fatal code ${code}; not reconnecting`)
        this.stopped = true
        return
      }
      this.scheduleReconnect()
    })
    ws.addEventListener('error', () => {
      // 'close' follows and drives reconnect; nothing to do here.
    })
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000)
    console.error(`[discord] gateway disconnected, reconnecting in ${delay}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }

  private sendGateway(op: number, d: unknown): void {
    if (this.ws?.readyState === this.webSocketCtor.OPEN) {
      this.ws.send(JSON.stringify({ op, d }))
    }
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.heartbeatJitterTimer) clearTimeout(this.heartbeatJitterTimer)
    this.heartbeatAcked = true
    const beat = () => {
      if (!this.heartbeatAcked) {
        // Zombie connection: no ACK since last beat — force a resume.
        this.ws?.close(4000)
        return
      }
      this.heartbeatAcked = false
      this.sendGateway(1, this.seq)
    }
    this.heartbeatJitterTimer = setTimeout(() => {
      beat()
      this.heartbeatTimer = setInterval(beat, intervalMs)
    }, intervalMs * Math.random())
  }

  private handlePayload(payload: { op: number; d?: unknown; s?: number | null; t?: string }): void {
    if (typeof payload.s === 'number') this.seq = payload.s
    switch (payload.op) {
      case 10: {
        // Hello → heartbeat, then resume if we can, else identify.
        const { heartbeat_interval } = payload.d as { heartbeat_interval: number }
        this.startHeartbeat(heartbeat_interval)
        if (this.sessionId && this.seq !== null) {
          this.sendGateway(6, { token: this.token, session_id: this.sessionId, seq: this.seq })
        } else {
          this.sendGateway(2, {
            token: this.token,
            intents: INTENTS,
            properties: { os: 'linux', browser: 'iris', device: 'iris' }
          })
        }
        break
      }
      case 11:
        this.heartbeatAcked = true
        break
      case 1:
        this.sendGateway(1, this.seq)
        break
      case 7: // Reconnect requested; session stays resumable.
        this.ws?.close(4000)
        break
      case 9: {
        // Invalid session: d=true means resumable, else start fresh after a pause.
        if (payload.d !== true) {
          this.sessionId = undefined
          this.seq = null
        }
        const ws = this.ws
        setTimeout(() => ws?.close(4000), 1000 + Math.random() * 4000)
        break
      }
      case 0:
        this.handleDispatch(payload.t ?? '', payload.d)
        break
    }
  }

  private handleDispatch(type: string, d: unknown): void {
    if (type === 'READY') {
      const ready = d as {
        user: DiscordUser
        session_id: string
        resume_gateway_url?: string
        application?: { id: string }
      }
      this.botIdValue = ready.user.id
      this.sessionId = ready.session_id
      if (ready.application?.id) this.applicationId ??= ready.application.id
      if (ready.resume_gateway_url) {
        this.gatewayUrl = `${ready.resume_gateway_url.replace(/\/+$/, '')}/?v=10&encoding=json`
      }
      this.backoffMs = 1000
      return
    }
    if (type === 'RESUMED') {
      this.backoffMs = 1000
      return
    }
    if (type === 'MESSAGE_CREATE') {
      const message = parseDiscordMessage(d, this.botIdValue)
      if (message) {
        this.onMessage?.(message).catch((err) =>
          console.error('[discord] message handler failed:', err)
        )
      }
      return
    }
    if (type === 'INTERACTION_CREATE') {
      this.handleInteraction(d as DiscordInteractionData).catch((err) =>
        console.error('[discord] interaction handler failed:', err)
      )
    }
  }

  private async handleInteraction(d: DiscordInteractionData): Promise<void> {
    if (d.type === 3) {
      // Button component: confirm answer.
      const approved =
        d.data?.custom_id === 'iris:yes' ? true : d.data?.custom_id === 'iris:no' ? false : undefined
      const user = d.member?.user ?? d.user
      if (approved !== undefined && d.channel_id && user) {
        this.onConfirmAnswer?.(d.channel_id, user.id, approved)
      }
      const original = d.message?.content ?? ''
      await this.rest('POST', `/interactions/${d.id}/${d.token}/callback`, {
        type: 7,
        data: {
          content: `${original}${original ? '\n\n' : ''}${approved ? '✅ Approved' : '❌ Declined'}`,
          components: []
        }
      }).catch(() => undefined)
      return
    }
    const message = parseDiscordInteraction(d)
    if (!message) return
    const applicationId = d.application_id ?? this.applicationId
    // Deferred ack first (3s deadline); the reply lands as a followup.
    await this.rest('POST', `/interactions/${d.id}/${d.token}/callback`, { type: 5 }).catch(
      () => undefined
    )
    if (applicationId) {
      const queue = this.pending.get(message.chatId) ?? []
      queue.push({ applicationId, token: d.token })
      this.pending.set(message.chatId, queue)
    }
    try {
      await this.onMessage?.(message)
    } catch (err) {
      console.error('[discord] slash handler failed:', err)
      await this.sendText(message.chatId, '⚠️ Something went wrong handling that.').catch(
        () => undefined
      )
    }
  }

  private takePending(chatId: string): PendingInteraction | undefined {
    const queue = this.pending.get(chatId)
    const next = queue?.shift()
    if (queue && queue.length === 0) this.pending.delete(chatId)
    return next
  }

  async sendText(
    chatId: string,
    text: string,
    opts?: { replyToId?: string }
  ): Promise<string | undefined> {
    let lastId: string | undefined
    const chunks = chunkText(text || ' ', 1900)
    for (const [i, chunk] of chunks.entries()) {
      const pending = i === 0 ? this.takePending(chatId) : undefined
      if (pending) {
        const sent = await this.rest<{ id: string }>(
          'POST',
          `/webhooks/${pending.applicationId}/${pending.token}`,
          { content: chunk, allowed_mentions: { parse: [] } }
        )
        lastId = sent?.id
      } else {
        const sent = await this.rest<{ id: string }>('POST', `/channels/${chatId}/messages`, {
          content: chunk,
          allowed_mentions: { parse: [] },
          ...(i === 0 && opts?.replyToId
            ? { message_reference: { message_id: opts.replyToId, fail_if_not_exists: false } }
            : {})
        })
        lastId = sent?.id
      }
    }
    return lastId
  }

  async sendConfirm(chatId: string, description: string): Promise<void> {
    const content = `⚠️ ${description}\n\nApprove?`
    const pending = this.takePending(chatId)
    if (pending) {
      await this.rest('POST', `/webhooks/${pending.applicationId}/${pending.token}`, {
        content,
        components: discordConfirmComponents(),
        allowed_mentions: { parse: [] }
      })
      return
    }
    await this.rest('POST', `/channels/${chatId}/messages`, {
      content,
      components: discordConfirmComponents(),
      allowed_mentions: { parse: [] }
    })
  }

  async sendTyping(chatId: string): Promise<void> {
    // A pending deferred interaction already shows "thinking…".
    if (this.pending.get(chatId)?.length) return
    await this.rest('POST', `/channels/${chatId}/typing`).catch(() => undefined)
  }
}
