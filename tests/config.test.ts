import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    ['calendar', 'mail', 'subscriptions'],
  )
  assert.deepEqual(
    connectorNames({
      ICLOUD_CALENDAR_SUBSCRIPTIONS:
        'webcal://calendars.example.com/a.ics https://calendars.example.com/b.ics',
    }),
    ['subscriptions'],
  )
})

test('the calendar server starts from the folder of the instance, not from the session', () => {
  const config = parseConfig(
    {
      ...BASE_ENV,
      ICLOUD_USERNAME: 'me@icloud.com',
      ICLOUD_APP_PASSWORD: 'pw',
    },
    '/repo',
  )
  const calendar = enabledConnectors(config).find(
    connector => connector.name === 'calendar',
  )
  // npx runs a package of the same name from the folder it starts in, and an agent writes its home.
  assert.deepEqual(calendar?.server, {
    type: 'stdio',
    command: 'sh',
    args: ['-c', 'cd "$1" && exec npx -y caldav-mcp@2.5.1', 'sh', '/repo'],
    env: {
      CALDAV_BASE_URL: 'https://caldav.icloud.com',
      CALDAV_USERNAME: 'me@icloud.com',
      CALDAV_PASSWORD: 'pw',
    },
  })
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

test('the inbox is named as the folder itself, not as a link to it', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-inbox-'))
  mkdirSync(join(root, 'workspace', 'inbox'), { recursive: true })
  symlinkSync(join(root, 'workspace', 'inbox'), join(root, 'inbox'))
  const env = { ...BASE_ENV, WORKSPACE_DIR: join(root, 'workspace') }
  assert.throws(
    () => parseConfig({ ...env, INBOX_DIR: join(root, 'inbox') }, '/repo'),
    (error: unknown) =>
      error instanceof ConfigError && error.message.includes('symbolic link'),
  )
  const config = parseConfig(
    { ...env, INBOX_DIR: join(root, 'workspace', 'inbox') },
    '/repo',
  )
  assert.equal(config.paths.inbox, join(root, 'workspace', 'inbox'))
  // The gateway writes attachments only into an inbox that lies where agents write anyway.
  assert.throws(
    () => parseConfig({ ...env, INBOX_DIR: join(root, 'apart') }, '/repo'),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.message.includes('neither in the workspace nor in the home'),
  )
})
