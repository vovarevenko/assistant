import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  canRunBackground,
  Limits,
  type LimitsSnapshot,
  needsUsageProbe,
  shouldDrainIdle,
} from '../src/limits.ts'
import { Store } from '../src/store.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 8, 12, 0)
const policy = {
  backgroundPausePercent: 85,
  idleCeilingPercent: 95,
  idlePaceMarginPercent: 10,
  idleFinalHours: 24,
}

const window = (
  utilization: number,
  resetInHours: number | null,
  ageMinutes = 5,
) => ({
  utilization,
  resetsAt: resetInHours === null ? undefined : NOW + resetInHours * HOUR,
  observedAt: NOW - ageMinutes * 60_000,
})

test('background work runs while the 5-hour window is below the pause threshold', () => {
  assert.equal(canRunBackground({ fiveHour: window(84, 2) }, policy, NOW), true)
  assert.equal(
    canRunBackground({ fiveHour: window(85, 2) }, policy, NOW),
    false,
  )
})

test('unknown usage does not block background work', () => {
  assert.equal(canRunBackground({}, policy, NOW), true)
})

test('a window that has reset since the reading counts as empty', () => {
  const snapshot: LimitsSnapshot = {
    fiveHour: {
      utilization: 99,
      resetsAt: NOW - HOUR,
      observedAt: NOW - 3 * HOUR,
    },
  }
  assert.equal(canRunBackground(snapshot, policy, NOW), true)
})

test('an exhausted week blocks background work', () => {
  assert.equal(
    canRunBackground(
      { fiveHour: window(10, 2), sevenDay: window(100, 40) },
      policy,
      NOW,
    ),
    false,
  )
})

test('idle work never starts without a fresh weekly reading', () => {
  assert.equal(shouldDrainIdle({}, policy, NOW), false)
  assert.equal(
    shouldDrainIdle({ sevenDay: window(10, 100, 7 * 60) }, policy, NOW),
    false,
  )
  assert.equal(
    shouldDrainIdle({ sevenDay: window(10, null) }, policy, NOW),
    false,
  )
})

test('idle work starts when the week is used slower than an even pace', () => {
  // Half of the week is gone (84 of 168 hours left): the even pace is 50%.
  assert.equal(shouldDrainIdle({ sevenDay: window(39, 84) }, policy, NOW), true)
  assert.equal(
    shouldDrainIdle({ sevenDay: window(45, 84) }, policy, NOW),
    false,
  )
})

test('in the final hours idle work runs up to the ceiling', () => {
  assert.equal(shouldDrainIdle({ sevenDay: window(90, 20) }, policy, NOW), true)
  assert.equal(
    shouldDrainIdle({ sevenDay: window(95, 20) }, policy, NOW),
    false,
  )
})

test('idle work respects the 5-hour pause as well', () => {
  assert.equal(
    shouldDrainIdle(
      { fiveHour: window(90, 2), sevenDay: window(10, 20) },
      policy,
      NOW,
    ),
    false,
  )
})

test('a probe is needed when the weekly reading is missing or older than an hour', () => {
  assert.equal(needsUsageProbe({}, NOW), true)
  assert.equal(needsUsageProbe({ sevenDay: window(10, 50, 90) }, NOW), true)
  assert.equal(needsUsageProbe({ sevenDay: window(10, 50, 10) }, NOW), false)
})

test('rate-limit events are normalised to percentages and milliseconds', () => {
  const limits = new Limits(new Store(':memory:'))
  limits.recordEvent(
    {
      rateLimitType: 'five_hour',
      utilization: 0.42,
      resetsAt: Math.floor((NOW + 2 * HOUR) / 1000),
    },
    NOW,
  )
  limits.recordEvent({ rateLimitType: 'seven_day_opus', utilization: 0.9 }, NOW)
  assert.deepEqual(limits.current(), {
    fiveHour: { utilization: 42, resetsAt: NOW + 2 * HOUR, observedAt: NOW },
  })
})

test('usage readings are stored and survive a restart', () => {
  const store = new Store(':memory:')
  new Limits(store).recordUsage(
    {
      five_hour: { utilization: 12, resets_at: '2026-12-08T15:00:00Z' },
      seven_day: { utilization: null, resets_at: null },
    },
    NOW,
  )
  assert.deepEqual(new Limits(store).current(), {
    fiveHour: {
      utilization: 12,
      resetsAt: Date.UTC(2026, 11, 8, 15, 0),
      observedAt: NOW,
    },
  })
})
