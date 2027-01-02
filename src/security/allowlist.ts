import type { IrisConfig } from '../config'
import { digitsOnly, normalizeLidJid, normalizePhoneJid } from '../config'
import type { IrisDb } from '../db'
import type { IrisLogger } from '../log'
import { jidKind, stripDevice } from '../transport/port'

export interface AccessDecision {
  readonly allowed: boolean
  /** Canonical actor JID for audit entries, or the sender JID when unknown. */
  readonly actor: string
  readonly via: 'owner_phone' | 'owner_lid' | 'delegate_token' | 'allowlist' | 'jid_cache' | 'denied'
  readonly text: string
}

export class Allowlist {
  private readonly config: IrisConfig
  private readonly db: IrisDb
  private readonly log: IrisLogger
  private readonly ownIds: Set<string>

  constructor(config: IrisConfig, db: IrisDb, logger: IrisLogger) {
    this.config = config
    this.db = db
    this.log = logger
    this.ownIds = new Set()
    if (config.owner.phoneJid) {
      this.ownIds.add(config.owner.phoneJid)
      db.upsertAllowlist(config.owner.phoneJid, 'pn', 'OWNER_NUMBER')
      // NOTE: a LID's digits are NOT the phone number. Never synthesize
      // `<phone>@lid` — that would trust a stranger whose LID happens to
      // carry those digits. Owner LID is trusted only via OWNER_LID or a
      // PN<->LID pair learned from real message metadata.
    }
    if (config.owner.lidJid) {
      this.ownIds.add(config.owner.lidJid)
      db.upsertAllowlist(config.owner.lidJid, 'lid', 'OWNER_LID')
    }
    if (config.owner.phoneJid && config.owner.lidJid) {
      db.linkJids(config.owner.phoneJid, config.owner.lidJid)
    }
  }

  /** Extract and remove a leading `token:<value>` delegate token from a message. */
  stripDelegateToken(text: string): { readonly text: string; readonly hasToken: boolean } {
    const secret = this.config.owner.delegateToken
    if (!secret) return { text, hasToken: false }
    const trimmed = text.trim()
    const match = /^token:(\S+)\s*([\s\S]*)$/i.exec(trimmed)
    if (!match) return { text, hasToken: false }
    const candidate = match[1] ?? ''
    if (!constantTimeEquals(candidate, secret)) return { text, hasToken: false }
    return { text: (match[2] ?? '').trim(), hasToken: true }
  }

  decide(
    senderJid: string,
    rawText: string,
    alternates: readonly string[] = []
  ): AccessDecision {
    const { text, hasToken } = this.stripDelegateToken(rawText)
    // Exact JIDs only: phone digits and LID digits live in different
    // namespaces, so expanding one into the other is an impersonation hole.
    const candidates = new Set<string>()
    for (const jid of [senderJid, ...alternates]) {
      if (!jid) continue
      const kind = jidKind(stripDevice(jid))
      if (kind === 'pn' || kind === 'lid') candidates.add(stripDevice(jid))
    }

    // Cache PN <-> LID pairs observed in message metadata (one of each kind
    // only — never link a sender to a group/channel/chat JID).
    if (alternates.length) {
      const primary = stripDevice(senderJid)
      for (const alt of alternates) {
        const clean = stripDevice(alt)
        const kinds = new Set([jidKind(primary), jidKind(clean)])
        if (clean && clean !== primary && kinds.has('pn') && kinds.has('lid')) {
          this.db.linkJids(primary, clean)
        }
      }
    }

    if (hasToken) {
      return { allowed: true, actor: stripDevice(senderJid), via: 'delegate_token', text }
    }

    for (const candidate of candidates) {
      if (this.ownIds.has(candidate)) {
        const via = candidate === this.config.owner.phoneJid
          ? 'owner_phone'
          : candidate === this.config.owner.lidJid
            ? 'owner_lid'
            : 'jid_cache'
        return { allowed: true, actor: candidate, via, text }
      }
      const resolved = this.db.resolveJid(candidate)
      if (resolved && this.ownIds.has(resolved)) {
        this.db.linkJids(candidate, resolved)
        return { allowed: true, actor: resolved, via: 'jid_cache', text }
      }
      const listed = this.db.listAllowlist().some((row) => row.jid === candidate)
      if (listed) {
        return { allowed: true, actor: candidate, via: 'allowlist', text }
      }
    }

    this.log.warn({ actor: stripDevice(senderJid), via: 'denied' }, 'ignored message from non-owner')
    return { allowed: false, actor: stripDevice(senderJid), via: 'denied', text }
  }

  /** Cache a PN/LID pairing discovered outside a message event (e.g. profile lookup). */
  link(pnOrLid: string, other: string): void {
    const a = normalizePhoneJid(pnOrLid) ?? normalizeLidJid(pnOrLid)
    const b = normalizePhoneJid(other) ?? normalizeLidJid(other)
    if (a && b) this.db.linkJids(a, b)
  }

  canonicalActor(jid: string): string {
    const clean = stripDevice(jid)
    const resolved = this.db.resolveJid(clean)
    if (resolved && this.ownIds.has(resolved)) return resolved
    if (this.ownIds.has(clean)) return clean
    return clean
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ bb[i]!
  return diff === 0
}

export { digitsOnly }
