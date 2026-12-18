import assert from 'node:assert/strict'
import { test } from 'node:test'

import { joinAnswer, TurnAnswer } from '../src/sessions/live.ts'

const CLOSING = 'mcp__assistant__turn_status'

function run(blocks: string[]): string {
  const answer = new TurnAnswer()
  blocks.forEach((text, i) => {
    if (i > 0) answer.add({ type: 'tool_use', name: CLOSING })
    answer.add({ type: 'text', text })
  })
  return answer.value
}

test('an answer repeated after a closing tool is not doubled', () => {
  assert.equal(run(['The report.', 'The report.']), 'The report.')
  assert.equal(run(['The report.', '\nThe report.\n']), 'The report.')
})

test('a repeat that contains the first text wins, one inside it is dropped', () => {
  assert.equal(run(['Part.', 'Part. And more.']), 'Part. And more.')
  assert.equal(run(['Part one. Part two.', 'Part two.']), 'Part one. Part two.')
})

test('a closing line after a closing tool still joins the answer', () => {
  assert.equal(
    run(['The report.', 'Waiting for you.']),
    'The report.\n\nWaiting for you.',
  )
})

test('the draft text grows through a repeat without doubling', () => {
  assert.equal(joinAnswer('The report.', ''), 'The report.')
  assert.equal(joinAnswer('The report.', 'The'), 'The report.')
  assert.equal(joinAnswer('The report.', 'The report.'), 'The report.')
  assert.equal(joinAnswer('The report.', 'Done'), 'The report.\n\nDone')
})
