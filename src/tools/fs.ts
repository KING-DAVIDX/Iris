import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { IrisConfig } from '../config'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z.enum(['read', 'write', 'edit', 'list', 'delete', 'mkdir']).describe('Filesystem operation'),
  path: z.string().min(1).max(1000).describe('Path, relative to workspace or absolute inside an allowed dir'),
  content: z.string().max(100_000).optional().describe('Content for write'),
  oldText: z.string().max(20_000).optional().describe('Exact text to replace (edit, must occur once)'),
  newText: z.string().max(20_000).optional().describe('Replacement text (edit)')
})

const MAX_READ = 20_000
const SENSITIVE_PATH = /(^|[\\/])(\.env(\..*)?|iris\.db(-wal|-shm)?|auth|credentials?|secrets?|\.ssh)([\\/]|$)|\.(pem|key|p12)$|token|password/i
export function isSensitiveFsPath(p: string): boolean { return SENSITIVE_PATH.test(p) }

/** Resolve path inside an allowed root, guarding traversal + symlinks. Null = denied. */
export function resolveAllowedPath(
  roots: readonly string[],
  workspaceDir: string,
  input: string
): string | null {
  const candidate = isAbsolute(input) ? resolve(input) : resolve(workspaceDir, input)
  for (const root of roots) {
    const rootReal = existsSync(root) ? realpathSync(root) : resolve(root)
    // For existing paths check the real path; for new files check the parent.
    const probe = existsSync(candidate) ? realpathSync(candidate) : join(realParent(candidate), candidate.split(sep).pop() ?? '')
    if (probe === rootReal || probe.startsWith(rootReal + sep)) return candidate
  }
  return null
}

function realParent(p: string): string {
  let dir = dirname(p)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return existsSync(dir) ? realpathSync(dir) : dir
}

export function createFsTool(config: IrisConfig): IrisTool<typeof inputSchema> {
  mkdirSync(config.workspaceDir, { recursive: true })
  const roots = [config.workspaceDir, ...config.fsAllowedDirs]
  return {
    name: 'fs',
    description:
      'Read, write, edit, list, delete files inside the Iris workspace (plus IRIS_FS_ALLOWED_DIRS). Paths outside are denied. Overwrite/delete ask owner to confirm.',
    ownerOnly: true,
    permission: 'fs',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) return 'Denied: fs is owner-only.'
      const path = resolveAllowedPath(roots, config.workspaceDir, input.path)
      if (!path) {
        audit(ctx, input.action, input.path, false)
        return `Denied: "${input.path}" is outside allowed directories (${roots.join(', ')}).`
      }
      if (isSensitiveFsPath(path)) {
        const ok = await ctx.confirm(`⚠️ Sensitive path: ${input.action} \`${input.path}\` can expose secrets. Continue?`)
        if (!ok) { audit(ctx, input.action, path, false); return 'Cancelled: owner did not confirm sensitive path.' }
      }
      audit(ctx, input.action, path, true)
      switch (input.action) {
        case 'list': {
          if (!existsSync(path)) return `Not found: ${input.path}`
          if (!statSync(path).isDirectory()) return `Not a directory: ${input.path}`
          const entries = readdirSync(path, { withFileTypes: true }).slice(0, 200)
          if (!entries.length) return '(empty directory)'
          return entries
            .map((e) => `${e.isDirectory() ? '📁' : '📄'} ${e.name}${e.isFile() ? ` (${statSync(join(path, e.name)).size}B)` : ''}`)
            .join('\n')
        }
        case 'read': {
          if (!existsSync(path)) return `Not found: ${input.path}`
          if (statSync(path).isDirectory()) return `Is a directory, use list: ${input.path}`
          const text = readFileSync(path, 'utf8')
          return text.length > MAX_READ
            ? `${text.slice(0, MAX_READ)}\n…[truncated ${text.length - MAX_READ} chars]`
            : text || '(empty file)'
        }
        case 'write': {
          if (input.content === undefined) return 'Nothing to write: content is required.'
          if (existsSync(path)) {
            const ok = await ctx.confirm(`⚠️ Overwrite existing file \`${input.path}\` (${statSync(path).size}B)?`)
            if (!ok) return 'Cancelled: owner did not confirm overwrite.'
          }
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, input.content)
          return `✅ Wrote ${Buffer.byteLength(input.content)}B to ${input.path}.`
        }
        case 'edit': {
          if (!existsSync(path)) return `Not found: ${input.path}`
          if (!input.oldText || input.newText === undefined) return 'edit needs oldText and newText.'
          const text = readFileSync(path, 'utf8')
          const count = text.split(input.oldText).length - 1
          if (count === 0) return 'oldText not found in file.'
          if (count > 1) return `oldText occurs ${count} times; make it unique.`
          writeFileSync(path, text.replace(input.oldText, input.newText))
          return `✅ Edited ${input.path}.`
        }
        case 'mkdir': {
          mkdirSync(path, { recursive: true })
          return `✅ Directory ready: ${input.path}`
        }
        case 'delete': {
          if (!existsSync(path)) return `Not found: ${input.path}`
          const ok = await ctx.confirm(`⚠️ Delete \`${input.path}\`${statSync(path).isDirectory() ? ' and everything inside it' : ''}?`)
          if (!ok) return 'Cancelled: owner did not confirm delete.'
          rmSync(path, { recursive: true, force: true })
          return `🗑️ Deleted ${input.path}.`
        }
      }
    }
  }
}

function audit(ctx: ToolContext, action: string, target: string, allowed: boolean): void {
  ctx.audit.record({ actor: ctx.actor, kind: 'tool', action: `fs_${action}`, target, allowed, detail: {} })
}
