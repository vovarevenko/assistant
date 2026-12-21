import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { takeLock } from '../src/browser/lock.ts'
import {
  DEFAULT_SERVER,
  hostsOf,
  onWebsite,
  parseItems,
  parseReference,
  type RunResult,
  spawnRunner,
  Vault,
  VaultError,
} from '../src/browser/vault.ts'

const ACCOUNT = {
  clientId: 'user.test-client',
  clientSecret: 'test-client-secret',
  password: 'test-master-password',
}

const ITEMS = JSON.stringify([
  {
    id: 'id-1',
    type: 1,
    name: 'Tickets',
    login: {
      username: 'ticket-user',
      password: 'ticket-password',
      uris: [{ uri: 'https://www.tickets.example/login' }],
    },
    fields: [{ name: 'PIN', value: '4321' }],
  },
  { id: 'id-2', type: 2, name: 'A note' },
  {
    id: 'id-3',
    type: 1,
    name: 'No site',
    login: { username: 'u', password: 'p', uris: null },
  },
])

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })

/** A fake `bw` that keeps its sign-in in memory and records every call. */
function fakeBw(
  options: { status?: string; serverUrl?: string | null; fail?: string } = {},
) {
  const calls: { args: string[]; env: Record<string, string> }[] = []
  let status = options.status ?? 'unauthenticated'
  let serverUrl = options.serverUrl ?? null
  const run = (
    args: readonly string[],
    env: Record<string, string>,
  ): Promise<RunResult> => {
    calls.push({ args: [...args], env })
    const [command] = args
    if (command === options.fail)
      return Promise.resolve({
        code: 1,
        stdout: '',
        stderr: `failed with ${env.BW_PASSWORD ?? ''} ${env.BW_CLIENTSECRET ?? ''} ${env.BW_SESSION ?? ''}`,
      })
    switch (command) {
      case 'status':
        return Promise.resolve(ok(JSON.stringify({ status, serverUrl })))
      case 'logout':
        status = 'unauthenticated'
        return Promise.resolve(ok('logged out'))
      case 'config':
        serverUrl = args[2] ?? null
        return Promise.resolve(ok('saved'))
      case 'login':
        status = 'locked'
        return Promise.resolve(ok('logged in'))
      case 'unlock':
        return Promise.resolve(ok('session-key-1\n'))
      case 'list':
        return Promise.resolve(ok(ITEMS))
      default:
        return Promise.resolve(ok(''))
    }
  }
  return { run, calls }
}

const vaultWith = (
  run: ReturnType<typeof fakeBw>['run'],
  extra: { server?: string } = {},
) =>
  new Vault(
    {
      ...ACCOUNT,
      ...extra,
      command: ['bw'],
      appData: '/data/bitwarden',
      lock: `test-vault-${String(Math.random())}`,
    },
    run,
  )

test('a vault reference names an entry and a field; the entry may hold colons', () => {
  assert.deepEqual(parseReference('vault:Tickets:password'), {
    item: 'Tickets',
    field: 'password',
  })
  assert.deepEqual(parseReference('vault:Shop: main:username'), {
    item: 'Shop: main',
    field: 'username',
  })
  assert.equal(parseReference('ticket-password'), undefined)
  assert.equal(parseReference('vault:Tickets'), undefined)
  assert.equal(parseReference('vault:Tickets:'), undefined)
})

test('a value is typed only on the website of its entry, over https', () => {
  const uris = ['https://www.tickets.example/login']
  assert.equal(onWebsite('https://www.tickets.example/login', uris), true)
  assert.equal(onWebsite('https://tickets.example/', uris), true)
  assert.equal(onWebsite('https://pay.tickets.example/x', uris), true)
  assert.equal(onWebsite('http://tickets.example/', uris), false)
  assert.equal(onWebsite('https://tickets.example.evil.test/', uris), false)
  assert.equal(onWebsite('https://eviltickets.example/', uris), false)
  assert.equal(onWebsite('not a url', uris), false)
  assert.equal(onWebsite('https://tickets.example/', []), false)
  // An entry without a scheme counts as https.
  assert.equal(onWebsite('https://shop.test/', ['shop.test']), true)
  assert.deepEqual(hostsOf(['shop.test', 'androidapp://x', 'https://a.test']), [
    'shop.test',
    'a.test',
  ])
})

test('only logins are read, with their custom fields', () => {
  const items = parseItems(ITEMS)
  assert.deepEqual(
    items.map(item => item.name),
    ['Tickets', 'No site'],
  )
  assert.deepEqual(Object.fromEntries(items[0]?.fields ?? []), {
    PIN: '4321',
    username: 'ticket-user',
    password: 'ticket-password',
  })
})

test('a list that is not JSON gives an error without the text', () => {
  assert.throws(
    () => parseItems('{"password":"ticket-password"'),
    (error: unknown) =>
      error instanceof VaultError && !error.message.includes('ticket-password'),
  )
})

test('the vault signs in with the API key, unlocks, reads and locks again', async () => {
  const bw = fakeBw()
  const vault = vaultWith(bw.run)
  const items = await vault.items()
  assert.equal(items.length, 2)
  assert.deepEqual(
    bw.calls.map(call => call.args.join(' ')),
    [
      'status',
      `config server ${DEFAULT_SERVER}`,
      'login --apikey',
      'unlock --passwordenv BW_PASSWORD --raw',
      'sync',
      'list items',
      'lock',
    ],
  )
  // Secrets travel in the environment, never in the arguments.
  for (const call of bw.calls) {
    const args = call.args.join(' ')
    assert.ok(!args.includes(ACCOUNT.password))
    assert.ok(!args.includes(ACCOUNT.clientSecret))
    assert.equal(call.env.BITWARDENCLI_APPDATA_DIR, '/data/bitwarden')
    assert.equal(call.env.BW_NOINTERACTION, 'true')
  }
  const login = bw.calls.find(call => call.args[0] === 'login')
  assert.ok(login)
  assert.equal(login.env.BW_CLIENTID, ACCOUNT.clientId)
  assert.equal(login.env.BW_CLIENTSECRET, ACCOUNT.clientSecret)
  assert.equal(
    bw.calls.find(call => call.args[0] === 'unlock')?.env.BW_PASSWORD,
    ACCOUNT.password,
  )
  assert.equal(
    bw.calls.find(call => call.args[0] === 'list')?.env.BW_SESSION,
    'session-key-1',
  )
  // The entries are read once per process.
  await vault.items()
  assert.equal(bw.calls.filter(call => call.args[0] === 'list').length, 1)
})

test('a client signed in to another server signs out first', async () => {
  const bw = fakeBw({ status: 'locked', serverUrl: DEFAULT_SERVER })
  await vaultWith(bw.run, { server: 'https://vault.bitwarden.eu/' }).items()
  assert.deepEqual(
    bw.calls.slice(0, 4).map(call => call.args.join(' ')),
    [
      'status',
      'logout',
      'config server https://vault.bitwarden.eu',
      'login --apikey',
    ],
  )
})

test('a client already signed in to the right server only unlocks', async () => {
  const bw = fakeBw({ status: 'locked', serverUrl: DEFAULT_SERVER })
  await vaultWith(bw.run).items()
  assert.deepEqual(
    bw.calls.slice(0, 2).map(call => call.args.join(' ')),
    ['status', 'unlock --passwordenv BW_PASSWORD --raw'],
  )
})

test('errors of the client name the command and hide the secrets', async () => {
  for (const command of ['login', 'unlock', 'list']) {
    const bw = fakeBw({ fail: command })
    // oxlint-disable-next-line no-await-in-loop -- one failing command per vault
    await assert.rejects(vaultWith(bw.run).items(), (error: unknown) => {
      assert.ok(error instanceof VaultError)
      assert.match(error.message, new RegExp(`bw ${command}`))
      for (const secret of [
        ACCOUNT.password,
        ACCOUNT.clientSecret,
        'session-key-1',
      ])
        assert.ok(!error.message.includes(secret), `${command}: ${secret}`)
      return true
    })
    if (command === 'list')
      assert.equal(bw.calls.at(-1)?.args[0], 'lock', 'locked after a failure')
  }
})

test('a failed read is tried again; entries are found by name or id', async () => {
  let fail = true
  const bw = fakeBw()
  const vault = vaultWith((args, env) => {
    if (args[0] === 'sync' && fail) {
      fail = false
      return Promise.resolve({ code: 1, stdout: '', stderr: 'offline' })
    }
    return bw.run(args, env)
  })
  await assert.rejects(vault.items(), /offline/)
  assert.equal((await vault.item('Tickets')).id, 'id-1')
  assert.equal((await vault.item('id-3')).name, 'No site')
  await assert.rejects(vault.item('Missing'), /no vault entry "Missing"/)
})

test('two entries of one name are refused', async () => {
  const twice = JSON.stringify([
    { id: 'a', type: 1, name: 'Same', login: { password: 'x' } },
    { id: 'b', type: 1, name: 'Same', login: { password: 'y' } },
  ])
  const vault = vaultWith(args =>
    Promise.resolve({
      code: 0,
      stdout:
        args[0] === 'status'
          ? JSON.stringify({ status: 'locked', serverUrl: DEFAULT_SERVER })
          : args[0] === 'unlock'
            ? 'key'
            : args[0] === 'list'
              ? twice
              : '',
      stderr: '',
    }),
  )
  await assert.rejects(vault.item('Same'), /several vault entries/)
})

test('the real runner passes secrets through the environment of the client', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-'))
  const log = join(dir, 'log.json')
  const script = join(dir, 'bw.cjs')
  writeFileSync(
    script,
    `require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), password: process.env.BW_PASSWORD, path: Boolean(process.env.PATH), token: process.env.SECRET_OF_GATEWAY ?? null })); process.stdout.write('out')`,
  )
  chmodSync(script, 0o600)
  process.env.SECRET_OF_GATEWAY = 'gateway-only'
  try {
    const run = spawnRunner([process.execPath, script])
    const result = await run(['unlock', '--raw'], { BW_PASSWORD: 'pw' })
    assert.deepEqual(result, { code: 0, stdout: 'out', stderr: '' })
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
      args: ['unlock', '--raw'],
      password: 'pw',
      path: true,
      token: null,
    })
  } finally {
    delete process.env.SECRET_OF_GATEWAY
  }
})

/** Whether this process may listen on a socket: a sandbox may forbid it. */
const socketsAllowed = (): Promise<boolean> =>
  new Promise(resolve => {
    const server = createServer()
    server.once('error', () => {
      resolve(false)
    })
    server.listen(`\0test-probe-${String(Math.random())}`, () => {
      server.close()
      resolve(true)
    })
  })

test('a lock is held by one holder at a time', async () => {
  const name = `test-lock-${String(process.pid)}-${String(Math.random())}`
  const first = await takeLock(name, 0)
  assert.ok(first, 'a lock nobody can take does not keep anyone out')
  if (process.platform === 'linux' && (await socketsAllowed())) {
    assert.equal(await takeLock(name, 0), undefined)
    const waiting = takeLock(name, 5000)
    first()
    const second = await waiting
    assert.ok(second)
    second()
  } else first()
})
