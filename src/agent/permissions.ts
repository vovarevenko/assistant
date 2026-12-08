import { realpathSync } from 'node:fs'
import { isAbsolute, sep } from 'node:path'

import { t } from '../texts.ts'

/**
 * The permission policy: what an agent does on its own and what waits for the owner.
 *
 * Claude Code decides most calls before this code runs: reading, edits inside the working
 * directories and ordinary sandboxed shell commands are approved by its own rules. What
 * reaches the gateway is the remainder, and that remainder is classified here.
 *
 * Three classes of actions:
 * 1. reading — always allowed;
 * 2. changes inside the agent's own area — allowed, reported afterwards;
 * 3. outward or irreversible actions — only after the owner confirms in Telegram.
 */
export type Verdict = 'allow' | 'ask'

/** Gateway tools of the assistant that always need the owner's confirmation. */
const CONFIRM_GATEWAY_TOOLS = new Set(['project_deploy'])

/**
 * Connectors whose tools are split into reading and changing. A tool of such a connector
 * outside its reading set changes the owner's data and waits for confirmation, whatever
 * its name, so a tool added to the server later is held back until it is listed here.
 */
const READING_TOOLS: Record<string, ReadonlySet<string>> = {
  mail: new Set(['folders', 'search', 'senders', 'read']),
}

/** Words in a connector tool name that mark an outward or irreversible action. */
const RISKY_NAME =
  /(^|_)(delete|remove|destroy|purge|send|pay|transfer|publish)(_|$)/i

/** File tools reach this code only for a path outside the session's working directories. */
const FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

const MCP_PREFIX = 'mcp__'

/** Splits `mcp__<server>__<tool>` into its parts. */
function mcpParts(
  toolName: string,
): { server: string; tool: string } | undefined {
  if (!toolName.startsWith(MCP_PREFIX)) return undefined
  const rest = toolName.slice(MCP_PREFIX.length)
  const separator = rest.indexOf('__')
  if (separator <= 0) return undefined
  return { server: rest.slice(0, separator), tool: rest.slice(separator + 2) }
}

/** True when a shell call asks to run outside the sandbox. */
function leavesSandbox(input: Record<string, unknown>): boolean {
  return input.dangerouslyDisableSandbox === true
}

const SHELL_SYNTAX = /[;&|<>`$(){}\\\n]/
/** A setup subcommand, optionally run in another folder with a single `-C <path>`. */
const REPOSITORY_SETUP =
  /^git\s+(?:-C\s+(\S+)\s+)?(?:init|clone|remote|worktree|push|branch|config)(?:\s|$)/
/** Characters of a `-C` path the shell takes as they are: no `~`, quotes or globs to expand. */
const PLAIN_PATH = /^[\w./@+-]+$/
/** Options and settings through which git can be made to run another program. */
const GIT_CODE_EXECUTION_OPTION =
  /(^|\s)(-c|--config-env|--exec|--upload-pack|--receive-pack|--global|--system)(\s|=|$)/
/** Settings are case-insensitive in git; options are not, and `-C` is not `-c`. */
const GIT_CODE_EXECUTION_SETTING =
  /ext::|core\.|alias\.|credential\.|\.helper|filter\.|hooksPath/i

/** True when `path` is the project folder or lies inside it, symbolic links followed. */
function insideProject(path: string, projectDir: string): boolean {
  try {
    const root = realpathSync(projectDir)
    const target = realpathSync(path)
    return target === root || target.startsWith(`${root}${sep}`)
  } catch {
    return false
  }
}

/**
 * The sandbox protects `.git/config` and the `.git` folder itself, so the git commands
 * that set a repository up (init, clone, remote, worktree, push -u, local config) cannot
 * run inside it. They are routine and stay inside the project, so an executor may run
 * them without the owner — but only as one plain command: no chaining, no substitution,
 * and none of the options through which git executes other programs. `git -C <path>`
 * passes only with an absolute path inside `projectDir`: elsewhere it would act on a
 * repository that is not the project's.
 */
export function isRepositorySetupCommand(
  command: string,
  projectDir?: string,
): boolean {
  const text = command.trim()
  const match = REPOSITORY_SETUP.exec(text)
  if (
    !match ||
    SHELL_SYNTAX.test(text) ||
    GIT_CODE_EXECUTION_OPTION.test(text) ||
    GIT_CODE_EXECUTION_SETTING.test(text)
  )
    return false
  const folder = match[1]
  if (folder === undefined) return true
  return (
    projectDir !== undefined &&
    PLAIN_PATH.test(folder) &&
    isAbsolute(folder) &&
    insideProject(folder, projectDir)
  )
}

/** Policy for the assistant profile. */
export function classifyAssistantCall(
  toolName: string,
  input: Record<string, unknown> = {},
): Verdict {
  const mcp = mcpParts(toolName)
  if (mcp) {
    if (mcp.server === 'assistant')
      return CONFIRM_GATEWAY_TOOLS.has(mcp.tool) ? 'ask' : 'allow'
    const reading = READING_TOOLS[mcp.server]
    if (reading) return reading.has(mcp.tool) ? 'allow' : 'ask'
    return RISKY_NAME.test(mcp.tool) ? 'ask' : 'allow'
  }
  // A sandboxed command that a built-in safety check held back still runs inside the sandbox.
  if (toolName === 'Bash') return leavesSandbox(input) ? 'ask' : 'allow'
  return FILE_TOOLS.has(toolName) ? 'ask' : 'allow'
}

/**
 * Policy for the executor profile. With the sandbox switched off in the configuration,
 * the unix user boundary is the only guard, and shell commands are not held back.
 * `projectDir` is the folder of the session's project.
 */
export function classifyExecutorCall(
  toolName: string,
  input: Record<string, unknown> = {},
  sandbox = true,
  projectDir?: string,
): Verdict {
  const mcp = mcpParts(toolName)
  if (mcp) return mcp.server === 'bridge' ? 'allow' : 'ask'
  if (toolName === 'Bash') {
    if (!sandbox || !leavesSandbox(input)) return 'allow'
    return typeof input.command === 'string' &&
      isRepositorySetupCommand(input.command, projectDir)
      ? 'allow'
      : 'ask'
  }
  return FILE_TOOLS.has(toolName) ? 'ask' : 'allow'
}

const PREVIEW_LIMIT = 900

/** Human-readable description of a tool call for the confirmation message. */
export function describeCall(
  toolName: string,
  input: Record<string, unknown>,
): string {
  const command = typeof input.command === 'string' ? input.command : undefined
  const path = typeof input.file_path === 'string' ? input.file_path : undefined
  const detail = command ?? path ?? JSON.stringify(input, null, 1)
  const clipped =
    detail.length > PREVIEW_LIMIT
      ? `${detail.slice(0, PREVIEW_LIMIT)}…`
      : detail
  const note =
    toolName === 'Bash' && leavesSandbox(input)
      ? ` (${t('approval.unsandboxed')})`
      : ''
  return `${toolName}${note}\n${clipped}`
}
