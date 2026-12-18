import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Config } from '../config.ts'
import type { Connector } from '../connectors.ts'
import type { HomeContext } from '../home.ts'
import {
  currentReading,
  type LimitsSnapshot,
  type UsageWindow,
} from '../limits.ts'
import { type ProjectCard, shownTitle } from '../projects.ts'
import type { SessionRow, TaskRow } from '../store.ts'
import { formatZoned } from '../time.ts'

/**
 * Builds the text appended to Claude Code's system prompt: the instructions from
 * `prompts/` followed by the facts of the moment.
 *
 * Privacy rule: nothing about the person who is talking goes in here — no Telegram user id,
 * name or username, and no name from the configuration. Every allowed account is the same
 * owner to the model, and the model works without knowing what the owner is called.
 */

function template(
  config: Config,
  name: string,
  values: Record<string, string>,
): string {
  const text = readFileSync(
    join(config.rootDir, 'prompts', `${name}.md`),
    'utf8',
  )
  return text
    .replaceAll(
      /\{\{(\w+)\}\}/g,
      (placeholder, key: string) => values[key] ?? placeholder,
    )
    .trim()
}

function commonValues(config: Config): Record<string, string> {
  return {
    assistant_name: config.assistant.name,
    aliases:
      config.assistant.aliases.length > 0
        ? config.assistant.aliases.join(', ')
        : '—',
    language: config.assistant.language,
    ttl_days: String(config.sessions.ttlDays),
    timezone: config.owner.timezone,
  }
}

/** Short id shown to the model; tools accept it as a prefix of the full session id. */
export const shortId = (id: string): string => id.slice(0, 8)

export function ago(from: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - from) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${String(minutes)} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${String(hours)} h ago`
  return `${String(Math.round(hours / 24))} d ago`
}

function sessionLine(session: SessionRow, now: number): string {
  const scope =
    session.kind === 'assistant' ? 'assistant' : (session.project ?? 'project')
  const state =
    session.status === 'running'
      ? 'running'
      : ago(session.last_activity_at, now)
  const summary = session.summary ? ` — ${session.summary}` : ''
  const title = session.title || 'untitled'
  return `- [${scope}] "${title}" (${shortId(session.id)}), ${state}${summary}`
}

function projectLine(project: ProjectCard): string {
  const repo = project.repo ? `, repository ${project.repo}` : ''
  return `- ${project.slug} — "${shownTitle(project.title)}" (${project.status}), folder ${project.dir}${repo}`
}

/** A reading that is stale or older than its window's reset is left out rather than shown as current. */
function limitsLine(
  label: string,
  stored: UsageWindow | undefined,
  timezone: string,
  now: number,
): string {
  const window = currentReading(stored, now)
  if (!window) return ''
  const reset = window.resetsAt
    ? `, resets ${formatZoned(window.resetsAt, timezone)}`
    : ''
  const observed = formatZoned(window.observedAt, timezone)
  return `- ${label}: ${String(Math.round(window.utilization))}% used${reset} (as of ${observed})`
}

function section(title: string, body: string): string {
  return body.trim() ? `## ${title}\n\n${body.trim()}` : ''
}

const lines = (items: string[]): string => items.filter(Boolean).join('\n')

export interface AssistantPromptInput {
  session: SessionRow
  home: HomeContext
  projects: ProjectCard[]
  sessions: SessionRow[]
  connectors: Connector[]
  limits: LimitsSnapshot
  linearEnabled: boolean
  task?: TaskRow
  now: number
}

export function assistantPrompt(
  config: Config,
  input: AssistantPromptInput,
): string {
  const { session, task, now } = input
  const timezone = config.owner.timezone
  const weekday = new Intl.DateTimeFormat('en', {
    weekday: 'long',
    timeZone: timezone,
  }).format(now)
  const others = input.sessions
    .filter(other => other.id !== session.id)
    .slice(0, 30)
  const where =
    session.chat_id === null
      ? 'background, no chat: the owner does not see it'
      : 'a thread in Telegram'
  const isFirstMessage =
    session.claude_session_id === null && session.chat_id !== null
  const modelUsagePrompt =
    config.assistant.modelUsagePrompt ?? template(config, 'model-usage', {})

  const facts = lines([
    `- Now: ${formatZoned(now, timezone)}, ${weekday} (${timezone}).`,
    `- This session: "${session.title || 'untitled'}" (${shortId(session.id)}), ${where}.`,
    isFirstMessage
      ? '- This is the first message of the session and its title is provisional: name it with `thread_rename`.'
      : '',
    task
      ? `- The session works on task ${task.identifier} "${task.title}": ${task.url}`
      : '',
    input.linearEnabled
      ? '- Linear task tracker: connected.'
      : '- Linear task tracker: not connected, the task_* tools are unavailable.',
    ...input.connectors.map(connector => `- ${connector.summary}`),
  ])

  return [
    template(config, 'assistant', {
      ...commonValues(config),
      model_usage_prompt: modelUsagePrompt,
    }),
    '---',
    `# Current context\n\n${facts}`,
    section('Memory', input.home.memory),
    section('Reference index', input.home.reference),
    section('Journal: latest entries', input.home.journal),
    section(
      'Projects',
      lines(input.projects.map(projectLine)) || 'No projects yet.',
    ),
    section(
      'Other open sessions',
      lines(others.map(other => sessionLine(other, now))),
    ),
    section(
      'Subscription limits',
      lines([
        limitsLine('5-hour window', input.limits.fiveHour, timezone, now),
        limitsLine('Week', input.limits.sevenDay, timezone, now),
      ]),
    ),
    section('Model rules for executors', input.home.modelPolicy),
  ]
    .filter(Boolean)
    .join('\n\n')
}

export interface ExecutorPromptInput {
  session: SessionRow
  project: ProjectCard
  /** Other open sessions of the same project: the agent uses this to decide about a git worktree. */
  siblings: SessionRow[]
  task?: TaskRow
  now: number
}

export function executorPrompt(
  config: Config,
  input: ExecutorPromptInput,
): string {
  const { session, project, task } = input
  const siblings = input.siblings.filter(other => other.id !== session.id)
  const facts = lines([
    `- Project: "${shownTitle(project.title)}" (${project.slug}), folder ${project.dir}.`,
    project.repo ? `- Repository of the project: ${project.repo}` : '',
    task
      ? `- Tracker task: ${task.identifier} "${task.title}" — ${task.url}`
      : '',
    session.chat_id === null
      ? '- Background session: the owner does not see the work in progress, only the final report.'
      : '- The session runs in a Telegram thread: the owner sees the answers and can write here.',
    siblings.length > 0
      ? `- Other open sessions of this project:\n${lines(siblings.map(other => `  ${sessionLine(other, input.now)}`))}`
      : '- No other sessions of this project are open.',
  ])

  return [
    template(config, 'executor', commonValues(config)),
    '---',
    `# Launch context\n\n${facts}`,
  ].join('\n\n')
}

/** How the model writes the changelog of an update for the restart notice. */
export function changelogPrompt(config: Config): string {
  return template(config, 'changelog', commonValues(config))
}

/** Prompt of a subagent defined in `prompts/<name>.md`. */
export function subagentPrompt(
  config: Config,
  name: 'advisor' | 'reader',
): string {
  return template(config, name, commonValues(config))
}
