import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { LimitsSnapshot } from '../src/limits.ts'
import { type SessionRow, Store, type TaskRow } from '../src/store.ts'
import { quickSummary, type QuickSummaryInput } from '../src/summary.ts'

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
    '18 декабря, пятница\n\nНужно от тебя:\n1. «Черновики»: выложить сейчас?',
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
    'Нужно от тебя:\n1. [Черновики](https://t.me/bot/7): выложить сейчас?\n2. «Без темы»: как быть?',
  )
  assert.equal(
    needs(summary({ sessions: [drafts], threadLink: () => undefined })),
    'Нужно от тебя:\n1. «Черновики»: выложить сейчас?',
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
    'Нужно от тебя:\n1. «тема проекта»: вопрос\n2. «ассистент»: вопрос',
  )
})

test('a question older than twelve hours is not listed', () => {
  const store = new Store(':memory:')
  const fresh = sessionAsking(store, 'свежий', 'да?', { hoursAgo: 11 })
  const stale = sessionAsking(store, 'старый', 'нет?', { hoursAgo: 13 })
  assert.equal(
    needs(summary({ sessions: [fresh, stale] })),
    'Нужно от тебя:\n1. «свежий»: да?',
  )
  assert.equal(summary({ sessions: [stale] }), '18 декабря, пятница')
})

test('the schedule lists the five nearest scheduled runs, without the summary itself', () => {
  const tasks = [
    scheduled('пятый', '2026-12-21 11:00'),
    scheduled('урок английского', '2026-12-19 08:30'),
    scheduled('шестой', '2026-12-22 09:00'),
    scheduled('второй', '2026-12-20 10:00'),
    scheduled('третий', '2026-12-21 10:00'),
    scheduled('четвёртый', '2026-12-21 10:00'),
    scheduled('прошедший', '2026-12-18 09:00'),
    scheduled('закрытый', '2026-12-18 12:00', { state_type: 'completed' }),
    task('сводка', 'run: scheduled\nat: 2026-12-19 10:00\nrepeat: 1d', {
      description:
        'Сделай сводку по скиллу `status`.\n\n```assistant\nrun: scheduled\nat: 2026-12-19 10:00\nrepeat: 1d\n```',
    }),
    task('несрочная', 'run: idle'),
  ]
  const text = summary({ tasks })
  assert.equal(
    text.split('\n\n')[1],
    [
      'По расписанию:',
      '1. сб 19.12, 08:30 — урок английского',
      '2. вс 20.12, 10:00 — второй',
      '3. пн 21.12, 10:00 — третий',
      '4. пн 21.12, 10:00 — четвёртый',
      '5. пн 21.12, 11:00 — пятый',
    ].join('\n'),
  )
})

const lastBlock = (limits: LimitsSnapshot, tasks: TaskRow[] = []) =>
  summary({ limits, tasks }).split('\n\n').at(-1) ?? ''

test('the limit line tells the pace of the week, what is left and for how long', () => {
  // A sixth of the week is behind, 4% is used.
  assert.equal(lastBlock(week(4, 140)), '🟢 осталось 96% лимита на 5 дней')
  assert.equal(lastBlock(week(17, 140)), '🟡 осталось 83% лимита на 5 дней')
  assert.equal(lastBlock(week(40, 140)), '🔴 осталось 60% лимита на 5 дней')
  assert.equal(lastBlock(week(50, 50)), '🟢 осталось 50% лимита на 2 дня')
  assert.equal(lastBlock(week(50, 30)), '🟢 осталось 50% лимита на 1 день')
  assert.equal(lastBlock(week(90, 10)), '🟡 осталось 10% лимита до 20:00')
  assert.equal(lastBlock({}), '18 декабря, пятница', 'no reading, no line')
})

test('the limit line says whether the gateway starts the open idle tasks', () => {
  const idle = [task('a', 'run: idle'), task('b', 'run: idle')]
  const last = (limits: LimitsSnapshot) => lastBlock(limits, idle)
  assert.ok(
    last(week(10, 140)).endsWith('; idle-задачи (2) ждут свободного лимита'),
  )
  assert.ok(last(week(4, 60)).endsWith('; idle-задачи (2) шлюз запустит'))
})
