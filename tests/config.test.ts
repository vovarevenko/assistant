import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ConfigError, parseConfig } from '../src/config.ts'
import { enabledConnectors } from '../src/connectors.ts'
import { BASE_ENV, PRIMARY_ID, SECOND_ID } from './helpers.ts'

test('a minimal environment yields a configuration with defaults', () => {
  const config = parseConfig(BASE_ENV, '/repo')
  assert.equal(config.assistant.name, 'Marta')
  assert.deepEqual(config.assistant.aliases, ['Mart', 'Martie'])
  assert.equal(config.assistant.model, 'opus')
  assert.equal(config.assistant.effort, 'medium')
  assert.equal(config.limits.backgroundPausePercent, 85)
  assert.equal(config.sessions.ttlDays, 7)
  assert.equal(config.paths.data, '/repo/.data')
  assert.equal(config.paths.inbox, '/repo/.data/workspace/inbox')
  assert.equal(config.linear, undefined)
  assert.equal(config.executor.sandbox, true)
})

test('the first allowed Telegram id is the primary account', () => {
  const config = parseConfig(BASE_ENV, '/repo')
  assert.deepEqual(config.telegram.allowedUserIds, [PRIMARY_ID, SECOND_ID])
  assert.equal(config.telegram.primaryUserId, PRIMARY_ID)
})

test('missing required values are reported together', () => {
  assert.throws(
    () => parseConfig({ ASSISTANT_NAME: 'Marta' }, '/repo'),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /TELEGRAM_ALLOWED_USER_IDS/)
      assert.match(error.message, /TELEGRAM_BOT_TOKEN/)
      assert.match(error.message, /CLAUDE_CODE_OAUTH_TOKEN/)
      return true
    },
  )
})

test('an empty value counts as unset', () => {
  const config = parseConfig(
    { ...BASE_ENV, LINEAR_CLIENT_ID: '', SESSION_TTL_DAYS: '  ' },
    '/repo',
  )
  assert.equal(config.linear, undefined)
  assert.equal(config.sessions.ttlDays, 7)
})

test('non-numeric Telegram ids are rejected', () => {
  assert.throws(
    () =>
      parseConfig(
        { ...BASE_ENV, TELEGRAM_ALLOWED_USER_IDS: '123,@name' },
        '/repo',
      ),
    ConfigError,
  )
})

test('an unknown time zone is rejected', () => {
  assert.throws(
    () => parseConfig({ ...BASE_ENV, OWNER_TIMEZONE: 'Mars/Olympus' }, '/repo'),
    /OWNER_TIMEZONE/,
  )
})

test('Linear needs both the client id and the secret', () => {
  assert.throws(
    () => parseConfig({ ...BASE_ENV, LINEAR_CLIENT_ID: 'id' }, '/repo'),
    /LINEAR_CLIENT_SECRET/,
  )
  const config = parseConfig(
    { ...BASE_ENV, LINEAR_CLIENT_ID: 'id', LINEAR_CLIENT_SECRET: 'secret' },
    '/repo',
  )
  assert.ok(config.linear)
  assert.equal(config.linear.auth, 'oauth')
  assert.equal(config.linear.pollMinutes, 5)
})

test('connectors switch on only when their credentials are complete', () => {
  assert.throws(
    () =>
      parseConfig({ ...BASE_ENV, ICLOUD_USERNAME: 'me@example.com' }, '/repo'),
    /ICLOUD_APP_PASSWORD/,
  )
  const config = parseConfig(
    {
      ...BASE_ENV,
      ICLOUD_USERNAME: 'me@example.com',
      ICLOUD_APP_PASSWORD: 'pw',
      GITHUB_TOKEN: 'gh',
    },
    '/repo',
  )
  assert.deepEqual(config.connectors.icloud, {
    username: 'me@example.com',
    appPassword: 'pw',
    mailUsername: undefined,
  })
  assert.equal(config.connectors.githubToken, 'gh')
  assert.equal(config.connectors.cloudflareToken, undefined)
})

const connectorNames = (env: Record<string, string>) =>
  enabledConnectors(parseConfig({ ...BASE_ENV, ...env }, '/repo')).map(
    connector => connector.name,
  )

test('iCloud credentials switch on both the calendar and the mail', () => {
  assert.deepEqual(connectorNames({}), [])
  assert.deepEqual(
    connectorNames({
      ICLOUD_USERNAME: 'me@icloud.com',
      ICLOUD_APP_PASSWORD: 'pw',
    }),
    ['calendar', 'mail'],
  )
})

test('the mail login can differ from the Apple ID', () => {
  const config = parseConfig(
    {
      ...BASE_ENV,
      ICLOUD_USERNAME: 'me@example.com',
      ICLOUD_APP_PASSWORD: 'pw',
      ICLOUD_MAIL_USERNAME: 'me@icloud.com',
    },
    '/repo',
  )
  assert.ok(config.connectors.icloud)
  assert.equal(config.connectors.icloud.username, 'me@example.com')
  assert.equal(config.connectors.icloud.mailUsername, 'me@icloud.com')
})
