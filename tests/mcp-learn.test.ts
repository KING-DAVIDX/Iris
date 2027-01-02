import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpClient, parseMcpServers, parseSseMessages } from '../src/mcp/client'
import { createLearnTool, slugifySkillName } from '../src/tools/learn'
import { createMcpTool } from '../src/tools/mcp'
import type { ToolContext } from '../src/tools/types'

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    actor: '15550000000@s.whatsapp.net',
    isOwner: true,
    chatJid: '15550000000@s.whatsapp.net',
    audit: { record: () => {} },
    confirm: async () => true,
    ...overrides
  } as unknown as ToolContext
}

describe('parseMcpServers', () => {
  test('mcpServers map: stdio + http', () => {
    const servers = parseMcpServers(JSON.stringify({
      mcpServers: {
        files: { command: 'npx', args: ['-y', 'server-files'], env: { ROOT: '/tmp' } },
        remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } }
      }
    }))
    expect(servers).toHaveLength(2)
    expect(servers[0]).toEqual({ name: 'files', command: 'npx', args: ['-y', 'server-files'], env: { ROOT: '/tmp' } })
    expect(servers[1]?.url).toBe('https://example.com/mcp')
    expect(servers[1]?.headers?.Authorization).toBe('Bearer x')
  })

  test('array form and blank input', () => {
    expect(parseMcpServers('')).toEqual([])
    expect(parseMcpServers('  ')).toEqual([])
    expect(parseMcpServers('[{"name":"a","command":"run-me"}]')).toEqual([{ name: 'a', command: 'run-me' }])
  })

  test('rejects bad configs', () => {
    expect(() => parseMcpServers('{nope')).toThrow('Invalid MCP config JSON')
    expect(() => parseMcpServers('{"mcpServers":{"x":{}}}')).toThrow('needs either')
    expect(() => parseMcpServers('{"mcpServers":{"x":{"command":"a","url":"https://e.com"}}}')).toThrow('only one')
    expect(() => parseMcpServers('{"mcpServers":{"x":{"command":"a","args":[1]}}}')).toThrow('args')
    expect(() => parseMcpServers('[{"name":"a","command":"x"},{"name":"a","command":"y"}]')).toThrow('Duplicate')
  })
})

/** Fake streamable-HTTP MCP server: JSON for initialize/call, SSE for tools/list. */
function fakeFetch(calls: { method: string; headers: Record<string, string>; body: any }[]): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
    )
    calls.push({ method: body.method, headers, body })
    expect(String(url)).toBe('https://mcp.example.com/mcp')
    if (body.method === 'initialize') {
      expect(body.params.protocolVersion).toBe('2025-03-26')
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'fake', version: '1' }, capabilities: {} }
      }), { headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' } })
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (body.method === 'tools/list') {
      const sse = [
        'event: message',
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}`,
        '',
        'event: message',
        `data: ${JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }] }
        })}`,
        ''
      ].join('\n')
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (body.method === 'tools/call') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: body.id,
        result: { content: [{ type: 'text', text: `echo:${body.params.arguments.text}` }] }
      }), { headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('unknown method', { status: 400 })
  }) as typeof fetch
}

describe('McpClient over streamable HTTP', () => {
  test('initialize, list (SSE), call; session + protocol headers propagate', async () => {
    const calls: { method: string; headers: Record<string, string>; body: any }[] = []
    const client = new McpClient(
      { name: 'remote', url: 'https://mcp.example.com/mcp', headers: { 'X-Test': '1' } },
      { fetchFn: fakeFetch(calls) }
    )
    await client.connect()
    expect(client.protocolVersion).toBe('2025-03-26')
    const tools = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual(['echo'])
    const result = await client.callTool('echo', { text: 'hi' })
    expect(result.content).toEqual([{ type: 'text', text: 'echo:hi' }])
    expect(calls.map((c) => c.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call'
    ])
    expect(calls[0]?.headers.accept).toContain('text/event-stream')
    expect(calls[2]?.headers['mcp-session-id']).toBe('sess-1')
    expect(calls[2]?.headers['mcp-protocol-version']).toBe('2025-03-26')
    expect(calls[2]?.headers['x-test']).toBe('1')
    await client.close()
  })

  test('parseSseMessages skips keepalives', () => {
    expect(parseSseMessages('data: [DONE]\n\ndata: {"a":1}\n\n: ping\n')).toEqual([{ a: 1 }])
  })

  test('stdio transport: newline JSON-RPC against a spawned server', async () => {
    const script = [
      'let buf = ""',
      'process.stdin.setEncoding("utf8")',
      'process.stdin.on("data", (c) => {',
      '  buf += c',
      '  let i',
      '  while ((i = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1)',
      '    if (!line.trim()) continue',
      '    const m = JSON.parse(line)',
      '    if (m.id === undefined) continue',
      '    const result = m.method === "initialize"',
      '      ? { protocolVersion: "2025-03-26", serverInfo: { name: "stdio-fake" } }',
      '      : m.method === "tools/list" ? { tools: [{ name: "ping" }] }',
      '      : { content: [{ type: "text", text: "pong" }] }',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n")',
      '  }',
      '})'
    ].join('\n')
    const client = new McpClient({ name: 'local', command: 'bun', args: ['-e', script] })
    try {
      expect((await client.listTools()).map((t) => t.name)).toEqual(['ping'])
      const result = await client.callTool('ping')
      expect(result.content).toEqual([{ type: 'text', text: 'pong' }])
    } finally {
      await client.close()
    }
  })
})

describe('mcp tool', () => {
  test('confirm gate: untrusted asks, trusted does not, non-owner denied', async () => {
    const calls: { method: string; headers: Record<string, string>; body: any }[] = []
    const original = globalThis.fetch
    globalThis.fetch = fakeFetch(calls)
    try {
      const servers = [{ name: 'remote', url: 'https://mcp.example.com/mcp' }]
      const tool = createMcpTool(servers)
      expect(tool.name).toBe('mcp')
      expect(tool.permission).toBe('mcp')
      expect(tool.ownerOnly).toBe(true)
      expect(await tool.execute({ action: 'list_servers' }, ctx())).toContain('remote')
      expect(await tool.execute({ action: 'call', server: 'remote', tool: 'echo' }, ctx({ isOwner: false })))
        .toContain('owner-only')
      const denied = await tool.execute(
        { action: 'call', server: 'remote', tool: 'echo', arguments: { text: 'x' } },
        ctx({ confirm: async () => false })
      )
      expect(denied).toContain('Cancelled')
      expect(calls.some((c) => c.method === 'tools/call')).toBe(false)
      const ok = await tool.execute(
        { action: 'call', server: 'remote', tool: 'echo', arguments: { text: 'yo' } }, ctx()
      )
      expect(ok).toBe('echo:yo')
      await tool.close()

      const trustedTool = createMcpTool(servers, ['remote'])
      const out = await trustedTool.execute(
        { action: 'call', server: 'remote', tool: 'echo', arguments: { text: 't' } },
        ctx({ confirm: async () => { throw new Error('should not ask') } })
      )
      expect(out).toBe('echo:t')
      await trustedTool.close()
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('learn tool', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'iris-learn-'))
  afterAll(() => rmSync(workspace, { recursive: true, force: true }))
  const learn = createLearnTool(workspace)

  test('slug sanitize blocks traversal', () => {
    expect(slugifySkillName('../../Evil Skill!')).toBe('evil-skill')
    expect(slugifySkillName('  ')).toBe('')
  })

  test('create, re-create appends (no overwrite), append_lesson, list', async () => {
    expect(learn.name).toBe('learn')
    expect(learn.permission).toBe('skill')
    expect(learn.ownerOnly).toBe(true)

    const created = await learn.execute({
      action: 'create_skill', name: 'Deploy Notes',
      description: 'How to deploy safely', body: 'Step 1: back up.'
    }, ctx())
    expect(created).toContain('Created skill "deploy-notes"')
    const file = join(workspace, 'skills', 'deploy-notes', 'SKILL.md')
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('name: deploy-notes')
    expect(text).toContain('description: How to deploy safely')
    expect(text).toContain('Step 1: back up.')

    const again = await learn.execute({
      action: 'create_skill', name: 'deploy notes',
      description: 'Other', body: 'Step 2: verify.'
    }, ctx())
    expect(again).toContain('already existed')
    const text2 = readFileSync(file, 'utf8')
    expect(text2).toContain('Step 1: back up.')
    expect(text2).toContain('Step 2: verify.')
    expect(text2).toMatch(/## Update — \d{4}-\d{2}-\d{2}/)

    const lesson = await learn.execute({
      action: 'append_lesson', skill: 'Deploy Notes', lesson: 'Always check disk first.'
    }, ctx())
    expect(lesson).toContain('Lesson appended')
    const text3 = readFileSync(file, 'utf8')
    expect(text3).toMatch(/## Lesson — \d{4}-\d{2}-\d{2}/)
    expect(text3).toContain('Always check disk first.')

    expect(await learn.execute({ action: 'list' }, ctx())).toContain('deploy-notes')
    expect(await learn.execute(
      { action: 'append_lesson', skill: 'nope', lesson: 'x' }, ctx()
    )).toContain('not found')
  })

  test('confirm denied writes nothing; non-owner denied', async () => {
    const out = await learn.execute({
      action: 'create_skill', name: 'Secret Skill', description: 'd', body: 'b'
    }, ctx({ confirm: async () => false }))
    expect(out).toContain('Cancelled')
    expect(existsSync(join(workspace, 'skills', 'secret-skill'))).toBe(false)
    expect(await learn.execute({ action: 'list' }, ctx({ isOwner: false }))).toContain('owner-only')
  })
})
