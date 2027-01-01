import { inflateSync } from 'node:zlib'
import sharp from 'sharp'
import type { ChatImage } from './providers/types'

const MAX_IMAGE_BYTES = 350 * 1024
const MAX_DIMENSION = 512

/** Normalize any inbound image/sticker (incl. animated webp first frame) to a
 *  vision-model-friendly PNG/JPEG, resized so data URIs stay small. */
export async function toChatImage(bytes: Uint8Array, maxDimension = MAX_DIMENSION): Promise<ChatImage> {
  const pipeline = sharp(Buffer.from(bytes), { animated: false })
    .rotate()
    .resize({ width: maxDimension, height: maxDimension, fit: 'inside', withoutEnlargement: true })
  // PNG keeps sticker transparency; JPEG is smaller for photos. Try PNG first
  // for small images, fall back to JPEG when oversized.
  let out = await pipeline.clone().png().toBuffer()
  let mime = 'image/png'
  if (out.length > MAX_IMAGE_BYTES) {
    out = await pipeline.jpeg({ quality: 82 }).toBuffer()
    mime = 'image/jpeg'
  }
  return { mime, base64: out.toString('base64') }
}

export async function imageMeta(bytes: Uint8Array): Promise<string> {
  try {
    const m = await sharp(Buffer.from(bytes)).metadata()
    return `${m.format ?? 'image'} ${m.width ?? '?'}x${m.height ?? '?'}`
  } catch {
    return 'image'
  }
}

const TEXT_DOC = /^(text\/|application\/(json|xml|x-yaml|yaml|csv))/
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|ya?ml|log|ts|js|py|html?|css)$/i

/** Extract readable text from an inbound document when easy: plain-text
 *  formats directly, PDF via stream inflation + Tj/TJ operators. */
export function documentText(
  bytes: Uint8Array,
  mimetype: string | undefined,
  fileName: string | undefined,
  cap = 8000
): string | null {
  const mime = mimetype ?? ''
  if (TEXT_DOC.test(mime) || (fileName && TEXT_EXT.test(fileName))) {
    return new TextDecoder().decode(bytes).slice(0, cap)
  }
  if (mime === 'application/pdf' || fileName?.toLowerCase().endsWith('.pdf')) {
    return pdfText(bytes, cap)
  }
  return null
}

export function pdfText(bytes: Uint8Array, cap = 8000): string | null {
  const raw = Buffer.from(bytes)
  const chunks: string[] = []
  let idx = 0
  while (idx < raw.length) {
    const start = raw.indexOf('stream', idx)
    if (start < 0) break
    let dataStart = start + 6
    if (raw[dataStart] === 0x0d) dataStart++
    if (raw[dataStart] === 0x0a) dataStart++
    const end = raw.indexOf('endstream', dataStart)
    if (end < 0) break
    const slice = raw.subarray(dataStart, end)
    let content: Buffer
    try {
      content = inflateSync(slice)
    } catch {
      content = slice
    }
    const text = extractPdfStrings(content.toString('latin1'))
    if (text) chunks.push(text)
    idx = end + 9
    if (chunks.join(' ').length > cap) break
  }
  const joined = chunks.join('\n').replace(/[ \t]+/g, ' ').trim()
  return joined ? joined.slice(0, cap) : null
}

function extractPdfStrings(content: string): string {
  const parts: string[] = []
  // (text) Tj  and  [(te) 10 (xt)] TJ
  for (const match of content.matchAll(/\((?:\\.|[^\\()])*\)\s*(?:Tj|TJ|'|")/g)) {
    parts.push(unescapePdf(match[0].slice(1, match[0].lastIndexOf(')'))))
  }
  for (const match of content.matchAll(/\[((?:\s*(?:\((?:\\.|[^\\()])*\)|-?[\d.]+))+)\s*\]\s*TJ/g)) {
    const inner = [...match[1]!.matchAll(/\((?:\\.|[^\\()])*\)/g)]
      .map((s) => unescapePdf(s[0].slice(1, -1)))
      .join('')
    if (inner) parts.push(inner)
  }
  return parts.join(' ')
}

function unescapePdf(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, ' ')
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\(\d{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)))
}
