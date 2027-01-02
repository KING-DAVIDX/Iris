import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z.enum(['fetch', 'search']).describe('fetch a URL as text, or search the web'),
  url: z.string().max(2000).optional().describe('URL for fetch (http/https, public only)'),
  query: z.string().max(500).optional().describe('Search query'),
  limit: z.number().int().min(1).max(10).optional().describe('Max search results (default 5)')
})

const TIMEOUT_MS = 15_000
const MAX_BYTES = 512_000
const MAX_TEXT = 12_000
const UA = 'Mozilla/5.0 (compatible; IrisAgent/0.1)'

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number)
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  const lower = ip.toLowerCase()
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) inherits the IPv4 verdict.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (mapped?.[1]) return isPrivateIp(mapped[1])
  return (
    lower === '::1' || lower === '::' ||
    lower.startsWith('fe8') || lower.startsWith('fe9') ||
    lower.startsWith('fea') || lower.startsWith('feb') ||
    lower.startsWith('fc') || lower.startsWith('fd') ||
    lower.startsWith('64:ff9b:') || lower.startsWith('100::') ||
    lower.startsWith('2001:db8:')
  )
}

/** SSRF guard: http/https only, hostname must resolve only to public IPs. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Invalid URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http/https URLs are allowed.')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked: local hostname.')
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked: private/loopback IP.')
    return url
  }
  const addresses = await lookup(host, { all: true })
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error('Blocked: hostname resolves to a private IP.')
  }
  return url
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

export interface SearchResult { title: string; url: string; snippet: string }

export function parseDuckDuckGo(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = []
  const blocks = html.split('result__body').slice(1)
  for (const block of blocks) {
    if (results.length >= limit) break
    const link = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!link) continue
    let url = link[1] ?? ''
    const uddg = /[?&]uddg=([^&]+)/.exec(url)
    if (uddg) url = decodeURIComponent(uddg[1] ?? '')
    else if (url.startsWith('//')) url = `https:${url}`
    const snippet = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    results.push({
      title: htmlToText(link[2] ?? ''),
      url,
      snippet: snippet ? htmlToText(snippet[1] ?? '') : ''
    })
  }
  return results
}

/** Read a response body with a hard byte cap (never buffer unbounded). */
export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new Error(`Response too large (${declared}B > ${maxBytes}B cap).`)
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new Error(`Response too large (>${maxBytes}B cap).`)
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new Error(`Response too large (>${maxBytes}B cap).`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
  return out
}

/** SSRF-guarded fetch returning capped bytes. Every redirect hop is
 *  re-validated against private/loopback addresses. */
export async function fetchPublicBytes(
  rawUrl: string,
  maxBytes: number,
  timeoutMs = TIMEOUT_MS
): Promise<{ url: string; bytes: Uint8Array; contentType: string }> {
  let current = rawUrl
  for (let hop = 0; hop <= 5; hop++) {
    const url = await assertPublicUrl(current)
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: '*/*' }
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`Redirect ${res.status} without location.`)
      current = new URL(location, url).toString()
      continue
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.hostname}`)
    const bytes = await readCapped(res, maxBytes)
    return { url: url.toString(), bytes, contentType: res.headers.get('content-type') ?? '' }
  }
  throw new Error('Too many redirects.')
}

async function fetchPublic(rawUrl: string): Promise<{ url: string; text: string; contentType: string }> {
  const { url, bytes, contentType } = await fetchPublicBytes(rawUrl, MAX_BYTES)
  return { url, text: new TextDecoder().decode(bytes), contentType }
}

export function createWebTool(): IrisTool<typeof inputSchema> {
  return {
    name: 'web',
    description:
      'Fetch a public URL as readable text, or search the web (keyless DuckDuckGo). Private/local addresses are blocked.',
    permission: 'network',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (input.action === 'search') {
        if (!input.query?.trim()) return 'Search needs a query.'
        audit(ctx, 'search', input.query)
        const { text } = await fetchPublic(
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query.trim())}`
        )
        const results = parseDuckDuckGo(text, input.limit ?? 5)
        if (!results.length) return `No results for "${input.query}".`
        return results
          .map((r, i) => `${i + 1}. ${r.title}\n${r.url}${r.snippet ? `\n${r.snippet}` : ''}`)
          .join('\n\n')
      }
      if (!input.url?.trim()) return 'Fetch needs a URL.'
      audit(ctx, 'fetch', input.url)
      const { url, text, contentType } = await fetchPublic(input.url.trim())
      const readable = contentType.includes('html') || /^\s*</.test(text) ? htmlToText(text) : text.trim()
      const capped = readable.length > MAX_TEXT
        ? `${readable.slice(0, MAX_TEXT)}\n…[truncated ${readable.length - MAX_TEXT} chars]`
        : readable
      return `🌐 ${url}\n\n${capped || '(empty page)'}`
    }
  }
}

function audit(ctx: ToolContext, action: string, target: string): void {
  ctx.audit.record({
    actor: ctx.actor, kind: 'tool', action: `web_${action}`,
    target: target.slice(0, 500), allowed: true, detail: {}
  })
}
