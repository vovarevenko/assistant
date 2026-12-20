import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { Limits } from '../src/limits.ts'
import type { TurnInput, TurnOutcome } from '../src/sessions/live.ts'
import { Sessions } from '../src/sessions/service.ts'
import { type SessionRow, Store } from '../src/store.ts'
import { t } from '../src/texts.ts'
import { FakeTransport, PRIMARY_ID, testConfig, testRealms } from './helpers.ts'

async function setup(store: Store = new Store(':memory:')) {
  const config = testConfig()
  const transport = new FakeTransport()
  const realms = testRealms(config)
  const { home } = realms.main
  await home.ensure()
  const make = () =>
    new Sessions({
      config,
      store,
      transport,
      limits: new Limits(store),
      realms,
    })
  return { store, transport, home, sessions: make(), restarted: make }
}

function outcome(overrides: Partial<TurnOutcome> = {}): TurnOutcome {
  return {
    ok: false,
    interrupted: false,
    text: 'aborted',
    claudeUuid: null,
    durationMs: 1,
    inputs: [{ text: 'go', origin: 'owner' }],
    neverStarted: false,
    historyNotice: false,
    ...overrides,
  }
}

function getter(store: Store) {
  return (id: string): SessionRow => {
    const row = store.getSession(id)
    assert.ok(row)
    return row
  }
}

test('a turn cut by a restart is due to be taken up once, one the owner stopped never', async () => {
  const { store, home, sessions, restarted } = await setup()
  const get = getter(store)
  const cut = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    claudeSessionId: 'c-1',
  })
  const stopped = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 8,
    claudeSessionId: 'c-2',
  })
  sessions.recordTurn(
    get(stopped.id),
    outcome({ interrupted: true, text: 'half' }),
  )
  assert.equal(get(stopped.id).last_turn, 'stopped')
  assert.equal(get(stopped.id).resume, '')

  sessions.shutdown()
  sessions.recordTurn(
    get(cut.id),
    outcome({ inputs: [{ text: 'brief', origin: 'assistant' }] }),
  )
  assert.equal(get(cut.id).last_turn, 'interrupted')
  assert.equal(get(cut.id).resume, 'due')
  assert.equal(get(cut.id).resume_origin, 'assistant')

  const next = restarted()
  const { work } = next.takeRestartWork()
  assert.deepEqual(
    work.map(entry => entry.sessionId),
    [cut.id],
    'only the turn the restart cut is taken up',
  )
  const [first] = work
  assert.equal(first?.input.origin, 'assistant', 'it answers the same party')
  assert.equal(first.input.continued, true)
  assert.match(first.input.text, /^\[Gateway event/)
  assert.match(first.input.text, /cut your previous turn short/)
  assert.equal(get(cut.id).resume, 'sent')
  assert.deepEqual(next.takeRestartWork().work, [], 'a turn is taken up once')

  // The turn taken up is cut again: it is left to the owner.
  next.shutdown()
  next.recordTurn(get(cut.id), outcome())
  assert.equal(get(cut.id).last_turn, 'interrupted')
  assert.equal(get(cut.id).resume, '')
  assert.deepEqual(restarted().takeRestartWork().work, [])
})

test('a turn taken up that ends normally lets a later cut be taken up again', async () => {
  const { store, home, sessions } = await setup()
  const get = getter(store)
  const session = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    claudeSessionId: 'c-1',
  })
  store.updateSession(session.id, { resume: 'sent' })
  sessions.recordTurn(get(session.id), outcome({ ok: true, text: 'Done.' }))
  assert.equal(get(session.id).last_turn, 'ok')
  assert.equal(get(session.id).resume, '')
  sessions.shutdown()
  sessions.recordTurn(get(session.id), outcome())
  assert.equal(get(session.id).resume, 'due')
  assert.equal(get(session.id).resume_origin, 'owner')
})

test('a crash leaves running turns due, except one that was itself taken up', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'assistant-restart-')), 'db')
  const before = new Store(path)
  const running = before.createSession({ kind: 'assistant', cwd: '/home' })
  const again = before.createSession({ kind: 'assistant', cwd: '/home' })
  const idle = before.createSession({ kind: 'assistant', cwd: '/home' })
  before.updateSession(running.id, { status: 'running' })
  before.updateSession(again.id, { status: 'running', resume: 'sent' })
  before.updateSession(idle.id, { last_turn: 'interrupted' })
  before.close()

  const after = new Store(path)
  after.recoverFromRestart()
  assert.deepEqual(
    after.dueSessions().map(session => session.id),
    [running.id],
  )
  assert.equal(after.getSession(again.id)?.last_turn, 'interrupted')
  assert.equal(after.getSession(again.id)?.resume, '')
  after.close()
})

test('the version that brings the taking up takes up the turns its own restart has just cut', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'assistant-restart-')), 'db')
  const store = new Store(path)
  const fresh = store.createSession({ kind: 'assistant', cwd: '/home' })
  const old = store.createSession({ kind: 'assistant', cwd: '/home' })
  const fine = store.createSession({ kind: 'assistant', cwd: '/home' })
  store.updateSession(fresh.id, {
    last_turn: 'interrupted',
    last_activity_at: Date.now() - 60_000,
  })
  store.updateSession(old.id, {
    last_turn: 'interrupted',
    last_activity_at: Date.now() - 86_400_000,
  })
  store.updateSession(fine.id, { last_turn: 'ok' })
  store.close()

  // The database as the version before this one left it, before the time of the owner's last
  // message and the announced versions, which came after it, too.
  const db = new DatabaseSync(path)
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
    user_version: number
  }
  db.exec(`ALTER TABLE sessions DROP COLUMN resume;
    ALTER TABLE sessions DROP COLUMN resume_origin;
    ALTER TABLE sessions DROP COLUMN last_request_at;
    PRAGMA user_version = ${String(version - 3)};`)
  db.close()

  const upgraded = new Store(path)
  assert.deepEqual(
    upgraded.dueSessions().map(session => session.id),
    [fresh.id],
  )
  upgraded.close()
})

test('the restart work: turns cut short, then the deploy outcome, then the inputs kept on disk', async () => {
  const { store, home, sessions, restarted, transport } = await setup()
  const get = getter(store)
  const deployer = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    claudeSessionId: 'c-1',
  })
  const task = store.createSession({
    kind: 'executor',
    project: 'blog',
    cwd: '/w/blog',
    taskId: 'task-1',
    claudeSessionId: 'c-2',
  })
  const blank = store.createSession({ kind: 'assistant', cwd: home.dir })
  const waiting = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 9,
  })
  store.upsertTask({
    realm: 'main',
    id: 'task-1',
    identifier: 'A-1',
    title: 'Task',
    url: 'https://linear.app/x/issue/A-1',
    description: '',
    state_type: 'started',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-08T10:00:00.000Z',
  })

  sessions.noteDeployStarted(deployer.id)
  sessions.beginStop()
  // The deploy tool returns as the gateway begins to stop: the session still hears the outcome.
  sessions.noteDeployFinished(deployer.id)
  sessions.dispatch(get(waiting.id), { text: 'hello', origin: 'owner' })
  sessions.dispatch(get(waiting.id), { text: 'and this', origin: 'owner' })
  assert.equal(
    transport.sent.filter(
      message => message.markdown === `_${t('restart.deferredSoon')}_`,
    ).length,
    1,
    'the owner hears once that the messages wait for the restart',
  )
  assert.equal(get(waiting.id).last_request, 'and this')
  sessions.shutdown()
  for (const id of [deployer.id, task.id, blank.id])
    sessions.recordTurn(
      get(id),
      outcome({
        inputs: [{ text: 'x', origin: id === task.id ? 'scheduler' : 'owner' }],
      }),
    )

  const next = restarted()
  const { work, deployReported } = next.takeRestartWork(
    'the update was applied: `aaaaaaa` → `bbbbbbb`.',
  )
  assert.equal(deployReported, true)
  assert.deepEqual(
    work.map(entry => [entry.sessionId, entry.input.origin]),
    [
      [deployer.id, 'owner'],
      [task.id, 'scheduler'],
      [waiting.id, 'owner'],
      [waiting.id, 'owner'],
    ],
    'a session without a conversation has nothing to take up',
  )
  const [deploy, run, hello] = work
  assert.match(
    deploy?.input.text ?? '',
    /cut your previous turn short[\s\S]*Outcome: the update was applied/,
    'the deploy outcome joins the request to go on, in one input',
  )
  assert.equal(run?.input.continued, true)
  assert.equal(
    store.getTask('main', 'task-1')?.running,
    1,
    'the tracker does not start the run of the task anew',
  )
  assert.deepEqual(hello?.input, { text: 'hello', origin: 'owner' })
  assert.equal(get(blank.id).resume, '')
  assert.equal(
    get(waiting.id).last_request,
    'and this',
    'the request to go on is not taken for the words of the owner',
  )
  assert.deepEqual(next.takeRestartWork().work, [], 'the disk queue is taken')
})

test('a deploy whose session finished its turn hears the outcome on its own', async () => {
  const { store, home, sessions, restarted } = await setup()
  const asked = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    claudeSessionId: 'c-1',
  })
  sessions.noteDeployStarted(asked.id)
  sessions.beginStop()
  sessions.noteDeployFinished(asked.id)
  sessions.shutdown()

  const dispatched: { session: SessionRow; input: TurnInput }[] = []
  const next = restarted()
  next.dispatch = (session, input) => {
    dispatched.push({ session, input })
  }
  assert.equal(next.resumeAfterRestart('the update was applied'), true)
  assert.deepEqual(
    dispatched.map(entry => entry.session.id),
    [asked.id],
  )
  assert.match(dispatched[0]?.input.text ?? '', /Outcome: the update was/)
  assert.doesNotMatch(dispatched[0]?.input.text ?? '', /previous turn/)

  dispatched.length = 0
  assert.equal(
    restarted().resumeAfterRestart(),
    false,
    'a plain restart reports no deploy',
  )
})

test('what the owner wrote during the restart joins the request to go on, after it', async () => {
  const { store, home, sessions, restarted } = await setup()
  const get = getter(store)
  const asking = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    claudeSessionId: 'c-1',
  })
  const deployer = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 8,
    claudeSessionId: 'c-2',
  })
  const other = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 9,
  })
  // The session asked the owner something; its process still runs a turn as the stop begins.
  store.updateSession(asking.id, {
    turn_status: 'question',
    turn_note: 'did the icon appear?',
    last_activity_at: Date.now() - 60_000,
  })
  sessions.noteDeployStarted(deployer.id)
  sessions.beginStop()
  sessions.noteDeployFinished(deployer.id)
  sessions.dispatch(get(asking.id), { text: 'It did', origin: 'owner' })
  sessions.dispatch(get(asking.id), { text: 'thanks', origin: 'owner' })
  sessions.dispatch(get(deployer.id), { text: 'and now?', origin: 'owner' })
  sessions.dispatch(get(other.id), { text: 'hello', origin: 'owner' })
  assert.ok(
    get(asking.id).last_request_at > get(asking.id).last_activity_at,
    'the answer is noted at once, though no turn takes it before the start',
  )
  sessions.shutdown()
  sessions.recordTurn(get(asking.id), outcome())

  const next = restarted()
  const { work } = next.takeRestartWork('the update was applied')
  assert.deepEqual(
    work.map(entry => entry.sessionId),
    [asking.id, deployer.id, other.id],
    'the words of the owner reach no session on their own after those of the gateway',
  )
  const [goOn, deploy, hello] = work
  assert.match(
    goOn?.input.text ?? '',
    /cut your previous turn short[\s\S]*the owner wrote to you[\s\S]*It did\n\nthanks$/,
  )
  assert.equal(goOn?.input.continued, true)
  assert.match(
    deploy?.input.text ?? '',
    /Outcome: the update was applied[\s\S]*the owner wrote to you[\s\S]*and now\?$/,
  )
  assert.deepEqual(hello?.input, { text: 'hello', origin: 'owner' })
})

test('a deploy that ends while the gateway runs on is forgotten', async () => {
  const { store, home, sessions } = await setup()
  const asked = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
  })
  sessions.noteDeployStarted(asked.id)
  sessions.noteDeployFinished(asked.id)
  assert.equal(store.kvGet('deploy:origin'), undefined)
})

test('a stopping gateway with no turn in progress stops at once', async () => {
  const { sessions } = await setup()
  sessions.beginStop()
  assert.equal(sessions.isStopping, true)
  assert.deepEqual(sessions.busySessions(), [])
  assert.equal(await sessions.waitForTurns(60_000), true)
  await sessions.waitForProcesses(60_000)
})

/** A stand-in for the process of a session: busy or not, recording what it is given. */
interface FakeProcess {
  busy: boolean
  isClosed: boolean
  backgroundWork: string[]
  pushed: string[]
  push: (input: TurnInput) => void
  release: () => TurnInput[]
  close: () => void
}

function fakeProcess(busy: boolean): FakeProcess {
  const made: FakeProcess = {
    busy,
    isClosed: false,
    backgroundWork: [],
    pushed: [],
    push: input => {
      made.pushed.push(input.text)
    },
    release: () => {
      made.isClosed = true
      return []
    },
    close: () => {
      made.isClosed = true
    },
  }
  return made
}

function internals(sessions: Sessions) {
  return sessions as unknown as {
    live: Map<string, FakeProcess>
    asking: Map<string, number>
  }
}

test('a stopping gateway lets no running turn grow: what comes for it waits for the start', async () => {
  const { store, home, sessions, restarted } = await setup()
  const get = getter(store)
  const busy = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 7,
    claudeSessionId: 'c-1',
  })
  const process = fakeProcess(true)
  internals(sessions).live.set(busy.id, process)
  sessions.dispatch(get(busy.id), { text: 'before', origin: 'owner' })
  sessions.beginStop()
  sessions.dispatch(get(busy.id), { text: 'meanwhile', origin: 'owner' })
  assert.deepEqual(process.pushed, ['before'])
  assert.deepEqual(
    restarted()
      .takeRestartWork()
      .work.map(entry => entry.input.text),
    ['meanwhile'],
  )
})

test('a stop waits only for turns at work, not for a confirmation or the deploy that stops it', async () => {
  const { store, home, sessions, transport } = await setup()
  const get = getter(store)
  const make = (threadId: number, title: string) =>
    store.createSession({
      kind: 'assistant',
      cwd: home.dir,
      chatId: PRIMARY_ID,
      threadId,
      title,
      claudeSessionId: `c-${String(threadId)}`,
    })
  const working = make(1, 'Почта · «входящие…»')
  const asking = make(2, 'Письмо')
  const deploying = make(3, 'Выкладка')
  const command = make(4, 'Тема проекта…')
  const idle = make(5, 'Разговор')
  const { live } = internals(sessions)
  for (const row of [working, asking, deploying, command])
    live.set(row.id, fakeProcess(true))
  internals(sessions).asking.set(asking.id, 1)

  sessions.noteDeployStarted(deploying.id)
  sessions.noteDeployStarted(command.id)
  sessions.beginStop()
  // The deploy script signals the gateway and exits: the tool call of the turn returns.
  sessions.noteDeployFinished(deploying.id, true)
  // A `/deploy` sent from a thread whose session works: no turn of it waits for the deploy.
  sessions.noteDeployFinished(command.id)
  assert.deepEqual(
    sessions.awaitedTurns().toSorted(),
    [command.id, working.id].toSorted(),
  )

  sessions.dispatch(get(idle.id), { text: 'hello', origin: 'owner' })
  const notice = transport.sent.at(-1)?.markdown ?? ''
  assert.match(notice, /жду, пока закончат: /)
  assert.ok(
    notice.includes('[Почта · «входящие…»](https://t.me/test_bot/1)'),
    notice,
  )
  assert.ok(notice.includes('[Тема проекта…](https://t.me/test_bot/4)'), notice)
  assert.ok(!notice.startsWith('_') && !notice.endsWith('_'), notice)
  assert.ok(!notice.includes('Письмо') && !notice.includes('Выкладка'), notice)
  assert.match(notice, /не дольше 10 мин/)

  const quick = sessions.quickSummary({ chatId: PRIMARY_ID })
  assert.match(quick, /• Перезапуск ассистента, ждёт 0 мин из 10\n/)
  assert.match(
    quick,
    /\[Письмо\]\(https:\/\/t\.me\/test_bot\/2\), ждёт подтверждения/,
  )

  for (const row of [working, command]) {
    const process = live.get(row.id)
    if (process) process.busy = false
  }
  assert.equal(
    await sessions.waitForTurns(60_000, 1),
    true,
    'the turns that only wait end with the stop',
  )
})

test('a deploy whose end the gateway heard just before the signal still stops it', async () => {
  const { store, home, sessions } = await setup()
  const deploying = store.createSession({
    kind: 'assistant',
    cwd: home.dir,
    chatId: PRIMARY_ID,
    threadId: 3,
    claudeSessionId: 'c-3',
  })
  internals(sessions).live.set(deploying.id, fakeProcess(true))
  sessions.noteDeployStarted(deploying.id)
  sessions.noteDeployFinished(deploying.id, true)
  assert.equal(store.kvGet('deploy:origin'), undefined)
  sessions.beginStop()
  assert.deepEqual(sessions.awaitedTurns(), [])
  assert.equal(
    store.kvGet('deploy:origin'),
    deploying.id,
    'the session hears the outcome after the start',
  )
})
