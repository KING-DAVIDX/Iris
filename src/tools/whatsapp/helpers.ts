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
