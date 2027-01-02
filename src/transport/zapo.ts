import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createMediaProcessor } from '@zapo-js/media-utils'
import { createSqliteStore } from '@zapo-js/store-sqlite'
import QRCode from 'qrcode'
import qrcodeTerminal from 'qrcode-terminal'
import {
  PinoLogger,
  WaClient,
  createStore,
  type WaIncomingAddonEvent,
  type WaIncomingMessageEvent,
  type WaMessagePublishResult,
  type WaSendMessageOptions,
  type WaSendMessageContent
} from 'zapo-js'
import { toWhatsApp } from '../agent/format'
import { withTimeout } from '../ops/pacing'
import type { IrisConfig } from '../config'
import { digitsOnly } from '../config'
import type { IrisLogger } from '../log'
import {
  bareJid,
  jidKind,
  stripDevice,
  type NormalizedEventMap,
  type NormalizedEventName,
  type NormalizedMessage,
  type SendTextOptions,
  type WhatsAppPort
} from './port'

export interface ZapoAdapterOptions {
  readonly config: IrisConfig
  readonly logger: IrisLogger
  readonly qrPngPath?: string
}

const SQLITE_PROVIDERS = {
  auth: 'sqlite',
  signal: 'sqlite',
  preKey: 'sqlite',
  session: 'sqlite',
  identity: 'sqlite',
  senderKey: 'sqlite',
  appState: 'sqlite',
  privacyToken: 'sqlite',
  // Iris keeps its own compact session/memory/audit store; skip the heavy mailbox archives.
  messages: 'none',
  threads: 'none',
  contacts: 'none'
} as const

type Listener<K extends NormalizedEventName> = (
  payload: NormalizedEventMap[K]
) => void

export class ZapoAdapter implements WhatsAppPort {
  readonly kind = 'zapo' as const
  readonly client: WaClient
  private readonly config: IrisConfig
  private readonly log: IrisLogger
  private readonly qrPngPath: string
  private readonly listeners = new Map<NormalizedEventName, Set<Listener<never>>>()
  private paired = false
  private pairingCodeRequested = false
  private stopping = false
  private readonly recentEvents = new Map<string, WaIncomingMessageEvent>()
  private static readonly MAX_RECENT_EVENTS = 200

  constructor(options: ZapoAdapterOptions) {
    this.config = options.config
    this.log = options.logger
    this.qrPngPath = options.qrPngPath ?? 'qr.png'

    const authDir = `${options.config.dataDir}/auth`
    mkdirSync(authDir, { recursive: true })
    const authDb = `${authDir}/state.sqlite`

    const store = createStore({
      backends: {
        sqlite: createSqliteStore({ path: authDb, driver: 'auto' })
      },
      providers: SQLITE_PROVIDERS,
      cacheProviders: {
        messageSecret: 'sqlite',
        retry: 'sqlite',
        deviceList: 'sqlite'
      }
    })

    const e = options.config.env
    this.client = new WaClient(
      {
        store,
        sessionId: options.config.sessionId,
        // zapo exposes companion device identity fields; 'android tablet' maps to
        // proto.DeviceProps.PlatformType.ANDROID_TABLET in WaClientPayload.
        deviceBrowser: e.IRIS_DEVICE_BROWSER,
        devicePlatform: e.IRIS_DEVICE_PLATFORM,
        deviceOsDisplayName: e.IRIS_DEVICE_OS_DISPLAY_NAME,
        deviceOsVersion: e.IRIS_DEVICE_OS_VERSION,
        markOnlineOnConnect: true,
        history: { enabled: false },
        media: {
          processor: createMediaProcessor(),
          generateThumbnail: true,
          generateStickerThumbnail: true
        },
        logoutStoreClear: {
          auth: true,
          signal: true,
          preKey: true,
          session: true,
          identity: true,
          senderKey: true,
          appState: true,
          privacyToken: true,
          messages: true,
          threads: true,
          contacts: true
        }
      },
      new PinoLogger(
        options.logger as unknown as ConstructorParameters<typeof PinoLogger>[0],
        e.IRIS_LOG_LEVEL
      )
    )

    this.bindEvents()
  }

  get raw(): WaClient {
    return this.client
  }

  ownJids(): readonly string[] {
    try {
      const creds = this.client.getCredentials()
      return [creds?.meJid, creds?.meLid].filter(
        (j): j is string => typeof j === 'string' && j.length > 0
      ).map(stripDevice)
    } catch {
      return []
    }
  }

  /** Bounded cache of recent inbound message events for media tool lookups. */
  getRawEvent(id: string): WaIncomingMessageEvent | undefined {
    return this.recentEvents.get(id)
  }

  private rememberEvent(event: WaIncomingMessageEvent): void {
    this.recentEvents.set(event.key.id, event)
    if (this.recentEvents.size > ZapoAdapter.MAX_RECENT_EVENTS) {
      const oldest = this.recentEvents.keys().next().value
      if (oldest !== undefined) this.recentEvents.delete(oldest)
    }
  }

  on<K extends NormalizedEventName>(
    event: K,
    listener: (payload: NormalizedEventMap[K]) => void
  ): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener as Listener<never>)
    return () => {
      set?.delete(listener as Listener<never>)
    }
  }

  private emit<K extends NormalizedEventName>(
    event: K,
    payload: NormalizedEventMap[K]
  ): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const listener of set) {
      try {
        ;(listener as (p: NormalizedEventMap[K]) => void)(payload)
      } catch (err) {
        this.log.error({ err, event }, 'listener failed')
      }
    }
  }

  private bindEvents(): void {
    const c = this.client
    const pairingNumber = digitsOnly(this.config.env.IRIS_PAIRING_NUMBER)

    c.on('auth_qr', ({ qr, ttlMs }) => {
      this.log.info({ ttlMs }, 'Scan QR in WhatsApp > Linked devices > Link a device')
      qrcodeTerminal.generate(qr, { small: true })
      try {
        mkdirSync(dirname(this.qrPngPath), { recursive: true })
        writeFileSync(this.qrPngPath, '')
        void QRCode.toFile(this.qrPngPath, qr, { width: 420, margin: 2 }).catch(
          (err) => this.log.warn({ err }, 'could not write qr.png')
        )
      } catch (err) {
        this.log.warn({ err }, 'could not prepare qr.png')
      }
      this.emit('qr', { qr, ttlMs })
    })

    c.on('auth_pairing_code', ({ code }) => {
      const formatted = code.match(/.{1,4}/g)?.join('-') ?? code
      console.log('')
      console.log('============================================================')
      console.log(`  IRIS PAIRING CODE: ${formatted}`)
      console.log('  WhatsApp > Linked devices > Link with phone number instead')
      console.log('============================================================')
      console.log('')
      this.emit('pairingCode', { code })
    })

    c.on('auth_pairing_required', ({ forceManual }) => {
      if (!pairingNumber) return
      if (this.pairingCodeRequested && !forceManual) return
      this.pairingCodeRequested = true
      void c.auth
        .requestPairingCode(pairingNumber)
        .then((code) => {
          this.log.info({ code }, 'pairing code issued')
          this.emit('pairingCode', { code })
        })
        .catch((err) => {
          this.log.error({ err }, 'pairing code request failed')
          this.pairingCodeRequested = false
        })
    })

    c.on('auth_passkey_required', ({ hasSigner }) => {
      if (!hasSigner) {
        this.log.error(
          'WhatsApp requires a passkey to link this device; no signPasskeyAssertion is configured'
        )
      }
    })

    c.on('auth_paired', ({ credentials }) => {
      this.paired = true
      this.removeQrPng()
      this.log.info({ meJid: credentials.meJid, meLid: credentials.meLid }, 'paired')
      this.emit('paired', { jid: credentials.meJid, lid: credentials.meLid })
    })

    c.on('connection', (event) => {
      if (event.status === 'open') {
        this.pairingCodeRequested = false
        this.removeQrPng()
        this.log.info({ isNewLogin: event.isNewLogin }, 'WhatsApp connected')
        void c.presence.send('available').catch((err) => {
          this.log.warn({ err }, 'presence broadcast failed')
        })
        this.emit('connected', { isNewLogin: event.isNewLogin })
        return
      }
      this.log.warn(
        { reason: event.reason, code: event.code, isLogout: event.isLogout },
        'WhatsApp disconnected'
      )
      this.emit('disconnected', {
        reason: String(event.reason),
        code: event.code ?? undefined,
        isLogout: event.isLogout
      })
      if (event.isLogout) {
        this.stopping = true
        this.removeQrPng()
        this.emit('loggedOut', { reason: String(event.reason) })
      }
    })

    c.on('message', (event) => {
      this.rememberEvent(event)
      this.emit('message', normalizeMessage(event))
    })

    c.on('message_addon', (event) => this.handleAddon(event))

    c.on('message_protocol', (event) => {
      this.emit('status', {
        kind: 'protocol',
        chatJid: event.key.remoteJid,
        senderJid: event.key.participant ?? event.key.remoteJid,
        raw: event
      })
    })

    c.on('newsletter', (event) => {
      this.emit('channel', {
        kind: event.action,
        chatJid: event.newsletterJid,
        actorJid: event.chatJid,
        raw: event
      })
    })

    c.on('newsletter_message_update', (event) => {
      this.emit('channel', {
        kind: event.update.kind,
        chatJid: event.chatJid ?? '',
        raw: event
      })
    })

    c.on('presence', (event) => {
      this.emit('presence', {
        jid: event.chatJid ?? '',
        status: event.type,
        lastSeenMs:
          event.lastSeen?.kind === 'timestamp'
            ? event.lastSeen.unixSeconds * 1000
            : undefined,
        raw: event
      })
    })

    c.on('chatstate', (event) => {
      this.emit('presence', {
        jid: event.participantJid ?? event.chatJid ?? '',
        status: event.state,
        raw: event
      })
    })

    c.on('group', (event) => {
      this.emit('group', {
        kind: event.action,
        groupJid: event.groupJid ?? event.chatJid ?? '',
        actorJid: event.authorJid,
        subject: event.subject,
        participants: event.participants?.map((p) => p.jid ?? p.lidJid ?? p.phoneJid ?? ''),
        raw: event
      })
    })

    c.on('call', (event) => {
      this.emit('call', {
        type: event.type,
        callerJid: event.callerPnJid ?? event.callCreatorJid ?? event.senderLidJid,
        isVideo: event.isVideo,
        groupJid: event.groupJid,
        raw: event
      })
    })

    c.on('mex_notification', (event) => {
      if (event.kind === 'lid_change') {
        this.emit('presence', {
          jid: event.oldLidJid,
          status: `lid_change:${event.newLidJid}`,
          raw: event
        })
      }
    })
  }

  private handleAddon(event: WaIncomingAddonEvent): void {
    const chatJid = event.key.remoteJid
    const senderJid = event.key.participant ?? chatJid
    if (event.kind === 'reaction') {
      this.emit('reaction', {
        chatJid,
        senderJid,
        targetMessageId: event.targetMessageId,
        emoji: event.decrypted.kind === 'reaction' ? event.decrypted.reaction.text ?? undefined : undefined,
        raw: event
      })
      return
    }
    if (event.kind === 'poll_vote' && event.decrypted.kind === 'poll_vote') {
      this.emit('poll', {
        chatJid,
        senderJid,
        pollMessageId: event.targetMessageId,
        optionNames: event.decrypted.selectedOptionNames ?? [],
        raw: event
      })
    }
  }

  private removeQrPng(): void {
    try {
      if (existsSync(this.qrPngPath)) rmSync(this.qrPngPath)
    } catch (err) {
      this.log.warn({ err }, 'could not remove qr.png')
    }
  }

  async connect(): Promise<void> {
    await withTimeout(this.client.connect(), 30_000, 'whatsapp connect')
    if (this.paired && !this.stopping) {
      await withTimeout(this.client.presence.send('available'), 5_000, 'presence').catch(() => undefined)
    }
  }

  async disconnect(): Promise<void> {
    this.stopping = true
    this.removeQrPng()
    await this.client.disconnect()
  }

  async logout(): Promise<void> {
    this.stopping = true
    this.removeQrPng()
    await this.client.logout()
  }

  async sendText(
    to: string,
    text: string,
    options?: SendTextOptions
  ): Promise<string | undefined> {
    const sendOptions: WaSendMessageOptions | undefined = options?.quote
      ? { quote: options.quote as WaSendMessageOptions['quote'] }
      : undefined
    const content: WaSendMessageContent = { type: 'text', text: toWhatsApp(text) }
    try {
      const result: WaMessagePublishResult = await withTimeout(this.client.message.send(to, content, sendOptions), 25_000, 'whatsapp send')
      return result.id
    } catch (err) {
      // Transient signal-session/fanout drops (key fetch timed out while the
      // socket resumed) used to lose the reply entirely. One delayed retry
      // after zapo re-establishes the session recovers most of them.
      if (!isRetryableSendError(err)) throw err
      this.log.warn({ err }, 'send failed with transient session error; retrying once')
      await new Promise((r) => setTimeout(r, 2500))
      const result: WaMessagePublishResult = await withTimeout(this.client.message.send(to, content, sendOptions), 25_000, 'whatsapp send retry')
      return result.id
    }
  }

  async sendComposing(to: string, active: boolean): Promise<void> {
    // Presence is best-effort: a half-dead socket must not stall a turn.
    await withTimeout(this.client.presence.sendChatstate(to, {
      state: active ? 'composing' : 'paused'
    }), 5_000, 'composing presence')
  }

  async setPresenceAvailable(): Promise<void> {
    await withTimeout(this.client.presence.send('available'), 5_000, 'presence')
  }

  async sendReceipt(event: unknown, type: 'read' | 'received' = 'read'): Promise<void> {
    if (type === 'read') {
      await withTimeout(this.client.message.sendReceipt(event as WaIncomingMessageEvent, {
        type: 'read'
      }), 5_000, 'read receipt')
    }
  }

  async downloadMedia(ref: unknown): Promise<Uint8Array> {
    return withTimeout(this.client.message.downloadBytes(
      ref as WaIncomingMessageEvent,
      { maxBytes: 25 * 1024 * 1024 }
    ), 60_000, 'media download')
  }
}

function extractText(event: WaIncomingMessageEvent): string {
  const m = event.message
  if (!m) return ''
  const base =
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    ''
  if (base) return base
  // Location / contact cards have no caption; surface them as text so the
  // agent actually receives them instead of an empty message.
  const anyM = m as unknown as Record<string, Record<string, unknown> | undefined>
  const loc = anyM.locationMessage ?? anyM.liveLocationMessage
  if (loc && typeof loc.degreesLatitude === 'number') {
    const parts = [
      `[Location shared] ${loc.degreesLatitude}, ${loc.degreesLongitude}`,
      loc.name ? `Name: ${loc.name}` : '',
      loc.address ? `Address: ${loc.address}` : '',
      `Maps: https://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}`
    ].filter(Boolean)
    return parts.join('\n')
  }
  const contact = anyM.contactMessage
  if (contact) {
    return `[Contact shared] ${contact.displayName ?? 'Unknown'}\n${vcardPhones(String(contact.vcard ?? ''))}`.trim()
  }
  const contacts = anyM.contactsArrayMessage?.contacts as
    | Array<Record<string, unknown>>
    | undefined
  if (contacts?.length) {
    return contacts
      .map((c) => `[Contact shared] ${c.displayName ?? 'Unknown'} ${vcardPhones(String(c.vcard ?? ''))}`.trim())
      .join('\n')
  }
  return ''
}

function vcardPhones(vcard: string): string {
  const phones = [...vcard.matchAll(/^TEL[^:]*:(.+)$/gim)].map((x) => x[1]!.trim())
  return phones.length ? `Phone: ${phones.join(', ')}` : ''
}

function normalizeMessage(event: WaIncomingMessageEvent): NormalizedMessage {
  const key = event.key
  const m = event.message
  let media: NormalizedMessage['media']
  if (m?.imageMessage) {
    media = {
      kind: 'image',
      mimetype: m.imageMessage.mimetype ?? undefined,
      caption: m.imageMessage.caption ?? undefined,
      ref: event
    }
  } else if (m?.videoMessage) {
    media = {
      kind: 'video',
      mimetype: m.videoMessage.mimetype ?? undefined,
      caption: m.videoMessage.caption ?? undefined,
      ref: event
    }
  } else if (m?.audioMessage) {
    media = {
      kind: 'audio',
      mimetype: m.audioMessage.mimetype ?? 'audio/ogg; codecs=opus',
      ref: event
    }
  } else if (m?.documentMessage) {
    media = {
      kind: 'document',
      mimetype: m.documentMessage.mimetype ?? undefined,
      caption: m.documentMessage.caption ?? undefined,
      fileName: m.documentMessage.fileName ?? undefined,
      ref: event
    }
  } else if (m?.stickerMessage) {
    media = {
      kind: 'sticker',
      mimetype: m.stickerMessage.mimetype ?? 'image/webp',
      ref: event
    }
  }

  const ctx = pickContextInfo(m)
  const chatJid = stripDevice(key.remoteJid)
  const senderJid = key.fromMe
    ? (key.recipientJid ?? chatJid)
    : stripDevice(key.participant ?? key.remoteJid)

  return {
    id: key.id,
    chatJid,
    senderJid,
    senderName: event.pushName,
    text: extractText(event),
    timestampMs: (event.timestampSeconds ?? Math.floor(Date.now() / 1000)) * 1000,
    isFromMe: key.fromMe,
    isGroup: key.isGroup || jidKind(chatJid) === 'group',
    altChatJid: key.remoteJidAlt,
    altSenderJid: key.participantAlt ?? (key.fromMe ? key.recipientAlt : undefined),
    mentions: ctx?.mentionedJid?.length ? [...ctx.mentionedJid] : undefined,
    quotedParticipant: ctx?.participant ?? undefined,
    quotedMessageId: ctx?.stanzaId ?? undefined,
    media,
    raw: event
  }
}

/** Best-effort mapping from LID to PN using zapo's alternate JID metadata. */
export function alternateJid(message: NormalizedMessage): string | undefined {
  if (jidKind(message.senderJid) === 'lid' && message.altSenderJid) {
    return message.altSenderJid
  }
  if (jidKind(message.chatJid) === 'lid' && message.altChatJid) {
    return message.altChatJid
  }
  return bareJid(message.senderJid) && message.altSenderJid
    ? stripDevice(message.altSenderJid)
    : undefined
}

interface ContextInfoLike {
  readonly mentionedJid?: readonly string[] | null
  readonly participant?: string | null
  readonly stanzaId?: string | null
}

/** contextInfo lives on the first content submessage, possibly inside an envelope. */
function pickContextInfo(message: WaIncomingMessageEvent['message']): ContextInfoLike | undefined {
  if (!message) return undefined
  const m = message as unknown as Record<string, unknown>
  for (const value of Object.values(m)) {
    if (!value || typeof value !== 'object') continue
    const sub = value as Record<string, unknown>
    const ctx = sub.contextInfo as ContextInfoLike | undefined
    if (ctx && (ctx.mentionedJid?.length || ctx.participant || ctx.stanzaId)) return ctx
    const inner = sub.message as WaIncomingMessageEvent['message'] | undefined
    if (inner) {
      const found = pickContextInfo(inner)
      if (found) return found
    }
  }
  return undefined
}

/** Errors worth one retry: missing signal sessions / fanout drops / socket
 *  churn. Permanent errors (bad JID, logged out) are not retried. */
export function isRetryableSendError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /signal session|fanout|missing sender key|socket|connection closed|timed out|timeout/i.test(msg)
    && !/logged out|unauthorized|401/i.test(msg)
}
