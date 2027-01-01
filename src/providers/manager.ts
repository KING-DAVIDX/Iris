import type { IrisConfig } from '../config'
import type { IrisDb } from '../db'
import type { IrisLogger } from '../log'
import { AnthropicProvider } from './anthropic'
import { GeminiProvider } from './gemini'
import { OpenAICompatibleProvider } from './openai'
import type { ChatImage, ChatMessage, ChatProvider, ProviderResponse, ToolSpec } from './types'

const ACTIVE_MODEL_KEY = 'active_model'
const CUSTOM_MODELS_KEY = 'custom_models'
/** Keyless out-of-box default (per-IP limits, no signup/key). Chat-grade only:
 *  the free model is small and unreliable at tool calling — configure a real
 *  provider (AI_* or IRIS_PROVIDERS_JSON) for agent/tool work. */
export const FREELLM_MODEL = 'freellm:free-ai'
export const FREELLM_BASE_URL = 'https://api.apisfreellm.com/v1'

/** Model-name patterns known to accept image input. The keyless freellm
 *  model and text-only models (e.g. nemotron lightning, gpt-oss) are blind:
 *  they either error on image_url or happily answer without seeing. */
const VISION_PATTERNS: readonly RegExp[] = [
  /deepseek-v[34]/i,
  /muse-spark/i,
  /gpt-4o|gpt-4\.1|gpt-5/i,
  /claude/i,
  /gemini/i,
  /qwen[^/]*vl|qwen2\.5-vl|qwen3-vl/i,
  /llama[^/]*(vision|3\.2-11b|3\.2-90b|4-)/i,
  /pixtral|mistral-(small|medium|large)/i,
  /glm-4v|glm-4\.5v/i,
  /kimi-vl|moonshot-v1.*vision/i,
  /vision/i
]

export function isVisionModel(name: string): boolean {
  if (name.startsWith('freellm') || name === 'free-ai') return false
  if (name.includes('apinex-deepseek')) return false // vision disabled upstream
  return VISION_PATTERNS.some((re) => re.test(name))
}

export interface ModelListing {
  readonly active: string
  readonly models: readonly string[]
}

export class ProviderManager {
  private readonly config: IrisConfig
  private readonly db: IrisDb
  private readonly log: IrisLogger
  /** Models that failed auth/billing (401/402): skip for 10 min so fallback
   *  chains don't burn time on dead providers every turn. */
  private readonly deadUntil = new Map<string, number>()

  constructor(config: IrisConfig, db: IrisDb, logger: IrisLogger) {
    this.config = config
    this.db = db
    this.log = logger
  }

  /** "<id>:<model>" names for every configured extra provider. */
  private providerModels(): string[] {
    return this.config.providers.map((p) => `${p.id}:${p.model}`)
  }

  private defaultActive(): string {
    const preferred = this.config.env.AI_ACTIVE_MODEL.trim()
    if (preferred) return preferred
    // A configured real provider beats the keyless chat default.
    const first = this.providerModels()[0]
    if (first) return first
    return this.config.env.AI_MODEL
  }

  listModels(): ModelListing {
    const models = new Set<string>([
      ...this.providerModels(),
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
    const active = this.db.getState(ACTIVE_MODEL_KEY) ?? this.defaultActive()
    return { active, models: Array.from(models) }
  }

  switchModel(name: string): string {
    const listing = this.listModels()
    const match =
      listing.models.find((m) => m === name) ??
      listing.models.find((m) => m.split(':').slice(1).join(':') === name) ??
      // bare provider id, e.g. /model subq
      listing.models.find((m) => m.split(':')[0] === name)
    if (!match) {
      throw new Error(
        `Unknown model "${name}". Available: ${listing.models.join(', ')}`
      )
    }
    this.db.setState(ACTIVE_MODEL_KEY, match)
    this.log.info({ model: match }, 'active model switched')
    return match
  }

  private build(name: string, timeoutMs?: number): ChatProvider {
    const e = this.config.env
    const [prefix, ...rest] = name.split(':')
    const modelName = rest.length ? rest.join(':') : name
    const kind = rest.length ? prefix : e.AI_PROVIDER

    const entry = this.config.providers.find((p) => p.id === kind)
    if (entry) {
      return new OpenAICompatibleProvider({
        id: entry.id,
        baseUrl: entry.baseUrl,
        apiKey: entry.baseUrl.includes('apisfreellm.com') ? '' : entry.apiKey,
        model: modelName,
        timeoutMs
      })
    }
    if (kind === 'anthropic') {
      if (!e.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set')
      return new AnthropicProvider({ apiKey: e.ANTHROPIC_API_KEY, model: modelName, timeoutMs })
    }
    if (kind === 'gemini') {
      if (!e.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set')
      return new GeminiProvider({ apiKey: e.GEMINI_API_KEY, model: modelName, timeoutMs })
    }
    if (kind === 'freellm') {
      // Keyless: never send an Authorization header, even if AI_API_KEY set
      // for another provider. Access is per-IP.
      return new OpenAICompatibleProvider({
        id: 'freellm',
        baseUrl: FREELLM_BASE_URL,
        apiKey: '',
        model: modelName === 'freellm' ? 'free-ai' : modelName,
        timeoutMs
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

  /** Vision-capable candidates for image turns, best first. */
  visionModels(): string[] {
    const listing = this.listModels()
    const pinned = this.config.env.AI_VISION_MODEL.trim()
    const all = [
      ...(pinned ? [pinned] : []),
      listing.active,
      ...this.config.env.AI_FALLBACK_MODELS,
      ...this.providerModels(),
      ...listing.models
    ].filter((m, i, arr) => m && arr.indexOf(m) === i)
    return all.filter((m) => m === pinned || isVisionModel(m))
  }

  activeIsVision(): boolean {
    const active=this.listModels().active
    return active===this.config.env.AI_VISION_MODEL.trim() || isVisionModel(active)
  }

  /** Auxiliary vision pass (Hermes-style): a vision model describes the
   *  image/sticker once; the description is cached and injected as text
   *  into the main model, so text-only mains + follow-ups remember it. */
  async describeImages(images: readonly ChatImage[], kind: string, caption = '', detail = false): Promise<{description:string;model:string}> {
    const models=this.visionModels()
    if(!models.length) throw new Error('no vision-capable model configured')
    // Fast overview by default (King): 1-3 short sentences, main subject +
    // mood + any big text. Full detail only when explicitly asked.
    const prompt = detail
      ? (kind==='sticker'
        ? 'Describe this WhatsApp sticker in full detail for another AI that cannot see it: character/subject, expression, mood, pose, colours, any text (exact), style. Note uncertainty instead of guessing identity.'
        : `Describe this ${kind} in full detail for another AI that cannot see it: subjects, scene, colours, layout, any text exactly (OCR), notable details. Note uncertainty instead of guessing.${caption?` Caption from sender: ${caption}`:''}`)
      : (kind==='sticker'
        ? 'Overview only, max 2 short sentences: what character/subject, expression/mood, any big text. No detail list.'
        : `Overview only, max 3 short sentences: main subject/scene, mood, any big readable text. No detail list.${caption?` Caption: ${caption}`:''}`)
    let lastError: unknown
    for(const name of models){
      for(let attempt=1;attempt<=2;attempt++){
        if((this.deadUntil.get(name)??0)>Date.now()) break
        try{
          const res=await this.build(name, detail ? 60_000 : 55_000).chat([
            {role:'system',content:'You are a precise vision describer. Output only the description, no preamble.'},
            {role:'user',content:prompt,images}
          ],[],{maxTokens: detail ? 800 : 200})
          const description=res.text.trim()
          if(description) return {description:description.slice(0, detail ? 4000 : 1200),model:name}
          throw new Error('empty vision description')
        }catch(err){
          lastError=err
          const msg=err instanceof Error?err.message:String(err)
          const transient=/503|429|overload|ECONNRESET|fetch failed/i.test(msg)
          this.log.warn({err,model:name,attempt},'aux vision failed')
          if(/401|402/.test(msg)) this.deadUntil.set(name, Date.now()+600_000)
          if(!transient||attempt===2) break
          await new Promise(r=>setTimeout(r,3000))
        }
      }
    }
    throw lastError instanceof Error?lastError:new Error('aux vision failed')
  }

  /** Active first, then fallbacks, other configured providers, freellm last.
   *  Image turns route ONLY to vision-capable models; blind models would
   *  error or answer without seeing. No vision model = images stripped with
   *  an honest note so the reply admits it cannot see. */
  async chat(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[]
  ): Promise<ProviderResponse> {
    const listing = this.listModels()
    const hasImages = messages.some((m) => m.images?.length)
    if (hasImages && !this.visionModels().length) {
      this.log.warn('image turn but no vision-capable model configured; stripping images')
      messages = messages.map((m) =>
        m.images?.length
          ? {
              ...m,
              images: undefined,
              content: `${m.content}\n[An image was attached but no vision-capable model is configured (set AI_VISION_MODEL). Briefly tell the user you cannot see images yet and ask them to describe it or add a vision provider.]`
            }
          : m
      )
    }
    const ordered = hasImages && this.visionModels().length
      ? this.visionModels()
      : [
          listing.active,
          ...this.config.env.AI_FALLBACK_MODELS,
          ...this.providerModels(),
          FREELLM_MODEL
        ].filter((m, i, arr) => m && arr.indexOf(m) === i)

    let lastError: unknown
    for (const name of ordered) {
      if ((this.deadUntil.get(name) ?? 0) > Date.now()) continue
      // Vision providers (sandbase) overload with transient 503s: retry
      // with backoff before giving up / falling to honest text-only.
      const attempts = hasImages ? 2 : 1
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const provider = this.build(name, hasImages ? 60_000 : undefined)
          return await provider.chat(messages, tools)
        } catch (err) {
          lastError = err
          const msg = err instanceof Error ? err.message : String(err)
          const transient = /503|429|overload|timeout|aborted|ECONNRESET|fetch failed/i.test(msg)
          if (/401|402/.test(msg)) this.deadUntil.set(name, Date.now() + 600_000)
          this.log.warn({ err, model: name, attempt }, 'model failed')
          if (!transient || attempt === attempts) break
          await new Promise((r) => setTimeout(r, 5000))
        }
      }
    }
    // Vision providers all failed (overload/billing): still answer, honestly.
    if (hasImages && this.visionModels().length) {
      this.log.warn('all vision models failed; retrying text-only with honest note')
      const stripped = messages.map((m) =>
        m.images?.length
          ? {
              ...m,
              images: undefined,
              content: `${m.content}\n[An image was attached but the vision model is unavailable right now. Briefly tell the user you could not view it this time and ask them to resend in a bit or describe it.]`
            }
          : m
      )
      return this.chat(stripped, tools)
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('All configured AI models failed')
  }
}
