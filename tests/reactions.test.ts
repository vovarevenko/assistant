import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ReactionType, Update } from 'grammy/types'

import { Deployer } from '../src/deploy.ts'
import { Home } from '../src/home.ts'
import { Limits } from '../src/limits.ts'
import { Projects } from '../src/projects.ts'
import {
  baseEmoji,
  quoteExcerpt,
  reactionInput,
  REACTIONS,
} from '../src/reactions.ts'
import type { TurnInput } from '../src/sessions/live.ts'
import { type InboundReaction, Sessions } from '../src/sessions/service.ts'
import type { SessionRow } from '../src/store.ts'
import { Store } from '../src/store.ts'
import {
  addedReactions,
  attachHandlers,
  createBot,
} from '../src/telegram/bot.ts'
import { FakeTransport, PRIMARY_ID, testConfig } from './helpers.ts'

async function setup() {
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
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  store.bindMessage({
    chat_id: PRIMARY_ID,
    message_id: 40,
    session_id: session.id,
    role: 'user',
    claude_uuid: null,
  })
  store.bindMessage({
    chat_id: PRIMARY_ID,
    message_id: 41,
    session_id: session.id,
    role: 'assistant',
    claude_uuid: 'u1',
    text: 'Deploy the new version?',
  })
  const dispatched: { session: SessionRow; input: TurnInput }[] = []
  // The real dispatch starts Claude Code; here it only records what the session would get.
  sessions.dispatch = (target, input) => {
    dispatched.push({ session: target, input })
  }
  return { config, store, sessions, session, dispatched }
}

const on = (messageId: number, ...emoji: string[]): InboundReaction => ({
  chatId: PRIMARY_ID,
  messageId,
  emoji,
})

test('emoji variants count as the emoji of the table', () => {
  assert.equal(baseEmoji('👍🏽'), '👍')
  assert.equal(baseEmoji('🤷‍♂️'), '🤷')
  assert.equal(baseEmoji('❔'), '❓')
  assert.equal(baseEmoji('😐'), '😐')
})

test('each emoji of the table has its answer, and the pack groups share one', () => {
  assert.equal(REACTIONS.get('👌'), REACTIONS.get('🫡'))
  assert.equal(REACTIONS.get('👌'), REACTIONS.get('😐'))
  assert.equal(REACTIONS.get('🫠'), REACTIONS.get('🤷'))
  assert.equal(REACTIONS.get('🙃'), REACTIONS.get('🤷'))
  assert.notEqual(REACTIONS.get('👍'), REACTIONS.get('👎'))
  assert.equal(REACTIONS.size, 9)
})

test('a reaction becomes the owner answer with the message quoted', () => {
  const input = reactionInput(['👍'], 'Deploy?\nOr wait?')
  assert.ok(input)
  assert.match(
    input,
    /^\[Owner's reaction instead of a text reply: 👍 "yes"\]/u,
  )
  assert.ok(input.includes('> Deploy?\n> Or wait?'))

  assert.equal(reactionInput(['😘'], 'Done.'), undefined, 'not in the table')
  assert.ok(reactionInput(['👎'], null)?.includes('not kept'))
})

test('a long message is quoted by its beginning and its end', () => {
  const text = `start ${'x'.repeat(5000)} end?`
  const excerpt = quoteExcerpt(text)
  assert.ok(excerpt.length < 1100)
  assert.ok(excerpt.startsWith('start') && excerpt.endsWith('end?'))
})

test('a confirming reaction is handed to the session that sent the message', async () => {
  const { sessions, session, dispatched } = await setup()
  assert.equal(sessions.react(on(41, '👌')), true)
  assert.equal(dispatched.length, 1)
  const [first] = dispatched
  assert.ok(first)
  assert.equal(first.session.id, session.id)
  assert.equal(first.input.origin, 'owner')
  assert.ok(first.input.text.includes('> Deploy the new version?'))
})

test('reactions to unknown messages, to own messages and outside the table are ignored', async () => {
  const { sessions, dispatched } = await setup()
  assert.equal(sessions.react(on(99, '👍')), false, 'no session to trace')
  assert.equal(sessions.react(on(40, '👍')), false, 'the owner own message')
  assert.equal(sessions.react(on(41, '🔥')), false, 'not in the table')
  assert.equal(dispatched.length, 0)
})

function reactionUpdate(
  before: ReactionType[],
  after: ReactionType[],
  id: number,
): Update {
  return {
    update_id: id,
    message_reaction: {
      chat: { id: PRIMARY_ID, type: 'private', first_name: 'X' },
      message_id: 41,
      user: { id: PRIMARY_ID, is_bot: false, first_name: 'X' },
      date: 1_796_700_000,
      old_reaction: before,
      new_reaction: after,
    },
  }
}

test('only reactions just added count, and a custom emoji counts as its base emoji', async () => {
  const thumb: ReactionType = { type: 'emoji', emoji: '👍' }
  const custom: ReactionType = { type: 'custom_emoji', custom_emoji_id: '5001' }
  assert.deepEqual(addedReactions([thumb], [thumb, custom]), [custom])
  assert.deepEqual(addedReactions([thumb, custom], [thumb]), [])

  const { config, store } = await setup()
  const bot = createBot({ config, store })
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Bot',
    username: 'test_bot',
  } as typeof bot.botInfo
  const lookups: unknown[] = []
  bot.api.config.use((_previous, method, payload) => {
    if (method === 'getCustomEmojiStickers') {
      lookups.push(payload)
      return Promise.resolve({
        ok: true,
        result: [{ custom_emoji_id: '5001', emoji: '❓' }],
      } as never)
    }
    return Promise.resolve({ ok: true, result: true } as never)
  })
  const received: InboundReaction[] = []
  const sessions = {
    react: (reaction: InboundReaction) => {
      received.push(reaction)
      return true
    },
  } as unknown as Sessions
  attachHandlers(bot, config, sessions, {
    projects: new Projects(config),
    deployer: new Deployer(config),
  })

  await bot.handleUpdate(reactionUpdate([], [custom], 1))
  await bot.handleUpdate(reactionUpdate([custom], [], 2))
  await bot.handleUpdate(reactionUpdate([], [custom, thumb], 3))
  assert.deepEqual(
    received.map(reaction => reaction.emoji),
    [['❓'], ['❓', '👍']],
  )
  assert.equal(lookups.length, 1, 'a custom emoji is looked up once')
})

test('a reaction from an unknown account never reaches the handlers', async () => {
  const { config, store } = await setup()
  const bot = createBot({ config, store })
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'Bot',
    username: 'test_bot',
  } as typeof bot.botInfo
  bot.api.config.use(() => Promise.resolve({ ok: true, result: true } as never))
  let reached = 0
  bot.on('message_reaction', () => {
    reached += 1
  })
  await bot.handleUpdate({
    update_id: 1,
    message_reaction: {
      chat: { id: 555, type: 'private', first_name: 'Eve' },
      message_id: 3,
      user: { id: 555, is_bot: false, first_name: 'Eve' },
      date: 1_796_700_000,
      old_reaction: [],
      new_reaction: [{ type: 'emoji', emoji: '👍' }],
    },
  })
  assert.equal(reached, 0)
})
