import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

import { DraftStream, toolStatus } from '../src/sessions/live.ts'

test('a draft is sent when its body changes and is not renewed while it stays the same', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  try {
    const bodies: string[] = []
    const stream = new DraftStream(body => {
      bodies.push(body)
      return Promise.resolve()
    })
    stream.start()
    // The empty draft is the "thinking" placeholder.
    assert.deepEqual(bodies, [''])

    stream.setText('waiting for CI')
    mock.timers.tick(1_500)
    assert.deepEqual(bodies, ['', 'waiting for CI'])

    // Past the 30 seconds after which Telegram drops a draft: nothing is resent.
    mock.timers.tick(120_000)
    assert.deepEqual(bodies, ['', 'waiting for CI'])

    stream.setStatus('Bash…')
    mock.timers.tick(1_500)
    assert.deepEqual(bodies, [
      '',
      'waiting for CI',
      'waiting for CI\n\n_Bash…_',
    ])

    stream.stop()
    stream.setText('more')
    mock.timers.tick(10_000)
    assert.equal(bodies.length, 3)
  } finally {
    mock.timers.reset()
  }
})

test('the status of a tool is plain words and carries no Markdown of the tool name', () => {
  assert.equal(toolStatus('Bash'), 'Bash…')
  assert.equal(toolStatus('mcp__calendar__list_events'), 'list events…')
  assert.equal(toolStatus('mcp__a__b-c*d'), 'b\\-c\\*d…')
  assert.equal(toolStatus(undefined), 'tool…')
  assert.doesNotMatch(toolStatus('mcp__assistant__reply_now'), /_/)
})
