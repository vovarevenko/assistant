import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import type {
  Options,
  Query,
  query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import { Limits } from '../src/limits.ts'
import type { AgentActivityContent, LinearApi } from '../src/linear/api.ts'
import type { Projects } from '../src/projects.ts'
import { TaskRunner } from '../src/runner.ts'
import {
  LiveSession,
  type Silence,
  type TurnInput,
  type TurnOutcome,
} from '../src/sessions/live.ts'
import { Sessions, type TurnListener } from '../src/sessions/service.ts'
import { type SessionRow, Store, type TaskRow } from '../src/store.ts'
import { Tasks } from '../src/tasks.ts'
import { t } from '../src/texts.ts'
import { FakeTransport, PRIMARY_ID, testConfig, testRealms } from './helpers.ts'

const MINUTE = 60_000

/** A stand-in for the SDK's `query`: the process is whatever `body` makes of its inputs. */
function fakeQuery(
  body: (
    prompt: AsyncIterable<SDKUserMessage>,
    signal: AbortSignal,
  ) => AsyncIterable<SDKMessage>,
): typeof query {
  return (({
    prompt,
    options,
  }: {
    prompt: AsyncIterable<SDKUserMessage>
    options?: Options
  }) => {
    const stream = body(
      prompt,
      options?.abortController?.signal ?? new AbortController().signal,
    )
    return Object.assign(stream, {
      interrupt: () => Promise.resolve(),
    }) as unknown as Query
  }) as unknown as typeof query
}

/** A live session on a fake process; `ended` resolves with the outcome of its first turn. */
function liveOn(
  start: typeof query,
  waitsForOwner: () => boolean = () => false,
) {
  const store = new Store(':memory:')
  const abort = new AbortController()
  const outcomes: TurnOutcome[] = []
  const { promise: ended, resolve } = Promise.withResolvers<TurnOutcome>()
  const live = new LiveSession({
    sessionId: 'session-1',
    options: { abortController: abort },
    transport: new FakeTransport(),
    limits: new Limits(store),
    keepAliveMs: 60_000,
    draftId: 1,
    target: () => undefined,
    waitsForOwner,
    historyNotice: () => undefined,
    onClaudeSession: () => undefined,
    onTurnEnd: outcome => {
      outcomes.push(outcome)
      resolve(outcome)
      return Promise.resolve()
    },
    onClosed: () => undefined,
    query: start,
  })
  return { live, ended, outcomes, abort }
}

const brief: TurnInput = { text: 'brief', origin: 'scheduler' }

test('a process that dies before it takes its input ends the input as a failed turn', async () => {
  const { live, ended } = liveOn(
    fakeQuery(() => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error('spawn claude ENOENT')),
      }),
    })),
  )
  live.start()
  live.push(brief)
  const outcome = await ended
  assert.equal(outcome.ok, false)
  assert.equal(outcome.interrupted, false)
  assert.equal(outcome.neverStarted, true)
  assert.deepEqual(outcome.inputs, [brief])
  assert.match(outcome.text, /spawn claude ENOENT/)
  assert.equal(live.busy, false)
})

test('a process that exits in the middle of a turn without a result ends the turn as failed', async () => {
  const { live, ended } = liveOn(
    fakeQuery(async function* exits(prompt) {
      const inputs = prompt[Symbol.asyncIterator]()
      await inputs.next()
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'claude-1',
        cwd: '/work',
      } as SDKMessage
    }),
  )
  live.start()
  live.push(brief)
  const outcome = await ended
  assert.equal(outcome.ok, false)
  assert.equal(outcome.neverStarted, false)
  assert.deepEqual(outcome.inputs, [brief])
  assert.match(outcome.text, /exited before the turn ended/)
})

test('a silent process is measured from its last sign of life and killed when given up', async () => {
  let owner = false
  const { promise: init, resolve: started } = Promise.withResolvers<undefined>()
  const { live, ended, abort } = liveOn(
    fakeQuery(async function* hangs(prompt, signal) {
      const inputs = prompt[Symbol.asyncIterator]()
      await inputs.next()
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'claude-1',
        cwd: '/work',
      } as SDKMessage
      started(undefined)
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('Claude Code process aborted by user'))
        })
      })
    }),
    () => owner,
  )
  assert.equal(live.silence(), undefined, 'a process with nothing to do')
  live.start()
  const before = Date.now()
  live.push(brief)
  await init
  const later = (minutes: number): Silence | undefined =>
    live.silence(before + minutes * MINUTE)
  assert.equal(later(10)?.started, true)
  assert.ok((later(10)?.ms ?? 0) >= 9 * MINUTE)

  // A wait for the owner's button is no silence, and the silence after it counts from its end.
  owner = true
  assert.equal(later(20), undefined)
  owner = false
  assert.ok((later(21)?.ms ?? 0) <= MINUTE)

  live.abandon('given up')
  assert.equal(abort.signal.aborted, true)
  const outcome = await ended
  assert.equal(outcome.ok, false)
  assert.equal(outcome.text, 'given up')
  assert.deepEqual(outcome.inputs, [brief])
})

async function setupSessions() {
  const config = testConfig()
  const store = new Store(':memory:')
  const transport = new FakeTransport()
  const realms = testRealms(config)
  await realms.main.home.ensure()
  const sessions = new Sessions({
    config,
    store,
    transport,
    limits: new Limits(store),
    realms,
  })
  const ends: { session: SessionRow; outcome: TurnOutcome }[] = []
  sessions.onTurnEnd((session, outcome) => {
    ends.push({ session, outcome })
    return Promise.resolve()
  })
  const task = (id: string): TaskRow => {
    const row = store.upsertTask({
      realm: 'main',
      id,
      identifier: id.toUpperCase(),
      title: id,
      url: `https://linear.app/x/issue/${id}`,
      description: '',
      state_type: 'started',
      team_id: 'team',
      due_date: null,
      linear_project_id: null,
      updated_at: '2026-12-10T09:00:00.000Z',
    })
    store.markTaskRunning('main', row.id, true)
    return row
  }
  return { config, store, transport, realms, sessions, ends, task }
}

const waitFor = async (done: () => boolean): Promise<void> => {
  for (let tries = 0; !done() && tries < 200; tries += 1)
    // oxlint-disable-next-line no-await-in-loop -- polls for what the gateway does in the background
    await new Promise(resolve => setTimeout(resolve, 10))
}

/** An executor session of a task in a project whose repository has to be cloned first. */
function clonedProject(
  setup: Awaited<ReturnType<typeof setupSessions>>,
  repo: string,
  taskId: string,
): SessionRow {
  const { realms, store } = setup
  const main = realms.main
  const dir = join(main.config.paths.workspace, 'cloned')
  main.projects.save({
    slug: 'cloned',
    title: 'Cloned',
    status: 'active',
    dir,
    repo,
    body: '',
  })
  main.projects.ensureDir(dir)
  return store.createSession({
    kind: 'executor',
    project: 'cloned',
    cwd: realpathSync.native(dir),
    title: 'cloned · Task',
    taskId,
  })
}

test('a task whose clone fails ends its turn as failed and is heard by the listeners', async () => {
  const setup = await setupSessions()
  const { sessions, store, ends, task } = setup
  const row = task('issue-1')
  const session = clonedProject(setup, 'git@github.com:owner/repo.git', row.id)
  sessions.dispatch(session, brief)
  await waitFor(() => ends.length > 0)
  const [end] = ends
  assert.ok(end, 'the turn has ended')
  assert.equal(end.session.id, session.id)
  assert.equal(end.outcome.ok, false)
  assert.equal(end.outcome.neverStarted, true)
  assert.deepEqual(end.outcome.inputs, [brief])
  assert.match(end.outcome.text, /only over https/)
  assert.equal(store.getSession(session.id)?.last_turn, 'error')
})

test('a task stopped while it waits for the clone ends its turn as stopped', async () => {
  const setup = await setupSessions()
  const { sessions, store, ends, task } = setup
  const row = task('issue-2')
  const session = clonedProject(
    setup,
    'https://github.com/owner/slow.git',
    row.id,
  )
  const internals = sessions as unknown as {
    clones: Map<string, Promise<void>>
  }
  internals.clones.set(session.cwd, new Promise<void>(() => undefined))
  sessions.dispatch(session, brief)
  assert.equal(await sessions.interrupt(session.id), true)
  assert.equal(ends.length, 1)
  assert.equal(ends[0]?.outcome.interrupted, true)
  assert.deepEqual(ends[0].outcome.inputs, [brief])
  assert.equal(store.getSession(session.id)?.last_turn, 'stopped')
})

/** A stand-in for a process: how long it has been silent, and the reason it was given up with. */
interface FakeProcess {
  busy: boolean
  isClosed: boolean
  silence: () => Silence | undefined
  abandon: (reason: string) => void
  abandoned?: string
}

test('the turn of a background task that shows no sign of life is given up', async () => {
  const { sessions, store, realms, task } = await setupSessions()
  const { live } = sessions as unknown as { live: Map<string, FakeProcess> }
  const open = (silence: Silence, taskId?: string): FakeProcess => {
    const row = store.createSession({
      kind: 'assistant',
      cwd: realms.main.home.dir,
      chatId: taskId ? null : PRIMARY_ID,
      threadId: taskId ? null : live.size + 1,
      taskId: taskId ?? null,
    })
    const process: FakeProcess = {
      busy: true,
      isClosed: false,
      silence: () => silence,
      abandon: reason => {
        process.abandoned = reason
      },
    }
    live.set(row.id, process)
    return process
  }
  const unstarted = open({ ms: 6 * MINUTE, started: false }, task('a').id)
  const starting = open({ ms: 4 * MINUTE, started: false }, task('b').id)
  const silent = open({ ms: 31 * MINUTE, started: true }, task('c').id)
  const working = open({ ms: 20 * MINUTE, started: true }, task('d').id)
  const conversation = open({ ms: 120 * MINUTE, started: true })

  assert.equal(sessions.abandonStalled().length, 2)
  assert.equal(unstarted.abandoned, t('session.noStart', { minutes: 5 }))
  assert.equal(silent.abandoned, t('session.silent', { minutes: 30 }))
  assert.equal(starting.abandoned, undefined)
  assert.equal(working.abandoned, undefined)
  assert.equal(
    conversation.abandoned,
    undefined,
    'the owner watches a conversation and stops it',
  )
})

function runnerSetup(overrides: { sessions?: Partial<Sessions> } = {}) {
  const config = testConfig()
  const store = new Store(':memory:')
  const notices: string[] = []
  const activities: { session: string; content: AgentActivityContent }[] = []
  const comments: string[] = []
  const listeners: TurnListener[] = []
  const sessions = {
    onTurnEnd: (listener: TurnListener) => {
      listeners.push(listener)
    },
    takeReport: () => undefined,
    notify: (markdown: string) => {
      notices.push(markdown)
      return Promise.resolve(true)
    },
    ...overrides.sessions,
  } as unknown as Sessions
  const api = {
    createAgentSession: () => Promise.resolve('linear-session-1'),
    createAgentActivity: (session: string, content: AgentActivityContent) => {
      activities.push({ session, content })
      return Promise.resolve()
    },
    createComment: (_task: string, body: string) => {
      comments.push(body)
      return Promise.resolve()
    },
  } as unknown as LinearApi
  const projects = {
    get: (slug: string) => (slug === 'site' ? { slug } : undefined),
  } as unknown as Projects
  const tasks = new Tasks({ config, store, api, projects })
  tasks.sync = () => Promise.resolve()
  tasks.setState = task => Promise.resolve(task)
  const runner = new TaskRunner({
    config,
    store,
    tasks,
    api,
    sessions,
    limits: new Limits(store),
    projects,
  })
  const task = (id: string, description = ''): TaskRow =>
    store.upsertTask({
      realm: 'main',
      id,
      identifier: id.toUpperCase(),
      title: id,
      url: `https://linear.app/x/issue/${id}`,
      description,
      state_type: 'started',
      team_id: 'team',
      due_date: null,
      linear_project_id: null,
      updated_at: '2026-12-10T09:00:00.000Z',
    })
  return { store, runner, notices, activities, comments, task }
}

test('a task that cannot start is reported as failed in Linear and in the background', async () => {
  const { store, runner, notices, activities, task } = runnerSetup({
    sessions: {
      startExecutor: () =>
        Promise.reject(new Error('Cannot clone the repository')),
    },
  })
  const row = task('a-1', '```assistant\nrun: now\nproject: site\n```')
  await runner.start(row)
  const after = store.getTask('main', row.id)
  assert.equal(after?.running, 0)
  assert.equal(after.last_outcome, 'failed')
  const error = activities.find(({ content }) => content.type === 'error')
  assert.equal(error?.session, 'linear-session-1')
  assert.ok(error.content.type === 'error')
  assert.match(error.content.body, /Cannot clone the repository/)
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /Cannot clone the repository/)
})

test('a running task whose session is gone is taken off as failed', async () => {
  const { store, runner, notices, comments, task } = runnerSetup()
  const lost = task('a-2', '```assistant\nrun: manual\n```')
  store.markTaskRunning('main', lost.id, true)
  const working = task('a-3', '```assistant\nrun: manual\n```')
  store.markTaskRunning('main', working.id, true)
  store.createSession({ kind: 'assistant', cwd: '/home', taskId: working.id })
  // A session of an earlier run has its run reported: it does not keep the current one.
  const earlier = task('a-4', '```assistant\nrun: manual\n```')
  store.markTaskRunning('main', earlier.id, true)
  const old = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    taskId: earlier.id,
  })
  store.updateSession(old.id, { task_run: 'done' })

  await runner.tick()
  assert.equal(store.getTask('main', lost.id)?.running, 0)
  assert.equal(store.getTask('main', lost.id)?.last_outcome, 'failed')
  assert.equal(store.getTask('main', working.id)?.running, 1)
  assert.equal(store.getTask('main', earlier.id)?.running, 0)
  assert.equal(notices.length, 2)
  assert.equal(comments.length, 2)
  assert.match(notices[0] ?? '', /A-2|A-4/)
})
