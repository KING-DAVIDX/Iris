import type { IrisConfig } from '../config'
import type { ChatMessage, IrisDb } from '../db'
import type { IrisLogger } from '../log'
import type { ChatImage, ChatMessage as ProviderMessage } from '../providers/types'
import type { ProviderManager } from '../providers/manager'
import type { PersonaLoader } from './persona'

export class SessionManager {
  private readonly db: IrisDb
  private readonly config: IrisConfig
  private readonly persona: PersonaLoader
  private readonly providers: ProviderManager
  private readonly log: IrisLogger

  constructor(deps: {
    db: IrisDb
    config: IrisConfig
    persona: PersonaLoader
    providers: ProviderManager
    logger: IrisLogger
  }) {
    this.db = deps.db
    this.config = deps.config
    this.persona = deps.persona
    this.providers = deps.providers
    this.log = deps.logger
  }

  reset(chatJid: string): void {
    this.db.resetSession(chatJid)
  }

  getHistory(chatJid: string): readonly ChatMessage[] {
    return this.db.getSession(chatJid).messages
  }

  saveHistory(chatJid: string, messages: readonly ChatMessage[], summary = ''): void {
    // Append this turn to existing history (loop passes only the new turn);
    // replacing here wiped prior context and the compaction summary.
    const existing = this.db.getSession(chatJid)
    this.db.saveSession(
      chatJid,
      [...existing.messages, ...messages],
      summary || existing.summary
    )
  }

  async buildMessages(
    chatJid: string,
    userText: string,
    images?: readonly ChatImage[]
  ): Promise<ProviderMessage[]> {
    const session = this.db.getSession(chatJid)
    let messages = [...session.messages]
    let summary = session.summary

    if (messages.length >= this.config.compactAfterMessages) {
      const keep = Math.min(this.config.compactKeepRecent, messages.length)
      const older = messages.slice(0, messages.length - keep)
      const recent = messages.slice(messages.length - keep)
      try {
        summary = await this.summarize(summary, older, chatJid)
        messages = recent
        this.db.saveSession(chatJid, messages, summary)
      } catch (err) {
        this.log.warn({ err }, 'compaction failed; keeping full history')
      }
    }

    const recalled = this.db
      .recallMemory(userText.slice(0, 120), 6)
      .map((m) => `${m.text}${m.tags.length ? ` [${m.tags.join(', ')}]` : ''}`)
    const system = this.persona.buildSystemPrompt(this.config.owner.name, recalled)

    const out: ProviderMessage[] = [{ role: 'system', content: system }]
    if (summary) out.push({ role: 'system', content: `## Earlier conversation summary\n${summary}` })
    for (const m of messages) out.push(m as ProviderMessage)
    out.push({ role: 'user', content: userText, images: images?.length ? images : undefined })
    return out
  }

  private async summarize(
    previousSummary: string,
    older: readonly ChatMessage[],
    chatJid?: string
  ): Promise<string> {
    const transcript = older
      .map((m) => `${m.role}: ${m.content.slice(0, 600)}`)
      .join('\n')
    const response = await this.providers.chat(
      [
        {
          role: 'system',
          content:
            'Summarize the earlier conversation faithfully in at most 400 words. Keep decisions, facts, pending tasks, and names. Omit filler.'
        },
        {
          role: 'user',
          content: `${previousSummary ? `Previous summary:\n${previousSummary}\n\n` : ''}Transcript:\n${transcript}`
        }
      ],
      [],
      { chatJid }
    )
    return response.text.trim() || previousSummary
  }
}
