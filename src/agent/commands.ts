import type { IrisDb } from '../db'
import type { ProviderManager } from '../providers/manager'
import { welcomeMessage } from './welcome'
import { nextCronRun } from '../ops/cron'
import type { SkillInfo } from '../skills/loader'

export interface CommandContext {
  readonly chatJid: string
  readonly actor: string
  readonly db: IrisDb
  readonly providers: ProviderManager
  readonly skills: readonly (string | SkillInfo)[]
  readonly confirm: (description: string, force?: boolean) => Promise<boolean>
  readonly yoloKey?: string
  readonly logout: () => Promise<void>
  readonly stop: () => void
  readonly isOwner: boolean
}

const HELP = [
  '🌿 *Iris commands*',
  '✅ /new — fresh session (this chat)',
  '🧹 /clearall — clear ALL chat sessions (owner only)',
  '🤖 /model [name] — list or switch models',
  '🟢 /status — runtime status',
  '🧩 /skills — available skills',
  '⏰ /schedule — cron jobs: list | add <cron> | <prompt> | delete <id>',
  '🧠 /memory <query> — search long-term memory',
  '🔎 /search <query> — search memory + past sessions (FTS)',
  '🔗 /link — owner code to link Telegram/Discord identity',
  '👋 /welcome — welcome guide',
  '⚡ /yolo — no-permission mode (owner only), /yolo off to disable',
  '🛑 /stop — shut down Iris (owner only)',
  '🔓 /logout — unpair + wipe (owner only)',
  '❓ /help — this list',
  '',
  '💬 Anything else goes to the AI agent.'
].join('\n')

export function yoloStateKey(ctx: Pick<CommandContext, 'actor' | 'yoloKey'>): string {
  return `yolo_mode:${ctx.yoloKey ?? ctx.actor}`
}
export function isYoloOn(db: IrisDb, key: string): boolean {
  return db.getState(`yolo_mode:${key}`) === 'on'
}
export const YOLO_EXPLAIN = [
  '⚡ *YOLO mode*',
  'No permission asks: exec commands, file overwrite/delete, and WhatsApp changes (channel/status/group/profile/media) run direct — even destructive ones.',
  '⚠️ Risk: a mistaken or manipulated instruction can delete files, run harmful commands, or post/send without you seeing it first. Audit log still records everything.',
  '/stop, /logout and turning YOLO on always still ask. Disable anytime: /yolo off',
  'Are you ready to enable YOLO?'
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
      return welcomeMessage(ctx.providers.listModels(ctx.chatJid).active)
    case '/new':
      ctx.db.resetSession(ctx.chatJid)
      return '✅ *New session started.*\nFresh context for this chat — what shall we do?'
    case '/clearall': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      const before = ctx.db.counts().sessions
      if (!(await ctx.confirm(`🧹 Clear ALL ${before} chat session(s)? Long-term memory and schedules stay.`, true))) {
        return '↩️ Cancelled — sessions kept.'
      }
      const cleared = ctx.db.clearAllSessions()
      return `🧹 ✅ *Cleared ${cleared} session(s).* Every chat starts fresh; memory kept.`
    }
    case '/model': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!restText) {
        const listing = ctx.providers.listModels(ctx.chatJid)
        return `🤖 *Model* (this chat)\nActive: *${listing.active}*\nAvailable: ${listing.models.join(', ')}\nSwitch: /model <name>`
      }
      try {
        const active = ctx.providers.switchModel(restText, ctx.chatJid)
        return `✅ 🤖 Switched to *${active}*.`
      } catch (err) {
        return `⚠️ ${err instanceof Error ? err.message : String(err)}`
      }
    }
    case '/status': {
      const counts = ctx.db.counts()
      const listing = ctx.providers.listModels(ctx.chatJid)
      return [
        '🟢 *Iris online*',
        `🤖 Model (this chat): ${listing.active}`,
        `💬 Sessions: ${counts.sessions}`,
        `🧠 Memories: ${counts.memories}`,
        `🧩 Skills: ${ctx.skills.length}`,
        `⏱️ Uptime: ${Math.floor(process.uptime())}s`,
        `📦 RAM: ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
        `⚡ YOLO: ${isYoloOn(ctx.db, ctx.yoloKey ?? ctx.actor) ? 'on' : 'off'}`
      ].join('\n')
    }
    case '/skills':
      return ctx.skills.length
        ? ['🧩 *Skills:*', ...ctx.skills.map((s) => typeof s === 'string' ? `• ${s}` : `• *${s.name}* — ${s.description}`)].join('\n')
        : '🧩 No skills installed yet. Add skills/<name>/SKILL.md.'
    case '/schedule': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      const [sub, ...args] = restText.split(/\s+/)
      if (!sub || sub === 'list') {
        const rows = ctx.db.listSchedules()
        return rows.length
          ? ['⏰ *Scheduled jobs:*', ...rows.map((r) => `${r.enabled ? '🟢' : '⚪'} ${r.id} \`${r.cron}\` next ${r.enabled ? nextCronRun(r.cron).toLocaleString() : '-'} — ${r.prompt}`)].join('\n')
          : '⏰ No scheduled jobs. Add: /schedule add 0 9 * * * | Morning briefing'
      }
      if (sub === 'delete' && args[0]) return ctx.db.deleteSchedule(args[0]) ? `✅ Deleted ${args[0]}.` : '⚠️ Job not found.'
      if (sub === 'add') {
        const raw = restText.slice(3).trim(); const [cronPart, ...promptParts] = raw.split('|')
        const cron = (cronPart ?? '').trim(); const prompt = promptParts.join('|').trim()
        if (!cron || !prompt) return '⏰ Usage: /schedule add <cron> | <prompt>  e.g. /schedule add 0 9 * * * | Morning briefing'
        try {
          const next = nextCronRun(cron); const id = `job-${Date.now().toString(36)}`
          ctx.db.upsertSchedule({ id, chatJid: ctx.chatJid, cron, prompt, createdAtMs: Date.now(), enabled: true, actor: ctx.actor })
          return `✅ Scheduled ${id} \`${cron}\`, next ${next.toLocaleString()}.`
        } catch (err) { return `⚠️ ${err instanceof Error ? err.message : String(err)}` }
      }
      return '⏰ Usage: /schedule [list | add <cron> | <prompt> | delete <id>]'
    }
    case '/memory': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!restText) return '🧠 Usage: /memory <query>'
      const rows = ctx.db.recallMemory(restText, 10)
      return rows.length
        ? ['🧠 *Memories:*', ...rows.map((r) => `• #${r.id}: ${r.text}`)].join('\n')
        : '🧠 No matching memories.'
    }
    case '/search': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!restText) return '🔎 Usage: /search <query>'
      const mem=ctx.db.searchMemoryFts(restText,5); const ses=ctx.db.searchSessions(restText,5)
      const lines=['🔎 *Search:* '+restText]
      for(const r of mem) lines.push(`🧠 #${r.id}: ${r.text}`)
      for(const r of ses) lines.push(`💬 ${r.chatJid} (${r.role}): ${r.snippet}`)
      return lines.length>1?lines.join('\n'):'🔎 No matches.'
    }
    case '/link': {
      // Handled by runtime when channel context present; owner code gen here.
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      const code=Math.random().toString(36).slice(2,8).toUpperCase()
      ctx.db.setState('link_code', JSON.stringify({code,expiresAtMs:Date.now()+10*60_000}))
      return `🔗 Link code: *${code}* (10 min)\nOn Telegram/Discord send: /link ${code}`
    }
    case '/yolo': {
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      const key = ctx.yoloKey ?? ctx.actor
      if (restText.toLowerCase() === 'off') {
        ctx.db.setState(yoloStateKey(ctx), 'off')
        return '⚡ YOLO off — permission asks are back.'
      }
      if (restText) return '⚡ Usage: /yolo to enable, /yolo off to disable.'
      if (isYoloOn(ctx.db, key)) return '⚡ YOLO already on. /yolo off to disable.'
      if (!(await ctx.confirm(YOLO_EXPLAIN, true))) return '↩️ YOLO not enabled.'
      ctx.db.setState(yoloStateKey(ctx), 'on')
      return '⚡ *YOLO on* — no permission asks. /yolo off anytime.'
    }
    case '/stop':
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!(await ctx.confirm('🛑 Shut down Iris?', true))) return '↩️ Cancelled.'
      ctx.stop()
      return '🛑 Shutting down Iris. Bye for now 👋'
    case '/logout':
      if (!ctx.isOwner) return '🔒 Denied: owner only.'
      if (!(await ctx.confirm('🔓 Unpair this device and wipe all Iris data?', true))) {
        return '↩️ Cancelled.'
      }
      await ctx.logout()
      return '✅ 🔓 Logged out and wiped local session.'
    default:
      return `❓ Unknown command ${cmd} — try /help`
  }
}
