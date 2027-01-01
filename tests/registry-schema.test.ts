import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createSubagentTool } from '../src/agent/subagent'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { SkillLoader } from '../src/skills/loader'
import { createExecTool } from '../src/tools/exec'
import { createFsTool } from '../src/tools/fs'
import { createMemoryTool } from '../src/tools/memory'
import { ToolRegistry, zodToJsonSchema } from '../src/tools/registry'
import { createScheduleTool } from '../src/tools/schedule'
import { createSkillTool } from '../src/tools/skill'
import { createVoiceTool } from '../src/tools/voice'
import { createWebTool } from '../src/tools/web'
import { createWhatsAppChannelTool } from '../src/tools/whatsapp/channel'
import { createWhatsAppGroupTool } from '../src/tools/whatsapp/group'
import { createWhatsAppMediaTool } from '../src/tools/whatsapp/media'
import { createWhatsAppMessageTool } from '../src/tools/whatsapp/message'
import { createWhatsAppProfileTool } from '../src/tools/whatsapp/profile'
import { createWhatsAppStatusTool } from '../src/tools/whatsapp/status'

describe('zodToJsonSchema', () => {
  test('object shape() is called: properties + required populated', () => {
    const schema = zodToJsonSchema(
      z.object({
        action: z.enum(['fetch', 'search']).describe('fetch a URL, or search'),
        query: z.string().max(500).optional().describe('Search query'),
        limit: z.number().int().min(1).max(10).optional()
      })
    )
    expect(schema.type).toBe('object')
    expect(schema.required).toEqual(['action'])
    const props = schema.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(props)).toEqual(['action', 'query', 'limit'])
    expect(props.action).toEqual({
      type: 'string',
      enum: ['fetch', 'search'],
      description: 'fetch a URL, or search'
    })
    expect(props.query).toEqual({ type: 'string', description: 'Search query' })
    expect(props.limit).toEqual({ type: 'integer' })
  })

  test('optional/default wrappers unwrap to inner type', () => {
    const schema = zodToJsonSchema(
      z.object({
        flag: z.boolean().optional(),
        count: z.number().default(5),
        tags: z.array(z.string()).optional().describe('Tags'),
        nested: z.object({ x: z.string(), y: z.number().optional() }).optional()
      })
    )
    expect(schema.required).toEqual([])
    const props = schema.properties as Record<string, Record<string, unknown>>
    expect(props.flag).toEqual({ type: 'boolean' })
    expect(props.count).toEqual({ type: 'number' })
    expect(props.tags).toEqual({ type: 'array', items: { type: 'string' }, description: 'Tags' })
    expect(props.nested?.type).toBe('object')
    expect(props.nested?.required).toEqual(['x'])
    expect(Object.keys(props.nested?.properties as object)).toEqual(['x', 'y'])
  })

  test('every registered tool advertises non-empty properties', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-schema-'))
    const config = loadConfig(
      { OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir, IRIS_WORKSPACE_DIR: join(dir, 'ws') },
      {}
    )
    const db = new IrisDb(join(dir, 'iris.db'))
    const registry = new ToolRegistry(config)
    for (const tool of [
      createMemoryTool(db),
      createExecTool(config),
      createFsTool(config),
      createWebTool(),
      createSkillTool(new SkillLoader(config.skillsDirs)),
      createScheduleTool(db),
      createVoiceTool(config),
      createWhatsAppMessageTool(),
      createWhatsAppChannelTool(),
      createWhatsAppStatusTool(),
      createWhatsAppGroupTool(),
      createWhatsAppProfileTool(),
      createWhatsAppMediaTool([dir]),
      createSubagentTool({
        providers: {} as never,
        tools: registry,
        systemPrompt: () => ''
      })
    ]) {
      registry.register(tool as never)
    }
    const specs = registry.specs()
    expect(specs.length).toBe(14)
    for (const spec of specs) {
      const props = (spec.parameters as { properties?: object }).properties ?? {}
      expect(Object.keys(props).length).toBeGreaterThan(0)
    }
    const web = specs.find((s) => s.name === 'web')
    expect(Object.keys((web?.parameters as { properties: object }).properties)).toEqual([
      'action',
      'url',
      'query',
      'limit'
    ])
    db.close()
  })
})
