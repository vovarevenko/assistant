import {
  currentReading,
  type LimitsPolicy,
  type LimitsSnapshot,
  shouldDrainIdle,
} from './limits.ts'
import { parseTask } from './linear/meta.ts'
import { awaitsAnswer, type SessionRow, type TaskRow } from './store.ts'
import { t } from './texts.ts'
import { wallClock, zonedToEpoch } from './time.ts'

/**
 * The part of the status summary the gateway computes on its own, without a model: the date,
 * the questions sessions wait an answer to, the sessions at work and the restart that waits for
 * them, the next scheduled tasks and the line of the weekly limit. `/status` sends it at once,
 * and the `status` skill takes the same text through a tool, so that both tell the same numbers.
 */

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK_HOURS = 7 * 24
/** How many scheduled tasks the summary lists at least, the runs of today and tomorrow apart. */
export const SCHEDULE_SIZE = 10
/** How many days ahead of today the schedule looks. */
const SCHEDULE_DAYS = 6
/** A task the owner takes part in, and a run the assistant or an executor does without them. */
const REMINDER = '👨‍💻'
const AUTORUN = '🤖'
/** Weekly use within this many points of the elapsed share of the week counts as an even pace. */
const EVEN_PACE_POINTS = 5
/**
 * A question older than this is not news: the cleanup of sessions deals with it, and the summary
 * lists only what the owner can still answer.
 */
export const QUESTION_TTL_HOURS = 12
const CLOSED_STATES = new Set(['completed', 'canceled'])
/**
 * A task that makes the summary itself names its skill or its command in backticks, as "the
 * `status` skill" or "the result of `/status`"; the summary does not list it.
 */
const SUMMARY_TASK = /`\/?status`/

/** Whether the description of a task asks for the status summary. */
function asksSummary(task: TaskRow): boolean {
  return SUMMARY_TASK.test(task.description)
}

/**
 * What `/status` hands to the assistant. The skill describes one full summary in one message;
 * the split into two messages is a trait of this command alone and lives only here: the
 * gateway sends the part it computes itself at the same moment, and the assistant answers with
 * the rest. The owner's text for an empty rest comes from the texts, so the request is built
 * on demand.
 */
export function statusRequest(): string {
  return [
    'The owner sent the /status command. Make the summary by the `status` skill, with these changes.',
    'The gateway has already sent its part in a separate message: the date with the limit line, the questions of sessions, the sessions at work and the schedule. Do not call `status_summary` and leave all of that out of your answer.',
    'Answer with one message of only the part that needs you: the block of what the owner has to do, with the items from mail only (numbered from 1; the questions of sessions are not yours), then the GitHub block, the mail block and the calendar blocks.',
    'Leave out the empty blocks. If all of them are empty, answer with only this sentence, as it is: ' +
      `"${t('status.nothingNew')}"`,
  ].join(' ')
}

/** A graceful stop under way: when it began, how long it waits at most, and for which sessions. */
export interface RestartWait {
  since: number
  limitMs: number
  /** Sessions of the realm whose turns the restart waits for. */
  awaited: SessionRow[]
  /** The restart also waits for turns of other realms, which the realm does not see. */
  elsewhere: boolean
}

export interface QuickSummaryInput {
  now: number
  timezone: string
  /** Language of the owner, for the names of months and weekdays. */
  language: string
  /** Sessions of the realm. */
  sessions: SessionRow[]
  /** Cached tracker tasks of the realm. */
  tasks: TaskRow[]
  limits: LimitsSnapshot
  policy: LimitsPolicy
  /** The session that asks: its own question and task are not news to it. */
  self?: SessionRow
  /** Link to the Telegram thread of a session, when the transport can build one. */
  threadLink?: (threadId: number) => string | undefined
  /**
   * What a session does right now; `since` is when its running turn began, when known, and
   * `asking` tells a turn that waits for the owner's confirmation.
   */
  work?: (session: SessionRow) => {
    running: boolean
    queued: boolean
    since?: number
    asking?: boolean
  }
  /** The restart that waits for running turns, while it waits. */
  restart?: RestartWait
}

/** Whole minutes from `from` to `to`, never below zero. */
const minutesBetween = (from: number, to: number) =>
  Math.max(0, Math.floor((to - from) / MINUTE))

const numbered = (items: string[]) =>
  items.map((item, index) => `${String(index + 1)}. ${item}`).join('\n')

/** Items of a schedule day: a bullet each, not a numbered list, so that times lead the eye. */
const bulleted = (items: string[]) => items.map(item => `• ${item}`).join('\n')

const capitalize = (text: string) =>
  text.charAt(0).toLocaleUpperCase() + text.slice(1)

const pad = (value: number) => String(value).padStart(2, '0')

function dateLine(now: number, timezone: string, language: string): string {
  const day = new Intl.DateTimeFormat(language, {
    day: 'numeric',
    month: 'long',
    timeZone: timezone,
  }).format(now)
  const weekday = new Intl.DateTimeFormat(language, {
    weekday: 'long',
    timeZone: timezone,
  }).format(now)
  return `${day}, ${weekday}`
}

/** A link to the thread of a session, or its title in guillemets when there is no link. */
export function threadName(
  session: SessionRow,
  input: Pick<QuickSummaryInput, 'threadLink'>,
): string {
  const title = session.title || t('session.untitled')
  const link =
    session.thread_id === null
      ? undefined
      : input.threadLink?.(session.thread_id)
  return link ? `[${title}](${link})` : t('summary.thread', { title })
}

/**
 * Whether a session makes a status summary: one `/status` opened, or the run of a task of the
 * `status` skill. Its turn is the summary being made, not work to report in it.
 */
export function makesSummary(session: SessionRow, tasks: TaskRow[]): boolean {
  if (session.last_request === statusRequest()) return true
  const task = session.task_id
    ? tasks.find(row => row.id === session.task_id)
    : undefined
  return task !== undefined && asksSummary(task)
}

/**
 * Whether the owner is the one to answer the session: an executor of the assistant or of a tracker
 * task reports to the assistant, which brings the question to the owner itself.
 */
const answeredByOwner = (session: SessionRow) =>
  session.kind === 'assistant' ||
  (session.parent_id === null && session.task_id === null)

/**
 * Sessions whose last turn asked the owner something and are still waiting for it: the thread
 * (a link when there is one, else its title) and the question. A question the owner has written
 * after is answered, however the turn on that message goes.
 */
function questions(input: QuickSummaryInput): string[] {
  const freshSince = input.now - QUESTION_TTL_HOURS * HOUR
  return input.sessions
    .filter(
      session =>
        awaitsAnswer(session) &&
        session.id !== input.self?.id &&
        answeredByOwner(session) &&
        session.last_activity_at >= freshSince,
    )
    .map(session => {
      const thread = threadName(session, input)
      return session.turn_note ? `${thread}: ${session.turn_note}` : thread
    })
}

/**
 * Sessions at work: the running ones with how long their turn has gone on, then the executors
 * that wait for a free slot. Sessions that make a summary are left out, the one asking included.
 */
function working(input: QuickSummaryInput): string[] {
  const { work } = input
  if (!work) return []
  const states = input.sessions
    .filter(
      session =>
        session.id !== input.self?.id && !makesSummary(session, input.tasks),
    )
    .map(session => ({ session, state: work(session) }))
  const running = states
    .filter(({ state }) => state.running)
    .toSorted(
      (a, b) => (a.state.since ?? Infinity) - (b.state.since ?? Infinity),
    )
    .map(({ session, state }) => {
      const parts = [threadName(session, input)]
      if (state.since !== undefined)
        parts.push(
          t('summary.minutes', {
            minutes: minutesBetween(state.since, input.now),
          }),
        )
      if (state.asking) parts.push(t('summary.asking'))
      return parts.join(', ')
    })
  const queued = states
    .filter(({ state }) => !state.running && state.queued)
    .map(
      ({ session }) => `${threadName(session, input)}, ${t('summary.queued')}`,
    )
  return [...running, ...queued]
}

/**
 * The line of a restart that waits: how long it has waited, its limit, and the threads it waits
 * for. Empty when no restart waits.
 */
export function restartLine(
  input: Pick<QuickSummaryInput, 'now' | 'restart' | 'threadLink'>,
): string {
  const { restart } = input
  if (!restart) return ''
  const minutes = minutesBetween(restart.since, input.now)
  const limit = Math.ceil(restart.limitMs / MINUTE)
  if (restart.awaited.length === 0)
    return `⏳ ${
      restart.elsewhere
        ? t('summary.restartElsewhere', { minutes, limit })
        : t('summary.restartSoon')
    }`
  return `⏳ ${t('summary.restart', {
    minutes,
    limit,
    threads: restart.awaited
      .map(session => threadName(session, input))
      .join(', '),
  })}`
}

const isOpen = (task: TaskRow) => !CLOSED_STATES.has(task.state_type)

interface Run {
  at: number
  title: string
  reminder: boolean | undefined
}

/** A title as the project or series before its first colon and the rest after it. */
const PREFIXED = /^([^:]+):\s+(.+)$/

/**
 * The lines of one day. Runs at the same time, with the same icon and the same prefix before a
 * colon make one line: "🤖 10:00 — Media: Smith, Jones".
 */
function merged(runs: Run[], timezone: string): string[] {
  const lines: { start: string; prefix?: string; rests: string[] }[] = []
  for (const { at, title, reminder } of runs) {
    const w = wallClock(at, timezone)
    const start = `${reminder ? REMINDER : AUTORUN} ${pad(w.hour)}:${pad(w.minute)} — `
    const [, prefix, rest] = PREFIXED.exec(title) ?? []
    const same =
      prefix && rest
        ? lines.find(line => line.start === start && line.prefix === prefix)
        : undefined
    if (same && rest) same.rests.push(rest)
    else if (prefix && rest) lines.push({ start, prefix, rests: [rest] })
    else lines.push({ start, rests: [title] })
  }
  return lines.map(
    ({ start, prefix, rests }) =>
      `${start}${prefix ? `${prefix}: ` : ''}${rests.join(', ')}`,
  )
}

/** Scheduled runs in the next days: those of today and tomorrow, then more up to `SCHEDULE_SIZE`. */
function schedule(input: QuickSummaryInput): string[] {
  const { now, timezone, language } = input
  const weekday = new Intl.DateTimeFormat(language, {
    weekday: 'long',
    timeZone: timezone,
  })
  const dayNumber = (epoch: number) => {
    const w = wallClock(epoch, timezone)
    return Math.floor(Date.UTC(w.year, w.month - 1, w.day) / DAY)
  }
  const today = dayNumber(now)
  const runs = input.tasks
    .filter(
      task =>
        isOpen(task) && task.id !== input.self?.task_id && !asksSummary(task),
    )
    .flatMap(task => {
      const { meta } = parseTask(task.description)
      const at =
        meta.run === 'scheduled' && meta.at
          ? zonedToEpoch(meta.at, timezone)
          : undefined
      if (at === undefined || at < now) return []
      const ahead = dayNumber(at) - today
      if (ahead > SCHEDULE_DAYS) return []
      return [{ at, ahead, title: task.title, reminder: meta.reminder }]
    })
    .toSorted((a, b) => a.at - b.at)
  // Today and tomorrow are listed whole; the later days only fill what is left of the size.
  const near = runs.filter(run => run.ahead <= 1)
  const later = runs.filter(run => run.ahead > 1)
  const chosen = [
    ...near,
    ...later.slice(0, Math.max(0, SCHEDULE_SIZE - near.length)),
  ]
  const days = Map.groupBy(chosen, run => run.ahead)
  return [...days.entries()].map(([ahead, items]) => {
    const first = items[0]
    const title =
      ahead === 0
        ? t('summary.today')
        : ahead === 1
          ? t('summary.tomorrow')
          : `${capitalize(first ? weekday.format(first.at) : '')}:`
    return `${title}\n${bulleted(merged(items, timezone))}`
  })
}

/**
 * The weekly limit in one line: what is left and for how long, a circle by the pace of the week,
 * and whether the gateway starts the open idle tasks. Empty without a fresh weekly reading.
 */
export function limitLine(input: QuickSummaryInput): string {
  const { now, timezone, language } = input
  const week = currentReading(input.limits.sevenDay, now)
  if (week?.resetsAt === undefined) return ''
  const used = week.utilization
  const hoursLeft = Math.max(0, (week.resetsAt - now) / HOUR)
  const elapsed = 100 * (1 - Math.min(hoursLeft, WEEK_HOURS) / WEEK_HOURS)
  const circle =
    used < elapsed - EVEN_PACE_POINTS
      ? '🟢'
      : used <= elapsed + EVEN_PACE_POINTS
        ? '🟡'
        : '🔴'
  const percent = Math.max(0, 100 - Math.round(used))
  let amount: string
  if (hoursLeft <= 24) {
    const w = wallClock(week.resetsAt, timezone)
    amount = t('summary.limitUntil', {
      percent,
      time: `${pad(w.hour)}:${pad(w.minute)}`,
    })
  } else {
    const days = Math.floor(hoursLeft / 24)
    const form = new Intl.PluralRules(language).select(days)
    amount = t('summary.limitDays', {
      percent,
      days,
      unit: t(
        form === 'one'
          ? 'summary.day'
          : form === 'few'
            ? 'summary.daysFew'
            : 'summary.daysMany',
      ),
    })
  }
  const idle = input.tasks.filter(
    task => isOpen(task) && parseTask(task.description).meta.run === 'idle',
  ).length
  let line = `${amount} ${circle}`
  if (idle > 0) {
    line += shouldDrainIdle(input.limits, input.policy, now)
      ? t('summary.idleRun', { count: idle })
      : t('summary.idleWait', { count: idle })
  }
  return line
}

/** The date and the blocks the gateway knows, in the order and form of the summary. */
export function quickSummary(input: QuickSummaryInput): string {
  const asked = questions(input)
  const active = working(input)
  const restart = restartLine(input)
  const planned = schedule(input)
  const limit = limitLine(input)
  const head = [dateLine(input.now, input.timezone, input.language), limit]
  const work = [restart, active.length > 0 ? numbered(active) : ''].filter(
    Boolean,
  )
  const blocks = [
    asked.length > 0 ? `${t('summary.needs')}\n${numbered(asked)}` : '',
    work.length > 0 ? `${t('summary.working')}\n${work.join('\n')}` : '',
    ...planned,
  ].filter(Boolean)
  return [head.filter(Boolean).join('\n'), ...blocks].join('\n\n')
}
