import { existsSync, mkdirSync } from 'node:fs'
import { z } from 'zod'
import type { IrisConfig } from '../config'
import type { IrisTool, ToolContext } from './types'
import { resolveAllowedPath } from './fs'

const inputSchema = z.object({
  command: z.string().min(1).max(4000).describe('Shell command to run (sh -c)'),
  cwd: z.string().max(500).optional().describe('Working directory inside the Iris workspace (default: workspace root)'),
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
  // Chained/piped/redirected/multi-line commands are never auto-approved.
  if (/[;&|`$<>\n\r]|\$\(/.test(cmd)) return false
  return approved.some((prefix) => cmd === prefix || cmd.startsWith(`${prefix} `))
}

const MAX_OUTPUT = 8000

/** Commands that would read secrets or dump the environment. They always
 *  ask first (even `cat`, which is otherwise approved) — YOLO still applies. */
const SENSITIVE_COMMAND: readonly RegExp[] = [
  /\.env\b/, /iris\.db\b/, /(^|[\s/])auth([\s/]|$)/, /credentials?/i,
  /\.ssh\b/, /id_rsa/, /\.(pem|key|p12)\b/, /\/proc\/[^\s]*\/environ/,
  /(^|[;&|]\s*)(env|printenv|set|export\s+-p)(\s|$|;)/, /DELEGATE_TOKEN|API_KEY|_TOKEN\b|_SECRET\b/i
]
export function isSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND.some((re) => re.test(command))
}

/** Environment for spawned commands: a small allowlist only. Provider keys,
 *  delegate token, owner identity and every other secret stay out, so
 *  `env`/`printenv`/a stray script cannot leak them. */
const EXEC_ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'TMPDIR', 'SHELL'] as const
export function sanitizedExecEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of EXEC_ENV_ALLOW) {
    const value = env[key]
    if (value) out[key] = value
  }
  return out
}

export function createExecTool(config: IrisConfig): IrisTool<typeof inputSchema> {
  return {
    name: 'exec',
    description:
      'Run a shell command on the host. Owner-only, cwd locked to workspace, secrets stripped from env. Destructive, secret-touching or non-allowlisted commands ask the owner to confirm first. Output is capped.',
    ownerOnly: true,
    permission: 'exec',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) {
        audit(ctx, input.command, false, 'not_owner')
        return 'Denied: exec is owner-only.'
      }
      const destructive = isDestructiveCommand(input.command)
      const sensitive = isSensitiveCommand(input.command)
      const approved = isApprovedCommand(input.command, config.execApproved)
      if (destructive || sensitive || !approved) {
        const why = destructive
          ? '⚠️ Destructive command'
          : sensitive
            ? '⚠️ Command touches secrets/env'
            : '⚠️ Command not on the approved list'
        const ok = await ctx.confirm(`${why}:\n\`${input.command.slice(0, 500)}\``)
        if (!ok) {
          audit(ctx, input.command, false, 'confirm_denied')
          return 'Cancelled: owner did not confirm.'
        }
      }
      const timeoutMs = input.timeoutMs ?? 30_000
      // cwd is locked to the workspace (+ IRIS_FS_ALLOWED_DIRS): a command
      // cannot start life inside the data/auth/secret dirs.
      const roots = [config.workspaceDir, ...config.fsAllowedDirs]
      const cwd = input.cwd
        ? resolveAllowedPath(roots, config.workspaceDir, input.cwd)
        : config.workspaceDir
      if (!cwd) {
        audit(ctx, input.command, false, 'cwd_outside_workspace')
        return `Denied: cwd "${input.cwd}" is outside the workspace (${roots.join(', ')}).`
      }
      if (!input.cwd) mkdirSync(cwd, { recursive: true })
      if (!existsSync(cwd)) return `Working directory not found: ${cwd}`
      const started = Date.now()
      const proc = Bun.spawn(['setsid', 'sh', '-c', input.command], {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        env: sanitizedExecEnv()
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
