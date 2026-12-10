import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseEnv } from 'node:util'

import { ENV_KEYS, parseConfig, REALM_KEYS, ROOT_DIR } from '../src/config.ts'
import { BASE_ENV, OTHER_REALM_ID, testConfigs } from './helpers.ts'

const example = readFileSync(join(ROOT_DIR, '.env.example'), 'utf8')
/** Variables named in the example, including the ones that are commented out. */
const documented = [...example.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)].flatMap(
  match => match[1] ?? [],
)

test('every variable in .env.example is one the gateway understands', () => {
  const unknown = documented.filter(name => !ENV_KEYS.includes(name))
  assert.deepEqual(unknown, [])
})

test('every variable the gateway understands is documented in .env.example', () => {
  // The path of the Claude Code binary is an escape hatch for debugging, not a setting.
  const undocumented = ENV_KEYS.filter(
    name =>
      !documented.includes(name) &&
      name !== 'CLAUDE_EXECUTABLE' &&
      name !== 'HOME_DIR' &&
      name !== 'INBOX_DIR',
  )
  assert.deepEqual(undocumented, [])
})

test('the example becomes a valid configuration once the required values are filled in', () => {
  const config = parseConfig({ ...parseEnv(example), ...BASE_ENV }, ROOT_DIR)
  assert.equal(config.assistant.model, 'opus')
  assert.equal(config.models.advisor, 'fable')
  assert.equal(config.sessions.ttlDays, 7)
  assert.equal(config.limits.backgroundPausePercent, 85)
  assert.equal(
    config.linear,
    undefined,
    'optional tools stay off until their credentials are filled in',
  )
})

test('the realm example has every realm field and only needs its account ids', () => {
  const env = parseEnv(
    readFileSync(join(ROOT_DIR, 'templates', 'realm.env.example'), 'utf8'),
  )
  assert.deepEqual(
    { ...env },
    Object.fromEntries(REALM_KEYS.map(name => [name, ''])),
  )

  const [, realm] = testConfigs([
    { ...env, TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) },
  ])
  assert.equal(realm?.telegram.primaryUserId, OTHER_REALM_ID)
})
