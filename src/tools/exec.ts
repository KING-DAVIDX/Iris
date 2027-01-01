import { existsSync, mkdirSync } from 'node:fs'
import { z } from 'zod'
import type { IrisConfig } from '../config'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  command: z.string().min(1).max(4000).describe('Shell command to run (sh -c)'),
  cwd: z.string().max(500).optional().describe('Working directory (default: Iris workspace)'),
  timeoutMs: z.number().int().min(1000).max(120_000).optional().describe('Timeout ms (default 30000, max 120000)')
})

const DESTRUCTIVE: readonly RegExp[] = [
  /\brm\b/, /\brmdir\b/, /\bmv\b/, /\bdd\b/, /\bmkfs/, /\bsudo\b/,
  /\bshutdown\b/, /\breboot\b/, /\bpoweroff\b/, /\bhalt\b/,
  /\bkill(all)?\b/, /\bpkill\b/, /\bchmod\b/, /\bchown\b/, /\btruncate\b/,
  /\bgit\s+(push|reset\s+--hard|clean)\b/, /\bpm2\s+(stop|delete|restart|kill)\b/,
  /\bsystemctl\s+(stop|restart|disable)\b/, /\bapt(-get)?\s+(remove|purge)\b/,
  /\b(curl|wget)\b[^|]*\|\s*(sh|bash)\b/, /:\(\)\s*\{/, />\s*\/(etc|usr|bin|sbin|boot)\b/,
  /\bDROP\s+(TABLE|DATABASE)\b/i, /\bDELETE\s+FROM\b/i
]

export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE.some((re) => re.test(command))
}

export function isApprovedCommand(command: string, approved: readonly string[]): boolean {
  const cmd = command.trim()
  // Chained/piped commands are never auto-approved.
  if (/[;&|`$]|\$\(/.test(cmd)) return false
  return approved.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `))
}

const MAX_OUTPUT = 8000

export function createExecTool(config: IrisConfig): IrisTool<typeof inputSchema> {
  return {
    name: 'exec',
    description:
      'Run a shell command on the host. Owner-only. Destructive or non-allowlisted commands ask the owner to confirm in chat first. Output is capped.',
    permission: 'exec',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) {
        audit(ctx, input.command, false, 'not_owner')
        return 'Denied: exec is owner-only.'
      }
      const destructive = isDestructiveCommand(input.command)
      const approved = isApprovedCommand(input.command, config.execApproved)
      if (destructive || !approved) {
        const why = destructive ? '⚠️ Destructive command' : '⚠️ Command not on the approved list'
        const ok = await ctx.confirm(`${why}:\n\`${input.command.slice(0, 500)}\``)
        if (!ok) {
          audit(ctx, input.command, false, 'confirm_denied')
          return 'Cancelled: owner did not confirm.'
        }
      }
      const timeoutMs = input.timeoutMs ?? 30_000
      const cwd = input.cwd ?? config.workspaceDir
      if (!input.cwd) mkdirSync(cwd, { recursive: true })
      if (!existsSync(cwd)) return `Working directory not found: ${cwd}`
      const started = Date.now()
      const proc = Bun.spawn(['setsid', 'sh', '-c', input.command], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env }
      })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        try { process.kill(-proc.pid, 'SIGKILL') } catch { proc.kill() }
      }, timeoutMs)
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
      ]).finally(() => clearTimeout(timer))
      const ms = Date.now() - started
      audit(ctx, input.command, true, timedOut ? 'timeout' : `exit_${exitCode}`)
      const cap = (s: string) =>
        s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n…[truncated ${s.length - MAX_OUTPUT} chars]` : s
      const parts = [
        timedOut ? `⏱️ Timed out after ${timeoutMs}ms (killed).` : `Exit ${exitCode} in ${ms}ms.`
      ]
      if (stdout.trim()) parts.push(`stdout:\n${cap(stdout.trimEnd())}`)
      if (stderr.trim()) parts.push(`stderr:\n${cap(stderr.trimEnd())}`)
      if (!stdout.trim() && !stderr.trim()) parts.push('(no output)')
      return parts.join('\n')
    }
  }
}

function audit(ctx: ToolContext, command: string, allowed: boolean, detail: string): void {
  ctx.audit.record({
    actor: ctx.actor,
    kind: 'tool',
    action: 'exec',
    target: ctx.chatJid,
    allowed,
    detail: { command: command.slice(0, 500), result: detail }
  })
}
