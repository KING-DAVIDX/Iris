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
