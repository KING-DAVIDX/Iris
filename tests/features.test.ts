import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SkillLoader } from '../src/skills/loader'
import { cronMatches, nextCronRun } from '../src/ops/cron'
import { Scheduler } from '../src/ops/scheduler'
import { Heartbeat } from '../src/ops/heartbeat'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { createLogger } from '../src/log'
import { transcribe, synthesize } from '../src/voice'
import { handleCommand } from '../src/agent/commands'

const dir = mkdtempSync(join(tmpdir(), 'iris-feat-'))
describe('skills loader', () => {
  test('discovers + loads, workspace overrides by first dir', () => {
    const root = join(dir, 'skills'); mkdirSync(join(root, 'sysinfo'), { recursive: true })
    writeFileSync(join(root, 'sysinfo/SKILL.md'), '---\nname: sysinfo\ndescription: Host health\npermissions: exec\n---\nUse uptime.')
    const loader = new SkillLoader([root, join(dir, 'missing')])
    expect(loader.list()[0]?.name).toBe('sysinfo')
    expect(loader.load('sysinfo')).toContain('Use uptime')
    expect(loader.load('nope')).toBeNull()
  })
  test('repo sample skills present', () => {
    const names = new SkillLoader(['./skills']).list().map(s => s.name)
    expect(names).toContain('sysinfo'); expect(names).toContain('channel')
  })
})
describe('cron + scheduler', () => {
  test('matches + next', () => {
    expect(cronMatches('0 9 * * *', new Date(2027, 0, 1, 9, 0))).toBe(true)
    expect(cronMatches('@daily', new Date(2027, 0, 1, 0, 0))).toBe(true)
    expect(nextCronRun('*/15 * * * *', new Date(2027, 0, 1, 9, 7)).getMinutes()).toBe(15)
    expect(() => nextCronRun('bad')).toThrow()
  })
  test('scheduler fires once per minute, persisted', async () => {
    const db = new IrisDb(join(dir, 's.db'))
    db.upsertSchedule({ id: 'j1', chatJid: 'x@s.whatsapp.net', cron: '* * * * *', prompt: 'hi', createdAtMs: 1, enabled: true })
    let runs = 0
    const sched = new Scheduler(db, createLogger('error'), async () => { runs++ })
    const now = new Date(2027, 0, 1, 9, 0)
    await sched.tick(now); await sched.tick(now)
    await new Promise(r => setTimeout(r, 20))
    expect(runs).toBe(1); db.close()
  })
})
describe('heartbeat', () => {
  test('silent on HEARTBEAT_OK, notifies otherwise, no file = silent', async () => {
    const ws = join(dir, 'ws'); mkdirSync(ws, { recursive: true })
    const notes: string[] = []
    const hb = new Heartbeat(ws, 1000, createLogger('error'), async () => 'HEARTBEAT_OK', async t => { notes.push(t) })
    await hb.tick(); expect(notes.length).toBe(0)
    writeFileSync(join(ws, 'HEARTBEAT.md'), 'check disk')
    await hb.tick(); expect(notes.length).toBe(0)
    const hb2 = new Heartbeat(ws, 1000, createLogger('error'), async () => 'Disk 90%', async t => { notes.push(t) })
    await hb2.tick(); expect(notes[0]).toContain('Disk 90%')
  })
})
describe('voice hooks', () => {
  const base = { OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: dir }
  test('unconfigured = null graceful', async () => {
    const c = loadConfig(base, {})
    expect(await transcribe(c, new Uint8Array([1]))).toBeNull()
    expect(await synthesize(c, 'hi')).toBeNull()
  })
  test('whisper + tts command hooks', async () => {
    const c = loadConfig({ ...base, WHISPER_CMD: 'echo transcript-of', TTS_CMD: 'sh -c \'cat > "$1"\' sh' }, {})
    expect(await transcribe(c, new Uint8Array([1, 2]))).toContain('transcript-of')
    const audio = await synthesize(c, 'hello iris')
    expect(new TextDecoder().decode(audio!)).toContain('hello iris')
  })
})
describe('/schedule command', () => {
  test('add/list/delete', async () => {
    const db = new IrisDb(join(dir, 'c.db'))
    const ctx = { chatJid: 'x@s.whatsapp.net', actor: 'x@s.whatsapp.net', db, providers: { listModels: () => ({ active: 'm', models: ['m'] }) } as never, skills: [], confirm: async () => true, logout: async () => {}, stop: () => {}, isOwner: true }
    expect(await handleCommand('/schedule add 0 9 * * * | Morning briefing', ctx)).toContain('✅ Scheduled')
    expect(await handleCommand('/schedule', ctx)).toContain('Morning briefing')
    const id = db.listSchedules()[0]!.id
    expect(await handleCommand(`/schedule delete ${id}`, ctx)).toContain('Deleted')
    db.close()
  })
})
describe('session + memory persistence', () => {
  test('saveHistory appends turns and preserves summary; recall finds older memory', async () => {
    const { SessionManager } = await import('../src/agent/session')
    const { PersonaLoader } = await import('../src/agent/persona')
    const db = new IrisDb(join(dir, 'sess.db'))
    const config = loadConfig({ OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: dir }, {})
    const session = new SessionManager({ db, config, persona: new PersonaLoader(config), providers: {} as never, logger: createLogger('error') })
    db.saveSession('c@s.whatsapp.net', [{ role: 'user', content: 'first' }], 'summary-keep')
    session.saveHistory('c@s.whatsapp.net', [{ role: 'assistant', content: 'second' }])
    const row = db.getSession('c@s.whatsapp.net')
    expect(row.messages.map(m => m.content)).toEqual(['first', 'second'])
    expect(row.summary).toBe('summary-keep')
    db.saveMemory('needle fact', [])
    for (let i = 0; i < 8; i++) db.saveMemory(`filler ${i}`, [])
    expect(db.recallMemory('needle', 3)).toHaveLength(1)
    db.close()
  })
})
