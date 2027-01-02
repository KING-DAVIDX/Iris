import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import type { WaClient } from 'zapo-js'
import type { ToolContext } from '../types'

export function wa(ctx: ToolContext): WaClient {
  return ctx.raw as WaClient
}

/** Require an explicit in-chat confirmation before destructive/externally visible changes. */
export async function requireConfirm(ctx: ToolContext, description: string): Promise<string | null> {
  if (!(await ctx.confirm(description))) return 'Cancelled by owner.'
  return null
}

const SENSITIVE = /(^|[\\/])(\.env(\..*)?|iris\.db(-wal|-shm)?|auth|credentials?|secrets?|\.ssh|id_rsa[^\\/]*|[^\\/]*\.(pem|key|p12))([\\/]|$)|token|password|passwd/i

/** Paths that must never be sent/read without an explicit owner confirm. */
export function isSensitivePath(p: string): boolean {
  return SENSITIVE.test(p) || basename(p).startsWith('.env')
}

/** Resolve a local file strictly inside an allowed root (symlink-safe). */
export function safeLocalPath(roots: readonly string[], p: string): string {
  const resolvedRoots = roots.map((r) => resolve(r))
  const full = isAbsolute(p) ? resolve(p) : resolve(resolvedRoots[0] ?? '.', p)
  const real = existsSync(full) ? realpathSync(full) : full
  const realRoots = resolvedRoots.map((r) => (existsSync(r) ? realpathSync(r) : r))
  if (!realRoots.some((r) => real === r || real.startsWith(r + sep))) {
    throw new Error(`Path outside allowed dirs (${resolvedRoots.join(', ')}): ${p}`)
  }
  return full
}

/** Read a local file inside allowed roots, size-capped. Sensitive paths
 *  (env/db/auth/keys) additionally require owner confirmation. */
export async function readSafeLocalFile(
  roots: readonly string[],
  p: string,
  maxBytes: number,
  ctx: ToolContext,
  purpose: string
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const full = safeLocalPath(roots, p)
  if (isSensitivePath(full)) {
    const denied = await requireConfirm(
      ctx,
      `⚠️ Sensitive file: ${purpose} would read \`${full}\`. This can expose secrets. Continue?`
    )
    if (denied) throw new Error(denied)
  }
  const size = statSync(full).size
  if (size > maxBytes) throw new Error(`File too large (${size}B > ${maxBytes}B cap): ${p}`)
  return { bytes: new Uint8Array(readFileSync(full)), fileName: basename(full) }
}
