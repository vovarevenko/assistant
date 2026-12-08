import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type {
  McpServerConfig,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk'

import { buildOptions } from '../agent/options.ts'
import {
  classifyAssistantCall,
  classifyExecutorCall,
  describeCall,
} from '../agent/permissions.ts'
import { assistantPrompt, executorPrompt, shortId } from '../agent/prompt.ts'
import type { Config } from '../config.ts'
import type { Connector } from '../connectors.ts'
import type { Home } from '../home.ts'
import type { Limits } from '../limits.ts'
import { logger } from '../log.ts'
import type { ProjectCard, Projects } from '../projects.ts'
import { quoteExcerpt, reactionInput } from '../reactions.ts'
import type { SessionRow, Store } from '../store.ts'
import { t } from '../texts.ts'
import { formatZoned } from '../time.ts'
import type { ChatTarget, SendOptions, Transport } from '../transport.ts'
import { Approvals } from './approvals.ts'
import {
  LiveSession,
  type TurnInput,
  type TurnOrigin,
  type TurnOutcome,
} from './live.ts'

const log = logger('sessions')

export interface InboundMessage {
  chatId: number
  threadId?: number
  messageId: number
  text: string
  replyToMessageId?: number
}

/** Reactions the owner has just added to a message: base emoji, custom ones already resolved. */
export interface InboundReaction {
  chatId: number
  messageId: number
  emoji: string[]
}

/** What a session working on a task says about the result. */
export interface TaskReport {
  status: 'done' | 'blocked' | 'failed'
  importance: 'low' | 'high'
  summary: string
}

/** What an agent declares about the turn it is finishing. */
export interface TurnStatus {
  status: 'done' | 'question' | 'waiting'
  /** The question to the owner or what the session waits for, in one line. */
  note: string
  /** Identifiers of the tracker tasks that hold a `waiting` status. */
  tasks: string[]
}

export interface StartExecutorInput {
  project: string
  /** Self-contained task text: the executor sees nothing of the assistant's context. */
  brief: string
  title: string
  model?: string
  effort?: string
  ultracode?: boolean
  /** No chat thread: the owner sees only the final report. */
  background?: boolean
  origin: TurnOrigin
  /** Assistant session that is told when a turn of this session ends. */
  parent?: SessionRow
  taskId?: string
  linearSessionId?: string
  chatId?: number
}

export type TurnListener = (
  session: SessionRow,
  outcome: TurnOutcome,
) => Promise<void>
export type ToolFactory = (
  session: SessionRow,
) => Record<string, McpServerConfig>

export interface SessionsDeps {
  config: Config
  store: Store
  transport: Transport
  limits: Limits
  home: Home
  projects: Projects
  connectors: Connector[]
}

export class SessionError extends Error {}

const TITLE_LIMIT = 48
const SUMMARY_LIMIT = 160
/** The last answer is kept up to this length; a longer one keeps its end, where questions to the owner usually are. */
const LAST_TEXT_LIMIT = 8_000
const REQUEST_LIMIT = 2_000
const EVENT_TEXT_LIMIT = 4_000
const DAY_MS = 86_400_000

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

function tail(text: string, limit: number): string {
  const clean = text.trim()
  return clean.length > limit ? `…${clean.slice(-(limit - 1))}` : clean
}

/** What a session is busy with right now, beyond its stored row. */
export interface SessionActivity {
  /** A turn is in progress. */
  running: boolean
  /** An input waits for a free executor slot. */
  queued: boolean
  /** A tool call waits for the owner's button. */
  awaitingApproval: boolean
  /** A deploy started by this session has not reported back. */
  deploying: boolean
  /** Open sessions this one hears from (it started or messaged them) that are running or queued. */
  busyChildren: SessionRow[]
}

/** Opens every input the gateway writes on its own behalf, so the model does not take it for the owner's words. */
const GATEWAY_EVENT = '[Gateway event, not a message from the owner]'

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const forkKey = (sessionId: string) => `fork:${sessionId}`
const backgroundKey = (chatId: number) => `background:${String(chatId)}`
const DEPLOY_ORIGIN_KEY = 'deploy:origin'

/**
 * Sessions: the conversations between the owner and agents.
 * One Telegram thread is one session. A session of kind `assistant` has the personal
 * context; a session of kind `executor` is plain Claude Code in a project folder.
 */
export class Sessions {
  readonly approvals: Approvals
  /** Set once Linear is connected; only changes what the assistant is told about its tools. */
  linearEnabled = false

  private readonly config: Config
  private readonly store: Store
  private readonly transport: Transport
  private readonly limits: Limits
  private readonly home: Home
  private readonly projects: Projects
  private readonly connectors: Connector[]

  private readonly live = new Map<string, LiveSession>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly drafts = new Map<number, string>()
  private readonly waiting: { sessionId: string; input: TurnInput }[] = []
  private readonly listeners: TurnListener[] = []
  private readonly reports = new Map<string, TaskReport>()
  /** Statuses declared during the running turn, stored when the turn ends. */
  private readonly statuses = new Map<string, TurnStatus>()
  /** Set on shutdown: a turn that ends from now on was cut short by the restart. */
  private stopping = false
  private readonly retried = new Set<string>()
  /** Number of tool calls of a session waiting for the owner's confirmation. */
  private readonly asking = new Map<string, number>()
  private readonly restartAfterTurn = new Set<string>()
  private draftSequence = Math.floor(Math.random() * 1_000_000) + 1
  private toolFactory: ToolFactory = () => ({})

  constructor(deps: SessionsDeps) {
    this.config = deps.config
    this.store = deps.store
    this.transport = deps.transport
    this.limits = deps.limits
    this.home = deps.home
    this.projects = deps.projects
    this.connectors = deps.connectors
    this.approvals = new Approvals(deps.transport)
  }

  setToolFactory(factory: ToolFactory): void {
    this.toolFactory = factory
  }

  onTurnEnd(listener: TurnListener): void {
    this.listeners.push(listener)
  }

  /** Private chat with the primary owner account: proactive messages go there. */
  get primaryChat(): number {
    return this.config.telegram.primaryUserId
  }

  target(session: SessionRow): ChatTarget | undefined {
    return session.chat_id === null
      ? undefined
      : { chatId: session.chat_id, threadId: session.thread_id }
  }

  // --- Inbound ----------------------------------------------------------------------------

  /** A message from the owner: continue the thread's session or open a new assistant session. */
  async receive(message: InboundMessage): Promise<void> {
    const session =
      this.sessionOf(message) ??
      (await this.openAssistantSession(
        message.chatId,
        message.threadId,
        message.text,
      ))
    this.store.bindMessage({
      chat_id: message.chatId,
      message_id: message.messageId,
      session_id: session.id,
      role: 'user',
      claude_uuid: null,
    })
    this.dispatch(session, { text: message.text, origin: 'owner' })
  }

  /**
   * Reactions of the owner to a message of a session. They reach only the session that sent
   * the message and never open a new one. Returns whether the reaction was taken.
   */
  react(reaction: InboundReaction): boolean {
    // A reaction carries no thread, so only a message the gateway bound to a session is traced back.
    const bound = this.store.findMessage(reaction.chatId, reaction.messageId)
    if (bound?.role !== 'assistant') return false
    const session = this.store.getSession(bound.session_id)
    if (!session) return false
    const text = reactionInput(reaction.emoji, bound.text)
    if (!text) return false
    this.dispatch(session, { text, origin: 'owner' })
    return true
  }

  /** The session a message belongs to: by its thread, or, in a chat without threads, by the message it replies to. */
  sessionOf(ref: {
    chatId: number
    threadId?: number
    replyToMessageId?: number
  }): SessionRow | undefined {
    if (ref.threadId !== undefined)
      return this.store.findSessionByThread(ref.chatId, ref.threadId)
    if (ref.replyToMessageId === undefined) return undefined
    const bound = this.store.findMessage(ref.chatId, ref.replyToMessageId)
    return bound ? this.store.getSession(bound.session_id) : undefined
  }

  private async openAssistantSession(
    chatId: number,
    threadId: number | undefined,
    firstText: string,
  ): Promise<SessionRow> {
    const title = clip(firstText, TITLE_LIMIT) || t('session.new')
    const thread =
      threadId ?? (await this.transport.createThread(chatId, title))
    return this.store.createSession({
      kind: 'assistant',
      cwd: this.home.dir,
      chatId,
      threadId: thread ?? null,
      title,
    })
  }

  /** Stops the running turn of the session that owns a thread or a draft. */
  async stop(ref: {
    chatId: number
    threadId?: number
    draftId?: number
  }): Promise<boolean> {
    const byDraft =
      ref.draftId !== undefined ? this.drafts.get(ref.draftId) : undefined
    const sessionId =
      byDraft ??
      (ref.threadId !== undefined
        ? this.store.findSessionByThread(ref.chatId, ref.threadId)?.id
        : undefined)
    return sessionId ? this.interrupt(sessionId) : false
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const live = this.live.get(sessionId)
    if (!live?.busy) return false
    await live.interrupt()
    return true
  }

  // --- Turns ------------------------------------------------------------------------------

  /** Hands an input to a session, starting its process when needed. */
  dispatch(session: SessionRow, input: TurnInput): void {
    // Kept apart from the transcript, so that a turn cut short still shows what was asked.
    if (input.origin === 'owner')
      this.store.updateSession(session.id, {
        last_request: clip(input.text, REQUEST_LIMIT),
      })
    const live = this.live.get(session.id)
    if (live && !live.isClosed) {
      live.push(input)
      this.store.updateSession(session.id, { status: 'running' })
      return
    }
    // The owner's own message is never queued behind background work.
    const overCapacity =
      session.kind === 'executor' &&
      input.origin !== 'owner' &&
      this.busyExecutors() >= this.config.executor.maxParallel
    if (overCapacity) {
      this.waiting.push({ sessionId: session.id, input })
      return
    }
    try {
      this.spawn(session).push(input)
      this.store.updateSession(session.id, { status: 'running' })
    } catch (error) {
      log.error('cannot start session process', { session: session.id, error })
      const target = this.target(session)
      if (target) {
        void this.send(
          target,
          t('session.startFailed', { reason: reasonOf(error) }),
        )
      }
    }
  }

  private busyExecutors(): number {
    let count = 0
    for (const [id, live] of this.live) {
      if (live.busy && this.store.getSession(id)?.kind === 'executor')
        count += 1
    }
    return count
  }

  private drain(): void {
    while (
      this.waiting.length > 0 &&
      this.busyExecutors() < this.config.executor.maxParallel
    ) {
      const next = this.waiting.shift()
      const session = next ? this.store.getSession(next.sessionId) : undefined
      if (next && session) this.dispatch(session, next.input)
    }
  }

  private systemPrompt(session: SessionRow): string {
    const now = Date.now()
    const task = session.task_id
      ? this.store.getTask(session.task_id)
      : undefined
    if (session.kind === 'assistant') {
      return assistantPrompt(this.config, {
        session,
        home: this.home.context(),
        projects: this.projects.list(),
        sessions: this.store.listSessions(),
        connectors: this.connectors,
        limits: this.limits.current(),
        linearEnabled: this.linearEnabled,
        task,
        now,
      })
    }
    const project = session.project
      ? this.projects.get(session.project)
      : undefined
    if (!project) {
      throw new SessionError(`Project "${session.project ?? '?'}" not found`)
    }
    const siblings = this.store
      .listSessions()
      .filter(other => other.project === project.slug)
    return executorPrompt(this.config, {
      session,
      project,
      siblings,
      task,
      now,
    })
  }

  private spawn(session: SessionRow): LiveSession {
    const abort = new AbortController()
    const fork = this.store.kvGet<{ resume: string; at: string }>(
      forkKey(session.id),
    )
    const resume = session.claude_session_id
      ? { claudeSessionId: session.claude_session_id }
      : fork
        ? { claudeSessionId: fork.resume, at: fork.at, fork: true }
        : undefined

    const connectorServers: Record<string, McpServerConfig> = {}
    if (session.kind === 'assistant') {
      for (const connector of this.connectors) {
        const { server } = connector
        if (server)
          connectorServers[connector.name] =
            typeof server === 'function' ? server() : server
      }
    }

    const options = buildOptions({
      config: this.config,
      session,
      systemPrompt: this.systemPrompt(session),
      mcpServers: { ...this.toolFactory(session), ...connectorServers },
      canUseTool: (toolName, input, context) =>
        this.authorize(session.id, toolName, input, context.signal),
      abortController: abort,
      connectors: this.connectors,
      resume,
    })

    this.draftSequence += 1
    const draftId = this.draftSequence
    this.drafts.set(draftId, session.id)

    const live: LiveSession = new LiveSession({
      sessionId: session.id,
      options,
      transport: this.transport,
      limits: this.limits,
      keepAliveMs: this.config.sessions.keepAliveSeconds * 1000,
      draftId,
      target: () => {
        const current = this.store.getSession(session.id)
        return current ? this.target(current) : undefined
      },
      onClaudeSession: claudeSessionId => {
        this.store.updateSession(session.id, {
          claude_session_id: claudeSessionId,
        })
        this.store.kvDelete(forkKey(session.id))
      },
      onTurnEnd: outcome => this.finishTurn(session.id, outcome),
      onClosed: () => {
        if (this.live.get(session.id) === live) {
          this.live.delete(session.id)
          this.aborts.delete(session.id)
        }
        this.drafts.delete(draftId)
        this.drain()
      },
    })
    this.live.set(session.id, live)
    this.aborts.set(session.id, abort)
    live.start()
    return live
  }

  private async finishTurn(
    sessionId: string,
    outcome: TurnOutcome,
  ): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (!session) return

    // The transcript this session pointed at is gone: start over once with the same inputs.
    if (
      outcome.neverStarted &&
      session.claude_session_id &&
      !this.retried.has(sessionId)
    ) {
      this.retried.add(sessionId)
      this.store.updateSession(sessionId, {
        claude_session_id: null,
        status: 'idle',
      })
      const fresh = this.store.getSession(sessionId)
      for (const input of outcome.inputs) {
        if (fresh) {
          this.dispatch(fresh, {
            ...input,
            text: `[The earlier history of this session is unavailable: its transcript was deleted.]\n\n${input.text}`,
          })
        }
      }
      return
    }

    this.recordTurn(session, outcome)
    const live = this.live.get(sessionId)

    const target = this.stopping ? undefined : this.target(session)
    if (target) {
      const body = outcome.interrupted
        ? [outcome.text, `_${t('turn.stopped')}_`].filter(Boolean).join('\n\n')
        : outcome.ok
          ? outcome.text || `_${t('turn.empty')}_`
          : t('turn.failed', { reason: outcome.text })
      try {
        const ids = await this.transport.send(target, body)
        for (const id of ids) {
          this.store.bindMessage({
            chat_id: target.chatId,
            message_id: id,
            session_id: sessionId,
            role: 'assistant',
            claude_uuid: outcome.claudeUuid,
            text: quoteExcerpt(body),
          })
        }
      } catch (error) {
        log.error('cannot deliver the answer', { session: sessionId, error })
      }
    }

    await Promise.all(
      this.listeners.map(listener =>
        listener(session, outcome).catch((error: unknown) => {
          log.error('turn listener failed', { session: sessionId, error })
        }),
      ),
    )
    if (!this.stopping) this.notifyParent(session, outcome)

    if (this.restartAfterTurn.delete(sessionId) && live && !live.busy)
      live.close()
    this.drain()
  }

  /** The session that hears how this turn ended: the parent, when the turn answered it. */
  private parentToTell(
    session: SessionRow,
    outcome: TurnOutcome,
  ): SessionRow | undefined {
    if (
      !session.parent_id ||
      !outcome.inputs.some(input => input.origin === 'assistant')
    )
      return undefined
    return this.store.getSession(session.parent_id)
  }

  /**
   * Stores what a finished turn says: how it ended, the status the agent declared and whether
   * a parent is to hear of it. A turn that answered events about child sessions means the
   * parent has taken their reports in.
   */
  recordTurn(session: SessionRow, outcome: TurnOutcome): void {
    const declared = this.statuses.get(session.id)
    this.statuses.delete(session.id)
    const lastTurn = this.stopping
      ? 'interrupted'
      : outcome.interrupted
        ? 'stopped'
        : outcome.ok
          ? 'ok'
          : 'error'
    // A status only counts for a turn that ended normally: otherwise the outcome is unknown.
    const status = lastTurn === 'ok' ? declared : undefined
    const now = Date.now()
    this.store.updateSession(session.id, {
      status:
        !this.stopping && this.live.get(session.id)?.busy ? 'running' : 'idle',
      last_activity_at: now,
      // A turn cut by a restart told the owner nothing: the last answer stays as it was.
      ...(this.stopping
        ? {}
        : {
            summary: clip(outcome.text, SUMMARY_LIMIT),
            last_text: tail(outcome.text, LAST_TEXT_LIMIT),
          }),
      last_turn: lastTurn,
      turn_status: status?.status ?? '',
      turn_note: status ? clip(status.note, SUMMARY_LIMIT) : '',
      waiting_tasks: status?.tasks.join(', ') ?? '',
      handoff: this.parentToTell(session, outcome) ? 'pending' : '',
    })
    if (lastTurn !== 'ok') return
    for (const input of outcome.inputs) {
      const child = input.about
        ? this.store.getSession(input.about.session)
        : undefined
      // A later turn of the child waits for its own event.
      if (
        child?.handoff === 'pending' &&
        child.last_activity_at === input.about?.turnEndedAt
      )
        this.store.updateSession(child.id, { handoff: 'accepted' })
    }
  }

  /** Tells the assistant session that started an executor how its turn ended. */
  private notifyParent(session: SessionRow, outcome: TurnOutcome): void {
    const parent = this.parentToTell(session, outcome)
    const current = this.store.getSession(session.id)
    if (!parent || !current) return
    const verdict = outcome.interrupted
      ? 'was stopped'
      : outcome.ok
        ? 'finished its turn'
        : 'finished its turn with an error'
    const text = [
      GATEWAY_EVENT,
      `Session "${session.title}" (${shortId(session.id)}) of project ${session.project ?? '—'} ${verdict}.`,
      '',
      'Result:',
      outcome.text.length > EVENT_TEXT_LIMIT
        ? `${outcome.text.slice(0, EVENT_TEXT_LIMIT)}…`
        : outcome.text,
      '',
      'Your reply goes to the owner in this thread. Finish what is left to do, then tell the owner the outcome in a sentence or two.',
    ].join('\n')
    this.dispatch(parent, {
      text,
      origin: 'assistant',
      about: { session: session.id, turnEndedAt: current.last_activity_at },
    })
  }

  private async authorize(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const session = this.store.getSession(sessionId)
    if (!session) {
      return { behavior: 'deny', message: 'The session was deleted.' }
    }
    const verdict =
      session.kind === 'assistant'
        ? classifyAssistantCall(toolName, input)
        : classifyExecutorCall(
            toolName,
            input,
            this.config.executor.sandbox,
            session.cwd,
          )
    if (verdict === 'allow') return { behavior: 'allow', updatedInput: input }
    const target =
      this.target(session) ?? (await this.backgroundTarget(this.primaryChat))
    const header =
      session.chat_id === null
        ? `${t('approval.background', { title: session.title })}\n`
        : ''
    this.asking.set(sessionId, (this.asking.get(sessionId) ?? 0) + 1)
    const allowed = await this.approvals
      .request(target, `${header}${describeCall(toolName, input)}`, signal)
      .finally(() => {
        const left = (this.asking.get(sessionId) ?? 1) - 1
        if (left > 0) this.asking.set(sessionId, left)
        else this.asking.delete(sessionId)
      })
    return allowed
      ? { behavior: 'allow', updatedInput: input }
      : {
          behavior: 'deny',
          message:
            'The owner declined this action. Do not retry it another way: offer a different approach or stop.',
        }
  }

  // --- Sessions for projects and tasks ----------------------------------------------------

  private projectOrThrow(slug: string): ProjectCard {
    const card = this.projects.get(slug)
    if (!card) throw new SessionError(`Project "${slug}" not found`)
    return card
  }

  /** Starts an executor session in a project folder, in a new thread unless `background` is set. */
  async startExecutor(input: StartExecutorInput): Promise<SessionRow> {
    const card = this.projectOrThrow(input.project)
    this.projects.ensureDir(card.dir)
    const chatId = input.chatId ?? input.parent?.chat_id ?? this.primaryChat
    const title = clip(input.title, TITLE_LIMIT) || t('session.untitled')
    const threadTitle = `${card.slug} · ${title}`
    const threadId = input.background
      ? undefined
      : await this.transport.createThread(chatId, threadTitle)
    const session = this.store.createSession({
      kind: 'executor',
      project: card.slug,
      cwd: card.dir,
      title: threadTitle,
      chatId: input.background ? null : chatId,
      threadId: threadId ?? null,
      model: input.model ?? card.model ?? null,
      effort: input.effort ?? card.effort ?? null,
      ultracode: input.ultracode ?? false,
      parentId: input.parent?.id ?? null,
      taskId: input.taskId ?? null,
      linearSessionId: input.linearSessionId ?? null,
    })
    const target = this.target(session)
    if (target && input.brief) {
      // The owner did not write this brief: show what the session was asked to do.
      await this.transport
        .send(target, `**${t('session.brief')}**\n\n${input.brief}`, {
          silent: true,
        })
        .catch(() => undefined)
    }
    if (input.brief)
      this.dispatch(session, { text: input.brief, origin: input.origin })
    return session
  }

  /** Starts an assistant-profile session without a chat, for a task that needs personal tools. */
  startBackgroundAssistant(input: {
    title: string
    brief: string
    taskId?: string
    linearSessionId?: string
    model?: string
    effort?: string
  }): SessionRow {
    const session = this.store.createSession({
      kind: 'assistant',
      cwd: this.home.dir,
      title: clip(input.title, TITLE_LIMIT),
      taskId: input.taskId ?? null,
      linearSessionId: input.linearSessionId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
    })
    this.dispatch(session, { text: input.brief, origin: 'scheduler' })
    return session
  }

  /** The pinned thread named after the project, where the owner talks to the project directly. */
  async ensureProjectThread(
    card: ProjectCard,
    chatId: number = this.primaryChat,
  ): Promise<SessionRow | undefined> {
    const existing = this.store.findProjectMainSession(card.slug, chatId)
    if (existing) return existing
    const threadId = await this.transport.createThread(chatId, card.title)
    if (threadId === undefined) return undefined
    return this.store.createSession({
      kind: 'executor',
      project: card.slug,
      cwd: card.dir,
      title: card.title,
      chatId,
      threadId,
      pinned: true,
      model: card.model ?? null,
      effort: card.effort ?? null,
    })
  }

  /** Follows a project rename: sessions point at the new folder, the main thread gets the new title. */
  async projectRenamed(oldSlug: string, card: ProjectCard): Promise<void> {
    this.store.renameProject(oldSlug, card.slug, card.dir)
    const sessions = this.store
      .listSessions()
      .filter(candidate => candidate.project === card.slug)
    for (const session of sessions) this.live.get(session.id)?.close()
    await Promise.all(
      sessions
        .filter(session => session.pinned)
        .map(session => this.rename(session.id, card.title)),
    )
  }

  /** Gives a session without a chat its own thread, so the owner can read the result and answer. */
  async attachThread(
    session: SessionRow,
    title: string,
    chatId: number = this.primaryChat,
  ): Promise<ChatTarget> {
    const threadId = await this.transport.createThread(
      chatId,
      clip(title, TITLE_LIMIT),
    )
    this.store.updateSession(session.id, {
      chat_id: chatId,
      thread_id: threadId ?? null,
    })
    return { chatId, threadId: threadId ?? null }
  }

  /** The pinned "background" thread: silent reports and confirmations of sessions without a chat. */
  async backgroundTarget(chatId: number): Promise<ChatTarget> {
    const known = this.store.kvGet<string>(backgroundKey(chatId))
    const session = known ? this.store.getSession(known) : undefined
    if (session) return { chatId, threadId: session.thread_id }
    const title = t('session.background')
    const threadId = await this.transport.createThread(chatId, title)
    const created = this.store.createSession({
      kind: 'assistant',
      cwd: this.home.dir,
      title,
      chatId,
      threadId: threadId ?? null,
      pinned: true,
    })
    this.store.kvSet(backgroundKey(chatId), created.id)
    return { chatId, threadId: threadId ?? null }
  }

  /** A message from the gateway itself to the owner, in the background thread. */
  async notify(
    markdown: string,
    options: { silent?: boolean } = {},
  ): Promise<void> {
    try {
      await this.transport.send(
        await this.backgroundTarget(this.primaryChat),
        markdown,
        { silent: options.silent },
      )
    } catch (error) {
      log.error('cannot notify the owner', { error })
    }
  }

  // --- Management -------------------------------------------------------------------------

  list(): SessionRow[] {
    return this.store.listSessions()
  }

  /** What a session is busy with: the live state the stored row does not show. */
  activity(session: SessionRow): SessionActivity {
    const queuedIds = new Set(this.waiting.map(entry => entry.sessionId))
    const isRunning = (row: SessionRow) =>
      this.live.get(row.id)?.busy === true || row.status === 'running'
    return {
      running: isRunning(session),
      queued: queuedIds.has(session.id),
      awaitingApproval: this.asking.has(session.id),
      deploying: this.store.kvGet<string>(DEPLOY_ORIGIN_KEY) === session.id,
      busyChildren: this.store
        .listSessions()
        .filter(
          child =>
            child.parent_id === session.id &&
            (isRunning(child) || queuedIds.has(child.id)),
        ),
    }
  }

  /** Finds a session by its id or by the short id shown to the model. */
  resolve(ref: string): SessionRow {
    const needle = ref.trim().toLowerCase()
    const matches = this.store
      .listSessions()
      .filter(
        session =>
          session.id === needle ||
          (needle.length >= 6 && session.id.startsWith(needle)),
      )
    const [match, ...others] = matches
    if (match && others.length === 0) return match
    throw new SessionError(
      match
        ? `"${ref}" matches several sessions`
        : `Session "${ref}" not found`,
    )
  }

  async rename(sessionId: string, title: string): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (!session) return
    const clean = clip(title, TITLE_LIMIT)
    const prefix =
      session.kind === 'executor' && session.project && !session.pinned
        ? `${session.project} · `
        : ''
    const full =
      prefix && !clean.startsWith(prefix) ? `${prefix}${clean}` : clean
    this.store.updateSession(sessionId, { title: full })
    if (session.chat_id !== null && session.thread_id !== null) {
      await this.transport
        .renameThread(session.chat_id, session.thread_id, full)
        .catch((error: unknown) => {
          log.debug('thread rename failed', { error })
        })
    }
  }

  setPinned(sessionId: string, pinned: boolean): void {
    this.store.updateSession(sessionId, { pinned: pinned ? 1 : 0 })
  }

  /** Makes `parentId` the session that hears how turns of `sessionId` end. */
  adopt(sessionId: string, parentId: string): void {
    this.store.updateSession(sessionId, { parent_id: parentId })
  }

  async sendFile(
    target: ChatTarget,
    path: string,
    caption?: string,
  ): Promise<void> {
    await this.transport.sendFile(target, path, caption)
  }

  /** Sends a message of the gateway itself into a chat or thread. */
  async send(
    target: ChatTarget,
    markdown: string,
    options: SendOptions = {},
  ): Promise<void> {
    await this.transport
      .send(target, markdown, options)
      .catch((error: unknown) => {
        log.error('cannot send message', { error })
      })
  }

  /** Changes the model of a session; the running process is replaced after the current turn. */
  setModel(
    sessionId: string,
    model: string | undefined,
    effort: string | undefined,
  ): void {
    this.store.updateSession(sessionId, {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    })
    this.restartAfterTurn.add(sessionId)
  }

  /** Deletes a session: its process, its thread with all messages and, for the assistant, its transcript. */
  async remove(session: SessionRow): Promise<void> {
    this.aborts.get(session.id)?.abort()
    this.live.get(session.id)?.close()
    this.live.delete(session.id)
    this.reports.delete(session.id)
    this.statuses.delete(session.id)
    this.asking.delete(session.id)
    this.store.kvDelete(forkKey(session.id))
    if (session.chat_id !== null && session.thread_id !== null) {
      await this.transport
        .deleteThread(session.chat_id, session.thread_id)
        .catch((error: unknown) => {
          log.warn('thread delete failed', { session: session.id, error })
        })
    }
    if (session.kind === 'assistant' && session.claude_session_id) {
      // Executor transcripts belong to another unix user and expire through Claude Code's own cleanup.
      const folder = session.cwd.replace(/[^a-zA-Z0-9]/g, '-')
      rmSync(
        join(
          this.config.paths.assistantConfig,
          'projects',
          folder,
          `${session.claude_session_id}.jsonl`,
        ),
        { force: true },
      )
    }
    this.store.deleteSession(session.id)
  }

  /** Deletes sessions idle for longer than the configured time-to-live. Returns how many were deleted. */
  async sweepExpired(now: number = Date.now()): Promise<number> {
    const expired = this.store.expiredSessions(
      now - this.config.sessions.ttlDays * DAY_MS,
    )
    await Promise.all(expired.map(session => this.remove(session)))
    if (expired.length > 0) {
      log.info('expired sessions deleted', { count: expired.length })
    }
    return expired.length
  }

  // --- Deploys that restart the gateway ---------------------------------------------------

  /** Remembers the session that asked for a deploy: the deploy of the gateway itself ends its process. */
  noteDeployStarted(sessionId: string): void {
    this.store.kvSet(DEPLOY_ORIGIN_KEY, sessionId)
  }

  noteDeployFinished(): void {
    this.store.kvDelete(DEPLOY_ORIGIN_KEY)
  }

  /**
   * After a restart caused by a deploy: hands the outcome to the session that asked for it,
   * so that the conversation gets its ending. Returns false when there is no such session.
   */
  reportRestart(outcome: string): boolean {
    const sessionId = this.store.kvGet<string>(DEPLOY_ORIGIN_KEY)
    this.store.kvDelete(DEPLOY_ORIGIN_KEY)
    const session = sessionId ? this.store.getSession(sessionId) : undefined
    if (typeof session?.chat_id !== 'number') return false
    this.dispatch(session, {
      text: `${GATEWAY_EVENT}\nA deploy started in this conversation restarted the gateway, which may have cut your turn short. Outcome: ${outcome}\nTell the owner the result in a sentence or two.`,
      origin: 'assistant',
    })
    return true
  }

  // --- Turn statuses ----------------------------------------------------------------------

  /** Remembers the status an agent declared; it is stored with the outcome when the turn ends. */
  setTurnStatus(sessionId: string, status: TurnStatus): void {
    this.statuses.set(sessionId, status)
  }

  // --- Task reports -----------------------------------------------------------------------

  setReport(sessionId: string, report: TaskReport): void {
    this.reports.set(sessionId, report)
  }

  takeReport(sessionId: string): TaskReport | undefined {
    const report = this.reports.get(sessionId)
    this.reports.delete(sessionId)
    return report
  }

  // --- Commands ---------------------------------------------------------------------------

  /** Opens another session in the project of the current thread. */
  async commandNew(message: InboundMessage, text: string): Promise<void> {
    const current = this.sessionOf(message)
    const reply: ChatTarget = {
      chatId: message.chatId,
      threadId: message.threadId,
    }
    if (!current?.project) {
      await this.transport.send(reply, t('new.notProject'))
      return
    }
    const session = await this.startExecutor({
      project: current.project,
      brief: text,
      title: text || t('session.new'),
      origin: 'owner',
      chatId: message.chatId,
    })
    const target = this.target(session)
    if (target && !text) {
      await this.transport.send(
        target,
        t('new.prompt', { project: current.project }),
      )
    }
    const link =
      session.thread_id !== null
        ? this.transport.threadLink(session.thread_id)
        : undefined
    await this.transport.send(
      reply,
      t('new.opened', {
        session: link ? `[${session.title}](${link})` : session.title,
      }),
    )
  }

  /** Branches a session off at the assistant message the command replies to. */
  async commandFork(message: InboundMessage, text: string): Promise<void> {
    const reply: ChatTarget = {
      chatId: message.chatId,
      threadId: message.threadId,
    }
    const bound =
      message.replyToMessageId !== undefined
        ? this.store.findMessage(message.chatId, message.replyToMessageId)
        : undefined
    const source = bound ? this.store.getSession(bound.session_id) : undefined
    if (
      !bound ||
      !source?.claude_session_id ||
      bound.role !== 'assistant' ||
      !bound.claude_uuid
    ) {
      await this.transport.send(reply, t('fork.usage'))
      return
    }
    const title = clip(`⑂ ${source.title}`, TITLE_LIMIT)
    const threadId = await this.transport.createThread(message.chatId, title)
    const session = this.store.createSession({
      kind: source.kind,
      project: source.project,
      cwd: source.cwd,
      title,
      chatId: message.chatId,
      threadId: threadId ?? null,
      model: source.model,
      effort: source.effort,
      ultracode: source.ultracode === 1,
      parentId: source.parent_id,
    })
    this.store.kvSet(forkKey(session.id), {
      resume: source.claude_session_id,
      at: bound.claude_uuid,
    })
    const target = this.target(session) ?? reply
    if (text) this.dispatch(session, { text, origin: 'owner' })
    else await this.transport.send(target, t('fork.created'))
    const link =
      threadId !== undefined ? this.transport.threadLink(threadId) : undefined
    if (link) {
      await this.transport.send(
        reply,
        t('fork.opened', { session: `[${title}](${link})` }),
      )
    }
  }

  /** List of sessions of a chat with links to their threads. */
  describe(chatId: number): string {
    const sessions = this.store
      .listSessions()
      .filter(session => session.chat_id === chatId)
    if (sessions.length === 0) return t('sessions.none')
    const timezone = this.config.owner.timezone
    const lines = sessions.map(session => {
      const link =
        session.thread_id !== null
          ? this.transport.threadLink(session.thread_id)
          : undefined
      const title = session.title || t('session.untitled')
      const name = link ? `[${title}](${link})` : title
      const scope =
        session.kind === 'assistant'
          ? t('sessions.assistant')
          : (session.project ?? '—')
      const state =
        session.status === 'running'
          ? t('sessions.running')
          : t('sessions.activity', {
              time: formatZoned(session.last_activity_at, timezone),
            })
      const expiresAt =
        session.last_activity_at + this.config.sessions.ttlDays * DAY_MS
      const fate = session.pinned
        ? t('sessions.kept')
        : t('sessions.expires', {
            date: formatZoned(expiresAt, timezone).slice(0, 10),
          })
      return `- ${name} — ${scope}, ${state}, ${fate}`
    })
    const headless = this.store
      .listSessions()
      .filter(session => session.chat_id === null).length
    if (headless > 0) {
      lines.push(`\n${t('sessions.headless', { count: headless })}`)
    }
    return `**${t('sessions.title')}**\n\n${lines.join('\n')}`
  }

  /** What is running and how much of the subscription is used. */
  status(): string {
    const running = this.store
      .listSessions()
      .filter(session => session.status === 'running')
    const limits = this.limits.current()
    const timezone = this.config.owner.timezone
    const window = (label: string, value: typeof limits.fiveHour) => {
      if (!value) return `- ${t('limits.unknown', { label })}`
      const percent = Math.round(value.utilization)
      return value.resetsAt
        ? `- ${t('limits.usedUntil', { label, percent, time: formatZoned(value.resetsAt, timezone) })}`
        : `- ${t('limits.used', { label, percent })}`
    }
    return [
      `**${t('status.title')}**`,
      '',
      running.length > 0
        ? running
            .map(
              session => `- ${t('status.running', { title: session.title })}`,
            )
            .join('\n')
        : `- ${t('status.idle')}`,
      this.waiting.length > 0
        ? `- ${t('status.queue', { count: this.waiting.length })}`
        : '',
      '',
      `**${t('limits.title')}**`,
      '',
      window(t('limits.fiveHour'), limits.fiveHour),
      window(t('limits.week'), limits.sevenDay),
    ]
      .filter((line, index, all) => line !== '' || all[index - 1] !== '')
      .join('\n')
  }

  /** Stops every process. Sessions stay resumable: their transcripts are on disk. */
  shutdown(): void {
    this.stopping = true
    for (const abort of this.aborts.values()) abort.abort()
    for (const live of this.live.values()) live.close()
  }
}
