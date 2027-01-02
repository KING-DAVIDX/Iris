import { describe, expect, test } from 'bun:test'
import { TelegramAdapter, parseTelegramUpdate, telegramConfirmKeyboard } from '../src/channels/telegram'
import {
  DiscordAdapter,
  discordConfirmComponents,
  discordSlashCommands,
  parseDiscordInteraction,
  parseDiscordMessage
} from '../src/channels/discord'
import type { ChannelMessage, FetchFn } from '../src/channels/types'

interface RecordedCall {
  url: string
  init?: RequestInit
  body: Record<string, unknown> | undefined
}

function fakeFetch(handler: (call: RecordedCall, n: number) => unknown): {
  fetchFn: FetchFn
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const fetchFn: FetchFn = async (url, init) => {
    const call: RecordedCall = {
      url,
      init,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    }
    calls.push(call)
    const result = await handler(call, calls.length)
    if (result instanceof Response) return result
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  return { fetchFn, calls }
}

const tgOk = (result: unknown) => ({ ok: true, result })

describe('telegram parse', () => {
  test('group text with mention entity and reply to bot', () => {
    const msg = parseTelegramUpdate(
      {
        update_id: 1,
        message: {
          message_id: 42,
          from: { id: 7, first_name: 'Ada', last_name: 'L' },
          chat: { id: -100, type: 'supergroup' },
          text: '@irisbot hello',
          entities: [{ type: 'mention', offset: 0, length: 8 }],
          reply_to_message: { from: { id: 99, is_bot: true } }
        }
      },
      99,
      'irisbot'
    )
    expect(msg).toMatchObject({
      id: '42',
      channel: 'telegram',
      chatId: '-100',
      senderId: '7',
      senderName: 'Ada L',
      text: '@irisbot hello',
      isGroup: true,
      mentionsBot: true,
      replyToBot: true
    })
  })

  test('photo picks largest file_id, caption becomes text', () => {
    const msg = parseTelegramUpdate(
      {
        update_id: 2,
        message: {
          message_id: 5,
          from: { id: 7, first_name: 'Ada' },
          chat: { id: 7, type: 'private' },
          caption: 'look at this',
          photo: [
            { file_id: 'small', file_size: 100, width: 90, height: 90 },
            { file_id: 'large', file_size: 9000, width: 800, height: 800 },
            { file_id: 'mid', file_size: 1000, width: 320, height: 320 }
          ]
        }
      },
      99,
      'irisbot'
    )
    expect(msg?.text).toBe('look at this')
    expect(msg?.isGroup).toBe(false)
    expect(msg?.media).toEqual({ kind: 'image', ref: 'large' })
  })

  test('voice and document media', () => {
    const base = { from: { id: 7 }, chat: { id: 7, type: 'private' } }
    const voice = parseTelegramUpdate({
      update_id: 3,
      message: { message_id: 6, ...base, voice: { file_id: 'v1', mime_type: 'audio/ogg' } }
    })
    expect(voice?.media).toEqual({ kind: 'audio', ref: 'v1', mimetype: 'audio/ogg' })
    const doc = parseTelegramUpdate({
      update_id: 4,
      message: {
        message_id: 7,
        ...base,
        document: { file_id: 'd1', mime_type: 'application/pdf', file_name: 'a.pdf' }
      }
    })
    expect(doc?.media).toEqual({
      kind: 'document',
      ref: 'd1',
      mimetype: 'application/pdf',
      fileName: 'a.pdf'
    })
  })

  test('own messages and non-message updates are ignored', () => {
    expect(
      parseTelegramUpdate(
        { update_id: 5, message: { message_id: 1, from: { id: 99 }, chat: { id: 1, type: 'private' }, text: 'me' } },
        99
      )
    ).toBeNull()
    expect(parseTelegramUpdate({ update_id: 6, callback_query: { id: 'x' } }, 99)).toBeNull()
    expect(parseTelegramUpdate(null)).toBeNull()
  })

  test('confirm keyboard callback data', () => {
    const kb = telegramConfirmKeyboard()
    expect(kb.inline_keyboard[0]?.map((b) => b.callback_data)).toEqual(['iris:yes', 'iris:no'])
  })
})

describe('telegram adapter', () => {
  test('sendText chunks at 4000 and replies only on first chunk', async () => {
    let nextId = 100
    const { fetchFn, calls } = fakeFetch(() => tgOk({ message_id: nextId++ }))
    const tg = new TelegramAdapter('test-token', { fetchFn })
    const last = await tg.sendText('123', 'a'.repeat(4500), { replyToId: '55' })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toContain('/bottest-token/sendMessage')
    expect(String(calls[0]?.body?.text)).toHaveLength(4000)
    expect(calls[0]?.body?.reply_parameters).toEqual({ message_id: 55 })
    expect(calls[1]?.body?.reply_parameters).toBeUndefined()
    expect(last).toBe('101')
  })

  test('sendConfirm sends inline keyboard', async () => {
    const { fetchFn, calls } = fakeFetch(() => tgOk({ message_id: 1 }))
    const tg = new TelegramAdapter('test-token', { fetchFn })
    await tg.sendConfirm('123', 'Delete the file?')
    expect(String(calls[0]?.body?.text)).toContain('Delete the file?')
    expect(calls[0]?.body?.reply_markup).toEqual(telegramConfirmKeyboard())
  })

  test('start long-polls, routes message + confirm callback, stop aborts', async () => {
    let polls = 0
    const { fetchFn, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/getMe')) return tgOk({ id: 99, is_bot: true, username: 'irisbot' })
      if (call.url.endsWith('/getUpdates')) {
        polls++
        if (polls > 1) {
          // Hang like a real long-poll until stop() aborts it.
          return new Promise<Response>((_resolve, reject) => {
            call.init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
        }
        expect(call.body?.allowed_updates).toEqual(['message', 'callback_query'])
        expect(call.body?.timeout).toBe(25)
        return tgOk([
          {
            update_id: 10,
            message: {
              message_id: 1,
              from: { id: 7, first_name: 'Ada' },
              chat: { id: 7, type: 'private' },
              text: 'hi iris'
            }
          },
          {
            update_id: 11,
            callback_query: {
              id: 'cb1',
              from: { id: 7 },
              data: 'iris:yes',
              message: { message_id: 2, chat: { id: 7, type: 'private' }, text: '⚠️ Do it?\n\nApprove?' }
            }
          }
        ])
      }
      return tgOk(true)
    })
    const tg = new TelegramAdapter('test-token', { fetchFn })
    const received: ChannelMessage[] = []
    const answers: [string, string, boolean][] = []
    await tg.start(
      async (m) => {
        received.push(m)
      },
      (chatId, senderId, approved) => answers.push([chatId, senderId, approved])
    )
    expect(tg.botId()).toBe('99')
    await new Promise((r) => setTimeout(r, 30))
    expect(received).toHaveLength(1)
    expect(received[0]?.text).toBe('hi iris')
    expect(answers).toEqual([['7', '7', true]])
    const methods = calls.map((c) => c.url.split('/').pop())
    expect(methods).toContain('answerCallbackQuery')
    const edit = calls.find((c) => c.url.endsWith('/editMessageText'))
    expect(String(edit?.body?.text)).toContain('✅ Approved')
    // Offset advanced past both updates.
    const secondPoll = calls.filter((c) => c.url.endsWith('/getUpdates'))[1]
    expect(secondPoll?.body?.offset).toBe(12)
    await tg.stop()
  })
})

describe('discord parse', () => {
  test('guild message with mention, reply and image attachment', () => {
    const msg = parseDiscordMessage(
      {
        id: 'm1',
        channel_id: 'c1',
        guild_id: 'g1',
        author: { id: 'u1', username: 'ada', global_name: 'Ada' },
        content: '<@999> check this',
        mentions: [{ id: '999' }],
        referenced_message: { author: { id: '999', bot: true } },
        attachments: [{ url: 'https://cdn.example/x.png', filename: 'x.png', content_type: 'image/png' }]
      },
      '999'
    )
    expect(msg).toMatchObject({
      id: 'm1',
      channel: 'discord',
      chatId: 'c1',
      senderId: 'u1',
      senderName: 'Ada',
      isGroup: true,
      mentionsBot: true,
      replyToBot: true
    })
    expect(msg?.media).toMatchObject({ kind: 'image', url: 'https://cdn.example/x.png' })
  })

  test('bot authors ignored, DM is not a group', () => {
    expect(
      parseDiscordMessage(
        { id: 'm2', channel_id: 'c1', author: { id: 'b1', bot: true }, content: 'beep' },
        '999'
      )
    ).toBeNull()
    const dm = parseDiscordMessage(
      { id: 'm3', channel_id: 'dm1', author: { id: 'u1', username: 'ada' }, content: 'hi' },
      '999'
    )
    expect(dm?.isGroup).toBe(false)
    expect(dm?.mentionsBot).toBe(false)
  })

  test('slash commands and confirm components', () => {
    const commands = discordSlashCommands()
    expect(commands.map((c) => c.name)).toEqual(['iris', 'new', 'model', 'status', 'help', 'link'])
    const iris = commands[0] as { options: { name: string; type: number }[] }
    expect(iris.options[0]).toMatchObject({ name: 'text', type: 3 })
    const components = discordConfirmComponents() as {
      type: number
      components: { custom_id: string; style: number }[]
    }[]
    expect(components[0]?.type).toBe(1)
    expect(components[0]?.components.map((b) => b.custom_id)).toEqual(['iris:yes', 'iris:no'])
  })

  test('slash interactions synthesize message text', () => {
    const base = {
      id: 'i1',
      application_id: 'app1',
      type: 2,
      token: 'tok',
      channel_id: 'c1',
      guild_id: 'g1',
      member: { user: { id: 'u1', username: 'ada' } }
    }
    expect(
      parseDiscordInteraction({ ...base, data: { name: 'iris', options: [{ name: 'text', value: 'hello there' }] } })
        ?.text
    ).toBe('hello there')
    expect(parseDiscordInteraction({ ...base, data: { name: 'new' } })?.text).toBe('/new')
    expect(
      parseDiscordInteraction({ ...base, data: { name: 'model', options: [{ name: 'text', value: 'gpt-x' }] } })
        ?.text
    ).toBe('/model gpt-x')
    expect(parseDiscordInteraction({ ...base, type: 3, data: { custom_id: 'iris:yes' } })).toBeNull()
  })
})

describe('discord adapter REST', () => {
  test('sendText chunks at 1900 with message reference and bot auth', async () => {
    let nextId = 200
    const { fetchFn, calls } = fakeFetch(() => ({ id: String(nextId++) }))
    const dc = new DiscordAdapter('test-token', { fetchFn, applicationId: 'app1' })
    const last = await dc.sendText('c1', 'a'.repeat(4000), { replyToId: 'm9' })
    expect(calls).toHaveLength(3)
    expect(calls[0]?.url).toBe('https://discord.com/api/v10/channels/c1/messages')
    expect((calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bot test-token')
    expect(String(calls[0]?.body?.content)).toHaveLength(1900)
    expect(calls[0]?.body?.message_reference).toEqual({ message_id: 'm9', fail_if_not_exists: false })
    expect(calls[1]?.body?.message_reference).toBeUndefined()
    expect(last).toBe('202')
  })

  test('sendConfirm posts button components', async () => {
    const { fetchFn, calls } = fakeFetch(() => ({ id: 'm1' }))
    const dc = new DiscordAdapter('test-token', { fetchFn })
    await dc.sendConfirm('c1', 'Run the command?')
    expect(String(calls[0]?.body?.content)).toContain('Run the command?')
    expect(calls[0]?.body?.components).toEqual(discordConfirmComponents())
  })

  test('registerSlashCommands PUTs commands, resolving app id when omitted', async () => {
    const { fetchFn, calls } = fakeFetch((call) =>
      call.url.endsWith('/oauth2/applications/@me') ? { id: 'app42' } : []
    )
    const dc = new DiscordAdapter('test-token', { fetchFn })
    await dc.registerSlashCommands()
    expect(calls[0]?.url).toEndWith('/oauth2/applications/@me')
    expect(calls[1]?.init?.method).toBe('PUT')
    expect(calls[1]?.url).toEndWith('/applications/app42/commands')
    expect(calls[1]?.body).toEqual(discordSlashCommands() as unknown as Record<string, unknown>)
  })
})
