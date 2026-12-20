import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Limits } from '../src/limits.ts'
import type { TickResult } from '../src/runner.ts'
import { Sessions } from '../src/sessions/service.ts'
import { Store, type TaskRow } from '../src/store.ts'
import { BackgroundWork, type RealmRunner } from '../src/trackers.ts'
import { FakeTransport, PRIMARY_ID, testConfig, testRealms } from './helpers.ts'

/** A stand-in for the process of a session: whether its turn is under way. */
interface FakeProcess {
  busy: boolean
  isClosed: boolean
}

function internals(sessions: Sessions) {
  return sessions as unknown as {
    live: Map<string, FakeProcess>
    asking: Map<string, number>
  }
}

async function setup(overrides: Record<string, string> = {}) {
  const config = testConfig(overrides)
  const store = new Store(':memory:')
  const realms = testRealms(config)
  await realms.main.home.ensure()
  const limits = new Limits(store)
  const sessions = new Sessions({
    config,
    store,
    transport: new FakeTransport(),
    limits,
    realms,
  })
  sessions.dispatch = () => undefined
  const { live } = internals(sessions)

  /** A session whose turn is at work, as the owner's conversation or an executor has. */
  const working = (): string => {
    const row = store.createSession({
      kind: 'assistant',
      cwd: realms.main.home.dir,
      chatId: PRIMARY_ID,
      threadId: live.size + 1,
    })
    live.set(row.id, { busy: true, isClosed: false })
    return row.id
  }

  /**
   * A realm whose due tasks are the given ones. Starting a task marks it running and gives it
   * a session whose turn is at work, as the runner and the real process do.
   */
  const runner = (identifiers: string[]) => {
    const tasks = identifiers.map((identifier, index) =>
      store.upsertTask({
        realm: 'main',
        id: `issue-${identifier}`,
        identifier,
        title: identifier,
        url: `https://linear.app/x/issue/${identifier}`,
        description: '',
        state_type: 'unstarted',
        team_id: 'team',
        due_date: null,
        linear_project_id: null,
        updated_at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
      }),
    )
    const started: string[] = []
    const sessionOf = new Map<string, string>()
    const realm: RealmRunner = {
      realm: 'main',
      tick: (): Promise<TickResult> =>
        Promise.resolve({
          due: tasks.filter(task => !store.getTask('main', task.id)?.running),
        }),
      start: (task: TaskRow) => {
        store.markTaskRunning('main', task.id, true)
        const row = store.createSession({
          kind: 'assistant',
          cwd: realms.main.home.dir,
          taskId: task.id,
        })
        live.set(row.id, { busy: true, isClosed: false })
        sessionOf.set(task.identifier, row.id)
        started.push(task.identifier)
        return Promise.resolve()
      },
    }
    const session = (identifier: string): string => {
      const id = sessionOf.get(identifier)
      assert.ok(id, `${identifier} has started`)
      return id
    }
    return { realm, started, session }
  }

  const work = (runners: RealmRunner[]) =>
    new BackgroundWork({
      runners: () => runners,
      limits,
      config,
      workload: () => sessions.workload(),
    })

  return { store, sessions, live, working, runner, work, limits }
}

test('two background tasks work side by side, and a third waits for a slot', async () => {
  const { runner, work, sessions } = await setup()
  const main = runner(['A-1', 'A-2', 'A-3'])
  const background = work([main.realm])

  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2'])
  assert.deepEqual(sessions.workload(), { background: 2, other: 0 })

  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2'], 'both slots are taken')
})

test('a task whose turn waits for the owner holds no slot: the next task starts', async () => {
  const { runner, work, sessions, live, store } = await setup()
  const main = runner(['A-1', 'A-2', 'A-3', 'A-4', 'A-5'])
  const background = work([main.realm])
  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2'])

  // A tool call of A-1 waits for the owner's button.
  internals(sessions).asking.set(main.session('A-1'), 1)
  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2', 'A-3'])

  // The turn of A-2 has ended with a question or a wait; its run is not reported, its process
  // is kept warm for the answer.
  const ended = live.get(main.session('A-2'))
  assert.ok(ended)
  ended.busy = false
  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2', 'A-3', 'A-4'])

  // The input of A-4 waits for a free executor: no process of it works yet.
  live.delete(main.session('A-4'))
  assert.equal(store.getTask('main', 'issue-A-4')?.running, 1)
  await background.tick()
  assert.deepEqual(main.started, ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'])
  assert.deepEqual(sessions.workload(), { background: 2, other: 0 })
})

test('a busy server keeps background work to one task, and at the ceiling to none', async () => {
  const { runner, work, working, sessions } = await setup()
  const main = runner(['A-1', 'A-2'])
  const background = work([main.realm])

  // The owner talks to two sessions at once.
  working()
  working()
  await background.tick()
  assert.deepEqual(main.started, ['A-1'])
  await background.tick()
  assert.deepEqual(main.started, ['A-1'])

  // Two more turns of the owner reach the ceiling of four.
  working()
  working()
  assert.deepEqual(sessions.workload(), { background: 1, other: 4 })
  await background.tick()
  assert.deepEqual(main.started, ['A-1'])
})

test('the ceiling of turns at work and the share of background turns come from the configuration', async () => {
  const { runner, work, working } = await setup({
    BACKGROUND_MAX_PARALLEL: '3',
    BACKGROUND_BUSY_TURNS: '3',
    BACKGROUND_MAX_TOTAL_TURNS: '6',
  })
  const main = runner(['A-1', 'A-2', 'A-3', 'A-4'])
  working()
  working()
  await work([main.realm]).tick()
  assert.deepEqual(main.started, ['A-1', 'A-2', 'A-3'])
})

test('a high 5-hour window keeps background work to one task', async () => {
  const { runner, work, limits } = await setup()
  limits.recordUsage({
    five_hour: {
      utilization: 70,
      resets_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  })
  const main = runner(['A-1', 'A-2'])
  await work([main.realm]).tick()
  assert.deepEqual(main.started, ['A-1'])
})

test('the realms take turns at the free slots', async () => {
  const { runner, work } = await setup()
  const first = runner(['A-1', 'A-2'])
  const second = runner(['B-1', 'B-2'])
  const order: string[] = []
  const recording = (realm: RealmRunner, key: string): RealmRunner => ({
    realm: key,
    tick: now => realm.tick(now),
    start: async task => {
      order.push(task.identifier)
      await realm.start(task)
    },
  })
  await work([
    recording(first.realm, 'main'),
    recording(second.realm, '2'),
  ]).tick()
  assert.deepEqual(order, ['A-1', 'B-1'])
})
