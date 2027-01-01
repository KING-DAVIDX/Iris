import { stripDevice } from '../transport/port'

export interface GateInput {
  readonly isGroup: boolean
  readonly text: string
  /** JIDs @-mentioned in the message (contextInfo.mentionedJid). */
  readonly mentions?: readonly string[]
  /** Author JID of the quoted message, when this message replies to one. */
  readonly quotedParticipant?: string
  /** This account's own JIDs (phone + LID forms). */
  readonly ownJids: readonly string[]
  /** Owner slash commands bypass group mention/reply gating. */
  readonly isOwner?: boolean
}

export interface GateDecision {
  readonly respond: boolean
  readonly via: 'dm' | 'mention' | 'name' | 'reply' | 'command' | 'group_ignored'
}

/**
 * Group gating: normal group prompts only respond when directly addressed —
 * @-mentioned, called by name ("Iris"), or replied to. Owner messages in a
 * group that address someone else are ignored, exactly like a human member.
 * Owner slash commands are the exception: they work without mention/reply.
 * DMs always respond (allowlist still applies before this check).
 */
export function gateMessage(input: GateInput): GateDecision {
  if (!input.isGroup) return { respond: true, via: 'dm' }
  if (input.isOwner && input.text.trimStart().startsWith('/')) {
    return { respond: true, via: 'command' }
  }

  const own = new Set(input.ownJids.filter(Boolean).map((j) => stripDevice(j)))
  const isOwn = (jid: string | undefined): boolean =>
    jid !== undefined && own.has(stripDevice(jid))

  if ((input.mentions ?? []).some(isOwn)) return { respond: true, via: 'mention' }
  if (isOwn(input.quotedParticipant)) return { respond: true, via: 'reply' }
  if (/\biris\b/i.test(input.text)) return { respond: true, via: 'name' }
  return { respond: false, via: 'group_ignored' }
}
