import assert from 'node:assert/strict'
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
import { GATEWAY_EVENT, Sessions } from '../src/sessions/service.ts'
import { type SessionRow, Store } from '../src/store.ts'
import { quickSummary } from '../src/summary.ts'
import { t } from '../src/texts.ts'
import { FakeTransport, PRIMARY_ID, testConfig, testRealms } from './helpers.ts'

// --- The process: which result answers which input ------------------------------------------

/** A fake process the test drives: it emits what the test hands it, inputs are only recorded. */
class FakeProcess {
  readonly taken: (SDKUserMessage & { uuid?: string })[] = []
  private readonly pending: SDKMessage[] = []
  private wake: (() => void) | null = null
  private ended = false

  emit(message: SDKMessage): void {
    this.pending.push(message)
    this.wake?.()
  }

  end(): void {
    this.ended = true
    this.wake?.()
  }

  async *messages(): AsyncGenerator<SDKMessage> {
    for (;;) {
      if (this.pending.length === 0 && !this.ended)
        // oxlint-disable-next-line no-await-in-loop -- waits for the next message of the test
        await new Promise<void>(resolve => (this.wake = resolve))
      else {
        const next = this.pending.shift()
        if (!next) return
        yield next
      }
    }
  }
}

function drivenQuery(): { start: typeof query; process: FakeProcess } {
  const process = new FakeProcess()
  const start = (({
    prompt,
  }: {
    prompt: AsyncIterable<SDKUserMessage>
    options?: Options
  }) => {
    void (async () => {
      for await (const input of prompt) process.taken.push(input)
    })()
    return Object.assign(process.messages(), {
      interrupt: () => Promise.resolve(),
    }) as unknown as Query
  }) as unknown as typeof query
  return { start, process }
}

const init = {
  type: 'system',
  subtype: 'init',
  session_id: 'claude-1',
  cwd: '/work',
} as SDKMessage

const assistant = (text: string, uuid = `a-${text}`) =>
  ({
    type: 'assistant',
    parent_tool_use_id: null,
    uuid,
    message: { content: [{ type: 'text', text }] },
  }) as unknown as SDKMessage

const result = (text: string, answers: string[] = [], numTurns = 1) =>
  ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    num_turns: numTurns,
    ...(answers.length > 0 && {
      user_message_uuid: answers.at(-1),
      user_message_uuids: answers,
    }),
  }) as unknown as SDKMessage

const backgroundTasks = (
  tasks: { id: string; description: string; ambient?: boolean }[],
) =>
  ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: tasks.map(task => ({
      task_id: task.id,
      task_type: 'local_workflow',
      description: task.description,
      ...(task.ambient && { ambient: true }),
    })),
  }) as unknown as SDKMessage

function liveOn(start: typeof query, keepAliveMs = 60_000) {
  const store = new Store(':memory:')
  const outcomes: TurnOutcome[] = []
  let closed = false
  let notify: (() => void) | null = null
  const live = new LiveSession({
    sessionId: 'session-1',
    options: { abortController: new AbortController() },
    transport: new FakeTransport(),
    limits: new Limits(store),
    keepAliveMs,
    draftId: 1,
    target: () => undefined,
    historyNotice: () => undefined,
    onClaudeSession: () => undefined,
    onTurnEnd: outcome => {
      outcomes.push(outcome)
      notify?.()
      return Promise.resolve()
    },
    onClosed: () => {
      closed = true
    },
    query: start,
  })
  /** Waits until `count` turns have ended. */
  const turns = async (count: number) => {
    while (outcomes.length < count)
      // oxlint-disable-next-line no-await-in-loop -- waits for the next turn end
      await new Promise<void>(resolve => (notify = resolve))
    return outcomes
  }
  return { live, outcomes, turns, isClosed: () => closed }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

const brief: TurnInput = { text: 'Check the workflows', origin: 'assistant' }

test('each input carries a uuid for the result that answers it to name', async () => {
  const { start, process } = drivenQuery()
  const { live, turns } = liveOn(start)
  live.start()
  live.push(brief)
  await tick()
  const uuid = process.taken[0]?.uuid
  assert.ok(uuid)
  process.emit(init)
  process.emit(assistant('All three are done.'))
  process.emit(result('All three are done.', [uuid]))
  const [outcome] = await turns(1)
  assert.equal(outcome?.ok, true)
  assert.equal(outcome.text, 'All three are done.')
  assert.deepEqual(outcome.inputs, [brief])
  assert.equal(live.busy, false)
  process.end()
})

test('an empty result that names no input does not end the turn of the input', async () => {
  // A resumed process can give an empty result before it answers: it ended the turn of the
  // input as empty, and its status was never seen.
  const { start, process } = drivenQuery()
  const { live, outcomes, turns } = liveOn(start)
  live.start()
  live.push(brief)
  await tick()
  const uuid = process.taken[0]?.uuid ?? ''
  process.emit(init)
  process.emit(result('', [], 0))
  await tick()
  assert.deepEqual(outcomes, [], 'nothing ends')
  assert.equal(live.busy, true)
  process.emit(
    assistant('The workflows died with the restart; restarted them.'),
  )
  process.emit(
    result('The workflows died with the restart; restarted them.', [uuid]),
  )
  const [outcome] = await turns(1)
  assert.deepEqual(outcome?.inputs, [brief])
  assert.equal(
    outcome.text,
    'The workflows died with the restart; restarted them.',
  )
  process.end()
})

test('a turn the process runs by itself ends with no inputs, and its text stays out of the answer', async () => {
  const { start, process } = drivenQuery()
  const { live, turns } = liveOn(start)
  live.start()
  live.push(brief)
  await tick()
  const uuid = process.taken[0]?.uuid ?? ''
  process.emit(init)
  // A workflow ended before the input was taken in: Claude Code answers its notification first.
  process.emit(assistant('Workflow B1 finished, committed.'))
  process.emit(result('Workflow B1 finished, committed.'))
  process.emit(assistant('Both workflows are done.'))
  process.emit(result('Both workflows are done.', [uuid]))
  const [own, answer] = await turns(2)
  assert.deepEqual(own?.inputs, [])
  assert.equal(own.ok, true)
  assert.equal(own.text, 'Workflow B1 finished, committed.')
  assert.deepEqual(answer?.inputs, [brief])
  assert.equal(answer.text, 'Both workflows are done.')
  process.end()
})

test('a result ends the inputs up to the last one it names; the rest make the next turn', async () => {
  const { start, process } = drivenQuery()
  const { live, turns } = liveOn(start)
  const second: TurnInput = { text: 'And the docs?', origin: 'assistant' }
  live.start()
  live.push(brief)
  live.push(second)
  await tick()
  const [first, next] = process.taken.map(input => input.uuid ?? '')
  process.emit(init)
  process.emit(assistant('Checked.'))
  process.emit(result('Checked.', [first ?? '']))
  const [one] = await turns(1)
  assert.deepEqual(one?.inputs, [brief])
  assert.equal(live.busy, true, 'the second input waits for its answer')
  process.emit(assistant('The docs are done.'))
  process.emit(result('The docs are done.', [next ?? '']))
  const [, two] = await turns(2)
  assert.deepEqual(two?.inputs, [second])
  assert.equal(two.text, 'The docs are done.')
  process.end()
})

test('the process is kept while its background work runs, and let go once it ends', async () => {
  const { start, process } = drivenQuery()
  const { live, turns, isClosed } = liveOn(start, 20)
  live.start()
  live.push(brief)
  await tick()
  const uuid = process.taken[0]?.uuid ?? ''
  process.emit(init)
  process.emit(
    backgroundTasks([
      { id: 'w1', description: 'hop-movies-ios-round' },
      { id: 'm1', description: 'file watcher', ambient: true },
    ]),
  )
  process.emit(assistant('Started the iOS workflow.'))
  process.emit(result('Started the iOS workflow.', [uuid]))
  await turns(1)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(live.isClosed, false, 'the input stays open')
  assert.deepEqual(live.backgroundWork, ['hop-movies-ios-round'])

  // The workflow ends: Claude Code tells the agent in a turn of its own.
  process.emit(backgroundTasks([]))
  process.emit(assistant('The iOS workflow failed at I2.'))
  process.emit(result('The iOS workflow failed at I2.'))
  const [, own] = await turns(2)
  assert.deepEqual(own?.inputs, [])
  assert.equal(own.text, 'The iOS workflow failed at I2.')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(live.isClosed, true, 'kept warm as usual, then let go')
  process.end()
  await tick()
  assert.equal(isClosed(), true)
})

test('background work is known until the process exits, even after its input ends', async () => {
  // A stop ends the input of every process without a turn first: what work dies with the
  // process is only known at the exit.
  const { start, process } = drivenQuery()
  const { live } = liveOn(start)
  live.start()
  process.emit(init)
  process.emit(
    backgroundTasks([{ id: 'w1', description: 'hop-movies-social-round' }]),
  )
  await tick()
  live.close()
  assert.deepEqual(live.backgroundWork, ['hop-movies-social-round'])
  process.end()
  await tick()
  assert.deepEqual(live.backgroundWork, [])
})

// --- The gateway: who hears of a turn the process ran by itself -------------------------------

interface Internals {
  spawn: (row: SessionRow) => { push: (input: TurnInput) => void }
  finishTurn: (id: string, ended: TurnOutcome) => Promise<void>
  live: Map<string, unknown>
}

async function setup(store: Store = new Store(':memory:')) {
  const config = testConfig()
  const transport = new FakeTransport()
  const realms = testRealms(config)
  await realms.main.home.ensure()
  const make = () => {
    const sessions = new Sessions({
      config,
      store,
      transport,
      limits: new Limits(store),
      realms,
    })
    const internals = sessions as unknown as Internals
    internals.spawn = row => ({
      push: input => {
        inputs.push({ session: row.id, text: input.text, origin: input.origin })
      },
    })
    return { sessions, internals }
  }
  const inputs: { session: string; text: string; origin: string }[] = []
  const parent = store.createSession({
    kind: 'assistant',
    cwd: realms.main.home.dir,
    chatId: PRIMARY_ID,
    threadId: 4,
    title: 'Talk',
  })
  const executor = store.createSession({
    kind: 'executor',
    cwd: '/w/hop-movies',
    project: 'hop-movies',
    title: 'hop-movies · Round 2',
    parentId: parent.id,
    claudeSessionId: 'c-exec',
  })
  return { store, inputs, parent, executor, make, realms }
}

const ownTurn = (overrides: Partial<TurnOutcome> = {}): TurnOutcome => ({
  ok: true,
  interrupted: false,
  text: 'iOS I1 is green; I2 goes on.',
  claudeUuid: 'answer-1',
  durationMs: 1,
  inputs: [],
  neverStarted: false,
  historyNotice: false,
  ...overrides,
})

test('the assistant hears of a turn its executor ran by itself, unless the executor still waits', async () => {
  const { inputs, parent, executor, make } = await setup()
  const { sessions, internals } = make()

  sessions.setTurnStatus(executor.id, {
    status: 'waiting',
    note: 'I2 runs',
    tasks: [],
  })
  await internals.finishTurn(executor.id, ownTurn())
  assert.equal(inputs.length, 0, 'a turn that still waits wakes nobody')

  internals.live.set(executor.id, {
    busy: false,
    isClosed: false,
    backgroundWork: ['hop-movies-ios-round'],
  })
  sessions.setTurnStatus(executor.id, {
    status: 'question',
    note: 'Restart the iOS workflow?',
    tasks: [],
  })
  await internals.finishTurn(
    executor.id,
    ownTurn({ text: 'The iOS workflow failed at I2.' }),
  )
  assert.equal(inputs.length, 1)
  const [event] = inputs
  assert.equal(event?.session, parent.id)
  assert.ok(event.text.startsWith(GATEWAY_EVENT))
  assert.match(event.text, /started this turn by itself/u)
  assert.match(event.text, /The iOS workflow failed at I2\./u)
  assert.match(
    event.text,
    /Turn status: question — Restart the iOS workflow\?/u,
  )
  assert.match(event.text, /still running: hop-movies-ios-round/u)

  // A turn that failed, such as one cut by the usage limit, is told whatever its status.
  internals.live.delete(executor.id)
  await internals.finishTurn(
    executor.id,
    ownTurn({ ok: false, text: "You've hit your 5-hour limit" }),
  )
  assert.equal(inputs.length, 2)
  assert.match(inputs[1]?.text ?? '', /finished its turn with an error/u)
})

test('a turn that answered the assistant names a missing status', async () => {
  const { inputs, executor, make } = await setup()
  const { internals } = make()
  await internals.finishTurn(
    executor.id,
    ownTurn({
      text: '',
      inputs: [{ text: 'Check them', origin: 'assistant' }],
    }),
  )
  assert.equal(inputs.length, 1)
  assert.match(inputs[0]?.text ?? '', /\(no text\)/u)
  assert.match(inputs[0]?.text ?? '', /Turn status: none declared/u)
})

test('background work a stop ends is told to its session after the start, once', async () => {
  const { store, inputs, executor, make } = await setup()
  const before = make()
  before.internals.live.set(executor.id, {
    busy: false,
    isClosed: true,
    backgroundWork: ['hop-movies-social-round', 'Home mockups'],
    release: () => [],
  })
  before.sessions.shutdown()

  const after = make()
  const { work } = after.sessions.takeRestartWork()
  assert.equal(work.length, 1)
  const [entry] = work
  assert.equal(entry?.sessionId, executor.id)
  assert.equal(entry.input.origin, 'assistant', 'its report goes to the parent')
  assert.ok(entry.input.text.startsWith(GATEWAY_EVENT))
  assert.match(
    entry.input.text,
    /ended .*background work .*hop-movies-social-round; Home mockups/u,
  )
  assert.deepEqual(after.sessions.takeRestartWork().work, [], 'told once')
  assert.deepEqual(inputs, [])
  assert.equal(store.getSession(executor.id)?.resume, '')
})

test('the summary lists a session whose background work runs after its turn', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w/hop-movies',
    project: 'hop-movies',
    title: 'hop-movies · Round 2',
  })
  const config = testConfig()
  const text = quickSummary({
    now: Date.now(),
    timezone: 'Europe/Berlin',
    language: 'ru',
    sessions: [session],
    tasks: [],
    limits: new Limits(store).current(),
    policy: config.limits,
    work: () => ({ running: false, queued: false, background: true }),
  })
  assert.match(text, new RegExp(t('summary.working'), 'u'))
  assert.match(text, new RegExp(t('summary.background'), 'u'))
})
