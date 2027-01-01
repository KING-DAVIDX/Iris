import { describe, expect, test } from 'bun:test'
import { toWhatsApp } from '../src/agent/format'

describe('toWhatsApp markdown conversion', () => {
  test('bold ** and __ become single-star', () => {
    expect(toWhatsApp('**Rating: 8/10** and __strong__')).toBe('*Rating: 8/10* and *strong*')
  })
  test('headings become bold lines', () => {
    expect(toWhatsApp('## Why?\ntext\n### Sub')).toBe('*Why?*\ntext\n*Sub*')
  })
  test('links kept as label + url', () => {
    expect(toWhatsApp('see [docs](https://example.com/x)')).toBe('see docs https://example.com/x')
    expect(toWhatsApp('[https://a.b](https://a.b)')).toBe('https://a.b')
  })
  test('code blocks and inline code untouched', () => {
    const src = 'run `**not bold**`\n```\n**raw** # head\n```'
    expect(toWhatsApp(src)).toBe(src)
  })
  test('existing WhatsApp formatting untouched', () => {
    expect(toWhatsApp('*bold* _italic_ ~strike~')).toBe('*bold* _italic_ ~strike~')
  })
  test('strikethrough and bold-italic', () => {
    expect(toWhatsApp('~~gone~~ ***both***')).toBe('~gone~ *_both_*')
  })
})
