import {
  formatZoned,
  nextOccurrence,
  parsePeriod,
  zonedToEpoch,
} from '../time.ts'

/**
 * When a task is executed:
 * - `now`: as soon as it is delegated (the default for an issue without a block);
 * - `scheduled`: at `at`;
 * - `idle`: when spare subscription capacity allows, or when the due date gets close;
 * - `manual`: never by the scheduler; the issue is a tracked item some session works through.
 */
export type RunMode = 'now' | 'scheduled' | 'idle' | 'manual'

/** Whether the owner is told about the result in Telegram. The result is always written to the issue. */
export type ReportMode = 'always' | 'important' | 'silent'

/** Machine-readable settings of a task, kept in a fenced `assistant` block of the issue description. */
export interface TaskMeta {
  run: RunMode
  /** Wall-clock time in the owner's time zone, "YYYY-MM-DD HH:mm". Not before this moment. */
  at?: string
  /** Repeat period: "12h", "1d", "2w", "1m". */
  repeat?: string
  /** For idle tasks with a due date: how long before the due date the task stops waiting. */
  lead?: string
  /** Project slug: run as an executor in that project's directory. */
  project?: string
  model?: string
  effort?: string
  ultracode?: boolean
  /**
   * The owner takes part in the task: they do it themselves, or it is a discussion or a decision
   * with them, even when an executor runs it. Only the status summary tells such a task from work
   * done without the owner; the scheduler runs both the same way.
   */
  reminder?: boolean
  report: ReportMode
}

const BLOCK = /```assistant[ \t]*\r?\n([\s\S]*?)\r?\n?```/
const RUN_MODES = new Set<string>(['now', 'scheduled', 'idle', 'manual'])
const REPORT_MODES = new Set<string>(['always', 'important', 'silent'])
const TRUE_WORDS = new Set(['yes', 'true', 'on'])

export const DEFAULT_META: TaskMeta = { run: 'now', report: 'important' }

/** Where a sentence ends: a stop, then a space and a capital letter, a digit or an opening mark. */
const SENTENCE_END = /(?<=[.!?…]["'»)\]]*)\s+(?=[\p{Lu}\p{N}"«([])/u
/** A word that Telegram takes for a link: a file name with an extension, with or without a path. */
const FILE_NAME =
  /^[\p{L}\p{N}_@~+./-]*[\p{L}\p{N}_@~+-]\.[A-Za-z][A-Za-z0-9]*$/u
/** What sits around a word and is not a part of it. */
const AROUND = /^([\s"'«([*_]*)(.*?)([\s"'»)\]*_.,;:!?…]*)$/u

/**
 * A short summary of what a task is about: the first paragraph of its human-written text,
 * without code blocks and the settings block, flattened to one line. It is whole sentences:
 * the first one always, even a long one, then the next ones while they fit in `limit`. A
 * sentence is never cut, so the summary never ends in an ellipsis.
 *
 * File names and paths are marked as code: Telegram makes a link of `services.md`, because
 * `.md` is a domain, and code is the one thing it leaves alone.
 */
export function taskSummary(
  description: string | null | undefined,
  limit = 300,
): string {
  const { body } = parseTask(description)
  const text = body
    // A block that is never closed runs to the end of the text.
    .replaceAll(/```[\s\S]*?(?:```|$)/gu, '\n\n')
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replaceAll(/`([^`]*)`/gu, '$1')
    // A heading says nothing yet: the paragraph under it does.
    .replaceAll(/^[ \t]*#{1,6}[ \t].*$/gmu, '')
  const paragraph =
    text
      .split(/\n\s*\n/u)
      .map(part =>
        part
          .split(/\r?\n/u)
          .map(line => line.replace(/^\s*(?:>|[-*+]|\d+[.)])\s+/u, ''))
          .join(' ')
          .replaceAll(/\s+/gu, ' ')
          .trim(),
      )
      .find(part => part !== '') ?? ''
  const [first = '', ...rest] = paragraph.split(SENTENCE_END)
  let summary = first
  for (const sentence of rest) {
    if (summary.length + 1 + sentence.length > limit) break
    summary += ` ${sentence}`
  }
  return markFileNames(summary)
}

/** Wraps every file name and path of a line in backticks. */
function markFileNames(line: string): string {
  return line
    .split(' ')
    .map(word => {
      const [, before = '', core = '', after = ''] = AROUND.exec(word) ?? []
      const isUrl = /^[a-z][a-z0-9+.-]*:\/\//iu.test(core)
      const isAbbreviation = /^(?:e\.g|i\.e)$/iu.test(core)
      return FILE_NAME.test(core) && !isUrl && !isAbbreviation
        ? `${before}\`${core}\`${after}`
        : word
    })
    .join(' ')
}

/** Splits an issue description into the task settings and the human-written text. */
export function parseTask(description: string | null | undefined): {
  meta: TaskMeta
  body: string
} {
  const text = description ?? ''
  const match = BLOCK.exec(text)
  if (!match) return { meta: { ...DEFAULT_META }, body: text.trim() }

  const meta: TaskMeta = { ...DEFAULT_META }
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (!value) continue
    switch (key) {
      case 'run':
        if (RUN_MODES.has(value)) meta.run = value as RunMode
        break
      case 'report':
        if (REPORT_MODES.has(value)) meta.report = value as ReportMode
        break
      case 'at':
        meta.at = value.replace('T', ' ')
        break
      case 'repeat':
        if (parsePeriod(value)) meta.repeat = value
        break
      case 'lead':
        if (parsePeriod(value)) meta.lead = value
        break
      case 'project':
        meta.project = value
        break
      case 'model':
        meta.model = value
        break
      case 'effort':
        meta.effort = value
        break
      case 'ultracode':
        meta.ultracode = TRUE_WORDS.has(value.toLowerCase())
        break
      case 'reminder':
        meta.reminder = TRUE_WORDS.has(value.toLowerCase())
        break
      default:
        break
    }
  }
  const body =
    `${text.slice(0, match.index)}${text.slice(match.index + match[0].length)}`.trim()
  return { meta, body }
}

/** Renders the settings block. Defaults are left out so that a plain task has no block at all. */
export function renderMeta(meta: TaskMeta): string {
  const lines: string[] = []
  if (meta.run !== 'now') lines.push(`run: ${meta.run}`)
  if (meta.at) lines.push(`at: ${meta.at}`)
  if (meta.repeat) lines.push(`repeat: ${meta.repeat}`)
  if (meta.lead) lines.push(`lead: ${meta.lead}`)
  if (meta.project) lines.push(`project: ${meta.project}`)
  if (meta.model) lines.push(`model: ${meta.model}`)
  if (meta.effort) lines.push(`effort: ${meta.effort}`)
  if (meta.ultracode) lines.push('ultracode: yes')
  if (meta.reminder) lines.push('reminder: yes')
  if (meta.report !== 'important') lines.push(`report: ${meta.report}`)
  return lines.length > 0 ? ['```assistant', ...lines, '```'].join('\n') : ''
}

/** Full issue description: the human-written text followed by the settings block. */
export function withMeta(body: string, meta: TaskMeta): string {
  const block = renderMeta(meta)
  return [body.trim(), block].filter(Boolean).join('\n\n')
}

export type TaskDecision =
  | { action: 'run' }
  /** Eligible, but waits for spare subscription capacity. */
  | { action: 'idle' }
  | { action: 'wait'; until: number }
  | { action: 'none' }

const CLOSED_STATES = new Set(['completed', 'canceled', 'duplicate'])
const DEFAULT_LEAD = '1d'

export interface TaskTiming {
  stateType: string
  dueDate: string | null
  lastRunAt: number | null
}

/** Decides what the scheduler does with a task right now. Pure: no clock, no I/O. */
export function decide(
  task: TaskTiming,
  meta: TaskMeta,
  now: number,
  timeZone: string,
): TaskDecision {
  if (CLOSED_STATES.has(task.stateType) || meta.run === 'manual')
    return { action: 'none' }

  const at = meta.at ? zonedToEpoch(meta.at, timeZone) : undefined
  if (at !== undefined && at > now) return { action: 'wait', until: at }

  // One automatic run per occurrence: later runs are started by the owner, not by the clock.
  const ranThisOccurrence =
    task.lastRunAt !== null && (at === undefined || task.lastRunAt >= at)
  if (ranThisOccurrence) return { action: 'none' }

  if (meta.run !== 'idle') return { action: 'run' }

  const due = task.dueDate ? zonedToEpoch(task.dueDate, timeZone) : undefined
  if (due !== undefined) {
    const lead = parsePeriod(meta.lead ?? DEFAULT_LEAD) ?? {
      amount: 1,
      unit: 'd' as const,
    }
    const leadMs =
      lead.unit === 'h'
        ? lead.amount * 3_600_000
        : lead.amount *
          86_400_000 *
          (lead.unit === 'w' ? 7 : lead.unit === 'm' ? 30 : 1)
    if (now >= due - leadMs) return { action: 'run' }
  }
  return { action: 'idle' }
}

/**
 * Settings for the next occurrence of a repeating task, or `undefined` when the task does
 * not repeat. The next time is counted from the previous planned time, so a late run does
 * not shift the schedule.
 */
export function nextRun(
  meta: TaskMeta,
  now: number,
  timeZone: string,
): TaskMeta | undefined {
  const period = meta.repeat ? parsePeriod(meta.repeat) : undefined
  if (!period) return undefined
  const anchor = (meta.at ? zonedToEpoch(meta.at, timeZone) : undefined) ?? now
  const next = nextOccurrence(anchor, period, now, timeZone)
  return {
    ...meta,
    run: meta.run === 'now' ? 'scheduled' : meta.run,
    at: formatZoned(next, timeZone),
  }
}
