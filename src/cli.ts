import { execFile } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { Bot } from 'grammy'

import { launcherPath } from './agent/options.ts'
import { probe } from './agent/probe.ts'
import { executorHome } from './agent/settings.ts'
import { runAsUser } from './agent/spawn.ts'
import {
  type CheckResult,
  checkServer,
  type ToolCall,
} from './browser/check.ts'
import {
  browserFolders,
  browserServers,
  CHROMIUM,
  installedTools,
  LIGHTPANDA,
  toolPaths,
} from './browser/servers.ts'
import { hostsOf, Vault } from './browser/vault.ts'
import { type Config, ConfigError, loadConfigs, MAIN_REALM } from './config.ts'
import { realWithin } from './files.ts'
import { gitEnvironment } from './home.ts'
import { LinearApi } from './linear/api.ts'
import { LinearAuth } from './linear/auth.ts'
import { linearUrl } from './linear/paths.ts'
import { MusicAccounts } from './music/accounts.ts'
import { API_ORIGIN } from './music/api.ts'
import { DeveloperTokens } from './music/developer.ts'
import { folderPath, Projects } from './projects.ts'
import { readSessions, Store } from './store.ts'
import { selectLanguage } from './texts.ts'

const exec = promisify(execFile)

/**
 * Command-line helpers for the person who installs the assistant:
 *   node src/cli.ts doctor              check that everything the gateway needs is in place
 *   node src/cli.ts linear-url [realm]  print the link that installs the Linear application of
 *                                       a realm: the main one, or the number of its realm file
 */

interface Check {
  name: string
  /** Required checks decide the exit code; optional ones only inform. */
  required: boolean
  run(): Promise<string> | string
}

function runAsExecutor(
  config: Config,
  user: string,
  command: string[],
): Promise<string> {
  return runAsUser(user, launcherPath(config), command)
}

/**
 * Whether the executor user has the access `mode` to `path`. The kernel answers through
 * access(2) instead of `test`: the `test` of uutils coreutils, which newer Ubuntu releases
 * ship, ignores supplementary groups, and the executor reaches the workspace through one.
 */
function executorMay(
  config: Config,
  user: string,
  path: string,
  mode: 'R_OK' | 'W_OK' | 'X_OK',
): Promise<boolean> {
  return runAsExecutor(config, user, [
    process.execPath,
    '-e',
    `fs.accessSync(process.argv[1], fs.constants.${mode})`,
    path,
  ]).then(
    () => true,
    () => false,
  )
}

/**
 * The folder, or its nearest parent that is there. Before the first start some folders do not
 * exist yet: then it is their parent that must be writable.
 */
function nearestExisting(dir: string): string {
  let existing = dir
  while (!existsSync(existing) && dirname(existing) !== existing)
    existing = dirname(existing)
  return existing
}

/** The setgid bit of a folder: what is made in it takes its group. */
const SETGID = 0o2000

/** Where an administrator keeps managed settings of Claude Code on this system. */
const MANAGED_SETTINGS_DIR =
  process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode'
    : '/etc/claude-code'

/** Files of managed settings of Claude Code: the main one and the additions in its folder. */
function managedSettingsFiles(): string[] {
  const drops = join(MANAGED_SETTINGS_DIR, 'managed-settings.d')
  return [
    join(MANAGED_SETTINGS_DIR, 'managed-settings.json'),
    ...(existsSync(drops)
      ? readdirSync(drops)
          .filter(name => name.endsWith('.json'))
          .map(name => join(drops, name))
      : []),
  ].filter(file => existsSync(file))
}

/** The checks of the instance. `configs` holds the configuration of every realm, the main one first. */
function checks(config: Config, configs: Config[]): Check[] {
  const list: Check[] = [
    {
      name: 'Data folders are writable',
      required: true,
      run: () => {
        for (const dir of [
          config.paths.state,
          ...configs.flatMap(({ paths }) => [
            paths.home,
            paths.workspace,
            paths.inbox,
          ]),
        ]) {
          const existing = nearestExisting(dir)
          try {
            accessSync(existing, constants.W_OK)
          } catch {
            throw new Error(`no write access to ${existing}`)
          }
        }
        return config.paths.data
      },
    },
    {
      name: 'Telegram: bot token and threaded mode',
      required: true,
      run: async () => {
        const bot = new Bot(config.telegram.token)
        const me = await bot.api.getMe()
        const topics = me.has_topics_enabled
          ? 'threads are on'
          : 'threads are off, the gateway turns them on at startup'
        return `@${me.username ?? me.first_name}, ${topics}`
      },
    },
    {
      name: 'Claude Code: subscription sign-in',
      required: true,
      run: async () => {
        const result = await probe(config)
        if (!result.ok) throw new Error(result.text)
        return `the model answered: ${result.text}`
      },
    },
    {
      name: 'git',
      required: true,
      run: async () => (await exec('git', ['--version'])).stdout.trim(),
    },
    {
      name: 'GitHub CLI (needed to work with repositories)',
      required: false,
      run: async () =>
        (await exec('gh', ['--version'])).stdout.split('\n')[0] ?? '',
    },
  ]

  if (config.executor.sandbox && process.platform === 'linux') {
    list.push({
      name: 'Sandbox: bubblewrap and socat',
      required: true,
      run: async () => {
        await exec('socat', ['-V'])
        // Claude Code's sandbox creates one more user namespace inside bwrap; `unshare` stands in for it.
        await exec('bwrap', [
          '--ro-bind',
          '/',
          '/',
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--unshare-pid',
          '--',
          'unshare',
          '--user',
          '--map-root-user',
          'true',
        ])
        return 'bwrap and a user namespace inside it run as the current user'
      },
    })
  }
  const executor = config.executor.user
  if (executor) {
    list.push(
      {
        name: `Executor: runs as user ${executor}`,
        required: true,
        run: async () => {
          const who = await runAsExecutor(config, executor, [
            '/usr/bin/id',
            '-un',
          ])
          if (who !== executor) throw new Error(`the command ran as "${who}"`)
          return 'sudo and the launcher work'
        },
      },
      {
        name: "Executor cannot read the assistant's secrets",
        required: true,
        run: async () => {
          const files = config.paths.secrets.filter(
            path => path !== config.paths.state,
          )
          for (const secret of files) {
            // oxlint-disable-next-line no-await-in-loop -- the first readable file ends the check
            const readable = await executorMay(config, executor, secret, 'R_OK')
            if (readable)
              throw new Error(
                `${secret} is readable by user ${executor}: fix its mode (chmod 600)`,
              )
          }
          return `${files.map(file => basename(file)).join(', ')} out of the executor's reach`
        },
      },
      {
        name: 'Executor can write to the workspace',
        required: true,
        run: async () => {
          const all = configs.map(({ paths }) => paths.workspace)
          const workspaces = all.filter(workspace => existsSync(workspace))
          await Promise.all(
            workspaces.map(async workspace => {
              if (!(await executorMay(config, executor, workspace, 'W_OK')))
                throw new Error(`user ${executor} cannot write to ${workspace}`)
            }),
          )
          // A workspace the gateway has yet to make takes the group of the folder above it when
          // that folder is setgid: the executor must pass through it and share its group.
          const later = all.filter(workspace => !existsSync(workspace))
          const groups =
            later.length > 0
              ? (await runAsExecutor(config, executor, ['id', '-G'])).split(
                  /\s+/,
                )
              : []
          await Promise.all(
            later.map(async workspace => {
              const parent = nearestExisting(workspace)
              const { gid, mode } = statSync(parent)
              if (
                !(await executorMay(config, executor, parent, 'X_OK')) ||
                (mode & SETGID) === 0 ||
                !groups.includes(String(gid))
              )
                throw new Error(
                  `user ${executor} will not reach ${workspace}: ${parent} must be setgid, of a group of ${executor} and open to it, see REALMS_DIR in README.md`,
                )
            }),
          )
          return `${workspaces.join(', ')}${later.length > 0 ? `; ${String(later.length)} made at start` : ''}`
        },
      },
    )
  }
  if (executor) {
    // The executor user has no git identity of its own on a server built by bootstrap.sh.
    const anonymous = configs.filter(
      own => !(own.executor.gitName && own.executor.gitEmail),
    )
    if (anonymous.length > 0)
      list.push({
        name: 'Executors have a commit author',
        required: false,
        run: async () => {
          await runAsUser(
            executor,
            launcherPath(config),
            ['git', 'config', '--global', '--get', 'user.email'],
            { env: { HOME: executorHome(config) } },
          ).catch(() => {
            throw new Error(
              `realms ${anonymous.map(own => own.realm).join(', ')}: set GIT_USER_NAME and GIT_USER_EMAIL, else commits of their executors fail`,
            )
          })
          return `user ${executor} has one in its git settings`
        },
      })
  }
  const managed = managedSettingsFiles()
  if (managed.length > 0)
    list.push({
      name: 'Managed settings of Claude Code keep the hook ban of the gateway',
      required: true,
      run: () => {
        const replacing = managed.filter(file => {
          try {
            const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
            return !(
              typeof parsed === 'object' &&
              parsed !== null &&
              'parentSettingsBehavior' in parsed &&
              parsed.parentSettingsBehavior === 'merge'
            )
          } catch {
            return true
          }
        })
        if (replacing.length > 0)
          throw new Error(
            `${replacing.join(', ')} replace the managed settings of the gateway: add "parentSettingsBehavior": "merge" to each`,
          )
        return managed.join(', ')
      },
    })
  // The gateway clones a home repository at its start and does not start while it cannot.
  const toClone = configs.filter(
    own => own.home.repo && !existsSync(join(own.paths.home, '.git')),
  )
  if (toClone.length > 0) {
    list.push({
      name: 'Home repositories can be cloned',
      required: true,
      run: async () => {
        await Promise.all(
          toClone.map(async own =>
            exec('git', ['ls-remote', '--heads', own.home.repo ?? ''], {
              env: gitEnvironment(own),
              timeout: 60_000,
            }).catch((error: unknown) => {
              throw new Error(
                `realm ${own.realm}: ${error instanceof Error ? error.message : String(error)}`,
              )
            }),
          ),
        )
        return toClone.map(own => own.realm).join(', ')
      },
    })
  }
  // A file next to `.env` that is not a realm file stops the configuration before any check.
  if (configs.length > 1) {
    list.push({
      name: 'Realms',
      required: false,
      run: () =>
        configs
          .map(
            own =>
              `${own.realm} (accounts: ${String(own.telegram.allowedUserIds.length)}, home ${own.paths.home})`,
          )
          .join('; '),
    })
    list.push({
      name: 'Projects of the main realm lie in its workspace',
      required: false,
      run: () => {
        // With other realms only the workspace of the main realm is closed to them. The rule is
        // the one an executor start applies: no name on the way leaves the workspace.
        const outside = (dir: string): boolean =>
          realWithin(folderPath(dir), config.paths.workspace) === undefined
        const found = new Projects(config)
          .list()
          .filter(card => outside(card.dir))
          .map(card => `${card.slug} (${card.dir})`)
        // A session remembers its folder after the card was moved on.
        const db = join(config.paths.state, 'assistant.db')
        if (existsSync(db))
          for (const session of readSessions(db, MAIN_REALM))
            if (session.kind === 'executor' && outside(session.cwd))
              found.push(`session ${session.title} (${session.cwd})`)
        if (found.length > 0)
          throw new Error(
            `${[...new Set(found)].join(', ')}: the other realms read these folders and executors no longer start there; move them into ${config.paths.workspace} and delete the sessions with /delete`,
          )
        return config.paths.workspace
      },
    })
  }
  // Every realm whose file configures Linear has an application of its own.
  for (const own of configs) {
    if (!own.linear) continue
    const isMain = own.realm === MAIN_REALM
    list.push({
      name: isMain
        ? 'Linear: agent application'
        : `Linear of realm ${own.realm}: agent application`,
      required: false,
      run: async () => {
        const store = new Store(join(config.paths.state, 'assistant.db'))
        try {
          const auth = new LinearAuth(own, store)
          if (!auth.installed)
            throw new Error(
              `the application is not installed: run \`node src/cli.ts linear-url${isMain ? '' : ` ${own.realm}`}\` and open the link`,
            )
          const viewer = await new LinearApi(auth).viewer()
          if (!viewer.isAssignable)
            throw new Error(
              `tasks cannot be delegated to agent "${viewer.name}" (scope app:assignable is missing)`,
            )
          const webhook = own.linear?.webhookSecret
            ? `webhook ${linearUrl(own, 'webhook')}`
            : 'no LINEAR_WEBHOOK_SECRET, tasks come with the sync only'
          return `agent "${viewer.name}", delegation is available; ${webhook}`
        } finally {
          store.close()
        }
      },
    })
  }
  const musicKey = config.appleMusic
  if (musicKey) {
    list.push({
      name: 'Apple Music: MusicKit key',
      required: false,
      run: async () => {
        const developer = new DeveloperTokens(musicKey)
        const response = await fetch(`${API_ORIGIN}/v1/storefronts/us`, {
          headers: { Authorization: `Bearer ${developer.api()}` },
          signal: AbortSignal.timeout(15_000),
        })
        if (!response.ok)
          throw new Error(
            `Apple Music answered ${String(response.status)} to the developer token: check APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID and that MusicKit is on for the key`,
          )
        const store = new Store(join(config.paths.state, 'assistant.db'))
        try {
          const accounts = new MusicAccounts(store)
          const connected = configs
            .filter(own => accounts.get(own.realm) !== undefined)
            .map(own => own.realm)
          const page = config.http.baseUrl.startsWith('https://')
            ? ''
            : `; without PUBLIC_URL the sign-in page opens only at ${config.http.baseUrl} on this machine`
          return `the key is accepted; libraries connected in realms: ${connected.join(', ') || 'none'}${page}`
        } finally {
          store.close()
        }
      },
    })
  }
  list.push(...browserChecks(config, configs))
  return list
}

/** The page the browser checks open. */
const CHECK_PAGE = 'https://example.com/'

/** The calls that open the check page in a browser and read it back. */
const browserCalls: Record<string, ToolCall[]> = {
  [CHROMIUM]: [{ name: 'browser_navigate', arguments: { url: CHECK_PAGE } }],
  [LIGHTPANDA]: [
    { name: 'goto', arguments: { url: CHECK_PAGE } },
    { name: 'getUrl' },
  ],
}

/** What a browser server answered to the check calls, or why it failed. */
function readsPage(result: CheckResult): string {
  const failed = result.calls.find(call => call.isError)
  if (failed) throw new Error(failed.text.slice(0, 400))
  if (!result.calls.some(call => call.text.includes('example.com')))
    throw new Error(
      `the page did not open: ${result.calls.map(call => call.text).join(' ')}`,
    )
  return `opens ${CHECK_PAGE} (${String(result.tools.length)} tools)`
}

/**
 * The browsers of the assistant and of the executor, started as Claude Code starts them, and the
 * password vault of every realm that has one.
 */
function browserChecks(config: Config, configs: Config[]): Check[] {
  if (!config.browsers.enabled) return []
  const installed = installedTools(config)
  if (!installed.chromium && !installed.lightpanda)
    return [
      {
        name: 'Browsers',
        required: false,
        run: () => {
          throw new Error(
            'not installed: run scripts/tools.sh as the gateway user (docs/browser.md)',
          )
        },
      },
    ]
  const list: Check[] = []
  const executor = config.executor.user
  for (const [name, server] of Object.entries(
    browserServers(config, 'assistant'),
  )) {
    const calls = browserCalls[name] ?? []
    list.push({
      name: `Browser ${name} of the assistant`,
      required: false,
      run: async () => readsPage(await checkServer(server, calls)),
    })
  }
  for (const [name, server] of Object.entries(
    browserServers(config, 'executor'),
  )) {
    const calls = browserCalls[name] ?? []
    list.push({
      name: `Browser ${name} of the executor`,
      required: false,
      run: async () => {
        if (!executor) return readsPage(await checkServer(server, calls))
        const output = await runAsUser(
          executor,
          launcherPath(config),
          [
            process.execPath,
            '--disable-warning=ExperimentalWarning',
            join(config.rootDir, 'src', 'browser', 'check.ts'),
            JSON.stringify(server),
            JSON.stringify(calls),
          ],
          { timeout: 180_000 },
        )
        // The result is the last line; warnings of Node may come before it.
        return readsPage(
          JSON.parse(output.split('\n').at(-1) ?? '{}') as CheckResult,
        )
      },
    })
  }
  for (const own of configs) {
    const account = own.connectors.bitwarden
    const appData = browserFolders(own, 'assistant').bitwarden
    if (!account || !appData) continue
    list.push({
      name:
        own.realm === MAIN_REALM
          ? 'Bitwarden'
          : `Bitwarden of realm ${own.realm}`,
      required: false,
      run: async () => {
        if (!installed.bitwarden)
          throw new Error(
            'the client is not installed: run scripts/tools.sh as the gateway user',
          )
        mkdirSync(appData, { recursive: true, mode: 0o700 })
        const items = await new Vault({
          ...account,
          command: [process.execPath, toolPaths(own).bitwarden],
          appData,
        }).items()
        const bare = items.filter(item => hostsOf(item.uris).length === 0)
        return `${String(items.length)} logins${bare.length > 0 ? `; without a website, so never typed: ${bare.map(item => `"${item.name}"`).join(', ')}` : ''}`
      },
    })
  }
  return list
}

async function doctor(config: Config, configs: Config[]): Promise<number> {
  let failed = 0
  for (const check of checks(config, configs)) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each result is printed as soon as its check ends
      console.log(`✓ ${check.name}: ${await check.run()}`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (check.required) failed += 1
      console.log(`${check.required ? '✗' : '–'} ${check.name}: ${reason}`)
    }
  }
  console.log(
    failed === 0
      ? '\nEverything required is in place.'
      : `\nRequired checks failed: ${String(failed)}.`,
  )
  return failed === 0 ? 0 : 1
}

async function main(): Promise<number> {
  const [command, realm = MAIN_REALM] = process.argv.slice(2)
  if (command !== 'doctor' && command !== 'linear-url') {
    console.log('Usage: node src/cli.ts <doctor | linear-url [realm]>')
    return 2
  }
  const configs = loadConfigs()
  // The settings of the instance are those of the main realm, which comes first.
  const [config] = configs
  selectLanguage(config.rootDir, config.assistant.language)
  switch (command) {
    case 'doctor':
      return doctor(config, configs)
    case 'linear-url': {
      const own = configs.find(candidate => candidate.realm === realm)
      if (!own)
        throw new ConfigError(
          `There is no realm "${realm}": name the number of a realm file, or nothing for the main realm`,
        )
      if (!own.linear)
        throw new ConfigError(
          `Linear is not configured in ${realm === MAIN_REALM ? '.env' : `.env.${realm}`}: set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET`,
        )
      const store = new Store(join(config.paths.state, 'assistant.db'))
      console.log(new LinearAuth(own, store).authorizeUrl())
      store.close()
      return 0
    }
    default:
      return 2
  }
}

main().then(
  code => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  },
)
