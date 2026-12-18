import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Bot } from 'grammy'

import { executorSettings } from '../src/agent/settings.ts'
import {
  MESSAGE_LIMIT,
  messageSession,
  Outbox,
  OUTBOX_FOLDER,
  outboxPath,
} from '../src/outbox.ts'
import { SessionError } from '../src/sessions/service.ts'
import type { SessionRow } from '../src/store.ts'
import { keepBlockGaps, TelegramTransport } from '../src/telegram/transport.ts'
import type { ChatTarget } from '../src/transport.ts'
import { FakeTransport, testConfig } from './helpers.ts'

const SESSION = '1a2b3c4d-1111-4222-8333-444455556666'
const TARGET: ChatTarget = { chatId: 42, threadId: 7 }

/** Sessions of one realm: the one above has a thread, any other id is unknown. */
const sessions = {
  resolve(ref: string, realm: string): SessionRow {
    if (realm === 'main' && ref.length >= 6 && SESSION.startsWith(ref))
      return { id: SESSION } as SessionRow
    throw new SessionError(`Session "${ref}" not found`)
  },
  target: (): ChatTarget => TARGET,
}

function setup(transport = new FakeTransport()) {
  const workspace = mkdtempSync(join(tmpdir(), 'assistant-outbox-'))
  const outbox = new Outbox({ realm: 'main', workspace, sessions, transport })
  const folder = join(workspace, OUTBOX_FOLDER)
  return { workspace, outbox, folder, transport }
}

test('a message file names its session, and a name being written is no message', () => {
  assert.equal(messageSession('1a2b3c4d.txt'), '1a2b3c4d')
  assert.equal(messageSession('1A2B3C4D.1765930000.42.txt'), '1a2b3c4d')
  assert.equal(messageSession(`${SESSION}.x.txt`), SESSION)
  assert.equal(messageSession('.1a2b3c4d.tmp.txt'), undefined)
  assert.equal(messageSession('1a2b3c4d.json'), undefined)
  assert.equal(messageSession('dd4b5.txt'), undefined, 'too short an id')
  assert.equal(messageSession('notes.txt'), undefined)
})

test('a message reaches the thread of its session as plain text, and its file is gone', async () => {
  const { outbox, folder, transport } = setup()
  assert.ok(outbox.ensure())
  writeFileSync(join(folder, '1a2b3c4d.1.txt'), '﻿Сериал / *Название*_1\n')
  assert.equal(await outbox.deliver(), 1)
  assert.deepEqual(transport.sent, [
    {
      target: TARGET,
      markdown: 'Сериал / *Название*_1',
      options: { plain: true },
    },
  ])
  assert.deepEqual(readdirSync(folder), [])
})

test('the outbox is made on the first look, and files of other kinds stay', async () => {
  const { outbox, folder, transport } = setup()
  assert.equal(await outbox.deliver(), 0)
  assert.ok(existsSync(folder))
  writeFileSync(join(folder, '.1a2b3c4d.tmp'), 'being written')
  writeFileSync(join(folder, 'readme.md'), 'not a message')
  assert.equal(await outbox.deliver(), 0)
  assert.deepEqual(transport.sent, [])
  assert.deepEqual(readdirSync(folder).toSorted(), [
    '.1a2b3c4d.tmp',
    'readme.md',
  ])
})

test('messages go out in the order their files were written', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  const now = Date.now() / 1000
  for (const [name, text, age] of [
    ['1a2b3c4d.b.txt', 'second', 20],
    ['1a2b3c4d.c.txt', 'third', 10],
    ['1a2b3c4d.a.txt', 'first', 30],
  ] as const) {
    const path = join(folder, name)
    writeFileSync(path, text)
    utimesSync(path, now - age, now - age)
  }
  assert.equal(await outbox.deliver(), 3)
  assert.deepEqual(
    transport.sent.map(message => message.markdown),
    ['first', 'second', 'third'],
  )
})

test('a message that cannot be delivered is dropped and logged, and the rest still go', async () => {
  const failing = new FakeTransport()
  const sent: string[] = []
  failing.send = (_target, text) => {
    if (text === 'to a deleted topic')
      return Promise.reject(new Error('message thread not found'))
    sent.push(text)
    return Promise.resolve([1])
  }
  const { outbox, folder } = setup(failing)
  outbox.ensure()
  writeFileSync(join(folder, '1a2b3c4d.1.txt'), 'to a deleted topic')
  writeFileSync(join(folder, 'ffffffff.2.txt'), 'to no session')
  writeFileSync(join(folder, '1a2b3c4d.3.txt'), '  \n')
  writeFileSync(join(folder, '1a2b3c4d.4.txt'), 'x'.repeat(MESSAGE_LIMIT + 1))
  mkdirSync(join(folder, '1a2b3c4d.5.txt'))
  writeFileSync(join(folder, '1a2b3c4d.6.txt'), 'delivered')
  assert.equal(await outbox.deliver(), 1)
  assert.deepEqual(sent, ['delivered'])
  // A folder cannot be deleted as a file: it stays and is never sent.
  assert.deepEqual(readdirSync(folder), ['1a2b3c4d.5.txt'])
  assert.equal(await outbox.deliver(), 0)
})

test('a session of another realm is not reached through the outbox', async () => {
  const transport = new FakeTransport()
  const workspace = mkdtempSync(join(tmpdir(), 'assistant-outbox-'))
  const outbox = new Outbox({ realm: '2', workspace, sessions, transport })
  outbox.ensure()
  writeFileSync(join(workspace, OUTBOX_FOLDER, '1a2b3c4d.txt'), 'hello')
  assert.equal(await outbox.deliver(), 0)
  assert.deepEqual(transport.sent, [])
})

test('an outbox replaced by a link is not followed, and the files it leads to stay', async () => {
  const { workspace, outbox, transport } = setup()
  const elsewhere = mkdtempSync(join(tmpdir(), 'assistant-elsewhere-'))
  writeFileSync(join(elsewhere, '1a2b3c4d.txt'), 'not for the outbox')
  symlinkSync(elsewhere, join(workspace, OUTBOX_FOLDER))
  assert.equal(outbox.ensure(), false)
  assert.equal(await outbox.deliver(), 0)
  assert.deepEqual(transport.sent, [])
  assert.deepEqual(readdirSync(elsewhere), ['1a2b3c4d.txt'])
})

interface Writable {
  sandbox: { filesystem: { allowWrite: string[] } }
}

test('an executor writes the outbox of its realm, but not through a link in its place', () => {
  const config = testConfig()
  const allowWrite = () =>
    (executorSettings(config) as unknown as Writable).sandbox.filesystem
      .allowWrite
  mkdirSync(config.paths.workspace, { recursive: true })
  assert.deepEqual(allowWrite(), [], 'no outbox yet')
  const elsewhere = mkdtempSync(join(tmpdir(), 'assistant-elsewhere-'))
  symlinkSync(elsewhere, outboxPath(config))
  assert.deepEqual(allowWrite(), [], 'a link opens nothing')
  const other = testConfig()
  mkdirSync(outboxPath(other), { recursive: true })
  assert.deepEqual(
    (executorSettings(other) as unknown as Writable).sandbox.filesystem
      .allowWrite,
    [outboxPath(other)],
  )
})

test('plain text reaches Telegram as it is, without Markdown', async () => {
  const calls: { chatId: number; text: string; other: object }[] = []
  const bot = {
    api: {
      sendMessage: (chatId: number, text: string, other: object) => {
        calls.push({ chatId, text, other })
        return Promise.resolve({ message_id: calls.length })
      },
      sendRichMessage: () => {
        throw new Error('plain text must not be parsed as Markdown')
      },
    },
  } as unknown as Bot
  const ids = await new TelegramTransport(bot).send(
    TARGET,
    'Сериал / *Название*',
    { plain: true },
  )
  assert.deepEqual(ids, [1])
  assert.deepEqual(calls, [
    {
      chatId: 42,
      text: 'Сериал / *Название*',
      other: {
        message_thread_id: 7,
        disable_notification: undefined,
        reply_markup: undefined,
      },
    },
  ])
})

const GAP = '\u2014'

test('the blank line between a list and the next block is kept by a line Telegram does not drop', async () => {
  const markdown = [
    'Нужно от тебя:',
    '',
    '1. Пункт',
    '2. Пункт',
    '',
    'Почта:',
    '',
    '- Пункт',
    '',
    '## Заголовок',
    '',
    'Абзац.',
  ].join('\n')
  const sent: unknown[] = []
  const bot = {
    api: {
      sendRichMessage: (_chatId: number, rich: unknown) => {
        sent.push(rich)
        return Promise.resolve({ message_id: sent.length })
      },
    },
  } as unknown as Bot
  await new TelegramTransport(bot).send(TARGET, markdown)
  assert.deepEqual(sent, [
    {
      markdown: [
        'Нужно от тебя:',
        '',
        '1. Пункт',
        '2. Пункт',
        GAP,
        'Почта:',
        '',
        '- Пункт',
        GAP,
        '## Заголовок',
        '',
        'Абзац.',
      ].join('\n'),
    },
  ])
})

const same = (text: string) => {
  assert.equal(keepBlockGaps(text), text)
}

test('only the blank line that ends a list is replaced', () => {
  // A loose list, a continuation of an item and a list at the end stay as they are.
  same('1. а\n\n2. б')
  same('- а\n\n  продолжение\n- б')
  same('- а\n')
  // Repeated blank lines: only a blank line right before the next block is replaced.
  assert.equal(keepBlockGaps('- а\n\n\nТекст'), `- а\n\n${GAP}\nТекст`)
  // A blank line inside a code block, even one that follows list-like text, is code.
  same('```\n- а\n\nТекст\n```')
  assert.equal(
    keepBlockGaps('- а\n```\nкод\n```\n\nТекст'),
    '- а\n```\nкод\n```\n\nТекст',
  )
  // Text, a heading or a quote after a paragraph is no list.
  same('Абзац.\n\nЕщё абзац.')
})
