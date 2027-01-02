import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleCommand } from '../src/agent/commands'
import { loadConfig } from '../src/config'
import { IrisDb } from '../src/db'
import { ProviderManager, VISION_FAILURE_MESSAGE, VisionUnavailableError } from '../src/providers/manager'

const log = { warn: () => {}, info: () => {} } as never
const DM = '15550000000@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const GROUP2 = '120363111111111111@g.us'

function twoProviderPm() {
  const dir = mkdtempSync(join(tmpdir(), 'iris-perchat-'))
  const db = new IrisDb(join(dir, 'iris.db'))
  const cfg = loadConfig({
    OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir,
    IRIS_PROVIDERS_JSON: JSON.stringify([
      { id: 'alpha', baseUrl: 'https://alpha.example/v1', apiKey: 'k', model: 'alpha-model' },
      { id: 'beta', baseUrl: 'https://beta.example/v1', apiKey: 'k', model: 'beta-model' }
    ])
  }, {})
  return { db, pm: new ProviderManager(cfg, db, log) }
}

describe('per-chat model + session', () => {
  test('/model scoped per chat JID; DM and groups independent', async () => {
    const { db, pm } = twoProviderPm()
    expect(pm.listModels(DM).active).toBe('alpha:alpha-model')
    expect(pm.switchModel('beta', DM)).toBe('beta:beta-model')
    expect(pm.listModels(DM).active).toBe('beta:beta-model')
    expect(pm.listModels(GROUP).active).toBe('alpha:alpha-model')
    expect(pm.listModels(GROUP2).active).toBe('alpha:alpha-model')

    const ctx = (chatJid: string) => ({
      chatJid, actor: DM, db, providers: pm, skills: [], isOwner: true,
      confirm: async () => true, logout: async () => {}, stop: () => {}
    })
    expect(await handleCommand('/model beta', ctx(GROUP))).toContain('beta:beta-model')
    expect(await handleCommand('/model', ctx(GROUP))).toContain('Active: *beta:beta-model*')
    expect(await handleCommand('/status', ctx(GROUP2))).toContain('Model (this chat): alpha:alpha-model')
    expect(await handleCommand('/status', ctx(DM))).toContain('Model (this chat): beta:beta-model')
    db.close()
  })

  test('/new resets only that chat session', async () => {
    const { db, pm } = twoProviderPm()
    db.saveSession(DM, [{ role: 'user', content: 'dm secret' }], '')
    db.saveSession(GROUP, [{ role: 'user', content: 'group secret' }], '')
    const ctx = {
      chatJid: GROUP, actor: DM, db, providers: pm, skills: [], isOwner: true,
      confirm: async () => true, logout: async () => {}, stop: () => {}
    }
    expect(await handleCommand('/new', ctx)).toContain('this chat')
    expect(db.getSession(GROUP).messages).toHaveLength(0)
    expect(db.getSession(DM).messages[0]?.content).toBe('dm secret')
    db.close()
  })
})

describe('vision tries all providers, short failure', () => {
  test('sequential: vision 503, dead 401 circuit-broken, blind model describes', async () => {
    const hits: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        hits.push(path.split('/')[1] ?? path)
        if (path.startsWith('/vis')) return Response.json({ error: { message: 'overloaded' } }, { status: 503 })
        if (path.startsWith('/dead')) return Response.json({ error: { message: 'invalid key' } }, { status: 401 })
        return Response.json({ choices: [{ message: { content: 'a red circle' } }] })
      }
    })
    try {
      const dir = mkdtempSync(join(tmpdir(), 'iris-visall-'))
      const db = new IrisDb(join(dir, 'iris.db'))
      const cfg = loadConfig({
        OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir,
        IRIS_PROVIDERS_JSON: JSON.stringify([
          { id: 'vis', baseUrl: `http://127.0.0.1:${server.port}/vis/v1`, apiKey: 'k', model: 'deepseek-v4-vision' },
          { id: 'dead', baseUrl: `http://127.0.0.1:${server.port}/dead/v1`, apiKey: 'k', model: 'dead-model' },
          { id: 'plain', baseUrl: `http://127.0.0.1:${server.port}/plain/v1`, apiKey: 'k', model: 'plain-model' }
        ])
      }, {})
      const pm = new ProviderManager(cfg, db, log)
      const img = [{ mime: 'image/png', base64: 'aGk=' }]
      const out = await pm.describeImages(img, 'image', '', false, GROUP)
      expect(out.description).toBe('a red circle')
      expect(out.model).toBe('plain:plain-model')
      expect(hits).toEqual(['vis', 'vis', 'dead', 'plain'])
      // dead (401) and vis (2x transient 503) circuit-broken: second
      // describe skips both and goes straight to the working model
      hits.length = 0
      await pm.describeImages(img, 'image', '', false, GROUP)
      expect(hits).toEqual(['plain'])
      db.close()
    } finally { server.stop(true) }
  }, 30_000)

  test('all fail -> exact short VisionUnavailableError', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ error: { message: 'image input not supported' } }, { status: 400 })
    })
    try {
      const dir = mkdtempSync(join(tmpdir(), 'iris-visfail-'))
      const db = new IrisDb(join(dir, 'iris.db'))
      const cfg = loadConfig({
        OWNER_NUMBER: '15550000000', IRIS_DATA_DIR: dir,
        IRIS_PROVIDERS_JSON: JSON.stringify([
          { id: 'a', baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'k', model: 'a-model' },
          { id: 'b', baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: 'k', model: 'b-model' }
        ])
      }, {})
      const pm = new ProviderManager(cfg, db, log)
      // keep test offline: freellm is last candidate in production
      ;(pm as unknown as { deadUntil: Map<string, number> }).deadUntil.set('freellm:free-ai', Date.now() + 600_000)
      const img = [{ mime: 'image/png', base64: 'aGk=' }]
      const err = await pm.describeImages(img, 'image').catch((e) => e)
      expect(err).toBeInstanceOf(VisionUnavailableError)
      expect(err.message).toBe(VISION_FAILURE_MESSAGE)
      expect(VISION_FAILURE_MESSAGE).toBe("⚠️ Couldn't view that image — current model can't view it right now. Try another model.")
      const err2 = await pm.chat([{ role: 'user', content: 'what is this?', images: img }], [], { chatJid: DM }).catch((e) => e)
      expect(err2).toBeInstanceOf(VisionUnavailableError)
      db.close()
    } finally { server.stop(true) }
  }, 30_000)
})
