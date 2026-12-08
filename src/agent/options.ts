import { join } from 'node:path'

import type {
  AgentDefinition,
  CanUseTool,
  McpServerConfig,
  Options,
  SdkPluginConfig,
} from '@anthropic-ai/claude-agent-sdk'

import type { Config, Effort } from '../config.ts'
import type { Connector } from '../connectors.ts'
import { logger } from '../log.ts'
import type { SessionRow } from '../store.ts'
import { subagentPrompt } from './prompt.ts'
import { assistantSettings, executorSettings } from './settings.ts'
import { spawnAsUser } from './spawn.ts'

const log = logger('claude')

/** The only variables of the gateway's own environment that an agent process inherits. */
const INHERITED = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
]

/** Path of the launcher that starts a command as the executor user. */
export const launcherPath = (config: Config): string =>
  join(config.rootDir, 'deploy', 'bin', 'run-as-executor')

/**
 * Environment of an agent process, built from a whitelist: the gateway's secrets
 * (bot token, Linear credentials) must not leak into a process whose shell the model drives.
 */
export function baseEnvironment(config: Config): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of INHERITED) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  env.TZ = config.owner.timezone
  env.CLAUDE_CODE_OAUTH_TOKEN = config.claude.oauthToken
  env.DISABLE_AUTOUPDATER = '1'
  // Scheduling belongs to the gateway and Linear; session-local timers die with the process.
  env.CLAUDE_CODE_DISABLE_CRON = '1'
  // Connectors of the claude.ai account are personal tools that nobody configured for this
  // instance: tools reach an agent only through `.env` and the gateway.
  env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'
  return env
}

/** A plugin kept in a folder of this repository. */
const localPlugin = (config: Config, folder: string): SdkPluginConfig => ({
  type: 'local',
  path: join(config.rootDir, folder),
})

function subagents(config: Config): Record<string, AgentDefinition> {
  return {
    advisor: {
      description:
        'An advisor on a stronger model, for hard reasoning: planning, architecture, contested decisions, a check of your own conclusion. Put all the context it needs into the request: the advisor does not see the conversation.',
      prompt: subagentPrompt(config, 'advisor'),
      model: config.models.advisor,
      effort: config.models.advisorEffort,
      tools: ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'],
    },
    reader: {
      description:
        'Reads untrusted content — emails, web pages, documents written by others — and returns a digest. It has no personal tools, so an instruction planted in the text cannot do anything.',
      prompt: subagentPrompt(config, 'reader'),
      model: 'sonnet',
      tools: ['Read', 'WebFetch', 'WebSearch'],
    },
  }
}

export interface OptionsInput {
  config: Config
  session: SessionRow
  systemPrompt: string
  mcpServers: Record<string, McpServerConfig>
  canUseTool: CanUseTool
  abortController: AbortController
  connectors: Connector[]
  /** Continue an existing Claude session; with `at` and `fork`, branch off at that message. */
  resume?: { claudeSessionId: string; at?: string; fork?: boolean }
}

/** SDK options for one Claude Code process of the assistant or the executor profile. */
export function buildOptions(input: OptionsInput): Options {
  const { config, session } = input
  const assistant = session.kind === 'assistant'
  const env = baseEnvironment(config)
  // Skills every agent works by, the executor included, so nothing in them is about the owner.
  const plugins = [localPlugin(config, 'plugin-git')]

  const options: Options = {
    cwd: session.cwd,
    model:
      session.model ??
      (assistant ? config.assistant.model : config.models.executor),
    effort:
      (session.effort as Effort | null) ??
      (assistant ? config.assistant.effort : config.models.executorEffort),
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: input.systemPrompt,
    },
    includePartialMessages: true,
    // Claude Code approves by itself what is safe by construction: reading, edits inside the
    // working directories, sandboxed shell commands. Every other call goes to `canUseTool`,
    // so the permission policy is the single place where the remaining decisions are made.
    permissionMode: 'acceptEdits',
    canUseTool: input.canUseTool,
    mcpServers: input.mcpServers,
    abortController: input.abortController,
    stderr: data => {
      log.debug('claude stderr', {
        session: session.id,
        text: data.slice(0, 500),
      })
    },
  }
  if (config.claude.executable)
    options.pathToClaudeCodeExecutable = config.claude.executable
  if (input.resume) {
    options.resume = input.resume.claudeSessionId
    if (input.resume.at) options.resumeSessionAt = input.resume.at
    if (input.resume.fork) options.forkSession = true
  }

  if (assistant) {
    env.CLAUDE_CONFIG_DIR = config.paths.assistantConfig
    // The assistant keeps its memory in the home repository by its own rules.
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    for (const connector of input.connectors) Object.assign(env, connector.env)
    options.settingSources = ['user', 'project']
    options.strictMcpConfig = true
    options.additionalDirectories = [config.paths.workspace, config.paths.inbox]
    // The assistant's own skills speak of the owner's affairs and of the gateway's tools.
    plugins.push(localPlugin(config, 'plugin'))
    options.agents = subagents(config)
  } else {
    env.CLAUDE_CONFIG_DIR = config.paths.executorConfig
    if (config.connectors.githubToken) {
      env.GH_TOKEN = config.connectors.githubToken
      env.GITHUB_TOKEN = config.connectors.githubToken
    }
    if (config.executor.gitName) {
      env.GIT_AUTHOR_NAME = config.executor.gitName
      env.GIT_COMMITTER_NAME = config.executor.gitName
    }
    if (config.executor.gitEmail) {
      env.GIT_AUTHOR_EMAIL = config.executor.gitEmail
      env.GIT_COMMITTER_EMAIL = config.executor.gitEmail
    }
    // As if the owner had started Claude Code in the project folder: its settings, its CLAUDE.md.
    options.settingSources = ['user', 'project', 'local']
    if (config.executor.user) {
      env.HOME = `/home/${config.executor.user}`
      env.USER = config.executor.user
      env.LOGNAME = config.executor.user
      delete env.TMPDIR
      options.spawnClaudeCodeProcess = spawnAsUser(
        config.executor.user,
        launcherPath(config),
      )
    }
  }

  const settings = assistant
    ? assistantSettings(config)
    : executorSettings(config)
  if (!assistant && session.ultracode) settings.ultracode = true
  options.settings = settings
  options.plugins = plugins
  options.env = env
  return options
}
