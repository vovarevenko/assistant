import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { describeCommits } from '../src/agent/changelog.ts'
import {
  announcedKey,
  announceRestart,
  changelogItems,
  type ChangelogWriter,
  type Commit,
  commitsBetween,
  fallbackItems,
  headRevision,
  type RestartAnnouncement,
} from '../src/announce.ts'
import { Limits } from '../src/limits.ts'
import { Sessions } from '../src/sessions/service.ts'
import { Store } from '../src/store.ts'
import type { ChatTarget, SendOptions } from '../src/transport.ts'
import {
  FakeTransport,
  OTHER_REALM_ID,
  PRIMARY_ID,
  testConfigs,
  testRealms,
} from './helpers.ts'

const OLD = 'a'.repeat(40)
const MID = 'b'.repeat(40)
const NEW = 'c'.repeat(40)

const commit = (subject: string, body = ''): Commit => ({
  hash: subject,
  subject,
  body,
  files: [],
})

const COMMITS = [
  commit('feat(summary): list the schedule by whole days'),
  commit('test: cover the schedule'),
  commit('fix(summary): treat a task about `/status` as a summary task'),
]

/** Two realms, each with its background thread, as the gateway has them after a start. */
async function setup() {
  const configs = testConfigs([
    { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) },
  ])
  const realms = testRealms(configs)
  await Promise.all(realms.all.map(realm => realm.home.ensure()))
  const store = new Store(':memory:')
  const transport = new FakeTransport()
  const sessions = new Sessions({
    config: configs[0],
    store,
    transport,
    limits: new Limits(store),
    realms,
  })
  const accounts = realms.all.map(realm => ({
    key: realm.key,
    chatId: realm.config.telegram.primaryUserId,
  }))
  const announce = (
    overrides: Partial<RestartAnnouncement> = {},
  ): Promise<void> =>
    announceRestart({
      realms: accounts,
      store,
      notify: (markdown, options) => sessions.notify(markdown, options),
      current: NEW,
      commits: () => Promise.resolve(COMMITS),
      changelog: () =>
        Promise.resolve([
          'Расписание в сводке идёт целыми днями.',
          'Задача про `/status` считается сводкой.',
        ]),
      wait: () => Promise.resolve(),
      ...overrides,
    })
  /** What each account got, in its background thread. */
  const received = (chatId: number): string[] =>
    transport.sent
      .filter(sent => sent.target.chatId === chatId)
      .map(sent => sent.markdown)
  return { store, transport, sessions, announce, received }
}

test('every realm hears in its background thread what changed since the version it heard of last', async () => {
  const { store, transport, announce, received } = await setup()
  store.kvSet(announcedKey('main'), OLD)
  store.kvSet(announcedKey('2'), MID)
  const ranges: string[] = []
  await announce({
    commits: (since, until) => {
      ranges.push(`${since.slice(0, 1)}..${until.slice(0, 1)}`)
      return Promise.resolve(COMMITS)
    },
  })

  assert.deepEqual(ranges.toSorted(), ['a..c', 'b..c'], 'one range per realm')
  for (const [chatId, since] of [
    [PRIMARY_ID, 'aaaaaaa'],
    [OTHER_REALM_ID, 'bbbbbbb'],
  ] as const)
    assert.deepEqual(received(chatId), [
      [
        `Обновление применено: \`${since}\` → \`ccccccc\`:`,
        '1. Расписание в сводке идёт целыми днями.',
        '2. Задача про `/status` считается сводкой.',
      ].join('\n'),
    ])
  assert.ok(
    transport.sent.every(sent => typeof sent.target.threadId === 'number'),
    'into a thread',
  )
  assert.deepEqual(
    transport.createdAssistant,
    ['Фон', 'Фон'],
    'the background thread of each realm',
  )
  assert.ok(transport.sent.every(sent => sent.options?.silent === true))
  assert.equal(store.kvGet(announcedKey('main')), NEW)
  assert.equal(store.kvGet(announcedKey('2')), NEW)
})

test('a version a realm has heard of is not announced again: the next start says it restarted', async () => {
  const { store, announce, received } = await setup()
  store.kvSet(announcedKey('main'), OLD)
  await announce()
  await announce({ updatedFrom: OLD })
  const [, again] = received(PRIMARY_ID)
  assert.equal(again, 'Шлюз перезапущен, версия `ccccccc`.')
  assert.deepEqual(
    received(OTHER_REALM_ID),
    [
      'Шлюз перезапущен, версия `ccccccc`.',
      'Шлюз перезапущен, версия `ccccccc`.',
    ],
    'a realm without a known version starts from this one when no update is known',
  )
})

test('a realm without a known version hears of the update the start follows', async () => {
  const { announce, received } = await setup()
  await announce({ updatedFrom: MID })
  assert.match(
    received(OTHER_REALM_ID)[0] ?? '',
    /^Обновление применено: `bbbbbbb` → `ccccccc`:\n1\. /u,
  )
})

test('a notice that does not get through is tried again and, lost, is covered by the next start', async () => {
  const { store, transport, announce, received } = await setup()
  store.kvSet(announcedKey('main'), OLD)
  store.kvSet(announcedKey('2'), OLD)
  const send = transport.send.bind(transport)
  let refused = 0
  transport.send = (
    target: ChatTarget,
    markdown: string,
    options?: SendOptions,
  ) => {
    if (target.chatId !== OTHER_REALM_ID) return send(target, markdown, options)
    refused += 1
    return Promise.reject(new Error('Network request failed'))
  }
  await announce()
  assert.equal(refused, 3, 'three attempts')
  assert.equal(
    received(PRIMARY_ID).length,
    1,
    'the other realm still hears of it',
  )
  assert.equal(store.kvGet(announcedKey('main')), NEW)
  assert.equal(store.kvGet(announcedKey('2')), OLD, 'kept until delivered')

  transport.send = send
  await announce()
  assert.match(
    received(OTHER_REALM_ID)[0] ?? '',
    /^Обновление применено: `aaaaaaa` → `ccccccc`:/u,
  )
  assert.equal(store.kvGet(announcedKey('2')), NEW)
})

test('without a changelog from the model the notice lists the subjects of the commits that reach the owner', async () => {
  const writers: ChangelogWriter[] = [
    () => Promise.resolve(undefined),
    () => Promise.reject(new Error('limit reached')),
  ]
  await Promise.all(
    writers.map(async changelog => {
      const { store, announce, received } = await setup()
      store.kvSet(announcedKey('main'), OLD)
      await announce({ changelog })
      assert.equal(
        received(PRIMARY_ID)[0],
        [
          'Обновление применено: `aaaaaaa` → `ccccccc`:',
          '1. feat(summary): list the schedule by whole days',
          '2. fix(summary): treat a task about `/status` as a summary task',
        ].join('\n'),
      )
    }),
  )
})

test('the header alone when nothing reaches the owner or the commits cannot be listed', async () => {
  const cases: Partial<RestartAnnouncement>[] = [
    { changelog: () => Promise.resolve([]) },
    { commits: () => Promise.resolve(undefined) },
    { commits: () => Promise.reject(new Error('not a repository')) },
  ]
  await Promise.all(
    cases.map(async overrides => {
      const { store, announce, received } = await setup()
      store.kvSet(announcedKey('main'), OLD)
      await announce(overrides)
      assert.deepEqual(received(PRIMARY_ID), [
        'Обновление применено: `aaaaaaa` → `ccccccc`.',
      ])
      assert.equal(store.kvGet(announcedKey('main')), NEW)
    }),
  )
})

test('a rollback is told to every realm aloud', async () => {
  const { store, transport, announce, received } = await setup()
  store.kvSet(announcedKey('main'), NEW)
  store.kvSet(announcedKey('2'), NEW)
  await announce({ rolledBack: { failed: MID, restored: NEW } })
  for (const chatId of [PRIMARY_ID, OTHER_REALM_ID])
    assert.deepEqual(received(chatId), [
      '⚠️ Новая версия `bbbbbbb` не запустилась, шлюз вернулся на `ccccccc`.',
    ])
  assert.ok(transport.sent.every(sent => sent.options?.silent === false))
})

test('a database from before starts every realm it has sessions of from fc96a30, a new one none', () => {
  const fresh = new Store(':memory:')
  assert.deepEqual(fresh.kvKeys('announced:'), [])
  fresh.close()

  const path = join(mkdtempSync(join(tmpdir(), 'announce-')), 'assistant.db')
  const store = new Store(path)
  store.createSession({ kind: 'assistant', cwd: '/home', realm: 'main' })
  store.createSession({ kind: 'assistant', cwd: '/home', realm: '2' })
  store.close()
  const db = new DatabaseSync(path)
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
    user_version: number
  }
  db.exec(`PRAGMA user_version = ${String(version - 1)}`)
  db.close()

  const migrated = new Store(path)
  const since = 'fc96a30e092005a2e8f6e66dc1845440834f9256'
  assert.equal(migrated.kvGet(announcedKey('main')), since)
  assert.equal(migrated.kvGet(announcedKey('2')), since)
  migrated.close()
})

test('the commits between two revisions, newest first, and none when the first is not behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'announce-git-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  const revisions: string[] = []
  for (const [file, message] of [
    ['a.txt', 'chore: start'],
    ['b.txt', 'feat(x): add b\n\nWhy b matters.'],
    ['c.txt', 'fix(y): mend c'],
  ] as const) {
    writeFileSync(join(dir, file), file)
    git('add', file)
    git('commit', '--quiet', '-m', message)
    revisions.push(git('rev-parse', 'HEAD'))
  }
  const [first = '', , last = ''] = revisions
  assert.equal(await headRevision(dir), last)
  const commits = await commitsBetween(dir, first, last)
  assert.deepEqual(
    commits?.map(({ subject, body, files }) => ({ subject, body, files })),
    [
      { subject: 'fix(y): mend c', body: '', files: ['c.txt'] },
      { subject: 'feat(x): add b', body: 'Why b matters.', files: ['b.txt'] },
    ],
  )
  assert.equal(await commitsBetween(dir, last, first), undefined)
  assert.equal(await commitsBetween(dir, 'f'.repeat(40), last), undefined)
})

test('the answer of the model becomes the items, numbers and bullets taken off', () => {
  assert.deepEqual(
    changelogItems('1. Первое.\n- Второе.\n\n* Третье.\nЧетвёртое.'),
    ['Первое.', 'Второе.', 'Третье.', 'Четвёртое.'],
  )
  assert.deepEqual(changelogItems(' NONE \n'), [])
})

test('the fallback leaves out commits that never reach the owner, and cuts a long list', () => {
  assert.deepEqual(fallbackItems(COMMITS).items, [
    'feat(summary): list the schedule by whole days',
    'fix(summary): treat a task about `/status` as a summary task',
  ])
  assert.deepEqual(
    fallbackItems([commit('test: a'), commit('ci: b')]).items,
    ['test: a', 'ci: b'],
    'all of them when none is for the owner',
  )
  const many = Array.from({ length: 25 }, (_, index) =>
    commit(`feat: change ${String(index)}`),
  )
  assert.deepEqual(
    {
      length: fallbackItems(many).items.length,
      more: fallbackItems(many).more,
    },
    { length: 20, more: 5 },
  )
})

test('the model reads the subjects, the bodies and the files of the commits', () => {
  const text = describeCommits([
    { hash: 'h', subject: 'feat: x', body: 'Why.', files: ['src/x.ts'] },
  ])
  assert.match(text, /## feat: x\n\nWhy\.\n\nFiles: src\/x\.ts/u)
})
