import { basename } from 'node:path'

import {
  createSdkMcpServer,
  type McpServerConfig,
  tool as sdkTool,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import { ago, shortId } from './agent/prompt.ts'
import { type Deployer, runTracked } from './deploy.ts'
import type { Home } from './home.ts'
import { parseTask, renderMeta } from './linear/meta.ts'
import type { Projects } from './projects.ts'
import type { SessionActivity, Sessions } from './sessions/service.ts'
import { awaitsAnswer, type SessionRow, type TaskRow } from './store.ts'
import type { Tasks } from './tasks.ts'

/**
 * Tools the gateway gives to agents, as in-process MCP servers.
 * - `assistant`: the assistant profile — projects, sessions, tasks, journal;
 * - `bridge`: the executor profile — a narrow set that keeps an executor's work visible
 *   in the task tracker without giving it any personal context.
 *
 * A description says what a tool does. When and why to use it is the assistant's
 * behaviour and belongs to `prompts/`.
 */

/** What the tools of a session work with: the home, the projects and the deploys of its realm. */
export interface ToolDeps {
  sessions: Sessions
  home: Home
  projects: Projects
  deployer: Deployer
  /** The tasks of the realm's own tracker; absent when its file configures no Linear or its application is not installed. */
  tasks?: Tasks
}

/**
 * Gateway tools are few and central to how an agent works here, so their schemas are put
 * into the context up front. A tool the model has to search for first is a tool it tends
 * to skip, and a skipped `journal_add` or `thread_rename` is a silent loss.
 */
const tool: typeof sdkTool = (name, description, schema, handler, extras) =>
  sdkTool(name, description, schema, handler, { alwaysLoad: true, ...extras })

interface ToolResult {
  [key: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

/** Wraps a handler: its string is the tool result, its exception is a tool error the model can read. */
/**
 * A text the assistant gives an executor, refused when Claude Code would take it for one of its
 * commands. A built-in command such as `/compact` runs before the gateway can tell which folder
 * the process started in, and the assistant would choose the moment its process starts. The
 * owner's own commands go to the executor as written.
 */
export function toExecutor(text: string): string {
  // A first word with another slash in it, a path, is a prompt to Claude Code.
  if (/^\s*\/[^\s/]+(?:\s|$)/u.test(text))
    throw new Error(
      'A text for an executor must not start with a slash and a name: Claude Code would run it as a command. Put the request into words.',
    )
  return text
}

function reply<Args>(
  handler: (args: Args) => Promise<string> | string,
): (args: Args) => Promise<ToolResult> {
  return async args => {
    try {
      return { content: [{ type: 'text', text: await handler(args) }] }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        content: [{ type: 'text', text: `Error: ${reason}` }],
        isError: true,
      }
    }
  }
}

const scheduling = {
  run: z
    .enum(['now', 'scheduled', 'idle', 'manual'])
    .optional()
    .describe(
      'When to run: now — at once; scheduled — at `at`; idle — when spare subscription capacity allows or the due date gets close; manual — never automatically, a tracked item',
    ),
  at: z
    .string()
    .optional()
    .describe(
      'Not before this moment, "YYYY-MM-DD HH:mm" in the owner\'s time zone',
    ),
  repeat: z
    .string()
    .optional()
    .describe(
      'Repeat period: 12h, 1d, 2w, 1m. After a run the task moves to its next time',
    ),
  lead: z
    .string()
    .optional()
    .describe(
      'For idle tasks with a due date: how long before it the task stops waiting for spare capacity, e.g. 1d',
    ),
  model: z
    .string()
    .optional()
    .describe('Executor model: haiku, sonnet, opus, fable'),
  effort: z
    .string()
    .optional()
    .describe('Effort: low, medium, high, xhigh, max'),
  ultracode: z
    .boolean()
    .optional()
    .describe('Multi-agent mode for large tasks'),
  reminder: z
    .boolean()
    .optional()
    .describe(
      'The owner takes part: something they do themselves, or a discussion or decision with them, even when an executor or the assistant runs it. Not for work done without the owner. The status summary marks it with 🫵 (a finger pointing at the owner) instead of 🤖',
    ),
  report: z
    .enum(['always', 'important', 'silent'])
    .optional()
    .describe(
      'Whether to tell the owner in Telegram: always; important — only what needs attention; silent — never. The outcome is written to the task in any case',
    ),
}

function taskLine(task: TaskRow): string {
  const { meta } = parseTask(task.description)
  const settings = renderMeta(meta).split('\n').slice(1, -1).join(', ')
  const due = task.due_date ? `, due ${task.due_date}` : ''
  const suffix = settings ? ` (${settings})` : ''
  return `- ${task.identifier} "${task.title}" [${task.state_type}${due}]${suffix} ${task.url}`
}

/** In `session_list`, a longer last answer keeps only its end; `session_info` gives all of it. */
const LIST_TEXT_LIMIT = 1_500
/** In `session_list`, the owner's last request keeps only its beginning. */
const LIST_REQUEST_LIMIT = 300
const CLOSED_STATES = new Set(['completed', 'canceled'])

/** A task as a session card mentions it: whether it is still open. */
function taskState(tasks: Tasks | undefined, ref: string): string {
  const row = tasks?.find(ref)
  if (!row)
    return `${ref} not among the open tasks of the assistant (closed or not delegated)`
  const state = CLOSED_STATES.has(row.state_type)
    ? 'closed'
    : `open, ${row.state_type}`
  return `${row.identifier} "${row.title}" ${state}${row.running ? ', running' : ''}`
}

const LAST_TURN: Record<string, string> = {
  ok: 'ok',
  error: 'error',
  stopped: 'stopped by the owner',
  interrupted:
    'interrupted: a restart of the gateway cut it short, nothing was answered',
}

function statusLine(session: SessionRow, tasks: Tasks | undefined): string {
  const note = session.turn_note ? `: ${session.turn_note}` : ''
  switch (session.turn_status) {
    case 'done':
      return 'status of the last turn: done'
    case 'question':
      return `status of the last turn: question to the owner${note}${
        awaitsAnswer(session)
          ? ''
          : '; the owner has written to the session since, so it counts as answered'
      }`
    case 'waiting': {
      const refs = session.waiting_tasks
        .split(',')
        .map(ref => ref.trim())
        .filter(Boolean)
      const held =
        refs.length > 0
          ? `; held by tasks: ${refs.map(ref => taskState(tasks, ref)).join('; ')}`
          : '; no task holds the wait'
      return `status of the last turn: waiting${note}${held}`
    }
    default:
      return 'status of the last turn: unknown, the agent did not set it'
  }
}

/**
 * Whether the run of its task that this session did is over. A repeating task stays open
 * between runs, so its state alone would keep every session of every run.
 */
function taskRunLine(session: SessionRow, task: TaskRow): string {
  const { repeat } = parseTask(task.description).meta
  const repeating = repeat ? `; repeats every ${repeat}` : ''
  switch (session.task_run) {
    case 'done':
      return `${repeating}; the run of this session is reported done${repeat ? ', the task now waits for its next run and does not hold this session' : ''}`
    case 'blocked':
      return `${repeating}; the run of this session is reported blocked: it waits for the owner`
    case 'failed':
      return `${repeating}; the run of this session is reported failed`
    default:
      return `${repeating}; the run of this session is not reported yet`
  }
}

/** Who started the session and whether it took the last report in. */
function parentLine(
  session: SessionRow,
  parent: SessionRow | undefined,
): string {
  if (!session.parent_id) return ''
  if (!parent) return 'started by a session that is deleted now'
  const who = `started by session "${parent.title}" (${shortId(parent.id)})`
  switch (session.handoff) {
    case 'accepted':
      return `${who}; it took in the report of the last turn`
    case 'pending':
      return `${who}; the report of the last turn was sent there and is not taken in yet`
    default:
      return `${who}; the last turn answered the owner, not that session`
  }
}

/** One session as the assistant sees it when it reviews the open sessions. */
export function sessionCard(
  session: SessionRow,
  activity: SessionActivity,
  tasks: Tasks | undefined,
  textLimit: number,
  now: number,
  parent?: SessionRow,
): string {
  const scope =
    session.kind === 'assistant'
      ? 'assistant'
      : `executor, project ${session.project ?? '—'}`
  const flags = [
    activity.running ? 'turn in progress' : '',
    activity.queued ? 'queued for an executor slot' : '',
    activity.awaitingApproval ? "waiting for the owner's confirmation" : '',
    activity.deploying ? 'a deploy it started has not reported back' : '',
    ...activity.busyChildren.map(
      child =>
        `waits for session "${child.title}" (${shortId(child.id)}) that is still working`,
    ),
  ].filter(Boolean)
  const pin = session.pinned
    ? session.kind === 'executor'
      ? 'pinned: the main thread of the project'
      : 'pinned'
    : 'not pinned'
  const where =
    session.chat_id === null ? 'background, no thread' : 'Telegram thread'
  let task = ''
  if (session.task_id) {
    const row = tasks
      ?.list()
      .find(candidate => candidate.id === session.task_id)
    task = row
      ? `task ${row.identifier} "${row.title}", state ${row.state_type}${row.running ? ', running' : ''}${taskRunLine(session, row)}`
      : 'task closed or no longer delegated to the assistant'
  }
  // Sessions that finished turns before full answers were kept have only the short preview.
  const unrecorded = !session.last_turn && Boolean(session.summary)
  const resume =
    session.last_turn !== 'interrupted'
      ? ''
      : session.resume === 'due'
        ? '; the gateway takes it up at its next start'
        : session.resume === 'sent'
          ? '; the gateway asked the session to go on'
          : '; not taken up by the gateway, it waits for the owner'
  const turn = session.last_turn
    ? `last turn: ${LAST_TURN[session.last_turn] ?? session.last_turn}${resume}, ${ago(session.last_activity_at, now)}`
    : unrecorded
      ? 'last turn: outcome not recorded, the full answer was not kept'
      : 'no finished turn yet'
  const text = session.last_text.trim()
  const answer = unrecorded
    ? `(preview only) ${session.summary}`
    : !text
      ? '(no answer recorded)'
      : text.length > textLimit
        ? `…${text.slice(-textLimit)}`
        : text
  const origin = parentLine(session, parent)
  const request = session.last_request.trim()
  // A list shortens the request like the answer; a full card shows all of it.
  const requestLimit = Number.isFinite(textLimit)
    ? LIST_REQUEST_LIMIT
    : Number.POSITIVE_INFINITY
  const asked =
    request.length > requestLimit
      ? `${request.slice(0, requestLimit - 1)}…`
      : request
  const facts = [
    `### "${session.title || 'untitled'}" (${shortId(session.id)})`,
    `- ${scope}; ${where}; ${pin}`,
    origin ? `- ${origin}` : '',
    `- ${flags.length > 0 ? `busy: ${flags.join('; ')}` : 'idle'}`,
    task ? `- ${task}` : '',
    `- ${turn}`,
    session.last_turn ? `- ${statusLine(session, tasks)}` : '',
    asked ? `- Last message of the owner here: ${asked}` : '',
    '- Last answer:',
  ].filter(Boolean)
  return `${facts.join('\n')}\n\n${answer}`
}

function requireTasks(deps: ToolDeps): Tasks {
  if (!deps.tasks) throw new Error('The Linear task tracker is not connected')
  return deps.tasks
}

const TASK_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/

const STATUS_DESCRIPTION =
  'Declare how this turn ends. Call it at the end of every turn; the last call of a turn counts, and a turn without it has an unknown outcome.'
const STATUS_FIELD = z
  .enum(['done', 'question', 'waiting'])
  .describe(
    'done — nothing in this session waits and nothing is asked, not even a message of the owner here; question — the owner has to answer, decide or send something into this session (answers, a file, a result); waiting — the work is not finished and waits for something else',
  )
const NOTE_FIELD = z
  .string()
  .max(300)
  .optional()
  .describe(
    'For question: the question itself; for waiting: what exactly is awaited. One line',
  )

function requireNote(status: string, note: string | undefined): string {
  const text = note?.trim() ?? ''
  if (status !== 'done' && !text)
    throw new Error(`Status "${status}" needs a note in one line`)
  return text
}

/** The status tool of an executor: no tracker, its leftovers belong to whoever started it. */
function executorStatusTool(deps: ToolDeps, session: SessionRow) {
  return tool(
    'turn_status',
    STATUS_DESCRIPTION,
    { status: STATUS_FIELD, note: NOTE_FIELD },
    reply(({ status, note }) => {
      deps.sessions.setTurnStatus(session.id, {
        status,
        note: requireNote(status, note),
        tasks: [],
      })
      return 'Status recorded.'
    }),
  )
}

/**
 * The status tool of the assistant. A wait longer than the turn is a task: without one,
 * `waiting` passes only while the gateway itself will wake the session.
 */
function assistantStatusTool(deps: ToolDeps, session: SessionRow) {
  return tool(
    'turn_status',
    STATUS_DESCRIPTION,
    {
      status: STATUS_FIELD,
      note: NOTE_FIELD,
      tasks: z
        .array(z.string().regex(TASK_ID))
        .optional()
        .describe(
          'For waiting: identifiers of the Linear tasks that track the wait, e.g. ABC-12',
        ),
    },
    reply(async ({ status, note, tasks: refs = [] }) => {
      const text = requireNote(status, note)
      const held = status === 'waiting' ? refs : []
      if (status === 'waiting' && deps.tasks) {
        const tracker = deps.tasks
        await Promise.all(held.map(ref => tracker.get(ref)))
        const activity = deps.sessions.activity(session)
        const wokenByGateway =
          activity.busyChildren.length > 0 || activity.deploying
        if (held.length === 0 && !wokenByGateway)
          throw new Error(
            'Nothing the gateway tracks will wake this session: create a task for the wait with task_create (what is awaited and how to tell it happened) and pass its identifier in `tasks`.',
          )
      }
      deps.sessions.setTurnStatus(session.id, {
        status,
        note: text,
        tasks: held.map(ref => ref.toUpperCase()),
      })
      return 'Status recorded.'
    }),
  )
}

/** Tools shared by both profiles: they act on the session that calls them. */
function sessionTools(deps: ToolDeps, session: SessionRow) {
  return [
    tool(
      'thread_rename',
      'Give this session a short title (2–5 words).',
      { title: z.string().min(1).max(60) },
      reply(async ({ title }) => {
        await deps.sessions.rename(session.id, title)
        return 'Title updated.'
      }),
    ),
    tool(
      'file_send',
      'Send a file to the owner into the thread of this session, or of the session that started it when this one has none. Absolute path, up to 50 MB.',
      { path: z.string(), caption: z.string().optional() },
      reply(async ({ path, caption }) => {
        // A file closed to the session is not found either: the answer must not tell them apart.
        const file = deps.sessions.readable(session, path)
        if (file === undefined) throw new Error(`File not found: ${path}`)
        const current = deps.sessions
          .list(session.realm)
          .find(candidate => candidate.id === session.id)
        // An executor without a thread sends to the thread of the session that started it.
        const target = current ? deps.sessions.reachable(current) : undefined
        if (!target) {
          throw new Error(
            'A background session has no thread: put the file path into the report',
          )
        }
        await deps.sessions.sendFile(
          target,
          { name: basename(file.path), bytes: file.bytes },
          caption,
        )
        return 'File sent.'
      }),
    ),
    tool(
      'task_report',
      'Report the outcome of the tracker task this session works on. Call once, when finished.',
      {
        status: z
          .enum(['done', 'blocked', 'failed'])
          .describe('blocked — the owner has to decide or act'),
        importance: z
          .enum(['low', 'high'])
          .describe('high — the owner should hear about it now'),
        summary: z
          .string()
          .min(1)
          .describe(
            'What was done and what follows from it, briefly. For blocked: the exact question to the owner',
          ),
      },
      reply(({ status, importance, summary }) => {
        deps.sessions.setReport(session.id, { status, importance, summary })
        return 'Report accepted.'
      }),
    ),
  ]
}

function assistantTools(deps: ToolDeps, session: SessionRow) {
  const { sessions, projects, home } = deps
  // Every other session a tool names or lists is one of the same realm.
  const { realm } = session
  const parentOf = (row: SessionRow) =>
    row.parent_id
      ? sessions.list(realm).find(candidate => candidate.id === row.parent_id)
      : undefined

  const tools = [
    ...sessionTools(deps, session),
    assistantStatusTool(deps, session),

    tool(
      'status_summary',
      'The part of the status summary the gateway computes itself: the date, questions of sessions, sessions at work with a restart that waits for them, the next scheduled tasks and the line of the weekly limit. Items come with a bullet and no number. The `status` skill tells how to build the whole summary around it and number its items; your own session is left out.',
      {},
      reply(async () => {
        await deps.tasks?.sync()
        return sessions.quickSummary({ self: session })
      }),
    ),

    tool(
      'journal_add',
      'Append one line to the journal. The gateway adds the date and time.',
      { text: z.string().min(1).max(500) },
      reply(({ text }) => `Recorded: ${home.appendJournal(text)}`),
    ),

    tool(
      'project_create',
      'Create a project: a folder in the workspace and a card. A regular project also gets a pinned thread named after it; a draft does not.',
      {
        slug: z
          .string()
          .describe('Folder name: lowercase latin letters, digits, hyphens'),
        title: z.string(),
        draft: z
          .boolean()
          .optional()
          .describe('A temporary project for a discussion'),
        notes: z
          .string()
          .optional()
          .describe('Notes for the card: what the project is, how it is run'),
        repo: z
          .string()
          .optional()
          .describe(
            'https URL of the git repository, if any: the gateway clones it into the empty project folder before the first executor starts',
          ),
      },
      reply(async ({ slug, title, draft, notes, repo }) => {
        const card = projects.create({
          slug,
          title,
          status: draft ? 'draft' : 'active',
          notes,
          repo,
        })
        if (!draft) await sessions.ensureProjectThread(card, session)
        return `Project "${card.title}" created. Folder: ${card.dir}. Card: projects/${card.slug}.md`
      }),
    ),
    tool(
      'project_rename',
      'Rename a project: its folder, card and main thread in Telegram. With `activate`, a draft becomes a regular project. With the same slug only the title changes, and an active project whose thread was deleted gets a new one.',
      {
        slug: z.string(),
        new_slug: z.string(),
        title: z.string().optional(),
        activate: z.boolean().optional(),
      },
      reply(async ({ slug, new_slug: newSlug, title, activate }) => {
        const found =
          slug === newSlug ? projects.get(slug) : projects.rename(slug, newSlug)
        if (!found) throw new Error(`Project "${slug}" not found`)
        const card = {
          ...found,
          title: title ?? found.title,
          status: activate ? ('active' as const) : found.status,
        }
        projects.save(card)
        if (slug !== newSlug) await sessions.projectRenamed(realm, slug, card)
        else if (card.title !== found.title) {
          await sessions.projectRetitled(realm, card)
        }
        if (card.status === 'active') {
          await sessions.ensureProjectThread(card, session)
        }
        return `The project is now "${card.title}" (${card.slug}), folder ${card.dir}.`
      }),
    ),
    tool(
      'project_update',
      'Change fields of a project card; a new title also renames the main thread of the project in Telegram. The notes of a card are edited in its file, projects/<slug>.md.',
      {
        slug: z.string(),
        title: z.string().optional(),
        status: z.enum(['draft', 'active', 'archived']).optional(),
        repo: z
          .string()
          .optional()
          .describe(
            'https URL of the git repository, if any: the gateway clones it into the empty project folder before the first executor starts',
          ),
        model: z
          .string()
          .optional()
          .describe('Default executor model of the project'),
        effort: z.string().optional(),
        deploy: z
          .string()
          .optional()
          .describe(
            'Deploy command, run by the gateway after the owner confirms',
          ),
      },
      reply(async ({ slug, ...fields }) => {
        const card = projects.get(slug)
        if (!card) throw new Error(`Project "${slug}" not found`)
        const changed = Object.fromEntries(
          Object.entries(fields).filter(([, value]) => value !== undefined),
        )
        const updated = { ...card, ...changed }
        projects.save(updated)
        if (updated.title !== card.title) {
          await sessions.projectRetitled(realm, updated)
        }
        return `Card of project ${slug} updated.`
      }),
    ),
    tool(
      'project_deploy',
      'Run the deploy command from the project card. The owner confirms the run with a button in Telegram.',
      { slug: z.string() },
      reply(async ({ slug }) => {
        const card = projects.get(slug)
        if (!card) throw new Error(`Project "${slug}" not found`)
        const result = await runTracked(
          deps.deployer,
          sessions,
          card,
          session.id,
          true,
        )
        if (!result.finished) {
          return `The deploy is still running. Log: ${result.logPath}\n\n${result.output}`
        }
        return `The deploy exited with code ${String(result.code)}.\n\n${result.output}`
      }),
    ),

    tool(
      'executor_start',
      'Start an executor: plain Claude Code in the project folder. It sees nothing of this conversation, the memory or the personal tools, so the brief must be self-contained. It works without a thread in Telegram: the gateway reports here when it finishes a turn, and its requests for confirmation and the files it sends come to this thread.',
      {
        project: z.string().describe('Project slug'),
        brief: z
          .string()
          .min(1)
          .describe(
            'Self-contained task: goal, context, criteria of done. No personal details of the owner',
          ),
        title: z.string().describe('Short title of the session'),
        model: z.string().optional().describe('haiku, sonnet, opus, fable'),
        effort: z.string().optional().describe('low, medium, high, xhigh, max'),
        ultracode: z.boolean().optional(),
        thread: z
          .boolean()
          .optional()
          .describe(
            'Give the executor a thread of its own in Telegram, where the owner follows the work and writes to it. Only when the owner asked for such a thread',
          ),
      },
      reply(async input => {
        const started = await sessions.startExecutor({
          ...input,
          brief: toExecutor(input.brief),
          origin: 'assistant',
          parent: session,
        })
        return `Executor started: "${started.title}" (${shortId(started.id)}).`
      }),
    ),
    tool(
      'session_list',
      'Open sessions other than this one, most recent first: state, pinning, linked task, how the last turn ended and the end of the last answer.',
      {},
      reply(async () => {
        await deps.tasks?.sync().catch(() => undefined)
        const now = Date.now()
        const cards = sessions
          .list(realm)
          .filter(other => other.id !== session.id)
          .map(other =>
            sessionCard(
              other,
              sessions.activity(other),
              deps.tasks,
              LIST_TEXT_LIMIT,
              now,
              parentOf(other),
            ),
          )
        return cards.join('\n\n') || 'No other open sessions.'
      }),
    ),
    tool(
      'session_info',
      'One session in full: the same fields as session_list and the whole last answer.',
      { session: z.string().describe('Short id of the session') },
      reply(({ session: ref }) => {
        const target = sessions.resolve(ref, realm)
        return sessionCard(
          target,
          sessions.activity(target),
          deps.tasks,
          Number.POSITIVE_INFINITY,
          Date.now(),
          parentOf(target),
        )
      }),
    ),
    tool(
      'session_send',
      'Send a message to another session. Its answer arrives here as a gateway event.',
      {
        session: z.string().describe('Short id of the session'),
        message: z.string().min(1),
      },
      reply(({ session: ref, message }) => {
        const target = sessions.resolve(ref, realm)
        if (target.id === session.id) {
          throw new Error('This is the current session')
        }
        const text = target.kind === 'executor' ? toExecutor(message) : message
        sessions.adopt(target.id, session.id)
        sessions.dispatch(target, { text, origin: 'assistant' })
        return `Message passed to "${target.title}".`
      }),
    ),
    tool(
      'session_stop',
      'Stop the running turn of another session. The session stays open.',
      { session: z.string() },
      reply(async ({ session: ref }) => {
        const target = sessions.resolve(ref, realm)
        const stopped = await sessions.interrupt(target.id)
        return stopped
          ? `Stopping "${target.title}".`
          : `Nothing is running in "${target.title}".`
      }),
    ),
    tool(
      'session_delete',
      'Delete sessions together with their threads and messages in Telegram.',
      { sessions: z.array(z.string()).min(1) },
      reply(async ({ sessions: refs }) => {
        const targets = refs.map(ref => sessions.resolve(ref, realm))
        if (targets.some(target => target.id === session.id)) {
          throw new Error(
            'The owner deletes the current session with /delete in its thread',
          )
        }
        await Promise.all(targets.map(target => sessions.remove(target)))
        return `Deleted: ${targets.map(target => `"${target.title}"`).join(', ')}.`
      }),
    ),
    tool(
      'session_rename',
      'Rename another session and its thread in Telegram. The current session is renamed with thread_rename.',
      { session: z.string(), title: z.string().min(1).max(60) },
      reply(async ({ session: ref, title }) => {
        const target = sessions.resolve(ref, realm)
        await sessions.rename(target.id, title)
        const renamed = sessions.resolve(target.id, realm)
        return `Session renamed to "${renamed.title}".`
      }),
    ),
    tool(
      'session_pin',
      'Exempt a session from deletion by age, or lift the exemption.',
      { session: z.string(), pinned: z.boolean() },
      reply(({ session: ref, pinned }) => {
        const target = sessions.resolve(ref, realm)
        sessions.setPinned(target.id, pinned)
        return pinned
          ? `"${target.title}" will not be deleted by age.`
          : `"${target.title}" will be deleted by age like any other session.`
      }),
    ),
    tool(
      'model_switch',
      'Change the model of this session, starting with the next turn.',
      { model: z.string().optional(), effort: z.string().optional() },
      reply(({ model, effort }) => {
        sessions.setModel(session.id, model, effort)
        return 'The session uses the new model from its next turn.'
      }),
    ),
  ]

  if (!deps.tasks) return tools
  return [
    ...tools,
    tool(
      'task_create',
      'Create a task in Linear. By default it is delegated to the assistant and runs at once; `run`, `at` and `repeat` schedule it; `parent` makes it a sub-task.',
      {
        title: z
          .string()
          .min(1)
          .describe(
            'Short: the status summary shows it as is. For a scheduled task, the area and the matter, e.g. "English: today\'s lesson", without the day of the week: the summary groups runs by day',
          ),
        description: z
          .string()
          .optional()
          .describe(
            'What to do and how to tell it is done. Must make sense without this conversation',
          ),
        project: z
          .string()
          .optional()
          .describe('Project slug: an executor runs the task in its folder'),
        due: z.string().optional().describe('Due date, YYYY-MM-DD'),
        priority: z
          .number()
          .int()
          .min(0)
          .max(4)
          .optional()
          .describe('1 urgent, 2 high, 3 medium, 4 low'),
        parent: z
          .string()
          .optional()
          .describe('Identifier of the parent task, e.g. ABC-12'),
        ...scheduling,
      },
      reply(async draft => taskLine(await requireTasks(deps).create(draft))),
    ),
    tool(
      'task_update',
      'Change a task: its fields, schedule or state.',
      {
        task: z.string().describe('Task identifier, e.g. ABC-12'),
        title: z.string().optional(),
        description: z.string().optional(),
        project: z.string().optional(),
        due: z
          .string()
          .optional()
          .describe('YYYY-MM-DD; an empty string clears the due date'),
        priority: z.number().int().min(0).max(4).optional(),
        state: z
          .enum(['backlog', 'todo', 'started', 'done', 'canceled'])
          .optional(),
        ...scheduling,
      },
      reply(async ({ task, ...draft }) =>
        taskLine(await requireTasks(deps).update(task, draft)),
      ),
    ),
    tool(
      'task_comment',
      'Leave a comment on a task.',
      { task: z.string(), text: z.string().min(1) },
      reply(async ({ task, text }) => {
        const commented = await requireTasks(deps).comment(task, text)
        return `Comment added to ${commented.identifier}.`
      }),
    ),
    tool(
      'task_list',
      'Open tasks delegated to the assistant, with their schedule.',
      {},
      reply(async () => {
        const tasks = requireTasks(deps)
        await tasks.sync()
        return tasks.list().map(taskLine).join('\n') || 'No open tasks.'
      }),
    ),
    tool(
      'task_get',
      'A task in full: description and settings.',
      { task: z.string() },
      reply(async ({ task }) => {
        const found = await requireTasks(deps).get(task)
        return `${taskLine(found)}\n\n${found.description || '(no description)'}`
      }),
    ),
  ]
}

function bridgeTools(deps: ToolDeps, session: SessionRow) {
  const tools = [
    ...sessionTools(deps, session),
    executorStatusTool(deps, session),
  ]
  if (!deps.tasks || !session.task_id) return tools
  const taskId = session.task_id
  return [
    ...tools,
    tool(
      'subtask_create',
      'Create a sub-task of the current tracker task, to make a step of the work visible to the owner. It is not run automatically: this session works on it and closes it with `subtask_close`.',
      { title: z.string().min(1), description: z.string().optional() },
      reply(async ({ title, description }) =>
        taskLine(
          await requireTasks(deps).create({
            title,
            description,
            parent: taskId,
            run: 'manual',
            project: session.project ?? undefined,
          }),
        ),
      ),
    ),
    tool(
      'subtask_close',
      'Close a sub-task created with `subtask_create`.',
      { task: z.string(), canceled: z.boolean().optional() },
      reply(async ({ task, canceled }) =>
        taskLine(
          await requireTasks(deps).update(task, {
            state: canceled ? 'canceled' : 'done',
          }),
        ),
      ),
    ),
    tool(
      'task_comment',
      'Leave a comment on the current tracker task: an interim result or a note.',
      { text: z.string().min(1) },
      reply(async ({ text }) => {
        const commented = await requireTasks(deps).comment(taskId, text)
        return `Comment added to ${commented.identifier}.`
      }),
    ),
  ]
}

/** MCP servers with the gateway's tools for a session of the given kind. */
export function toolServers(
  deps: ToolDeps,
  session: SessionRow,
): Record<string, McpServerConfig> {
  if (session.kind === 'assistant') {
    return {
      assistant: createSdkMcpServer({
        name: 'assistant',
        tools: assistantTools(deps, session),
      }),
    }
  }
  return {
    bridge: createSdkMcpServer({
      name: 'bridge',
      tools: bridgeTools(deps, session),
    }),
  }
}
