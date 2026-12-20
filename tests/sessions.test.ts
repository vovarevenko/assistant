import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'

import { STARTED_ELSEWHERE } from '../src/agent/options.ts'
import { encodeEnvironment, spawnIn } from '../src/agent/spawn.ts'
import { awaitsClone, cloneOver } from '../src/clone.ts'
import { ROOT_DIR } from '../src/config.ts'
import { verifyLinearSignature } from '../src/http.ts'
import { Limits } from '../src/limits.ts'
import { createRealm, Realms } from '../src/realms.ts'
import {
  splitsAnswer,
  TurnAnswer,
  type TurnInput,
  type TurnOutcome,
} from '../src/sessions/live.ts'
import { SessionError, Sessions } from '../src/sessions/service.ts'
import { type SessionRow, Store } from '../src/store.ts'
import { splitText } from '../src/telegram/transport.ts'
import { t } from '../src/texts.ts'
import { sessionCard } from '../src/tools.ts'
import type { ChatTarget, SendOptions } from '../src/transport.ts'
import {
  FakeTransport,
  OTHER_REALM_ID,
  PRIMARY_ID,
  testConfig,
  testConfigs,
  testRealms,
} from './helpers.ts'

const DAY = 86_400_000

async function setup(overrides: Record<string, string> = {}) {
  const config = testConfig(overrides)
  const store = new Store(':memory:')
  const transport = new FakeTransport()
  const realms = testRealms(config)
  const { home, projects } = realms.main
  await home.ensure()
  const sessions = new Sessions({
    config,
    store,
    transport,
    limits: new Limits(store),
    realms,
  })
  // The real dispatch starts Claude Code; a test that needs it binds `Sessions.prototype.dispatch`.
  sessions.dispatch = () => undefined
  return { config, store, transport, home, projects, sessions }
}

test('a message belongs to the session of its thread', async () => {
  const { store, sessions, home } = await setup()
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  assert.equal(
    sessions.sessionOf({ chatId: PRIMARY_ID, threadId: 7 })?.id,
    session.id,
  )
  assert.equal(
    sessions.sessionOf({ chatId: PRIMARY_ID, threadId: 8 }),
    undefined,
  )
})

test('in a chat without threads a reply continues the session of the replied message', async () => {
  const { store, sessions, home } = await setup()
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
  })
  store.bindMessage({
    chat_id: PRIMARY_ID,
    message_id: 50,
    session_id: session.id,
    role: 'assistant',
    claude_uuid: 'u',
  })
  assert.equal(
    sessions.sessionOf({ chatId: PRIMARY_ID, replyToMessageId: 50 })?.id,
    session.id,
  )
  assert.equal(
    sessions.sessionOf({ chatId: PRIMARY_ID, replyToMessageId: 51 }),
    undefined,
  )
  assert.equal(
    sessions.sessionOf({ chatId: PRIMARY_ID }),
    undefined,
    'a message without a reply starts a new session',
  )
})

test('sessions are addressed by the short id shown to the model', async () => {
  const { store, sessions, home } = await setup()
  const session = store.createSession({ kind: 'assistant', cwd: home.dir })
  assert.equal(sessions.resolve(session.id.slice(0, 8), 'main').id, session.id)
  assert.equal(sessions.resolve(session.id, 'main').id, session.id)
  assert.throws(() => sessions.resolve('deadbeef', 'main'), SessionError)
  assert.throws(
    () => sessions.resolve(session.id.slice(0, 3), 'main'),
    SessionError,
    'too short to be a reference',
  )
})

test('expired sessions are deleted together with their threads; pinned ones stay', async () => {
  const { store, sessions, transport, home } = await setup()
  const now = Date.UTC(2026, 11, 20)
  store.createSession(
    {
      kind: 'assistant',
      cwd: home.dir,
      chatId: PRIMARY_ID,
      threadId: 7,
      title: 'old',
    },
    now - 8 * DAY,
  )
  store.createSession(
    {
      kind: 'assistant',
      cwd: home.dir,
      chatId: PRIMARY_ID,
      threadId: 8,
      title: 'fresh',
    },
    now - DAY,
  )
  store.createSession(
    {
      kind: 'executor',
      cwd: '/w/blog',
      project: 'blog',
      chatId: PRIMARY_ID,
      threadId: 9,
      pinned: true,
      title: 'Blog',
    },
    now - 90 * DAY,
  )

  assert.equal(await sessions.sweepExpired(now), 1)
  assert.deepEqual(transport.deletedThreads, [7])
  assert.deepEqual(
    store
      .listSessions()
      .map(session => session.title)
      .toSorted(),
    ['Blog', 'fresh'],
  )
})

test('the time-to-live comes from the configuration', async () => {
  const { store, sessions, home } = await setup({ SESSION_TTL_DAYS: '30' })
  const now = Date.UTC(2026, 11, 20)
  store.createSession(
    { kind: 'assistant', cwd: home.dir, title: 'eight days old' },
    now - 8 * DAY,
  )
  assert.equal(await sessions.sweepExpired(now), 0)
})

test('an executor starts without a thread and opens one only when asked', async () => {
  const { sessions, projects, transport, store, home } = await setup()
  projects.create({ slug: 'blog', title: 'Blog' })
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const start = (thread?: boolean) =>
    sessions.startExecutor({
      project: 'blog',
      brief: 'Fix the footer',
      title: 'Footer',
      origin: 'assistant',
      parent,
      thread,
    })
  const quiet = await start()
  assert.equal(quiet.chat_id, null)
  assert.equal(quiet.thread_id, null)
  assert.equal(quiet.parent_id, parent.id)
  assert.deepEqual(transport.created, [])
  assert.equal(transport.sent.length, 0, 'no brief goes anywhere')

  const shown = await start(true)
  assert.equal(shown.chat_id, PRIMARY_ID)
  assert.deepEqual(transport.created, ['blog · Footer'])
  assert.match(transport.sent.at(-1)?.markdown ?? '', /Fix the footer/u)
})

test('renaming a session renames its thread and keeps the project prefix', async () => {
  const { sessions, store, transport } = await setup()
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    chatId: PRIMARY_ID,
    threadId: 12,
    title: 'blog · session',
  })
  await sessions.rename(session.id, 'mobile layout')
  assert.equal(store.getSession(session.id)?.title, 'blog · mobile layout')
  assert.deepEqual(transport.renamed, [
    { threadId: 12, title: 'blog · mobile layout' },
  ])
})

test('the background thread is created once and is exempt from expiry', async () => {
  const { sessions, transport, store } = await setup()
  const first = await sessions.backgroundTarget(PRIMARY_ID)
  const second = await sessions.backgroundTarget(PRIMARY_ID)
  assert.deepEqual(first, second)
  assert.deepEqual(transport.created, [t('session.background')])
  assert.deepEqual(transport.createdAssistant, [t('session.background')])
  assert.equal(store.listSessions()[0]?.pinned, 1)
  await sessions.notify('✅ done', { silent: true })
  assert.deepEqual(transport.sent.at(-1), {
    target: first,
    markdown: '✅ done',
    options: { silent: true },
  })
})

test('a session without a chat asks for a confirmation in a thread of its own, one for calls that ask at once', async () => {
  const { sessions, transport, store, home } = await setup()
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    title: 'Event: mediabox',
  })
  const authorize = (
    sessions as unknown as {
      authorize: (
        id: string,
        tool: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ behavior: string }>
    }
  ).authorize.bind(sessions)
  const abort = new AbortController()
  const call = { command: './tool edit 1', dangerouslyDisableSandbox: true }
  const asked = [
    authorize(session.id, 'Bash', call, abort.signal),
    authorize(session.id, 'Bash', call, abort.signal),
  ]
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(transport.created, ['Event: mediabox'])
  const row = store.getSession(session.id)
  assert.equal(row?.chat_id, PRIMARY_ID)
  assert.ok(row.thread_id)
  const requests = transport.sent.filter(sent => sent.options?.buttons)
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.deepEqual(request.target, {
      chatId: PRIMARY_ID,
      threadId: row.thread_id,
    })
    assert.match(request.markdown, /\.\/tool edit 1/u)
  }
  assert.equal(sessions.activity(row).awaitingApproval, true)
  abort.abort()
  for (const verdict of await Promise.all(asked))
    assert.equal(verdict.behavior, 'deny')
  assert.equal(sessions.activity(row).awaitingApproval, false)
})

test('the thread of a task opens with a line about the task, before the first confirmation', async () => {
  const { sessions, transport, store, home } = await setup()
  store.upsertTask({
    realm: 'main',
    id: 'task-68',
    identifier: 'AI-68',
    title: 'Fix the footer',
    url: 'https://linear.app/ws/issue/AI-68/fix-the-footer',
    description:
      'The footer overlaps the text on phones. It is styled in footer.css. The third sentence is here too.\n\n```assistant\nrun: now\n```',
    state_type: 'started',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-08T10:00:00.000Z',
  })
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    title: 'AI-68 Fix the footer',
    taskId: 'task-68',
  })
  const authorize = (
    sessions as unknown as {
      authorize: (
        id: string,
        tool: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ behavior: string }>
    }
  ).authorize.bind(sessions)
  const abort = new AbortController()
  const asked = authorize(
    session.id,
    'Bash',
    { command: './tool edit 1', dangerouslyDisableSandbox: true },
    abort.signal,
  )
  await new Promise(resolve => setTimeout(resolve, 10))
  const row = store.getSession(session.id)
  const [intro, request] = transport.sent
  assert.deepEqual(intro?.target, {
    chatId: PRIMARY_ID,
    threadId: row?.thread_id,
  })
  assert.equal(
    intro.markdown,
    '📌 [AI-68 Fix the footer](https://linear.app/ws/issue/AI-68/fix-the-footer)\nThe footer overlaps the text on phones. It is styled in `footer.css`. The third sentence is here too.',
  )
  assert.ok(request?.options?.buttons)
  abort.abort()
  await asked
})

test('an executor without a thread asks for a confirmation in the thread of the session that started it', async () => {
  const { sessions, transport, store, home } = await setup()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 4,
    title: 'Talk',
  })
  const executor = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    title: 'blog · Footer',
    parentId: parent.id,
  })
  const authorize = (
    sessions as unknown as {
      authorize: (
        id: string,
        tool: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ behavior: string }>
    }
  ).authorize.bind(sessions)
  const abort = new AbortController()
  const asked = authorize(
    executor.id,
    'Bash',
    { command: 'git push', dangerouslyDisableSandbox: true },
    abort.signal,
  )
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(transport.created, [], 'nobody gets a thread')
  assert.equal(store.getSession(executor.id)?.chat_id, null)
  const request = transport.sent.find(sent => sent.options?.buttons)
  assert.deepEqual(request?.target, { chatId: PRIMARY_ID, threadId: 4 })
  assert.match(
    request.markdown,
    new RegExp(t('approval.from', { session: 'blog · Footer' }), 'u'),
  )
  abort.abort()
  assert.equal((await asked).behavior, 'deny')
})

test('an executor of a session without a chat asks where that session asks: in its new thread', async () => {
  const { sessions, transport, store, home } = await setup()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    title: 'ABC-1 Weekly update',
  })
  const executor = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    title: 'blog · Update',
    parentId: parent.id,
  })
  // Sessions that pass messages to each other adopt each other; the walk up ends all the same.
  store.updateSession(parent.id, { parent_id: executor.id })
  const authorize = (
    sessions as unknown as {
      authorize: (
        id: string,
        tool: string,
        input: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<{ behavior: string }>
    }
  ).authorize.bind(sessions)
  const abort = new AbortController()
  const asked = authorize(
    executor.id,
    'Bash',
    { command: 'git push', dangerouslyDisableSandbox: true },
    abort.signal,
  )
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(transport.created, ['ABC-1 Weekly update'])
  assert.equal(store.getSession(parent.id)?.chat_id, PRIMARY_ID)
  assert.equal(store.getSession(executor.id)?.chat_id, null)
  abort.abort()
  assert.equal((await asked).behavior, 'deny')
})

test('without threads the gateway still works: targets simply have no thread', async () => {
  const { sessions, transport } = await setup()
  transport.threads = false
  assert.deepEqual(await sessions.backgroundTarget(PRIMARY_ID), {
    chatId: PRIMARY_ID,
    threadId: null,
  })
})

test('the session list links to threads and says when each session will be deleted', async () => {
  const { sessions, store, home } = await setup()
  const now = Date.UTC(2026, 11, 8, 12, 0)
  store.createSession(
    {
      kind: 'assistant',
      cwd: home.dir,
      chatId: PRIMARY_ID,
      threadId: 7,
      title: 'Calendar',
    },
    now,
  )
  store.createSession(
    {
      kind: 'executor',
      cwd: '/w/blog',
      project: 'blog',
      chatId: PRIMARY_ID,
      threadId: 9,
      pinned: true,
      title: 'Blog',
    },
    now,
  )
  const listed = sessions.describe(PRIMARY_ID).split('\n')
  const calendar = listed.find(line => line.includes('[Calendar]')) ?? ''
  assert.ok(
    calendar.startsWith(
      `- [Calendar](https://t.me/test_bot/7) — ${t('sessions.assistant')}, `,
    ),
    calendar,
  )
  assert.ok(
    calendar.endsWith(t('sessions.expires', { date: '2026-12-15' })),
    calendar,
  )
  const blog = listed.find(line => line.includes('[Blog]')) ?? ''
  assert.ok(blog.startsWith('- [Blog](https://t.me/test_bot/9) — blog, '), blog)
  assert.ok(blog.endsWith(t('sessions.kept')), blog)
})

test('forking needs a reply to an assistant message', async () => {
  const { sessions, transport } = await setup()
  await sessions.commandFork(
    { chatId: PRIMARY_ID, threadId: 7, messageId: 1, text: '' },
    '',
  )
  assert.equal(transport.sent.at(-1)?.markdown, t('fork.usage'))
  assert.deepEqual(transport.created, [])
})

test('a fork is a new thread that resumes the source session at the chosen message', async () => {
  const { sessions, store, transport, home } = await setup()
  const source = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    title: 'Plan',
    claudeSessionId: 'claude-1',
  })
  store.bindMessage({
    chat_id: PRIMARY_ID,
    message_id: 50,
    session_id: source.id,
    role: 'assistant',
    claude_uuid: 'uuid-50',
  })
  await sessions.commandFork(
    {
      chatId: PRIMARY_ID,
      threadId: 7,
      messageId: 60,
      text: '',
      replyToMessageId: 50,
    },
    '',
  )

  const fork = store.listSessions().find(session => session.id !== source.id)
  assert.ok(fork)
  assert.equal(fork.title, '⑂ Plan')
  assert.equal(
    fork.claude_session_id,
    null,
    'the fork gets its own Claude session on its first turn',
  )
  assert.deepEqual(store.kvGet(`fork:${fork.id}`), {
    resume: 'claude-1',
    at: 'uuid-50',
  })
  assert.deepEqual(transport.created, ['⑂ Plan'])
})

test('Linear webhook signatures are verified against the raw body', () => {
  const body = Buffer.from('{"type":"AgentSessionEvent"}')
  const signature = createHmac('sha256', 'secret').update(body).digest('hex')
  assert.equal(verifyLinearSignature(body, signature, 'secret'), true)
  assert.equal(verifyLinearSignature(body, signature, 'other-secret'), false)
  assert.equal(
    verifyLinearSignature(Buffer.from('{"type":"Issue"}'), signature, 'secret'),
    false,
  )
  assert.equal(verifyLinearSignature(body, undefined, 'secret'), false)
  assert.equal(verifyLinearSignature(body, 'not-hex', 'secret'), false)
})

test('long text is split at paragraph boundaries', () => {
  const paragraph = 'word '.repeat(40).trim()
  const text = Array.from({ length: 10 }, () => paragraph).join('\n\n')
  const parts = splitText(text, 600)
  assert.ok(parts.length > 1)
  assert.ok(parts.every(part => part.length <= 600))
  assert.equal(parts.join('\n\n'), text, 'nothing is lost or duplicated')
  assert.deepEqual(splitText('short', 600), ['short'])
})

test('the launcher passes the environment through stdin and leaves the rest of stdin to the command', () => {
  const header = encodeEnvironment({ GREETING: 'héllo, wörld', TOKEN: 'a=b c' })
  const output = execFileSync(
    `${ROOT_DIR}/deploy/bin/run-as-executor`,
    ['/bin/sh', '-c', 'echo "$GREETING|$TOKEN"; cat'],
    {
      input: `${header}\nthe rest of the input\n`,
      encoding: 'utf8',
    },
  )
  assert.equal(output, 'héllo, wörld|a=b c\nthe rest of the input\n')
})

test('a session is busy while a session it started works or a deploy it asked for is pending', async () => {
  const { store, sessions, home } = await setup()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  const child = store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/w/blog',
    parentId: parent.id,
  })
  assert.deepEqual(sessions.activity(parent), {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  })

  store.updateSession(child.id, { status: 'running' })
  sessions.noteDeployStarted(parent.id)
  const busy = sessions.activity(parent)
  assert.deepEqual(
    busy.busyChildren.map(row => row.id),
    [child.id],
  )
  assert.equal(busy.deploying, true)
  const current = store.getSession(child.id)
  assert.ok(current)
  assert.equal(sessions.activity(current).running, true)
})

test('a session card shows its state and the end of a long last answer', async () => {
  const { store, home } = await setup()
  const now = Date.UTC(2026, 11, 20)
  const main = store.createSession(
    {
      kind: 'executor',
      project: 'blog',
      cwd: '/w/blog',
      chatId: PRIMARY_ID,
      threadId: 9,
      pinned: true,
      title: 'Blog',
      taskId: 'gone-task',
    },
    now - DAY,
  )
  store.updateSession(main.id, {
    last_text: `${'x'.repeat(50)}Which layout do we keep?`,
    last_turn: 'ok',
  })
  const row = store.getSession(main.id)
  assert.ok(row)
  const idle = {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  }
  const card = sessionCard(row, idle, undefined, 30, now)
  assert.match(card, /executor, project blog; Telegram thread; pinned/)
  assert.match(card, /- idle/)
  assert.match(card, /task closed or no longer delegated/)
  assert.match(card, /last turn: ok, 24 h ago/)
  assert.match(card, /…x{6}Which layout do we keep\?$/)

  const fresh = store.createSession({ kind: 'assistant', cwd: home.dir })
  const queued = sessionCard(
    fresh,
    { ...idle, queued: true, awaitingApproval: true },
    undefined,
    30,
    now,
  )
  assert.match(
    queued,
    /busy: queued for an executor slot; waiting for the owner's confirmation/,
  )
  assert.match(queued, /no finished turn yet/)
  assert.match(queued, /\(no answer recorded\)$/)

  store.updateSession(fresh.id, { summary: 'Done, the site is up.' })
  const old = store.getSession(fresh.id)
  assert.ok(old)
  const legacy = sessionCard(old, idle, undefined, 30, now)
  assert.match(legacy, /outcome not recorded/)
  assert.match(legacy, /\(preview only\) Done, the site is up\.$/)
})

function outcome(overrides: Partial<TurnOutcome> = {}): TurnOutcome {
  return {
    ok: true,
    interrupted: false,
    text: 'Done.',
    claudeUuid: null,
    durationMs: 1,
    inputs: [{ text: 'go', origin: 'owner' }],
    neverStarted: false,
    historyNotice: false,
    ...overrides,
  }
}

test('a turn cut by a restart is interrupted and keeps the last answer the owner saw', async () => {
  const { store, sessions, home } = await setup()
  const session = store.createSession({ kind: 'assistant', cwd: home.dir })
  const row = () => {
    const current = store.getSession(session.id)
    assert.ok(current)
    return current
  }
  sessions.recordTurn(row(), outcome({ ok: false, text: 'API error' }))
  assert.equal(row().last_turn, 'error')
  sessions.shutdown()
  sessions.recordTurn(row(), outcome({ ok: false, text: 'aborted' }))
  assert.equal(row().last_turn, 'interrupted')
  assert.equal(row().last_text, 'API error')
})

test('a session card shows a turn cut by a restart and what the owner asked', async () => {
  const { store, home } = await setup()
  const now = Date.UTC(2026, 11, 20)
  const idle = {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  }
  const session = store.createSession({ kind: 'assistant', cwd: home.dir })
  store.updateSession(session.id, {
    last_turn: 'interrupted',
    last_request: `Deploy the assistant ${'please '.repeat(80)}`,
  })
  const cut = store.getSession(session.id)
  assert.ok(cut)
  const card = sessionCard(cut, idle, undefined, 30, now)
  assert.match(card, /last turn: interrupted: a restart of the gateway/)
  assert.match(
    card,
    /Last message of the owner here: Deploy the assistant please/,
  )
  assert.match(card, /…\n- Last answer/, 'a list shortens a long request')
  assert.doesNotMatch(
    sessionCard(cut, idle, undefined, Number.POSITIVE_INFINITY, now),
    /…\n- Last answer/,
    'the full card shows all of it',
  )
})

test('a declared status is stored with a turn that ended normally, and only with it', async () => {
  const { store, sessions, home } = await setup()
  const session = store.createSession({ kind: 'assistant', cwd: home.dir })
  const row = () => {
    const current = store.getSession(session.id)
    assert.ok(current)
    return current
  }

  sessions.setTurnStatus(session.id, {
    status: 'waiting',
    note: 'the price list from the supplier',
    tasks: ['ABC-12'],
  })
  sessions.recordTurn(row(), outcome())
  assert.equal(row().last_turn, 'ok')
  assert.equal(row().turn_status, 'waiting')
  assert.equal(row().turn_note, 'the price list from the supplier')
  assert.equal(row().waiting_tasks, 'ABC-12')

  sessions.recordTurn(row(), outcome())
  assert.equal(row().turn_status, '', 'a turn without a status has none')
  assert.equal(row().waiting_tasks, '')

  sessions.setTurnStatus(session.id, { status: 'done', note: '', tasks: [] })
  sessions.recordTurn(row(), outcome({ ok: false, text: 'API error' }))
  assert.equal(row().last_turn, 'error')
  assert.equal(row().turn_status, '', 'a failed turn has an unknown outcome')

  sessions.setTurnStatus(session.id, { status: 'done', note: '', tasks: [] })
  sessions.shutdown()
  sessions.recordTurn(row(), outcome({ ok: false, text: 'aborted' }))
  assert.equal(row().last_turn, 'interrupted')
  assert.equal(row().turn_status, '')
  assert.equal(
    row().last_text,
    'API error',
    'a turn cut by a restart keeps the last answer the owner saw',
  )
})

test('the report of an executor counts as taken in once its parent finishes a turn on it', async () => {
  const { store, sessions, home } = await setup()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  const child = store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/w/blog',
    parentId: parent.id,
  })
  const get = (id: string) => {
    const row = store.getSession(id)
    assert.ok(row)
    return row
  }

  sessions.recordTurn(
    get(child.id),
    outcome({ inputs: [{ text: 'brief', origin: 'assistant' }] }),
  )
  assert.equal(get(child.id).handoff, 'pending')
  const event = {
    text: 'event',
    origin: 'assistant' as const,
    about: { session: child.id, turnEndedAt: get(child.id).last_activity_at },
  }

  sessions.recordTurn(get(parent.id), outcome({ ok: false, inputs: [event] }))
  assert.equal(
    get(child.id).handoff,
    'pending',
    'a failed turn of the parent took nothing in',
  )

  // The child worked once more before the parent got to the first event.
  store.updateSession(child.id, {
    last_activity_at: event.about.turnEndedAt + 1,
  })
  sessions.recordTurn(get(parent.id), outcome({ inputs: [event] }))
  assert.equal(
    get(child.id).handoff,
    'pending',
    'an event about an earlier turn does not cover a later one',
  )

  const fresh = {
    ...event,
    about: { ...event.about, turnEndedAt: get(child.id).last_activity_at },
  }
  sessions.recordTurn(get(parent.id), outcome({ inputs: [fresh] }))
  assert.equal(get(child.id).handoff, 'accepted')

  sessions.recordTurn(get(child.id), outcome())
  assert.equal(
    get(child.id).handoff,
    '',
    'a turn that answered the owner directly is not reported to the parent',
  )
})

test('a session card shows the declared status, who started it and what the owner asked', async () => {
  const { store, home } = await setup()
  const now = Date.UTC(2026, 11, 20)
  const idle = {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  }
  const parent = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    title: 'deploy the assistant',
  })
  store.updateSession(parent.id, {
    last_turn: 'interrupted',
    last_request: `Deploy the assistant ${'please '.repeat(80)}`,
  })
  const cut = store.getSession(parent.id)
  assert.ok(cut)
  const cutCard = sessionCard(cut, idle, undefined, 30, now)
  assert.match(cutCard, /last turn: interrupted: a restart of the gateway/)
  assert.match(cutCard, /status of the last turn: unknown/)
  assert.match(
    cutCard,
    /Last message of the owner here: Deploy the assistant please/,
  )
  assert.match(cutCard, /…\n- Last answer/, 'a list shortens a long request')
  assert.doesNotMatch(
    sessionCard(cut, idle, undefined, Number.POSITIVE_INFINITY, now),
    /…\n- Last answer/,
    'the full card shows all of it',
  )

  const child = store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/w/blog',
    parentId: parent.id,
  })
  store.updateSession(child.id, {
    last_turn: 'ok',
    turn_status: 'waiting',
    turn_note: 'the release of the supplier',
    waiting_tasks: 'ABC-12',
    handoff: 'accepted',
  })
  const waiting = store.getSession(child.id)
  assert.ok(waiting)
  const card = sessionCard(waiting, idle, undefined, 30, now, cut)
  assert.match(
    card,
    /started by session "deploy the assistant" \(\w{8}\); it took in the report/,
  )
  assert.match(
    card,
    /waiting: the release of the supplier; held by tasks: ABC-12 not among the open tasks/,
  )
  assert.match(
    sessionCard(waiting, idle, undefined, 30, now),
    /started by a session that is deleted now/,
  )

  store.updateSession(child.id, {
    turn_status: 'question',
    turn_note: 'Which layout do we keep?',
  })
  const asking = store.getSession(child.id)
  assert.ok(asking)
  assert.match(
    sessionCard(asking, idle, undefined, 30, now, cut),
    /question to the owner: Which layout do we keep\?/,
  )
})

test('a session card tells a question the owner has written after as answered', async () => {
  const { store, home } = await setup()
  const now = Date.UTC(2026, 11, 20)
  const idle = {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  }
  const session = store.createSession({ kind: 'assistant', cwd: home.dir })
  store.updateSession(session.id, {
    last_turn: 'ok',
    turn_status: 'question',
    turn_note: 'did the icon appear?',
    last_activity_at: now - 60_000,
  })
  const card = () => {
    const row = store.getSession(session.id)
    assert.ok(row)
    return sessionCard(row, idle, undefined, 30, now)
  }
  assert.match(card(), /question to the owner: did the icon appear\?\n/)
  store.updateSession(session.id, { last_request_at: now - 30_000 })
  assert.match(
    card(),
    /question to the owner: did the icon appear\?; the owner has written to the session since, so it counts as answered/,
  )
})

// --- Realms -------------------------------------------------------------------------------

/** A gateway with the main realm and one more, whose turns are recorded instead of run. */
/** One realm configured as the gateway loads it, its sessions recorded rather than started. */
async function setupOne() {
  const [config] = testConfigs([])
  const main = createRealm(config, { connectors: [] })
  await main.home.ensure()
  const store = new Store(':memory:')
  const sessions = new Sessions({
    config,
    store,
    transport: new FakeTransport(),
    limits: new Limits(store),
    realms: new Realms([main]),
  })
  sessions.dispatch = () => undefined
  return { main, store, sessions }
}

const MAIN_MODEL_USAGE_PROMPT = 'Prefer Sonnet for routine changes.'
const OTHER_MODEL_USAGE_PROMPT = 'Prefer Haiku for routine changes.'

async function setupRealms(store: Store = new Store(':memory:')) {
  const [mainConfig, otherConfig] = testConfigs(
    [
      {
        TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
        MODEL_USAGE_PROMPT: OTHER_MODEL_USAGE_PROMPT,
      },
    ],
    { MODEL_USAGE_PROMPT: MAIN_MODEL_USAGE_PROMPT },
  )
  assert.ok(otherConfig)
  const main = createRealm(mainConfig, {
    connectors: [{ name: 'mail', summary: 'The mailbox of the main realm.' }],
  })
  const other = createRealm(otherConfig, { connectors: [] })
  await Promise.all([main.home.ensure(), other.home.ensure()])
  const transport = new FakeTransport()
  const sessions = new Sessions({
    config: mainConfig,
    store,
    transport,
    limits: new Limits(store),
    realms: new Realms([main, other]),
  })
  const dispatched: { session: SessionRow; input: TurnInput }[] = []
  // The real dispatch starts Claude Code; here it only records what the session would get.
  sessions.dispatch = (session, input) => {
    dispatched.push({ session, input })
  }
  return { main, other, store, transport, sessions, dispatched }
}

test('a message opens a session in the realm of its account', async () => {
  const { sessions, main, other, dispatched } = await setupRealms()
  await sessions.receive({ chatId: OTHER_REALM_ID, messageId: 1, text: 'hi' })
  await sessions.receive({ chatId: PRIMARY_ID, messageId: 2, text: 'hi' })
  assert.deepEqual(
    dispatched.map(({ session }) => [session.realm, session.cwd]),
    [
      ['2', other.home.dir],
      ['main', main.home.dir],
    ],
  )
})

test('the prompt of a session holds the context and model instructions of its realm alone', async () => {
  const { sessions, store, main, other } = await setupRealms()
  writeFileSync(join(main.home.dir, 'memory', 'facts.md'), 'Main memory.\n')
  writeFileSync(join(other.home.dir, 'memory', 'facts.md'), 'Other memory.\n')
  main.home.appendJournal('Main journal entry')
  other.home.appendJournal('Other journal entry')
  main.projects.create({ slug: 'main-site', title: 'Main site' })
  other.projects.create({ slug: 'other-site', title: 'Other site' })
  const open = (realm: typeof main, chatId: number, title: string) =>
    store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      chatId,
      threadId: 1,
      title,
    })
  const mainSession = open(main, PRIMARY_ID, 'Main talk')
  open(main, PRIMARY_ID, 'Main neighbour')
  const otherSession = open(other, OTHER_REALM_ID, 'Other talk')
  open(other, OTHER_REALM_ID, 'Other neighbour')

  const ofMain = [
    MAIN_MODEL_USAGE_PROMPT,
    'Main memory.',
    'Main journal entry',
    'main-site',
    'Main neighbour',
    'The mailbox of the main realm.',
    main.config.paths.workspace,
  ]
  const ofOther = [
    OTHER_MODEL_USAGE_PROMPT,
    'Other memory.',
    'Other journal entry',
    'other-site',
    'Other neighbour',
    other.config.paths.workspace,
  ]
  const expectations: [SessionRow, string[], string[]][] = [
    [mainSession, ofMain, ofOther],
    [otherSession, ofOther, ofMain],
  ]
  for (const [session, own, foreign] of expectations) {
    const prompt = sessions.systemPrompt(session)
    for (const text of own)
      assert.ok(prompt.includes(text), `"${text}" belongs to the prompt`)
    for (const text of foreign)
      assert.ok(!prompt.includes(text), `"${text}" is of another realm`)
    for (const id of [PRIMARY_ID, OTHER_REALM_ID])
      assert.ok(!prompt.includes(String(id)), 'no account reaches a prompt')
  }
})

test('a session is listed, found and described in its realm alone', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const ofMain = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
    title: 'Main talk',
  })
  const ofOther = store.createSession({
    kind: 'assistant',
    realm: other.key,
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
    threadId: 1,
    title: 'Other talk',
  })
  store.updateSession(ofMain.id, {
    status: 'running',
    turn_status: 'question',
    turn_note: 'which one?',
  })

  assert.deepEqual(
    sessions.list('2').map(session => session.id),
    [ofOther.id],
  )
  assert.equal(sessions.resolve(ofOther.id, '2').id, ofOther.id)
  assert.throws(() => sessions.resolve(ofMain.id, '2'), SessionError)
  for (const text of [
    sessions.describe(OTHER_REALM_ID),
    sessions.quickSummary({ chatId: OTHER_REALM_ID }),
  ]) {
    assert.ok(!text.includes('Main talk'), text)
  }
  assert.ok(sessions.describe(OTHER_REALM_ID).includes('Other talk'))
  assert.ok(sessions.quickSummary({ chatId: PRIMARY_ID }).includes('Main talk'))
})

test('an executor works in the realm of the session that started it', async () => {
  const { sessions, store, transport, main, other } = await setupRealms()
  // The same slug in two realms is two projects.
  main.projects.create({ slug: 'site', title: 'Main site' })
  other.projects.create({ slug: 'site', title: 'Other site' })
  const parent = store.createSession({
    kind: 'assistant',
    realm: other.key,
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
    threadId: 1,
  })
  const start = (from: {
    parent?: SessionRow
    chatId?: number
    thread?: boolean
  }) =>
    sessions.startExecutor({
      project: 'site',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      ...from,
    })

  const started = await start({ parent })
  assert.equal(started.realm, '2')
  assert.equal(
    started.cwd,
    realpathSync.native(join(other.config.paths.workspace, 'site')),
  )
  assert.equal(started.chat_id, null)
  // A thread, when asked for, opens in the chat of the parent.
  assert.equal((await start({ parent, thread: true })).chat_id, OTHER_REALM_ID)
  assert.equal(transport.createdIn.at(-1), OTHER_REALM_ID)

  assert.equal(
    (await start({ chatId: OTHER_REALM_ID, thread: true })).realm,
    '2',
  )
  // A task of the tracker has neither a parent nor a chat: the tracker is of the main realm.
  const fromTracker = await start({})
  assert.equal(fromTracker.realm, 'main')
  assert.equal(
    fromTracker.cwd,
    realpathSync.native(join(main.config.paths.workspace, 'site')),
  )
  assert.equal(fromTracker.chat_id, null)
  assert.equal((await start({ thread: true })).chat_id, PRIMARY_ID)
})

test('a project card cannot lead an executor into the folders of another realm', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const parent = store.createSession({
    kind: 'assistant',
    realm: other.key,
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
    threadId: 1,
  })
  const foreign = join(main.config.paths.workspace, 'site')
  const own = other.config.paths.workspace
  mkdirSync(foreign, { recursive: true })
  mkdirSync(join(own, 'site'), { recursive: true })
  symlinkSync(foreign, join(own, 'shortcut'))
  // The kernel follows `up` before it applies `..`: the link leads to the main workspace.
  symlinkSync(join(main.config.paths.workspace, 'inbox'), join(own, 'up'))
  symlinkSync(`${own}/up/../site`, join(own, 'sideways'))
  const dirs = {
    'direct': foreign,
    'not-there-yet': join(main.config.paths.workspace, 'new'),
    'linked': join(own, 'shortcut'),
    'under-link': join(own, 'shortcut', 'deeper'),
    'climbing': `${own}/up/../site`,
    'link-that-climbs': join(own, 'sideways'),
    'gateway-code': join(ROOT_DIR, 'prompts'),
    'gateway-state': main.config.paths.state,
    // Outside its own workspace: the rest of the server is shared with the other realms.
    'elsewhere': mkdtempSync(join(tmpdir(), 'assistant-elsewhere-')),
    'all-realms': join(dirname(dirname(own)), 'new-realm'),
    // The inbox is filled by the gateway, and the workspace holds it.
    'inbox': other.config.paths.inbox,
    'workspace': own,
  }
  for (const [slug, dir] of Object.entries(dirs)) {
    other.projects.save({ slug, title: slug, status: 'active', dir, body: '' })
    // oxlint-disable-next-line no-await-in-loop -- one attempt after another
    await assert.rejects(
      sessions.startExecutor({
        project: slug,
        brief: '',
        title: 'Fix',
        origin: 'assistant',
        parent,
      }),
      SessionError,
      slug,
    )
  }
  assert.deepEqual(
    sessions.list('2').map(session => session.id),
    [parent.id],
  )
})

test('the folder of an executor is checked again each time its process starts', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const own = join(other.config.paths.workspace, 'site')
  mkdirSync(own, { recursive: true })
  const foreign = join(main.config.paths.workspace, 'blog')
  mkdirSync(foreign, { recursive: true })
  const session = store.createSession({
    kind: 'executor',
    realm: other.key,
    project: 'site',
    cwd: own,
    chatId: OTHER_REALM_ID,
  })
  // The assistant of the realm writes its workspace: it can put a link in place of the folder.
  renameSync(own, `${own}.old`)
  symlinkSync(foreign, own)
  // `spawn` starts Claude Code; the check it runs first is reached directly.
  const checked = (
    sessions as unknown as {
      inCheckedFolder: (realm: unknown, row: SessionRow) => SessionRow
    }
  ).inCheckedFolder.bind(sessions)
  assert.throws(() => checked(other, session), SessionError)
  // In its own workspace the main realm runs where a link leads.
  const alias = join(main.config.paths.workspace, 'alias')
  symlinkSync(foreign, alias)
  const mainSession = store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: alias,
    chatId: PRIMARY_ID,
  })
  assert.equal(checked(main, mainSession).cwd, realpathSync.native(foreign))
  assert.equal(
    store.getSession(mainSession.id)?.cwd,
    realpathSync.native(foreign),
  )
})

test('no realm makes a project of the code of the instance, only of its copy in the workspace', async () => {
  // A single realm: with others, nothing outside the workspace is followed at all.
  const { sessions, store, main } = await setupOne()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const start = () =>
    sessions.startExecutor({
      project: 'self',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  // Its plugins give every agent of every realm hooks and skills.
  for (const dir of [
    join(ROOT_DIR, 'plugin-git'),
    join(ROOT_DIR, 'plugin-git', 'skills'),
    join(ROOT_DIR, 'src'),
  ]) {
    main.projects.save({
      slug: 'self',
      title: 'Assistant',
      status: 'active',
      dir,
      body: '',
    })
    // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
    await assert.rejects(start(), /code of the instance/, dir)
  }
  main.projects.save({
    slug: 'self',
    title: 'Assistant',
    status: 'active',
    dir: join(main.config.paths.workspace, 'assistant'),
    body: '',
  })
  const started = await start()
  assert.equal(
    started.cwd,
    realpathSync.native(join(main.config.paths.workspace, 'assistant')),
  )
})

test('no project holds or lies in the home folder of the executor user', async () => {
  // With a separate executor user, its home and every folder in it are refused.
  const [config] = testConfigs([], { EXECUTOR_USER: 'runner' })
  const realm = createRealm(config, { connectors: [] })
  await realm.home.ensure()
  const sessions = new Sessions({
    config,
    store: new Store(':memory:'),
    transport: new FakeTransport(),
    limits: new Limits(new Store(':memory:')),
    realms: new Realms([realm]),
  })
  const start = (dir: string) => {
    realm.projects.save({
      slug: 'home',
      title: 'Home',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'home',
      brief: '',
      title: 'Fix',
      origin: 'owner',
      chatId: PRIMARY_ID,
    })
  }
  // The home itself holds the closed caches of Claude Code and is refused for them as well.
  for (const dir of ['/home/runner/tools', '/home/runner/work/a'])
    // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
    await assert.rejects(start(dir), /home folder of the executor user/, dir)
})

test('no project holds or lies in a folder the gateway runs programs from', async () => {
  // A single realm: with others, nothing outside the workspace is followed at all.
  const { sessions, store, main } = await setupOne()
  const userHome = process.env.HOME
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const bin = realpathSync.native(mkdtempSync(join(tmpdir(), 'assistant-bin-')))
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path ?? ''}`
  try {
    for (const dir of [
      bin,
      join(bin, 'sub'),
      dirname(dirname(realpathSync.native(process.execPath))),
    ]) {
      main.projects.save({
        slug: 'tools',
        title: 'Tools',
        status: 'active',
        dir,
        body: '',
      })
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(
        sessions.startExecutor({
          project: 'tools',
          brief: '',
          title: 'Fix',
          origin: 'assistant',
          parent,
        }),
        /runs programs from/,
        dir,
      )
    }
    // A folder on the PATH that leads nowhere counts by its target: a folder made there later
    // is reached through the link. Around a `bin` on the PATH lies its installation, and the
    // ssh settings hold commands that run for a push.
    symlinkSync(join(bin, 'gone'), join(bin, 'dangling'))
    const prefix = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'assistant-prefix-')),
    )
    mkdirSync(join(prefix, 'bin'))
    mkdirSync(join(prefix, 'share'))
    // A folder that holds only a `bin` holds projects, not an installation.
    const dev = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'assistant-dev-')),
    )
    mkdirSync(join(dev, 'bin'))
    const home = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'assistant-user-')),
    )
    process.env.PATH = `${join(bin, 'dangling')}:${join(prefix, 'bin')}:${join(dev, 'bin')}:${path ?? ''}`
    process.env.HOME = home
    for (const dir of [
      join(bin, 'gone'),
      join(bin, 'gone', 'sub'),
      join(prefix, 'etc'),
      join(home, '.ssh'),
    ]) {
      main.projects.save({
        slug: 'tools',
        title: 'Tools',
        status: 'active',
        dir,
        body: '',
      })
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(
        sessions.startExecutor({
          project: 'tools',
          brief: '',
          title: 'Fix',
          origin: 'assistant',
          parent,
        }),
        /runs programs from/,
        dir,
      )
    }
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir: join(main.config.paths.workspace, 'tools'),
      body: '',
    })
    const started = await sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
    assert.equal(started.project, 'tools')
    main.projects.save({
      slug: 'shop',
      title: 'Shop',
      status: 'active',
      dir: join(dev, 'shop'),
      body: '',
    })
    const shop = await sessions.startExecutor({
      project: 'shop',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
    assert.equal(shop.cwd, join(dev, 'shop'))
  } finally {
    process.env.PATH = path
    process.env.HOME = userHome
  }
})

test('the ssh settings close what they include, in every form ssh reads, and nothing more', async () => {
  const { sessions, store, main } = await setupOne()
  const userHome = process.env.HOME
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-ssh-')),
  )
  mkdirSync(join(home, '.ssh'))
  mkdirSync(join(home, 'dotfiles', 'ssh'), { recursive: true })
  mkdirSync(join(home, 'nested'))
  mkdirSync(join(home, '.lima', 'default'), { recursive: true })
  writeFileSync(join(home, '.lima', 'default', 'ssh.config'), '')
  writeFileSync(
    join(home, 'dotfiles', 'ssh', 'config'),
    [
      'Include=~/.colima/ssh_config',
      'Include "~/My Folder/x.conf" ~/.lima/*/ssh.config',
      `Include '${home}/single quoted/x.conf' ${home}/back\\ slash/x.conf`,
      `Include ${home}/in"side quotes"/x.conf`,
      'Include ${ASSISTANT_TEST_SSH}/x.conf',
      'Include ~/nested/first.conf # ~/after-comment/x.conf',
      'Include ~/.ssh_hosts_*',
      '',
    ].join('\n'),
  )
  // Included in turn by an included file.
  writeFileSync(join(home, 'nested', 'first.conf'), 'Include ~/deeper/x.conf\n')
  // A config kept with the dotfiles, as stow makes it; a key link that loops is left behind.
  symlinkSync(
    join(home, 'dotfiles', 'ssh', 'config'),
    join(home, '.ssh', 'config'),
  )
  symlinkSync(join(home, '.ssh', 'stale'), join(home, '.ssh', 'stale'))
  process.env.HOME = home
  process.env.ASSISTANT_TEST_SSH = join(home, 'from-variable')
  const start = async (dir: string) => {
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  }
  try {
    for (const dir of [
      join(home, '.colima'),
      join(home, 'My Folder'),
      join(home, '.lima'),
      join(home, '.lima', 'default'),
      join(home, '.lima', 'other'),
      join(home, 'dotfiles', 'ssh'),
      join(home, 'dotfiles'),
      join(home, 'single quoted'),
      join(home, 'back slash'),
      join(home, 'inside quotes'),
      join(home, 'from-variable'),
      join(home, 'nested'),
      join(home, 'deeper'),
      join(home, '.ssh_hosts_work'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(start(dir), /runs programs from/, dir)
    // What ssh does not read stays open: the rest of the home, the rest of the dotfiles, what a
    // comment names.
    for (const dir of [
      join(home, 'Code', 'x'),
      join(home, 'dotfiles', 'shell'),
      join(home, '.colima', 'docs'),
      join(home, '.lima', 'default', 'disk'),
      join(home, 'after-comment'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      assert.equal((await start(dir)).project, 'tools', dir)
    // A file ssh includes that the gateway cannot place stops every executor, by name.
    writeFileSync(
      join(home, 'dotfiles', 'ssh', 'config'),
      'Include ~no-such-user-of-assistant/x.conf\n',
    )
    await assert.rejects(
      start(join(home, 'Code', 'x')),
      /cannot tell where the settings of its programs lead \(Include ~no-such-user-of-assistant\/x\.conf/,
    )
    writeFileSync(
      join(home, 'dotfiles', 'ssh', 'config'),
      'Include ${ASSISTANT_TEST_UNSET}/x.conf\n',
    )
    await assert.rejects(start(join(home, 'Code', 'x')), /cannot be checked/)
  } finally {
    process.env.HOME = userHome
    delete process.env.ASSISTANT_TEST_SSH
  }
})

test('the git settings close what they include, and nothing more', async () => {
  const { sessions, store, main } = await setupOne()
  const userHome = process.env.HOME
  const xdg = process.env.XDG_CONFIG_HOME
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-git-')),
  )
  mkdirSync(join(home, 'dotfiles', 'git'), { recursive: true })
  mkdirSync(join(home, '.config', 'git'), { recursive: true })
  writeFileSync(
    join(home, 'dotfiles', 'git', 'gitconfig'),
    [
      '[user]',
      '\tname = Someone # not a path',
      '[include]',
      '\tpath = local.inc',
      '[includeIf "gitdir:~/work/"]',
      '\tpath = "~/work/.gitconfig-work" ; a comment',
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(home, '.config', 'git', 'config'),
    '[core]\n\teditor = vi\n',
  )
  // The settings kept with the dotfiles, as stow makes them.
  symlinkSync(
    join(home, 'dotfiles', 'git', 'gitconfig'),
    join(home, '.gitconfig'),
  )
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  const start = async (dir: string) => {
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  }
  try {
    for (const dir of [
      join(home, 'dotfiles'),
      join(home, 'dotfiles', 'git'),
      join(home, 'work'),
      join(home, '.config'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(start(dir), /runs programs from/, dir)
    for (const dir of [
      join(home, 'work', 'site'),
      join(home, 'dotfiles', 'shell'),
      join(home, '.config', 'nvim'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      assert.equal((await start(dir)).project, 'tools', dir)
    writeFileSync(
      join(home, 'dotfiles', 'git', 'gitconfig'),
      '[include]\n\tpath = %(prefix)/etc/extra\n',
    )
    await assert.rejects(
      start(join(home, 'work', 'site')),
      /cannot tell where the settings of its programs lead \(include %\(prefix\)\/etc\/extra/,
    )
  } finally {
    process.env.HOME = userHome
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = xdg
  }
})

test('a PATH entry the gateway cannot look into or follow holds no program and refuses no project', async () => {
  const { sessions, store, main } = await setupOne()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const odd = realpathSync.native(mkdtempSync(join(tmpdir(), 'assistant-odd-')))
  writeFileSync(join(odd, 'file'), '')
  mkdirSync(join(odd, 'closed'), { mode: 0 })
  // Links that loop, alone or in a pair, and one that goes on after a missing folder.
  symlinkSync(join(odd, 'self'), join(odd, 'self'))
  symlinkSync(join(odd, 'loopb'), join(odd, 'loopa'))
  symlinkSync(join(odd, 'loopa'), join(odd, 'loopb'))
  symlinkSync(join('missing', '..', 'bin'), join(odd, 'dotdot'))
  const path = process.env.PATH
  process.env.PATH = [
    join(odd, 'file'),
    join(odd, 'closed'),
    join(odd, 'self'),
    join(odd, 'loopa'),
    join(odd, 'loopa', 'bin'),
    join(odd, 'dotdot'),
    path ?? '',
  ].join(':')
  try {
    main.projects.save({
      slug: 'site',
      title: 'Site',
      status: 'active',
      dir: join(main.config.paths.workspace, 'site'),
      body: '',
    })
    const started = await sessions.startExecutor({
      project: 'site',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
    assert.equal(started.project, 'site')
  } finally {
    process.env.PATH = path
    // A folder without access cannot be removed with the rest.
    chmodSync(join(odd, 'closed'), 0o700)
  }
})

test('a link on the way to a folder the gateway runs programs from is closed where it lies', async () => {
  const { sessions, store, main } = await setupOne()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-way-')),
  )
  mkdirSync(join(root, 'opt', 'tools', 'bin'), { recursive: true })
  mkdirSync(join(root, 'dev', 'tools'), { recursive: true })
  // The PATH names a folder of a project, which a link leads on from.
  symlinkSync(
    join(root, 'opt', 'tools', 'bin'),
    join(root, 'dev', 'tools', 'bin'),
  )
  const path = process.env.PATH
  process.env.PATH = `${join(root, 'dev', 'tools', 'bin')}:${path ?? ''}`
  const start = async (dir: string) => {
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  }
  try {
    // An executor in `dev/tools` could put a folder of its own in place of the link.
    for (const dir of [join(root, 'dev', 'tools'), join(root, 'opt', 'tools')])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(start(dir), /runs programs from/, dir)
    assert.equal((await start(join(root, 'dev', 'site'))).project, 'tools')
  } finally {
    process.env.PATH = path
  }
})

test('the settings of programs close what the programs reach in every spelling they read', async () => {
  const { sessions, store, main } = await setupOne()
  const userHome = process.env.HOME
  const xdg = process.env.XDG_CONFIG_HOME
  const path = process.env.PATH
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-forms-')),
  )
  for (const folder of [
    '.ssh',
    '.lima/default',
    'vms/ext',
    'dotfiles/npm',
    'dotfiles/bin',
    'bin',
    'd4target/sub',
    'd4',
    'g4target/sub',
    'g4',
    'dev/tools/lib',
    'opt/tools/lib',
  ])
    mkdirSync(join(home, folder), { recursive: true })
  writeFileSync(join(home, '.lima', 'default', 'ssh.config'), '')
  // A pattern reaches a folder through a link before the file it names is there.
  symlinkSync(join(home, 'vms', 'ext'), join(home, '.lima', 'ext'))
  // A `..` goes up from where the link in front of it leads.
  symlinkSync(join(home, 'd4target', 'sub'), join(home, 'd4', 'link'))
  symlinkSync(join(home, 'g4target', 'sub'), join(home, 'g4', 'link'))
  symlinkSync(
    join(home, 'opt', 'tools', 'lib'),
    join(home, 'dev', 'tools', 'link'),
  )
  writeFileSync(
    join(home, '.ssh', 'config'),
    [
      '=Include ~/eq/x.conf',
      '"Include" ~/quoted/x.conf',
      'In"clude" ~/half/x.conf',
      '  =  Include ~/spaced/x.conf',
      'Include ~/esc\\*x/x.conf',
      'Include ~/.lima/*/ssh.config',
      'Include ~/d4/link/../x.conf',
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(home, '.gitconfig'),
    [
      '[include]',
      '\tpath = ~/tab\tdir/x.inc',
      '\tpath = ~/g4/link/../x.inc',
      '',
    ].join('\n'),
  )
  // Settings kept with the dotfiles: npm's, and the ssh git runs for a push.
  writeFileSync(join(home, 'dotfiles', 'npm', 'npmrc'), '')
  symlinkSync(join(home, 'dotfiles', 'npm', 'npmrc'), join(home, '.npmrc'))
  writeFileSync(join(home, 'dotfiles', 'bin', 'ssh-wrap'), '')
  symlinkSync(
    join(home, 'dotfiles', 'bin', 'ssh-wrap'),
    join(home, 'bin', 'ssh'),
  )
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  // A folder of the PATH that is missing yet, and one reached through a link and `..`.
  process.env.PATH = [
    join(home, 'bin'),
    join(home, '.yarn', 'bin'),
    `${join(home, 'dev', 'tools', 'link')}/../bin`,
    path ?? '',
  ].join(':')
  const start = async (dir: string) => {
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  }
  try {
    for (const dir of [
      join(home, 'eq'),
      join(home, 'quoted'),
      join(home, 'half'),
      join(home, 'spaced'),
      join(home, 'esc*x'),
      join(home, 'vms', 'ext'),
      join(home, 'vms'),
      join(home, 'd4target'),
      join(home, 'tab\tdir'),
      join(home, 'g4target'),
      join(home, 'dotfiles', 'npm'),
      join(home, 'dotfiles'),
      join(home, 'opt', 'tools'),
      join(home, 'dev', 'tools'),
      ...(process.platform === 'darwin' ? [join(home, '.YARN')] : []),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(start(dir), /runs programs from/, dir)
    for (const dir of [
      join(home, 'escABx'),
      join(home, 'vms', 'other'),
      join(home, 'tab dir'),
      join(home, 'Code', 'x'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      assert.equal((await start(dir)).project, 'tools', dir)
    // Settings the gateway cannot read whole stop every executor, by name.
    writeFileSync(
      join(home, '.ssh', 'config'),
      `Include ~/big/x.conf\n${'#'.repeat(1 << 20)}\n`,
    )
    await assert.rejects(
      start(join(home, 'Code', 'x')),
      /cannot tell where the settings of its programs lead \(.*\.ssh\/config, which the gateway cannot read whole\)/,
    )
  } finally {
    process.env.HOME = userHome
    process.env.PATH = path
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = xdg
  }
})

test('the settings of programs are read as git, ssh and npm read them, environment included', async () => {
  const { sessions, store, main } = await setupOne()
  const saved = { ...process.env }
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-env-')),
  )
  for (const folder of [
    '.ssh',
    'work',
    'real',
    'alt',
    'cls/z',
    'neg/a',
    'cafe/é',
    'a',
    'b',
    'bin2',
    'dotfiles3',
    'dotfiles4/bin',
  ])
    mkdirSync(join(home, folder), { recursive: true })
  writeFileSync(
    join(home, '.gitconfig'),
    [
      '[includeIf "gitdir:~/work/"]',
      '\tpath = ~/work/.gitconfig-work',
      '[include]',
      '\tpath = ~/a2/x.inc',
      '\tpath = ~/c/x.inc',
      '',
    ].join('\n'),
  )
  // A `..` leaves `~/work`: only what holds that folder could send the path elsewhere.
  writeFileSync(
    join(home, 'work', '.gitconfig-work'),
    '[include]\n\tpath = ../common.inc\n',
  )
  // One file included through two links reads its relative includes next to each.
  writeFileSync(
    join(home, 'real', 'shared.inc'),
    '[include]\n\tpath = sub/rel.inc\n',
  )
  for (const link of ['a2', 'c']) {
    mkdirSync(join(home, link))
    symlinkSync(join(home, 'real', 'shared.inc'), join(home, link, 'x.inc'))
  }
  writeFileSync(
    join(home, '.ssh', 'config'),
    [
      'Include ~/cls/[[:alpha:]]/x.conf',
      'Include ~/neg/[!]x]/x.conf',
      'Include ~/slash\\/b.conf',
      'Include ~/cafe/??/ssh.config',
      '',
    ].join('\n'),
  )
  writeFileSync(join(home, 'alt', 'config'), 'Include ~/alt2/x.conf\n')
  mkdirSync(join(home, 'n2pfx', 'etc'), { recursive: true })
  writeFileSync(join(home, 'n2pfx', 'etc', 'npmrc'), 'prefix=~/n3pfx\n')
  writeFileSync(
    join(home, '.npmrc'),
    ' [comment]\rcache=~/n1cache${ASSISTANT_TEST_MISSING?} ; a comment\rprefix = "${HOME}/n2pfx"\n',
  )
  // The first entry of a name on the PATH cannot run: the next one does.
  symlinkSync(join(home, 'gone'), join(home, 'a', 'gh'))
  writeFileSync(join(home, 'dotfiles4', 'bin', 'gh'), '')
  symlinkSync(join(home, 'dotfiles4', 'bin', 'gh'), join(home, 'b', 'gh'))
  writeFileSync(join(home, 'dotfiles3', 'sh-wrap'), '')
  symlinkSync(join(home, 'dotfiles3', 'sh-wrap'), join(home, 'bin2', 'sh'))
  process.env.HOME = home
  delete process.env.XDG_CONFIG_HOME
  process.env.PATH = [
    join(home, 'a'),
    join(home, 'b'),
    join(home, 'bin2'),
    join(home, '.rbenv', 'shims'),
    join(home, 'ssh-bin'),
    saved.PATH ?? '',
  ].join(':')
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = 'include.path'
  process.env.GIT_CONFIG_VALUE_0 = '~/envinc/x.inc'
  process.env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -F ~/alt/config'
  process.env.Npm_Config_Cache = '  ~/n6  '
  delete process.env.ASSISTANT_TEST_MISSING
  const start = async (dir: string) => {
    main.projects.save({
      slug: 'tools',
      title: 'Tools',
      status: 'active',
      dir,
      body: '',
    })
    return sessions.startExecutor({
      project: 'tools',
      brief: '',
      title: 'Fix',
      origin: 'assistant',
      parent,
    })
  }
  try {
    for (const dir of [
      join(home, 'work'),
      join(home, 'c', 'sub'),
      join(home, 'a2', 'sub'),
      join(home, 'cls', 'z'),
      join(home, 'neg', 'a'),
      join(home, 'slash'),
      join(home, 'cafe', 'é'),
      join(home, 'alt'),
      join(home, 'alt2'),
      join(home, 'envinc'),
      join(home, 'n1cache'),
      join(home, 'n2pfx'),
      join(home, 'n2pfx', 'bin'),
      join(home, 'n3pfx', 'lib', 'node_modules'),
      join(home, 'n6'),
      join(home, 'dotfiles4'),
      join(home, 'dotfiles3'),
      // APFS takes `ſ` for `s`: a place missing yet is the same in that spelling.
      ...(process.platform === 'darwin'
        ? [
            join(home, '.rbenv', 'ſhims'),
            join(home, 'ẞh-bin'),
            join(home, 'cafe', 'ﬃx'),
          ]
        : []),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(start(dir), /runs programs from/, dir)
    for (const dir of [
      join(home, 'work', 'site'),
      join(home, 'cafe', 'abc'),
      join(home, 'Code', 'x'),
    ])
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      assert.equal((await start(dir)).project, 'tools', dir)
    // `/dev/null` is the usual way to turn the settings of git off: it reads as empty.
    process.env.GIT_CONFIG_GLOBAL = '/dev/null'
    process.env.GIT_CONFIG_SYSTEM = '/dev/null'
    assert.equal((await start(join(home, 'Code', 'x'))).project, 'tools')
    // A setting the gateway cannot follow stops every executor, by name.
    process.env.GIT_SSH_COMMAND = 'ssh -F "$SSH_FILE"'
    await assert.rejects(
      start(join(home, 'Code', 'x')),
      /settings of its programs lead \(GIT_SSH_COMMAND/,
    )
  } finally {
    for (const key of [
      'XDG_CONFIG_HOME',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'GIT_SSH_COMMAND',
      'Npm_Config_Cache',
      'ASSISTANT_TEST_MISSING',
    ])
      Reflect.deleteProperty(process.env, key)
    Object.assign(process.env, saved)
  }
})

test('a turn whose process started outside its folder fails, and the next branches off at the last answer', async () => {
  const { sessions, store, main, transport } = await setupRealms()
  const internals = sessions as unknown as {
    startedElsewhere: Map<
      string,
      { claudeSessionId: string; at?: string; fork?: boolean } | undefined
    >
    finishTurn: (id: string, ended: TurnOutcome) => Promise<void>
  }
  const make = (threadId: number, claudeSessionId: string | null) =>
    store.createSession({
      kind: 'executor',
      project: 'blog',
      cwd: join(main.config.paths.workspace, 'blog'),
      chatId: PRIMARY_ID,
      threadId,
      claudeSessionId,
    })
  const blocked = (id: string) =>
    internals.finishTurn(
      id,
      outcome({
        ok: true,
        text: `Operation stopped by hook: ${STARTED_ELSEWHERE}`,
      }),
    )

  // A conversation that answered once: the answer is where it can be taken up again.
  const resumed = make(4, 'before')
  await internals.finishTurn(resumed.id, outcome({ claudeUuid: 'answer-1' }))
  assert.deepEqual(store.kvGet(`answer:${resumed.id}`), {
    resume: 'before',
    at: 'answer-1',
  })
  // The blocked process took up that conversation and wrote its folder into it.
  internals.startedElsewhere.set(resumed.id, { claudeSessionId: 'before' })
  await blocked(resumed.id)
  const after = store.getSession(resumed.id)
  assert.ok(after)
  assert.equal(after.last_turn, 'error')
  assert.equal(after.claude_session_id, null)
  assert.deepEqual(
    store.kvGet(`fork:${resumed.id}`),
    { resume: 'before', at: 'answer-1' },
    'the next process branches off before what the blocked one wrote',
  )
  assert.match(
    transport.sent.at(-1)?.markdown ?? '',
    /replaced by something else/,
  )

  // A fork whose first process was blocked keeps the place it branches off at.
  const fork = make(5, null)
  store.kvSet(`fork:${fork.id}`, { resume: 'source', at: 'uuid-7' })
  internals.startedElsewhere.set(fork.id, {
    claudeSessionId: 'source',
    at: 'uuid-7',
    fork: true,
  })
  // The blocked process told of the session it branched into before it was stopped.
  store.updateSession(fork.id, { claude_session_id: 'branched' })
  store.kvDelete(`fork:${fork.id}`)
  await blocked(fork.id)
  assert.equal(store.getSession(fork.id)?.claude_session_id, null)
  assert.deepEqual(store.kvGet(`fork:${fork.id}`), {
    resume: 'source',
    at: 'uuid-7',
  })

  // A new conversation has nothing to take up: the next process starts one of its own.
  const fresh = make(6, null)
  internals.startedElsewhere.set(fresh.id, undefined)
  store.updateSession(fresh.id, { claude_session_id: 'elsewhere' })
  await blocked(fresh.id)
  assert.equal(store.getSession(fresh.id)?.claude_session_id, null)
  assert.equal(store.kvGet(`fork:${fresh.id}`), undefined)

  // A blocked turn is not an answer to branch off at.
  assert.deepEqual(store.kvGet(`answer:${resumed.id}`), {
    resume: 'before',
    at: 'answer-1',
  })
  await sessions.remove(store.getSession(resumed.id) ?? resumed)
  assert.equal(store.kvGet(`answer:${resumed.id}`), undefined)

  // A turn without an answer of its own, such as `/compact`, leaves no place to branch off at.
  const compacted = make(7, 'long')
  await internals.finishTurn(compacted.id, outcome({ claudeUuid: 'answer-2' }))
  await internals.finishTurn(compacted.id, outcome({ text: '' }))
  assert.equal(store.kvGet(`answer:${compacted.id}`), undefined)
  // A blocked start then starts the conversation over, and the first input says so.
  internals.startedElsewhere.set(compacted.id, { claudeSessionId: 'long' })
  await blocked(compacted.id)
  assert.equal(store.getSession(compacted.id)?.claude_session_id, null)
  assert.equal(store.kvGet(`fork:${compacted.id}`), undefined)
  // A stand-in for the processes: each records what it is given, and none starts.
  const pushed: string[] = []
  const processes = sessions as unknown as {
    spawn: (row: SessionRow) => Process
    live: Map<string, Process>
  }
  interface Process {
    isClosed: boolean
    push: (input: TurnInput) => void
    release: () => TurnInput[]
  }
  const stub = (queued: TurnInput[] = []): Process => {
    const made: Process = {
      isClosed: false,
      push: input => {
        pushed.push(input.text)
      },
      release: () => {
        made.isClosed = true
        return queued.splice(0)
      },
    }
    return made
  }
  processes.spawn = row => {
    internals.startedElsewhere.delete(row.id)
    const made = stub()
    processes.live.set(row.id, made)
    return made
  }
  sessions.dispatch = Sessions.prototype.dispatch.bind(sessions)
  const again = store.getSession(compacted.id)
  assert.ok(again)
  sessions.dispatch(again, { text: 'continue', origin: 'owner' })
  sessions.dispatch(again, { text: 'and then', origin: 'owner' })
  assert.deepEqual(pushed, ['continue', 'and then'])
  // An interruption before the first answer leaves the notice pending, including in a warm
  // process. A successful answer consumes the notice only if the turn carried it.
  await internals.finishTurn(
    compacted.id,
    outcome({ ok: false, interrupted: true, historyNotice: true }),
  )
  assert.equal(store.kvGet(`lost:${compacted.id}`), true)
  await internals.finishTurn(compacted.id, outcome())
  assert.equal(store.kvGet(`lost:${compacted.id}`), true)
  await internals.finishTurn(compacted.id, outcome({ historyNotice: true }))
  assert.equal(store.kvGet(`lost:${compacted.id}`), undefined)

  // A fork Claude Code cannot take up starts over once, in a new process, and the keys that led
  // there go. The failing process is on its way out: nothing more is handed to it.
  const failing = make(8, null)
  store.kvSet(`fork:${failing.id}`, { resume: 'gone', at: 'uuid-9' })
  store.kvSet(`answer:${failing.id}`, { resume: 'gone', at: 'uuid-9' })
  const dying = stub([{ text: 'one more', origin: 'owner' }])
  processes.live.set(failing.id, dying)
  pushed.length = 0
  await internals.finishTurn(
    failing.id,
    outcome({
      ok: false,
      neverStarted: true,
      text: 'session process failed: Claude Code returned an error result: No message found with message.uuid of: uuid-9',
      inputs: [{ text: 'hello', origin: 'owner' }],
    }),
  )
  assert.equal(store.kvGet(`fork:${failing.id}`), undefined)
  assert.equal(store.kvGet(`answer:${failing.id}`), undefined)
  assert.ok(dying.isClosed)
  assert.notEqual(processes.live.get(failing.id), dying)
  assert.deepEqual(pushed, ['hello', 'one more'])
  assert.equal(store.kvGet(`lost:${failing.id}`), true)

  // Any other failure before the start, a restart of the gateway among them, keeps the
  // conversation to be taken up next time.
  const aborted = make(9, 'kept')
  store.kvSet(`answer:${aborted.id}`, { resume: 'kept', at: 'uuid-10' })
  pushed.length = 0
  await internals.finishTurn(
    aborted.id,
    outcome({
      ok: false,
      neverStarted: true,
      text: 'session process failed: Operation aborted',
      inputs: [{ text: 'hello', origin: 'owner' }],
    }),
  )
  assert.equal(store.getSession(aborted.id)?.claude_session_id, 'kept')
  assert.deepEqual(store.kvGet(`answer:${aborted.id}`), {
    resume: 'kept',
    at: 'uuid-10',
  })
  assert.deepEqual(pushed, [])
})

test('a refusal tells nothing of what lies in another realm', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const parent = store.createSession({
    kind: 'assistant',
    realm: other.key,
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
    threadId: 1,
  })
  const site = join(main.config.paths.workspace, 'site')
  mkdirSync(site, { recursive: true })
  writeFileSync(join(site, 'secret.txt'), 'x')
  // A link of the realm that goes through the main workspace and back comes back only where
  // the folder it passes exists.
  const own = other.config.paths.workspace
  mkdirSync(join(own, 'target'), { recursive: true })
  const back = relative(main.config.paths.workspace, join(own, 'target'))
  for (const guess of ['site', 'none'])
    symlinkSync(
      `${join(main.config.paths.workspace, guess)}/../${back}`,
      join(own, `probe-${guess}`),
    )
  const reasons = new Set<string>()
  for (const dir of [
    join(site, 'secret.txt'),
    join(site, 'none.txt'),
    join(site, 'secret.txt', 'deeper'),
    join(site, 'none.txt', 'deeper'),
    join(own, 'probe-site'),
    join(own, 'probe-none'),
  ]) {
    other.projects.save({
      slug: 'probe',
      title: 'Probe',
      status: 'active',
      dir,
      body: '',
    })
    // oxlint-disable-next-line no-await-in-loop -- one attempt after another
    const error = await sessions
      .startExecutor({
        project: 'probe',
        brief: '',
        title: 'Fix',
        origin: 'assistant',
        parent,
      })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      )
    assert.ok(error instanceof SessionError, dir)
    reasons.add(error.message)
  }
  assert.equal(reasons.size, 1, [...reasons].join(' | '))
})

test(
  'a child enters the folder that was checked, not a link swapped in on the way',
  {
    skip:
      process.platform !== 'linux' && 'the folder is entered by path elsewhere',
  },
  async () => {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'assistant-cwd-')),
    )
    mkdirSync(join(root, 'a', 'project'), { recursive: true })
    mkdirSync(join(root, 'other', 'project'), { recursive: true })
    const child = spawnIn(join(root, 'a', 'project'), cwd => {
      // After the check and before the start, the folder on the way becomes a link.
      renameSync(join(root, 'a'), join(root, 'moved'))
      symlinkSync(join(root, 'other'), join(root, 'a'))
      return spawn('/bin/pwd', ['-P'], {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    })
    let said = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      said += chunk.toString()
    })
    await once(child, 'exit')
    assert.equal(said.trim(), join(root, 'moved', 'project'))
    // A link on the way is refused before anything starts.
    assert.throws(() =>
      spawnIn(join(root, 'a', 'project'), cwd =>
        spawn('/bin/true', [], { cwd }),
      ),
    )
  },
)

test('no project folder is the top of the file system', async () => {
  const { sessions, store, main } = await setupOne()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  main.projects.save({
    slug: 'all',
    title: 'All',
    status: 'active',
    dir: '/',
    body: '',
  })
  await assert.rejects(
    sessions.startExecutor({
      project: 'all',
      brief: '',
      title: 'All',
      origin: 'assistant',
      parent,
    }),
    SessionError,
  )
})

test('with other realms, a project of the main realm lies in its workspace too', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  const away = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-away-')),
  )
  main.projects.save({
    slug: 'away',
    title: 'Away',
    status: 'active',
    dir: away,
    body: '',
  })
  await assert.rejects(
    sessions.startExecutor({
      project: 'away',
      brief: '',
      title: 'Away',
      origin: 'assistant',
      parent,
    }),
    /outside the workspace of its realm/,
  )
  // Nor does a project of any realm lie at the top of the file system or above its workspace.
  for (const realm of [main, other]) {
    const asker = store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      chatId: realm === main ? PRIMARY_ID : OTHER_REALM_ID,
      threadId: 2,
    })
    for (const dir of ['/', '/usr', dirname(realm.config.paths.workspace)]) {
      realm.projects.save({
        slug: 'top',
        title: 'Top',
        status: 'active',
        dir,
        body: '',
      })
      // oxlint-disable-next-line no-await-in-loop -- each folder is tried on the one card in turn
      await assert.rejects(
        sessions.startExecutor({
          project: 'top',
          brief: '',
          title: 'Top',
          origin: 'assistant',
          parent: asker,
        }),
        /outside the workspace of its realm/,
        `${realm.key} ${dir}`,
      )
    }
  }
})

test('a session whose chat has moved to another realm leaves the chat', async () => {
  const store = new Store(':memory:')
  // Opened while the account was listed in `.env`; now the account has a realm of its own.
  const old = store.createSession({
    kind: 'assistant',
    cwd: '/somewhere/home',
    chatId: OTHER_REALM_ID,
    threadId: 7,
    title: 'Before the move',
  })
  store.bindMessage({
    chat_id: OTHER_REALM_ID,
    message_id: 1,
    session_id: old.id,
    role: 'assistant',
    claude_uuid: 'u1',
  })
  const { sessions, other, dispatched } = await setupRealms(store)

  assert.equal(store.getSession(old.id)?.chat_id, null)
  assert.equal(
    sessions.sessionOf({ chatId: OTHER_REALM_ID, threadId: 7 }),
    undefined,
  )
  assert.equal(
    sessions.sessionOf({ chatId: OTHER_REALM_ID, replyToMessageId: 1 }),
    undefined,
  )
  await sessions.receive({
    chatId: OTHER_REALM_ID,
    threadId: 7,
    messageId: 2,
    text: 'hi',
  })
  const [turn] = dispatched
  assert.ok(turn)
  assert.notEqual(turn.session.id, old.id)
  assert.equal(turn.session.realm, '2')
  assert.equal(turn.session.cwd, other.home.dir)
})

test('a session without a chat reports in the primary chat of its realm, the gateway in the main one', async () => {
  const { sessions, store, transport, other } = await setupRealms()
  const headless = store.createSession({
    kind: 'executor',
    realm: other.key,
    cwd: join(other.config.paths.workspace, 'site'),
    project: 'site',
  })
  const target = await sessions.attachThread(headless, 'Report')
  assert.equal(target.chatId, OTHER_REALM_ID)

  await sessions.notify('The update was applied.')
  assert.equal(transport.sent.at(-1)?.target.chatId, PRIMARY_ID)
  const background = store
    .listSessions()
    .find(session => session.title === t('session.background'))
  assert.equal(background?.realm, 'main')
})

test('the sessions of a realm without a file are deleted at the start, pinned ones too', async () => {
  const store = new Store(':memory:')
  const gone = store.createSession({
    kind: 'executor',
    realm: '5',
    cwd: '/somewhere/realms/5/workspace/clinic',
    title: 'Clinic appointments',
    pinned: true,
  })
  const { sessions } = await setupRealms(store)
  assert.equal(store.getSession(gone.id), undefined)
  assert.deepEqual(sessions.list('5'), [])
})

test('the gateway reads a file for a session only where the agent itself may read', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const own = store.createSession({
    kind: 'assistant',
    realm: '2',
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
  })
  const executor = store.createSession({
    kind: 'executor',
    cwd: join(main.config.paths.workspace, 'blog'),
    chatId: PRIMARY_ID,
  })
  const journal = join(other.home.dir, 'journal.md')
  const mainMemory = join(main.home.dir, 'memory', 'preferences.md')
  const state = join(main.config.paths.state, 'assistant.db')
  mkdirSync(main.config.paths.state, { recursive: true })
  writeFileSync(state, 'state')
  const code = join(main.config.paths.workspace, 'blog', 'a.ts')
  mkdirSync(join(main.config.paths.workspace, 'blog'), { recursive: true })
  writeFileSync(code, 'code')

  assert.equal(
    sessions.readable(own, journal)?.path,
    realpathSync.native(journal),
  )
  assert.equal(sessions.readable(own, mainMemory)?.path, undefined)
  assert.equal(sessions.readable(own, state)?.path, undefined)
  assert.equal(sessions.readable(own, '/proc/self/environ')?.path, undefined)
  // On macOS `/dev/fd/<n>` reopens a file the gateway holds open, its database among them.
  assert.equal(sessions.readable(own, '/dev/fd/0')?.path, undefined)
  assert.equal(sessions.readable(own, 'journal.md')?.path, undefined)
  // The executor reads projects and nothing of the assistant.
  assert.equal(sessions.readable(executor, mainMemory)?.path, undefined)
  assert.equal(
    sessions.readable(executor, code)?.path,
    realpathSync.native(code),
  )
  assert.equal(sessions.readable(executor, code)?.bytes.toString(), 'code')
})

test('the gateway follows links to a file as the kernel does, and reads only regular files', async () => {
  const { sessions, store, main, other } = await setupRealms()
  const own = store.createSession({
    kind: 'assistant',
    realm: '2',
    cwd: other.home.dir,
    chatId: OTHER_REALM_ID,
  })
  const ws = other.config.paths.workspace
  mkdirSync(ws, { recursive: true })
  // `up` leads into the main home: the kernel follows it before it applies `..`.
  symlinkSync(join(main.home.dir, 'memory'), join(ws, 'up'))
  writeFileSync(join(ws, 'journal.md'), 'decoy of the own realm')
  assert.equal(
    sessions.readable(own, `${ws}/up/../journal.md`)?.path,
    undefined,
  )
  symlinkSync(`${ws}/up/../journal.md`, join(ws, 'sideways'))
  assert.equal(sessions.readable(own, join(ws, 'sideways'))?.path, undefined)

  // A link that `..` turns back onto itself by its name, not where the kernel goes.
  mkdirSync(join(ws, 'a', 'b'), { recursive: true })
  writeFileSync(join(ws, 'a', 'x'), 'x')
  symlinkSync(join(ws, 'a', 'b'), join(ws, 'lnk'))
  symlinkSync(`${ws}/lnk/../x`, join(ws, 'x'))
  assert.equal(
    sessions.readable(own, join(ws, 'x'))?.path,
    realpathSync.native(join(ws, 'a', 'x')),
  )

  execFileSync('mkfifo', [join(ws, 'pipe')])
  assert.equal(sessions.readable(own, join(ws, 'pipe'))?.path, undefined)
  assert.equal(sessions.readable(own, ws)?.path, undefined)
})

test('only a deploy of the main realm hears that it restarted the gateway', async () => {
  const { sessions, store } = await setupRealms()
  const theirs = store.createSession({
    kind: 'assistant',
    realm: '2',
    cwd: '/somewhere',
    chatId: OTHER_REALM_ID,
    threadId: 4,
  })
  const ours = store.createSession({
    kind: 'assistant',
    cwd: '/somewhere',
    chatId: PRIMARY_ID,
    threadId: 5,
  })
  sessions.noteDeployStarted(ours.id)
  sessions.noteDeployStarted(theirs.id)
  // Each realm keeps its own mark: the second deploy does not take the first one's place.
  assert.equal(sessions.activity(ours).deploying, true)
  assert.equal(sessions.activity(theirs).deploying, true)
  sessions.noteDeployFinished(theirs.id)
  assert.equal(sessions.activity(theirs).deploying, false)
  assert.equal(sessions.activity(ours).deploying, true)

  sessions.noteDeployStarted(theirs.id)
  assert.equal(sessions.resumeAfterRestart('the update was applied'), true)
  sessions.forgetDeploys()
  assert.equal(sessions.activity(theirs).deploying, false)
  assert.equal(sessions.resumeAfterRestart('the update was applied'), false)
})

test('the gateway clones the repository of a project only into an empty folder and only over https', async () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-clone-')),
  )
  const empty = join(root, 'empty')
  mkdirSync(join(empty, '.claude', '.cc-writes'), { recursive: true })
  assert.equal(awaitsClone(empty), true)
  const used = join(root, 'used')
  mkdirSync(used)
  writeFileSync(join(used, 'README.md'), '')
  assert.equal(awaitsClone(used), false)
  // What a write of Claude Code left staged is not a trace the clone may remove.
  const staged = join(root, 'staged')
  mkdirSync(join(staged, '.claude', '.cc-writes'), { recursive: true })
  writeFileSync(join(staged, '.claude', '.cc-writes', 'part'), '')
  assert.equal(awaitsClone(staged), false)
  assert.equal(awaitsClone(join(root, 'missing')), false)

  // An address the assistant writes must not copy a folder of another realm.
  const { sessions, store, main } = await setupRealms()
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 1,
  })
  for (const repo of [
    '/srv/realms/2/workspace/secret',
    'file:///srv/realms/2/workspace/secret',
    'ext::sh -c touch% /tmp/x',
    'git@github.com:owner/repo.git',
  ]) {
    main.projects.save({
      slug: 'cloned',
      title: 'Cloned',
      status: 'active',
      dir: join(main.config.paths.workspace, 'cloned'),
      repo,
      body: '',
    })
    // oxlint-disable-next-line no-await-in-loop -- each address is tried on the one card in turn
    await assert.rejects(
      sessions.startExecutor({
        project: 'cloned',
        brief: '',
        title: 'Start',
        origin: 'assistant',
        parent,
      }),
      /only over https/,
      repo,
    )
  }
})

/** Runs git in `cwd` with an author of its own and nothing printed. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], {
    cwd,
    stdio: 'ignore',
  })

test('a clone takes the place of the empty project folder and never follows what an agent put there', async () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'assistant-clone-')),
  )
  const source = join(root, 'source')
  mkdirSync(source)
  git(source, 'init', '--quiet')
  writeFileSync(join(source, 'README.md'), 'hello')
  git(source, 'add', 'README.md')
  git(source, 'commit', '--quiet', '-m', 'first')
  const [config] = testConfigs([])
  mkdirSync(config.paths.executorConfig, { recursive: true })
  const workspace = join(root, 'workspace')

  const dir = join(workspace, 'project')
  mkdirSync(join(dir, '.claude', '.cc-writes'), { recursive: true })
  await cloneOver(config, source, dir, 'file')
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'hello')
  assert.ok(existsSync(join(dir, '.git')))
  assert.equal(existsSync(join(dir, '.claude')), false)
  // Nothing of the clone stays among the clones.
  assert.deepEqual(readdirSync(join(config.paths.executorConfig, 'clones')), [])

  // A folder written to, or a link put in its place, is left as it is.
  const written = join(workspace, 'written')
  mkdirSync(written)
  writeFileSync(join(written, 'note.txt'), 'mine')
  await assert.rejects(
    cloneOver(config, source, written, 'file'),
    /no longer empty/,
  )
  assert.deepEqual(readdirSync(written), ['note.txt'])
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(workspace, 'linked'))
  await assert.rejects(
    cloneOver(config, source, join(workspace, 'linked'), 'file'),
    /no longer empty/,
  )
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.ok(lstatSync(join(workspace, 'linked')).isSymbolicLink())
})

test('the first message to an executor waits for the clone of its repository', async () => {
  const { sessions, store, main, transport } = await setupRealms()
  // The real dispatch: a clone that fails never starts Claude Code.
  sessions.dispatch = Sessions.prototype.dispatch.bind(sessions)
  const dir = join(main.config.paths.workspace, 'pinned')
  main.projects.save({
    slug: 'pinned',
    title: 'Pinned',
    status: 'active',
    dir,
    repo: 'git@github.com:owner/repo.git',
    body: '',
  })
  main.projects.ensureDir(dir)
  const session = store.createSession({
    kind: 'executor',
    project: 'pinned',
    cwd: realpathSync.native(dir),
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  sessions.dispatch(session, { origin: 'owner', text: 'start' })
  for (let tries = 0; transport.sent.length === 0 && tries < 100; tries += 1)
    // oxlint-disable-next-line no-await-in-loop -- waits for the failed clone to be reported
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(transport.sent[0]?.markdown ?? '', /only over https/)
})

test('an executor without a thread that cannot start says so in the thread of the session that started it', async () => {
  const { sessions, store, main, transport } = await setupRealms()
  sessions.dispatch = Sessions.prototype.dispatch.bind(sessions)
  const dir = join(main.config.paths.workspace, 'quiet')
  main.projects.save({
    slug: 'quiet',
    title: 'Quiet',
    status: 'active',
    dir,
    repo: 'git@github.com:owner/repo.git',
    body: '',
  })
  main.projects.ensureDir(dir)
  const parent = store.createSession({
    kind: 'assistant',
    cwd: main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 3,
  })
  const session = store.createSession({
    kind: 'executor',
    project: 'quiet',
    cwd: realpathSync.native(dir),
    title: 'quiet · Start',
    parentId: parent.id,
  })
  sessions.dispatch(session, { origin: 'assistant', text: 'start' })
  for (let tries = 0; transport.sent.length === 0 && tries < 100; tries += 1)
    // oxlint-disable-next-line no-await-in-loop -- waits for the failed clone to be reported
    await new Promise(resolve => setTimeout(resolve, 10))
  const [sent] = transport.sent
  assert.deepEqual(sent?.target, { chatId: PRIMARY_ID, threadId: 3 })
  assert.match(sent.markdown, /«quiet · Start»: .*only over https/u)
})

test('a message waiting for a clone goes with its session when the session is stopped or deleted', async () => {
  const { sessions, store, main } = await setupRealms()
  sessions.dispatch = Sessions.prototype.dispatch.bind(sessions)
  const internals = sessions as unknown as {
    clones: Map<string, Promise<void>>
    spawn: (row: SessionRow) => { push: (input: TurnInput) => void }
  }
  const spawned: string[] = []
  internals.spawn = row => {
    spawned.push(row.id)
    return { push: () => undefined }
  }
  const dir = join(main.config.paths.workspace, 'slow')
  main.projects.save({
    slug: 'slow',
    title: 'Slow',
    status: 'active',
    dir,
    repo: 'https://github.com/owner/slow.git',
    body: '',
  })
  mkdirSync(main.config.paths.workspace, { recursive: true })
  main.projects.ensureDir(
    join(realpathSync.native(main.config.paths.workspace), 'slow'),
  )
  const cwd = realpathSync.native(dir)
  const gate: { open?: () => void } = {}
  internals.clones.set(
    cwd,
    new Promise<void>(resolve => {
      gate.open = resolve
    }),
  )
  const open = (threadId: number) =>
    store.createSession({
      kind: 'executor',
      project: 'slow',
      cwd,
      chatId: PRIMARY_ID,
      threadId,
    })
  const stopped = open(8)
  sessions.dispatch(stopped, { origin: 'owner', text: 'one' })
  assert.equal(await sessions.interrupt(stopped.id), true)
  const deleted = open(9)
  sessions.dispatch(deleted, { origin: 'owner', text: 'two' })
  await sessions.remove(deleted)
  const kept = open(10)
  sessions.dispatch(kept, { origin: 'owner', text: 'three' })
  gate.open?.()
  for (let tries = 0; spawned.length === 0 && tries < 100; tries += 1)
    // oxlint-disable-next-line no-await-in-loop -- waits for the clone to hand the inputs on
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(spawned, [kept.id])
  assert.equal(store.getSession(deleted.id), undefined)
})

test('text on both sides of a closing tool is one answer, any other tool call starts it anew', () => {
  const answer = new TurnAnswer()
  answer.add({ type: 'text', text: 'Checking the logs.' })
  answer.add({ type: 'tool_use', name: 'Bash' })
  answer.add({ type: 'text', text: 'The report.' })
  answer.add({ type: 'tool_use', name: 'mcp__bridge__turn_status' })
  answer.add({ type: 'text', text: 'Waiting for you.' })
  assert.equal(answer.value, 'The report.\n\nWaiting for you.')

  const assistant = new TurnAnswer()
  assistant.add({ type: 'text', text: 'Done.' })
  assistant.add({ type: 'tool_use', name: 'mcp__assistant__turn_status' })
  assert.equal(assistant.value, 'Done.')
  assistant.add({ type: 'tool_use', name: 'Read' })
  assert.equal(assistant.value, 'Done.')
  assistant.add({ type: 'text', text: 'Read it.' })
  assert.equal(assistant.value, 'Read it.')
})

test('the closing tools are the end-of-turn tools of the gateway servers', () => {
  assert.equal(splitsAnswer('mcp__bridge__turn_status'), false)
  assert.equal(splitsAnswer('mcp__bridge__task_report'), false)
  assert.equal(splitsAnswer('mcp__assistant__turn_status'), false)
  assert.equal(splitsAnswer('mcp__other__turn_status'), true)
  assert.equal(splitsAnswer(undefined), true)
})

test('open assistant threads are marked once, executor ones are left alone', async () => {
  const { sessions, transport, store, home } = await setup()
  const assistant = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 5,
  })
  store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 6,
  })
  store.createSession({ kind: 'assistant', cwd: home.dir })
  await sessions.markAssistantThreads()
  assert.deepEqual(transport.marked, [assistant.thread_id])
  await sessions.markAssistantThreads()
  assert.deepEqual(transport.marked, [5], 'the second start marks nothing')
})

test('an assistant session in a thread Telegram opened marks it, one in a thread of its own does not', async () => {
  const { sessions, transport, store } = await setup()
  await sessions.receive({
    chatId: PRIMARY_ID,
    messageId: 1,
    threadId: 40,
    text: 'hi',
  })
  assert.deepEqual(transport.marked, [40])
  assert.deepEqual(transport.createdAssistant, [])

  await sessions.receive({ chatId: PRIMARY_ID, messageId: 2, text: 'again' })
  assert.deepEqual(
    transport.marked,
    [40],
    'a thread the gateway creates has the icon',
  )
  assert.equal(transport.createdAssistant.length, 1)

  sessions.commandSession({ chatId: PRIMARY_ID, threadId: 41 }, '/status')
  assert.deepEqual(transport.marked, [40, 41])

  store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/x',
    chatId: PRIMARY_ID,
    threadId: 42,
  })
  sessions.commandSession({ chatId: PRIMARY_ID, threadId: 42 }, '/status')
  assert.deepEqual(
    transport.marked,
    [40, 41],
    'an executor thread is left alone',
  )
})

test('a background thread the owner deleted gives way to a new one', async () => {
  const { store, transport, sessions } = await setup()
  await sessions.notify('first')
  const [gone] = transport.sent.map(sent => sent.target.threadId)
  const send = transport.send.bind(transport)
  transport.send = (
    target: ChatTarget,
    markdown: string,
    options?: SendOptions,
  ) =>
    target.threadId === gone
      ? Promise.reject(
          new Error(
            "Call to 'sendMessage' failed! (400: Bad Request: message thread not found)",
          ),
        )
      : send(target, markdown, options)
  assert.equal(await sessions.notify('second'), true)
  const last = transport.sent.at(-1)
  assert.equal(last?.markdown, 'second')
  assert.notEqual(last.target.threadId, gone)
  assert.ok(gone !== undefined && gone !== null)
  assert.ok(transport.deletedThreads.includes(gone))
  assert.equal(
    store.listSessions().filter(session => session.thread_id === gone).length,
    0,
  )
})
