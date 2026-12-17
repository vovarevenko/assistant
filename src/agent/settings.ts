import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Config } from '../config.ts'
import { writableOutbox } from '../outbox.ts'
import type { SessionKind } from '../store.ts'

/**
 * Claude Code settings of the two profiles. They are passed to every process inline, in the
 * "flag settings" layer, which the sandbox options are honoured from and which a project's
 * own `.claude/settings.json` cannot weaken.
 */

/** Hosts that sandboxed shell commands may reach without asking: source hosting and package registries. */
const BASE_DOMAINS = [
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'nodejs.org',
]

/** Environment variables that sandboxed commands never see. */
export const SANDBOX_HIDDEN_VARIABLES = ['CLAUDE_CODE_OAUTH_TOKEN']

/**
 * Commits carry no trailer: the `commit` skill forbids them, and without this setting
 * Claude Code's own instructions ask for a `Co-Authored-By` line in every commit message.
 */
const ATTRIBUTION = { commit: '' }

/** Permission rules address absolute paths with a leading double slash. */
const absolute = (path: string) => `/${path}`

function sandbox(
  config: Config,
  allowWrite: string[],
  denyRead: string[],
): Record<string, unknown> {
  return {
    enabled: config.executor.sandbox,
    // On the server a missing sandbox must stop the session instead of silently running without it.
    failIfUnavailable: config.executor.sandbox && process.platform === 'linux',
    autoAllowBashIfSandboxed: true,
    // A command that cannot run inside the sandbox is not refused outright:
    // the request reaches the permission callback, and the owner decides in Telegram.
    allowUnsandboxedCommands: true,
    filesystem: { allowWrite, denyRead },
    network: {
      allowedDomains: [...BASE_DOMAINS, ...config.executor.extraDomains],
      strictAllowlist: true,
    },
    // The subscription token lives in the environment of the Claude Code process.
    // Commands it runs inside the sandbox, project scripts included, do not get it.
    credentials: {
      envVars: SANDBOX_HIDDEN_VARIABLES.map(name => ({ name, mode: 'deny' })),
    },
  }
}

/** The home folder of the executor's unix user: the gateway's own when there is no separate one. */
export const executorHome = (config: Config): string =>
  config.executor.user ? `/home/${config.executor.user}` : homedir()

/**
 * Where Claude Code of a unix user keeps the logs of the tool servers it starts, with what the
 * tools returned. Every realm shares the two unix users, and no agent needs the logs.
 */
const claudeCache = (home: string): string =>
  process.platform === 'darwin'
    ? join(home, 'Library', 'Caches', 'claude-cli-nodejs')
    : join(home, '.cache', 'claude-cli-nodejs')

/**
 * What an agent of the profile never reads: the secrets of the gateway, everything that belongs
 * to the other realms and the logs of tool servers, and for the executor the assistant's notes
 * and state as well. Every path here is literal and reaches the model as part of the sandbox
 * description, so the folders of a realm are named by its number and nothing else.
 */
export function closedPaths(config: Config, kind: SessionKind): string[] {
  const offLimits = [
    ...config.paths.secrets,
    ...config.paths.foreign,
    ...new Set([homedir(), executorHome(config)].map(claudeCache)),
  ]
  if (kind === 'assistant') return offLimits
  return [
    ...offLimits,
    config.paths.home,
    config.paths.assistantConfig,
    ...(config.paths.temp ? [config.paths.temp.assistant] : []),
  ]
}

/**
 * The environment of every process of the unix user, other realms' sessions included, is
 * readable under `/proc`. Shell commands see only their own processes there: the sandbox gives
 * them a process namespace of their own.
 */
export const PROCESSES = '/proc'

/** Deny rules for paths an agent neither reads nor writes. An `Edit` rule closes them to the sandbox too. */
const closedRules = (paths: readonly string[]): string[] =>
  paths.flatMap(path => [
    `Read(${absolute(path)})`,
    `Read(${absolute(path)}/**)`,
    `Edit(${absolute(path)})`,
    `Edit(${absolute(path)}/**)`,
  ])

/**
 * Deny rules for the code of the instance, which an agent reads and never writes. An `Edit` rule
 * closes a path to writes of the sandbox too.
 */
const codeRules = (config: Config): string[] =>
  config.paths.code.flatMap(path => [
    `Edit(${absolute(path)})`,
    `Edit(${absolute(path)}/**)`,
  ])

/** Settings of the assistant profile. */
export function assistantSettings(config: Config): Record<string, unknown> {
  const closed = closedPaths(config, 'assistant')
  // The gateway commits the home repository and runs git there outside the sandbox. An agent
  // that could write `.git` (a `commondir`, an `alternates` file, a link) would point that git
  // at another repository, so the assistant reads its `.git` and never writes it.
  const history = join(config.paths.home, '.git')
  return {
    // Assistant transcripts are deleted by the gateway when a session expires, not by age.
    cleanupPeriodDays: 365,
    attribution: ATTRIBUTION,
    permissions: {
      deny: [
        `Read(${absolute(PROCESSES)}/**)`,
        ...closedRules(closed),
        ...codeRules(config),
        `Edit(${absolute(history)})`,
        `Edit(${absolute(history)}/**)`,
      ],
    },
    sandbox: sandbox(
      config,
      [config.paths.home, config.paths.workspace, config.paths.inbox],
      closed,
    ),
  }
}

/** Settings of the executor profile. */
export function executorSettings(config: Config): Record<string, unknown> {
  // The executor may read projects and nothing of the assistant: not its notes, not its state.
  const closed = closedPaths(config, 'executor')
  return {
    // Executor transcripts belong to another unix user, so Claude Code expires them itself.
    cleanupPeriodDays: Math.max(30, config.sessions.ttlDays * 2),
    attribution: ATTRIBUTION,
    permissions: {
      deny: [
        `Read(${absolute(PROCESSES)}/**)`,
        ...closedRules(closed),
        ...codeRules(config),
      ],
    },
    // Writing is limited to the session's working directory, which the sandbox allows by default,
    // and the outbox, where a project's own commands leave messages for the owner's threads.
    sandbox: sandbox(config, writableOutbox(config), closed),
  }
}
