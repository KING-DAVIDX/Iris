import { describe, expect, test } from 'bun:test'
import { PersonaLoader } from '../src/agent/persona'
import { loadConfig } from '../src/config'

describe('identity grounding', () => {
  test('system prompt grounds Iris identity before persona files', () => {
    const config = loadConfig({ OWNER_NUMBER: '15550000000' } as NodeJS.ProcessEnv)
    const prompt = new PersonaLoader(config).buildSystemPrompt('Owner', [])
    expect(prompt).toContain('KING-DAVIDX/Iris')
    expect(prompt).toContain('Never claim you were developed by NVIDIA')
    expect(prompt.indexOf('Identity (ground truth)')).toBeLessThan(prompt.indexOf('You are Iris, a lightweight'))
  })
})
