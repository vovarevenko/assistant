import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  decide,
  nextRun,
  parseTask,
  renderMeta,
  type TaskMeta,
  taskSummary,
  withMeta,
} from '../src/linear/meta.ts'
import { zonedToEpoch } from '../src/time.ts'

const ZONE = 'Europe/Berlin'
function at(local: string): number {
  const epoch = zonedToEpoch(local, ZONE)
  assert.ok(epoch !== undefined, `not a local time: ${local}`)
  return epoch
}
const open = { stateType: 'unstarted', dueDate: null, lastRunAt: null }

test('an issue without a settings block is a plain task that runs now', () => {
  const { meta, body } = parseTask('Update the dependencies of the blog.')
  assert.deepEqual(meta, { run: 'now', report: 'important' })
  assert.equal(body, 'Update the dependencies of the blog.')
})

test('the settings block is read and removed from the human text', () => {
  const description = [
    'Prepare lesson 5.',
    '',
    '```assistant',
    'run: idle',
    'project: english',
    'model: sonnet',
    'ultracode: yes',
    'reminder: yes',
    'lead: 2d',
    '```',
  ].join('\n')
  const { meta, body } = parseTask(description)
  assert.equal(body, 'Prepare lesson 5.')
  assert.deepEqual(meta, {
    run: 'idle',
    report: 'important',
    project: 'english',
    model: 'sonnet',
    ultracode: true,
    reminder: true,
    lead: '2d',
  })
})

test('unknown keys and invalid values are ignored instead of breaking the task', () => {
  const { meta } = parseTask(
    '```assistant\nrun: sometimes\nrepeat: weekly\ncolour: red\nat: 2026-12-21T15:00\n```',
  )
  assert.equal(meta.run, 'now')
  assert.equal(meta.repeat, undefined)
  assert.equal(meta.at, '2026-12-21 15:00')
})

test('rendering and parsing are inverse, and defaults produce no block', () => {
  const meta: TaskMeta = {
    run: 'scheduled',
    at: '2026-12-21 15:00',
    repeat: '1w',
    project: 'blog',
    reminder: true,
    report: 'silent',
  }
  assert.deepEqual(parseTask(withMeta('Task text', meta)), {
    meta,
    body: 'Task text',
  })
  assert.equal(renderMeta({ run: 'now', report: 'important' }), '')
  assert.equal(withMeta('Text', { run: 'now', report: 'important' }), 'Text')
})

test('a plain task runs once and then waits for the owner', () => {
  const meta = parseTask('').meta
  assert.deepEqual(decide(open, meta, at('2026-12-08 10:00'), ZONE), {
    action: 'run',
  })
  assert.deepEqual(
    decide(
      { ...open, lastRunAt: at('2026-12-08 09:00') },
      meta,
      at('2026-12-08 10:00'),
      ZONE,
    ),
    { action: 'none' },
  )
})

test('a scheduled task waits for its time and then runs', () => {
  const meta: TaskMeta = {
    run: 'scheduled',
    at: '2026-12-21 15:00',
    report: 'important',
  }
  assert.deepEqual(decide(open, meta, at('2026-12-21 14:59'), ZONE), {
    action: 'wait',
    until: at('2026-12-21 15:00'),
  })
  assert.deepEqual(decide(open, meta, at('2026-12-21 15:00'), ZONE), {
    action: 'run',
  })
})

test('a task that already ran for this occurrence does not run again', () => {
  const meta: TaskMeta = {
    run: 'scheduled',
    at: '2026-12-21 15:00',
    report: 'important',
  }
  assert.deepEqual(
    decide(
      { ...open, lastRunAt: at('2026-12-21 15:01') },
      meta,
      at('2026-12-21 16:00'),
      ZONE,
    ),
    { action: 'none' },
  )
  // A run from the previous occurrence does not count.
  assert.deepEqual(
    decide(
      { ...open, lastRunAt: at('2026-12-14 15:01') },
      meta,
      at('2026-12-21 16:00'),
      ZONE,
    ),
    { action: 'run' },
  )
})

test('closed and manual tasks are never run by the scheduler', () => {
  const now = at('2026-12-08 10:00')
  assert.deepEqual(
    decide({ ...open, stateType: 'completed' }, parseTask('').meta, now, ZONE),
    { action: 'none' },
  )
  assert.deepEqual(
    decide(open, { run: 'manual', report: 'important' }, now, ZONE),
    { action: 'none' },
  )
})

test('an idle task waits for spare capacity until its due date gets close', () => {
  const meta: TaskMeta = { run: 'idle', report: 'important' }
  const task = { ...open, dueDate: '2026-12-11' }
  assert.deepEqual(decide(task, meta, at('2026-12-08 10:00'), ZONE), {
    action: 'idle',
  })
  // The default lead is one day: from midnight of the day before, the task stops waiting.
  assert.deepEqual(decide(task, meta, at('2026-12-10 00:00'), ZONE), {
    action: 'run',
  })
  assert.deepEqual(
    decide(task, { ...meta, lead: '3d' }, at('2026-12-08 10:00'), ZONE),
    { action: 'run' },
  )
  assert.deepEqual(decide(open, meta, at('2026-12-08 10:00'), ZONE), {
    action: 'idle',
  })
})

test('the next run of a repeating task is counted from the planned time', () => {
  const meta: TaskMeta = {
    run: 'scheduled',
    at: '2026-12-07 09:00',
    repeat: '1w',
    report: 'important',
  }
  // The run happened late, on Wednesday: the schedule still says Monday.
  assert.equal(
    nextRun(meta, at('2026-12-09 18:00'), ZONE)?.at,
    '2026-12-14 09:00',
  )
})

test('a repeating task without a time becomes scheduled from now', () => {
  const next = nextRun(
    { run: 'now', repeat: '1d', report: 'important' },
    at('2026-12-08 10:00'),
    ZONE,
  )
  assert.ok(next)
  assert.equal(next.run, 'scheduled')
  assert.equal(next.at, '2026-12-09 10:00')
  assert.equal(
    nextRun({ run: 'now', report: 'important' }, at('2026-12-08 10:00'), ZONE),
    undefined,
  )
})

test('a repeating idle task stays idle', () => {
  const next = nextRun(
    { run: 'idle', at: '2026-12-01 00:00', repeat: '1m', report: 'important' },
    at('2026-12-08 10:00'),
    ZONE,
  )
  assert.ok(next)
  assert.equal(next.run, 'idle')
  assert.equal(next.at, '2027-01-01 00:00')
})

test('the summary of a task is the first paragraph of its text, short and plain', () => {
  const description = [
    '## Footer',
    '',
    'Fix the **footer** on [the site](https://example.com) and `check` it. Then more.',
    '',
    '```sh',
    'rm -rf nothing',
    '```',
    '',
    '```assistant',
    'run: now',
    '```',
  ].join('\n')
  assert.equal(
    taskSummary(description),
    'Fix the **footer** on the site and check it. Then more.',
  )
  assert.equal(
    taskSummary('```sh\nls\n```\n\nAfter the code.'),
    'After the code.',
  )
  assert.equal(taskSummary('```sh\nunclosed'), '')
  assert.equal(taskSummary(null), '')
})

const sentence = (word: string) => `${`${word} `.repeat(9)}${word}.`

test('the summary of a task is whole sentences: the first one always, the next ones while they fit', () => {
  const [a = '', b = '', c = '', d = ''] = [
    'Alpha',
    'Beta',
    'Gamma',
    'Delta',
  ].map(sentence)
  const text = [a, b, c, d].join(' ')
  // Four sentences of 59 characters: 200 holds three of them, 130 two.
  assert.equal(taskSummary(text, 200), `${a} ${b} ${c}`)
  assert.equal(taskSummary(text, 130), `${a} ${b}`)
  // The first sentence is never cut, however long.
  const long = `${'word '.repeat(100)}end. Short one.`
  assert.equal(taskSummary(long), `${'word '.repeat(100)}end.`)
  assert.equal(
    taskSummary('Одно. Два! Три? Четыре…'),
    'Одно. Два! Три? Четыре…',
  )
  for (const summary of [taskSummary(text, 10), taskSummary(long, 10)])
    assert.ok(!summary.includes('…'))
  // A stop inside a word or before a lower-case word does not end a sentence.
  assert.equal(
    taskSummary('Use e.g. the cache, v1.2 or т.е. кэш. Done.'),
    'Use e.g. the cache, v1.2 or т.е. кэш. Done.',
  )
})

test('the summary of a task marks file names as code, so Telegram does not make links of them', () => {
  assert.equal(
    taskSummary(
      'Update `services.md` and docs/backup.md, then **README.md**. See https://example.com/a.md for v1.2.3 (e.g. notes.txt).',
    ),
    'Update `services.md` and `docs/backup.md`, then **`README.md`**. See https://example.com/a.md for v1.2.3 (e.g. `notes.txt`).',
  )
})
