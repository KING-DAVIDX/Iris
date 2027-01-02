import { z } from 'zod'
import { McpClient, type McpServerConfig, type McpToolResult } from '../mcp/client'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z.enum(['list_servers', 'list_tools', 'call']).describe('MCP operation'),
  server: z.string().max(100).optional().describe('Configured MCP server name (list_tools/call)'),
  tool: z.string().max(200).optional().describe('Tool name on that server (call)'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('Tool arguments object (call)')
})

export type McpTool = IrisTool<typeof inputSchema> & { close(): Promise<void> }

const MAX_OUTPUT = 8_000
const MAX_SCHEMA = 600

/**
 * Bridge to configured MCP servers. Clients connect lazily and are cached.
 * Every call asks the owner to confirm, unless the server name is in
 * `trusted` — MCP tools can write/delete/exec, so default is ask.
 */
export function createMcpTool(
  servers: readonly McpServerConfig[],
  trusted: readonly string[] = []
): McpTool {
  const byName = new Map(servers.map((s) => [s.name, s]))
  const trustedSet = new Set(trusted)
  const clients = new Map<string, McpClient>()

  function clientFor(name: string): McpClient | null {
    const config = byName.get(name)
    if (!config) return null
    let client = clients.get(name)
    if (!client) {
      client = new McpClient(config)
      clients.set(name, client)
    }
    return client
  }

  return {
    name: 'mcp',
    description:
      'Use configured MCP (Model Context Protocol) servers. list_servers shows what is configured, list_tools shows a server\'s tools, call runs one tool (owner confirms unless the server is trusted).',
    ownerOnly: true,
    permission: 'mcp',
    schema: inputSchema,
    async close(): Promise<void> {
      const all = [...clients.values()]
      clients.clear()
      await Promise.allSettled(all.map((c) => c.close()))
    },
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) return 'Denied: mcp is owner-only.'
      if (input.action === 'list_servers') {
        if (!servers.length) return 'No MCP servers configured.'
        return servers
          .map((s) => `- ${s.name} (${s.url ? `http ${s.url}` : `stdio ${s.command}`})${trustedSet.has(s.name) ? ' [trusted]' : ''}`)
          .join('\n')
      }
      if (!input.server) return 'server is required. Use mcp list_servers first.'
      const client = clientFor(input.server)
      if (!client) {
        return `MCP server "${input.server}" not configured. Configured: ${[...byName.keys()].join(', ') || 'none'}.`
      }
      try {
        if (input.action === 'list_tools') {
          const tools = await client.listTools()
          audit(ctx, 'list_tools', input.server, true)
          if (!tools.length) return `Server "${input.server}" exposes no tools.`
          return tools.map((t) => {
            const schema = t.inputSchema ? ` args: ${truncate(JSON.stringify(t.inputSchema), MAX_SCHEMA)}` : ''
            return `- ${t.name}${t.description ? `: ${t.description}` : ''}${schema}`
          }).join('\n')
        }
        // call
        if (!input.tool) return 'tool is required for call. Use mcp list_tools first.'
        if (!trustedSet.has(input.server)) {
          const argsPreview = truncate(JSON.stringify(input.arguments ?? {}), 500)
          const ok = await ctx.confirm(
            `⚠️ MCP call \`${input.tool}\` on server \`${input.server}\` with arguments ${argsPreview}?`
          )
          if (!ok) {
            audit(ctx, 'call', `${input.server}/${input.tool}`, false)
            return 'Cancelled: owner did not confirm MCP call.'
          }
        }
        const result = await client.callTool(input.tool, input.arguments ?? {})
        audit(ctx, 'call', `${input.server}/${input.tool}`, true)
        return formatResult(result)
      } catch (err) {
        audit(ctx, input.action, input.server, false)
        return `MCP error (${input.server}): ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
}

function formatResult(result: McpToolResult): string {
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item === 'object' && item !== null) {
        const rec = item as Record<string, unknown>
        if (rec.type === 'text' && typeof rec.text === 'string') parts.push(rec.text)
        else if (rec.type === 'image' || rec.type === 'audio') parts.push(`[${String(rec.type)} content omitted]`)
        else if (rec.type === 'resource') parts.push(truncate(JSON.stringify(rec.resource ?? rec), 1_000))
        else parts.push(truncate(JSON.stringify(rec), 1_000))
      } else {
        parts.push(String(item))
      }
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }
  if (!parts.length) parts.push(truncate(JSON.stringify(result), MAX_OUTPUT))
  const text = truncate(parts.join('\n'), MAX_OUTPUT)
  return result.isError ? `MCP tool reported an error:\n${text}` : text
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…[truncated ${s.length - max} chars]` : s
}

function audit(ctx: ToolContext, action: string, target: string, allowed: boolean): void {
  // Arguments are deliberately not audited: they may carry secrets.
  ctx.audit.record({ actor: ctx.actor, kind: 'tool', action: `mcp_${action}`, target, allowed, detail: {} })
}
