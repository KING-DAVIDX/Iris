export interface ToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: Record<string, unknown>
}

export interface ChatImage {
  readonly mime: string
  readonly base64: string
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  /** Inbound images/stickers for vision-capable models. Never persisted. */
  readonly images?: readonly ChatImage[]
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolCalls?: readonly ToolCall[]
}

export interface ProviderResponse {
  readonly text: string
  readonly toolCalls: readonly ToolCall[]
  readonly model: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
  }
}

export interface ChatProvider {
  readonly id: string
  readonly model: string
  chat(messages: readonly ChatMessage[], tools: readonly ToolSpec[], opts?: { maxTokens?: number }): Promise<ProviderResponse>
}
