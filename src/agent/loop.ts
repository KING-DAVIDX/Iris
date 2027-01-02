import type { ChatMessage as DbMessage } from '../db'
import type { IrisLogger } from '../log'
import { OutgoingPacer } from '../ops/pacing'
import type { ProviderManager } from '../providers/manager'
import type { ChatImage, ChatMessage as ProviderMessage, ToolCall } from '../providers/types'
import type { AuditLog } from '../security/audit'
import type { ToolRegistry } from '../tools/registry'
import type { ToolContext } from '../tools/types'
import type { WhatsAppPort } from '../transport/port'
import type { SessionManager } from './session'

export interface AgentLoopDeps {
  readonly session: SessionManager
  readonly providers: ProviderManager
  readonly tools: ToolRegistry
  readonly transport: WhatsAppPort
  readonly pacer: OutgoingPacer
  readonly audit: AuditLog
  readonly log: IrisLogger
  readonly maxRounds: number
  readonly confirm: (description: string) => Promise<boolean>
  readonly isOwner?: (actor: string) => boolean
  /** Resolve a recent inbound message event by stanza id (media download). */
  readonly resolveMessageEvent?: (id: string) => unknown
}

export function chunkReply(text: string, limit = 3500): string[] {
  const clean = text.trim()
  if (!clean) return []
  const chunks: string[] = []
  let rest = clean
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = limit
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export class AgentLoop {
  private readonly deps: AgentLoopDeps

  constructor(deps: AgentLoopDeps) {
    this.deps = deps
  }

  async run(actor: string, chatJid: string, userText: string, opts: { send?: boolean; quote?: unknown; images?: readonly ChatImage[]; confirm?: (d:string)=>Promise<boolean>; isOwner?: boolean } = {}): Promise<string> {
    const {
      session,
      providers,
      tools,
      transport,
      pacer,
      audit,
      log,
      maxRounds,
      confirm
    } = this.deps

    const messages: ProviderMessage[] = await session.buildMessages(chatJid, userText, opts.images)
    const history: DbMessage[] = [{ role: 'user', content: userText }]

    const send = opts.send !== false
    if (send) void transport.sendComposing(chatJid, true).catch(() => undefined)
    const startedAt = Date.now()
    let progressSent = false
    const progressTimer = setInterval(() => {
      if (!progressSent && Date.now() - startedAt > 15_000) {
        progressSent = true
        if (send) void pacer.schedule(() => transport.sendText(chatJid, 'Still working on it…', opts.quote ? { quote: opts.quote } : undefined))
      }
    }, 5_000)

    const toolCtx: ToolContext = {
      actor,
      isOwner: opts.isOwner ?? this.deps.isOwner?.(actor) ?? false,
      chatJid,
      audit,
      log,
      transport,
      confirm: opts.confirm ?? confirm,
      raw: transport.raw,
      resolveMessageEvent: this.deps.resolveMessageEvent
    }

    try {
      let finalText = ''
      for (let round = 0; round < maxRounds; round++) {
        const roundAt = Date.now()
        const response = await providers.chat(messages, tools.specs(toolCtx.isOwner), { chatJid })
        log.info({ chatJid, round, model: response.model, toolCalls: response.toolCalls.map((c) => c.name), ms: Date.now() - roundAt }, 'agent round')
        const toolCalls = response.toolCalls
        if (!toolCalls.length) {
          finalText = response.text.trim()
          if (finalText) {
            history.push({ role: 'assistant', content: finalText })
          }
          break
        }

        const assistantMsg: ProviderMessage = {
          role: 'assistant',
          content: response.text,
          toolCalls
        }
        messages.push(assistantMsg)
        history.push({
          role: 'assistant',
          content: response.text,
          toolCalls: toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }))
        })

        // Parallel tool execution; both results and denials are fed back to the model.
        const results = await Promise.all(
          toolCalls.map((call: ToolCall) => tools.execute(call, toolCtx))
        )
        toolCalls.forEach((call, i) => {
          const result = results[i] ?? 'Tool returned no result.'
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: result
          })
          history.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: result
          })
        })
      }

      if (!finalText && history.length > 1) {
        finalText = `Reached the ${maxRounds}-round tool limit. Please narrow the request.`
      }
      session.saveHistory(chatJid, history)

      if (send) {
        const chunks = chunkReply(finalText)
        for (const [i, chunk] of chunks.entries()) {
          // Quote/tag the triggering message on the first chunk (groups).
          const options = i === 0 && opts.quote ? { quote: opts.quote } : undefined
          await pacer.schedule(() => transport.sendText(chatJid, chunk, options))
        }
      }
      audit.record({
        actor,
        kind: 'agent',
        action: 'turn',
        target: chatJid,
        allowed: true,
        detail: { rounds: Math.min(maxRounds, Math.ceil(history.length / 2)), chars: finalText.length, ms: Date.now() - startedAt }
      })
      return finalText
    } finally {
      clearInterval(progressTimer)
      if (send) void transport.sendComposing(chatJid, false).catch(() => undefined)
    }
  }
}
