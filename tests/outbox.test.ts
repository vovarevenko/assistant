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
import { richMarkdown, TelegramTransport } from '../src/telegram/transport.ts'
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
/** Two trailing spaces: the hard line break of Markdown. */
const BR = '  '

const richBot = (sent: unknown[]) =>
  ({
    api: {
      sendRichMessage: (_chatId: number, rich: unknown) => {
        sent.push(rich)
        return Promise.resolve({ message_id: sent.length })
      },
    },
  }) as unknown as Bot

test('the summary keeps its lines: the date over the limit, a gap line and a heading after a list', async () => {
  // A single newline in Markdown is soft, and a line right after an item is a lazy continuation of
  // it: Telegram showed the date and the limit on one line and put the gap, the next heading and
  // the next list into the last item, numbering all the lists of the summary through.
  const markdown = [
    '18 декабря, пятница',
    '🟢 осталось 91% лимита на 5 дней',
    '',
    'Сегодня:',
    '1. 🤖 08:30 — Английский',
    '2. 👤 10:00 — Созвон',
    '',
    'Воскресенье:',
    '1. 🤖 10:00 — Разбор недели',
    '',
    'Почта:',
    '- Пункт',
    '',
    '## Заголовок',
    '',
    'Абзац,',
    'и вторая строка.',
  ].join('\n')
  const sent: unknown[] = []
  await new TelegramTransport(richBot(sent)).send(TARGET, markdown)
  assert.deepEqual(sent, [
    {
      markdown: [
        `18 декабря, пятница${BR}`,
        '🟢 осталось 91% лимита на 5 дней',
        '',
        `Сегодня:${BR}`,
        `1. 🤖 08:30 — Английский${BR}`,
        '2. 👤 10:00 — Созвон',
        // The blank line stays and ends the list; the gap starts a block of its own.
        '',
        `${GAP}${BR}`,
        `Воскресенье:${BR}`,
        '1. 🤖 10:00 — Разбор недели',
        '',
        `${GAP}${BR}`,
        `Почта:${BR}`,
        '- Пункт',
        '',
        `${GAP}${BR}`,
        '## Заголовок',
        '',
        `Абзац,${BR}`,
        'и вторая строка.',
      ].join('\n'),
    },
  ])
})

const same = (text: string) => {
  assert.equal(richMarkdown(text), text)
}

test('a gap line goes only after the blank line that ends a list', () => {
  // A loose list, a continuation of an item and a list at the end get no gap.
  same('1. а\n\n2. б')
  same(`- а\n\n  продолжение${BR}\n- б`)
  same('- а\n')
  // Repeated blank lines: the gap goes right before the next block.
  assert.equal(richMarkdown('- а\n\n\nТекст'), `- а\n\n\n${GAP}${BR}\nТекст`)
  // A blank line inside a code block, even one that follows list-like text, is code.
  same('```\n- а\n\nТекст\n```')
  same('- а\n```\nкод\n```\n\nТекст')
  // Text after a paragraph is no list.
  same('Абзац.\n\nЕщё абзац.')
})

test('every newline outside code and tables becomes a hard line break', () => {
  assert.equal(richMarkdown('а\nб\nв'), `а${BR}\nб${BR}\nв`)
  assert.equal(richMarkdown('> а\n> б'), `> а${BR}\n> б`)
  // A line that already ends with a hard break keeps it as it is.
  same(`а${BR}\nб`)
  same('а\\\nб')
  // Code keeps its text, and table rows are no paragraph.
  same('```\nа\nб\n```')
  same('| а | б |\n|---|---|\n| 1 | 2 |')
})
