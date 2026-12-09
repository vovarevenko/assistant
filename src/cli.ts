import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { Bot } from 'grammy'

import { launcherPath } from './agent/options.ts'
import { probe } from './agent/probe.ts'
import { type Config, ConfigError, loadConfig } from './config.ts'
import { LinearApi } from './linear/api.ts'
import { LinearAuth } from './linear/auth.ts'
import { Store } from './store.ts'
import { selectLanguage } from './texts.ts'

const exec = promisify(execFile)

/**
 * Command-line helpers for the person who installs the assistant:
 *   node src/cli.ts doctor       check that everything the gateway needs is in place
 *   node src/cli.ts linear-url   print the link that installs the Linear application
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
  return new Promise((resolve, reject) => {
    const child = spawn(
      'sudo',
      ['-n', '-u', user, '--', launcherPath(config), ...command],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
    child.on('error', reject)
    child.on('exit', code => {
      if (code === 0) resolve(output.trim())
      else reject(new Error(output.trim() || `exit code ${String(code)}`))
    })
    // The launcher reads the environment from the first line of stdin; an empty line means none.
    child.stdin.end('\n')
  })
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
  mode: 'R_OK' | 'W_OK',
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

function checks(config: Config): Check[] {
  const list: Check[] = [
    {
      name: 'Data folders are writable',
      required: true,
      run: () => {
        for (const dir of [
          config.paths.state,
          config.paths.home,
          config.paths.workspace,
          config.paths.inbox,
        ]) {
          // Before the first start some folders do not exist yet: then their parent must be writable.
          let existing = dir
          while (!existsSync(existing) && dirname(existing) !== existing)
            existing = dirname(existing)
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
          const secret = join(config.rootDir, '.env')
          if (await executorMay(config, executor, secret, 'R_OK'))
            throw new Error(
              `${secret} is readable by user ${executor}: fix its mode (chmod 600)`,
            )
          return ".env is out of the executor's reach"
        },
      },
      {
        name: 'Executor can write to the workspace',
        required: true,
        run: async () => {
          const { workspace } = config.paths
          if (!(await executorMay(config, executor, workspace, 'W_OK')))
            throw new Error(`user ${executor} cannot write to ${workspace}`)
          return workspace
        },
      },
    )
  }
  if (config.linear) {
    list.push({
      name: 'Linear: agent application',
      required: false,
      run: async () => {
        const store = new Store(join(config.paths.state, 'assistant.db'))
        try {
          const auth = new LinearAuth(config, store)
          if (!auth.installed)
            throw new Error(
              'the application is not installed: run `node src/cli.ts linear-url` and open the link',
            )
          const viewer = await new LinearApi(auth).viewer()
          if (!viewer.isAssignable)
            throw new Error(
              `tasks cannot be delegated to agent "${viewer.name}" (scope app:assignable is missing)`,
            )
          return `agent "${viewer.name}", delegation is available`
        } finally {
          store.close()
        }
      },
    })
  }
  return list
}

async function doctor(config: Config): Promise<number> {
  let failed = 0
  for (const check of checks(config)) {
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
  const [command] = process.argv.slice(2)
  if (command !== 'doctor' && command !== 'linear-url') {
    console.log('Usage: node src/cli.ts <doctor | linear-url>')
    return 2
  }
  const config = loadConfig()
  selectLanguage(config.rootDir, config.assistant.language)
  switch (command) {
    case 'doctor':
      return doctor(config)
    case 'linear-url': {
      if (!config.linear)
        throw new ConfigError(
          'Linear is not configured: set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET',
        )
      const store = new Store(join(config.paths.state, 'assistant.db'))
      console.log(new LinearAuth(config, store).authorizeUrl())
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
