import type { IrisConfig } from '../config'
import type { IrisDb } from '../db'
import type { IrisLogger } from '../log'
import { AnthropicProvider } from './anthropic'
import { GeminiProvider } from './gemini'
import { OpenAICompatibleProvider } from './openai'
import type { ChatImage, ChatMessage, ChatProvider, ProviderResponse, ToolSpec } from './types'

const ACTIVE_MODEL_KEY = 'active_model'
const CUSTOM_MODELS_KEY = 'custom_models'

export const VISION_FAILURE_MESSAGE = "⚠️ Couldn't view that image — current model can't view it right now. Try another model."
export class VisionUnavailableError extends Error {
  constructor() { super(VISION_FAILURE_MESSAGE); this.name = 'VisionUnavailableError' }
}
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
  /** Consecutive transient failures per model (circuit breaker). */
  private readonly transientFails = new Map<string, number>()

  private noteSuccess(name: string): void { this.transientFails.delete(name) }
  private noteFailure(name: string, msg: string): void {
    if (/401|402|403/.test(msg) || (/image|vision|multimodal/i.test(msg) && /not support|unsupported|invalid|unknown/i.test(msg))) {
      this.deadUntil.set(name, Date.now() + 600_000)
      return
    }
    if (/503|429|overload|timeout|aborted|ECONNRESET|fetch failed/i.test(msg)) {
      const fails = (this.transientFails.get(name) ?? 0) + 1
      this.transientFails.set(name, fails)
      // Two transient failures in a row: stop hammering it for 2 minutes.
      if (fails >= 2) this.deadUntil.set(name, Date.now() + 120_000)
    }
  }
  private isCircuitOpen(name: string): boolean {
    return (this.deadUntil.get(name) ?? 0) > Date.now()
  }

  /** May the keyless freellm service receive this conversation as a last
   *  resort? Only when it is the chosen/default model (no real provider),
   *  or the owner explicitly opted in. */
  private freellmFallbackAllowed(active: string): boolean {
    if (this.config.env.IRIS_FREELLM_FALLBACK === 'on') return true
    if (this.config.env.IRIS_FREELLM_FALLBACK === 'off') return false
    const hasReal = this.providerModels().length > 0 ||
      Boolean(this.config.env.AI_API_KEY || this.config.env.ANTHROPIC_API_KEY || this.config.env.GEMINI_API_KEY)
    return !hasReal || active === FREELLM_MODEL || active === 'free-ai'
  }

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

  listModels(chatJid?: string): ModelListing {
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
    const active = (chatJid ? this.db.getState(`${ACTIVE_MODEL_KEY}:${chatJid}`) : null) ?? this.db.getState(ACTIVE_MODEL_KEY) ?? this.defaultActive()
    return { active, models: Array.from(models) }
  }

  switchModel(name: string, chatJid?: string): string {
    const listing = this.listModels(chatJid)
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
    this.db.setState(chatJid ? `${ACTIVE_MODEL_KEY}:${chatJid}` : ACTIVE_MODEL_KEY, match)
    this.log.info({ model: match, chatJid }, 'active model switched')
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

  /** Vision candidates, best first: pinned, known vision-capable, then
   *  EVERY other configured provider/model sequentially (King) — whichever
   *  can describe the image wins. Dead/unsupported models circuit-break. */
  visionModels(chatJid?: string): string[] {
    const listing = this.listModels(chatJid)
    const pinned = this.config.env.AI_VISION_MODEL.trim()
    const all = [
      ...(pinned ? [pinned] : []),
      listing.active,
      ...this.config.env.AI_FALLBACK_MODELS,
      ...this.providerModels(),
      ...listing.models,
      FREELLM_MODEL
    ].filter((m, i, arr) => m && arr.indexOf(m) === i)
    const vision = all.filter((m) => m === pinned || isVisionModel(m))
    // freellm/free-ai is known-blind and hallucinates descriptions — never a vision candidate.
    const rest = all.filter((m) => !vision.includes(m) && m !== FREELLM_MODEL && m !== 'free-ai' && !m.startsWith('freellm'))
    return [...vision, ...rest]
  }

  activeIsVision(chatJid?: string): boolean {
    const active=this.listModels(chatJid).active
    return active===this.config.env.AI_VISION_MODEL.trim() || isVisionModel(active)
  }

  /** Auxiliary vision pass (Hermes-style): a vision model describes the
   *  image/sticker once; the description is cached and injected as text
   *  into the main model, so text-only mains + follow-ups remember it. */
  async describeImages(images: readonly ChatImage[], kind: string, caption = '', detail = false, chatJid?: string): Promise<{description:string;model:string}> {
    const models=this.visionModels(chatJid)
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
    const deadline = Date.now() + (detail ? 120_000 : 75_000)
    for(const name of models){
      if (Date.now() > deadline) break
      for(let attempt=1;attempt<=2;attempt++){
        if(this.isCircuitOpen(name) || Date.now() > deadline) break
        try{
          const res=await this.build(name, detail ? 45_000 : 25_000).chat([
            {role:'system',content:'You are a precise vision describer. Output only the description, no preamble.'},
            {role:'user',content:prompt,images}
          ],[],{maxTokens: detail ? 800 : 200})
          const description=res.text.trim()
          if(description) { this.noteSuccess(name); return {description:description.slice(0, detail ? 4000 : 1200),model:name} }
          throw new Error('empty vision description')
        }catch(err){
          lastError=err
          const msg=err instanceof Error?err.message:String(err)
          const transient=/503|429|overload|timeout|aborted|ECONNRESET|fetch failed/i.test(msg)
          this.log.warn({err,model:name,attempt},'aux vision failed')
          this.noteFailure(name, msg)
          if(!transient||attempt===2||this.isCircuitOpen(name)) break
          await new Promise(r=>setTimeout(r,1500))
        }
      }
    }
    throw new VisionUnavailableError()
  }

  /** Active first, then fallbacks, other configured providers, freellm last.
   *  Image turns route ONLY to vision-capable models; blind models would
   *  error or answer without seeing. No vision model = images stripped with
   *  an honest note so the reply admits it cannot see. */
  async chat(
    messages: readonly ChatMessage[],
    tools: readonly ToolSpec[],
    opts: { chatJid?: string } = {}
  ): Promise<ProviderResponse> {
    const listing = this.listModels(opts.chatJid)
    // Deterministic identity answer: some hosted models' hidden prompts
    // override Iris identity (claiming another product/maker).
    // Identity is ground truth, not model improvisation.
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    if (/\b(who are you|who developed you|who made you|who built you|are you (running on|part of|from) .{0,30}iris|your (developer|maker|creator))\b/i.test(lastUser) && lastUser.length < 300) {
      return {
        text: `I'm Iris — the open-source AI agent from the KING-DAVIDX/Iris project (github.com/KING-DAVIDX/Iris), built by King David / Nexus Tech, running here in this chat. The model answering is an interchangeable brain the owner can switch (currently ${listing.active}); it doesn't change who I am.`,
        toolCalls: [],
        model: listing.active
      }
    }
    const hasImages = messages.some((m) => m.images?.length)
    // Explicit local model = explicit choice: never silently fall back to a
    // hosted model answering under the local model's name (identity lie —
    // a hosted fallback once claimed its own maker). Honest error instead.
    const ordered = hasImages
      ? this.visionModels(opts.chatJid)
      : listing.active.startsWith('local:')
        ? [listing.active]
        : [
          listing.active,
          ...this.config.env.AI_FALLBACK_MODELS,
          ...this.providerModels(),
          ...(this.freellmFallbackAllowed(listing.active) ? [FREELLM_MODEL] : [])
        ].filter((m, i, arr) => m && arr.indexOf(m) === i)

    // Hard budget per provider round: stacked 120s timeouts across a long
    // fallback chain looked like Iris stalling for many minutes.
    const deadline = Date.now() + (listing.active.startsWith('local:') ? 180_000 : 90_000)
    let lastError: unknown
    for (const name of ordered.slice(0, hasImages ? 6 : 4)) {
      if (this.isCircuitOpen(name)) continue
      if (Date.now() > deadline) { this.log.warn({ model: name }, 'provider budget exhausted; stopping fallback chain'); break }
      // Vision providers (sandbase) overload with transient 503s: retry
      // with backoff before giving up / falling to honest text-only.
      const attempts = hasImages && isVisionModel(name) ? 2 : 1
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const attemptAt = Date.now()
          const budget = Math.max(5_000, deadline - attemptAt)
          const provider = this.build(name, hasImages ? Math.min(45_000, budget) : Math.min(name.startsWith('local:') ? 180_000 : 60_000, budget))
          const response = await provider.chat(messages, tools)
          this.noteSuccess(name)
          this.log.info({ model: name, ms: Date.now() - attemptAt, toolCalls: response.toolCalls.length }, 'model answered')
          return response
        } catch (err) {
          lastError = err
          const msg = err instanceof Error ? err.message : String(err)
          const transient = /503|429|overload|timeout|aborted|ECONNRESET|fetch failed/i.test(msg)
          this.noteFailure(name, msg)
          this.log.warn({ err, model: name, attempt }, 'model failed')
          if (!transient || attempt === attempts || this.isCircuitOpen(name)) break
          await new Promise((r) => setTimeout(r, 2000))
        }
      }
    }
    if (hasImages) throw new VisionUnavailableError()
    throw lastError instanceof Error
      ? lastError
      : new Error('All configured AI models failed')
  }
}
