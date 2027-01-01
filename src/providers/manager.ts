import type { IrisConfig } from '../config'
import type { IrisDb } from '../db'
import type { IrisLogger } from '../log'
import { AnthropicProvider } from './anthropic'
import { GeminiProvider } from './gemini'
import { OpenAICompatibleProvider } from './openai'
import type { ChatMessage, ChatProvider, ProviderResponse, ToolSpec } from './types'

const ACTIVE_MODEL_KEY = 'active_model'
const CUSTOM_MODELS_KEY = 'custom_models'
/** Keyless out-of-box default (per-IP limits, no signup/key). */
export const FREELLM_MODEL = 'freellm:free-ai'
export const FREELLM_BASE_URL = 'https://api.apisfreellm.com/v1'

export interface ModelListing {
  readonly active: string
  readonly models: readonly string[]
}

export class ProviderManager {
  private readonly config: IrisConfig
  private readonly db: IrisDb
  private readonly log: IrisLogger

  constructor(config: IrisConfig, db: IrisDb, logger: IrisLogger) {
    this.config = config
    this.db = db
    this.log = logger
  }

  listModels(): ModelListing {
    const models = new Set<string>([
      this.config.env.AI_MODEL,
      FREELLM_MODEL,
      ...this.config.env.AI_FALLBACK_MODELS
    ])
    try {
      for (const m of JSON.parse(this.db.getState(CUSTOM_MODELS_KEY) ?? '[]') as string[]) {
        models.add(m)
      }
    } catch {
      // ignore corrupted custom model list
    }
    for (const m of models) {
      if (m.includes(':')) models.add(m.split(':').slice(1).join(':'))
    }
    const active = this.db.getState(ACTIVE_MODEL_KEY) ?? this.config.env.AI_MODEL
    return { active, models: Array.from(models) }
  }

  switchModel(name: string): string {
    const listing = this.listModels()
    const match = listing.models.find(
      (m) => m === name || m.split(':').slice(1).join(':') === name
    )
    if (!match) {
      throw new Error(
        `Unknown model "${name}". Available: ${listing.models.join(', ')}`
      )
    }
    this.db.setState(ACTIVE_MODEL_KEY, match)
    this.log.info({ model: match }, 'active model switched')
    return match
  }

  private build(name: string): ChatProvider {
    const e = this.config.env
    const [prefix, ...rest] = name.split(':')
    const modelName = rest.length ? rest.join(':') : name
    const kind = rest.length ? prefix : e.AI_PROVIDER

    if (kind === 'anthropic') {
      if (!e.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set')
      return new AnthropicProvider({ apiKey: e.ANTHROPIC_API_KEY, model: modelName })
    }
    if (kind === 'gemini') {
      if (!e.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set')
      return new GeminiProvider({ apiKey: e.GEMINI_API_KEY, model: modelName })
    }
    if (kind === 'freellm') {
      // Keyless: never send an Authorization header, even if AI_API_KEY set
      // for another provider. Access is per-IP.
      return new OpenAICompatibleProvider({
        id: 'freellm',
        baseUrl: FREELLM_BASE_URL,
        apiKey: '',
        model: modelName === 'freellm' ? 'free-ai' : modelName
      })
    }
    if (kind !== 'auto' && kind !== 'openai') {
      throw new Error(`Unknown AI_PROVIDER "${kind}"`)
    }
    return new OpenAICompatibleProvider({
      id: 'openai-compatible',
      baseUrl: e.AI_BASE_URL,
      apiKey: e.AI_BASE_URL.includes('apisfreellm.com') ? '' : e.AI_API_KEY,
      model: modelName,
      extraHeaders: e.AI_BASE_URL.includes('openrouter.ai')
        ? { 'HTTP-Referer': 'https://github.com/KING-DAVIDX/Iris', 'X-Title': 'Iris' }
        : undefined
    })
  }

  /** Tries the active model first, then the configured fallback chain. */
  async chat(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[]
  ): Promise<ProviderResponse> {
    const listing = this.listModels()
    const ordered = [
      listing.active,
      ...this.config.env.AI_FALLBACK_MODELS,
      ...listing.models
    ].filter((m, i, arr) => arr.indexOf(m) === i)

    let lastError: unknown
    for (const name of ordered) {
      try {
        const provider = this.build(name)
        return await provider.chat(messages, tools)
      } catch (err) {
        lastError = err
        this.log.warn({ err, model: name }, 'model failed, trying next fallback')
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('All configured AI models failed')
  }
}
