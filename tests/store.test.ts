import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { readSessions, Store } from '../src/store.ts'

const CHAT = 111_000_111
const DAY = 86_400_000

function task(id: string, identifier: string) {
  return {
    id,
    identifier,
    title: `Task ${identifier}`,
    url: `https://linear.app/x/issue/${identifier}`,
    description: '',
    state_type: 'unstarted',
    team_id: 'team',
    due_date: null,
    linear_project_id: null,
    updated_at: '2026-12-08T10:00:00.000Z',
  }
}

test('a session is found by its thread', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    chatId: CHAT,
    threadId: 7,
    title: 'First',
  })
  assert.equal(store.findSessionByThread(CHAT, 7)?.id, session.id)
  assert.equal(store.findSessionByThread(CHAT, 8), undefined)
  assert.equal(store.findSessionByThread(CHAT + 1, 7), undefined)
})

test('updates touch only the given fields, and null clears a value', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w/blog',
    project: 'blog',
    claudeSessionId: 'abc',
  })
  store.updateSession(session.id, {
    title: 'blog · fix',
    claude_session_id: null,
  })
  const updated = store.getSession(session.id)
  assert.ok(updated)
  assert.equal(updated.title, 'blog · fix')
  assert.equal(updated.claude_session_id, null)
  assert.equal(updated.project, 'blog')
})

test('a deleted session disappears together with its message bindings', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    chatId: CHAT,
    threadId: 7,
  })
  store.bindMessage({
    chat_id: CHAT,
    message_id: 50,
    session_id: session.id,
    role: 'assistant',
    claude_uuid: 'u-1',
  })
  assert.equal(store.findMessage(CHAT, 50)?.claude_uuid, 'u-1')
  store.deleteSession(session.id)
  assert.equal(store.getSession(session.id), undefined)
  assert.equal(store.findSessionByThread(CHAT, 7), undefined)
  assert.equal(store.findMessage(CHAT, 50), undefined)
  assert.deepEqual(store.listSessions(), [])
})

test('only idle, unpinned sessions older than the cutoff expire', () => {
  const store = new Store(':memory:')
  const now = Date.UTC(2026, 11, 20)
  const old = store.createSession(
    { kind: 'assistant', cwd: '/home', title: 'old' },
    now - 8 * DAY,
  )
  store.createSession(
    { kind: 'assistant', cwd: '/home', title: 'recent' },
    now - 2 * DAY,
  )
  store.createSession(
    {
      kind: 'executor',
      cwd: '/w/blog',
      project: 'blog',
      pinned: true,
      title: 'pinned',
    },
    now - 30 * DAY,
  )
  const running = store.createSession(
    { kind: 'assistant', cwd: '/home', title: 'running' },
    now - 9 * DAY,
  )
  store.updateSession(running.id, { status: 'running' })
  assert.deepEqual(
    store.expiredSessions(now - 7 * DAY).map(session => session.id),
    [old.id],
  )
})

test('a turn running at a restart of the gateway is recorded as interrupted', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'assistant-store-')), 'state.db')
  const before = new Store(path)
  const session = before.createSession({ kind: 'assistant', cwd: '/home' })
  const quiet = before.createSession({ kind: 'assistant', cwd: '/home' })
  before.updateSession(session.id, {
    status: 'running',
    last_turn: 'ok',
    turn_status: 'waiting',
    turn_note: 'the executor',
    last_text: 'Started the executor.',
    last_request: 'Deploy the assistant',
  })
  before.updateSession(quiet.id, { last_turn: 'ok', turn_status: 'done' })
  before.upsertTask(task('1', 'A-1'))
  before.markTaskRunning('1', true)
  before.close()

  const after = new Store(path)
  assert.equal(
    after.getSession(session.id)?.status,
    'running',
    'opening the file beside a running gateway changes nothing',
  )
  after.recoverFromRestart()
  const cut = after.getSession(session.id)
  assert.equal(cut?.status, 'idle')
  assert.equal(cut.last_turn, 'interrupted')
  assert.equal(cut.turn_status, '', 'the outcome of a cut turn is unknown')
  assert.equal(cut.turn_note, '')
  assert.equal(cut.last_request, 'Deploy the assistant')
  assert.equal(cut.last_text, 'Started the executor.')
  const untouched = after.getSession(quiet.id)
  assert.equal(untouched?.last_turn, 'ok')
  assert.equal(untouched.turn_status, 'done')
  assert.equal(after.getTask('1')?.running, 0)
  after.close()
})

test('renaming a project repoints its sessions and drops their transcripts', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'executor',
    cwd: '/w/tmp-idea',
    project: 'tmp-idea',
    claudeSessionId: 'abc',
  })
  // A project of another realm may carry the same slug.
  const namesake = store.createSession({
    kind: 'executor',
    realm: '2',
    cwd: '/r/tmp-idea',
    project: 'tmp-idea',
    claudeSessionId: 'def',
  })
  store.renameProject('main', 'tmp-idea', 'shop', '/w/shop')
  const renamed = store.getSession(session.id)
  assert.ok(renamed)
  assert.equal(renamed.project, 'shop')
  assert.equal(renamed.cwd, '/w/shop')
  assert.equal(renamed.claude_session_id, null)
  assert.equal(store.getSession(namesake.id)?.cwd, '/r/tmp-idea')
})

test('a session belongs to one realm, the main one unless another is named', () => {
  const store = new Store(':memory:')
  const main = store.createSession({ kind: 'assistant', cwd: '/home' })
  const other = store.createSession({
    kind: 'assistant',
    realm: '2',
    cwd: '/realms/2/home',
  })
  assert.equal(main.realm, 'main')
  assert.deepEqual(
    store.listSessions('2').map(session => session.id),
    [other.id],
  )
  assert.equal(store.listSessions().length, 2)
})

test('a detached session leaves its chat and loses its message bindings', () => {
  const store = new Store(':memory:')
  const session = store.createSession({
    kind: 'assistant',
    cwd: '/home',
    chatId: 5,
    threadId: 7,
  })
  store.bindMessage({
    chat_id: 5,
    message_id: 1,
    session_id: session.id,
    role: 'assistant',
    claude_uuid: null,
  })
  store.detachSession(session.id)
  assert.equal(store.findSessionByThread(5, 7), undefined)
  assert.equal(store.findMessage(5, 1), undefined)
  assert.equal(store.getSession(session.id)?.chat_id, null)
})

test('the task cache keeps run history across syncs and drops tasks that are gone', () => {
  const store = new Store(':memory:')
  store.upsertTask(task('1', 'A-1'))
  store.upsertTask(task('2', 'A-2'))
  store.markTaskRun('1', 'done', 1_000)
  store.upsertTask({ ...task('1', 'A-1'), title: 'Renamed' })
  assert.equal(store.getTask('1')?.title, 'Renamed')
  assert.equal(store.getTask('1')?.last_run_at, 1_000)
  assert.equal(store.getTask('1')?.last_outcome, 'done')

  store.markTaskRunning('2', true)
  store.retainTasks(['1'])
  assert.ok(
    store.getTask('2'),
    'a running task is kept even if Linear no longer lists it',
  )
  store.markTaskRunning('2', false)
  store.retainTasks(['1'])
  assert.equal(store.getTask('2'), undefined)
})

test('key-value entries round-trip as JSON', () => {
  const store = new Store(':memory:')
  assert.equal(store.kvGet('missing'), undefined)
  store.kvSet('fork:1', { resume: 'abc', at: 'uuid' })
  assert.deepEqual(store.kvGet('fork:1'), { resume: 'abc', at: 'uuid' })
  store.kvDelete('fork:1')
  assert.equal(store.kvGet('fork:1'), undefined)
})

test('alerts about one unknown sender are rate-limited and count what was swallowed', () => {
  const store = new Store(':memory:')
  const quiet = 10 * 60_000
  assert.equal(store.noteUnknownSender(999, quiet, 0), 0)
  assert.equal(store.noteUnknownSender(999, quiet, 60_000), undefined)
  assert.equal(store.noteUnknownSender(999, quiet, 120_000), undefined)
  assert.equal(store.noteUnknownSender(999, quiet, quiet + 1), 2)
  assert.equal(store.noteUnknownSender(1000, quiet, 60_000), 0)
})

test('a session keeps its last answer and how its last turn ended', () => {
  const store = new Store(':memory:')
  const session = store.createSession({ kind: 'assistant', cwd: '/home' })
  assert.equal(session.last_text, '')
  assert.equal(session.last_turn, '')
  store.updateSession(session.id, {
    last_text: 'Done. Deploy now?',
    last_turn: 'ok',
  })
  const updated = store.getSession(session.id)
  assert.ok(updated)
  assert.equal(updated.last_text, 'Done. Deploy now?')
  assert.equal(updated.last_turn, 'ok')
})

test('sessions are read without writing, from a database of before realms too', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'assistant-store-')), 'state.db')
  const store = new Store(path)
  const running = store.createSession({ kind: 'assistant', cwd: '/home' })
  store.updateSession(running.id, { status: 'running' })
  store.createSession({ kind: 'assistant', cwd: '/home', realm: '2' })
  assert.deepEqual(
    readSessions(path, 'main').map(session => [session.id, session.status]),
    [[running.id, 'running']],
  )
  assert.equal(store.getSession(running.id)?.status, 'running')
  store.close()

  const old = join(mkdtempSync(join(tmpdir(), 'assistant-store-')), 'state.db')
  const db = new DatabaseSync(old)
  db.exec(
    `CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, last_activity_at INTEGER);
     INSERT INTO sessions VALUES ('a', 'idle', 1), ('b', 'deleted', 2);`,
  )
  db.close()
  assert.deepEqual(
    readSessions(old, 'main').map(session => session.id),
    ['a'],
  )
  assert.deepEqual(readSessions(old, '2'), [])
})
