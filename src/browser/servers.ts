import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { McpStdioServerConfig } from '@anthropic-ai/claude-agent-sdk'

import { closedPaths } from '../agent/settings.ts'
import type { Config } from '../config.ts'
import type { SessionKind } from '../store.ts'

/**
 * The browser tools of a session: two MCP servers that Claude Code starts next to the agent.
 *
 * - `chromium`: Playwright MCP behind the proxy of `chromium.ts`. A full browser with a persistent
 *   profile; for the assistant also the password vault.
 * - `lightpanda`: Lightpanda's own MCP server with the tools that only read.
 *
 * Claude Code starts tool servers outside the sandbox of the agent, so each server runs in a box
 * of its own (bubblewrap): the whole file system read-only, the paths closed to the agent of the
 * profile hidden, its own folders writable, a process namespace of its own. A page or a tool that
 * reads a local file finds there what the agent itself may read, and writes nowhere else.
 *
 * The programs come from `.tools/` next to the code, which `scripts/tools.sh` fills.
 */

export const CHROMIUM = 'chromium'
export const LIGHTPANDA = 'lightpanda'

/**
 * Tools of Lightpanda's server that only read the page. Lightpanda offers more: clicks and forms,
 * files written to disk, scripts, its own sign-in and tools that send the page to a third-party
 * model. It is the browser for reading, so the server offers it none of those.
 */
export const LIGHTPANDA_TOOLS: readonly string[] = [
  'goto',
  'markdown',
  'html',
  'links',
  'tree',
  'interactiveElements',
  'structuredData',
  'detectForms',
  'nodeDetails',
  'findElement',
  'extract',
  'getUrl',
  'waitForSelector',
  'waitForState',
  'scroll',
  'consoleLogs',
  'popups',
]

/** Variables of the agent's environment that no browser needs. */
const HIDDEN_VARIABLES = ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']

/** Where `scripts/tools.sh` installs the programs. */
export const toolsDir = (config: Config): string =>
  join(config.rootDir, '.tools')

export interface ToolPaths {
  /** The npm prefix that holds `@playwright/mcp`. */
  playwright: string
  /** `PLAYWRIGHT_BROWSERS_PATH`: the Chromium builds. */
  browsers: string
  lightpanda: string
  /** The script of the Bitwarden client, run by Node. */
  bitwarden: string
}

export function toolPaths(config: Config): ToolPaths {
  const root = toolsDir(config)
  return {
    playwright: join(root, 'playwright'),
    browsers: join(root, 'ms-playwright'),
    lightpanda: join(root, 'lightpanda', 'lightpanda'),
    bitwarden: join(
      root,
      'bitwarden',
      'node_modules',
      '@bitwarden',
      'cli',
      'build',
      'bw.js',
    ),
  }
}

/** Which of the programs are in place. */
export function installedTools(config: Config): {
  chromium: boolean
  lightpanda: boolean
  bitwarden: boolean
} {
  const paths = toolPaths(config)
  return {
    chromium:
      existsSync(
        join(paths.playwright, 'node_modules', '@playwright', 'mcp'),
      ) && existsSync(paths.browsers),
    lightpanda: existsSync(paths.lightpanda),
    bitwarden: existsSync(paths.bitwarden),
  }
}

/** The folders a browser server of a realm and profile keeps on disk. */
export interface BrowserFolders {
  /** The Chromium profile: cookies and sign-ins. */
  profile: string
  /** Screenshots, downloads and other files the server saves; the agent reads them. */
  files: string
  /** Temporary files, the home of Chromium and the cache of the tool list. */
  work: string
  /** The data of the Bitwarden client; the assistant only. */
  bitwarden?: string
}

/**
 * The assistant keeps its profile and the vault client in the state folder, which no agent reads:
 * cookies are sign-ins. Its saved files lie in its Claude Code folder, which it reads and does not
 * write, so that it can send a downloaded ticket to the owner. The executor keeps everything in
 * its own Claude Code folder: it signs in nowhere.
 */
export function browserFolders(
  config: Config,
  kind: SessionKind,
): BrowserFolders {
  if (kind === 'assistant') {
    const base = join(config.paths.state, 'browser', config.realm)
    return {
      profile: join(base, 'profile'),
      files: join(config.paths.assistantConfig, 'browser'),
      work: join(base, 'work'),
      bitwarden: join(config.paths.state, 'bitwarden', config.realm),
    }
  }
  const base = join(config.paths.executorConfig, 'browser')
  return {
    profile: join(base, 'profile'),
    files: join(base, 'files'),
    work: join(base, 'work'),
  }
}

/** Whether servers run in a box: wherever the agents' own sandbox does. */
const boxing = (config: Config): boolean =>
  config.executor.sandbox && process.platform === 'linux'

/**
 * The arguments of bubblewrap that every box starts with: the whole file system read-only, a
 * process namespace of its own, none of the agent's tokens.
 */
export function boxArguments(): string[] {
  const args = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
  ]
  for (const name of HIDDEN_VARIABLES) args.push('--unsetenv', name)
  return args
}

/**
 * The shell script that starts a server in its box. It runs as the user of the server, which is
 * not the gateway's for an executor, and only that user can tell what it sees:
 *
 * 1. the bubblewrap arguments of every box pass on as they are;
 * 2. a closed path the user sees is hidden: a folder under an empty tmpfs, a file under
 *    `/dev/null`. One it does not see (missing, or behind a folder it may not enter) stays out,
 *    because bubblewrap cannot mount over it, and the user cannot read it anyway;
 * 3. the writable folders are created and bound writable, after the hidden paths, so that a folder
 *    inside a hidden one stays reachable;
 * 4. the rest is the command of the server.
 *
 * Arguments: `<n> <bwrap and its arguments…> <n> <closed paths…> <n> <writable folders…>
 * <command…>`, each list after the number of its items. POSIX sh has no arrays, so the script
 * builds the command line of bubblewrap at the end of its own arguments and drops what it read.
 */
export const BOX_SCRIPT = [
  'k=0',
  'n=$1; shift',
  'while [ "$n" -gt 0 ]; do set -- "$@" "$1"; shift; n=$((n - 1)); k=$((k + 1)); done',
  'n=$1; shift',
  'while [ "$n" -gt 0 ]; do',
  '  if [ -d "$1" ]; then set -- "$@" --tmpfs "$1"; k=$((k + 2))',
  '  elif [ -e "$1" ]; then set -- "$@" --ro-bind /dev/null "$1"; k=$((k + 3)); fi',
  '  shift; n=$((n - 1))',
  'done',
  'n=$1; shift',
  'while [ "$n" -gt 0 ]; do',
  '  mkdir -p -m 700 -- "$1" || exit 1',
  '  set -- "$@" --bind "$1" "$1"; k=$((k + 3)); shift; n=$((n - 1))',
  'done',
  'set -- "$@" --; k=$((k + 1))',
  'n=$(($# - k))',
  'while [ "$n" -gt 0 ]; do set -- "$@" "$1"; shift; n=$((n - 1)); done',
  'exec "$@"',
].join('\n')

/**
 * The command of a server: `command` in a box with the paths closed to the agent of `kind` hidden
 * and `writable` writable. Without the box, the command as it is.
 */
export function serverCommand(
  config: Config,
  kind: SessionKind,
  writable: readonly string[],
  command: readonly string[],
): { command: string; args: string[] } {
  const [program = '', ...rest] = command
  if (!boxing(config)) return { command: program, args: rest }
  const bwrap = ['bwrap', ...boxArguments()]
  const closed = closedPaths(config, kind)
  return {
    command: 'sh',
    args: [
      '-c',
      BOX_SCRIPT,
      'sh',
      String(bwrap.length),
      ...bwrap,
      String(closed.length),
      ...closed,
      String(writable.length),
      ...writable,
      ...command,
    ],
  }
}

/** The Chromium server of a session. */
export function chromiumServer(
  config: Config,
  kind: SessionKind,
): McpStdioServerConfig {
  const paths = toolPaths(config)
  const folders = browserFolders(config, kind)
  const vault =
    kind === 'assistant' && config.connectors.bitwarden && folders.bitwarden
      ? { account: config.connectors.bitwarden, data: folders.bitwarden }
      : undefined
  const writable = [
    folders.profile,
    folders.files,
    folders.work,
    ...(vault ? [vault.data] : []),
  ]
  const command = [
    process.execPath,
    '--disable-warning=ExperimentalWarning',
    join(config.rootDir, 'src', 'browser', 'chromium.ts'),
    '--playwright',
    paths.playwright,
    '--browsers',
    paths.browsers,
    '--profile',
    folders.profile,
    '--files',
    folders.files,
    '--work',
    folders.work,
    '--idle-minutes',
    String(config.browsers.idleMinutes),
    '--locale',
    config.assistant.language,
    ...(vault
      ? ['--bitwarden', paths.bitwarden, '--bitwarden-data', vault.data]
      : []),
  ]
  return {
    type: 'stdio',
    ...serverCommand(config, kind, writable, command),
    env: vault
      ? {
          BW_CLIENTID: vault.account.clientId,
          BW_CLIENTSECRET: vault.account.clientSecret,
          BW_PASSWORD: vault.account.password,
          ...(vault.account.server ? { BW_SERVER: vault.account.server } : {}),
        }
      : {},
  }
}

/** The Lightpanda server of a session. */
export function lightpandaServer(
  config: Config,
  kind: SessionKind,
): McpStdioServerConfig {
  const command = [
    toolPaths(config).lightpanda,
    'mcp',
    '--tools',
    LIGHTPANDA_TOOLS.join(','),
    // Pages of the internet only: not the gateway on localhost, not the private network.
    '--block-private-networks',
    '--log-level',
    'error',
  ]
  return {
    type: 'stdio',
    ...serverCommand(config, kind, [], command),
    env: { LIGHTPANDA_DISABLE_TELEMETRY: 'true' },
  }
}

/** The browser servers a session of `kind` gets: those whose programs are in place. */
export function browserServers(
  config: Config,
  kind: SessionKind,
): Record<string, McpStdioServerConfig> {
  if (!config.browsers.enabled) return {}
  const installed = installedTools(config)
  return {
    ...(installed.chromium ? { [CHROMIUM]: chromiumServer(config, kind) } : {}),
    ...(installed.lightpanda
      ? { [LIGHTPANDA]: lightpandaServer(config, kind) }
      : {}),
  }
}
