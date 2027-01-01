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
