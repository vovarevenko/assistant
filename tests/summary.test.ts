import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { LimitsSnapshot } from '../src/limits.ts'
import { type SessionRow, Store, type TaskRow } from '../src/store.ts'
import {
  quickSummary,
  type QuickSummaryInput,
  STATUS_REQUEST,
} from '../src/summary.ts'

const HOUR = 3_600_000
// Friday, 18 December 2026, 10:00 in Moscow.
const NOW = Date.UTC(2026, 11, 18, 7, 0)
const policy = {
  backgroundPausePercent: 85,
  idleCeilingPercent: 95,
  idlePaceMarginPercent: 10,
  idleFinalHours: 24,
}

let counter = 0
function task(
  title: string,
  settings: string,
  overrides: Partial<TaskRow> = {},
): TaskRow {
  counter += 1
  return {
    realm: 'main',
    id: `id-${String(counter)}`,
    identifier: `ENG-${String(counter)}`,
    title,
    url: `https://linear.example/ENG-${String(counter)}`,
    description: `Text\n\n\`\`\`assistant\n${settings}\n\`\`\``,
    state_type: 'unstarted',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-01T00:00:00Z',
    last_run_at: null,
    last_outcome: null,
    running: 0,
    ...overrides,
  }
}

const scheduled = (
  title: string,
  at: string,
  overrides: Partial<TaskRow> = {},
) => task(title, `run: scheduled\nat: ${at}`, overrides)

const week = (utilization: number, resetInHours: number): LimitsSnapshot => ({
  sevenDay: {
    utilization,
    resetsAt: NOW + resetInHours * HOUR,
    observedAt: NOW - 60_000,
  },
})

function summary(input: Partial<QuickSummaryInput> = {}): string {
  return quickSummary({
    now: NOW,
    timezone: 'Europe/Moscow',
    language: 'ru',
    sessions: [],
    tasks: [],
    limits: {},
    policy,
    ...input,
  })
}

function sessionAsking(
  store: Store,
  title: string,
  note: string,
  overrides: {
    kind?: 'assistant' | 'executor'
    parentId?: string
    taskId?: string
    threadId?: number
    hoursAgo?: number
  } = {},
): SessionRow {
  const session = store.createSession({
    kind: overrides.kind ?? 'assistant',
    cwd: '/h',
    title,
    parentId: overrides.parentId ?? null,
    taskId: overrides.taskId ?? null,
    threadId: overrides.threadId ?? null,
  })
  store.updateSession(session.id, {
    turn_status: 'question',
    turn_note: note,
    last_activity_at: NOW - (overrides.hoursAgo ?? 1) * HOUR,
  })
  const row = store.getSession(session.id)
  assert.ok(row)
  return row
}

test('the summary opens with the date in words and leaves out empty blocks', () => {
  assert.equal(summary(), '18 декабря, пятница')
})

test('questions of sessions are listed, except the one of the session that asks', () => {
  const store = new Store(':memory:')
  const drafts = sessionAsking(store, 'Черновики', 'выложить сейчас?')
  const self = sessionAsking(store, 'Сводка', 'не в счёт')
  const text = summary({ sessions: [drafts, self], self })
  assert.equal(
    text,
    '18 декабря, пятница\n\nНужно от тебя:\n• «Черновики»: выложить сейчас?',
  )
})

const link = (id: number) => `https://t.me/bot/${String(id)}`
const needs = (text: string) => text.split('\n\n')[1]

test('a question is a link to the thread of its session when the transport builds one', () => {
  const store = new Store(':memory:')
  const drafts = sessionAsking(store, 'Черновики', 'выложить сейчас?', {
    threadId: 7,
  })
  const bare = sessionAsking(store, 'Без темы', 'как быть?')
  assert.equal(
    needs(summary({ sessions: [drafts, bare], threadLink: link })),
    'Нужно от тебя:\n• [Черновики](https://t.me/bot/7): выложить сейчас?\n• «Без темы»: как быть?',
  )
  assert.equal(
    needs(summary({ sessions: [drafts], threadLink: () => undefined })),
    'Нужно от тебя:\n• «Черновики»: выложить сейчас?',
    'no link, the title in guillemets',
  )
})

test('questions of executors that report to someone are not listed', () => {
  const store = new Store(':memory:')
  const parent = sessionAsking(store, 'Родитель', 'не в счёт', {
    hoursAgo: 99,
  })
  const asking = (title: string, extra: object) =>
    sessionAsking(store, title, 'вопрос', { kind: 'executor', ...extra })
  const sessions = [
    asking('запущен ассистентом', { parentId: parent.id }),
    asking('задача трекера', { taskId: 'task-1' }),
    asking('тема проекта', {}),
    sessionAsking(store, 'ассистент', 'вопрос'),
  ]
  assert.equal(
    needs(summary({ sessions })),
    'Нужно от тебя:\n• «тема проекта»: вопрос\n• «ассистент»: вопрос',
  )
})

test('a question older than twelve hours is not listed', () => {
  const store = new Store(':memory:')
  const fresh = sessionAsking(store, 'свежий', 'да?', { hoursAgo: 11 })
  const stale = sessionAsking(store, 'старый', 'нет?', { hoursAgo: 13 })
  assert.equal(
    needs(summary({ sessions: [fresh, stale] })),
    'Нужно от тебя:\n• «свежий»: да?',
  )
  assert.equal(summary({ sessions: [stale] }), '18 декабря, пятница')
})

test('a question the owner has written after is answered, one they wrote within its turn is not', () => {
  const store = new Store(':memory:')
  // The owner answered, and the turn on the answer still runs, waits for a restart or was lost.
  const answered = sessionAsking(store, 'Иконки', 'появилась иконка?')
  store.updateSession(answered.id, { last_request_at: NOW - HOUR / 2 })
  // The owner wrote while the turn that asked was still at work: the question came after.
  const asked = sessionAsking(store, 'Выкладка', 'выложить?')
  store.updateSession(asked.id, { last_request_at: NOW - 2 * HOUR })
  const sessions = [answered, asked].map(row => {
    const current = store.getSession(row.id)
    assert.ok(current)
    return current
  })
  assert.equal(
    needs(summary({ sessions })),
    'Нужно от тебя:\n• «Выкладка»: выложить?',
  )
})

const days = (text: string) => text.split('\n\n').slice(1)

test('the schedule is one list by time: today and tomorrow whole, then up to ten runs, a week ahead', () => {
  const tasks = [
    scheduled('шестой', '2026-12-22 09:00'),
    scheduled('урок английского', '2026-12-19 08:30'),
    scheduled('второй', '2026-12-20 10:00'),
    scheduled('позже', '2026-12-18 23:30'),
    scheduled('вечером', '2026-12-18 19:00', {}),
    scheduled('прошедший', '2026-12-18 09:00'),
    scheduled('закрытый', '2026-12-18 12:00', { state_type: 'completed' }),
    scheduled('через неделю', '2026-12-25 10:00'),
    task('сводка', 'run: scheduled\nat: 2026-12-19 10:00\nrepeat: 1d', {
      description:
        'Сделай сводку по скиллу `status`.\n\n```assistant\nrun: scheduled\nat: 2026-12-19 10:00\nrepeat: 1d\n```',
    }),
    task('сводка командой', 'run: scheduled\nat: 2026-12-19 10:30', {
      description:
        'Присылай мне результат команды `/status` каждый день.\n\n```assistant\nrun: scheduled\nat: 2026-12-19 10:30\n```',
    }),
    task('несрочная', 'run: idle'),
  ]
  assert.deepEqual(days(summary({ tasks })), [
    [
      'Расписание:',
      '• 🤖 сегодня (пт) 19:00 — вечером',
      '• 🤖 сегодня (пт) 23:30 — позже',
      '• 🤖 завтра (сб) 08:30 — урок английского',
      '• 🤖 вс 10:00 — второй',
      '• 🤖 вт 09:00 — шестой',
    ].join('\n'),
  ])
})

test('the schedule adds later days whole while it has under ten runs, and never cuts a day', () => {
  const later = Array.from({ length: 8 }, (_, i) =>
    scheduled(`позже ${String(i)}`, `2026-12-21 1${String(i)}:00`),
  )
  const today = Array.from({ length: 3 }, (_, i) =>
    scheduled(`сегодня ${String(i)}`, `2026-12-18 1${String(i)}:00`),
  )
  const text = summary({ tasks: [...later, ...today] })
  assert.equal(text.match(/• /g)?.length, 11)
  assert.ok(text.includes('• 🤖 пн 10:00 — позже 0'))
  assert.ok(text.includes('• 🤖 пн 17:00 — позже 7'))
  const spread = summary({
    tasks: [
      ...Array.from({ length: 9 }, (_, i) =>
        scheduled(`завтра ${String(i)}`, `2026-12-19 1${String(i)}:00`),
      ),
      scheduled('день один', '2026-12-20 10:00'),
      scheduled('день один б', '2026-12-20 11:00'),
      scheduled('день два', '2026-12-21 10:00'),
    ],
  })
  assert.equal(spread.match(/• /g)?.length, 11)
  assert.ok(spread.includes('день один б'))
  assert.ok(!spread.includes('день два'))
  const crowded = Array.from({ length: 12 }, (_, i) =>
    scheduled(
      `завтра ${String(i)}`,
      `2026-12-19 ${String(8 + i).padStart(2, '0')}:00`,
    ),
  )
  const all = summary({
    tasks: [
      ...crowded,
      ...['далеко', 'ещё далеко', 'совсем далеко'].map(title =>
        scheduled(title, '2026-12-21 10:00'),
      ),
    ],
  })
  assert.equal(all.match(/• /g)?.length, 12)
  assert.ok(!all.includes('далеко'))
  const edge = summary({
    tasks: [
      scheduled('на шестой день', '2026-12-24 10:00'),
      scheduled('на седьмой', '2026-12-25 10:00'),
    ],
  })
  assert.ok(edge.includes('• 🤖 чт 10:00 — на шестой день'))
  assert.ok(!edge.includes('на седьмой'))
})

test('a task the owner takes part in is marked with a finger at the owner, other runs with a robot', () => {
  const tasks = [
    task(
      'купить подарок',
      'run: scheduled\nat: 2026-12-19 09:00\nreminder: yes',
    ),
    scheduled('проверка почты', '2026-12-19 08:00'),
    task(
      'разбор',
      'run: scheduled\nat: 2026-12-19 10:00\nproject: blog\nreminder: no',
    ),
  ]
  assert.deepEqual(days(summary({ tasks })), [
    [
      'Расписание:',
      '• 🤖 завтра (сб) 08:00 — проверка почты',
      '• 🫵 завтра (сб) 09:00 — купить подарок',
      '• 🤖 завтра (сб) 10:00 — разбор',
    ].join('\n'),
  ])
})

/** The quick part of the owner's sample of the summary, word for word. */
const SAMPLE_QUICK = [
  '18 декабря, пятница',
  '90% лимита на 5 дней 🟢',
  '',
  'Расписание:',
  '• 🤖 сегодня (пт) 19:50 — Проверить календари по подписке',
  '• 🫵 сегодня (пт) 21:00 — Купить подарок маме',
  '• 🤖 завтра (сб) 08:30 — Урок английского',
  '• 🤖 вс 10:00 — Медиа: Раевский',
  '• 🤖 пн 10:00 — Медиа: Ефимов №17–18, Савельев',
  '• 🫵 пн 11:00 — Медиа: обсудить инфраструктуру и шифрование',
].join('\n')

test('the quick part matches the sample of the owner word for word', () => {
  const tasks = [
    scheduled('Медиа: Ефимов №17–18', '2026-12-21 10:00'),
    task(
      'Медиа: обсудить инфраструктуру и шифрование',
      'run: scheduled\nat: 2026-12-21 11:00\nreminder: yes',
    ),
    scheduled('Урок английского', '2026-12-19 08:30'),
    task(
      'Купить подарок маме',
      'run: scheduled\nat: 2026-12-18 21:00\nreminder: yes',
    ),
    scheduled('Медиа: Савельев', '2026-12-21 10:00'),
    scheduled('Проверить календари по подписке', '2026-12-18 19:50'),
    scheduled('Медиа: Раевский', '2026-12-20 10:00'),
  ]
  assert.equal(summary({ limits: week(10, 140), tasks }), SAMPLE_QUICK)
})

test('runs of a day merge only with the same time, icon and prefix before a colon', () => {
  const tasks = [
    scheduled('Медиа: Иванов', '2026-12-21 10:00'),
    scheduled('Медиа: Петров', '2026-12-21 10:00'),
    scheduled('Медиа: Сорокин', '2026-12-21 10:30'),
    task(
      'Медиа: обсудить',
      'run: scheduled\nat: 2026-12-21 10:00\nreminder: yes',
    ),
    scheduled('Англ: урок', '2026-12-21 10:00'),
    scheduled('разбор', '2026-12-21 10:00'),
    scheduled('разбор', '2026-12-21 10:00'),
    scheduled('Медиа: Кинопоиск', '2026-12-22 10:00'),
  ]
  assert.deepEqual(days(summary({ tasks })), [
    [
      'Расписание:',
      '• 🤖 пн 10:00 — Медиа: Иванов, Петров',
      '• 🫵 пн 10:00 — Медиа: обсудить',
      '• 🤖 пн 10:00 — Англ: урок',
      '• 🤖 пн 10:00 — разбор',
      '• 🤖 пн 10:00 — разбор',
      '• 🤖 пн 10:30 — Медиа: Сорокин',
      '• 🤖 вт 10:00 — Медиа: Кинопоиск',
    ].join('\n'),
  ])
})

const lastBlock = (limits: LimitsSnapshot, tasks: TaskRow[] = []) =>
  summary({ limits, tasks }).split('\n\n')[0]?.split('\n')[1] ?? ''

test('the limit line is the second line, right after the date, and the blank line comes after it', () => {
  const store = new Store(':memory:')
  const asking = sessionAsking(store, 'Черновики', 'выложить?')
  const tasks = [scheduled('урок', '2026-12-19 08:30')]
  assert.equal(
    summary({ limits: week(4, 140), sessions: [asking], tasks }),
    [
      '18 декабря, пятница\n96% лимита на 5 дней 🟢',
      'Нужно от тебя:\n• «Черновики»: выложить?',
      'Расписание:\n• 🤖 завтра (сб) 08:30 — урок',
    ].join('\n\n'),
  )
  assert.equal(
    summary({ limits: week(4, 140) }),
    '18 декабря, пятница\n96% лимита на 5 дней 🟢',
  )
})

test('the limit line tells the pace of the week, what is left and for how long', () => {
  // A sixth of the week is behind, 4% is used.
  assert.equal(lastBlock(week(4, 140)), '96% лимита на 5 дней 🟢')
  assert.equal(lastBlock(week(17, 140)), '83% лимита на 5 дней 🟡')
  assert.equal(lastBlock(week(40, 140)), '60% лимита на 5 дней 🔴')
  assert.equal(lastBlock(week(50, 50)), '50% лимита на 2 дня 🟢')
  assert.equal(lastBlock(week(50, 30)), '50% лимита на 1 день 🟢')
  assert.equal(lastBlock(week(90, 10)), '10% лимита до 20:00 🟡')
  assert.equal(lastBlock({}), '', 'no reading, no line')
})

test('the limit line says whether the gateway starts the open idle tasks', () => {
  const idle = [task('a', 'run: idle'), task('b', 'run: idle')]
  const last = (limits: LimitsSnapshot) => lastBlock(limits, idle)
  assert.equal(
    last(week(10, 140)),
    '90% лимита на 5 дней 🟢; idle-задачи (2) ждут свободного лимита',
  )
  assert.equal(
    last(week(4, 60)),
    '96% лимита на 2 дня 🟢; idle-задачи (2) шлюз запустит',
  )
})

function executor(store: Store, title: string, threadId?: number): SessionRow {
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w',
    title,
    threadId: threadId ?? null,
  })
  const row = store.getSession(session.id)
  assert.ok(row)
  return row
}

test('the work block lists running sessions with minutes, then queued ones, after the questions', () => {
  const store = new Store(':memory:')
  const young = executor(store, 'blog · шапка', 4)
  const old = executor(store, 'blog · подвал')
  const waiting = executor(store, 'api · тесты', 5)
  const idle = executor(store, 'api · простой')
  const assistant = sessionAsking(store, 'Разбор почты', '', { threadId: 6 })
  store.updateSession(assistant.id, { turn_status: '' })
  const asking = sessionAsking(store, 'Черновики', 'выложить?')
  const states = new Map([
    [young.id, { running: true, queued: false, since: NOW - 5.5 * 60_000 }],
    [old.id, { running: true, queued: false, since: NOW - 42 * 60_000 }],
    [waiting.id, { running: false, queued: true }],
    [
      assistant.id,
      { running: true, queued: false, since: NOW - 60_000, asking: true },
    ],
  ])
  const text = summary({
    sessions: [
      young,
      old,
      waiting,
      idle,
      asking,
      store.getSession(assistant.id) ?? assistant,
    ],
    threadLink: link,
    work: session =>
      states.get(session.id) ?? { running: false, queued: false },
  })
  assert.equal(
    text,
    [
      '18 декабря, пятница',
      'Нужно от тебя:\n• «Черновики»: выложить?',
      [
        'В работе:',
        '• «blog · подвал», 42 мин',
        '• [blog · шапка](https://t.me/bot/4), 5 мин',
        '• [Разбор почты](https://t.me/bot/6), 1 мин, ждёт подтверждения',
        '• [api · тесты](https://t.me/bot/5), в очереди',
      ].join('\n'),
    ].join('\n\n'),
  )
})

test('an executor without a thread links to the thread of the session that started it', () => {
  const store = new Store(':memory:')
  const talk = sessionAsking(store, 'Сайт', '', { threadId: 8 })
  store.updateSession(talk.id, { turn_status: '' })
  const quiet = store.createSession({
    kind: 'executor',
    cwd: '/w',
    title: 'blog · шапка',
    parentId: talk.id,
  })
  const orphan = executor(store, 'blog · подвал')
  const text = summary({
    sessions: [store.getSession(talk.id) ?? talk, quiet, orphan],
    threadLink: link,
    work: session => ({
      running: session.kind === 'executor',
      queued: false,
    }),
  })
  assert.equal(
    text,
    [
      '18 декабря, пятница',
      'В работе:\n• [blog · шапка](https://t.me/bot/8)\n• «blog · подвал»',
    ].join('\n\n'),
  )
})

test('every item of every block carries a bullet and no number: the skill numbers the whole summary', () => {
  const store = new Store(':memory:')
  const asking = sessionAsking(store, 'Черновики', 'выложить?')
  const running = executor(store, 'blog · шапка')
  const text = summary({
    sessions: [asking, running],
    tasks: [scheduled('урок', '2026-12-19 08:30')],
    work: session => ({
      running: session.id === running.id,
      queued: false,
      since: NOW - 10 * 60_000,
    }),
  })
  assert.equal(
    text,
    [
      '18 декабря, пятница',
      'Нужно от тебя:\n• «Черновики»: выложить?',
      'В работе:\n• «blog · шапка», 10 мин',
      'Расписание:\n• 🤖 завтра (сб) 08:30 — урок',
    ].join('\n\n'),
  )
  assert.doesNotMatch(text, /^\d+\. /m)
})

test('the work block leaves out the sessions that make a summary, the asking one included', () => {
  const store = new Store(':memory:')
  const work = executor(store, 'blog · шапка')
  const self = sessionAsking(store, 'Сводка', '')
  const command = sessionAsking(store, '/status', '')
  // `/status` with a note of the owner, as the gateway keeps it: on one line.
  store.updateSession(command.id, {
    last_request: `${STATUS_REQUEST} The owner wrote after the command, take it into account: только почта`,
  })
  for (const row of [self, command])
    store.updateSession(row.id, { turn_status: '' })
  const daily = task(
    'Утренняя сводка',
    'run: scheduled\nat: 2026-12-19T08:00',
    {
      description:
        'Сводка по скиллу `status`.\n\n```assistant\nrun: scheduled\n```',
    },
  )
  const scheduledRun = store.createSession({
    kind: 'assistant',
    cwd: '/h',
    title: 'Утренняя сводка',
    taskId: daily.id,
  })
  const rows = [work.id, self.id, command.id, scheduledRun.id].map(id => {
    const row = store.getSession(id)
    assert.ok(row)
    return row
  })
  assert.equal(
    needs(
      summary({
        sessions: rows,
        tasks: [daily],
        self,
        work: () => ({ running: true, queued: false }),
      }),
    ),
    'В работе:\n• «blog · шапка»',
  )
})

test('a restart that waits is an item of the work queue: after the turns it waits for, before the rest', () => {
  const store = new Store(':memory:')
  const young = executor(store, 'blog · шапка', 4)
  const old = executor(store, 'blog · подвал')
  const deploy = executor(store, 'Выкладка ассистента', 7)
  const waiting = executor(store, 'api · тесты', 8)
  const restart = {
    since: NOW - 3.5 * 60_000,
    limitMs: 10 * 60_000,
    awaited: [young, old],
    elsewhere: false,
  }
  const states = new Map([
    [young.id, { running: true, queued: false, since: NOW - 12 * 60_000 }],
    [old.id, { running: true, queued: false, since: NOW - 20 * 60_000 }],
    [
      deploy.id,
      { running: true, queued: false, since: NOW - 30 * 60_000, asking: true },
    ],
    [waiting.id, { running: false, queued: true }],
  ])
  assert.equal(
    needs(
      summary({
        sessions: [young, old, deploy, waiting],
        threadLink: link,
        restart,
        work: session =>
          states.get(session.id) ?? { running: false, queued: false },
      }),
    ),
    [
      'В работе:',
      '• «blog · подвал», 20 мин',
      '• [blog · шапка](https://t.me/bot/4), 12 мин',
      '• Перезапуск ассистента, ждёт 3 мин из 10',
      '• [Выкладка ассистента](https://t.me/bot/7), 30 мин, ждёт подтверждения',
      '• [api · тесты](https://t.me/bot/8), в очереди',
    ].join('\n'),
  )
  assert.equal(
    needs(summary({ restart: { ...restart, awaited: [], elsewhere: true } })),
    'В работе:\n• Перезапуск ассистента, ждёт 3 мин из 10',
    'the turns of other realms are not named',
  )
  assert.equal(
    needs(summary({ restart: { ...restart, awaited: [] } })),
    'В работе:\n• Перезапуск ассистента, начинается',
  )
})

test('the work block is left out when no executor runs or waits', () => {
  const store = new Store(':memory:')
  const idle = executor(store, 'api · простой')
  assert.equal(
    summary({
      sessions: [idle],
      work: () => ({ running: false, queued: false }),
    }),
    '18 декабря, пятница',
  )
  assert.equal(summary({ sessions: [idle] }), '18 декабря, пятница')
})

test('a running executor whose start is unknown is listed without minutes', () => {
  const store = new Store(':memory:')
  const row = executor(store, 'blog · шапка')
  assert.equal(
    needs(
      summary({
        sessions: [row],
        work: () => ({ running: true, queued: false }),
      }),
    ),
    'В работе:\n• «blog · шапка»',
  )
})
