import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { assertPublicUrl, isPrivateIp } from './web'
import type { IrisTool, ToolContext } from './types'

/**
 * Headless Chromium driven over raw CDP (DevTools Protocol) on a WebSocket —
 * zero extra dependencies, launched on demand and closed after 60s idle so a
 * small box only pays the RAM while the browser is actually in use.
 *
 * Safety shape (mirrors the web tool's SSRF guard):
 *  - owner-only tool; `eval` additionally asks the owner to confirm
 *  - http/https only; localhost/private/reserved targets blocked, including
 *    redirects and subresource requests (CDP Fetch interception), unless
 *    IRIS_BROWSER_ALLOW_LOCAL=1
 *  - refuses to launch when MemAvailable < 350MB
 *  - child process gets a secret-free environment allowlist (like exec)
 *  - audit log gets action + sanitized URL/selector only, never typed text
 *    or eval scripts
 */

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_IDLE_MS = 60_000
const DEFAULT_MIN_FREE_MB = 350
const LAUNCH_TIMEOUT_MS = 15_000
const MAX_PAGE_TEXT = 8_000
const TEXT_EXCERPT = 1_000
const MAX_EVAL_RESULT = 8_000

const inputSchema = z.object({
  action: z
    .enum(['goto', 'screenshot', 'text', 'click', 'type', 'eval', 'close'])
    .describe(
      'open a URL, screenshot the page, read page text, click/type by CSS selector, run JS (owner confirms), or close the browser'
    ),
  url: z.string().max(2000).optional().describe('URL for goto (or screenshot: open it first)'),
  selector: z.string().max(500).optional().describe('CSS selector for click/type'),
  text: z.string().max(5000).optional().describe('Text to type into the selected element'),
  script: z.string().max(10_000).optional().describe('JavaScript to evaluate (eval; owner confirms first)'),
  pressEnter: z.boolean().optional().describe('Press Enter after typing (type only)')
})

export interface BrowserSessionOptions {
  /** Iris data dir; the Chromium profile lives in <dataDir>/browser-profile. */
  readonly dataDir: string
  /** Iris workspace dir; screenshots land in <workspaceDir>/browser/. */
  readonly workspaceDir: string
  /** Explicit Chromium binary (default: IRIS_CHROMIUM_PATH, then PATH lookup). */
  readonly chromiumPath?: string
  /** Allow localhost/private URLs (default: IRIS_BROWSER_ALLOW_LOCAL=1). */
  readonly allowLocal?: boolean
  /** Close the browser after this long without an action (default 60s). */
  readonly idleMs?: number
  /** Per-action timeout (default 30s); a timed-out action closes the browser. */
  readonly timeoutMs?: number
  /** Refuse to launch below this MemAvailable in MB (default 350). */
  readonly minFreeMb?: number
  /** Environment override (tests); defaults to process.env. */
  readonly processEnv?: Record<string, string | undefined>
}

export interface BrowserPageInfo {
  readonly title: string
  readonly url: string
  readonly text: string
}

export interface BrowserScreenshot extends BrowserPageInfo {
  readonly path: string
}

export interface BrowserActionResult extends BrowserPageInfo {
  readonly detail?: string
}

/**
 * Pure SSRF check for a navigation URL. Blocks non-http(s) schemes,
 * localhost/*.local/*.internal/single-label hosts and private/reserved IP
 * literals — including the hex IPv4-mapped IPv6 form the URL parser
 * normalizes to (http://[::ffff:127.0.0.1]/ -> ::ffff:7f00:1).
 * Hostnames that merely *resolve* to private IPs need DNS, so goto also runs
 * the web tool's assertPublicUrl; this sync check covers literals and is
 * reused per-request by the Fetch interception below.
 */
export function isBlockedBrowserUrl(
  raw: string,
  allowLocal: boolean = process.env.IRIS_BROWSER_ALLOW_LOCAL === '1'
): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return true
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  if (allowLocal) return false
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home')
  ) {
    return true
  }
  if (isIP(host)) return isPrivateHostIp(host)
  // A single-label hostname (http://router/) only resolves via local search
  // domains — treat it as local.
  if (!host.includes('.')) return true
  return false
}

function isPrivateHostIp(ip: string): boolean {
  if (isPrivateIp(ip)) return true
  if (isIP(ip) !== 6) return false
  const groups = expandIpv6(ip)
  if (!groups) return true // unparseable IPv6 literal: fail closed
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, , g5 = 0, g6 = 0, g7 = 0] = groups
  // IPv4-mapped (::ffff:a.b.c.d, normalized to ::ffff:XXXX:XXXX) and
  // IPv4-compatible (::a.b.c.d) inherit the embedded IPv4 verdict.
  const headIsZero = groups.slice(0, 5).every((g) => g === 0)
  if (headIsZero && (g5 === 0xffff || g5 === 0)) {
    if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true // :: and ::1
    return isPrivateIp(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`)
  }
  if (g0 >= 0xfe80 && g0 <= 0xfebf) return true // link-local fe80::/10
  if (g0 >= 0xfc00 && g0 <= 0xfdff) return true // unique-local fc00::/7
  if (g0 >= 0xff00) return true // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return true // documentation 2001:db8::/32
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // discard 100::/64
  return false
}

/** Expand an IPv6 literal to its 8 hextets, or null when malformed. */
function expandIpv6(ip: string): number[] | null {
  const lower = ip.toLowerCase()
  const [head = '', tail] = lower.split('::')
  const parsePart = (part: string): number[] | null => {
    if (!part) return []
    const out: number[] = []
    for (const piece of part.split(':')) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(piece)) {
        const octets = piece.split('.').map(Number)
        if (octets.some((o) => o > 255)) return null
        out.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0))
        out.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0))
      } else if (/^[0-9a-f]{1,4}$/.test(piece)) {
        out.push(parseInt(piece, 16))
      } else {
        return null
      }
    }
    return out
  }
  const headGroups = parsePart(head)
  if (!headGroups) return null
  if (tail === undefined) return headGroups.length === 8 ? headGroups : null
  const tailGroups = parsePart(tail)
  if (!tailGroups) return null
  const missing = 8 - headGroups.length - tailGroups.length
  if (missing < 0) return null
  return [...headGroups, ...Array.from({ length: missing }, () => 0), ...tailGroups]
}

const CHROMIUM_NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'] as const
const CHROMIUM_FALLBACK_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium'
] as const

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate a Chromium binary: IRIS_CHROMIUM_PATH first (a bare name is looked
 * up on PATH), then PATH, then common install locations. Returns null when
 * nothing executable is found — including when IRIS_CHROMIUM_PATH is set but
 * points at a missing/non-executable file, so the error can name it.
 */
export function findChromium(
  env: Record<string, string | undefined> = process.env
): string | null {
  const pathDirs = (env.PATH ?? '').split(':').filter(Boolean)
  const onPath = (name: string): string | null => {
    for (const dir of pathDirs) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
    return null
  }
  const fromEnv = env.IRIS_CHROMIUM_PATH?.trim()
  if (fromEnv) {
    if (fromEnv.includes('/')) return isExecutable(fromEnv) ? fromEnv : null
    return onPath(fromEnv)
  }
  for (const name of CHROMIUM_NAMES) {
    const found = onPath(name)
    if (found) return found
  }
  for (const candidate of CHROMIUM_FALLBACK_PATHS) {
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/** Parse MemAvailable (MB) out of /proc/meminfo contents. */
export function parseMemAvailableMb(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s*kB/m.exec(meminfo)
  if (!match?.[1]) return null
  return Math.floor(Number(match[1]) / 1024)
}

/** Current MemAvailable in MB, or null where /proc/meminfo is unavailable. */
export function readMemAvailableMb(): number | null {
  try {
    return parseMemAvailableMb(readFileSync('/proc/meminfo', 'utf8'))
  } catch {
    return null
  }
}

/** Environment for the Chromium child: small allowlist, no Iris secrets. */
const BROWSER_ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'TMPDIR'] as const
function sanitizedBrowserEnv(
  env: Record<string, string | undefined>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of BROWSER_ENV_ALLOW) {
    const value = env[key]
    if (value) out[key] = value
  }
  return out
}

/** Origin + path only, for audit targets (no query tokens / credentials). */
function sanitizeUrlForAudit(raw: string | undefined): string {
  if (!raw) return 'browser'
  try {
    const url = new URL(raw)
    return `${url.origin}${url.pathname}`.slice(0, 500)
  } catch {
    return 'browser'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Minimal CDP client over a raw WebSocket: request/response + events. */
class CdpConnection {
  private readonly ws: WebSocket
  private nextId = 1
  private closed = false
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private readonly handlers = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (event: MessageEvent) => this.onMessage(event))
    ws.addEventListener('close', () => this.failAll(new Error('Browser connection closed.')))
    ws.addEventListener('error', () => this.failAll(new Error('Browser connection error.')))
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* already gone */ }
        reject(new Error('Timed out connecting to Chromium DevTools.'))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(new CdpConnection(ws))
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Could not connect to Chromium DevTools.'))
      }, { once: true })
    })
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Browser connection closed.'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Browser action timed out (${method}, ${timeoutMs}ms).`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      const message: Record<string, unknown> = { id, method, params }
      if (sessionId) message.sessionId = sessionId
      try {
        this.ws.send(JSON.stringify(message))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  on(
    method: string,
    handler: (params: Record<string, unknown>, sessionId?: string) => void
  ): void {
    let set = this.handlers.get(method)
    if (!set) {
      set = new Set()
      this.handlers.set(method, set)
    }
    set.add(handler)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error('Browser connection closed.'))
    try { this.ws.close() } catch { /* already gone */ }
  }

  private onMessage(event: MessageEvent): void {
    let msg: {
      id?: number
      method?: string
      params?: Record<string, unknown>
      sessionId?: string
      result?: unknown
      error?: { message?: string }
    }
    try {
      msg = JSON.parse(String(event.data)) as typeof msg
    } catch {
      return
    }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error.'))
      else entry.resolve(msg.result ?? {})
      return
    }
    if (msg.method) {
      const set = this.handlers.get(msg.method)
      if (!set) return
      for (const handler of set) {
        try {
          handler(msg.params ?? {}, msg.sessionId)
        } catch {
          /* event handlers must never break the connection */
        }
      }
    }
  }

  private failAll(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }
}

type ChromiumProc = ReturnType<typeof Bun.spawn>

/**
 * One headless Chromium, launched on demand. Actions are serialized through
 * a mutex (one browser, one action at a time), the browser closes itself
 * after `idleMs` without an action, and a timed-out action tears the
 * browser down so the mutex can never wedge on a hung page.
 */
export class BrowserSession {
  private readonly options: Required<
    Pick<BrowserSessionOptions, 'dataDir' | 'workspaceDir' | 'allowLocal' | 'idleMs' | 'timeoutMs' | 'minFreeMb'>
  > & Pick<BrowserSessionOptions, 'chromiumPath'>
  private readonly env: Record<string, string | undefined>
  private proc: ChromiumProc | null = null
  private cdp: CdpConnection | null = null
  private sessionId: string | null = null
  private current: string | null = null
  private queue: Promise<void> = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closing: Promise<void> | null = null

  constructor(options: BrowserSessionOptions) {
    this.env = options.processEnv ?? process.env
    this.options = {
      dataDir: options.dataDir,
      workspaceDir: options.workspaceDir,
      chromiumPath: options.chromiumPath,
      allowLocal: options.allowLocal ?? this.env.IRIS_BROWSER_ALLOW_LOCAL === '1',
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      minFreeMb: options.minFreeMb ?? DEFAULT_MIN_FREE_MB
    }
  }

  get isOpen(): boolean {
    return this.cdp !== null
  }

  get currentUrl(): string | null {
    return this.current
  }

  async goto(url: string): Promise<BrowserPageInfo> {
    return this.run(() => this.gotoInternal(url))
  }

  async text(): Promise<BrowserPageInfo> {
    return this.run(async () => {
      this.requirePage()
      return this.snapshot(MAX_PAGE_TEXT)
    })
  }

  /** Screenshot the current page, or open `url` first when given. */
  async screenshot(url?: string): Promise<BrowserScreenshot> {
    return this.run(async () => {
      if (url) await this.gotoInternal(url)
      this.requirePage()
      const shot = await this.cdpSend<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true
      })
      const dir = join(this.options.workspaceDir, 'browser')
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const path = join(dir, `${stamp}.png`)
      writeFileSync(path, Buffer.from(shot.data, 'base64'))
      const info = await this.snapshot(TEXT_EXCERPT)
      this.current = info.url
      return { path, ...info }
    })
  }

  async click(selector: string): Promise<BrowserActionResult> {
    return this.run(async () => {
      this.requirePage()
      const result = await this.evaluate<{ ok: boolean; error?: string; tag?: string; text?: string }>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { ok: false, error: 'No element matches that selector.' };
          el.scrollIntoView({ block: 'center' });
          const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 120);
          el.click();
          return { ok: true, tag: el.tagName.toLowerCase(), text };
        })()`
      )
      if (!result.ok) throw new Error(result.error ?? 'Click failed.')
      await this.settle()
      const info = await this.snapshot(TEXT_EXCERPT)
      this.current = info.url
      return { ...info, detail: `clicked <${result.tag ?? 'element'}>${result.text ? ` "${result.text}"` : ''}` }
    })
  }

  async type(selector: string, text: string, pressEnter = false): Promise<BrowserActionResult> {
    return this.run(async () => {
      this.requirePage()
      const result = await this.evaluate<{ ok: boolean; error?: string }>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { ok: false, error: 'No element matches that selector.' };
          el.scrollIntoView({ block: 'center' });
          el.focus();
          if (typeof el.select === 'function') el.select();
          else if (el.isContentEditable) document.execCommand('selectAll');
          return { ok: true };
        })()`
      )
      if (!result.ok) throw new Error(result.error ?? 'Type failed.')
      // Real text insertion (fires input events like a keyboard), replacing
      // any selection made above.
      await this.cdpSend('Input.insertText', { text })
      if (pressEnter) {
        await this.cdpSend('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Enter', code: 'Enter',
          windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r'
        })
        await this.cdpSend('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'Enter', code: 'Enter',
          windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
        })
      }
      await this.settle()
      const info = await this.snapshot(TEXT_EXCERPT)
      this.current = info.url
      return { ...info, detail: `typed ${text.length} chars into ${selector}${pressEnter ? ' + Enter' : ''}` }
    })
  }

  /** Evaluate JS in the page. The tool layer gates this behind owner confirm. */
  async evaluateScript(script: string): Promise<{ value: unknown } & BrowserPageInfo> {
    return this.run(async () => {
      this.requirePage()
      const value = await this.evaluate<unknown>(script)
      await this.settle()
      const info = await this.snapshot(TEXT_EXCERPT)
      this.current = info.url
      return { value, ...info }
    })
  }

  /** Close the browser now (also runs automatically after the idle timeout). */
  async close(): Promise<void> {
    this.clearIdleTimer()
    await this.teardown()
  }

  // -- internals ------------------------------------------------------------

  /** Mutex + per-action timeout + idle-close scheduling. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      this.clearIdleTimer()
      try {
        return await this.withTimeout(fn)
      } finally {
        this.scheduleIdleClose()
      }
    })
    this.queue = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  private async withTimeout<T>(fn: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // A hung page must not wedge the mutex: kill the browser, which
        // also rejects whatever CDP call the action is stuck on.
        void this.teardown()
        reject(new Error(`Browser action timed out after ${this.options.timeoutMs}ms; browser closed.`))
      }, this.options.timeoutMs)
    })
    try {
      return await Promise.race([fn(), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer()
    if (!this.cdp) return
    this.idleTimer = setTimeout(() => {
      void this.teardown()
    }, this.options.idleMs)
    const timer = this.idleTimer as { unref?: () => void }
    timer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private requirePage(): void {
    if (!this.cdp || !this.current) {
      throw new Error('No page open yet — use goto with a URL first.')
    }
  }

  private async gotoInternal(rawUrl: string): Promise<BrowserPageInfo> {
    const url = rawUrl.trim()
    if (isBlockedBrowserUrl(url, this.options.allowLocal)) {
      throw new Error(
        'Blocked: only public http/https URLs are allowed (set IRIS_BROWSER_ALLOW_LOCAL=1 to allow local/private addresses).'
      )
    }
    if (!this.options.allowLocal) {
      // DNS-level SSRF check (hostname must resolve only to public IPs).
      try {
        await assertPublicUrl(url)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        throw new Error(message.startsWith('Blocked') ? message : `Cannot open URL: ${message}`)
      }
    }
    await this.ensureBrowser()
    const nav = await this.cdpSend<{ errorText?: string }>('Page.navigate', { url })
    if (nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`)
    await this.waitForReady(Math.max(1_000, this.options.timeoutMs - 2_000))
    const info = await this.snapshot(TEXT_EXCERPT)
    if (info.url !== 'about:blank' && isBlockedBrowserUrl(info.url, this.options.allowLocal)) {
      // Redirected somewhere private despite interception: bail out.
      await this.cdpSend('Page.navigate', { url: 'about:blank' }).catch(() => undefined)
      this.current = null
      throw new Error('Blocked: page redirected to a private/local address.')
    }
    this.current = info.url
    return info
  }

  private async snapshot(textLimit: number): Promise<BrowserPageInfo> {
    const info = await this.evaluate<{ title: string; url: string; text: string }>(
      `({ title: document.title || '', url: location.href, ` +
        `text: (document.body ? document.body.innerText : '').slice(0, ${textLimit}) })`
    )
    return { title: info.title ?? '', url: info.url ?? '', text: (info.text ?? '').trim() }
  }

  private async evaluate<T>(expression: string): Promise<T> {
    const res = await this.cdpSend<{
      result?: { value?: unknown; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluation failed'
      throw new Error(`Page JS error: ${detail.split('\n')[0]?.slice(0, 500) ?? detail}`)
    }
    return res.result?.value as T
  }

  /** Wait until the document finishes loading (or the budget runs out). */
  private async waitForReady(budgetMs: number): Promise<void> {
    const deadline = Date.now() + budgetMs
    for (;;) {
      let state = 'loading'
      try {
        state = await this.evaluate<string>('document.readyState')
      } catch {
        state = 'loading' // execution context is being replaced mid-navigation
      }
      if (state === 'complete') return
      if (Date.now() >= deadline) {
        if (state === 'interactive') return // usable; don't punish slow pages
        throw new Error('Page load timed out.')
      }
      await sleep(200)
    }
  }

  /** Brief settle after click/type/eval so navigation/DOM updates land. */
  private async settle(): Promise<void> {
    await sleep(300)
    const deadline = Date.now() + 5_000
    for (;;) {
      let state = 'complete'
      try {
        state = await this.evaluate<string>('document.readyState')
      } catch {
        state = 'loading'
      }
      if (state !== 'loading' || Date.now() >= deadline) return
      await sleep(200)
    }
  }

  private cdpSend<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    if (!this.cdp || !this.sessionId) {
      return Promise.reject(new Error('Browser is not running.'))
    }
    return this.cdp.send<T>(method, params, this.sessionId, this.options.timeoutMs)
  }

  private async ensureBrowser(): Promise<void> {
    if (this.cdp && this.proc && this.sessionId) return
    if (this.closing) await this.closing.catch(() => undefined)
    const freeMb = readMemAvailableMb()
    if (freeMb !== null && freeMb < this.options.minFreeMb) {
      throw new Error(
        `Not enough free RAM to launch Chromium: ${freeMb}MB available, need at least ${this.options.minFreeMb}MB. Try again when the box is less busy.`
      )
    }
    const binary = this.options.chromiumPath ?? findChromium(this.env)
    if (!binary) {
      const hint = this.env.IRIS_CHROMIUM_PATH
        ? ` IRIS_CHROMIUM_PATH="${this.env.IRIS_CHROMIUM_PATH}" is not an executable file.`
        : ' Install chromium (or google-chrome), or set IRIS_CHROMIUM_PATH to the binary.'
      throw new Error(`Chromium not found.${hint}`)
    }
    const profileDir = join(this.options.dataDir, 'browser-profile')
    mkdirSync(profileDir, { recursive: true })
    // --headless=new on modern Chromium; plain --headless for older builds.
    let lastError: Error | null = null
    for (const headlessFlag of ['--headless=new', '--headless']) {
      try {
        await this.launch(binary, headlessFlag, profileDir)
        return
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        await this.teardown().catch(() => undefined)
      }
    }
    throw new Error(`Could not launch Chromium: ${lastError?.message ?? 'unknown error'}`)
  }

  private async launch(binary: string, headlessFlag: string, profileDir: string): Promise<void> {
    const args = [
      headlessFlag,
      '--remote-debugging-port=0', // ephemeral; ws URL parsed from stderr
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
      '--mute-audio',
      '--window-size=1280,800',
      // Chromium refuses to run as root without this; only then.
      ...(typeof process.getuid === 'function' && process.getuid() === 0
        ? ['--no-sandbox']
        : []),
      'about:blank'
    ]
    const proc = Bun.spawn([binary, ...args], {
      stdout: 'ignore',
      stderr: 'pipe',
      env: sanitizedBrowserEnv(this.env)
    })
    this.proc = proc
    try {
      const wsUrl = await this.waitForDevTools(proc)
      const cdp = await CdpConnection.connect(wsUrl)
      this.cdp = cdp
      const target = await cdp.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank'
      })
      const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true
      })
      this.sessionId = attached.sessionId
      await this.cdpSend('Page.enable')
      await this.cdpSend('Runtime.enable')
      if (!this.options.allowLocal) {
        // Block private/local subresources and redirect hops, not just the
        // initial navigation. data:/blob:/about: are page-local, allow them.
        cdp.on('Fetch.requestPaused', (params) => {
          const requestId = String(params.requestId ?? '')
          const request = params.request as { url?: string } | undefined
          const requestUrl = request?.url ?? ''
          const blocked = isBlockedRequestUrl(requestUrl)
          void cdp
            .send(
              blocked ? 'Fetch.failRequest' : 'Fetch.continueRequest',
              blocked ? { requestId, errorReason: 'BlockedByClient' } : { requestId },
              this.sessionId ?? undefined,
              10_000
            )
            .catch(() => undefined)
        })
        await this.cdpSend('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
      }
    } catch (err) {
      try { proc.kill('SIGKILL') } catch { /* already gone */ }
      throw err
    }
    // Unexpected exit (crash/OOM): drop state so the next action relaunches.
    void proc.exited.then(() => {
      if (this.proc === proc) {
        const cdp = this.cdp
        this.proc = null
        this.cdp = null
        this.sessionId = null
        this.current = null
        cdp?.close()
      }
    })
  }

  /** Parse "DevTools listening on ws://…" from stderr; keep draining after. */
  private waitForDevTools(proc: ChromiumProc): Promise<string> {
    const stderr = proc.stderr as unknown as ReadableStream<Uint8Array> | undefined
    if (!stderr) return Promise.reject(new Error('Chromium stderr unavailable.'))
    let buffer = ''
    let resolveWs: (url: string) => void = () => undefined
    const wsPromise = new Promise<string>((resolve) => {
      resolveWs = resolve
    })
    void (async () => {
      const reader = stderr.getReader()
      const decoder = new TextDecoder()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer = (buffer + decoder.decode(value, { stream: true })).slice(-4_000)
          const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
          if (match?.[1]) resolveWs(match[1])
        }
      } catch {
        /* stream torn down with the process */
      }
    })()
    return Promise.race([
      wsPromise,
      proc.exited.then((code) => {
        throw new Error(
          `Chromium exited (${code}) before DevTools was ready.${buffer.trim() ? ` ${buffer.trim().slice(-300)}` : ''}`
        )
      }),
      sleep(LAUNCH_TIMEOUT_MS).then(() => {
        throw new Error('Timed out waiting for Chromium DevTools.')
      })
    ])
  }

  /** Tear down process + connection; state is cleared synchronously. */
  private teardown(): Promise<void> {
    this.clearIdleTimer()
    const proc = this.proc
    const cdp = this.cdp
    this.proc = null
    this.cdp = null
    this.sessionId = null
    this.current = null
    if (!proc && !cdp) return this.closing ?? Promise.resolve()
    this.closing = (async () => {
      if (cdp) {
        await Promise.race([cdp.send('Browser.close').catch(() => undefined), sleep(1_000)])
        cdp.close()
      }
      if (proc) {
        try { proc.kill() } catch { /* already gone */ }
        await Promise.race([proc.exited.catch(() => -1), sleep(2_000)])
        try { proc.kill('SIGKILL') } catch { /* already gone */ }
      }
    })()
    return this.closing
  }
}

/** Per-request guard for Fetch interception (page-local schemes allowed). */
function isBlockedRequestUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return true
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') {
    return false
  }
  return isBlockedBrowserUrl(raw, false)
}

export type BrowserToolConfig = BrowserSessionOptions

export function createBrowserTool(config: BrowserToolConfig): IrisTool<typeof inputSchema> {
  const session = new BrowserSession(config)
  return {
    name: 'browser',
    description:
      'Headless Chromium browser. Owner-only; launches on demand, closes after 60s idle. goto a public URL, screenshot (saved under workspace/browser/), read text, click/type by CSS selector, eval JS (owner confirms first), close. Private/local addresses are blocked.',
    permission: 'browser',
    ownerOnly: true,
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) {
        audit(ctx, input.action, 'browser', false)
        return 'Denied: browser is owner-only.'
      }
      try {
        switch (input.action) {
          case 'goto': {
            if (!input.url?.trim()) return 'Browser goto needs a URL.'
            const info = await session.goto(input.url.trim())
            audit(ctx, 'goto', sanitizeUrlForAudit(info.url), true)
            return formatPage(info)
          }
          case 'screenshot': {
            const shot = await session.screenshot(input.url?.trim() || undefined)
            audit(ctx, 'screenshot', sanitizeUrlForAudit(shot.url), true)
            return `📸 Screenshot saved: ${shot.path}\n${formatPage(shot)}`
          }
          case 'text': {
            const info = await session.text()
            audit(ctx, 'text', sanitizeUrlForAudit(info.url), true)
            return formatPage(info)
          }
          case 'click': {
            if (!input.selector?.trim()) return 'Browser click needs a CSS selector.'
            const result = await session.click(input.selector.trim())
            audit(ctx, 'click', input.selector.trim().slice(0, 500), true)
            return `🖱️ ${result.detail ?? 'clicked'}\n${formatPage(result)}`
          }
          case 'type': {
            if (!input.selector?.trim()) return 'Browser type needs a CSS selector.'
            if (input.text === undefined) return 'Browser type needs text.'
            const result = await session.type(
              input.selector.trim(),
              input.text,
              input.pressEnter ?? false
            )
            // Selector only in the audit log — typed text may be a password.
            audit(ctx, 'type', input.selector.trim().slice(0, 500), true, {
              textChars: input.text.length
            })
            return `⌨️ ${result.detail ?? 'typed'}\n${formatPage(result)}`
          }
          case 'eval': {
            if (!input.script?.trim()) return 'Browser eval needs a script.'
            const ok = await ctx.confirm(
              `⚠️ Run JavaScript in the browser page?\n\`${input.script.slice(0, 500)}\``
            )
            if (!ok) {
              audit(ctx, 'eval', 'browser', false, { scriptChars: input.script.length })
              return 'Cancelled: owner did not confirm.'
            }
            const result = await session.evaluateScript(input.script)
            audit(ctx, 'eval', sanitizeUrlForAudit(result.url), true, {
              scriptChars: input.script.length
            })
            return `🧪 Result: ${formatEvalValue(result.value)}\n${formatPage(result)}`
          }
          case 'close': {
            const wasOpen = session.isOpen
            await session.close()
            audit(ctx, 'close', 'browser', true)
            return wasOpen ? '🌐 Browser closed.' : '🌐 Browser was not open.'
          }
        }
      } catch (err) {
        audit(ctx, input.action, sanitizeUrlForAudit(input.url), false)
        return `🌐 Browser error: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
}

function formatPage(info: BrowserPageInfo): string {
  return `🌐 ${info.title || '(no title)'}\n${info.url}\n\n${info.text || '(no visible text)'}`
}

function formatEvalValue(value: unknown): string {
  if (value === undefined) return '(undefined)'
  const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value))
  return text.length > MAX_EVAL_RESULT
    ? `${text.slice(0, MAX_EVAL_RESULT)}\n…[truncated ${text.length - MAX_EVAL_RESULT} chars]`
    : text
}

function audit(
  ctx: ToolContext,
  action: string,
  target: string,
  allowed: boolean,
  detail: Record<string, unknown> = {}
): void {
  ctx.audit.record({
    actor: ctx.actor,
    kind: 'tool',
    action: `browser_${action}`,
    target,
    allowed,
    detail
  })
}
