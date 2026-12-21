import { sep } from 'node:path'

import { SUBMIT_TOOL } from '../browser/proxy.ts'
import { CHROMIUM, LIGHTPANDA, LIGHTPANDA_TOOLS } from '../browser/servers.ts'
import { plain, realWithin } from '../files.ts'
import type { SessionKind } from '../store.ts'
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
  subscriptions: new Set(['list_calendars', 'list_events']),
  // Creating a playlist and adding to one change the owner's library, and the API of Apple
  // Music has no way to delete a playlist or a track from it.
  music: new Set([
    'status',
    'connect',
    'search',
    'library',
    'playlist_tracks',
    'recent',
    'recommendations',
  ]),
  // Lightpanda is the browser for reading; its server offers nothing else.
  [LIGHTPANDA]: new Set(LIGHTPANDA_TOOLS),
}

/**
 * The browser call that acts on behalf of the owner: a click that pays, books, sends or
 * publishes. Every other Chromium call stays inside the browser or only reads, signing in with
 * the vault included, and runs on its own.
 */
const isSubmit = (mcp: { server: string; tool: string }): boolean =>
  mcp.server === CHROMIUM && mcp.tool === SUBMIT_TOOL

/** Verdict on a browser call for either profile, or undefined when the call is not one. */
function browserVerdict(mcp: {
  server: string
  tool: string
}): Verdict | undefined {
  if (mcp.server === CHROMIUM) return isSubmit(mcp) ? 'ask' : 'allow'
  if (mcp.server === LIGHTPANDA)
    return READING_TOOLS[LIGHTPANDA]?.has(mcp.tool) ? 'allow' : 'ask'
  return undefined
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

/** Policy for the assistant profile. */
export function classifyAssistantCall(
  toolName: string,
  input: Record<string, unknown> = {},
): Verdict {
  const mcp = mcpParts(toolName)
  if (mcp) {
    if (mcp.server === 'assistant')
      return CONFIRM_GATEWAY_TOOLS.has(mcp.tool) ? 'ask' : 'allow'
    const browser = browserVerdict(mcp)
    if (browser) return browser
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
 *
 * A command outside the sandbox always waits for the owner, git included. Inside it git
 * creates, clones, commits and pushes; only the settings of an existing repository
 * (`.git/config`) and its hooks are closed. Outside it the executor user reaches the projects of
 * every realm, and an agent can point git elsewhere from inside the sandbox (`commondir`,
 * `objects/info/alternates`, links in `.git`): no command is safe there by its text alone.
 */
export function classifyExecutorCall(
  toolName: string,
  input: Record<string, unknown> = {},
  sandbox = true,
): Verdict {
  const mcp = mcpParts(toolName)
  if (mcp) {
    if (mcp.server === 'bridge') return 'allow'
    // The executor's browsers have a profile of their own and no vault: nothing personal.
    return browserVerdict(mcp) ?? 'ask'
  }
  if (toolName === 'Bash')
    return sandbox && leavesSandbox(input) ? 'ask' : 'allow'
  return FILE_TOOLS.has(toolName) ? 'ask' : 'allow'
}

/** The file a file tool writes. */
function writtenPath(input: Record<string, unknown>): string | undefined {
  const path = input.file_path ?? input.notebook_path
  return typeof path === 'string' ? path : undefined
}

/**
 * True when `path` lies in one of `dirs` once links are followed, each only as far as the folder
 * goes: the agent writes the path and its links, and following them anywhere could hold the
 * gateway's only thread for as long as it takes. A path that cannot be followed so lies nowhere.
 */
const insideAny = (path: string, dirs: readonly string[]): boolean =>
  dirs.some(dir => realWithin(path, dir) !== undefined)

/**
 * Where an agent writes files without the gateway holding them back. `working`: the folders of
 * the session, compared once links are followed. `own`: folders of Claude Code itself (plans,
 * the executor's memory), which only Claude Code writes, so no agent puts a link there; they are
 * compared as written, because the gateway may not look into the executor's settings, and a `*`
 * part stands for any one part.
 */
export interface WritableDirs {
  working: readonly string[]
  own: readonly string[]
}

/** True when the plain path `path` lies in `dir`, where a `*` part of `dir` stands for any one part. */
function withinPattern(path: string, dir: string): boolean {
  const parts = path.split(sep)
  const wanted = dir.split(sep)
  return (
    parts.length >= wanted.length &&
    wanted.every((part, index) =>
      part === '*' ? parts[index] !== '' : part === parts[index],
    )
  )
}

/**
 * Whether a call goes to `canUseTool` whatever Claude Code's own rules say. A skill approves the
 * tools listed in its `allowed-tools` for the rest of the session, and Claude Code then runs
 * such a call without asking: the gateway's hook (see `buildOptions`) holds back every call that
 * this policy keeps for the owner. A file tool is held back for a path outside `dirs`, where
 * Claude Code holds it back itself.
 */
export function holdsBack(
  kind: SessionKind,
  toolName: string,
  input: Record<string, unknown>,
  dirs: WritableDirs,
  sandbox: boolean,
): boolean {
  if (FILE_TOOLS.has(toolName)) {
    const path = writtenPath(input)
    if (path === undefined) return true
    if (plain(path) && dirs.own.some(dir => withinPattern(path, dir)))
      return false
    return !insideAny(path, dirs.working)
  }
  const verdict =
    kind === 'assistant'
      ? classifyAssistantCall(toolName, input)
      : classifyExecutorCall(toolName, input, sandbox)
  return verdict === 'ask'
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
