import { irisConfig } from '../iris.config'
import { AgentLoop } from './agent/loop'
import { handleCommand, isYoloOn } from './agent/commands'
import { PersonaLoader } from './agent/persona'
import { SessionManager } from './agent/session'
import { loadConfig } from './config'
import { IrisDb } from './db'
import { createLogger } from './log'
import { OutgoingPacer, sleep } from './ops/pacing'
import { ProviderManager } from './providers/manager'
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
    this.tools.register(createWhatsAppMessageTool())
    this.tools.register(createWhatsAppChannelTool())
    this.tools.register(createWhatsAppStatusTool())
    this.tools.register(createWhatsAppGroupTool())
    this.tools.register(createWhatsAppProfileTool())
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
          ownJids: this.transport.ownJids()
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
      void this.handleMessage(decision.actor, decision.text, msg.chatJid).catch((err) => {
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

  private async handleMessage(actor: string, text: string, chatJid: string): Promise<void> {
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
      skills: [],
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
      for (const chunk of chunkText(commandReply)) {
        await this.pacer.schedule(() => this.transport.sendText(chatJid, chunk))
      }
      return
    }

    await this.agent.run(actor, chatJid, text)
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
