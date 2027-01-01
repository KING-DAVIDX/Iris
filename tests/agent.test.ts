import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCommand } from '../src/agent/commands'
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

const sent: Array<{ to: string; text: string }> = []
let callCount = 0
let server: ReturnType<typeof Bun.serve>

const fakeTransport = {
  kind: 'zapo' as const,
  connect: async () => undefined,
  disconnect: async () => undefined,
  logout: async () => undefined,
  on: () => () => undefined,
  sendText: async (to: string, text: string) => {
    sent.push({ to, text })
    return 'msg_id'
  },
  sendComposing: async () => undefined,
  setPresenceAvailable: async () => undefined,
  sendReceipt: async () => undefined,
  downloadMedia: async () => new Uint8Array(),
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
    confirm: async () => true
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
    expect(await handleCommand('/status', common)).toContain('RSS')
    expect(await handleCommand('/model mock-model', common)).toContain('Switched')
    expect(await handleCommand('/new', common)).toContain('Session cleared')
    expect(await handleCommand('/bogus', common)).toContain('Unknown command')
    expect(await handleCommand('hello', common)).toBeNull()
    expect(config.owner.phoneJid).toBe('15550000000@s.whatsapp.net')
  })
})

describe('keyless freellm default', () => {
  test('no AI env -> freellm free-ai defaults', () => {
    const c = loadConfig({ OWNER_NUMBER: '15550000000' }, {})
    expect(c.env.AI_BASE_URL).toBe('https://api.apisfreellm.com/v1')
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
