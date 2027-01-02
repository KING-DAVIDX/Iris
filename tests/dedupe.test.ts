import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IrisDb } from '../src/db'

describe('inbound message dedupe', () => {
  test('first claim passes, replay of same id is dropped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-dedupe-'))
    const db = new IrisDb(join(dir, 'iris.db'))
    expect(db.claimInboundMessage('whatsapp', '123@g.us', '3EB0ABC')).toBe(true)
    expect(db.claimInboundMessage('whatsapp', '123@g.us', '3EB0ABC')).toBe(false)
    expect(db.claimInboundMessage('whatsapp', '123@g.us', '3EB0ABC')).toBe(false)
    db.close()
  })

  test('dedupe survives restart (new Db on same file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-dedupe-'))
    const path = join(dir, 'iris.db')
    const db = new IrisDb(path)
    expect(db.claimInboundMessage('whatsapp', '123@s.whatsapp.net', 'MSG1')).toBe(true)
    db.close()
    const reopened = new IrisDb(path)
    expect(reopened.claimInboundMessage('whatsapp', '123@s.whatsapp.net', 'MSG1')).toBe(false)
    reopened.close()
  })

  test('same id in another chat or channel is a different message', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-dedupe-'))
    const db = new IrisDb(join(dir, 'iris.db'))
    expect(db.claimInboundMessage('whatsapp', 'a@g.us', 'X1')).toBe(true)
    expect(db.claimInboundMessage('whatsapp', 'b@g.us', 'X1')).toBe(true)
    expect(db.claimInboundMessage('telegram', 'telegram:1', 'X1')).toBe(true)
    expect(db.claimInboundMessage('telegram', 'telegram:1', 'X1')).toBe(false)
    db.close()
  })

  test('empty or missing ids always pass (cannot dedupe)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-dedupe-'))
    const db = new IrisDb(join(dir, 'iris.db'))
    expect(db.claimInboundMessage('whatsapp', 'a@g.us', '')).toBe(true)
    expect(db.claimInboundMessage('whatsapp', 'a@g.us', undefined)).toBe(true)
    expect(db.claimInboundMessage('whatsapp', 'a@g.us', null)).toBe(true)
    db.close()
  })
})
