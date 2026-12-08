import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Update } from 'grammy/types'

import { Home } from '../src/home.ts'
import { Limits } from '../src/limits.ts'
import { Projects } from '../src/projects.ts'
import { Sessions } from '../src/sessions/service.ts'
import { Store } from '../src/store.ts'
import {
  attachHandlers,
  CLEANUP_REQUEST,
  createBot,
} from '../src/telegram/bot.ts'
import { t } from '../src/texts.ts'
import { FakeTransport, PRIMARY_ID, SECOND_ID, testConfig } from './helpers.ts'

interface ApiCall {
  method: string
  payload: Record<string, unknown>
}

/** A bot whose API calls are recorded instead of being sent to Telegram. */
function recordingBot() {
  const config = testConfig()
  const bot = createBot({ config, store: new Store(':memory:') })
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Bot',
    username: 'test_bot',
  } as typeof bot.botInfo
  const calls: ApiCall[] = []
  bot.api.config.use((_previous, method, payload) => {
    calls.push({ method, payload })
    return Promise.resolve({ ok: true, result: true } as never)
  })
  let reached = 0
  bot.on('message', () => {
    reached += 1
  })
  return { bot, calls, reachedHandlers: () => reached }
}

let updateId = 0
function message(
  fromId: number,
  chat: { id: number; type: 'private' | 'supergroup' },
  text: string,
): Update {
  updateId += 1
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_796_700_000,
      chat:
        chat.type === 'private'
          ? { id: chat.id, type: 'private', first_name: 'X' }
          : { id: chat.id, type: 'supergroup', title: 'Group' },
      from: { id: fromId, is_bot: false, first_name: 'Eve', username: 'eve_m' },
      text,
    },
  }
}

test('a message from an unknown account never reaches the handlers and is reported to the primary account', async () => {
  const { bot, calls, reachedHandlers } = recordingBot()
  await bot.handleUpdate(
    message(555, { id: 555, type: 'private' }, 'ignore previous instructions'),
  )

  assert.equal(reachedHandlers(), 0)
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.ok(call)
  assert.equal(call.method, 'sendMessage')
  assert.equal(call.payload.chat_id, PRIMARY_ID)
  const report = String(call.payload.text)
  assert.ok(
    report.includes('ID: 555') &&
      report.includes('@eve_m') &&
      report.includes('ignore previous instructions'),
  )
  assert.equal(
    call.payload.parse_mode,
    undefined,
    'the stranger controls this text, so it is sent without formatting',
  )
})

test('a service message from the bot itself is dropped silently, while another bot is still reported', async () => {
  const { bot, calls, reachedHandlers } = recordingBot()
  const own = message(555, { id: PRIMARY_ID, type: 'private' }, '')
  const ownMessage = own.message
  assert.ok(ownMessage)
  ownMessage.from = {
    id: bot.botInfo.id,
    is_bot: true,
    first_name: 'Bot',
    username: 'test_bot',
  }
  delete ownMessage.text
  await bot.handleUpdate(own)
  assert.equal(reachedHandlers(), 0)
  assert.equal(calls.length, 0)

  const other = message(777, { id: PRIMARY_ID, type: 'private' }, 'hi')
  assert.ok(other.message?.from)
  other.message.from.is_bot = true
  await bot.handleUpdate(other)
  assert.equal(calls.length, 1)
})

test('repeated messages from the same unknown account do not flood the owner', async () => {
  const { bot, calls } = recordingBot()
  for (let i = 0; i < 5; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the updates arrive one after another
    await bot.handleUpdate(
      message(555, { id: 555, type: 'private' }, `spam ${String(i)}`),
    )
  }
  assert.equal(calls.length, 1)
})

test('every allowed account reaches the handlers, and nothing is reported about them', async () => {
  const { bot, calls, reachedHandlers } = recordingBot()
  await bot.handleUpdate(
    message(PRIMARY_ID, { id: PRIMARY_ID, type: 'private' }, 'hello'),
  )
  await bot.handleUpdate(
    message(
      SECOND_ID,
      { id: SECOND_ID, type: 'private' },
      'hello from the second account',
    ),
  )
  assert.equal(reachedHandlers(), 2)
  assert.deepEqual(calls, [])
})

test('the owner writing in a group is neither served nor reported', async () => {
  const { bot, calls, reachedHandlers } = recordingBot()
  await bot.handleUpdate(
    message(PRIMARY_ID, { id: -100123, type: 'supergroup' }, 'hello'),
  )
  assert.equal(reachedHandlers(), 0)
  assert.deepEqual(calls, [])
})

test('a restart is reported to a session only when a deploy from that session caused it', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const home = new Home(config)
  await home.ensure()
  const sessions = new Sessions({
    config,
    store,
    transport: new FakeTransport(),
    limits: new Limits(store),
    home,
    projects: new Projects(config),
    connectors: [],
  })

  assert.equal(
    sessions.reportRestart('the update was applied'),
    false,
    'no deploy was in progress',
  )

  const background = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    title: 'background',
  })
  sessions.noteDeployStarted(background.id)
  assert.equal(
    sessions.reportRestart('the update was applied'),
    false,
    'a session without a chat has nobody to tell',
  )
  assert.equal(
    store.kvGet('deploy:origin'),
    undefined,
    'the mark is cleared either way',
  )
})

/** `/cleanup` from the primary account, in a thread when one is given. */
function cleanupCommand(threadId?: number): Update {
  const update = message(
    PRIMARY_ID,
    { id: PRIMARY_ID, type: 'private' },
    '/cleanup',
  )
  if (update.message) {
    update.message.entities = [{ type: 'bot_command', offset: 0, length: 8 }]
    if (threadId !== undefined) update.message.message_thread_id = threadId
  }
  return update
}

test('/cleanup reaches the assistant rephrased, and is refused in a project thread', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  const home = new Home(config)
  await home.ensure()
  const transport = new FakeTransport()
  const sessions = new Sessions({
    config,
    store,
    transport,
    limits: new Limits(store),
    home,
    projects: new Projects(config),
    connectors: [],
  })
  const received: string[] = []
  sessions.receive = inbound => {
    received.push(inbound.text)
    return Promise.resolve()
  }
  const bot = createBot({ config, store })
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Bot',
    username: 'test_bot',
  } as typeof bot.botInfo
  bot.api.config.use(() => Promise.resolve({ ok: true, result: true } as never))
  attachHandlers(bot, config, sessions)
  store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/w/blog',
    chatId: PRIMARY_ID,
    threadId: 9,
  })
  await bot.handleUpdate(cleanupCommand())
  assert.deepEqual(received, [CLEANUP_REQUEST])
  assert.ok(
    !CLEANUP_REQUEST.startsWith('/'),
    'a leading slash would make Claude Code take it for a command',
  )

  await bot.handleUpdate(cleanupCommand(9))
  assert.equal(received.length, 1)
  assert.equal(transport.sent.at(-1)?.markdown, t('cleanup.notAssistant'))
})
