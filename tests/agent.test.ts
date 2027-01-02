import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCommand, isYoloOn } from '../src/agent/commands'
import { AgentLoop } from '../src/agent/loop'
import { PersonaLoader } from '../src/agent/persona'
import { SessionManager } from '../src/agent/session'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { createLogger } from '../src/log'
import { OutgoingPacer } from '../src/ops/pacing'
import { OpenAICompatibleProvider } from '../src/providers/openai'
import { ProviderManager } from '../src/providers/manager'
import { AuditLog } from '../src/security/audit'
import { ToolRegistry } from '../src/tools/registry'
import { createMemoryTool } from '../src/tools/memory'
import type { WhatsAppPort } from '../src/transport/port'

const sent: Array<{ to: string; text: string; options?: { quote?: unknown } }> = []
let callCount = 0
let server: ReturnType<typeof Bun.serve>

const fakeTransport = {
  kind: 'zapo' as const,
  connect: async () => undefined,
  disconnect: async () => undefined,
  logout: async () => undefined,
  on: () => () => undefined,
  sendText: async (to: string, text: string, options?: { quote?: unknown }) => {
    sent.push({ to, text, options })
    return 'msg_id'
  },
  sendComposing: async () => undefined,
  setPresenceAvailable: async () => undefined,
  sendReceipt: async () => undefined,
  downloadMedia: async () => new Uint8Array(),
  ownJids: () => ['15559999999@s.whatsapp.net', '999888777@lid'],
  raw: {}
} satisfies WhatsAppPort

const dir = mkdtempSync(join(tmpdir(), 'iris-test-'))
const db = new IrisDb(join(dir, 'iris.db'))
const logger = createLogger('error')
const audit = new AuditLog(db, join(dir, 'audit.jsonl'), logger)

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        messages: Array<{ role: string; content: string; tool_call_id?: string }>
        tools?: unknown[]
      }
      callCount++
      const hasToolResult = body.messages.some((m) => m.role === 'tool')
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user')
      if (!hasToolResult && lastUser?.content.includes('remember')) {
        return Response.json({
          model: 'mock-model',
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'memory',
                      arguments: JSON.stringify({
                        action: 'save',
                        text: 'Owner likes concise answers',
                        tags: ['preference']
                      })
                    }
                  }
                ]
              }
            }
          ]
        })
      }
      return Response.json({
        model: 'mock-model',
        choices: [
          {
            message: {
              role: 'assistant',
              content: `ack: ${lastUser?.content ?? ''}`
            }
          }
        ]
      })
    }
  })
})

afterAll(() => {
  server.stop(true)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeRuntime(overrides: Record<string, string | undefined> = {}) {
  const config = loadConfig(
    {
      OWNER_NUMBER: '15550000000',
      AI_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
      AI_API_KEY: 'test-key',
      AI_MODEL: 'mock-model',
      IRIS_DATA_DIR: dir,
      IRIS_WORKSPACE_DIR: dir,
      IRIS_LOG_LEVEL: 'error',
      IRIS_OUTGOING_MIN_DELAY_MS: '0',
      IRIS_OUTGOING_JITTER_MS: '0',
      ...overrides
    },
    {}
  )
  const providers = new ProviderManager(config, db, logger)
  const tools = new ToolRegistry(config)
  tools.register(createMemoryTool(db))
  const persona = new PersonaLoader(config)
  const session = new SessionManager({ db, config, persona, providers, logger })
  const agent = new AgentLoop({
    session,
    providers,
    tools,
    transport: fakeTransport,
    pacer: new OutgoingPacer(0, 0),
    audit,
    log: logger,
    maxRounds: config.maxToolRounds,
    confirm: async () => true,
    isOwner: (actor: string) => actor === '15550000000@s.whatsapp.net'
  })
  return { config, providers, tools, session, agent }
}

describe('providers and agent loop (live HTTP against local OpenAI-compatible server)', () => {
  test('provider parses tool calls and text', async () => {
    const provider = new OpenAICompatibleProvider({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey: 'k',
      model: 'mock-model'
    })
    const res = await provider.chat(
      [{ role: 'user', content: 'remember this' }],
      [{ name: 'memory', description: 'memory', parameters: { type: 'object' } }]
    )
    expect(res.toolCalls).toHaveLength(1)
    expect(res.toolCalls[0]?.name).toBe('memory')
  })

  test('tool loop executes memory tool and feeds result back', async () => {
    sent.length = 0
    callCount = 0
    const { agent } = makeRuntime()
    await agent.run('15550000000@s.whatsapp.net', '15550000000@s.whatsapp.net', 'remember this')
    expect(callCount).toBe(2)
    expect(sent.some((m) => m.text === 'ack: remember this')).toBe(true)
    expect(db.recallMemory('concise')).toHaveLength(1)
    expect(db.getSession('15550000000@s.whatsapp.net').messages.length).toBeGreaterThan(1)
  })

  test('group reply quotes triggering message; DM does not', async () => {
    sent.length = 0
    const { agent } = makeRuntime()
    const quote = { key: { id: 'trigger1' } }
    await agent.run('15550000000@s.whatsapp.net', '120363@g.us', 'hello group', { quote })
    expect(sent.at(-1)?.options?.quote).toBe(quote)
    sent.length = 0
    await agent.run('15550000000@s.whatsapp.net', '15550000000@s.whatsapp.net', 'hello dm')
    expect(sent.at(-1)?.options).toBeUndefined()
  })

  test('denied tool is fed back to the model', async () => {
    sent.length = 0
    db.resetSession('15550000000@s.whatsapp.net')
    const { agent, config } = makeRuntime({ IRIS_TOOL_PERMISSIONS: 'exec' })
    expect(config.toolPermissions.has('memory')).toBe(false)
    await agent.run('15550000000@s.whatsapp.net', '15550000000@s.whatsapp.net', 'remember denied')
    expect(sent.some((m) => m.text.includes('ack:'))).toBe(true)
    const history = db.getSession('15550000000@s.whatsapp.net').messages
    const denied = history.find(
      (m) => m.role === 'tool' && m.content.includes('Denied')
    )
    expect(denied, JSON.stringify(history)).toBeDefined()
  })

  test('session compaction summarizes older messages', async () => {
    const { session } = makeRuntime({
      IRIS_COMPACT_AFTER_MESSAGES: '4',
      IRIS_COMPACT_KEEP_RECENT: '2'
    })
    const chat = 'compaction@s.whatsapp.net'
    db.saveSession(
      chat,
      [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c' },
        { role: 'assistant', content: 'd' }
      ],
      ''
    )
    const msgs = await session.buildMessages(chat, 'e')
    expect(db.getSession(chat).summary.length).toBeGreaterThan(0)
    expect(msgs.some((m) => m.content.includes('Earlier conversation summary'))).toBe(true)
  })

  test('basic slash commands', async () => {
    const { config, providers } = makeRuntime()
    const common = {
      chatJid: '15550000000@s.whatsapp.net',
      actor: '15550000000@s.whatsapp.net',
      db,
      providers,
      skills: ['sysinfo'],
      isOwner: true,
      confirm: async () => true,
      logout: async () => undefined,
      stop: () => undefined
    }
    expect(await handleCommand('/help', common)).toContain('/model')
    expect(await handleCommand('/skills', common)).toContain('sysinfo')
    expect(await handleCommand('/status', common)).toContain('RAM')
    expect(await handleCommand('/model mock-model', common)).toContain('Switched')
    expect(await handleCommand('/new', common)).toContain('✅')
    expect(await handleCommand('/status', common)).toContain('🟢')
    expect(await handleCommand('/welcome', common)).toContain('I’m Iris')
    expect(await handleCommand('/help', common)).toContain('/welcome')
    expect(await handleCommand('/chicken', common)).toBe('❓ Unknown command /chicken — try /help')
    expect(await handleCommand('hello', common)).toBeNull()
    expect(config.owner.phoneJid).toBe('15550000000@s.whatsapp.net')
  })

  test('/yolo explains, confirms, persists, off disables; owner only', async () => {
    const { providers } = makeRuntime()
    let asked = ''
    const common = {
      chatJid: '15550000000@s.whatsapp.net', actor: '15550000000@s.whatsapp.net',
      db, providers, skills: [], isOwner: true,
      confirm: async (d: string) => { asked = d; return true },
      logout: async () => undefined, stop: () => undefined
    }
    expect(await handleCommand('/status', common)).toContain('⚡ YOLO: off')
    expect(await handleCommand('/yolo', common)).toContain('YOLO on')
    expect(asked).toContain('No permission asks')
    expect(asked).toContain('Risk')
    expect(isYoloOn(db, common.actor)).toBe(true)
    expect(await handleCommand('/status', common)).toContain('⚡ YOLO: on')
    expect(await handleCommand('/help', common)).toContain('/yolo')
    expect(await handleCommand('/welcome', common)).toContain('/yolo')
    expect(await handleCommand('/yolo off', common)).toContain('YOLO off')
    expect(isYoloOn(db, common.actor)).toBe(false)
    const no = { ...common, confirm: async () => false }
    expect(await handleCommand('/yolo', no)).toContain('not enabled')
    expect(isYoloOn(db, common.actor)).toBe(false)
    expect(await handleCommand('/yolo', { ...common, isOwner: false })).toContain('Denied')
  })
})

describe('keyless freellm default', () => {
  test('no AI env -> freellm free-ai defaults', () => {
    const c = loadConfig({ OWNER_NUMBER: '15550000000' }, {})
    expect(c.env.AI_BASE_URL).toBe('https://api.apisfreellm.com/v1')
    expect(c.env.IRIS_VOICE_REPLY).toBe('off') // text by default; voice only on request
    expect(c.env.AI_MODEL).toBe('free-ai')
    expect(c.env.AI_API_KEY).toBe('')
  })
  test('blank AI env (copied .env.example) -> freellm defaults', () => {
    const c = loadConfig({ OWNER_NUMBER: '15550000000', AI_BASE_URL: '', AI_MODEL: '' }, {})
    expect(c.env.AI_BASE_URL).toContain('apisfreellm.com')
    expect(c.env.AI_MODEL).toBe('free-ai')
  })
  test('user provider overrides; freellm still listed', () => {
    const c = loadConfig({ OWNER_NUMBER: '15550000000', AI_BASE_URL: 'https://example.com/v1', AI_MODEL: 'my-model', AI_API_KEY: 'x', IRIS_DATA_DIR: dir }, {})
    const pm = new ProviderManager(c, db, logger)
    const listing = pm.listModels()
    expect(listing.models).toContain('my-model')
    expect(listing.models).toContain('freellm:free-ai')
    expect(pm.switchModel('freellm:free-ai')).toBe('freellm:free-ai')
  })
})

import { gateMessage } from '../src/agent/gating'
import { createWhatsAppChannelTool } from '../src/tools/whatsapp/channel'
import { createWhatsAppGroupTool } from '../src/tools/whatsapp/group'
import { createWhatsAppMediaTool } from '../src/tools/whatsapp/media'
import { createWhatsAppMessageTool } from '../src/tools/whatsapp/message'
import { createWhatsAppProfileTool } from '../src/tools/whatsapp/profile'
import { createWhatsAppStatusTool } from '../src/tools/whatsapp/status'

describe('group gating', () => {
  const own = ['15559999999@s.whatsapp.net', '999888777@lid']
  test('DM always responds', () => {
    expect(gateMessage({ isGroup: false, text: 'hi', ownJids: own }).respond).toBe(true)
  })
  test('owner group message to others ignored', () => {
    const g = gateMessage({ isGroup: true, text: 'see you at 5', ownJids: own })
    expect(g.respond).toBe(false)
    expect(g.via).toBe('group_ignored')
  })
  test('@mention responds', () => {
    expect(gateMessage({ isGroup: true, text: '@999888777 hi', mentions: ['999888777@lid'], ownJids: own }).via).toBe('mention')
  })
  test('name Iris responds, substring does not', () => {
    expect(gateMessage({ isGroup: true, text: 'Iris, check this', ownJids: own }).via).toBe('name')
    expect(gateMessage({ isGroup: true, text: 'irises are flowers', ownJids: own }).respond).toBe(false)
  })
  test('reply to Iris responds', () => {
    expect(gateMessage({ isGroup: true, text: 'yes do it', quotedParticipant: '15559999999:3@s.whatsapp.net', ownJids: own }).via).toBe('reply')
  })
  test('owner group commands bypass mention/reply; prompts and non-owner commands gated', () => {
    expect(gateMessage({ isGroup: true, text: '/status', ownJids: own, isOwner: true })).toEqual({ respond: true, via: 'command' })
    expect(gateMessage({ isGroup: true, text: '  /chicken', ownJids: own, isOwner: true }).via).toBe('command')
    expect(gateMessage({ isGroup: true, text: 'check this', ownJids: own, isOwner: true }).respond).toBe(false)
    expect(gateMessage({ isGroup: true, text: '/status', ownJids: own, isOwner: false }).respond).toBe(false)
  })
})

describe('multi-provider config', () => {
  test('IRIS_PROVIDERS_JSON listed, first is default active, bare id switches', () => {
    const c = loadConfig({
      OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir,
      IRIS_PROVIDERS_JSON: JSON.stringify([
        { id: 'subq', baseUrl: 'https://api.subq.ai/v1', apiKey: 'k1', model: 'subq-savant-1.4' },
        { id: 'apinex', baseUrl: 'https://api.apinex.bond/v1', apiKey: 'k2', model: 'free/muse-spark-1.3' }
      ])
    }, {})
    const freshDb = new IrisDb(join(dir, 'providers.db'))
    const pm = new ProviderManager(c, freshDb, logger)
    const listing = pm.listModels()
    expect(listing.models).toContain('subq:subq-savant-1.4')
    expect(listing.models).toContain('apinex:free/muse-spark-1.3')
    expect(listing.models).toContain('freellm:free-ai')
    expect(listing.active).toBe('subq:subq-savant-1.4')
    expect(pm.switchModel('apinex')).toBe('apinex:free/muse-spark-1.3')
    freshDb.close()
  })
})

describe('whatsapp tools registered', () => {
  test('all whatsapp tools present with whatsapp permission', () => {
    const tools = [
      createWhatsAppMessageTool(), createWhatsAppChannelTool(), createWhatsAppStatusTool(),
      createWhatsAppGroupTool(), createWhatsAppProfileTool(), createWhatsAppMediaTool([dir])
    ]
    expect(tools.map((t) => t.name)).toEqual([
      'whatsapp_message', 'whatsapp_channel', 'whatsapp_status',
      'whatsapp_group', 'whatsapp_profile', 'whatsapp_media'
    ])
    expect(tools.every((t) => t.permission === 'whatsapp')).toBe(true)
  })
})
