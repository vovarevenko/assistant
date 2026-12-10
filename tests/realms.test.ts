import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  type Config,
  ConfigError,
  parseConfigs,
  readRealmFiles,
  type RealmFile,
  strayRealmFiles,
} from '../src/config.ts'
import { enabledConnectors } from '../src/connectors.ts'
import { Deployer } from '../src/deploy.ts'
import { Realms } from '../src/realms.ts'
import {
  BASE_ENV,
  OTHER_REALM_ID,
  PRIMARY_ID,
  SECOND_ID,
  testConfigs,
} from './helpers.ts'

/** A realm file as the loader hands it over. */
const realmFile = (key: string, env: Record<string, string>): RealmFile => ({
  key,
  path: `/repo/.env.${key}`,
  env,
})

/** The folders with the temporary files of the sessions of a realm. */
const temps = (config: Config): string[] =>
  Object.values(config.paths.temp ?? {})

/** The main realm with every tool and setting that a realm must not take over. */
const FULL_ENV = {
  ...BASE_ENV,
  MODEL_USAGE_PROMPT: 'Model instructions of the main realm.',
  HOME_REPO: 'git@example.com:main/home.git',
  GITHUB_TOKEN: 'main-github-token',
  GIT_USER_NAME: 'Main Author',
  GIT_USER_EMAIL: 'main@example.com',
  ICLOUD_USERNAME: 'main@icloud.com',
  ICLOUD_APP_PASSWORD: 'main-app-password',
  CLOUDFLARE_API_TOKEN: 'main-cloudflare-token',
  LINEAR_CLIENT_ID: 'linear-id',
  LINEAR_CLIENT_SECRET: 'linear-secret',
  SESSION_TTL_DAYS: '30',
}

test('without realm files there is the main realm alone, with nothing closed but the secrets', () => {
  const [main, ...others] = parseConfigs(BASE_ENV, [], '/repo')
  assert.equal(main.realm, 'main')
  assert.deepEqual(others, [])
  assert.deepEqual(main.paths.secrets, ['/repo/.env', '/repo/.data/state'])
  assert.deepEqual(main.paths.foreign, [])
  assert.equal(main.paths.temp, undefined)
})

test('a realm has its own accounts, tools and folders and the settings of the instance', () => {
  const [main, realm] = parseConfigs(
    FULL_ENV,
    [
      realmFile('2', {
        TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
        CLOUDFLARE_API_TOKEN: 'realm-cloudflare-token',
      }),
    ],
    '/repo',
  )
  assert.ok(realm)
  assert.equal(realm.realm, '2')
  assert.deepEqual(realm.telegram.allowedUserIds, [OTHER_REALM_ID])
  assert.equal(realm.telegram.primaryUserId, OTHER_REALM_ID)

  // What the file does not name, the realm does not have.
  assert.equal(realm.assistant.modelUsagePrompt, undefined)
  assert.equal(realm.home.repo, undefined)
  assert.equal(realm.connectors.githubToken, undefined)
  assert.equal(realm.connectors.icloud, undefined)
  assert.equal(realm.connectors.cloudflareToken, 'realm-cloudflare-token')
  assert.equal(realm.executor.gitName, undefined)
  assert.equal(realm.executor.gitEmail, undefined)
  assert.equal(realm.linear, undefined)
  assert.deepEqual(
    enabledConnectors(realm).map(connector => connector.name),
    ['cloudflare'],
  )

  assert.equal(realm.assistant.name, main.assistant.name)
  assert.equal(realm.telegram.token, main.telegram.token)
  assert.equal(realm.owner.timezone, 'Europe/Berlin')
  assert.equal(realm.sessions.ttlDays, 30)

  assert.deepEqual(
    {
      home: realm.paths.home,
      assistantConfig: realm.paths.assistantConfig,
      workspace: realm.paths.workspace,
      inbox: realm.paths.inbox,
      executorConfig: realm.paths.executorConfig,
      state: realm.paths.state,
    },
    {
      home: '/repo/.data/realms/2/home',
      assistantConfig: '/repo/.data/realms/2/claude-assistant',
      workspace: '/repo/.data/realms/2/workspace',
      inbox: '/repo/.data/realms/2/workspace/inbox',
      executorConfig: '/repo/.data/realms/2/claude-executor',
      state: main.paths.state,
    },
  )
  assert.deepEqual(main.telegram.allowedUserIds, [PRIMARY_ID, SECOND_ID])
  assert.equal(main.assistant.modelUsagePrompt, FULL_ENV.MODEL_USAGE_PROMPT)
  assert.equal(main.connectors.githubToken, 'main-github-token')
})

test('a realm may live in another time zone', () => {
  const [, realm] = parseConfigs(
    BASE_ENV,
    [
      realmFile('2', {
        TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
        OWNER_TIMEZONE: 'Asia/Tokyo',
      }),
    ],
    '/repo',
  )
  assert.equal(realm?.owner.timezone, 'Asia/Tokyo')
})

test('a realm file sets nothing that belongs to the instance', () => {
  assert.throws(
    () =>
      parseConfigs(
        BASE_ENV,
        [
          realmFile('2', {
            TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID),
            ASSISTANT_MODEL: 'haiku',
            LINEAR_CLIENT_ID: 'id',
          }),
        ],
        '/repo',
      ),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /\.env\.2/)
      assert.match(error.message, /ASSISTANT_MODEL, LINEAR_CLIENT_ID/)
      return true
    },
  )
})

test('a realm file names the accounts of its realm, and an account belongs to one realm', () => {
  assert.throws(
    () =>
      parseConfigs(BASE_ENV, [realmFile('2', { GITHUB_TOKEN: 'gh' })], '/repo'),
    /missing in \.env\.2: TELEGRAM_ALLOWED_USER_IDS/,
  )
  assert.throws(
    () =>
      parseConfigs(
        BASE_ENV,
        [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(SECOND_ID) })],
        '/repo',
      ),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /"main" and "2"/)
      return true
    },
  )
})

test('every realm is closed to the folders of the others and to every settings file', () => {
  const [main, second, third] = parseConfigs(
    BASE_ENV,
    [
      realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }),
      realmFile('3', { TELEGRAM_ALLOWED_USER_IDS: '444000444' }),
    ],
    '/repo',
  )
  assert.ok(second && third)
  const secrets = [
    '/repo/.env',
    '/repo/.env.2',
    '/repo/.env.3',
    main.paths.state,
  ]
  for (const config of [main, second, third])
    assert.deepEqual(config.paths.secrets, secrets)

  assert.deepEqual(main.paths.foreign, [
    '/repo/.data/realms',
    ...temps(second),
    ...temps(third),
  ])
  assert.deepEqual(second.paths.foreign, [
    main.paths.home,
    main.paths.assistantConfig,
    main.paths.workspace,
    main.paths.executorConfig,
    ...temps(main),
    '/repo/.data/realms/3',
    ...temps(third),
  ])
  assert.ok(third.paths.foreign.includes('/repo/.data/realms/2'))
  assert.ok(!third.paths.foreign.includes('/repo/.data/realms/3'))
})

test('with several realms the sessions of each keep their temporary files apart', () => {
  const configs = parseConfigs(
    BASE_ENV,
    [
      realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }),
      realmFile('999', { TELEGRAM_ALLOWED_USER_IDS: '444000444' }),
    ],
    '/repo',
  )
  const all = configs.flatMap(temps)
  assert.equal(all.length, 6)
  assert.equal(new Set(all).size, 6, 'a folder per realm and profile')
  for (const path of all) {
    // Claude Code adds `claude-<uid>` and hands the path to shell commands while it fits in 44 bytes.
    assert.ok(Buffer.byteLength(join(path, 'claude-65534')) <= 44, path)
  }
  for (const config of configs) {
    for (const own of temps(config))
      assert.ok(!config.paths.foreign.includes(own), own)
  }
})

test('the folders of a realm that lost its file stay closed to the realms that remain', () => {
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  mkdirSync(join(data, 'realms', '7', 'home'), { recursive: true })
  const [main, realm] = parseConfigs(
    { ...BASE_ENV, DATA_DIR: data },
    [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) })],
    '/repo',
  )
  assert.ok(realm)
  assert.ok(realm.paths.foreign.includes(join(data, 'realms', '7')))
  assert.ok(!realm.paths.foreign.includes(join(data, 'realms', '2')))
  assert.ok(main.paths.foreign.includes(join(data, 'realms')))
  // Its temporary folders are named after it just as those of the realms that remain.
  const lost = temps(realm).map(path => path.replace(/2$/, '7'))
  for (const config of [main, realm])
    assert.deepEqual(
      lost.filter(path => !config.paths.foreign.includes(path)),
      [],
    )
})

test('the folders of the last realm that lost its file stay closed to the main realm', () => {
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  mkdirSync(join(data, 'realms', '2', 'home'), { recursive: true })
  const [main, ...others] = parseConfigs(
    { ...BASE_ENV, DATA_DIR: data },
    [],
    '/repo',
  )
  assert.deepEqual(others, [])
  assert.ok(main.paths.foreign.includes(join(data, 'realms')))
  assert.ok(main.paths.foreign.some(path => path.endsWith('/assistant-2')))
  assert.ok(main.paths.foreign.some(path => path.endsWith('/executor-2')))
  // One realm keeps the temporary folder of Claude Code.
  assert.equal(main.paths.temp, undefined)
})

/** True for the error that refuses realms without the sandbox. */
function sandboxRefusal(error: unknown): boolean {
  assert.ok(error instanceof ConfigError)
  assert.match(error.message, /SANDBOX/)
  return true
}

test('realms are refused without the sandbox: it alone keeps one realm out of another', () => {
  assert.throws(
    () =>
      parseConfigs(
        { ...BASE_ENV, SANDBOX: 'off' },
        [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) })],
        '/repo',
      ),
    sandboxRefusal,
  )
  // The folders of a realm whose file was removed hold its memory just the same.
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  mkdirSync(join(data, 'realms', '2', 'home'), { recursive: true })
  assert.throws(
    () =>
      parseConfigs(
        { ...BASE_ENV, DATA_DIR: data, SANDBOX: 'off' },
        [],
        '/repo',
      ),
    sandboxRefusal,
  )
  assert.equal(
    parseConfigs({ ...BASE_ENV, SANDBOX: 'off' }, [], '/repo').length,
    1,
  )
})

test('a file next to .env that is not a realm file stops the gateway, with or without realms', () => {
  const stray = ['/repo/.env.2.bak', '/repo/.env.work']
  for (const files of [
    [],
    [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) })],
  ]) {
    assert.throws(
      () => parseConfigs(BASE_ENV, files, '/repo', stray),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError)
        assert.match(error.message, /\.env\.2\.bak, \.env\.work/)
        return true
      },
    )
  }
})

test('with a separate executor user the realms keep the shared folders in REALMS_DIR', () => {
  // The paths of a server, under a folder of the test: the configuration lists what lies in them.
  const root = mkdtempSync(join(tmpdir(), 'assistant-server-'))
  const at = (path: string) => join(root, path)
  const server = {
    ...BASE_ENV,
    DATA_DIR: at('var/lib/assistant'),
    WORKSPACE_DIR: at('srv/workspace'),
    EXECUTOR_USER: 'executor',
    EXECUTOR_CONFIG_DIR: at('home/executor/.claude'),
  }
  const files = [
    realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }),
  ]
  assert.throws(() => parseConfigs(server, files, '/repo'), /REALMS_DIR/)

  const [main, realm] = parseConfigs(
    { ...server, REALMS_DIR: at('srv/realms') },
    files,
    '/repo',
  )
  assert.ok(realm)
  // The memory stays private to the gateway user; what the executor works in is shared.
  assert.equal(realm.paths.home, at('var/lib/assistant/realms/2/home'))
  assert.equal(realm.paths.workspace, at('srv/realms/2/workspace'))
  assert.equal(realm.paths.inbox, at('srv/realms/2/workspace/inbox'))
  assert.equal(realm.paths.executorConfig, at('srv/realms/2/claude-executor'))
  assert.deepEqual(main.paths.foreign, [
    at('var/lib/assistant/realms'),
    at('srv/realms'),
    ...temps(realm),
  ])
  assert.deepEqual(realm.paths.foreign, [
    at('var/lib/assistant/home'),
    at('var/lib/assistant/claude-assistant'),
    at('srv/workspace'),
    at('home/executor/.claude'),
    ...temps(main),
  ])
})

test('the folders of two realms never lie one inside the other', () => {
  assert.throws(
    () =>
      parseConfigs(
        {
          ...BASE_ENV,
          WORKSPACE_DIR: '/srv/workspace',
          REALMS_DIR: '/srv/workspace/realms',
        },
        [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) })],
        '/repo',
      ),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /one inside the other/)
      return true
    },
  )
})

test('a realm file is the main file with a number, and nothing else is loaded as one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-env-'))
  const names = [
    '.env',
    '.env.2',
    '.env.10',
    '.env.02',
    '.env.bak',
    '.env.example',
    '.env.home',
    // Copies editors leave behind hold the secrets of the file they were made from.
    '.env~',
    '#.env#',
    '.env-old',
  ]
  for (const name of names) {
    writeFileSync(
      join(dir, name),
      `TELEGRAM_ALLOWED_USER_IDS=${String(OTHER_REALM_ID)}\n# a comment\nGITHUB_TOKEN="gh"\n`,
    )
  }
  const files = readRealmFiles(join(dir, '.env'))
  assert.deepEqual(
    files.map(file => file.key),
    ['2', '10'],
  )
  const [first] = files
  assert.ok(first)
  assert.equal(first.path, join(dir, '.env.2'))
  assert.deepEqual(
    { ...first.env },
    { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID), GITHUB_TOKEN: 'gh' },
  )
  assert.equal(
    process.env.GITHUB_TOKEN === 'gh',
    false,
    'the variables of a realm file stay out of the environment of the process',
  )
  // A name with a meaning would reach the model through the paths of the folders.
  assert.deepEqual(strayRealmFiles(join(dir, '.env')).toSorted(), [
    '#.env#',
    '.env-old',
    '.env.02',
    '.env.bak',
    '.env.home',
    '.env~',
  ])
})

test('the main settings file is closed wherever it lies', () => {
  for (const files of [
    [],
    [realmFile('2', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) })],
  ]) {
    for (const config of parseConfigs(
      BASE_ENV,
      files,
      '/repo',
      [],
      '/etc/assistant/assistant.env',
    )) {
      assert.ok(
        config.paths.secrets.includes('/etc/assistant/assistant.env'),
        config.realm,
      )
      assert.ok(!config.paths.secrets.includes('/repo/.env'), config.realm)
    }
  }
})

test('the folders of the settings are spelled one way, and only realm numbers lie in the folders of realms', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-server-'))
  const at = (path: string) => join(root, path)
  mkdirSync(at('srv/realms/2'), { recursive: true })
  mkdirSync(at('srv/realms/lost+found'))
  const env = {
    ...BASE_ENV,
    DATA_DIR: `${at('var/lib/assistant')}/`,
    WORKSPACE_DIR: `${at('srv/workspace')}//`,
    REALMS_DIR: `${at('srv/realms')}/./`,
  }
  const files = [
    realmFile('3', { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) }),
  ]
  // Names an agent or a person could leave in the folder of the realms: a realm's folder kept
  // aside is open to nobody only while the gateway does not run.
  for (const name of ['2.old', 'Note to the assistant']) {
    mkdirSync(at(`srv/realms/${name}`))
    assert.throws(
      () => parseConfigs(env, files, '/repo'),
      (error: unknown) =>
        error instanceof ConfigError && error.message.includes(name),
    )
    rmSync(at(`srv/realms/${name}`), { recursive: true })
  }
  const [main, realm] = parseConfigs(env, files, '/repo')
  assert.ok(realm)
  assert.equal(main.paths.data, at('var/lib/assistant'))
  assert.equal(main.paths.workspace, at('srv/workspace'))
  assert.equal(main.paths.inbox, at('srv/workspace/inbox'))
  assert.equal(realm.paths.workspace, at('srv/realms/3/workspace'))
  const named = [main, realm].flatMap(config =>
    config.paths.foreign.concat(temps(config)),
  )
  assert.ok(
    named.some(path => path.endsWith('assistant-2')),
    'a removed realm stays closed',
  )
  for (const path of named) assert.ok(!path.includes('lost+found'), path)
})

test('an account leads to its realm, and the main realm comes first', () => {
  const configs = testConfigs([
    { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) },
  ])
  const realms = Realms.from(configs)
  assert.equal(realms.main.key, 'main')
  assert.equal(realms.ofAccount(PRIMARY_ID)?.key, 'main')
  assert.equal(realms.ofAccount(SECOND_ID)?.key, 'main')
  assert.equal(realms.ofAccount(OTHER_REALM_ID)?.key, '2')
  assert.equal(realms.ofAccount(555), undefined)
  const [, second] = configs
  assert.equal(realms.get('2')?.home.dir, second?.paths.home)
  assert.throws(() => Realms.from(configs.toReversed()), /main realm/)
})

test('a deploy does not run in the folder of another realm', async () => {
  const [main, realm] = testConfigs([
    { TELEGRAM_ALLOWED_USER_IDS: String(OTHER_REALM_ID) },
  ])
  assert.ok(realm)
  await assert.rejects(
    new Deployer(realm).run({
      slug: 'site',
      title: 'Site',
      status: 'active',
      dir: join(main.paths.workspace, 'site'),
      deploy: 'true',
      body: '',
    }),
    /another realm/,
  )
})

test('a deploy of a project without its folder is refused', async () => {
  const [config] = testConfigs([])
  mkdirSync(config.paths.workspace, { recursive: true })
  const site = join(config.paths.workspace, 'site')
  const card = {
    slug: 'site',
    title: 'Site',
    status: 'active' as const,
    dir: site,
    deploy: 'touch ran',
    body: '',
  }
  await assert.rejects(new Deployer(config).run(card), /does not exist/)
  assert.equal(existsSync(join(config.paths.workspace, 'ran')), false)
  mkdirSync(site)
  const result = await new Deployer(config).run(card)
  assert.equal(result.code, 0)
  assert.ok(existsSync(join(site, 'ran')), 'the command runs in the folder')
})
