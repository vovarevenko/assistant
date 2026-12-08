import { join } from 'node:path'

import type { Config } from '../config.ts'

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

/** Secrets of the gateway that no agent has a reason to read. */
function gatewaySecrets(config: Config): string[] {
  return [join(config.rootDir, '.env'), config.paths.state]
}

/** Settings of the assistant profile. */
export function assistantSettings(config: Config): Record<string, unknown> {
  const secrets = gatewaySecrets(config)
  return {
    // Assistant transcripts are deleted by the gateway when a session expires, not by age.
    cleanupPeriodDays: 365,
    attribution: ATTRIBUTION,
    permissions: {
      deny: secrets.flatMap(path => [
        `Read(${absolute(path)})`,
        `Read(${absolute(path)}/**)`,
        `Edit(${absolute(path)})`,
      ]),
    },
    sandbox: sandbox(
      config,
      [config.paths.home, config.paths.workspace, config.paths.inbox],
      secrets,
    ),
  }
}

/** Settings of the executor profile. */
export function executorSettings(config: Config): Record<string, unknown> {
  // The executor may read projects and nothing of the assistant: not its notes, not its state.
  const offLimits = [
    ...gatewaySecrets(config),
    config.paths.home,
    config.paths.assistantConfig,
  ]
  return {
    // Executor transcripts belong to another unix user, so Claude Code expires them itself.
    cleanupPeriodDays: Math.max(30, config.sessions.ttlDays * 2),
    attribution: ATTRIBUTION,
    permissions: {
      deny: [
        'Read(//proc/**)',
        ...offLimits.flatMap(path => [
          `Read(${absolute(path)})`,
          `Read(${absolute(path)}/**)`,
        ]),
      ],
    },
    // Writing is limited to the session's working directory, which the sandbox allows by default.
    sandbox: sandbox(config, [], offLimits),
  }
}
