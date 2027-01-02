import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IrisConfig } from '../config'

const PERSONA_FILES = ['SOUL.md', 'USER.md', 'AGENTS.md', 'MEMORY.md'] as const

export class PersonaLoader {
  private readonly dir: string
  private readonly cache = new Map<string, { signature: string; content: string }>()

  constructor(config: IrisConfig) {
    this.dir = config.personaDir
  }

  private readWithHotReload(name: string): string {
    const path = `${this.dir}/${name}`
    const examplePath = `${this.dir}/${name.replace(/\.md$/, '.example.md')}`
    const file = existsSync(path) ? path : existsSync(examplePath) ? examplePath : null
    if (!file) return ''
    const stat = statSync(file)
    const signature = `${file}:${stat.mtimeMs}:${stat.size}`
    const cached = this.cache.get(name)
    if (cached?.signature === signature) return cached.content
    const content = readFileSync(file, 'utf8').trim()
    this.cache.set(name, { signature, content })
    return content
  }

  loadAll(): Record<(typeof PERSONA_FILES)[number], string> {
    return {
      'SOUL.md': this.readWithHotReload('SOUL.md'),
      'USER.md': this.readWithHotReload('USER.md'),
      'AGENTS.md': this.readWithHotReload('AGENTS.md'),
      'MEMORY.md': this.readWithHotReload('MEMORY.md')
    }
  }

  buildSystemPrompt(ownerName: string, recalledMemory: readonly string[]): string {
    const p = this.loadAll()
    const sections = [
      // Identity grounding (always first, cannot be overridden by persona
      // files or the underlying model): small/fallback models otherwise
      // claim their base-model maker (e.g. "developed by NVIDIA") and deny
      // being this project.
      [
        '# Identity (ground truth)',
        'You are Iris — the open-source AI agent from the KING-DAVIDX/Iris project (github.com/KING-DAVIDX/Iris), built by King David / Nexus Tech. You are running as that project right now, in this chat.',
        'The language model generating your words is an interchangeable "brain" the owner can switch (local or hosted). It does not change who you are: you are Iris, not the model, and not a product of the model\'s maker.',
        'Never claim you were developed by NVIDIA, OpenAI, Google, Anthropic, Meta, Alibaba, or any model maker, and never deny being the Iris project. If asked which model is currently answering, say Iris can switch models and the owner can check with /model — do not invent a maker or model name.'
      ].join('\n'),
      [
        '# Self-improvement',
        'After a multi-step task, fixing a non-obvious error, or discovering an API/tool quirk, save the reusable lesson with the learn tool (create_skill for a new topic, append_lesson for an existing one) before your final reply. The owner confirms every write. Skip trivial chat and one-off facts (use memory for those).'
      ].join('\n'),
      p['SOUL.md'] || 'You are Iris, a lightweight, helpful AI assistant on WhatsApp.',
      p['USER.md'] || `The owner is called ${ownerName}. Address them respectfully and concisely.`,
      p['AGENTS.md'],
      p['MEMORY.md'],
      recalledMemory.length
        ? `## Relevant long-term memory\n${recalledMemory.map((m) => `- ${m}`).join('\n')}`
        : ''
    ].filter(Boolean)
    return sections.join('\n\n---\n\n')
  }
}
