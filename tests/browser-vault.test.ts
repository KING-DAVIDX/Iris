import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateVaultKey, Vault } from '../src/security/vault'
import {
  createBrowserTool,
  findChromium,
  isBlockedBrowserUrl,
  parseMemAvailableMb,
  readMemAvailableMb
} from '../src/tools/browser'
import type { ToolContext } from '../src/tools/types'
import { createVaultTool } from '../src/tools/vault'

const dir = mkdtempSync(join(tmpdir(), 'iris-browser-vault-'))

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

interface AuditEntry {
  action: string
  target: string
  allowed: boolean
  detail: Record<string, unknown>
}

function fakeCtx(overrides: Partial<ToolContext> = {}): { ctx: ToolContext; audit: AuditEntry[] } {
  const audit: AuditEntry[] = []
  const ctx = {
    actor: '15550000000@s.whatsapp.net',
    isOwner: true,
    chatJid: '15550000000@s.whatsapp.net',
    audit: {
      record: (entry: AuditEntry) => audit.push(entry)
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    transport: {},
    confirm: async () => true,
    raw: {},
    ...overrides
  } as unknown as ToolContext
  return { ctx, audit }
}

describe('vault', () => {
  test('generateVaultKey makes a base64 32-byte key', () => {
    const key = generateVaultKey()
    expect(key).toHaveLength(44)
    expect(Buffer.from(key, 'base64')).toHaveLength(32)
    expect(generateVaultKey()).not.toBe(key)
  })

  test('roundtrip, list names only, persistence, 0600, no plaintext on disk', () => {
    const file = join(dir, 'vault.json')
    const key = generateVaultKey()
    const vault = new Vault(file, key)
    expect(vault.list()).toEqual([])
    vault.set('GITHUB_TOKEN', 'ghp_secret-value-123')
    vault.set('api.key', 'another-secret')
    expect(vault.get('GITHUB_TOKEN')).toBe('ghp_secret-value-123')
    expect(vault.has('api.key')).toBe(true)
    expect(vault.has('missing')).toBe(false)
    expect(vault.get('missing')).toBeUndefined()
    expect(vault.list()).toEqual(['GITHUB_TOKEN', 'api.key'])

    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).not.toContain('ghp_secret-value-123')
    expect(onDisk).not.toContain('another-secret')
    const parsed = JSON.parse(onDisk) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(['data', 'iv', 'salt', 'tag', 'version'])
    expect(parsed.version).toBe(1)
    expect(statSync(file).mode & 0o777).toBe(0o600)

    const reopened = new Vault(file, key)
    expect(reopened.get('GITHUB_TOKEN')).toBe('ghp_secret-value-123')
    expect(reopened.list()).toEqual(['GITHUB_TOKEN', 'api.key'])
    expect(reopened.delete('api.key')).toBe(true)
    expect(reopened.delete('api.key')).toBe(false)
    expect(new Vault(file, key).list()).toEqual(['GITHUB_TOKEN'])
  })

  test('wrong key and wrong passphrase are rejected', () => {
    const file = join(dir, 'vault-wrong.json')
    const vault = new Vault(file, generateVaultKey())
    vault.set('TOKEN', 'value')
    expect(() => new Vault(file, generateVaultKey())).toThrow('wrong IRIS_VAULT_KEY')
    expect(() => new Vault(file, 'not the passphrase')).toThrow('wrong IRIS_VAULT_KEY')

    const passFile = join(dir, 'vault-pass.json')
    const byPassphrase = new Vault(passFile, 'correct horse battery staple')
    byPassphrase.set('TOKEN', 'pass-value')
    expect(new Vault(passFile, 'correct horse battery staple').get('TOKEN')).toBe('pass-value')
    expect(() => new Vault(passFile, 'correct horse battery staple!')).toThrow(
      'wrong IRIS_VAULT_KEY'
    )
  })

  test('missing key throws a setup message instead of deriving one', () => {
    expect(() => new Vault(join(dir, 'vault-nokey.json'), '')).toThrow('IRIS_VAULT_KEY')
    expect(() => new Vault(join(dir, 'vault-nokey.json'), '   ')).toThrow('not configured')
  })

  test('invalid names are rejected', () => {
    const vault = new Vault(join(dir, 'vault-names.json'), generateVaultKey())
    expect(() => vault.set('', 'x')).toThrow('Invalid vault name')
    expect(() => vault.set('has space', 'x')).toThrow('Invalid vault name')
    expect(() => vault.set('../escape', 'x')).toThrow('Invalid vault name')
  })
})

describe('vault tool', () => {
  test('confirm gates, names-only list, value never audited', async () => {
    const tool = createVaultTool({ dataDir: join(dir, 'tool-data'), masterKey: generateVaultKey() })
    expect(tool.name).toBe('vault')
    expect(tool.permission).toBe('vault')
    expect(tool.ownerOnly).toBe(true)

    const { ctx, audit } = fakeCtx()
    expect(await tool.execute({ action: 'list' }, ctx)).toContain('empty')
    expect(
      await tool.execute({ action: 'set', name: 'MY_TOKEN', value: 's3cr3t-value' }, ctx)
    ).toContain('stored')
    const listed = await tool.execute({ action: 'list' }, ctx)
    expect(listed).toContain('MY_TOKEN')
    expect(listed).not.toContain('s3cr3t-value')
    expect(await tool.execute({ action: 'get', name: 'MY_TOKEN' }, ctx)).toContain(
      's3cr3t-value'
    )
    expect(JSON.stringify(audit)).not.toContain('s3cr3t-value')

    const denied = fakeCtx({ confirm: async () => false })
    expect(await tool.execute({ action: 'get', name: 'MY_TOKEN' }, denied.ctx)).toContain(
      'Cancelled'
    )
    expect(
      await tool.execute({ action: 'set', name: 'OTHER', value: 'x' }, denied.ctx)
    ).toContain('Cancelled')
    expect(await tool.execute({ action: 'delete', name: 'MY_TOKEN' }, denied.ctx)).toContain(
      'Cancelled'
    )
    expect(await tool.execute({ action: 'list' }, ctx)).toContain('MY_TOKEN')

    const nonOwner = fakeCtx({ isOwner: false })
    expect(await tool.execute({ action: 'list' }, nonOwner.ctx)).toContain('owner-only')
    expect(await tool.execute({ action: 'delete', name: 'MY_TOKEN' }, ctx)).toContain('deleted')
    expect(await tool.execute({ action: 'get', name: 'MY_TOKEN' }, ctx)).toContain('No secret')
  })

  test('unconfigured vault reports setup instead of crashing', async () => {
    const tool = createVaultTool({ dataDir: join(dir, 'no-key'), masterKey: '' })
    const { ctx } = fakeCtx()
    expect(await tool.execute({ action: 'list' }, ctx)).toContain('IRIS_VAULT_KEY')
  })
})

describe('browser URL guard', () => {
  test('blocks private, local and non-http URLs', () => {
    const blocked = [
      'http://localhost/',
      'http://localhost:8088/health',
      'https://foo.localhost/',
      'http://127.0.0.1/',
      'http://127.1/admin',
      'http://2130706433/', // decimal 127.0.0.1, URL parser normalizes
      'http://0x7f000001/',
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/', // normalizes to ::ffff:7f00:1
      'http://[::ffff:10.0.0.1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://printer.local/',
      'http://db.internal/',
      'http://router/', // single-label intranet host
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      'chrome://settings',
      'about:blank',
      'ftp://example.com/',
      'not a url',
      ''
    ]
    for (const url of blocked) {
      expect(isBlockedBrowserUrl(url, false)).toBe(true)
    }
  })

  test('allows public URLs', () => {
    const allowed = [
      'https://example.com/',
      'https://sub.example.co.uk/path?q=1#frag',
      'http://8.8.8.8/',
      'http://172.32.0.1/', // just outside 172.16/12
      'https://[2606:4700:4700::1111]/',
      'http://[::ffff:8.8.8.8]/'
    ]
    for (const url of allowed) {
      expect(isBlockedBrowserUrl(url, false)).toBe(false)
    }
  })

  test('allowLocal lifts the private block but not the scheme block', () => {
    expect(isBlockedBrowserUrl('http://127.0.0.1:3000/', true)).toBe(false)
    expect(isBlockedBrowserUrl('http://localhost/', true)).toBe(false)
    expect(isBlockedBrowserUrl('file:///etc/passwd', true)).toBe(true)
    expect(isBlockedBrowserUrl('javascript:alert(1)', true)).toBe(true)
  })
})

describe('browser helpers', () => {
  test('findChromium honours IRIS_CHROMIUM_PATH and PATH', () => {
    expect(findChromium({ IRIS_CHROMIUM_PATH: process.execPath })).toBe(process.execPath)
    expect(findChromium({ IRIS_CHROMIUM_PATH: join(dir, 'no-such-binary') })).toBeNull()

    const fakeBin = join(dir, 'bin')
    mkdirSync(fakeBin, { recursive: true })
    const fakeChromium = join(fakeBin, 'chromium')
    writeFileSync(fakeChromium, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeChromium, 0o755)
    expect(findChromium({ PATH: fakeBin })).toBe(fakeChromium)
    expect(findChromium({ IRIS_CHROMIUM_PATH: 'chromium', PATH: fakeBin })).toBe(fakeChromium)
  })

  test('parseMemAvailableMb', () => {
    expect(parseMemAvailableMb('MemTotal: 8000000 kB\nMemAvailable:  1536000 kB\n')).toBe(1500)
    expect(parseMemAvailableMb('MemTotal: 8000000 kB\n')).toBeNull()
    expect(parseMemAvailableMb('')).toBeNull()
  })

  test('tool metadata and gates that must not launch a browser', async () => {
    const tool = createBrowserTool({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'workspace'),
      allowLocal: false
    })
    expect(tool.name).toBe('browser')
    expect(tool.permission).toBe('browser')
    expect(tool.ownerOnly).toBe(true)

    const { ctx } = fakeCtx()
    expect(await tool.execute({ action: 'goto', url: 'http://127.0.0.1:8088/' }, ctx)).toContain(
      'Blocked'
    )
    expect(await tool.execute({ action: 'goto', url: 'file:///etc/passwd' }, ctx)).toContain(
      'Blocked'
    )
    expect(await tool.execute({ action: 'text' }, ctx)).toContain('goto')
    expect(await tool.execute({ action: 'close' }, ctx)).toContain('not open')

    const denied = fakeCtx({ confirm: async () => false })
    expect(
      await tool.execute({ action: 'eval', script: 'document.title' }, denied.ctx)
    ).toContain('Cancelled')

    const nonOwner = fakeCtx({ isOwner: false })
    expect(
      await tool.execute({ action: 'goto', url: 'https://example.com/' }, nonOwner.ctx)
    ).toContain('owner-only')
  })
})

// Real Chromium drive-through, only where a binary exists and RAM allows.
// Serves a local page and opts into allowLocal for this session only.
const chromium = findChromium()
const freeMb = readMemAvailableMb()
const canDriveBrowser = !process.env.CI && chromium !== null && (freeMb === null || freeMb >= 400)

describe.skipIf(!canDriveBrowser)('browser integration (local page)', () => {
  test(
    'goto/text/type/click/eval/screenshot/close',
    async () => {
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === '/done') {
            return new Response('<title>Done</title><body>finished page</body>', {
              headers: { 'content-type': 'text/html' }
            })
          }
          return new Response(
            `<title>Test Page</title><body><h1>Hello Iris</h1>` +
              `<input id="name" /><button id="go" onclick="location.href='/done'">Go</button></body>`,
            { headers: { 'content-type': 'text/html' } }
          )
        }
      })
      const workspaceDir = join(dir, 'integration-workspace')
      const tool = createBrowserTool({
        dataDir: join(dir, 'integration-data'),
        workspaceDir,
        allowLocal: true,
        idleMs: 5_000
      })
      const { ctx } = fakeCtx()
      try {
        const base = `http://127.0.0.1:${server.port}`
        const opened = await tool.execute({ action: 'goto', url: `${base}/` }, ctx)
        expect(opened).toContain('Test Page')
        expect(opened).toContain('Hello Iris')

        expect(await tool.execute({ action: 'text' }, ctx)).toContain('Hello Iris')
        expect(
          await tool.execute({ action: 'type', selector: '#name', text: 'King' }, ctx)
        ).toContain('typed 4 chars')
        expect(
          await tool.execute({ action: 'eval', script: `document.querySelector('#name').value` }, ctx)
        ).toContain('King')

        const shot = await tool.execute({ action: 'screenshot' }, ctx)
        const match = /Screenshot saved: (\S+\.png)/.exec(shot)
        expect(match?.[1]).toBeTruthy()
        const pngPath = match?.[1] ?? ''
        expect(pngPath.startsWith(join(workspaceDir, 'browser'))).toBe(true)
        expect(existsSync(pngPath)).toBe(true)
        expect(readFileSync(pngPath).subarray(0, 4)).toEqual(
          Buffer.from([0x89, 0x50, 0x4e, 0x47])
        )

        expect(await tool.execute({ action: 'click', selector: '#go' }, ctx)).toContain(
          'finished page'
        )
        expect(await tool.execute({ action: 'close' }, ctx)).toContain('closed')
        expect(await tool.execute({ action: 'text' }, ctx)).toContain('goto')
      } finally {
        await tool.execute({ action: 'close' }, ctx).catch(() => undefined)
        server.stop(true)
      }
    },
    60_000
  )
})
