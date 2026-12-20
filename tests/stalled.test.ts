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
import {
  LiveSession,
  type TurnInput,
  type TurnOutcome,
} from '../src/sessions/live.ts'
import { Sessions } from '../src/sessions/service.ts'
import { type SessionRow, Store, type TaskRow } from '../src/store.ts'
import { FakeTransport, testConfig, testRealms } from './helpers.ts'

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
