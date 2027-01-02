import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCommand } from '../src/agent/commands'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { createLogger } from '../src/log'
import { cronMatches } from '../src/ops/cron'
import { Scheduler } from '../src/ops/scheduler'
import { ProviderManager } from '../src/providers/manager'
import { Allowlist } from '../src/security/allowlist'
import { AuditLog } from '../src/security/audit'
import { createExecTool, isSensitiveCommand, sanitizedExecEnv } from '../src/tools/exec'
import { createMemoryTool } from '../src/tools/memory'
import { coerceArguments, ToolRegistry } from '../src/tools/registry'
import { createScheduleTool } from '../src/tools/schedule'
import type { ToolContext } from '../src/tools/types'
import { fetchPublicBytes } from '../src/tools/web'
import { isSensitivePath, safeLocalPath } from '../src/tools/whatsapp/helpers'
import { createWhatsAppMediaTool } from '../src/tools/whatsapp/media'
import type { WhatsAppPort } from '../src/transport/port'
import { z } from 'zod'
import { isRetryableSendError } from '../src/transport/zapo'

const dir = mkdtempSync(join(tmpdir(), 'iris-maint-'))
const workspace = join(dir, 'workspace')
const db = new IrisDb(join(dir, 'iris.db'))
const logger = createLogger('error')
const audit = new AuditLog(db, join(dir, 'audit.jsonl'), logger)
const config = loadConfig(
  { OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: workspace },
  {}
)
const OWNER = '15550000000@s.whatsapp.net'
const DELEGATE = '16660000000@s.whatsapp.net'
const fakeTransport = { kind: 'zapo', raw: {}, ownJids: () => [] } as unknown as WhatsAppPort

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    actor: OWNER, isOwner: true, chatJid: OWNER, audit, log: logger,
    transport: fakeTransport, confirm: async () => true, raw: {}, ...overrides
  }
}
const delegateCtx = () => ctx({ actor: DELEGATE, isOwner: false, chatJid: DELEGATE })

afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

describe('delegate gating', () => {
  test('owner-only tools hidden from delegate specs, denied if called', async () => {
    const registry = new ToolRegistry(config)
    registry.register(createMemoryTool(db))
    registry.register(createScheduleTool(db))
    registry.register(createWhatsAppMediaTool([workspace]))
    expect(registry.specs(false).map((s) => s.name)).toEqual([])
    expect(registry.specs(true).length).toBe(3)
    const out = await registry.execute(
      { id: '1', name: 'schedule', arguments: { action: 'create', cron: '@daily', prompt: 'x' } },
      delegateCtx()
    )
    expect(out).toContain('owner-only')
    expect(db.listSchedules().length).toBe(0)
  })

  test('/model /schedule /memory /clearall are owner-only commands', async () => {
    const providers = { listModels: () => ({ active: 'm', models: ['m'] }) } as never
    const base = {
      chatJid: DELEGATE, actor: DELEGATE, db, providers, skills: [],
      confirm: async () => true, logout: async () => {}, stop: () => {}, isOwner: false
    }
    for (const cmd of ['/model x', '/schedule', '/memory hi', '/clearall']) {
      expect(await handleCommand(cmd, base)).toContain('Denied: owner only')
    }
  })

  test('scheduler fires as the stored actor, not the owner', async () => {
    const sdb = new IrisDb(join(dir, 'sched.db'))
    sdb.upsertSchedule({
      id: 'j1', chatJid: DELEGATE, cron: '* * * * *', prompt: 'hi',
      createdAtMs: 1, enabled: true, actor: DELEGATE
    })
    expect(sdb.listSchedules()[0]?.actor).toBe(DELEGATE)
    let firedActor: string | null | undefined
    const sched = new Scheduler(sdb, logger, async (_c, _p, _id, actor) => { firedActor = actor })
    await sched.tick(new Date(2027, 0, 1, 9, 0))
    await new Promise((r) => setTimeout(r, 20))
    expect(firedActor).toBe(DELEGATE)
    sdb.close()
  })
})

describe('/clearall', () => {
  test('clears every session, keeps memory, asks first', async () => {
    db.saveSession(OWNER, [{ role: 'user', content: 'a' }], '')
    db.saveSession('120363@g.us', [{ role: 'user', content: 'b' }], '')
    db.saveMemory('keep me', [])
    const providers = { listModels: () => ({ active: 'm', models: ['m'] }) } as never
    const base = {
      chatJid: OWNER, actor: OWNER, db, providers, skills: [],
      logout: async () => {}, stop: () => {}, isOwner: true
    }
    expect(await handleCommand('/clearall', { ...base, confirm: async () => false }))
      .toContain('Cancelled')
    expect(db.counts().sessions).toBe(2)
    expect(await handleCommand('/clearall', { ...base, confirm: async () => true }))
      .toContain('Cleared 2')
    expect(db.counts().sessions).toBe(0)
    expect(db.recallMemory('keep me').length).toBe(1)
    expect(await handleCommand('/help', { ...base, confirm: async () => true }))
      .toContain('/clearall')
  })
})

describe('tool-arg coercion', () => {
  const schema = z.object({
    action: z.enum(['fetch', 'search']),
    query: z.string().optional(),
    limit: z.number().int().optional(),
    enabled: z.boolean().optional(),
    options: z.array(z.string()).optional(),
    to: z.string().optional()
  })
  test('string numbers/bools, comma lists, enum casing, aliases, JSON string', () => {
    expect(coerceArguments(schema, {
      action: 'Search', q: 'iris', limit: '5', enabled: 'yes', options: 'a, b'
    })).toEqual({ action: 'search', q: 'iris', query: 'iris', limit: 5, enabled: true, options: ['a', 'b'] })
    expect(coerceArguments(schema, '{"action":"fetch","limit":"3"}'))
      .toEqual({ action: 'fetch', limit: 3 })
    expect(coerceArguments(schema, { action: 'fetch' }, { chatJid: OWNER, actor: OWNER }))
      .toEqual({ action: 'fetch', to: OWNER })
  })
  test('invalid args error carries a retry example', async () => {
    const registry = new ToolRegistry(config)
    registry.register(createScheduleTool(db))
    const out = await registry.execute(
      { id: '2', name: 'schedule', arguments: { action: 'bogus' } }, ctx()
    )
    expect(out).toContain('Retry with args like')
    expect(out).toContain('"action":"create"')
  })
})

describe('exec hardening', () => {
  const exec = createExecTool(config)
  test('env is allowlisted, secrets stripped', () => {
    const env = sanitizedExecEnv({
      PATH: '/usr/bin', HOME: '/home/x', AI_API_KEY: 'k', DELEGATE_TOKEN: 't',
      IRIS_PROVIDERS_JSON: '[]', OWNER_NUMBER: '1'
    })
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/x' })
  })
  test('cwd outside workspace denied', async () => {
    expect(await exec.execute({ command: 'uptime', cwd: '/etc' }, ctx()))
      .toContain('outside the workspace')
    expect(await exec.execute({ command: 'uptime', cwd: '..' }, ctx()))
      .toContain('outside the workspace')
  })
  test('cat .env / env dump need confirm even though cat is approved', async () => {
    expect(isSensitiveCommand('cat .env')).toBe(true)
    expect(isSensitiveCommand('env')).toBe(true)
    expect(isSensitiveCommand('cat notes.txt')).toBe(false)
    let asked = false
    const out = await exec.execute(
      { command: 'cat .env' },
      ctx({ confirm: async () => { asked = true; return false } })
    )
    expect(asked).toBe(true)
    expect(out).toContain('Cancelled')
  })
})

describe('media path + SSRF guards', () => {
  test('sensitive path detection + root lock', () => {
    expect(isSensitivePath('/x/data/iris.db')).toBe(true)
    expect(isSensitivePath('/x/.env')).toBe(true)
    expect(isSensitivePath('/x/workspace/pic.jpg')).toBe(false)
    expect(() => safeLocalPath([workspace], '/etc/passwd')).toThrow('outside allowed')
    writeFileSync(join(dir, 'outside.txt'), 'x')
    expect(() => safeLocalPath([workspace], join(dir, 'outside.txt'))).toThrow('outside allowed')
  })
  test('media URL fetch blocks private IPs before any request', async () => {
    await expect(fetchPublicBytes('http://127.0.0.1:8091/x.png', 1000)).rejects.toThrow('private')
    await expect(fetchPublicBytes('http://[::1]/x.png', 1000)).rejects.toThrow('private')
    await expect(fetchPublicBytes('file:///etc/passwd', 1000)).rejects.toThrow('http')
  })
})

describe('cron dom/dow OR semantics', () => {
  test('both restricted = either matches (standard cron)', () => {
    // 2027-01-01 is a Friday. "1st of month OR Monday" at 09:00.
    expect(cronMatches('0 9 1 * 1', new Date(2027, 0, 1, 9, 0))).toBe(true) // 1st, Friday
    expect(cronMatches('0 9 1 * 1', new Date(2027, 0, 4, 9, 0))).toBe(true) // Monday, 4th
    expect(cronMatches('0 9 1 * 1', new Date(2027, 0, 5, 9, 0))).toBe(false) // neither
    // One restricted = that one decides.
    expect(cronMatches('0 9 * * 1', new Date(2027, 0, 4, 9, 0))).toBe(true)
    expect(cronMatches('0 9 1 * *', new Date(2027, 0, 4, 9, 0))).toBe(false)
  })
})

describe('allowlist LID namespaces', () => {
  test('phone digits as LID (and vice versa) do not impersonate owner', () => {
    const allow = new Allowlist(config, db, logger)
    // Stranger whose LID digits equal the owner's phone digits.
    expect(allow.decide('15550000000@lid', 'hi').allowed).toBe(false)
    expect(allow.canonicalActor('15550000000@lid')).toBe('15550000000@lid')
    // Real owner phone still works; learned PN<->LID pair works.
    expect(allow.decide(OWNER, 'hi').allowed).toBe(true)
    expect(allow.decide('999888777@lid', 'hi', [OWNER]).allowed).toBe(true)
    expect(allow.decide('999888777@lid', 'hi').allowed).toBe(true)
  })
})

describe('freellm fallback privacy', () => {
  test('real provider configured: no silent freellm fallback', async () => {
    const cfg = loadConfig({
      OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: workspace,
      IRIS_PROVIDERS_JSON: JSON.stringify([
        { id: 'real', baseUrl: 'https://real.example/v1', apiKey: 'k', model: 'm1' }
      ])
    }, {})
    const pm = new ProviderManager(cfg, db, logger)
    const seen: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (url: string | URL) => {
      seen.push(String(url))
      return new Response('{"error":"down"}', { status: 500 })
    }) as typeof fetch
    try {
      await expect(pm.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow()
    } finally {
      globalThis.fetch = origFetch
    }
    expect(seen.some((u) => u.includes('apisfreellm'))).toBe(false)
    expect(seen.length).toBeGreaterThan(0)
  })
})

describe('whatsapp send retry classification', () => {
  test('fanout/session drops retry, permanent errors do not', () => {
    expect(isRetryableSendError(new Error('direct fanout missing signal sessions for all targets'))).toBe(true)
    expect(isRetryableSendError(new Error('query timeout after 20000ms'))).toBe(true)
    expect(isRetryableSendError(new Error('logged out'))).toBe(false)
    expect(isRetryableSendError(new Error('invalid jid'))).toBe(false)
  })
})

describe('stall guards', () => {
  test('pacer: a hung send times out and does not block later sends', async () => {
    const { OutgoingPacer, withTimeout } = await import('../src/ops/pacing')
    const pacer = new OutgoingPacer(0, 0, 50)
    await expect(pacer.schedule(() => new Promise(() => {}))).rejects.toThrow(/timed out/)
    await expect(pacer.schedule(async () => 'ok')).resolves.toBe('ok')
    await expect(withTimeout(new Promise(() => {}), 20, 'x')).rejects.toThrow(/x timed out/)
  })
})
