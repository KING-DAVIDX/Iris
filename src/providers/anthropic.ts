import type { ChatMessage, ChatProvider, ProviderResponse, ToolCall, ToolSpec } from './types'

export interface AnthropicOptions {
  readonly apiKey: string
  readonly model: string
  readonly baseUrl?: string
  readonly timeoutMs?: number
}

export class AnthropicProvider implements ChatProvider {
  readonly id = 'anthropic'
  readonly model: string
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly timeoutMs: number

  constructor(options: AnthropicOptions) {
    this.model = options.model
    this.apiKey = options.apiKey
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs ?? 120_000
  }

  async chat(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[],
    opts?: { maxTokens?: number }
  ): Promise<ProviderResponse> {
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
    const converted = messages
      .filter((m) => m.role !== 'system')
      .map((m): Record<string, unknown> => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: m.toolCallId ?? 'call_unknown',
                content: m.content
              }
            ]
          }
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: [
              ...(m.content ? [{ type: 'text', text: m.content }] : []),
              ...m.toolCalls.map((c) => ({
                type: 'tool_use',
                id: c.id,
                name: c.name,
                input: c.arguments
              }))
            ]
          }
        }
        if (m.images?.length) {
          return {
            role: m.role,
            content: [
              ...m.images.map((img) => ({
                type: 'image',
                source: { type: 'base64', media_type: img.mime, data: img.base64 }
              })),
              { type: 'text', text: m.content }
            ]
          }
        }
        return { role: m.role, content: m.content }
      })

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: opts?.maxTokens ?? 4096,
      messages: converted
    }
    if (system) body.system = system
    if (tools.length) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters
      }))
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(body),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      throw new Error(`anthropic HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
    }
    const data = (await response.json()) as {
      content?: Array<{
        type?: string
        text?: string
        id?: string
        name?: string
        input?: Record<string, unknown>
      }>
      usage?: { input_tokens?: number; output_tokens?: number }
      model?: string
    }
    const blocks = data.content ?? []
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use' && b.name)
      .map((b) => ({
        id: b.id ?? `call_${Math.random().toString(36).slice(2, 10)}`,
        name: b.name!,
        arguments: b.input ?? {}
      }))
    return {
      text,
      toolCalls,
      model: data.model ?? this.model,
      usage: {
        inputTokens: data.usage?.input_tokens,
        outputTokens: data.usage?.output_tokens
      }
    }
  }
}
