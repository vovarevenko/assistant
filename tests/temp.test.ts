import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { sweepTemp } from '../src/temp.ts'
import { testConfig } from './helpers.ts'

const DAY_S = 86_400

function age(path: string, days: number): void {
  const when = Date.now() / 1000 - days * DAY_S
  utimesSync(path, when, when)
}

test('the sweep removes old entries of claude-<uid> and keeps the rest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-temp-'))
  const config = testConfig()
  config.paths.temp = {
    assistant: join(root, 'assistant-main'),
    executor: join(root, 'executor-main'),
  }
  const claude = join(config.paths.temp.assistant, 'claude-1000')
  const old = join(claude, 'assistant-test-old')
  const fresh = join(claude, 'npmcache')
  const settings = join(claude, 'claude-settings-1.json')
  const sockets = join(config.paths.temp.assistant, 'cc-socks')
  for (const dir of [old, fresh, sockets, config.paths.temp.executor])
    mkdirSync(dir, { recursive: true })
  writeFileSync(join(old, 'file'), 'x')
  writeFileSync(settings, '{}')
  writeFileSync(join(sockets, 'old.sock'), '')
  // A read-only folder, as module caches leave.
  const readonly = join(claude, 'go-mod')
  mkdirSync(join(readonly, 'cache'), { recursive: true })
  writeFileSync(join(readonly, 'cache', 'file'), 'x')
  for (const path of [old, settings, readonly, join(sockets, 'old.sock')])
    age(path, 3)
  await sweepTemp([config])
  assert.equal(existsSync(old), false)
  assert.equal(existsSync(readonly), false)
  assert.equal(existsSync(fresh), true)
  assert.equal(existsSync(settings), true)
  assert.equal(existsSync(join(sockets, 'old.sock')), true)
})

test('a realm whose temporary folders are not made yet is skipped without an error', async () => {
  const config = testConfig()
  config.paths.temp = {
    assistant: join(tmpdir(), 'assistant-temp-missing', 'a'),
    executor: join(tmpdir(), 'assistant-temp-missing', 'e'),
  }
  await sweepTemp([config])
  await sweepTemp([testConfig()])
})
