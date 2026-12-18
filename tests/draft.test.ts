import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

import { Limits } from '../src/limits.ts'
import { DraftStream, LiveSession } from '../src/sessions/live.ts'
import { Store } from '../src/store.ts'
import { FakeTransport } from './helpers.ts'

test('a draft is sent when its body changes and is not renewed while it stays the same', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  try {
    const bodies: string[] = []
    const stream = new DraftStream(body => {
      bodies.push(body)
      return Promise.resolve()
    })
    stream.start()
    // No draft before the first text: the typing indicator covers the wait.
    assert.deepEqual(bodies, [])

    stream.setText('waiting for CI')
    mock.timers.tick(1_500)
    assert.deepEqual(bodies, ['waiting for CI'])

    // Past the 30 seconds after which Telegram drops a draft: nothing is resent.
    mock.timers.tick(120_000)
    assert.deepEqual(bodies, ['waiting for CI'])

    stream.setText('waiting for CI, more')
    mock.timers.tick(1_500)
    assert.deepEqual(bodies, ['waiting for CI', 'waiting for CI, more'])

    stream.stop()
    stream.setText('later')
    mock.timers.tick(10_000)
    assert.equal(bodies.length, 2)
  } finally {
    mock.timers.reset()
  }
})

test('"typing…" pauses while the turn waits for the owner', () => {
  mock.timers.enable({ apis: ['setInterval'] })
  let waits = false
  let shown = 0
  const transport = new FakeTransport()
  transport.typing = () => {
    shown += 1
    return Promise.resolve()
  }
  const live = new LiveSession({
    sessionId: 's',
    options: {},
    transport,
    limits: new Limits(new Store(':memory:')),
    keepAliveMs: 60_000,
    draftId: 1,
    target: () => ({ chatId: 1, threadId: 2 }),
    waitsForOwner: () => waits,
    historyNotice: () => undefined,
    onClaudeSession: () => undefined,
    onTurnEnd: () => Promise.resolve(),
    onClosed: () => undefined,
  })
  const typing = live as unknown as {
    startTyping: (target: { chatId: number }) => void
    stopTyping: () => void
  }
  try {
    typing.startTyping({ chatId: 1 })
    assert.equal(shown, 1)
    waits = true
    mock.timers.tick(12_000)
    assert.equal(shown, 1, 'no "typing…" under a confirmation button')
    waits = false
    mock.timers.tick(4_000)
    assert.equal(shown, 2)
  } finally {
    typing.stopTyping()
    mock.timers.reset()
  }
})
