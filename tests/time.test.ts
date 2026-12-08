import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  addPeriod,
  formatZoned,
  nextOccurrence,
  parsePeriod,
  zonedToEpoch,
} from '../src/time.ts'

const ZONE = 'Europe/Berlin'

test('wall-clock time converts to an instant in winter and in summer', () => {
  // Berlin is UTC+1 in winter and UTC+2 in summer.
  assert.equal(
    zonedToEpoch('2026-12-21 15:00', ZONE),
    Date.UTC(2026, 11, 21, 14, 0),
  )
  assert.equal(
    zonedToEpoch('2026-07-01 09:30', ZONE),
    Date.UTC(2026, 6, 1, 7, 30),
  )
})

test('a bare date means midnight in that time zone', () => {
  assert.equal(zonedToEpoch('2026-12-21', ZONE), Date.UTC(2026, 11, 20, 23, 0))
})

test('the ISO "T" separator is accepted and garbage is not', () => {
  assert.equal(
    zonedToEpoch('2026-12-21T15:00', ZONE),
    Date.UTC(2026, 11, 21, 14, 0),
  )
  assert.equal(zonedToEpoch('tomorrow', ZONE), undefined)
  assert.equal(zonedToEpoch('21.12.2026 15:00', ZONE), undefined)
})

test('an instant formats back to the same wall-clock text', () => {
  const instant = zonedToEpoch('2026-03-05 08:07', ZONE)
  assert.ok(instant !== undefined)
  assert.equal(formatZoned(instant, ZONE), '2026-03-05 08:07')
})

test('periods parse and reject nonsense', () => {
  assert.deepEqual(parsePeriod('12h'), { amount: 12, unit: 'h' })
  assert.deepEqual(parsePeriod('2W'), { amount: 2, unit: 'w' })
  assert.equal(parsePeriod('0d'), undefined)
  assert.equal(parsePeriod('weekly'), undefined)
})

test('a daily period keeps the wall-clock hour across the daylight-saving change', () => {
  // Clocks in Berlin go forward on 2026-03-29: 09:00 stays 09:00, the gap in UTC is 23 hours.
  const before = zonedToEpoch('2026-03-28 09:00', ZONE)
  assert.ok(before !== undefined)
  const after = addPeriod(before, { amount: 1, unit: 'd' }, ZONE)
  assert.equal(formatZoned(after, ZONE), '2026-03-29 09:00')
  assert.equal(after - before, 23 * 3_600_000)
})

test('a monthly period lands on the same day of the next month', () => {
  const start = zonedToEpoch('2026-12-15 10:00', ZONE)
  assert.ok(start !== undefined)
  assert.equal(
    formatZoned(addPeriod(start, { amount: 1, unit: 'm' }, ZONE), ZONE),
    '2027-01-15 10:00',
  )
})

test('the next occurrence skips everything that is already in the past', () => {
  const start = zonedToEpoch('2026-12-01 09:00', ZONE)
  const now = zonedToEpoch('2026-12-20 12:00', ZONE)
  assert.ok(start !== undefined && now !== undefined)
  const next = nextOccurrence(start, { amount: 1, unit: 'w' }, now, ZONE)
  assert.equal(formatZoned(next, ZONE), '2026-12-22 09:00')
})
