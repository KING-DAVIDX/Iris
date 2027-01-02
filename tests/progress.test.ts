import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config'
import { createLearnTool } from '../src/tools/learn'
import type { ToolContext } from '../src/tools/types'

describe('tool rounds + self-improvement notice', () => {
  test('default max tool rounds is 150', () => {
    expect(loadConfig({ OWNER_NUMBER: '15550000000' }).maxToolRounds).toBe(150)
  })

  test('learn create/append sends visible review notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-learn-'))
    try {
      const notes: string[] = []
      const ctx = {
        actor: 'owner', isOwner: true, chatJid: 'x',
        audit: { record: () => {} }, confirm: async () => true,
        notify: async (t: string) => { notes.push(t) }
      } as unknown as ToolContext
      const tool = createLearnTool(dir)
      await tool.execute({ action: 'create_skill', name: 'External API Triage', description: 'd', body: 'b' }, ctx)
      await tool.execute({ action: 'append_lesson', skill: 'external-api-triage', lesson: 'l' }, ctx)
      expect(notes).toEqual([
        "💾 Self-improvement review: Skill 'external-api-triage' created",
        "💾 Self-improvement review: Skill 'external-api-triage' patched"
      ])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
