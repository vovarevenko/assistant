import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'

import { encodeEnvironment } from '../src/agent/spawn.ts'
import { ROOT_DIR } from '../src/config.ts'
import { Home } from '../src/home.ts'
import { verifyLinearSignature } from '../src/http.ts'
import { Limits } from '../src/limits.ts'
import { Projects } from '../src/projects.ts'
import type { TurnOutcome } from '../src/sessions/live.ts'
import { SessionError, Sessions } from '../src/sessions/service.ts'
import { Store } from '../src/store.ts'
import { splitText } from '../src/telegram/transport.ts'
import { t } from '../src/texts.ts'
import { sessionCard } from '../src/tools.ts'
import { FakeTransport, PRIMARY_ID, testConfig } from './helpers.ts'

const DAY = 86_400_000

async function setup(overrides: Record<string, string> = {}) {
  const config = testConfig(overrides)
  const store = new Store(':memory:')
  const transport = new FakeTransport()
  const home = new Home(config)
  await home.ensure()
  const projects = new Projects(config)
  const sessions = new Sessions({
    config,
    store,
    transport,
    limits: new Limits(store),
    home,
    projects,
    connectors: [],
  })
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
  assert.equal(sessions.resolve(session.id.slice(0, 8)).id, session.id)
  assert.equal(sessions.resolve(session.id).id, session.id)
  assert.throws(() => sessions.resolve('deadbeef'), SessionError)
  assert.throws(
    () => sessions.resolve(session.id.slice(0, 3)),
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

test('a project gets one pinned main thread named after it', async () => {
  const { sessions, projects, transport, store } = await setup()
  const card = projects.create({ slug: 'blog', title: 'Blog' })
  const first = await sessions.ensureProjectThread(card)
  const second = await sessions.ensureProjectThread(card)
  assert.ok(first)
  assert.equal(second?.id, first.id)
  assert.deepEqual(transport.created, ['Blog'])
  assert.equal(first.pinned, 1)
  assert.equal(first.kind, 'executor')
  assert.equal(store.findProjectMainSession('blog', PRIMARY_ID)?.id, first.id)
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
  assert.equal(store.listSessions()[0]?.pinned, 1)
  await sessions.notify('✅ done', { silent: true })
  assert.deepEqual(transport.sent.at(-1), {
    target: first,
    markdown: '✅ done',
    options: { silent: true },
  })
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

test('/new outside a project thread explains itself instead of guessing', async () => {
  const { sessions, transport, store, home } = await setup()
  store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  await sessions.commandNew(
    { chatId: PRIMARY_ID, threadId: 7, messageId: 1, text: '' },
    '',
  )
  assert.equal(transport.sent.at(-1)?.markdown, t('new.notProject'))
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
  assert.match(card, /pinned: the main thread of the project/)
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
