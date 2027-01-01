import type { IrisDb } from '../db'
import type { ProviderManager } from '../providers/manager'
import { welcomeMessage } from './welcome'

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
  '🌿 *Iris commands*',
  '✅ /new — fresh session',
  '🤖 /model [name] — list or switch models',
  '🟢 /status — runtime status',
  '🧩 /skills — available skills',
  '🧠 /memory <query> — search long-term memory',
  '👋 /welcome — welcome guide',
  '🛑 /stop — shut down Iris (owner only)',
  '🔓 /logout — unpair + wipe (owner only)',
  '❓ /help — this list',
  '',
  '💬 Anything else goes to the AI agent.'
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
    case '/welcome':
      return welcomeMessage(ctx.providers.listModels().active)
    case '/new':
      ctx.db.resetSession(ctx.chatJid)
      return '✅ *New session started.*\nFresh context — what shall we do?'
    case '/model': {
      if (!restText) {
        const listing = ctx.providers.listModels()
        return `🤖 *Model*\nActive: *${listing.active}*\nAvailable: ${listing.models.join(', ')}\nSwitch: /model <name>`
      }
      try {
        const active = ctx.providers.switchModel(restText)
        return `✅ 🤖 Switched to *${active}*.`
      } catch (err) {
        return `⚠️ ${err instanceof Error ? err.message : String(err)}`
      }
    }
    case '/status': {
      const counts = ctx.db.counts()
      const listing = ctx.providers.listModels()
      return [
        '🟢 *Iris online*',
        `🤖 Model: ${listing.active}`,
        `💬 Sessions: ${counts.sessions}`,
        `🧠 Memories: ${counts.memories}`,
        `🧩 Skills: ${ctx.skills.length}`,
        `⏱️ Uptime: ${Math.floor(process.uptime())}s`,
        `📦 RAM: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`
      ].join('\n')
    }
    case '/skills':
      return ctx.skills.length
        ? `🧩 *Skills:* ${ctx.skills.join(', ')}`
        : '🧩 No skills installed yet.'
    case '/memory': {
      if (!restText) return '🧠 Usage: /memory <query>'
      const rows = ctx.db.recallMemory(restText, 10)
      return rows.length
        ? ['🧠 *Memories:*', ...rows.map((r) => `• #${r.id}: ${r.text}`)].join('\n')
        : '🧠 No matching memories.'
    }
    case '/stop':
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!(await ctx.confirm('🛑 Shut down Iris?'))) return '↩️ Cancelled.'
      ctx.stop()
      return '🛑 Shutting down Iris. Bye for now 👋'
    case '/logout':
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!(await ctx.confirm('🔓 Unpair this device and wipe all Iris data?'))) {
        return '↩️ Cancelled.'
      }
      await ctx.logout()
      return '✅ 🔓 Logged out and wiped local session.'
    default:
      return `❓ Unknown command "${cmd}". Type /help for commands.`
  }
}
