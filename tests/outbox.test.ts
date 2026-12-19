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

import type { Bot, InputFile } from 'grammy'

import { executorSettings } from '../src/agent/settings.ts'
import {
  CAPTION_WAIT_MS,
  IMAGE_LIMIT,
  MESSAGE_LIMIT,
  messageSession,
  Outbox,
  OUTBOX_FOLDER,
  outboxPath,
} from '../src/outbox.ts'
import { SessionError } from '../src/sessions/service.ts'
import type { SessionRow } from '../src/store.ts'
import { TelegramTransport } from '../src/telegram/transport.ts'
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

/** A picture: the signature of a PNG and some bytes. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('picture'),
])
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.from('jpg'),
])

/** A text file waits for a picture only when the test says so: a fresh file would wait. */
function setup(transport = new FakeTransport(), captionWait = 0) {
  const workspace = mkdtempSync(join(tmpdir(), 'assistant-outbox-'))
  const outbox = new Outbox({
    realm: 'main',
    workspace,
    sessions,
    transport,
    captionWait,
  })
  const folder = join(workspace, OUTBOX_FOLDER)
  return { workspace, outbox, folder, transport }
}

test('a message file names its session, and a name being written is no message', () => {
  assert.equal(messageSession('1a2b3c4d.txt'), '1a2b3c4d')
  assert.equal(messageSession('1A2B3C4D.1765930000.42.txt'), '1a2b3c4d')
  assert.equal(messageSession(`${SESSION}.x.txt`), SESSION)
  assert.equal(messageSession('.1a2b3c4d.tmp.txt'), undefined)
  assert.equal(messageSession('1a2b3c4d.5.png'), '1a2b3c4d')
  assert.equal(messageSession('1a2b3c4d.5.JPG'), '1a2b3c4d')
  assert.equal(messageSession('1a2b3c4d.5.jpeg'), '1a2b3c4d')
  assert.equal(messageSession('.1a2b3c4d.5.png'), undefined)
  assert.equal(messageSession('1a2b3c4d.5.gif'), undefined)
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

test('a picture goes with its caption in one message, and both files are gone', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  writeFileSync(join(folder, '1a2b3c4d.1.txt'), 'Название *видео*\n')
  writeFileSync(join(folder, '1a2b3c4d.1.png'), PNG)
  assert.equal(await outbox.deliver(), 1)
  assert.deepEqual(
    transport.sent,
    [],
    'the caption is not a message of its own',
  )
  assert.deepEqual(transport.photos, [
    {
      target: TARGET,
      photo: { name: 'image.png', bytes: PNG },
      caption: 'Название *видео*',
    },
  ])
  assert.deepEqual(readdirSync(folder), [])
})

test('a picture goes without a caption, and a JPEG is as good as a PNG', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  writeFileSync(join(folder, '1a2b3c4d.1.jpeg'), JPEG)
  writeFileSync(join(folder, '1a2b3c4d.2.JPG'), JPEG)
  assert.equal(await outbox.deliver(), 2)
  assert.deepEqual(
    transport.photos.map(({ photo, caption }) => [photo.name, caption]),
    [
      ['image.jpg', undefined],
      ['image.jpg', undefined],
    ],
  )
  assert.deepEqual(readdirSync(folder), [])
})

test('a caption longer than Telegram takes follows the picture whole', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  const long = 'я'.repeat(1025)
  const fits = 'я'.repeat(1024)
  writeFileSync(join(folder, '1a2b3c4d.1.txt'), fits)
  writeFileSync(join(folder, '1a2b3c4d.1.png'), PNG)
  writeFileSync(join(folder, '1a2b3c4d.2.txt'), long)
  writeFileSync(join(folder, '1a2b3c4d.2.png'), PNG)
  const now = Date.now() / 1000
  utimesSync(join(folder, '1a2b3c4d.1.png'), now - 20, now - 20)
  assert.equal(await outbox.deliver(), 2)
  assert.deepEqual(
    transport.photos.map(({ caption }) => caption),
    [fits, undefined],
  )
  assert.deepEqual(
    transport.sent.map(message => [message.markdown, message.options]),
    [[long, { plain: true }]],
  )
})

test('a text file waits for the picture it may be the caption of', async () => {
  const { outbox, folder, transport } = setup(
    new FakeTransport(),
    CAPTION_WAIT_MS,
  )
  outbox.ensure()
  const caption = join(folder, '1a2b3c4d.1.txt')
  writeFileSync(caption, 'later a picture')
  assert.equal(await outbox.deliver(), 0, 'just written: it may be a caption')
  assert.deepEqual(readdirSync(folder), ['1a2b3c4d.1.txt'])
  writeFileSync(join(folder, '1a2b3c4d.1.png'), PNG)
  assert.equal(await outbox.deliver(), 1)
  assert.equal(transport.photos[0]?.caption, 'later a picture')
  assert.equal(transport.sent.length, 0)
  assert.deepEqual(readdirSync(folder), [])
  // No picture comes: after the wait the text goes alone, as a text message.
  writeFileSync(caption, 'no picture')
  const old = Date.now() / 1000 - CAPTION_WAIT_MS / 1000 - 1
  utimesSync(caption, old, old)
  assert.equal(await outbox.deliver(), 1)
  assert.deepEqual(
    transport.sent.map(message => message.markdown),
    ['no picture'],
  )
})

test('a picture that cannot be sent is dropped with its caption, and the rest go', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  writeFileSync(join(folder, '1a2b3c4d.1.png'), Buffer.alloc(IMAGE_LIMIT + 1))
  writeFileSync(join(folder, '1a2b3c4d.1.txt'), 'caption of a large one')
  writeFileSync(join(folder, '1a2b3c4d.2.png'), 'not a picture')
  writeFileSync(join(folder, '1a2b3c4d.3.png'), '')
  writeFileSync(join(folder, 'ffffffff.4.png'), PNG)
  writeFileSync(join(folder, '1a2b3c4d.5.png'), PNG)
  writeFileSync(join(folder, '1a2b3c4d.5.txt'), '  \n')
  assert.equal(await outbox.deliver(), 1)
  assert.deepEqual(
    transport.photos.map(({ caption }) => caption),
    [undefined],
  )
  assert.deepEqual(transport.sent, [])
  assert.deepEqual(readdirSync(folder), [])
})

test('a picture is not followed through a link', async () => {
  const { outbox, folder, transport } = setup()
  outbox.ensure()
  const elsewhere = mkdtempSync(join(tmpdir(), 'assistant-elsewhere-'))
  writeFileSync(join(elsewhere, 'secret.png'), PNG)
  symlinkSync(join(elsewhere, 'secret.png'), join(folder, '1a2b3c4d.1.png'))
  assert.equal(await outbox.deliver(), 0)
  assert.deepEqual(transport.photos, [])
  assert.deepEqual(readdirSync(elsewhere), ['secret.png'])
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

test('a picture reaches Telegram as a picture with its caption', async () => {
  const calls: { chatId: number; name: string; other: object }[] = []
  const bot = {
    api: {
      sendPhoto: (chatId: number, file: InputFile, other: object) => {
        calls.push({ chatId, name: file.filename ?? '', other })
        return Promise.resolve({ message_id: 9 })
      },
    },
  } as unknown as Bot
  const id = await new TelegramTransport(bot).sendPhoto(
    TARGET,
    { name: 'image.png', bytes: PNG },
    'Название',
  )
  assert.equal(id, 9)
  assert.deepEqual(calls, [
    {
      chatId: 42,
      name: 'image.png',
      other: { message_thread_id: 7, caption: 'Название' },
    },
  ])
})
