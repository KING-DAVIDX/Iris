import { irisConfig } from '../iris.config'
import { AgentLoop } from './agent/loop'
import { handleCommand, isYoloOn } from './agent/commands'
import { PersonaLoader } from './agent/persona'
import { SessionManager } from './agent/session'
import { loadConfig } from './config'
import { IrisDb } from './db'
import { createLogger } from './log'
import { OutgoingPacer, sleep } from './ops/pacing'
import { ProviderManager, VISION_FAILURE_MESSAGE, VisionUnavailableError } from './providers/manager'
import { Allowlist } from './security/allowlist'
import { AuditLog } from './security/audit'
import { ToolRegistry } from './tools/registry'
import { createMemoryTool } from './tools/memory'
import { createExecTool } from './tools/exec'
import { createFsTool } from './tools/fs'
import { createWebTool } from './tools/web'
import { createWhatsAppChannelTool } from './tools/whatsapp/channel'
import { createWhatsAppGroupTool } from './tools/whatsapp/group'
import { createWhatsAppMediaTool } from './tools/whatsapp/media'
import { createWhatsAppMessageTool } from './tools/whatsapp/message'
import { createWhatsAppProfileTool } from './tools/whatsapp/profile'
import { createWhatsAppStatusTool } from './tools/whatsapp/status'
import { gateMessage } from './agent/gating'
import { welcomeMessage } from './agent/welcome'
import { ZapoAdapter } from './transport/zapo'
import { SkillLoader } from './skills/loader'
import { createSkillTool } from './tools/skill'
import { createScheduleTool } from './tools/schedule'
import { createVoiceTool } from './tools/voice'
import { createSubagentTool } from './agent/subagent'
import { Scheduler } from './ops/scheduler'
import { Heartbeat } from './ops/heartbeat'
import { synthesize, transcribe, voiceConfigured } from './voice'
import { documentText, imageMeta, toChatImage } from './media'
import type { ChatImage } from './providers/types'
import { VisionCache, rawMediaKind, visionNote } from './vision-cache'

const BACKOFF_MIN_MS = 2_000
const BACKOFF_MAX_MS = 60_000

interface PendingConfirmation {
  readonly description: string
  readonly resolve: (value: boolean) => void
  readonly expiresAtMs: number
}

export interface IrisRuntimeOptions {
  readonly config?: ReturnType<typeof loadConfig>
}

export class IrisRuntime {
  readonly config: ReturnType<typeof loadConfig>
  readonly db: IrisDb
  readonly log: ReturnType<typeof createLogger>
  readonly audit: AuditLog
  readonly allowlist: Allowlist
  readonly transport: ZapoAdapter
  readonly pacer: OutgoingPacer
  readonly persona: PersonaLoader
  readonly providers: ProviderManager
  readonly tools: ToolRegistry
  readonly session: SessionManager
  readonly agent: AgentLoop
  readonly skills: SkillLoader
  readonly scheduler: Scheduler
  readonly heartbeat: Heartbeat
  readonly visionCache: VisionCache
  private healthServer: ReturnType<typeof Bun.serve> | null = null

  private running = false
  private permanentlyStopped = false
  private reconnectAttempt = 0
  private connecting: Promise<void> | null = null
  private shutdownPromise: Promise<void> | null = null
  private readonly confirmations = new Map<string, PendingConfirmation>()

  constructor(options: IrisRuntimeOptions = {}) {
    this.config = options.config ?? loadConfig(process.env, irisConfig)
    this.log = createLogger(this.config.env.IRIS_LOG_LEVEL)
    this.db = new IrisDb(this.config.dbPath)
    this.audit = new AuditLog(this.db, `${this.config.dataDir}/audit.jsonl`, this.log)
    this.allowlist = new Allowlist(this.config, this.db, this.log)
    this.pacer = new OutgoingPacer(
      this.config.outgoingMinDelayMs,
      this.config.outgoingJitterMs
    )
    this.transport = new ZapoAdapter({
      config: this.config,
      logger: this.log,
      qrPngPath: `${this.config.dataDir}/qr.png`
    })
    this.persona = new PersonaLoader(this.config)
    this.providers = new ProviderManager(this.config, this.db, this.log)
    this.tools = new ToolRegistry(this.config)
    this.tools.register(createMemoryTool(this.db))
    this.tools.register(createExecTool(this.config))
    this.tools.register(createFsTool(this.config))
    this.tools.register(createWebTool())
    this.skills = new SkillLoader(this.config.skillsDirs)
    this.tools.register(createSkillTool(this.skills))
    this.tools.register(createScheduleTool(this.db))
    this.tools.register(createVoiceTool(this.config))
    this.tools.register(createWhatsAppMessageTool())
    this.tools.register(createWhatsAppChannelTool([this.config.workspaceDir, this.config.dataDir]))
    this.tools.register(createWhatsAppStatusTool())
    this.tools.register(createWhatsAppGroupTool())
    this.tools.register(createWhatsAppProfileTool([this.config.workspaceDir, this.config.dataDir]))
    this.tools.register(
      createWhatsAppMediaTool([this.config.workspaceDir, this.config.dataDir])
    )
    this.session = new SessionManager({
      db: this.db,
      config: this.config,
      persona: this.persona,
      providers: this.providers,
      logger: this.log
    })
    this.agent = new AgentLoop({
      session: this.session,
      providers: this.providers,
      tools: this.tools,
      transport: this.transport,
      pacer: this.pacer,
      audit: this.audit,
      log: this.log,
      maxRounds: this.config.maxToolRounds,
      confirm: (description) => this.confirmForChat(this.ownerChatJid(), description),
      isOwner: (actor) => this.isOwner(actor),
      resolveMessageEvent: (id) => this.transport.getRawEvent(id)
    })
    this.tools.register(createSubagentTool({
      providers: this.providers, tools: this.tools,
      systemPrompt: () => this.persona.buildSystemPrompt(this.config.owner.name, [])
    }))
    this.scheduler = new Scheduler(this.db, this.log, async (chatJid, prompt, id, actor) => {
      this.log.info({ id }, 'scheduled job firing')
      // Run as whoever created the job so a delegate-created job can never
      // borrow owner powers at fire time. Legacy jobs (no actor) were
      // owner-created before actor tracking, so they run as owner.
      await this.agent.run(actor || this.ownerChatJid(), chatJid, `[Scheduled job ${id}] ${prompt}`)
    })
    this.heartbeat = new Heartbeat(
      this.config.workspaceDir, this.config.heartbeatMs, this.log,
      (prompt) => this.agent.run(this.ownerChatJid(), this.ownerChatJid(), prompt, { send: false }),
      async (text) => { await this.pacer.schedule(() => this.transport.sendText(this.ownerChatJid(), text)) }
    )
    this.visionCache = new VisionCache(this.db, this.config.dataDir, this.providers, this.log)
    this.bindTransport()
  }

  private ownerChatJid(): string {
    return this.config.owner.phoneJid ?? this.config.owner.lidJid ?? ''
  }

  private bindTransport(): void {
    const t = this.transport

    t.on('connected', ({ isNewLogin }) => {
      this.reconnectAttempt = 0
      this.log.info({ isNewLogin }, 'Iris ready')
      void this.maybeSendWelcome().catch((err) => {
        this.log.warn({ err }, 'welcome message failed')
      })
    })

    t.on('disconnected', ({ isLogout }) => {
      if (isLogout || this.permanentlyStopped || !this.running) return
      void this.scheduleReconnect()
    })

    t.on('loggedOut', () => {
      this.permanentlyStopped = true
      this.running = false
      this.log.error('logged out permanently; restart after re-pairing')
      this.audit.record({
        actor: 'system',
        kind: 'connection',
        action: 'logged_out',
        target: '',
        allowed: true,
        detail: {}
      })
    })

    t.on('message', (msg) => {
      if (msg.isFromMe) return
      const decision = this.allowlist.decide(msg.senderJid, msg.text, [
        msg.altSenderJid ?? '',
        msg.altChatJid ?? ''
      ])
      this.audit.record({
        actor: decision.actor,
        kind: 'access',
        action: 'message',
        target: msg.chatJid,
        allowed: decision.allowed,
        detail: { via: decision.via, messageId: msg.id }
      })
      if (!decision.allowed) return

      // Pending confirmation answers bypass group gating (owner yes/no anywhere).
      const pendingConfirm = this.confirmations.get(this.ownerChatJid())
      const answer = decision.text.trim().toLowerCase()
      const isConfirmAnswer =
        pendingConfirm !== undefined &&
        this.isOwner(decision.actor) &&
        (answer === 'yes' || answer === 'confirm' || answer === 'no' || answer === 'cancel')

      if (!isConfirmAnswer) {
        const gate = gateMessage({
          isGroup: msg.isGroup,
          text: decision.text,
          mentions: msg.mentions,
          quotedParticipant: msg.quotedParticipant,
          ownJids: this.transport.ownJids(),
          isOwner: this.isOwner(decision.actor)
        })
        if (!gate.respond) {
          this.audit.record({
            actor: decision.actor,
            kind: 'access',
            action: 'group_ignored',
            target: msg.chatJid,
            allowed: false,
            detail: { via: gate.via, messageId: msg.id }
          })
          return
        }
      }

      void this.transport.sendReceipt(msg.raw, 'read').catch(() => undefined)
      void this.handleInbound(decision.actor, decision.text, msg).catch((err) => {
        this.log.error({ err }, 'message handling failed')
      })
    })
  }

  /** Welcome self-message once per paired account; flag in DB, no reconnect spam. */
  private async maybeSendWelcome(): Promise<void> {
    const selfJid = this.transport.ownJids().find((j) => j.endsWith('@s.whatsapp.net'))
    if (!selfJid) return
    const key = `welcome_sent:${selfJid}`
    if (this.db.getState(key)) return
    // small settle delay so socket is fully ready
    await sleep(1500)
    await this.transport.sendText(
      selfJid,
      welcomeMessage(this.providers.listModels().active)
    )
    this.db.setState(key, new Date().toISOString())
    this.log.info('welcome self-message sent')
    this.audit.record({
      actor: 'system', kind: 'connection', action: 'welcome_sent',
      target: selfJid, allowed: true, detail: {}
    })
  }

  private isOwner(actor: string): boolean {
    return (
      actor === this.config.owner.phoneJid ||
      actor === this.config.owner.lidJid ||
      this.allowlist.canonicalActor(actor) === this.config.owner.phoneJid ||
      this.allowlist.canonicalActor(actor) === this.config.owner.lidJid
    )
  }

  private async handleInbound(actor: string, text: string, msg: { id?: string; quotedMessageId?: string; chatJid: string; isGroup?: boolean; media?: { kind: string; ref: unknown; mimetype?: string; caption?: string; fileName?: string }; raw: unknown }): Promise<void> {
    // Typing from the start (vision/voice prep happens before the agent
    // loop): refresh composing, progress note if prep runs long, and a
    // guaranteed honest reply if anything throws — never read-and-silence.
    const isMedia = msg.media?.kind === 'image' || msg.media?.kind === 'sticker'
    let progressSent = false
    const typingTimer = setInterval(() => {
      void this.transport.sendComposing(msg.chatJid, true).catch(() => undefined)
    }, 8_000)
    const progressTimer = isMedia ? undefined : setTimeout(() => {
      progressSent = true
      void this.pacer.schedule(() => this.transport.sendText(
        msg.chatJid,
        '⏳ Still working on it…',
        msg.isGroup ? { quote: msg.raw } : undefined
      )).catch(() => undefined)
    }, 20_000)
    void progressSent
    await this.transport.sendComposing(msg.chatJid, true).catch(() => undefined)
    try {
      await this.handleInboundInner(actor, text, msg)
    } catch (err) {
      this.log.error({ err }, 'inbound handling failed; sending fallback reply')
      await this.pacer.schedule(() => this.transport.sendText(
        msg.chatJid,
        isMedia || err instanceof VisionUnavailableError
          ? VISION_FAILURE_MESSAGE
          : '⚠️ Something went wrong on my side just now. Please try again in a moment.',
        msg.isGroup ? { quote: msg.raw } : undefined
      )).catch(() => undefined)
    } finally {
      clearInterval(typingTimer)
      clearTimeout(progressTimer)
      await this.transport.sendComposing(msg.chatJid, false).catch(() => undefined)
    }
  }

  private async handleInboundInner(actor: string, text: string, msg: { id?: string; quotedMessageId?: string; chatJid: string; isGroup?: boolean; media?: { kind: string; ref: unknown; mimetype?: string; caption?: string; fileName?: string }; raw: unknown }): Promise<void> {
    let finalText = text
    let images: ChatImage[] | undefined
    const isVoice = msg.media?.kind === 'audio'
    const kind = msg.media?.kind
    if (kind === 'image' || kind === 'sticker') {
      try {
        const bytes = await this.transport.downloadMedia(msg.raw)
        const detail = /full (description|detail)|in detail|detailed|describe (it |this )?(fully|completely)|read (the |all )?(text|words)|ocr|every detail/i.test(text)
        const image = await toChatImage(bytes, detail ? 768 : 512)
        const meta = await imageMeta(bytes)
        const messageId = msg.id ?? ''
        const mode = this.config.env.AI_VISION_MODE
        const direct = mode === 'direct' || (mode === 'auto' && this.providers.activeIsVision(msg.chatJid))
        if (direct) {
          images = [image]
          if (messageId) this.visionCache.cacheFileOnly({ chatJid: msg.chatJid, messageId, kind, image, caption: text })
          finalText = kind === 'sticker'
            ? `[Sticker received (${meta}) — look at the attached image and react naturally to its character/expression/mood, like a person would.${text ? ` Caption: ${text}` : ''}]`
            : `[Image received (${meta}) — look at the attached image.]${text ? `\n${text}` : '\nDescribe what you see and respond helpfully.'}`
        } else {
          // Hermes-style aux: vision model describes once, description is
          // cached + injected as text so the main model and follow-ups
          // in this session remember the image/sticker.
          try {
            const row = messageId
              ? await this.visionCache.describeAndCache({ chatJid: msg.chatJid, messageId, kind, image, caption: text, detail })
              : null
            const description = row?.description
              ?? (await this.providers.describeImages([image], kind, text, detail, msg.chatJid)).description
            finalText = `${visionNote({ chatJid: msg.chatJid, messageId, kind, description, filePath: null, mime: image.mime, caption: text, model: '', createdAtMs: Date.now() })}${kind === 'sticker' ? ' React naturally to its character/expression/mood, like a person would.' : ''}${text ? `\n${text}` : kind === 'image' ? '\nRespond helpfully about what you see.' : ''}`
          } catch (err) {
            // Aux down (e.g. sandbase 503): do NOT re-run the same vision
            // models via direct route — that doubled the wait into silence.
            // Cache file for later quote-recovery, answer honestly as text.
            this.log.warn({ err, kind }, 'all vision providers failed; short error')
            if (messageId) this.visionCache.cacheFileOnly({ chatJid: msg.chatJid, messageId, kind, image, caption: text })
            throw new VisionUnavailableError()
          }
        }
      } catch (err) {
        if (err instanceof VisionUnavailableError) throw err
        this.log.warn({ err, kind }, 'image download/convert failed')
        throw new VisionUnavailableError()
      }
    } else if (kind === 'video') {
      // No frame extraction pipeline; the WhatsApp jpeg thumbnail still lets
      // a vision model see what the video shows.
      const thumb = videoThumbnail(msg.raw)
      if (thumb) {
        try {
          const thumbImage = await toChatImage(thumb)
          images = [thumbImage]
          if (msg.id) this.visionCache.cacheFileOnly({ chatJid: msg.chatJid, messageId: msg.id, kind: 'video', image: thumbImage, caption: text })
          finalText = `[Video received — attached image is its thumbnail frame.]${text ? `\n${text}` : '\nSay what the video appears to show.'}`
        } catch { /* fall through to text note */ }
      }
      if (!images && !text) {
        finalText = '[Video received. You cannot watch videos yet — briefly tell the user and ask what it shows or for a screenshot.]'
      }
    } else if (kind === 'document') {
      try {
        const bytes = await this.transport.downloadMedia(msg.raw)
        const extracted = documentText(bytes, msg.media?.mimetype, msg.media?.fileName)
        const label = msg.media?.fileName ?? 'document'
        finalText = extracted
          ? `[Document received: ${label}]\n${extracted}${text ? `\nCaption: ${text}` : ''}`
          : `[Document received: ${label} (${msg.media?.mimetype ?? 'unknown type'}). Text could not be extracted from this format — briefly tell the user.]${text ? `\n${text}` : ''}`
      } catch (err) {
        this.log.warn({ err }, 'document download failed')
        if (!text) finalText = '[Document received but could not be downloaded. Briefly tell the user.]'
      }
    }
    if (isVoice) {
      if (voiceConfigured(this.config).stt) {
        try {
          const bytes = await this.transport.downloadMedia(msg.raw)
          const transcript = await transcribe(this.config, bytes, 'ogg')
          if (transcript) finalText = `[Voice note transcript] ${transcript}${text ? `\nCaption: ${text}` : ''}`
          else if (!text) finalText = '[Voice note received but transcription was empty. Ask owner to repeat or set WHISPER_CMD.]'
        } catch (err) {
          this.log.warn({ err }, 'voice transcription failed')
          if (!text) finalText = '[Voice note received but transcription failed. Tell owner WHISPER_CMD needs checking.]'
        }
      } else if (!text) {
        finalText = '[Voice note received. Voice transcription is not configured yet (WHISPER_CMD) — tell owner briefly and ask for text.]'
      }
    }
    // Quote/reply to an earlier image/sticker: recover cached vision
    // description (or cached/recent file -> describe now) and inject it.
    if (msg.quotedMessageId && kind !== 'image' && kind !== 'sticker') {
      const note = await this.recoverQuotedVision(msg.chatJid, msg.quotedMessageId).catch((err) => {
        this.log.warn({ err }, 'quoted vision recovery failed')
        if (err instanceof VisionUnavailableError) throw err
        return null
      })
      if (note) finalText = `${note}\n${finalText}`
    }
    // Groups: always quote/tag the triggering message so replies don't get lost.
    await this.handleMessage(actor, finalText, msg.chatJid, isVoice, msg.isGroup ? msg.raw : undefined, images)
  }

  private async recoverQuotedVision(chatJid: string, quotedMessageId: string): Promise<string | null> {
    const cached = this.visionCache.get(chatJid, quotedMessageId)
    if (cached?.description) return `[Quoted message] ${visionNote(cached)}`
    // Cached file but no description yet (direct mode / aux was down).
    const cachedImage = cached ? this.visionCache.loadFile(cached) : null
    if (cached && cachedImage) {
      const row = await this.visionCache.describeAndCache({
        chatJid, messageId: quotedMessageId, kind: cached.kind, image: cachedImage, caption: cached.caption
      })
      return `[Quoted message] ${visionNote(row)}`
    }
    // Recent raw event still in transport cache: download + describe.
    const raw = this.transport.getRawEvent(quotedMessageId)
    const qkind = raw ? rawMediaKind(raw) : null
    if (raw && qkind) {
      const bytes = qkind === 'video' ? videoThumbnail(raw) : await this.transport.downloadMedia(raw)
      if (bytes) {
        const image = await toChatImage(bytes)
        const row = await this.visionCache.describeAndCache({
          chatJid, messageId: quotedMessageId, kind: qkind, image
        })
        return `[Quoted message] ${visionNote(row)}`
      }
    }
    return null
  }

  private async handleMessage(actor: string, text: string, chatJid: string, wasVoice = false, quote?: unknown, images?: readonly ChatImage[]): Promise<void> {
    const confirmKey = this.confirmations.has(chatJid) ? chatJid : this.ownerChatJid()
    const pending = this.confirmations.get(confirmKey)
    if (pending && this.isOwner(actor)) {
      const answer = text.trim().toLowerCase()
      if (answer === 'yes' || answer === 'confirm') {
        this.confirmations.delete(confirmKey)
        pending.resolve(true)
        return
      }
      if (answer === 'no' || answer === 'cancel') {
        this.confirmations.delete(confirmKey)
        pending.resolve(false)
        return
      }
    }

    const commandReply = await handleCommand(text, {
      chatJid,
      actor,
      db: this.db,
      providers: this.providers,
      skills: this.skills.list(),
      isOwner: this.isOwner(actor),
      confirm: (description, force) => this.confirmForChat(chatJid, description, force),
      yoloKey: this.ownerChatJid(),
      logout: async () => {
        this.permanentlyStopped = true
        this.running = false
        await this.transport.logout()
        this.db.wipeAll()
      },
      stop: () => {
        this.permanentlyStopped = true
        void this.shutdown().then(() => process.exit(0))
      }
    })
    if (commandReply !== null) {
      const chunks = chunkText(commandReply)
      for (const [i, chunk] of chunks.entries()) {
        const options = i === 0 && quote ? { quote } : undefined
        await this.pacer.schedule(() => this.transport.sendText(chatJid, chunk, options))
      }
      return
    }

    const reply = await this.agent.run(actor, chatJid, text, { quote, images })
    const mode = this.config.env.IRIS_VOICE_REPLY
    if (reply && voiceConfigured(this.config).tts && (mode === 'always' || (mode === 'voice' && wasVoice))) {
      try {
        const audio = await synthesize(this.config, reply)
        if (audio) await (this.transport.raw as { message: { send: (to: string, c: unknown) => Promise<unknown> } }).message.send(chatJid, { type: 'audio', media: audio, ptt: true })
      } catch (err) { this.log.warn({ err }, 'voice reply failed') }
    }
  }

  private async confirmForChat(chatJid: string, description: string, force = false): Promise<boolean> {
    if (!force && isYoloOn(this.db, this.ownerChatJid())) {
      this.log.info({ description: description.slice(0, 200) }, 'yolo: confirmation bypassed')
      this.audit.record({ actor: 'owner', kind: 'access', action: 'yolo_bypass', target: chatJid, allowed: true, detail: { description: description.slice(0, 500) } })
      return true
    }
    await this.pacer.schedule(() =>
      this.transport.sendText(chatJid, `${description}\n✅ Reply "yes" to confirm or ❌ "no" to cancel.`)
    )
    // A second confirm for the same chat supersedes the first; resolve it
    // false instead of overwriting the map entry and hanging that turn.
    this.confirmations.get(chatJid)?.resolve(false)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.confirmations.get(chatJid)?.resolve === resolve) {
          this.confirmations.delete(chatJid)
          resolve(false)
        }
      }, 60_000)
      this.confirmations.set(chatJid, {
        description,
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        expiresAtMs: Date.now() + 60_000
      })
    })
  }

  private scheduleReconnect(): void {
    if (this.connecting || this.permanentlyStopped || !this.running) return
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.reconnectAttempt)
    const jitter = Math.floor(Math.random() * 1_000)
    const delay = Math.min(BACKOFF_MAX_MS, base + jitter)
    this.reconnectAttempt += 1
    this.log.warn({ delayMs: delay, attempt: this.reconnectAttempt }, 'reconnecting')
    void sleep(delay).then(() => {
      void this.connect()
    })
  }

  start(): void {
    this.running = true
    this.scheduler.start()
    this.heartbeat.start()
    try {
      this.healthServer = Bun.serve({
        hostname: this.config.env.IRIS_HEALTH_HOST, port: this.config.env.IRIS_HEALTH_PORT,
        fetch: () => Response.json({ ok: true, app: 'iris', uptime: Math.floor(process.uptime()), ramMb: Math.round(process.memoryUsage().rss / 1024 / 1024), skills: this.skills.list().length, schedules: this.db.counts().schedules })
      })
    } catch (err) { this.log.warn({ err }, 'health server failed to start') }
  }

  async connect(): Promise<void> {
    if (this.permanentlyStopped || this.connecting || this.shutdownPromise) return
    this.connecting = this.transport.connect().finally(() => {
      this.connecting = null
    })
    try {
      await this.connecting
    } catch (err) {
      this.log.error({ err }, 'connect failed')
      if (this.running && !this.permanentlyStopped) this.scheduleReconnect()
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.running = false
    this.shutdownPromise = (async () => {
      this.log.info('shutting down')
      this.scheduler.stop(); this.heartbeat.stop(); this.healthServer?.stop()
      try {
        await this.transport.disconnect()
      } catch (err) {
        this.log.warn({ err }, 'disconnect failed')
      }
      this.db.close()
    })()
    return this.shutdownPromise
  }
}

function videoThumbnail(raw: unknown): Uint8Array | null {
  const msg = (raw as { message?: Record<string, Record<string, unknown> | undefined> })?.message
  const thumb = msg?.videoMessage?.jpegThumbnail
  if (thumb instanceof Uint8Array && thumb.length) return thumb
  if (typeof thumb === 'string' && thumb) return Buffer.from(thumb, 'base64')
  return null
}

function chunkText(text: string, limit = 3500): string[] {
  const clean = text.trim()
  if (!clean) return []
  const out: string[] = []
  let rest = clean
  while (rest.length > limit) {
    out.push(rest.slice(0, limit))
    rest = rest.slice(limit)
  }
  if (rest) out.push(rest)
  return out
}

async function main(): Promise<void> {
  const runtime = new IrisRuntime()
  runtime.start()

  const stop = (): void => {
    void runtime.shutdown().then(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)

  await runtime.connect()
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Iris failed to start:', err)
    process.exit(1)
  })
}
