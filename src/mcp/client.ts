import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/**
 * Zero-dependency MCP (Model Context Protocol) client.
 * Transports: stdio (spawned command, newline-delimited JSON-RPC 2.0)
 * and streamable HTTP (POST, JSON or SSE responses). Protocol 2025-03-26.
 */

export interface McpServerConfig {
  readonly name: string
  /** stdio transport: executable to spawn. */
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Streamable HTTP transport: endpoint URL. */
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
}

export interface McpToolInfo {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly [key: string]: unknown
}

export interface McpToolResult {
  readonly content?: unknown
  readonly structuredContent?: unknown
  readonly isError?: boolean
  readonly [key: string]: unknown
}

export interface McpClientOptions {
  readonly timeoutMs?: number
  /** Injectable for tests; defaults to global fetch (resolved per request). */
  readonly fetchFn?: typeof fetch
}

const PROTOCOL_VERSION = '2025-03-26'
const DEFAULT_TIMEOUT_MS = 30_000

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function stringRecord(v: unknown, field: string, server: string): Record<string, string> | undefined {
  if (v === undefined) return undefined
  if (!isRecord(v)) throw new Error(`MCP server "${server}": ${field} must be an object of strings`)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string') throw new Error(`MCP server "${server}": ${field}.${k} must be a string`)
    out[k] = val
  }
  return out
}

function toConfig(name: string, raw: unknown): McpServerConfig {
  if (!name.trim()) throw new Error('MCP server name must not be empty')
  if (!isRecord(raw)) throw new Error(`MCP server "${name}": config must be an object`)
  const command = typeof raw.command === 'string' && raw.command ? raw.command : undefined
  const url = typeof raw.url === 'string' && raw.url ? raw.url : undefined
  if (!command && !url) throw new Error(`MCP server "${name}": needs either "command" (stdio) or "url" (HTTP)`)
  if (command && url) throw new Error(`MCP server "${name}": set only one of "command" or "url"`)
  let args: string[] | undefined
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string')) {
      throw new Error(`MCP server "${name}": args must be an array of strings`)
    }
    args = [...raw.args]
  }
  const env = stringRecord(raw.env, 'env', name)
  const headers = stringRecord(raw.headers, 'headers', name)
  return {
    name,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {})
  }
}

/**
 * Parse MCP server config JSON. Accepts the common shapes:
 * `{ "mcpServers": { "name": { "command": "...", "args": [], "env": {} } } }`,
 * `{ "mcpServers": { "name": { "url": "https://...", "headers": {} } } }`,
 * a bare `{ "name": {...} }` map, or `[{ "name": "...", ... }]`.
 * Blank input yields no servers.
 */
export function parseMcpServers(json: string): McpServerConfig[] {
  if (!json.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (err) {
    throw new Error(`Invalid MCP config JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  let entries: [string, unknown][]
  if (Array.isArray(parsed)) {
    entries = parsed.map((item) => {
      if (!isRecord(item) || typeof item.name !== 'string') {
        throw new Error('MCP config array items need a string "name"')
      }
      return [item.name, item] as [string, unknown]
    })
  } else if (isRecord(parsed)) {
    const map = isRecord(parsed.mcpServers) ? parsed.mcpServers
      : isRecord(parsed.servers) ? parsed.servers
      : parsed
    entries = Object.entries(map)
  } else {
    throw new Error('MCP config must be an object or array')
  }
  const seen = new Set<string>()
  return entries.map(([name, raw]) => {
    if (seen.has(name)) throw new Error(`Duplicate MCP server name "${name}"`)
    seen.add(name)
    return toConfig(name, raw)
  })
}

/** Parse an SSE body into its JSON `data:` payloads (notifications included). */
export function parseSseMessages(text: string): unknown[] {
  const messages: unknown[] = []
  let data: string[] = []
  const flush = () => {
    if (!data.length) return
    const joined = data.join('\n').trim()
    data = []
    if (!joined || joined === '[DONE]') return
    try { messages.push(JSON.parse(joined)) } catch { /* ignore non-JSON keepalives */ }
  }
  for (const line of text.split(/\r?\n/)) {
    if (line === '') flush()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  flush()
  return messages
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class McpClient {
  readonly config: McpServerConfig
  private readonly timeoutMs: number
  private readonly fetchFn?: typeof fetch
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private stderrTail = ''
  private sessionId: string | null = null
  private connecting: Promise<void> | null = null
  private connected = false
  private closed = false
  /** Negotiated protocol version + server identity, set by connect(). */
  protocolVersion: string | null = null
  serverInfo: unknown = null

  constructor(config: McpServerConfig, options: McpClientOptions = {}) {
    if (!config.command && !config.url) {
      throw new Error(`MCP server "${config.name}": needs either "command" (stdio) or "url" (HTTP)`)
    }
    this.config = config
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.fetchFn = options.fetchFn
  }

  async connect(): Promise<void> {
    if (this.connected) return
    if (this.closed) throw new Error(`MCP server "${this.config.name}" client is closed`)
    this.connecting ??= this.doConnect().catch((err) => {
      this.connecting = null
      throw err
    })
    return this.connecting
  }

  private async doConnect(): Promise<void> {
    if (this.config.command) this.spawnChild()
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'iris', version: '0.1.0' }
    })
    if (isRecord(result)) {
      this.protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION
      this.serverInfo = result.serverInfo ?? null
    }
    await this.notify('notifications/initialized', {})
    this.connected = true
  }

  async listTools(): Promise<McpToolInfo[]> {
    await this.connect()
    const tools: McpToolInfo[] = []
    let cursor: string | undefined
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {})
      if (!isRecord(result) || !Array.isArray(result.tools)) break
      for (const t of result.tools) {
        if (isRecord(t) && typeof t.name === 'string') tools.push(t as McpToolInfo)
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
    } while (cursor)
    return tools
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    await this.connect()
    const result = await this.request('tools/call', { name, arguments: args })
    return isRecord(result) ? (result as McpToolResult) : { content: result }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.failPending(new Error(`MCP server "${this.config.name}" client closed`))
    if (this.child) {
      const child = this.child
      this.child = null
      try { child.stdin.end() } catch { /* already gone */ }
      child.kill('SIGTERM')
    } else if (this.config.url && this.sessionId) {
      // Streamable HTTP session termination; best-effort.
      try {
        const fetchFn = this.fetchFn ?? globalThis.fetch
        await fetchFn(this.config.url, {
          method: 'DELETE',
          headers: { ...this.config.headers, 'Mcp-Session-Id': this.sessionId }
        })
      } catch { /* server may not support it */ }
      this.sessionId = null
    }
  }

  // ---- JSON-RPC plumbing ----

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++
    const payload = { jsonrpc: '2.0', id, method, params }
    if (this.config.url) return this.httpRequest(id, payload)
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP "${this.config.name}" ${method} timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.writeLine(payload, (err) => {
        if (!err) return
        const p = this.pending.get(id)
        if (p) { clearTimeout(p.timer); this.pending.delete(id); p.reject(err) }
      })
    })
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const payload = { jsonrpc: '2.0', method, params }
    if (this.config.url) {
      await this.httpPost(payload)
      return
    }
    await new Promise<void>((resolve, reject) => {
      this.writeLine(payload, (err) => (err ? reject(err) : resolve()))
    })
  }

  private writeLine(payload: unknown, done: (err?: Error) => void): void {
    if (!this.child || this.child.stdin.destroyed) {
      done(new Error(`MCP server "${this.config.name}" is not running${this.stderrTail ? `: ${this.stderrTail}` : ''}`))
      return
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => done(err ?? undefined))
  }

  private spawnChild(): void {
    if (this.child) return
    const child = spawn(this.config.command!, [...(this.config.args ?? [])], {
      env: { ...process.env, ...this.config.env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-500).trim()
    })
    child.on('error', (err) => {
      this.failPending(new Error(`MCP server "${this.config.name}" failed to start: ${err.message}`))
    })
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null
      this.connected = false
      this.connecting = null
      if (!this.closed) {
        this.failPending(new Error(
          `MCP server "${this.config.name}" exited (${signal ?? `code ${code}`})${this.stderrTail ? `: ${this.stderrTail}` : ''}`
        ))
      }
    })
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk
    let idx: number
    while ((idx = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1)
      if (!line) continue
      let msg: unknown
      try { msg = JSON.parse(line) } catch { continue } // server log noise on stdout
      this.onMessage(msg)
    }
  }

  /** Route one inbound JSON-RPC message: response, server request, or notification. */
  private onMessage(msg: unknown): void {
    if (!isRecord(msg)) return
    if (typeof msg.method === 'string') {
      // Server-initiated request: we expose no client capabilities.
      if (msg.id !== undefined && msg.id !== null) {
        this.writeLine(
          { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not supported by client: ${msg.method}` } },
          () => {}
        )
      }
      return
    }
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (isRecord(msg.error)) {
      p.reject(new Error(`MCP "${this.config.name}" error ${msg.error.code ?? ''}: ${String(msg.error.message ?? 'unknown error')}`))
    } else {
      p.resolve(msg.result)
    }
  }

  private failPending(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  // ---- Streamable HTTP ----

  private async httpPost(payload: unknown): Promise<Response> {
    const fetchFn = this.fetchFn ?? globalThis.fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetchFn(this.config.url!, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.protocolVersion ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
          ...this.config.headers
        },
        body: JSON.stringify(payload)
      })
      const sid = res.headers.get('mcp-session-id')
      if (sid) this.sessionId = sid
      return res
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`MCP "${this.config.name}" request timed out after ${this.timeoutMs}ms`)
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  private async httpRequest(id: number, payload: unknown): Promise<unknown> {
    const res = await this.httpPost(payload)
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`MCP "${this.config.name}" HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`)
    }
    if (!text.trim()) throw new Error(`MCP "${this.config.name}" returned an empty response`)
    const contentType = res.headers.get('content-type') ?? ''
    const messages: unknown[] = contentType.includes('text/event-stream')
      ? parseSseMessages(text)
      : [JSON.parse(text) as unknown].flatMap((m) => (Array.isArray(m) ? m : [m]))
    for (const msg of messages) {
      if (!isRecord(msg) || msg.id !== id) continue // skip notifications / other ids
      if (isRecord(msg.error)) {
        throw new Error(`MCP "${this.config.name}" error ${msg.error.code ?? ''}: ${String(msg.error.message ?? 'unknown error')}`)
      }
      return msg.result
    }
    throw new Error(`MCP "${this.config.name}" response had no result for request ${id}`)
  }
}
