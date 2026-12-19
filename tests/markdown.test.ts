import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Bot } from 'grammy'
import type { MessageEntity } from 'grammy/types'

import { formatMarkdown, splitFormatted } from '../src/telegram/markdown.ts'
import { TelegramTransport } from '../src/telegram/transport.ts'

const TARGET = { chatId: 42, threadId: 7 }

interface Call {
  method: string
  text: string
  other: { entities?: MessageEntity[] } & Record<string, unknown>
}

/** A bot that records what the transport asks of Telegram. */
function recorder(calls: Call[], refuse?: (call: Call) => boolean): Bot {
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      const call = {
        method,
        text: String(args.at(-2)),
        other: args.at(-1) as Call['other'],
      }
      if (refuse?.(call))
        return Promise.reject(new Error("Bad Request: can't parse entities"))
      calls.push(call)
      return Promise.resolve({ message_id: calls.length })
    }
  return {
    api: {
      sendMessage: record('sendMessage'),
      editMessageText: record('editMessageText'),
      sendMessageDraft: record('sendMessageDraft'),
    },
  } as unknown as Bot
}

/** The text an entity covers. */
const covered = (text: string, entity: MessageEntity) =>
  text.slice(entity.offset, entity.offset + entity.length)

/** The summary of the owner's sample: the quick part of the gateway, then the answer of the model. */
const SAMPLE_QUICK = [
  '18 декабря, пятница',
  '91% лимита на 5 дней 🟢',
  '',
  'Завтра:',
  '• 🤖 08:30 — урок английского',
  '',
  'Воскресенье:',
  '• 🤖 10:00 — Медиа: Сорокин',
  '',
  'Понедельник:',
  '• 🤖 10:00 — Медиа: Иванов №17–18, Петров',
  '• 🫵 11:00 — Медиа: обсудить инфраструктуру и шифрование',
  '',
  'Вторник:',
  '• 🤖 10:00 — Медиа: Кинопоиск',
].join('\n')

const SAMPLE_MODEL = [
  'Почта:',
  '1. App Store Connect: с апреля 2027 года сборки будут принимать только с iOS 27 SDK (Xcode 27). Пока это лишь предупреждение.',
  '2. Revolut: уточнили условия комиссий за международные платежи.',
  '',
  'Календарь, завтра:',
  '• 18:00 — Call with Alex',
].join('\n')

test('both parts of the summary reach Telegram line for line, blank lines included', async () => {
  // Telegram parsed the Markdown of a rich message itself and showed paragraphs with no gap,
  // so the blocks of the summary stuck together. A plain message shows its text as it is.
  const calls: Call[] = []
  const transport = new TelegramTransport(recorder(calls))
  await transport.send(TARGET, SAMPLE_QUICK)
  await transport.send(TARGET, SAMPLE_MODEL)
  assert.deepEqual(
    calls.map(call => [call.method, call.text, call.other.entities]),
    [
      ['sendMessage', SAMPLE_QUICK, []],
      ['sendMessage', SAMPLE_MODEL, []],
    ],
  )
  assert.deepEqual(calls[0]?.other, {
    message_thread_id: 7,
    link_preview_options: { is_disabled: true },
    disable_notification: undefined,
    reply_markup: undefined,
    entities: [],
  })
})

test('Markdown lists of the model keep their lines and blank lines, bullets become dots', () => {
  const markdown = [
    'Почта:',
    '- Пункт',
    '- [x] Готово',
    '- [ ] Не готово',
    '',
    'Календарь, завтра:',
    '* 18:00 — Call',
    '',
    '',
    '1. Первый',
    '  2. Второй',
    '',
    'Абзац,',
    'и вторая строка.  ',
    'Третья\\',
    'Четвёртая',
  ].join('\n')
  assert.deepEqual(formatMarkdown(markdown), {
    text: [
      'Почта:',
      '• Пункт',
      '☑ Готово',
      '☐ Не готово',
      '',
      'Календарь, завтра:',
      '• 18:00 — Call',
      '',
      '',
      '1. Первый',
      '  2. Второй',
      '',
      'Абзац,',
      'и вторая строка.',
      'Третья',
      'Четвёртая',
    ].join('\n'),
    entities: [],
  })
})

test('links of the work block stay links', async () => {
  const calls: Call[] = []
  const markdown = [
    'В работе:',
    '1. [blog · шапка](https://t.me/example_bot/41), 12 мин',
    '2. «api · тесты», в очереди',
  ].join('\n')
  await new TelegramTransport(recorder(calls)).send(TARGET, markdown)
  const [call] = calls
  assert.ok(call)
  assert.equal(
    call.text,
    'В работе:\n1. blog · шапка, 12 мин\n2. «api · тесты», в очереди',
  )
  assert.deepEqual(call.other.entities, [
    {
      type: 'text_link',
      offset: 13,
      length: 'blog · шапка'.length,
      url: 'https://t.me/example_bot/41',
    },
  ])
  const [link] = call.other.entities ?? []
  assert.ok(link)
  assert.equal(covered(call.text, link), 'blog · шапка')
})

test('a numbered list that goes on from an earlier block keeps its numbers and lines', async () => {
  const calls: Call[] = []
  const markdown = [
    'Нужно от тебя:',
    '1. Renfe: сменить пароль.',
    '2. [Почему не пришла сводка](https://t.me/example_bot/41): вопрос?',
    '',
    'В работе:',
    '3. [blog · шапка](https://t.me/example_bot/45), 27 мин',
    '',
    'Расписание:',
    '4. 🗓️ сегодня (сб) 17:00 — Call with Denis',
    '16. 🫵 пт 10:00 — Медиа: Савельев',
    '',
    'Прочее:',
    '17. GitHub: упал Rebuild',
  ].join('\n')
  await new TelegramTransport(recorder(calls)).send(TARGET, markdown)
  const [call] = calls
  assert.ok(call)
  assert.equal(
    call.text,
    [
      'Нужно от тебя:',
      '1. Renfe: сменить пароль.',
      '2. Почему не пришла сводка: вопрос?',
      '',
      'В работе:',
      '3. blog · шапка, 27 мин',
      '',
      'Расписание:',
      '4. 🗓️ сегодня (сб) 17:00 — Call with Denis',
      '16. 🫵 пт 10:00 — Медиа: Савельев',
      '',
      'Прочее:',
      '17. GitHub: упал Rebuild',
    ].join('\n'),
  )
  assert.equal(call.other.parse_mode, undefined)
})

test('inline markup becomes entities, and what is no markup stays text', () => {
  const { text, entities } = formatMarkdown(
    '**жирный** и *курсив*, _тоже_, ~~нет~~, ||тайна||, `код *как есть*`, snake_case_name, 2 * 3 * 4, \\*звёздочки\\*',
  )
  assert.equal(
    text,
    'жирный и курсив, тоже, нет, тайна, код *как есть*, snake_case_name, 2 * 3 * 4, *звёздочки*',
  )
  assert.deepEqual(
    entities.map(entity => [entity.type, covered(text, entity)]),
    [
      ['bold', 'жирный'],
      ['italic', 'курсив'],
      ['italic', 'тоже'],
      ['strikethrough', 'нет'],
      ['spoiler', 'тайна'],
      ['code', 'код *как есть*'],
    ],
  )
})

test('nested markup and links with markup inside are entities within entities', () => {
  const { text, entities } = formatMarkdown(
    '**жирный с [ссылкой](https://example.com/a_(b))** и [`код`](https://example.com)',
  )
  assert.equal(text, 'жирный с ссылкой и код')
  assert.deepEqual(
    entities.map(entity => [entity.type, covered(text, entity)]),
    [
      ['text_link', 'ссылкой'],
      ['bold', 'жирный с ссылкой'],
      ['code', 'код'],
      ['text_link', 'код'],
    ],
  )
  const [link] = entities
  assert.equal(
    link?.type === 'text_link' ? link.url : undefined,
    'https://example.com/a_(b)',
  )
})

test('a link Telegram cannot open is shown as text with its address', () => {
  assert.deepEqual(formatMarkdown('См. [заметку](notes/a.md).'), {
    text: 'См. заметку (notes/a.md).',
    entities: [],
  })
})

test('headings, quotes, rules and code blocks keep their lines', () => {
  const markdown = [
    '## Итог',
    '',
    '> цитата',
    '> вторая строка',
    '',
    '---',
    '',
    '```ts',
    'const a = 1',
    '',
    'const b = **2**',
    '```',
    'После кода.',
  ].join('\n')
  const { text, entities } = formatMarkdown(markdown)
  assert.equal(
    text,
    [
      'Итог',
      '',
      'цитата',
      'вторая строка',
      '',
      '———',
      '',
      'const a = 1',
      '',
      'const b = **2**',
      'После кода.',
    ].join('\n'),
  )
  assert.deepEqual(
    entities.map(entity => [entity.type, covered(text, entity)]),
    [
      ['bold', 'Итог'],
      ['blockquote', 'цитата\nвторая строка'],
      ['pre', 'const a = 1\n\nconst b = **2**'],
    ],
  )
  const code = entities.at(-1)
  assert.equal(code?.type === 'pre' ? code.language : undefined, 'ts')
})

test('a table becomes a monospace block with aligned columns', () => {
  const { text, entities } = formatMarkdown(
    [
      'Таблица:',
      '| Метрика | Значение |',
      '|:--------|---------:|',
      '| Скорость | **42** |',
      '| Статус | готово |',
    ].join('\n'),
  )
  assert.equal(
    text,
    [
      'Таблица:',
      'Метрика   Значение',
      '────────  ────────',
      'Скорость        42',
      'Статус      готово',
    ].join('\n'),
  )
  assert.deepEqual(
    entities.map(entity => [entity.type, entity.offset]),
    [['pre', 'Таблица:\n'.length]],
  )
})

const block = (n: number) =>
  `[Блок ${String(n)}](https://example.com/${String(n)})\n${'х'.repeat(30)}`

test('a long text is split at blank lines, and entities follow their part', () => {
  const formatted = formatMarkdown([1, 2, 3, 4].map(block).join('\n\n'))
  const parts = splitFormatted(formatted, 90)
  assert.deepEqual(
    parts.map(part => part.text.split('\n')[0]),
    ['Блок 1', 'Блок 3'],
  )
  for (const part of parts) {
    assert.ok(part.text.length <= 90)
    assert.deepEqual(
      part.entities.map(entity => covered(part.text, entity)),
      part.text.split('\n\n').map(chunk => chunk.split('\n')[0]),
    )
  }
})

test('an edit and a draft are formatted the same way, and refused entities still deliver the text', async () => {
  const calls: Call[] = []
  const transport = new TelegramTransport(
    recorder(
      calls,
      call => call.text === 'сбой' && call.other.entities !== undefined,
    ),
  )
  await transport.edit(42, 5, 'Строка\n\n**жирная**')
  await transport.draft(TARGET, 9, 'Пишу\n\n- пункт')
  await transport.send(TARGET, '**сбой**')
  assert.deepEqual(
    calls.map(call => [call.method, call.text, call.other.entities]),
    [
      [
        'editMessageText',
        'Строка\n\nжирная',
        [{ type: 'bold', offset: 8, length: 6 }],
      ],
      ['sendMessageDraft', 'Пишу\n\n• пункт', []],
      ['sendMessage', 'сбой', undefined],
    ],
  )
})
