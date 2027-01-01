import type { IrisDb } from '../db'
import type { ProviderManager } from '../providers/manager'

export interface CommandContext {
  readonly chatJid: string
  readonly actor: string
  readonly db: IrisDb
  readonly providers: ProviderManager
  readonly skills: readonly string[]
  readonly confirm: (description: string) => Promise<boolean>
  readonly logout: () => Promise<void>
  readonly stop: () => void
  readonly isOwner: boolean
}

const HELP = [
  'Iris commands:',
  '/new — reset this chat session',
  '/model [name] — list or switch models',
  '/status — runtime status',
  '/skills — list available skills',
  '/memory [query] — search long-term memory',
  '/stop — shut down Iris (owner only)',
  '/logout — unpair and wipe session (owner only, requires confirmation)',
  '/help — show this list',
  'Anything else is sent to the AI agent.'
].join('\n')

export async function handleCommand(
  text: string,
  ctx: CommandContext
): Promise<string | null> {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const [rawCmd, ...rest] = trimmed.split(/\s+/)
  const cmd = (rawCmd ?? '').toLowerCase()
  const restText = rest.join(' ').trim()

  switch (cmd) {
    case '/help':
      return HELP
    case '/new':
      ctx.db.resetSession(ctx.chatJid)
      return 'Session cleared. Starting fresh.'
    case '/model': {
      if (!restText) {
        const listing = ctx.providers.listModels()
        return `Active model: ${listing.active}\nAvailable: ${listing.models.join(', ')}\nSwitch with: /model <name>`
      }
      try {
        const active = ctx.providers.switchModel(restText)
        return `Switched to ${active}.`
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    }
    case '/status': {
      const counts = ctx.db.counts()
      const listing = ctx.providers.listModels()
      return [
        'Iris status: online',
        `Model: ${listing.active}`,
        `Sessions: ${counts.sessions}`,
        `Memories: ${counts.memories}`,
        `Skills: ${ctx.skills.length}`,
        `Uptime: ${Math.floor(process.uptime())}s`,
        `RSS: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`
      ].join('\n')
    }
    case '/skills':
      return ctx.skills.length
        ? `Available skills: ${ctx.skills.join(', ')}`
        : 'No skills installed.'
    case '/memory': {
      if (!restText) return 'Usage: /memory <query>'
      const rows = ctx.db.recallMemory(restText, 10)
      return rows.length
        ? rows.map((r) => `#${r.id}: ${r.text}`).join('\n')
        : 'No matching memories.'
    }
    case '/stop':
      if (!ctx.isOwner) return 'Denied: owner only.'
      if (!(await ctx.confirm('Shut down Iris?'))) return 'Cancelled.'
      ctx.stop()
      return 'Shutting down Iris.'
    case '/logout':
      if (!ctx.isOwner) return 'Denied: owner only.'
      if (!(await ctx.confirm('Unpair this device and wipe all Iris data?'))) {
        return 'Cancelled.'
      }
      await ctx.logout()
      return 'Logged out and wiped local session.'
    default:
      return `Unknown command "${cmd}". Type /help for available commands.`
  }
}
