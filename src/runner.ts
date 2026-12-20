import type { Config } from './config.ts'
import { canRunBackground, type Limits } from './limits.ts'
import type { AgentActivityContent, LinearApi } from './linear/api.ts'
import { decide, nextRun, parseTask, type TaskMeta } from './linear/meta.ts'
import { logger } from './log.ts'
import type { Projects } from './projects.ts'
import type { TurnOutcome } from './sessions/live.ts'
import type { Sessions, TaskReport } from './sessions/service.ts'
import type { SessionRow, Store, TaskRow } from './store.ts'
import type { Tasks } from './tasks.ts'
import { t } from './texts.ts'

const log = logger('runner')

const OPEN_STATES = new Set(['triage', 'backlog', 'unstarted'])
/** Heads what the owner wrote in Linear, to tell it apart from the task description. */
const OWNER_MESSAGE = 'Message from the owner in the task tracker:'

/** The part of Linear's AgentSessionEvent webhook payload the gateway reads. */
export interface AgentSessionEvent {
  action: 'created' | 'prompted'
  agentSession: { id: string; issueId?: string; issue?: { id: string } }
  agentActivity?: {
    content?: { body?: string }
    body?: string
    signal?: string
  }
}

export interface RunnerDeps {
  /** The configuration of the realm whose tracker this runner serves. */
  config: Config
  store: Store
  tasks: Tasks
  api: LinearApi
  sessions: Sessions
  limits: Limits
  projects: Projects
}

/** What a tick of one realm leaves for the instance to decide. */
export interface TickResult {
  /**
   * Tasks of the realm that are due and not running, in the order they should start. The
   * instance starts them as background slots free up, see `BackgroundWork`.
   */
  due: TaskRow[]
  /**
   * Due work of the realm is held back: the limits pause it, or the last tick of the realm is
   * still under way. Idle tasks wait meanwhile.
   */
  held?: boolean
  /** The idle task the realm would run next on spare capacity. */
  idle?: TaskRow
}

/**
 * Executes the tasks of one realm: decides when each issue delegated to its assistant runs,
 * starts a session of the realm for it and writes the outcome back to the realm's Linear and,
 * when it matters, to the primary account of the realm in Telegram.
 */
export class TaskRunner {
  readonly realm: string
  private readonly deps: RunnerDeps
  private syncedAt = 0
  private ticking = false
  private limitNoticeSent = false
  /** Tasks being started: marked running before their session exists. */
  private readonly starting = new Set<string>()

  constructor(deps: RunnerDeps) {
    this.deps = deps
    this.realm = deps.config.realm
    deps.sessions.onTurnEnd((session, outcome) =>
      session.realm === this.realm
        ? this.onTurnEnd(session, outcome)
        : Promise.resolve(),
    )
  }

  /**
   * Called on a timer: refreshes the task cache and tells what is due. Nothing is started here:
   * the instance shares the background slots among realms and starts the tasks it picks.
   */
  async tick(now: number = Date.now()): Promise<TickResult> {
    if (this.ticking) return { due: [], held: true }
    this.ticking = true
    try {
      const { config, tasks, limits } = this.deps
      if (now - this.syncedAt >= (config.linear?.pollMinutes ?? 5) * 60_000) {
        await tasks.sync()
        this.syncedAt = now
      }

      const due: TaskRow[] = []
      const idle: TaskRow[] = []
      const lost: TaskRow[] = []
      for (const task of tasks.list()) {
        if (task.running) {
          if (this.isLost(task)) lost.push(task)
          continue
        }
        const decision = this.decision(task, now)
        if (decision === 'run') due.push(task)
        else if (decision === 'idle') idle.push(task)
      }
      await Promise.all(lost.map(task => this.releaseLost(task)))
      if (due.length > 0) {
        if (!canRunBackground(limits.current(), config.limits, now)) {
          await this.noticeLimit(due.length)
          return { due: [], held: true }
        }
        this.limitNoticeSent = false
      }
      return { due, idle: idle[0] }
    } catch (error) {
      log.error('task tick failed', { realm: this.realm, error })
      return { due: [] }
    } finally {
      this.ticking = false
    }
  }

  private decision(task: TaskRow, now: number): 'run' | 'idle' | 'none' {
    const { meta } = parseTask(task.description)
    const decision = decide(
      {
        stateType: task.state_type,
        dueDate: task.due_date,
        lastRunAt: task.last_run_at,
      },
      meta,
      now,
      this.deps.config.owner.timezone,
    )
    return decision.action === 'run' || decision.action === 'idle'
      ? decision.action
      : 'none'
  }

  /**
   * A task marked running that has no session to report its run: the session of the run was
   * deleted before its turn ended, say. Nothing would ever end its run. Sessions of earlier runs
   * have their run reported; one with a turn in progress reports when the turn ends.
   */
  private isLost(task: TaskRow): boolean {
    if (this.starting.has(task.id)) return false
    return !this.deps.store
      .listSessions(this.realm)
      .some(
        session =>
          session.task_id === task.id &&
          (session.task_run === '' || session.status === 'running'),
      )
  }

  /** Ends the run of a lost task as failed and says so in Linear and in the background thread. */
  private async releaseLost(task: TaskRow): Promise<void> {
    const { store, api } = this.deps
    store.markTaskRun(this.realm, task.id, 'failed')
    log.warn('running task has no session', {
      realm: this.realm,
      task: task.identifier,
    })
    const text = t('task.lost', { task: `[${task.identifier}](${task.url})` })
    await api.createComment(task.id, text).catch((error: unknown) => {
      log.warn('linear comment failed', { error })
    })
    await this.notify(text)
  }

  /** A message from the gateway to the primary account of the realm. */
  private notify(markdown: string, silent = false): Promise<boolean> {
    return this.deps.sessions.notify(markdown, {
      silent,
      chatId: this.deps.config.telegram.primaryUserId,
    })
  }

  /** One message when background work stops for the limits, not one per tick. */
  private async noticeLimit(waiting: number): Promise<void> {
    if (this.limitNoticeSent) return
    this.limitNoticeSent = true
    await this.notify(t('limits.backgroundPaused', { count: waiting }), true)
  }

  /** A webhook from Linear: an issue was delegated to the assistant, or the owner wrote into its agent session. */
  async handleAgentSessionEvent(event: AgentSessionEvent): Promise<void> {
    const { store, tasks, sessions } = this.deps
    const linearSessionId = event.agentSession.id
    const issueId = event.agentSession.issueId ?? event.agentSession.issue?.id
    if (!issueId) return

    if (event.action === 'prompted') {
      const existing =
        store.findSessionByLinearSession(this.realm, linearSessionId) ??
        store.findSessionByTask(this.realm, issueId)
      if (event.agentActivity?.signal === 'stop') {
        if (existing) await sessions.interrupt(existing.id)
        await this.activity(linearSessionId, {
          type: 'response',
          body: t('linear.stopped'),
        })
        return
      }
      const text =
        event.agentActivity?.content?.body ?? event.agentActivity?.body ?? ''
      if (existing) {
        store.updateSession(existing.id, { linear_session_id: linearSessionId })
        await this.activity(
          linearSessionId,
          { type: 'thought', body: t('linear.accepted') },
          true,
        )
        sessions.dispatch(existing, {
          text: `${OWNER_MESSAGE}\n\n${text}`,
          origin: 'owner',
        })
        return
      }
      await this.start(await tasks.get(issueId), linearSessionId, text)
      return
    }

    const task = await tasks.get(issueId)
    // A session the gateway opened itself for a run that is already under way.
    if (
      task.running ||
      store.findSessionByLinearSession(this.realm, linearSessionId)
    )
      return
    const decision = this.decision(task, Date.now())
    if (decision === 'run') {
      await this.start(task, linearSessionId)
      return
    }
    const { meta } = parseTask(task.description)
    const body =
      decision === 'idle'
        ? t('linear.idle')
        : meta.run === 'manual'
          ? t('linear.manual')
          : meta.at
            ? t('linear.scheduled', { time: meta.at })
            : t('linear.noted')
    await this.activity(linearSessionId, { type: 'response', body })
  }

  private async activity(
    linearSessionId: string,
    content: AgentActivityContent,
    ephemeral = false,
  ): Promise<void> {
    await this.deps.api
      .createAgentActivity(linearSessionId, content, ephemeral)
      .catch((error: unknown) => {
        log.warn('linear activity failed', { error })
      })
  }

  private brief(task: TaskRow, body: string, ownerMessage?: string): string {
    return [
      `Task from the tracker: ${task.identifier} "${task.title}"`,
      task.due_date ? `Due: ${task.due_date}` : '',
      `Link: ${task.url}`,
      '',
      body || '(no description: go by the title)',
      ownerMessage ? `\n${OWNER_MESSAGE}\n\n${ownerMessage}` : '',
      '',
      'When you finish, call the `task_report` tool: status, importance and a short summary. If you cannot go on without an answer from the owner, report `blocked` with the exact question.',
    ]
      .filter((line, index, all) => line !== '' || all[index - 1] !== '')
      .join('\n')
  }

  /** Starts a session of the realm for a task. The instance calls it for the idle task it picked. */
  async start(
    task: TaskRow,
    linearSessionId?: string,
    ownerMessage?: string,
  ): Promise<void> {
    const { store, tasks, api, sessions, projects } = this.deps
    store.markTaskRunning(this.realm, task.id, true)
    this.starting.add(task.id)
    let linearSession = linearSessionId
    try {
      const { meta, body } = parseTask(task.description)
      linearSession ??= await api
        .createAgentSession(task.id)
        .catch(() => undefined)
      if (OPEN_STATES.has(task.state_type)) {
        await tasks.setState(task, 'started').catch((error: unknown) => {
          log.warn('cannot move task to started', {
            task: task.identifier,
            error,
          })
        })
      }
      if (linearSession)
        await this.activity(
          linearSession,
          { type: 'thought', body: t('linear.starting') },
          true,
        )

      const title = `${task.identifier} ${task.title}`
      const brief = this.brief(task, body, ownerMessage)
      const project =
        meta.project && projects.get(meta.project) ? meta.project : undefined
      if (project) {
        await sessions.startExecutor({
          realm: this.realm,
          project,
          brief,
          title,
          model: meta.model,
          effort: meta.effort,
          ultracode: meta.ultracode,
          origin: 'scheduler',
          taskId: task.id,
          linearSessionId: linearSession,
        })
      } else {
        sessions.startBackgroundAssistant({
          realm: this.realm,
          title,
          brief,
          taskId: task.id,
          linearSessionId: linearSession,
          model: meta.model,
          effort: meta.effort,
        })
      }
      log.info('task started', {
        realm: this.realm,
        task: task.identifier,
        project: project ?? 'assistant',
      })
    } catch (error) {
      store.markTaskRun(this.realm, task.id, 'failed')
      log.error('cannot start task', {
        realm: this.realm,
        task: task.identifier,
        error,
      })
      const text = t('task.startFailed', {
        task: `[${task.identifier}](${task.url})`,
        reason: error instanceof Error ? error.message : String(error),
      })
      if (linearSession)
        await this.activity(linearSession, { type: 'error', body: text })
      else
        await api.createComment(task.id, text).catch((failure: unknown) => {
          log.warn('linear comment failed', { error: failure })
        })
      await this.notify(text)
    } finally {
      this.starting.delete(task.id)
    }
  }

  private async onTurnEnd(
    session: SessionRow,
    outcome: TurnOutcome,
  ): Promise<void> {
    if (!session.task_id) return
    const { store, sessions } = this.deps
    const task = store.getTask(this.realm, session.task_id)
    if (!task) return

    const explicit = sessions.takeReport(session.id)
    const fromOwner = outcome.inputs.every(input => input.origin === 'owner')
    if (fromOwner && !explicit) {
      // A follow-up conversation about the task: mirror the answer, leave status and schedule alone.
      if (session.linear_session_id && outcome.text)
        await this.activity(session.linear_session_id, {
          type: 'response',
          body: outcome.text,
        })
      return
    }

    const report: TaskReport = explicit ?? {
      status: outcome.interrupted ? 'blocked' : outcome.ok ? 'done' : 'failed',
      importance: outcome.ok && !outcome.interrupted ? 'low' : 'high',
      summary:
        outcome.text || t(outcome.interrupted ? 'task.stopped' : 'task.noText'),
    }
    await this.publish(session, task, report)
  }

  /** Writes the outcome to Linear, moves the task on and tells the owner when it matters. */
  private async publish(
    session: SessionRow,
    task: TaskRow,
    report: TaskReport,
  ): Promise<void> {
    const { store, tasks, api, sessions, config } = this.deps
    const { meta } = parseTask(task.description)

    const content: AgentActivityContent = {
      type:
        report.status === 'done'
          ? 'response'
          : report.status === 'blocked'
            ? 'elicitation'
            : 'error',
      body: report.summary,
    }
    if (session.linear_session_id)
      await this.activity(session.linear_session_id, content)
    else
      await api
        .createComment(task.id, report.summary)
        .catch((error: unknown) => {
          log.warn('linear comment failed', { error })
        })

    store.markTaskRun(this.realm, task.id, report.status)
    // A repeating task stays open: the session itself remembers that its run is over.
    store.updateSession(session.id, { task_run: report.status })
    if (report.status === 'done') {
      const next: TaskMeta | undefined = nextRun(
        meta,
        Date.now(),
        config.owner.timezone,
      )
      const update = next
        ? tasks.saveMeta(task, next, 'todo')
        : tasks.setState(task, 'done')
      await update.catch((error: unknown) => {
        log.warn('cannot update task after run', {
          task: task.identifier,
          error,
        })
      })
    }

    const link = `[${task.identifier}](${task.url})`
    const needsAttention =
      report.status !== 'done' ||
      report.importance === 'high' ||
      meta.report === 'always'
    if (needsAttention) {
      const icon =
        report.status === 'done'
          ? '✅'
          : report.status === 'blocked'
            ? '❓'
            : '⚠️'
      const current = store.getSession(session.id)
      const target =
        (current && sessions.target(current)) ??
        (await sessions.attachThread(
          session,
          `${task.identifier} ${task.title}`,
        ))
      await sessions.send(
        target,
        `${icon} ${link} ${task.title}\n\n${report.summary}`,
      )
      return
    }
    if (meta.report !== 'silent') {
      // The report goes whole: the thread of background work is where the owner reads it.
      await this.notify(`✅ ${link} ${task.title}\n\n${report.summary}`, true)
    }
    // Nothing more will happen in a finished session that has no chat.
    const current = store.getSession(session.id)
    if (current?.chat_id === null) await sessions.remove(current)
  }
}
