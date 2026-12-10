import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject, verify } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'

import { buildOptions } from '../src/agent/options.ts'
import {
  classifyAssistantCall,
  classifyExecutorCall,
} from '../src/agent/permissions.ts'
import { assistantSettings, executorSettings } from '../src/agent/settings.ts'
import { ConfigError, parseConfig } from '../src/config.ts'
import { enabledConnectors } from '../src/connectors.ts'
import { LINK_TTL_MS, MusicAccounts } from '../src/music/accounts.ts'
import { AppleMusic } from '../src/music/api.ts'
import {
  DeveloperTokens,
  MusicSetupError,
  PAGE_TOKEN_SECONDS,
  signDeveloperToken,
} from '../src/music/developer.ts'
import { completeConnect, connectPage } from '../src/music/page.ts'
import {
  MUSIC_CHANGING_TOOLS,
  MUSIC_READING_TOOLS,
  musicServer,
} from '../src/music/server.ts'
import { Store } from '../src/store.ts'
import { BASE_ENV, OTHER_REALM_ID, testConfig, testConfigs } from './helpers.ts'

const TEAM_ID = 'TEAM123456'
const KEY_ID = 'KEY1234567'
const BASE_URL = 'https://assistant.example.com'

function ecKey(): { privateKey: KeyObject; publicKey: KeyObject } {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
}

/** A key file as Apple gives it: a PKCS #8 private key in PEM. */
function keyFile(privateKey: KeyObject = ecKey().privateKey): string {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-music-'))
  const file = join(dir, 'musickit.p8')
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  })
  return file
}

interface Jwt {
  header: Record<string, unknown>
  payload: Record<string, unknown>
  input: string
  signature: Buffer
}

const jsonPart = (value: string) =>
  JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >

function decode(token: string): Jwt {
  const [header = '', payload = '', signature = ''] = token.split('.')
  return {
    header: jsonPart(header),
    payload: jsonPart(payload),
    input: `${header}.${payload}`,
    signature: Buffer.from(signature, 'base64url'),
  }
}

const verifies = (jwt: Jwt, publicKey: KeyObject): boolean =>
  verify(
    'sha256',
    Buffer.from(jwt.input),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    jwt.signature,
  )

// --- The developer token ----------------------------------------------------------------

test('a developer token is an ES256 token of the team that the public key verifies', () => {
  const { privateKey, publicKey } = ecKey()
  const token = signDeveloperToken(
    { teamId: TEAM_ID, keyId: KEY_ID, privateKey },
    { issuedAt: 1_000_000, seconds: 3600 },
  )
  const jwt = decode(token)
  assert.deepEqual(jwt.header, { alg: 'ES256', kid: KEY_ID })
  assert.deepEqual(jwt.payload, {
    iss: TEAM_ID,
    iat: 1_000_000,
    exp: 1_003_600,
  })
  // ES256 in a web token is the bare pair r‖s, 64 bytes, not DER.
  assert.equal(jwt.signature.length, 64)
  assert.ok(verifies(jwt, publicKey))
  assert.ok(!verifies(jwt, ecKey().publicKey), 'another key does not verify')

  assert.throws(() =>
    signDeveloperToken(
      { teamId: TEAM_ID, keyId: KEY_ID, privateKey },
      { issuedAt: 1, seconds: 15_777_001 },
    ),
  )
})

test('the gateway keeps its developer token for hours and signs a new one before it runs out', () => {
  const { privateKey, publicKey } = ecKey()
  let now = 1_700_000_000_000
  const tokens = new DeveloperTokens(
    { teamId: TEAM_ID, keyId: KEY_ID, keyFile: keyFile(privateKey) },
    () => now,
  )
  const first = tokens.api()
  const jwt = decode(first)
  assert.ok(verifies(jwt, publicKey))
  assert.equal(jwt.payload.origin, undefined, 'requests of the gateway')
  const lifetime = Number(jwt.payload.exp) - Number(jwt.payload.iat)
  assert.ok(lifetime > 3600 && lifetime <= 86_400, String(lifetime))

  now += 1000 * 60 * 60
  assert.equal(tokens.api(), first, 'the cached token is used')
  now += 1000 * (lifetime - 30 * 60)
  assert.notEqual(tokens.api(), first, 'a token near its end is replaced')

  // The tokens are dated a minute back against a clock slightly ahead of Apple's.
  assert.equal(Number(jwt.payload.iat), 1_700_000_000 - 60)

  const page = decode(tokens.page())
  assert.ok(verifies(page, publicKey))
  // The sign-in window of Apple works from its own address: a token bound to the gateway's
  // origin fails there with "Unauthorized".
  assert.equal(page.payload.origin, undefined)
  assert.equal(
    Number(page.payload.exp) - Math.floor(now / 1000),
    PAGE_TOKEN_SECONDS,
  )
})

test('a missing or wrong key file is an error for the administrator, not a crash', () => {
  const missing = new DeveloperTokens({
    teamId: TEAM_ID,
    keyId: KEY_ID,
    keyFile: '/nonexistent/musickit.p8',
  })
  assert.throws(
    () => missing.api(),
    (error: unknown) =>
      error instanceof MusicSetupError &&
      error.message.includes('APPLE_MUSIC_KEY_FILE') &&
      error.message.includes('README.md'),
  )
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const wrong = new DeveloperTokens({
    teamId: TEAM_ID,
    keyId: KEY_ID,
    keyFile: keyFile(rsa),
  })
  assert.throws(() => wrong.api(), /P-256/)
})

// --- Accounts of the realms -------------------------------------------------------------

test('a sign-in link is spent once, runs out, and binds to the realm it was made for', () => {
  let now = 1_000_000
  const accounts = new MusicAccounts(new Store(':memory:'), () => now)
  const code = accounts.createLink('2')
  const other = accounts.createLink('main')
  assert.equal(accounts.peekLink(code), '2')
  assert.equal(accounts.peekLink(code), '2', 'looking leaves it valid')
  assert.equal(accounts.takeLink(code), '2')
  assert.equal(accounts.takeLink(code), undefined, 'spent')
  assert.equal(accounts.peekLink('made-up'), undefined)

  now += LINK_TTL_MS + 1
  assert.equal(accounts.takeLink(other), undefined, 'expired')
})

interface Call {
  url: URL
  method: string
  headers: Record<string, string>
  body?: string
}

/** Apple Music as seen by the gateway: every request is recorded, answers come from `respond`. */
function fakeApple(
  respond: (call: Call) => { status: number; body?: unknown } = () => ({
    status: 200,
    body: { data: [] },
  }),
): { music: AppleMusic; calls: Call[]; store: Store } {
  const calls: Call[] = []
  const store = new Store(':memory:')
  const fetch: typeof globalThis.fetch = (input, init) => {
    const call: Call = {
      url: new URL(input instanceof Request ? input.url : input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    const { status, body } = respond(call)
    return Promise.resolve(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      }),
    )
  }
  const music = new AppleMusic({
    developer: new DeveloperTokens({
      teamId: TEAM_ID,
      keyId: KEY_ID,
      keyFile: keyFile(),
    }),
    accounts: new MusicAccounts(store),
    baseUrl: BASE_URL,
    fetch,
  })
  return { music, calls, store }
}

interface RegisteredTool {
  handler: (
    args: Record<string, unknown>,
    extra: unknown,
  ) => Promise<{ content: { text: string }[]; isError?: boolean }>
  inputSchema?: { parse(value: unknown): Record<string, unknown> }
}

/** Calls a tool of an in-process server the way Claude Code would, defaults filled in. */
async function callTool(
  server: McpServerConfig,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const { instance } = server as unknown as {
    instance: { _registeredTools: Record<string, RegisteredTool | undefined> }
  }
  // oxlint-disable-next-line no-underscore-dangle -- the MCP server exposes its tools only under this name
  const registered = instance._registeredTools[name]
  assert.ok(registered, `no tool ${name}`)
  const parsed = registered.inputSchema?.parse(args) ?? args
  const result = await registered.handler(parsed, {})
  return {
    text: result.content.map(part => part.text).join('\n'),
    isError: result.isError === true,
  }
}

test('each realm reaches Apple Music with its own user token and storefront', async () => {
  const { music, calls } = fakeApple()
  music.accounts.save('main', { token: 'main-user-token', storefront: 'de' })
  music.accounts.save('2', { token: 'realm-user-token', storefront: 'us' })

  const realm = musicServer(music, '2')
  await callTool(realm, 'library', { type: 'playlists' })
  await callTool(realm, 'search', { term: 'Nina Simone' })
  await callTool(musicServer(music, 'main'), 'recent')

  const [library, search, recent] = calls
  assert.ok(library && search && recent)
  assert.equal(library.url.pathname, '/v1/me/library/playlists')
  assert.equal(library.headers['Music-User-Token'], 'realm-user-token')
  assert.equal(search.url.pathname, '/v1/catalog/us/search')
  assert.equal(search.url.searchParams.get('term'), 'Nina Simone')
  assert.equal(
    search.headers['Music-User-Token'],
    undefined,
    'the catalog needs no user token',
  )
  assert.equal(recent.headers['Music-User-Token'], 'main-user-token')
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://api.music.apple.com')
    const jwt = decode(call.headers.Authorization?.replace('Bearer ', '') ?? '')
    assert.equal(jwt.payload.iss, TEAM_ID)
  }
})

test('a realm without an account is told how to connect one', async () => {
  const { music, calls } = fakeApple()
  music.accounts.save('main', { token: 'main-user-token', storefront: 'de' })
  const server = musicServer(music, '3')

  const library = await callTool(server, 'library')
  assert.ok(library.isError)
  assert.match(library.text, /not connected in this realm.*`connect`/)
  assert.equal(calls.length, 0, 'the token of another realm is never used')

  const status = await callTool(server, 'status')
  assert.match(status.text, /"connected":false/)

  const link = await callTool(server, 'connect')
  const url = new URL(link.text)
  assert.equal(url.origin, BASE_URL)
  assert.equal(url.pathname, '/music/connect')
  assert.equal(music.accounts.peekLink(url.searchParams.get('code') ?? ''), '3')
})

test('a refused user token asks for a new sign-in, a refused developer token for the administrator', async () => {
  let developerRefusals = 1
  const { music, calls } = fakeApple(call => {
    if (call.url.pathname === '/v1/me/library/songs') return { status: 403 }
    if (developerRefusals > 0) {
      developerRefusals -= 1
      return { status: 401 }
    }
    return { status: 200, body: { results: {} } }
  })
  music.accounts.save('main', { token: 'old-token', storefront: 'us' })
  const server = musicServer(music, 'main')

  // A token signed before the key file was replaced is signed anew once.
  const search = await callTool(server, 'search', { term: 'x' })
  assert.ok(!search.isError, search.text)
  assert.equal(calls.length, 2)

  const library = await callTool(server, 'library')
  assert.ok(library.isError)
  assert.match(library.text, /six months.*`connect`/)

  developerRefusals = 2
  const refused = await callTool(server, 'search', { term: 'x' })
  assert.ok(refused.isError)
  assert.match(refused.text, /APPLE_MUSIC_KEY_ID.*README\.md/)
})

test('creating a playlist and adding to it send the tracks Apple expects', async () => {
  const { music, calls } = fakeApple(call =>
    call.method === 'POST' && call.url.pathname === '/v1/me/library/playlists'
      ? {
          status: 201,
          body: {
            data: [
              {
                id: 'p.new',
                type: 'library-playlists',
                attributes: { name: 'Evening', canEdit: true },
              },
            ],
          },
        }
      : { status: 204 },
  )
  music.accounts.save('2', { token: 'realm-user-token', storefront: 'us' })
  const server = musicServer(music, '2')

  const created = await callTool(server, 'create_playlist', {
    name: 'Evening',
    tracks: [{ id: '1440833098', type: 'songs' }],
  })
  assert.match(created.text, /p\.new/)
  const added = await callTool(server, 'add_to_playlist', {
    playlist: 'p.new',
    tracks: [{ id: 'i.abc', type: 'library-songs' }],
  })
  assert.ok(!added.isError, added.text)

  const [create, add] = calls
  assert.ok(create && add)
  assert.deepEqual(JSON.parse(create.body ?? ''), {
    attributes: { name: 'Evening' },
    relationships: {
      tracks: { data: [{ id: '1440833098', type: 'songs' }] },
    },
  })
  assert.equal(add.url.pathname, '/v1/me/library/playlists/p.new/tracks')
  assert.deepEqual(JSON.parse(add.body ?? ''), {
    data: [{ id: 'i.abc', type: 'library-songs' }],
  })
  for (const call of calls)
    assert.equal(call.headers['Music-User-Token'], 'realm-user-token')
})

// --- The sign-in page -------------------------------------------------------------------

test('the sign-in page binds the token to the realm of its link once Apple accepts it', async () => {
  const { music, calls } = fakeApple(call =>
    call.headers['Music-User-Token'] === 'good-token'
      ? { status: 200, body: { data: [{ id: 'gb', type: 'storefronts' }] } }
      : { status: 403 },
  )
  const code = new URL(music.connectUrl('2')).searchParams.get('code') ?? ''
  const connected: string[] = []
  const post = (token: string, withCode = code) =>
    completeConnect(
      music,
      Buffer.from(JSON.stringify({ code: withCode, token })),
      realm => connected.push(realm),
    )

  const page = connectPage(music, code, 'Marta')
  assert.equal(page.status, 200)
  // Apple's sign-in window answers the origin it finds in its referrer, so one must reach it,
  // and the path with the one-time code must not.
  assert.equal(page.headers['Referrer-Policy'], 'strict-origin')
  assert.equal(page.headers['Cache-Control'], 'no-store')
  const developer = /"developerToken":"([^"]+)"/.exec(page.body)?.[1]
  assert.ok(developer)
  const { payload } = decode(developer)
  assert.equal(payload.origin, undefined, 'no origin: Apple signs in elsewhere')
  assert.equal(payload.iss, TEAM_ID)
  assert.ok(page.body.includes('js-cdn.music.apple.com/musickit/v3'))

  const refused = await post('bad-token')
  assert.equal(refused.status, 400)
  assert.equal(music.accounts.get('2'), undefined)
  assert.equal(
    music.accounts.peekLink(code),
    '2',
    'a failed try keeps the link',
  )

  const accepted = await post('good-token')
  assert.equal(accepted.status, 200)
  assert.deepEqual(connected, ['2'])
  const account = music.accounts.get('2')
  assert.equal(account?.token, 'good-token')
  assert.equal(account.storefront, 'gb')
  assert.equal(music.accounts.get('main'), undefined)
  assert.equal(calls.at(-1)?.url.pathname, '/v1/me/storefront')

  assert.equal((await post('good-token')).status, 404, 'the link is spent')
  assert.equal(connectPage(music, code, 'Marta').status, 404)
  assert.equal(connectPage(music, null, 'Marta').status, 404)
  assert.equal(
    (await post('good-token', 'made-up')).status,
    404,
    'a made-up code binds nothing',
  )
})

test('the page escapes what it embeds', () => {
  const { music } = fakeApple()
  const code = new URL(music.connectUrl('main')).searchParams.get('code') ?? ''
  const page = connectPage(music, code, '</script><script>alert(1)</script>')
  assert.ok(!page.body.includes('</script><script>alert(1)'))
})

// --- Configuration, permissions and what agents see -------------------------------------

const MUSIC_ENV = {
  APPLE_MUSIC_TEAM_ID: TEAM_ID,
  APPLE_MUSIC_KEY_ID: KEY_ID,
  APPLE_MUSIC_KEY_FILE: '/var/lib/assistant/musickit.p8',
}

test('the key is set in .env alone, all three values together', () => {
  const config = parseConfig({ ...BASE_ENV, ...MUSIC_ENV }, '/repo')
  assert.deepEqual(config.appleMusic, {
    teamId: TEAM_ID,
    keyId: KEY_ID,
    keyFile: '/var/lib/assistant/musickit.p8',
  })
  assert.equal(
    parseConfig(
      { ...BASE_ENV, ...MUSIC_ENV, APPLE_MUSIC_KEY_FILE: 'm.p8' },
      '/repo',
    ).appleMusic?.keyFile,
    '/repo/m.p8',
    'a relative path is taken from the repository root',
  )
  assert.equal(parseConfig(BASE_ENV, '/repo').appleMusic, undefined)
  assert.throws(
    () => parseConfig({ ...BASE_ENV, APPLE_MUSIC_TEAM_ID: TEAM_ID }, '/repo'),
    ConfigError,
  )
  assert.throws(
    () =>
      testConfigs([
        {
          TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
          APPLE_MUSIC_KEY_FILE: '/tmp/own.p8',
        },
      ]),
    /APPLE_MUSIC_KEY_FILE cannot differ between realms/,
  )
})

interface SandboxShape {
  sandbox: { filesystem: { denyRead: string[] } }
  permissions: { deny: string[] }
}

test('no agent of any realm reads the key file or the state with the user tokens', () => {
  const configs = testConfigs(
    [{ TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }],
    MUSIC_ENV,
  )
  const [main, realm] = configs
  assert.equal(realm?.paths.state, main.paths.state, 'one state for all realms')
  for (const config of [...configs, testConfig(MUSIC_ENV)])
    for (const settings of [
      assistantSettings(config),
      executorSettings(config),
    ] as unknown as SandboxShape[])
      for (const closed of [
        MUSIC_ENV.APPLE_MUSIC_KEY_FILE,
        config.paths.state,
      ]) {
        assert.ok(
          settings.sandbox.filesystem.denyRead.includes(closed),
          `${config.realm}: ${closed}`,
        )
        assert.ok(settings.permissions.deny.includes(`Read(/${closed})`))
      }
})

test('reading Apple Music is free, changing the library waits for the owner', () => {
  for (const name of MUSIC_READING_TOOLS)
    assert.equal(classifyAssistantCall(`mcp__music__${name}`), 'allow', name)
  for (const name of MUSIC_CHANGING_TOOLS)
    assert.equal(classifyAssistantCall(`mcp__music__${name}`), 'ask', name)
  // A tool added to the server later is held back until it is listed as reading.
  assert.equal(classifyAssistantCall('mcp__music__rate'), 'ask')
  assert.equal(classifyExecutorCall('mcp__music__library'), 'ask')
})

test('the connector reaches every realm through the gateway and puts no token into the agent', async () => {
  const { music } = fakeApple()
  music.accounts.save('2', { token: 'realm-user-token', storefront: 'us' })
  const [main, realm] = testConfigs(
    [{ TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }],
    MUSIC_ENV,
  )
  assert.ok(realm)
  assert.deepEqual(
    enabledConnectors(realm).map(connector => connector.name),
    [],
    'without the service of the gateway Apple Music stays off',
  )
  for (const config of [main, realm]) {
    const connector = enabledConnectors(config, { music }).find(
      own => own.name === 'music',
    )
    assert.ok(connector, config.realm)
    assert.equal(connector.env, undefined)

    const store = new Store(':memory:')
    for (const kind of ['assistant', 'executor'] as const) {
      const options = buildOptions({
        config,
        session: store.createSession({
          kind,
          realm: config.realm,
          cwd: config.paths.home,
        }),
        systemPrompt: '',
        mcpServers: {},
        canUseTool: () => Promise.resolve({ behavior: 'allow' }),
        abortController: new AbortController(),
        connectors: [connector],
      })
      const everything = JSON.stringify(options)
      assert.ok(!everything.includes('realm-user-token'), kind)
      assert.ok(!everything.includes(KEY_ID), kind)
    }
  }
  // The server of the realm answers with its own account.
  const server = enabledConnectors(realm, { music }).find(
    own => own.name === 'music',
  )?.server
  assert.equal(typeof server, 'function')
  const status = await callTool((server as () => McpServerConfig)(), 'status')
  assert.match(status.text, /"storefront":"us"/)
})
