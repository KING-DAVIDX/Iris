import { describe, expect, test } from 'bun:test'
import { deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { documentText, pdfText, toChatImage } from '../src/media'
import { isVisionModel } from '../src/providers/manager'

describe('vision model detection', () => {
  test('known vision models', () => {
    expect(isVisionModel('sandbase:deepseek/deepseek-v4.1-flash:free')).toBe(true)
    expect(isVisionModel('apinex:free/muse-spark-1.3')).toBe(true)
    expect(isVisionModel('gemini:gemini-2.5-flash')).toBe(true)
    expect(isVisionModel('anthropic:claude-sonnet-4')).toBe(true)
  })
  test('blind models excluded', () => {
    expect(isVisionModel('requesty:nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(false)
    expect(isVisionModel('freellm:free-ai')).toBe(false)
    expect(isVisionModel('free-ai')).toBe(false)
    expect(isVisionModel('runcrate:openai/gpt-oss-120b')).toBe(false)
  })
})

describe('toChatImage', () => {
  test('converts webp sticker to png', async () => {
    const webp = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } }
    }).webp().toBuffer()
    const img = await toChatImage(webp)
    expect(img.mime).toBe('image/png')
    expect(Buffer.from(img.base64, 'base64').subarray(1, 4).toString()).toBe('PNG')
  })
  test('resizes large images', async () => {
    const big = await sharp({
      create: { width: 3000, height: 2000, channels: 3, background: { r: 0, g: 128, b: 255 } }
    }).jpeg().toBuffer()
    const img = await toChatImage(big)
    const meta = await sharp(Buffer.from(img.base64, 'base64')).metadata()
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1024)
  })
})

describe('document text', () => {
  test('plain text and csv', () => {
    expect(documentText(new TextEncoder().encode('hello'), 'text/plain', 'a.txt')).toBe('hello')
    expect(documentText(new TextEncoder().encode('a,b'), undefined, 'a.csv')).toBe('a,b')
  })
  test('unknown binary returns null', () => {
    expect(documentText(new Uint8Array([1, 2, 3]), 'application/zip', 'a.zip')).toBeNull()
  })
  test('pdf Tj strings extracted', () => {
    const content = deflateSync(Buffer.from('BT (Hello Iris) Tj [(Sec) 10 (ond)] TJ ET'))
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\nstream\n'),
      content,
      Buffer.from('\nendstream\nendobj\n%%EOF')
    ])
    const text = pdfText(pdf)
    expect(text).toContain('Hello Iris')
    expect(text).toContain('Second')
  })
})

import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IrisDb } from '../src/db'
import { VisionCache, rawMediaKind, visionNote } from '../src/vision-cache'
import { loadConfig } from '../src/config'

describe('aux vision cache (Hermes-style)', () => {
  test('describe caches description+file, quote lookup reuses, no re-describe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-vision-'))
    const db = new IrisDb(join(dir, 'iris.db'))
    let calls = 0
    const providers = {
      describeImages: async () => { calls++; return { description: 'a laughing cat sticker, text HAHA', model: 'fake:vision' } }
    } as never
    const log = { warn: () => {}, info: () => {} } as never
    const cache = new VisionCache(db, dir, providers, log)
    const image = { mime: 'image/png', base64: Buffer.from('pngbytes').toString('base64') }
    const row = await cache.describeAndCache({ chatJid: '1@g.us', messageId: 'ABC123', kind: 'sticker', image })
    expect(row.description).toContain('laughing cat')
    expect(row.filePath && existsSync(row.filePath)).toBe(true)
    // quote/reply recovery by message id (even other chat fallback)
    const found = cache.get('1@g.us', 'ABC123')
    expect(found?.description).toContain('HAHA')
    expect(cache.loadFile(found!)?.base64).toBe(image.base64)
    expect(visionNote(found!)).toContain('Sticker vision description')
    const again = await cache.describeAndCache({ chatJid: '1@g.us', messageId: 'ABC123', kind: 'sticker', image })
    expect(again.description).toBe(row.description)
    expect(calls).toBe(1)
    db.close()
  })

  test('file-only cache then describe on quote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-vision-'))
    const db = new IrisDb(join(dir, 'iris.db'))
    const providers = { describeImages: async () => ({ description: 'red circle', model: 'fake' }) } as never
    const cache = new VisionCache(db, dir, providers, { warn: () => {} } as never)
    const image = { mime: 'image/jpeg', base64: Buffer.from('jpg').toString('base64') }
    cache.cacheFileOnly({ chatJid: 'c', messageId: 'M1', kind: 'image', image })
    expect(cache.get('c', 'M1')?.description).toBe('')
    const row = await cache.describeAndCache({ chatJid: 'c', messageId: 'M1', kind: 'image', image: cache.loadFile(cache.get('c', 'M1')!)! })
    expect(row.description).toBe('red circle')
    db.close()
  })

  test('rawMediaKind + vision mode config default aux', () => {
    expect(rawMediaKind({ message: { stickerMessage: {} } })).toBe('sticker')
    expect(rawMediaKind({ message: { conversation: 'hi' } })).toBeNull()
    const cfg = loadConfig({ OWNER_NUMBER: '15551234567' })
    expect(cfg.env.AI_VISION_MODE).toBe('aux')
    const direct = loadConfig({ OWNER_NUMBER: '15551234567', AI_VISION_MODE: 'direct' })
    expect(direct.env.AI_VISION_MODE).toBe('direct')
  })
})

describe('vision failure bounds (no read-and-silence)', () => {
  test('aux 503 retries bounded, dead 401 model skipped next turn', async () => {
    const { ProviderManager } = await import('../src/providers/manager')
    let visionHits = 0
    let deadHits = 0
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname.startsWith('/vision')) { visionHits++; return Response.json({ error: { message: 'overloaded' } }, { status: 503 }) }
        if (url.pathname.startsWith('/dead')) { deadHits++; return Response.json({ error: { message: 'invalid key' } }, { status: 401 }) }
        return Response.json({ choices: [{ message: { content: 'honest reply' } }] })
      }
    })
    try {
      const dir = mkdtempSync(join(tmpdir(), 'iris-vision-fail-'))
      const db = new IrisDb(join(dir, 'iris.db'))
      const cfg = loadConfig({
        OWNER_NUMBER: '15551234567',
        AI_VISION_MODEL: 'fakevis:deepseek-v4-vision',
        IRIS_PROVIDERS_JSON: JSON.stringify([
          { id: 'fakevis', baseUrl: `http://127.0.0.1:${server.port}/vision/v1`, apiKey: 'x', model: 'deepseek-v4-vision' },
          { id: 'dead', baseUrl: `http://127.0.0.1:${server.port}/dead/v1`, apiKey: 'x', model: 'some-model' },
          { id: 'ok', baseUrl: `http://127.0.0.1:${server.port}/ok/v1`, apiKey: 'x', model: 'ok-model' }
        ])
      })
      const pm = new ProviderManager(cfg, db, { warn: () => {}, info: () => {} } as never)
      const t0 = Date.now()
      // tries ALL providers: vision 503 -> dead 401 -> plain model describes
      const described = await pm.describeImages([{ mime: 'image/png', base64: 'aGk=' }], 'image')
      expect(described.description).toContain('honest')
      expect(visionHits).toBeLessThanOrEqual(2)
      expect(Date.now() - t0).toBeLessThan(20_000)
      // text turn: dead 401 tried once, ok answers; next turn dead skipped
      const r1 = await pm.chat([{ role: 'user', content: 'hi' }], [])
      expect(r1.text).toContain('honest')
      const afterFirst = deadHits
      await pm.chat([{ role: 'user', content: 'hi again' }], [])
      expect(deadHits).toBe(afterFirst)
      db.close()
    } finally { server.stop(true) }
  }, 30_000)
})
