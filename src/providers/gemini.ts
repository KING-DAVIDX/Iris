import type { ChatMessage, ChatProvider, ProviderResponse, ToolCall, ToolSpec } from './types'

export interface GeminiOptions {
  readonly apiKey: string
  readonly model: string
  readonly baseUrl?: string
  readonly timeoutMs?: number
}

export class GeminiProvider implements ChatProvider {
  readonly id = 'gemini'
  readonly model: string
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly timeoutMs: number

  constructor(options: GeminiOptions) {
    this.model = options.model
    this.apiKey = options.apiKey
    this.baseUrl = (
      options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/+$/, '')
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
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m): { role: string; parts: Record<string, unknown>[] } => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: m.toolName ?? 'tool',
                  response: { result: m.content }
                }
              }
            ]
          }
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'model',
            parts: [
              ...(m.content ? [{ text: m.content }] : []),
              ...m.toolCalls.map((c) => ({
                functionCall: { name: c.name, args: c.arguments }
              }))
            ]
          }
        }
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [
            ...(m.images ?? []).map((img) => ({
              inlineData: { mimeType: img.mime, data: img.base64 }
            })),
            { text: m.content }
          ]
        }
      })

    const body: Record<string, unknown> = { contents }
    if (system) body.systemInstruction = { parts: [{ text: system }] }
    if (tools.length) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
          }))
        }
      ]
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await fetch(
        `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': this.apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        }
      )
    } finally {
      clearTimeout(timer)
    }

    if (!response.ok) {
      throw new Error(`gemini HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
    }
    const data = (await response.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string
            functionCall?: { name?: string; args?: Record<string, unknown> }
          }>
        }
      }>
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
      modelVersion?: string
    }
    const parts = data.candidates?.[0]?.content?.parts ?? []
    const text = parts.map((p) => p.text ?? '').join('')
    const toolCalls: ToolCall[] = parts
      .filter((p) => p.functionCall?.name)
      .map((p, i) => ({
        id: `gemini_call_${i}`,
        name: p.functionCall!.name!,
        arguments: p.functionCall!.args ?? {}
      }))
    return {
      text,
      toolCalls,
      model: data.modelVersion ?? this.model,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount,
        outputTokens: data.usageMetadata?.candidatesTokenCount
      }
    }
  }
}
