import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import {
  classifyAssistantCall,
  classifyExecutorCall,
} from '../src/agent/permissions.ts'
import { closedPaths } from '../src/agent/settings.ts'
import {
  boxArguments,
  browserFolders,
  browserServers,
  CHROMIUM,
  LIGHTPANDA,
  toolPaths,
} from '../src/browser/servers.ts'
import {
  ConfigError,
  parseConfig,
  parseConfigs,
  REALM_KEYS,
} from '../src/config.ts'
import { enabledConnectors } from '../src/connectors.ts'
import { BASE_ENV } from './helpers.ts'

const VAULT_ENV = {
  BW_CLIENTID: 'user.test-client',
  BW_CLIENTSECRET: 'test-client-secret',
  BW_PASSWORD: 'test-master-password',
}

/** A repository root whose `.tools/` holds stand-ins of every program. */
function rootWithTools(): string {
  const root = mkdtempSync(join(tmpdir(), 'assistant-tools-'))
  const config = parseConfig({ ...BASE_ENV, DATA_DIR: '/data' }, root)
  const paths = toolPaths(config)
  for (const dir of [
    join(paths.playwright, 'node_modules', '@playwright', 'mcp'),
    paths.browsers,
  ])
    mkdirSync(dir, { recursive: true })
  for (const file of [paths.lightpanda, paths.bitwarden]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
  }
  return root
}

const ROOT = rootWithTools()

const configWith = (env: Record<string, string> = {}) =>
  parseConfig({ ...BASE_ENV, BROWSERS: 'on', DATA_DIR: '/data', ...env }, ROOT)

/** Everything a server is started with, as one text. */
const commandText = (server: {
  command: string
  args?: string[]
  env?: Record<string, string>
}) => JSON.stringify(server)

test('browsers are off with BROWSERS=off and when their programs are missing', () => {
  assert.deepEqual(
    browserServers(configWith({ BROWSERS: 'off' }), 'assistant'),
    {},
  )
  const bare = parseConfig(
    { ...BASE_ENV, BROWSERS: 'on', DATA_DIR: '/data' },
    mkdtempSync(join(tmpdir(), 'assistant-bare-')),
  )
  assert.deepEqual(browserServers(bare, 'assistant'), {})
  assert.deepEqual(Object.keys(browserServers(configWith(), 'executor')), [
    CHROMIUM,
    LIGHTPANDA,
  ])
})

test('the vault reaches the Chromium of the assistant only', () => {
  const config = configWith(VAULT_ENV)
  const assistant = browserServers(config, 'assistant')[CHROMIUM]
  assert.ok(assistant)
  assert.deepEqual(assistant.env, {
    BW_CLIENTID: VAULT_ENV.BW_CLIENTID,
    BW_CLIENTSECRET: VAULT_ENV.BW_CLIENTSECRET,
    BW_PASSWORD: VAULT_ENV.BW_PASSWORD,
  })
  // Secrets travel in the environment, not in the command line.
  assert.ok(!(assistant.args ?? []).join(' ').includes(VAULT_ENV.BW_PASSWORD))
  assert.ok((assistant.args ?? []).includes('--bitwarden'))

  const executor = browserServers(config, 'executor')
  const text = commandText(executor[CHROMIUM] ?? { command: '' })
  for (const secret of Object.values(VAULT_ENV))
    assert.ok(!text.includes(secret))
  assert.ok(!text.includes('--bitwarden'))
  assert.ok(!text.includes(config.paths.state))
  assert.ok(
    !commandText(executor[LIGHTPANDA] ?? { command: '' }).includes('BW_'),
  )
})

test('the assistant keeps its profile in the state folder, the executor in its own', () => {
  const config = configWith(VAULT_ENV)
  const assistant = browserFolders(config, 'assistant')
  assert.ok(assistant.profile.startsWith(`${config.paths.state}/`))
  assert.ok(assistant.bitwarden?.startsWith(`${config.paths.state}/`))
  assert.ok(assistant.files.startsWith(`${config.paths.assistantConfig}/`))
  const executor = browserFolders(config, 'executor')
  assert.equal(executor.bitwarden, undefined)
  for (const dir of [executor.profile, executor.files, executor.work])
    assert.ok(dir.startsWith(`${config.paths.executorConfig}/`), dir)
})

test('the box hides what the agent may not read and lets the server write its folders only', () => {
  const config = configWith()
  const closed = closedPaths(config, 'executor')
  const args = boxArguments(config, 'executor', ['/w/profile'], path =>
    path === closed[0] ? 'directory' : path === closed[1] ? 'file' : undefined,
  )
  assert.deepEqual(args.slice(0, 3), ['--ro-bind', '/', '/'])
  assert.ok(args.includes('--unshare-pid'))
  const text = args.join(' ')
  if (closed[0]) assert.ok(text.includes(`--tmpfs ${closed[0]}`))
  if (closed[1]) assert.ok(text.includes(`--ro-bind /dev/null ${closed[1]}`))
  assert.ok(text.includes('--bind /w/profile /w/profile'))
  assert.ok(text.includes('--unsetenv CLAUDE_CODE_OAUTH_TOKEN'))
  // The binds of writable folders come after the hidden ones, so that they win.
  assert.ok(text.indexOf('--bind /w/profile') > text.lastIndexOf('--tmpfs'))
})

test('a boxed server is started through bubblewrap, an unboxed one directly', () => {
  const boxed = browserServers(configWith(), 'executor')[LIGHTPANDA]
  const plain = browserServers(configWith({ SANDBOX: 'off' }), 'executor')[
    LIGHTPANDA
  ]
  assert.ok(boxed && plain)
  if (process.platform === 'linux') {
    assert.equal(boxed.command, 'sh')
    assert.ok(boxed.args?.includes('bwrap'))
  }
  assert.equal(plain.command, toolPaths(configWith()).lightpanda)
  const args = plain.args ?? []
  assert.ok(args.includes('--block-private-networks'))
  const tools = args[args.indexOf('--tools') + 1] ?? ''
  for (const forbidden of ['click', 'fill', 'evaluate', 'screenshot', 'login'])
    assert.ok(!tools.split(',').includes(forbidden), forbidden)
  assert.equal(plain.env?.LIGHTPANDA_DISABLE_TELEMETRY, 'true')
})

test('only the click on behalf of the owner waits for the owner', () => {
  for (const classify of [classifyAssistantCall, classifyExecutorCall]) {
    assert.equal(classify('mcp__chromium__browser_click', {}), 'allow')
    assert.equal(classify('mcp__chromium__browser_type', {}), 'allow')
    assert.equal(classify('mcp__chromium__vault_list', {}), 'allow')
    assert.equal(classify('mcp__chromium__browser_submit', {}), 'ask')
    assert.equal(classify('mcp__lightpanda__markdown', {}), 'allow')
    assert.equal(classify('mcp__lightpanda__click', {}), 'ask')
  }
})

test('the vault variables are set together, over https, and per realm', () => {
  assert.throws(
    () => configWith({ BW_CLIENTID: 'user.x' }),
    (error: unknown) =>
      error instanceof ConfigError && error.message.includes('set together'),
  )
  assert.throws(
    () => configWith({ ...VAULT_ENV, BW_SERVER: 'http://vault.test' }),
    /BW_SERVER/,
  )
  const config = configWith({
    ...VAULT_ENV,
    BW_SERVER: 'https://vault.bitwarden.eu',
  })
  assert.equal(
    config.connectors.bitwarden?.server,
    'https://vault.bitwarden.eu',
  )
  assert.equal(configWith().connectors.bitwarden, undefined)
  for (const name of Object.keys(VAULT_ENV))
    assert.ok(REALM_KEYS.includes(name), name)
  assert.equal(configWith().browsers.idleMinutes, 10)
})

test('the assistant hears of both browsers and of the vault, never its values', () => {
  const connectors = enabledConnectors(configWith(VAULT_ENV), {})
  const chromium = connectors.find(connector => connector.name === CHROMIUM)
  const lightpanda = connectors.find(connector => connector.name === LIGHTPANDA)
  assert.match(chromium?.summary ?? '', /vault_list/)
  assert.match(lightpanda?.summary ?? '', /reading only/)
  for (const secret of Object.values(VAULT_ENV))
    assert.ok(!(chromium?.summary ?? '').includes(secret))
  const without = enabledConnectors(configWith(), {}).find(
    connector => connector.name === CHROMIUM,
  )
  assert.ok(!(without?.summary ?? '').includes('vault_list'))
})

test('a realm has its own vault and never the one of the main realm', () => {
  const data = mkdtempSync(join(tmpdir(), 'assistant-realms-'))
  const [main, other, third] = parseConfigs(
    { ...BASE_ENV, BROWSERS: 'on', DATA_DIR: data, ...VAULT_ENV },
    [
      {
        key: '2',
        path: join(ROOT, '.env.2'),
        env: { TELEGRAM_ALLOWED_USER_IDS: '333000333' },
      },
      {
        key: '3',
        path: join(ROOT, '.env.3'),
        env: {
          TELEGRAM_ALLOWED_USER_IDS: '444000444',
          BW_CLIENTID: 'user.realm-client',
          BW_CLIENTSECRET: 'realm-secret',
          BW_PASSWORD: 'realm-master',
        },
      },
    ],
    ROOT,
  )
  assert.ok(other && third)
  assert.equal(main.connectors.bitwarden?.clientId, VAULT_ENV.BW_CLIENTID)
  assert.equal(other.connectors.bitwarden, undefined)
  assert.equal(third.connectors.bitwarden?.clientId, 'user.realm-client')
  const folders = [main, other, third].map(
    config => browserFolders(config, 'assistant').profile,
  )
  assert.equal(new Set(folders).size, 3)
  const vaults = [main, third].map(
    config => browserFolders(config, 'assistant').bitwarden,
  )
  assert.notEqual(vaults[0], vaults[1])
})
