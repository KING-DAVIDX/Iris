import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { createLogger } from '../src/log'
import { AuditLog } from '../src/security/audit'
import { createExecTool, isApprovedCommand, isDestructiveCommand } from '../src/tools/exec'
import { createFsTool, resolveAllowedPath } from '../src/tools/fs'
import type { ToolContext } from '../src/tools/types'
import { assertPublicUrl, createWebTool, htmlToText, isPrivateIp, parseDuckDuckGo } from '../src/tools/web'
import type { WhatsAppPort } from '../src/transport/port'

const dir = mkdtempSync(join(tmpdir(), 'iris-tools-'))
const workspace = join(dir, 'workspace')
const db = new IrisDb(join(dir, 'iris.db'))
const logger = createLogger('error')
const audit = new AuditLog(db, join(dir, 'audit.jsonl'), logger)
const config = loadConfig(
  { OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: workspace },
  {}
)

const fakeTransport = {
  kind: 'zapo', raw: {}, ownJids: () => []
} as unknown as WhatsAppPort

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    actor: '15550000000@s.whatsapp.net',
    isOwner: true,
    chatJid: '15550000000@s.whatsapp.net',
    audit,
    log: logger,
    transport: fakeTransport,
    confirm: async () => true,
    raw: {},
    ...overrides
  }
}

afterAll(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('exec tool', () => {
  const exec = createExecTool(config)
  test('approved command runs without confirm', async () => {
    let asked = false
    const out = await exec.execute(
      { command: 'echo hello-iris' },
      ctx({ confirm: async () => { asked = true; return true } })
    )
    // echo is not on default approved list -> confirm path; use uptime instead below
    expect(out).toContain('hello-iris')
    expect(asked).toBe(true)
    const out2 = await exec.execute({ command: 'uptime' }, ctx({
      confirm: async () => { throw new Error('should not ask') }
    }))
    expect(out2).toContain('Exit 0')
  })
  test('non-owner denied', async () => {
    expect(await exec.execute({ command: 'uptime' }, ctx({ isOwner: false }))).toContain('owner-only')
  })
  test('destructive denied when owner says no', async () => {
    const out = await exec.execute(
      { command: 'rm -rf /tmp/whatever' },
      ctx({ confirm: async () => false })
    )
    expect(out).toContain('Cancelled')
  })
  test('timeout kills command', async () => {
    const out = await exec.execute({ command: 'sleep 5', timeoutMs: 1000 }, ctx())
    expect(out).toContain('Timed out')
  })
  test('classification helpers', () => {
    expect(isDestructiveCommand('sudo reboot')).toBe(true)
    expect(isDestructiveCommand('mv a b')).toBe(true)
    expect(isDestructiveCommand('uptime')).toBe(false)
    expect(isApprovedCommand('git status', config.execApproved)).toBe(true)
    expect(isApprovedCommand('uptime; rm x', config.execApproved)).toBe(false)
    expect(isApprovedCommand('ls\nid', config.execApproved)).toBe(false)
    expect(isApprovedCommand('cat x > y', config.execApproved)).toBe(false)
  })
})

describe('fs tool', () => {
  const fs = createFsTool(config)
  test('write/read/edit/list roundtrip', async () => {
    expect(await fs.execute({ action: 'write', path: 'notes/a.txt', content: 'hello world' }, ctx())).toContain('✅')
    expect(await fs.execute({ action: 'read', path: 'notes/a.txt' }, ctx())).toBe('hello world')
    expect(await fs.execute({ action: 'edit', path: 'notes/a.txt', oldText: 'world', newText: 'Iris' }, ctx())).toContain('✅')
    expect(await fs.execute({ action: 'read', path: 'notes/a.txt' }, ctx())).toBe('hello Iris')
    expect(await fs.execute({ action: 'list', path: 'notes' }, ctx())).toContain('a.txt')
  })
  test('overwrite + delete need confirm', async () => {
    const no = ctx({ confirm: async () => false })
    expect(await fs.execute({ action: 'write', path: 'notes/a.txt', content: 'x' }, no)).toContain('Cancelled')
    expect(await fs.execute({ action: 'delete', path: 'notes/a.txt' }, no)).toContain('Cancelled')
    expect(existsSync(join(workspace, 'notes/a.txt'))).toBe(true)
    expect(await fs.execute({ action: 'delete', path: 'notes/a.txt' }, ctx())).toContain('🗑️')
  })
  test('traversal + symlink escape denied', async () => {
    expect(await fs.execute({ action: 'read', path: '../iris.db' }, ctx())).toContain('Denied')
    expect(await fs.execute({ action: 'read', path: '/etc/passwd' }, ctx())).toContain('Denied')
    writeFileSync(join(dir, 'secret.txt'), 'secret')
    symlinkSync(join(dir, 'secret.txt'), join(workspace, 'link.txt'))
    expect(resolveAllowedPath([workspace], workspace, 'link.txt')).toBeNull()
    expect(await fs.execute({ action: 'read', path: 'link.txt' }, ctx())).toContain('Denied')
  })
  test('non-owner denied', async () => {
    expect(await fs.execute({ action: 'list', path: '.' }, ctx({ isOwner: false }))).toContain('owner-only')
  })
})

describe('web tool', () => {
  const web = createWebTool()
  test('SSRF guards', async () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true)
    expect(isPrivateIp('192.168.1.1')).toBe(true)
    expect(isPrivateIp('8.8.8.8')).toBe(false)
    expect(isPrivateIp('::1')).toBe(true)
    expect(isPrivateIp('::ffff:172.16.0.1')).toBe(true)
    expect(isPrivateIp('::ffff:8.8.8.8')).toBe(false)
    await expect(assertPublicUrl('http://127.0.0.1:8088/')).rejects.toThrow('Blocked')
    await expect(assertPublicUrl('http://localhost/')).rejects.toThrow('Blocked')
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow('http')
    await expect(web.execute({ action: 'fetch', url: 'http://169.254.169.254/latest/meta-data' }, ctx()))
      .rejects.toThrow('Blocked')
  })
  test('html to text + DDG parse', () => {
    expect(htmlToText('<p>Hello <b>King</b></p><script>x()</script>')).toBe('Hello King')
    const html = `<div class="result__body"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F">Example</a><a class="result__snippet">A snippet</a></div>`
    const results = parseDuckDuckGo(html, 5)
    expect(results).toEqual([{ title: 'Example', url: 'https://example.com/', snippet: 'A snippet' }])
  })
  test('permissions', () => {
    expect(createExecTool(config).permission).toBe('exec')
    expect(createFsTool(config).permission).toBe('fs')
    expect(web.permission).toBe('network')
  })
})
