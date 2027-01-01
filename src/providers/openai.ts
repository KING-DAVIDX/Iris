import type { ChatMessage, ChatProvider, ProviderResponse, ToolCall, ToolSpec } from './types'

export interface OpenAICompatibleOptions {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly id?: string
  readonly extraHeaders?: Record<string, string>
  readonly timeoutMs?: number
}

export class OpenAICompatibleProvider implements ChatProvider {
  readonly id: string
  readonly model: string
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly extraHeaders: Record<string, string>
  private readonly timeoutMs: number

  constructor(options: OpenAICompatibleOptions) {
    this.id = options.id ?? 'openai'
    this.model = options.model
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.extraHeaders = options.extraHeaders ?? {}
    this.timeoutMs = options.timeoutMs ?? 120_000
  }

  async chat(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[],
    opts?: { maxTokens?: number }
  ): Promise<ProviderResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'tool',
            tool_call_id: m.toolCallId ?? 'call_unknown',
            content: m.content
          }
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: m.content || null,
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.arguments) }
            }))
          }
        }
        if (m.images?.length) {
          return {
            role: m.role,
            content: [
              { type: 'text', text: m.content },
              ...m.images.map((img) => ({
                type: 'image_url',
                image_url: { url: `data:${img.mime};base64,${img.base64}` }
              }))
            ]
          }
        }
        return { role: m.role, content: m.content }
      })
    }
    if (opts?.maxTokens) body.max_tokens = opts.maxTokens
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }))
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.extraHeaders
    }
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500)
      throw new Error(`${this.id} HTTP ${response.status}: ${detail}`)
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }>
          tool_calls?: Array<{
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number }
      model?: string
    }
    const choice = data.choices?.[0]
    if (!choice?.message) throw new Error(`${this.id} returned no message`)

    const content = choice.message.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((p) => p.text ?? '').join('')
        : ''

    const toolCalls: ToolCall[] = []
    for (const call of choice.message.tool_calls ?? []) {
      const name = call.function?.name
      if (!name) continue
      let args: Record<string, unknown> = {}
      try {
        const parsed: unknown = JSON.parse(call.function?.arguments ?? '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>
        }
      } catch {
        args = {}
      }
      toolCalls.push({
        id: call.id ?? `call_${toolCalls.length}`,
        name,
        arguments: args
      })
    }

    return {
      text,
      toolCalls,
      model: data.model ?? this.model,
      usage: {
        inputTokens: data.usage?.prompt_tokens,
        outputTokens: data.usage?.completion_tokens
      }
    }
  }
}
