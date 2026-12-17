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
import { foldName } from '../files.ts'
import { logger } from '../log.ts'
import type { SessionRow } from '../store.ts'
import { holdsBack, type WritableDirs } from './permissions.ts'
import { subagentPrompt } from './prompt.ts'
import {
  assistantSettings,
  executorHome,
  executorSettings,
} from './settings.ts'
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
 * The folder an executor takes its project settings from instead of the project: an empty
 * folder of the instance, which no agent writes. Settings, `.mcp.json`, skills and subagents
 * of a project run outside the sandbox or change what runs (`env`, `apiKeyHelper`, hooks), and
 * an agent can put them into any project. `CLAUDE.md` of the project is still read.
 */
export const projectSettingsRoot = (config: Config): string =>
  join(config.rootDir, 'deploy', 'project-settings')

/**
 * The policy tier of every agent process: hooks and subagents come from the gateway's plugins
 * and options only. Hooks run outside the sandbox, and a skill or a subagent can carry its own;
 * a skill of the home repository or a project is still read, without them. Any managed settings
 * of an administrator replace this tier unless they set `parentSettingsBehavior: 'merge'`: a
 * file in `/etc/claude-code`, managed settings an organization serves for the account, MDM.
 */
const POLICY = {
  strictPluginOnlyCustomization: ['agents', 'hooks'],
} satisfies Options['managedSettings']

/** The answer of the gateway's hook to a call the policy keeps for the owner. */
const HELD_BACK = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'ask',
    permissionDecisionReason: 'The gateway asks the owner.',
  },
} as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
  /**
   * Whether an executor's process may work in the folder Claude Code reports, see `folderCheck`.
   * Without it only the folder of the session is.
   */
  inFolder?: (cwd: string) => boolean
}

/** Why the turn of an executor that Claude Code started in another folder fails. */
export const STARTED_ELSEWHERE =
  'the project folder was replaced by something else while the executor was starting, and Claude Code started in another folder; the turn is dropped'

/**
 * The check of the folder an executor's process works in, decided once for the process: Claude
 * Code may `cd` later. Claude Code takes the path of its folder as text and follows it once more
 * as it starts, so a folder on the way that an agent swaps for a link in between starts it in
 * another realm's project. The folder `cwd` of the session passes, and so does one `checkFolder`
 * gives back for itself, such as a worktree a resumed conversation takes Claude Code back into;
 * `elsewhere` is called for any other.
 */
export function folderCheck(
  cwd: string,
  checkFolder: (reported: string) => string | undefined,
  elsewhere: () => void,
): (reported: string) => boolean {
  let verdict: boolean | undefined
  return reported => {
    if (verdict === undefined) {
      const checked = sameFolder(reported, cwd) ? cwd : checkFolder(reported)
      verdict = checked !== undefined && sameFolder(reported, checked)
      if (!verdict) elsewhere()
    }
    return verdict
  }
}

/**
 * True when Claude Code reports `cwd` for the folder `checked`. macOS names a folder in any
 * letter case and in either Unicode form, and Claude Code reports the spelling the disk keeps.
 */
const sameFolder = (cwd: string, checked: string): boolean =>
  foldName(cwd) === foldName(checked)

/** SDK options for one Claude Code process of the assistant or the executor profile. */
export function buildOptions(input: OptionsInput): Options {
  const { config, session } = input
  const assistant = session.kind === 'assistant'
  const env = baseEnvironment(config)
  // Skills every agent works by, the executor included, so nothing in them is about the owner.
  const plugins = [
    localPlugin(config, 'plugin-git'),
    localPlugin(config, 'plugin-apple'),
  ]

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
    // Claude Code reads the git status and recent commits of its folder outside the sandbox, by
    // the path of the folder: an agent that swaps a folder on the way for a link at that moment
    // puts another realm's repository into the first request. The executor runs git itself in
    // the sandbox and commits by the gateway's skill, so the built-in git guidance goes too.
    env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1'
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
    // As if the owner had started Claude Code in the project folder: its CLAUDE.md, while the
    // settings, servers and skills of the project stay out (see `projectSettingsRoot`).
    options.settingSources = ['user', 'project', 'local']
    options.projectConfigRoot = projectSettingsRoot(config)
    options.strictMcpConfig = true
    if (config.executor.user) {
      env.HOME = executorHome(config)
      env.USER = config.executor.user
      env.LOGNAME = config.executor.user
      delete env.TMPDIR
      options.spawnClaudeCodeProcess = spawnAsUser(
        config.executor.user,
        launcherPath(config),
      )
    }
  }

  if (config.paths.temp)
    env.CLAUDE_CODE_TMPDIR = config.paths.temp[session.kind]

  // Claude Code approves by itself a call that a skill lists in `allowed-tools`. The hook sends
  // every call the policy keeps for the owner to `canUseTool` all the same; a hook that fails
  // blocks its call.
  const configDir = assistant
    ? config.paths.assistantConfig
    : config.paths.executorConfig
  const dirs: WritableDirs = {
    // The inbox lies in the home or workspace. Use those roots for permissions because an
    // agent can replace the inbox itself.
    working: assistant ? [session.cwd, config.paths.workspace] : [session.cwd],
    own: [
      join(configDir, 'plans'),
      // Claude Code keeps the memory of a project in a folder named after the root of its git
      // repository or after the project folder, and writes it as its own; the assistant has no
      // such memory.
      ...(assistant ? [] : [join(configDir, 'projects', '*', 'memory')]),
    ],
  }
  options.hooks = {
    PreToolUse: [
      {
        hooks: [
          call =>
            Promise.resolve(
              call.hook_event_name === 'PreToolUse' &&
                holdsBack(
                  session.kind,
                  call.tool_name,
                  isRecord(call.tool_input) ? call.tool_input : {},
                  dirs,
                  config.executor.sandbox,
                )
                ? HELD_BACK
                : {},
            ),
        ],
        onFailure: 'block',
      },
    ],
  }
  if (!assistant) {
    // A prompt is stopped before it reaches the model when Claude Code started in a folder the
    // realm may not work in. A built-in command such as `/compact` runs without the hook; the
    // first message of the process tells its folder all the same (see `Sessions.spawn`).
    const inFolder =
      input.inFolder ??
      folderCheck(
        session.cwd,
        () => undefined,
        () => undefined,
      )
    options.hooks.UserPromptSubmit = [
      {
        hooks: [
          call => {
            if (inFolder(call.cwd)) return Promise.resolve({})
            return Promise.resolve({
              continue: false,
              decision: 'block' as const,
              stopReason: STARTED_ELSEWHERE,
            })
          },
        ],
        onFailure: 'block',
      },
    ]
  }

  const settings = assistant
    ? assistantSettings(config)
    : executorSettings(config)
  if (!assistant && session.ultracode) settings.ultracode = true
  options.settings = settings
  options.managedSettings = POLICY
  options.plugins = plugins
  options.env = env
  return options
}
