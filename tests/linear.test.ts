import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import type { Config } from '../src/config.ts'
import { type HttpTracker, startHttp } from '../src/http.ts'
import { Limits } from '../src/limits.ts'
import type { LinearApi } from '../src/linear/api.ts'
import { forgetRemovedRealms, LinearAuth } from '../src/linear/auth.ts'
import { linearPath, linearRoute, linearUrl } from '../src/linear/paths.ts'
import type { Projects } from '../src/projects.ts'
import { createRealm, Realms } from '../src/realms.ts'
import {
  type AgentSessionEvent,
  TaskRunner,
  type TickResult,
} from '../src/runner.ts'
import type { TurnOutcome } from '../src/sessions/live.ts'
import type { Sessions, TurnListener } from '../src/sessions/service.ts'
import { Store, type TaskRow } from '../src/store.ts'
import { Tasks } from '../src/tasks.ts'
import { sessionCard } from '../src/tools.ts'
import { BackgroundWork, type RealmRunner, Trackers } from '../src/trackers.ts'
import { OTHER_REALM_ID, testConfig, testConfigs } from './helpers.ts'

/** The main realm and realm 2, each with a Linear application of its own. */
function linearConfigs(realm: Record<string, string> = {}): [Config, Config] {
  const [main, other] = testConfigs(
    [
      {
        TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
        LINEAR_CLIENT_ID: 'realm-client',
        LINEAR_CLIENT_SECRET: 'realm-secret',
        LINEAR_WEBHOOK_SECRET: 'realm-webhook',
        ...realm,
      },
    ],
    {
      PUBLIC_URL: 'https://assistant.example.com/',
      LINEAR_CLIENT_ID: 'main-client',
      LINEAR_CLIENT_SECRET: 'main-secret',
      LINEAR_WEBHOOK_SECRET: 'main-webhook',
    },
  )
  assert.ok(other)
  return [main, other]
}

test('the main realm keeps its Linear addresses, another realm adds its number', () => {
  const [main, other] = linearConfigs()
  assert.equal(linearPath('main', 'webhook'), '/linear/webhook')
  assert.equal(linearPath('2', 'oauth/start'), '/linear/oauth/start/2')
  assert.equal(
    linearUrl(main, 'oauth/callback'),
    'https://assistant.example.com/linear/oauth/callback',
  )
  assert.equal(
    linearUrl(other, 'webhook'),
    'https://assistant.example.com/linear/webhook/2',
  )
  for (const realm of ['main', '2', '999'])
    for (const endpoint of [
      'webhook',
      'oauth/start',
      'oauth/callback',
    ] as const)
      assert.deepEqual(linearRoute(linearPath(realm, endpoint)), {
        endpoint,
        realm,
      })
  for (const path of [
    '/linear/webhook/',
    '/linear/webhook/main',
    '/linear/webhook/02',
    '/linear/webhook/1000',
    '/linear/webhook/2/x',
    '/linear/oauth',
    '/linear/webhooks',
  ])
    assert.equal(linearRoute(path), undefined, path)
})

test('a realm file configures its own Linear and takes none from .env', () => {
  const [main, other] = linearConfigs({
    LINEAR_TEAM_KEY: 'OPS',
    LINEAR_POLL_MINUTES: '15',
    LINEAR_AUTH: 'client_credentials',
  })
  assert.deepEqual(other.linear, {
    clientId: 'realm-client',
    clientSecret: 'realm-secret',
    webhookSecret: 'realm-webhook',
    auth: 'client_credentials',
    teamKey: 'OPS',
    pollMinutes: 15,
  })
  assert.equal(main.linear?.clientId, 'main-client')
  assert.equal(main.linear.pollMinutes, 5)

  const [, bare] = testConfigs(
    [{ TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }],
    {
      LINEAR_CLIENT_ID: 'main-client',
      LINEAR_CLIENT_SECRET: 'main-secret',
      LINEAR_TEAM_KEY: 'MAIN',
    },
  )
  assert.equal(
    bare?.linear,
    undefined,
    'without its own keys a realm has no tracker',
  )
  assert.throws(
    () =>
      testConfigs([
        {
          TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
          LINEAR_CLIENT_ID: 'realm-client',
        },
      ]),
    /\.env\.2:\n {2}LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET are set together/,
  )
})

/** Where Linear sends the browser back after an installation through `url`. */
const redirect = (url: string) => new URL(url).searchParams.get('redirect_uri')

test('every realm keeps its own Linear token and installation', async () => {
  const [main, other] = linearConfigs()
  const store = new Store(':memory:')
  const mainAuth = new LinearAuth(main, store)
  const otherAuth = new LinearAuth(other, store)

  const otherUrl = new URL(otherAuth.authorizeUrl())
  assert.equal(otherUrl.searchParams.get('client_id'), 'realm-client')
  assert.equal(
    redirect(otherUrl.href),
    'https://assistant.example.com/linear/oauth/callback/2',
  )
  assert.equal(
    redirect(mainAuth.authorizeUrl()),
    'https://assistant.example.com/linear/oauth/callback',
  )
  // The state handed to the application of realm 2 does not complete the main installation.
  const state = otherUrl.searchParams.get('state') ?? ''
  await assert.rejects(
    mainAuth.completeAuthorization('code', state),
    /unknown or expired state/,
  )

  // The token of the main realm stays under the key it had before realms got trackers.
  store.kvSet('linear:token', {
    accessToken: 'main',
    expiresAt: Date.now() * 2,
  })
  assert.equal(mainAuth.installed, true)
  assert.equal(otherAuth.installed, false)
  assert.equal(await mainAuth.token(), 'main')
  await assert.rejects(otherAuth.token(), /\/linear\/oauth\/start\/2/)

  // A token of another application is not used: it reaches another workspace.
  store.kvSet('linear:token:2', {
    accessToken: 'stale',
    expiresAt: Date.now() * 2,
    clientId: 'client-of-a-removed-realm',
  })
  assert.equal(otherAuth.installed, false)
  store.kvSet('linear:token:2', {
    accessToken: 'realm',
    expiresAt: Date.now() * 2,
    clientId: 'realm-client',
  })
  assert.equal(otherAuth.installed, true)
  assert.equal(await otherAuth.token(), 'realm')
  assert.equal(await mainAuth.token(), 'main')

  // A realm whose file is gone leaves no token behind; the main realm keeps its own.
  store.kvSet('linear:token:3', { accessToken: 'gone', expiresAt: 1 })
  store.kvSet('linear:oauth-state:3', { state: 'x', createdAt: 1 })
  forgetRemovedRealms(store, ['main', '2'])
  assert.deepEqual(store.kvKeys('linear:'), [
    'linear:oauth-state',
    'linear:oauth-state:2',
    'linear:token',
    'linear:token:2',
  ])
})

test('trackers are built for the realms that configure Linear, each with its own tasks', () => {
  const [main, other] = testConfigs([
    {
      TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
      LINEAR_CLIENT_ID: 'realm-client',
      LINEAR_CLIENT_SECRET: 'realm-secret',
    },
  ])
  assert.ok(other)
  const store = new Store(':memory:')
  const realms = new Realms([
    createRealm(main, { connectors: [] }),
    createRealm(other, { connectors: [] }),
  ])
  // The runners only subscribe to the ends of turns here.
  const sessions = { onTurnEnd: () => undefined } as unknown as Sessions
  const trackers = Trackers.create({
    realms,
    store,
    sessions,
    limits: new Limits(store),
  })
  assert.equal(trackers.get('main'), undefined)
  const tracker = trackers.get('2')
  assert.ok(tracker)
  assert.equal(tracker.tasks.realm, '2')
  assert.equal(tracker.runner.realm, '2')
  assert.equal(trackers.installed('2'), undefined)
  store.kvSet('linear:token', {
    accessToken: 'main',
    expiresAt: Date.now() * 2,
  })
  assert.equal(
    trackers.installed('2'),
    undefined,
    'the token of the main realm installs nothing in another',
  )
  store.kvSet('linear:token:2', {
    accessToken: 'realm',
    expiresAt: Date.now() * 2,
  })
  assert.equal(trackers.installed('2'), tracker)
})

/** A tracker of a realm that records the events of its agent sessions. */
function fakeTracker(config: Config, events: string[]): HttpTracker {
  return {
    config,
    auth: {
      authorizeUrl: () =>
        `https://linear.app/oauth/authorize?realm=${config.realm}`,
      completeAuthorization: () => Promise.resolve(),
    },
    runner: {
      handleAgentSessionEvent: (event: AgentSessionEvent) => {
        events.push(`${config.realm}:${event.agentSession.id}`)
        return Promise.resolve()
      },
    },
  }
}

test("a webhook reaches the tracker of the realm its path names, signed with that realm's secret", async () => {
  const [main, other] = linearConfigs()
  const events: string[] = []
  const installed: string[] = []
  const trackers = new Map([
    ['main', fakeTracker(main, events)],
    ['2', fakeTracker(other, events)],
  ])
  const server = startHttp({
    config: { ...main, http: { ...main.http, port: 0 } },
    trackers,
    onLinearInstalled: realm => installed.push(realm),
  })
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${String(port)}`
  try {
    const post = (path: string, secret: string, id: string) => {
      const body = JSON.stringify({
        type: 'AgentSessionEvent',
        action: 'created',
        webhookTimestamp: Date.now(),
        agentSession: { id, issueId: 'issue' },
      })
      return fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'linear-signature': createHmac('sha256', secret)
            .update(body)
            .digest('hex'),
          'linear-delivery': id,
        },
        body,
      })
    }
    assert.equal(
      (await post('/linear/webhook/2', 'realm-webhook', 'a')).status,
      200,
    )
    assert.equal(
      (await post('/linear/webhook', 'main-webhook', 'b')).status,
      200,
    )
    assert.equal(
      (await post('/linear/webhook/2', 'main-webhook', 'c')).status,
      401,
      'the secret of another realm is no signature',
    )
    assert.equal(
      (await post('/linear/webhook/3', 'realm-webhook', 'd')).status,
      404,
    )
    // The events are handed on after the reply.
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(events.toSorted(), ['2:a', 'main:b'])

    const start = await fetch(`${base}/linear/oauth/start/2`, {
      redirect: 'manual',
    })
    assert.equal(start.status, 302)
    assert.equal(
      start.headers.get('location'),
      'https://linear.app/oauth/authorize?realm=2',
    )
    const callback = await fetch(
      `${base}/linear/oauth/callback/2?code=c&state=s`,
    )
    assert.equal(callback.status, 200)
    assert.deepEqual(installed, ['2'])
  } finally {
    server.close()
  }
})

/** A runner of a realm whose next tick is set by the test. */
class FakeRunner implements RealmRunner {
  readonly realm: string
  result: TickResult = { due: [] }
  readonly started: string[]

  constructor(realm: string, started: string[]) {
    this.realm = realm
    this.started = started
  }

  tick(): Promise<TickResult> {
    return Promise.resolve(this.result)
  }

  start(task: TaskRow): Promise<void> {
    this.started.push(`${this.realm}:${task.identifier}`)
    return Promise.resolve()
  }
}

const idleTask = (identifier: string) => ({ identifier }) as TaskRow

test('idle tasks of the realms take turns on the spare capacity, one at a time', async () => {
  const now = Date.now()
  const store = new Store(':memory:')
  const limits = new Limits(store)
  // Little of the week is used and it resets soon: spare capacity would otherwise expire.
  const week = (utilization: number) => {
    limits.recordUsage(
      {
        seven_day: {
          utilization,
          resets_at: new Date(now + 10 * 3_600_000).toISOString(),
        },
      },
      now,
    )
  }
  week(20)
  const started: string[] = []
  const main = new FakeRunner('main', started)
  const second = new FakeRunner('2', started)
  const third = new FakeRunner('3', started)
  main.result = { due: [], idle: idleTask('A-1') }
  second.result = { due: [], idle: idleTask('B-1') }
  third.result = { due: [] }
  let load = { background: 0, other: 0 }
  const work = new BackgroundWork({
    runners: () => [main, second, third],
    limits,
    config: testConfig(),
    workload: () => load,
  })

  await work.tick(now)
  await work.tick(now + 1)
  await work.tick(now + 2)
  assert.deepEqual(started, ['main:A-1', '2:B-1', 'main:A-1'])

  // A realm that got idle work later is first in line: it has had none yet.
  third.result = { due: [], idle: idleTask('C-1') }
  await work.tick(now + 3)
  assert.deepEqual(started.at(-1), '3:C-1')

  // While a background turn works in any realm, the capacity is not spare for anyone.
  started.length = 0
  load = { background: 1, other: 0 }
  await work.tick(now + 4)
  assert.deepEqual(started, [])

  // Nor while a due task waits for the limits in any realm.
  load = { background: 0, other: 0 }
  second.result = { due: [], held: true }
  await work.tick(now + 5)
  assert.deepEqual(started, [])

  // Above the ceiling of the week no realm drains idle tasks.
  second.result = { due: [], idle: idleTask('B-1') }
  week(99)
  await work.tick(now + 6)
  assert.deepEqual(started, [])
})

test('an idle task starts once the usage probe reports a week used below pace', async () => {
  const now = Date.now()
  const limits = new Limits(new Store(':memory:'))
  const started: string[] = []
  const main = new FakeRunner('main', started)
  main.result = { due: [], idle: idleTask('A-1') }
  let probes = 0
  const work = new BackgroundWork({
    runners: () => [main],
    limits,
    config: testConfig(),
    workload: () => ({ background: 0, other: 0 }),
    // Claude Code reports the week only among the windows of a rate-limit event.
    probe: () => {
      probes += 1
      const resetsAt = Math.floor((now + 2 * 3_600_000) / 1000)
      limits.recordEvent(
        {
          rateLimitType: 'five_hour',
          unifiedWindows: {
            five_hour: { utilization: 0.1, resetsAt },
            seven_day: { utilization: 0.2, resetsAt },
          },
        },
        now,
      )
      return Promise.resolve()
    },
  })

  await work.tick(now)
  assert.equal(probes, 1)
  assert.deepEqual(started, ['main:A-1'])

  // The reading is fresh: the next tick decides without asking again.
  await work.tick(now + 1)
  assert.equal(probes, 1)
  assert.deepEqual(started, ['main:A-1', 'main:A-1'])
})

test('a reported run frees its session though a repeating task stays open', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  let listener: TurnListener | undefined
  const sessions = {
    onTurnEnd: (added: TurnListener) => {
      listener = added
    },
    takeReport: () => undefined,
    notify: () => Promise.resolve(),
  } as unknown as Sessions
  const api = {
    createComment: () => Promise.resolve(),
  } as unknown as LinearApi
  const projects = {} as unknown as Projects
  const tasks = new Tasks({ config, store, api, projects })
  const rescheduled: string[] = []
  tasks.saveMeta = (task, meta, state) => {
    rescheduled.push(`${meta.repeat ?? ''} ${state ?? ''}`)
    return Promise.resolve(task)
  }
  const runner = new TaskRunner({
    config,
    store,
    tasks,
    api,
    sessions,
    limits: new Limits(store),
    projects,
  })
  assert.equal(runner.realm, 'main')
  const task = store.upsertTask({
    realm: 'main',
    id: 'issue-1',
    identifier: 'A-1',
    title: 'Daily digest',
    url: 'https://linear.app/x/issue/A-1',
    description:
      '```assistant\nrun: scheduled\nat: 2026-12-10 09:00\nrepeat: 1d\n```',
    state_type: 'started',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-10T09:00:00.000Z',
  })
  const session = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    chatId: 5,
    threadId: 7,
    taskId: task.id,
  })
  store.updateSession(session.id, { last_turn: 'ok', turn_status: 'done' })
  const idle = {
    running: false,
    queued: false,
    awaitingApproval: false,
    deploying: false,
    busyChildren: [],
  }
  const card = () => {
    const row = store.getSession(session.id)
    assert.ok(row)
    return sessionCard(row, idle, tasks, 100, Date.now())
  }
  assert.match(
    card(),
    /repeats every 1d; the run of this session is not reported yet/,
  )

  const outcome: TurnOutcome = {
    ok: true,
    interrupted: false,
    text: 'Digest sent.',
    claudeUuid: null,
    durationMs: 1,
    inputs: [{ text: 'brief', origin: 'scheduler' }],
    neverStarted: false,
    historyNotice: false,
  }
  assert.ok(listener)
  await listener(session, outcome)
  assert.deepEqual(rescheduled, ['1d todo'], 'the task waits for its next run')
  assert.equal(store.getSession(session.id)?.task_run, 'done')
  assert.match(
    card(),
    /the run of this session is reported done, the task now waits for its next run and does not hold this session/,
  )
})

test('a quiet report of a task goes to the background in full', async () => {
  const config = testConfig()
  const store = new Store(':memory:')
  let listener: TurnListener | undefined
  const notices: { markdown: string; silent: boolean | undefined }[] = []
  const sessions = {
    onTurnEnd: (added: TurnListener) => {
      listener = added
    },
    takeReport: () => undefined,
    notify: (markdown: string, options: { silent?: boolean }) => {
      notices.push({ markdown, silent: options.silent })
      return Promise.resolve(true)
    },
  } as unknown as Sessions
  const api = {
    createComment: () => Promise.resolve(),
  } as unknown as LinearApi
  const projects = {} as unknown as Projects
  const tasks = new Tasks({ config, store, api, projects })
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
  assert.equal(runner.realm, 'main')
  const task = store.upsertTask({
    realm: 'main',
    id: 'issue-2',
    identifier: 'A-2',
    title: 'Weekly notes',
    url: 'https://linear.app/x/issue/A-2',
    description: '```assistant\nrun: now\n```',
    state_type: 'started',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-10T09:00:00.000Z',
  })
  const session = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    chatId: 5,
    threadId: 7,
    taskId: task.id,
  })
  const text = [
    'First line of the result, which goes on for a while to pass any short limit of a line.',
    ...Array.from(
      { length: 40 },
      (_, index) => `Detail ${String(index)} of the run.`,
    ),
  ].join('\n')
  assert.ok(listener)
  await listener(session, {
    ok: true,
    interrupted: false,
    text,
    claudeUuid: null,
    durationMs: 1,
    inputs: [{ text: 'brief', origin: 'scheduler' }],
    neverStarted: false,
    historyNotice: false,
  })
  assert.equal(notices.length, 1)
  assert.equal(notices[0]?.silent, true)
  assert.ok(notices[0].markdown.endsWith(`\n\n${text}`))
  assert.ok(!notices[0].markdown.includes('…'))
})
