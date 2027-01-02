import { describe, expect, test } from 'bun:test'
import { IrisDb } from '../src/db'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
function tmpDb(){return new IrisDb(join(mkdtempSync(join(tmpdir(),'iris-')),'t.db'))}
describe('fts + identity',()=>{
  test('memory FTS recall + session search',()=>{
    const db=tmpDb(); db.saveMemory('King prefers liquid glass UI',['ui'])
    db.saveMemory('unrelated note')
    expect(db.recallMemory('liquid glass')[0]?.text).toContain('liquid glass')
    db.saveSession('tg:1',[{role:'user',content:'deploy the browser tool tomorrow'}],'')
    expect(db.searchSessions('browser')[0]?.chatJid).toBe('tg:1')
    db.clearAllSessions(); expect(db.searchSessions('browser')).toHaveLength(0); db.close()
  })
  test('identity link roles',()=>{
    const db=tmpDb(); expect(db.identityRole('telegram','42')).toBeNull()
    db.linkIdentity('telegram','42','owner','King')
    expect(db.identityRole('telegram','42')).toBe('owner')
    db.linkIdentity('discord','7','guest'); expect(db.listIdentities()).toHaveLength(2)
    expect(db.unlinkIdentity('discord','7')).toBe(true); db.close()
  })
})
