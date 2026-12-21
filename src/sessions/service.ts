import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'

import type {
  McpServerConfig,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk'

import {
  buildOptions,
  folderCheck,
  type OptionsInput,
  STARTED_ELSEWHERE,
} from '../agent/options.ts'
import {
  classifyAssistantCall,
  classifyExecutorCall,
  describeCall,
} from '../agent/permissions.ts'
import { assistantPrompt, executorPrompt, shortId } from '../agent/prompt.ts'
import { closedPaths, executorHome, PROCESSES } from '../agent/settings.ts'
import { browserServers } from '../browser/servers.ts'
import { awaitsClone, cloneProject } from '../clone.ts'
import { type Config, MAIN_REALM } from '../config.ts'
import {
  closedReal,
  foldName,
  inboxRoot,
  LEADS_ELSEWHERE,
  openedAt,
  overlaps,
  real,
  realOutside,
  realWithin,
  whyUnfollowed,
  within,
} from '../files.ts'
import type { Limits, Workload } from '../limits.ts'
import { taskSummary } from '../linear/meta.ts'
import { logger } from '../log.ts'
import { programPlaceOf, programPlaces } from '../programs.ts'
import { folderPath, type ProjectCard } from '../projects.ts'
import { quoteExcerpt, reactionInput } from '../reactions.ts'
import type { Realm, Realms } from '../realms.ts'
import type { SessionRow, Store } from '../store.ts'
import { quickSummary, type RestartWait, threadName } from '../summary.ts'
import { t } from '../texts.ts'
import { formatZoned } from '../time.ts'
import type {
  ChatTarget,
  OutgoingFile,
  SendOptions,
  Transport,
} from '../transport.ts'
import { Approvals } from './approvals.ts'
import {
  LiveSession,
  type TurnInput,
  type TurnOrigin,
  type TurnOutcome,
} from './live.ts'

/** Devices: under `/dev/fd` the gateway's own open files appear by number. */
const DEVICES = '/dev'

/** The largest file a bot sends to Telegram. */
const SEND_LIMIT = 50 * 1024 * 1024

const log = logger('sessions')

export interface InboundMessage {
  chatId: number
  threadId?: number
  messageId: number
  /** The other messages that make up this one, as the rest of an album. */
  alsoMessageIds?: number[]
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
  /**
   * A thread of its own in Telegram, where the owner follows the work and writes to it. Without
   * one the owner sees only what the session that started it passes on.
   */
  thread?: boolean
  origin: TurnOrigin
  /** Assistant session that is told when a turn of this session ends. */
  parent?: SessionRow
  taskId?: string
  linearSessionId?: string
  /** The chat of the thread, when the session gets one. */
  chatId?: number
  /** The realm of a session that has neither a parent nor a chat, such as a task of its tracker. */
  realm?: string
}

export type TurnListener = (
  session: SessionRow,
  outcome: TurnOutcome,
) => Promise<void>
export type ToolFactory = (
  session: SessionRow,
) => Record<string, McpServerConfig>

export interface SessionsDeps {
  /** Settings of the instance: the configuration of the main realm. */
  config: Config
  store: Store
  transport: Transport
  limits: Limits
  realms: Realms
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
export const GATEWAY_EVENT = '[Gateway event, not a message from the owner]'

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const forkKey = (sessionId: string) => `fork:${sessionId}`

/** The last answer of a session: the Claude session and the message it ended with. */
const answerKey = (sessionId: string) => `answer:${sessionId}`

/** Set when the conversation of a session starts over without its history. */
const lostKey = (sessionId: string) => `lost:${sessionId}`

/** Marks a session the gateway opened for the thread of one of its commands. */
const commandKey = (sessionId: string) => `command:${sessionId}`

/** How a gateway command ended, for the session of its thread. */
export interface CommandOutcome {
  /** `done` when left out: the command has nothing more to do. */
  status?: 'done' | 'question' | 'waiting'
  /** For `question` and `waiting`: what is asked or awaited, in one line. */
  note?: string
  /** The command failed: the owner should hear why. */
  failed?: boolean
}

/** Opens the first input of a conversation that started over without its history. */
const HISTORY_LOST =
  '[The earlier history of this session is unavailable: its conversation could not be taken up again.]'

/**
 * How Claude Code says that it cannot take up a conversation: its transcript is gone, or it
 * cannot branch off at the message it was given. Any other failure before the process started,
 * a restart of the gateway among them, leaves the conversation to be taken up next time.
 */
const NOT_FOUND = /\bNo (?:conversation|message) found with\b/u
const backgroundKey = (chatId: number) => `background:${String(chatId)}`

/** Whether Telegram refused a message because its thread no longer exists. */
const threadGone = (error: unknown): boolean =>
  error instanceof Error &&
  /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/iu.test(
    error.message,
  )
/** The session a running deploy reports to, one per realm: deploys of two realms may overlap. */
const deployKey = (realm: string) =>
  realm === MAIN_REALM ? 'deploy:origin' : `deploy:origin:${realm}`

/** Inputs a stopping gateway did not start a turn for: they wait on disk for the next start. */
const DEFERRED_KEY = 'deferred'
/**
 * A deploy a turn waited for that ended this long before the stop began, or later, is the one
 * that stops the gateway: the deploy script sends the signal and exits at once.
 */
const DEPLOY_GRACE_MS = 10_000
const MINUTE_MS = 60_000
/**
 * How long the process of a background task may stay silent before the gateway gives up on it:
 * one that has not reported its start (Claude Code does within seconds), and one that has. A
 * foreground command of Claude Code runs for 10 minutes at most, and a turn waiting for the
 * owner's button is not silent.
 */
const START_SILENCE_MS = 5 * MINUTE_MS
const TURN_SILENCE_MS = 30 * MINUTE_MS

/** An input handed to a session; kept on disk while it waits for a restart. */
export interface PendingInput {
  sessionId: string
  input: TurnInput
}

/** Asks a session to take up the turn a restart cut short. */
const CONTINUE_CUT_TURN =
  'A restart of the gateway cut your previous turn short, and the gateway has started again. Continue from where you stopped. First check what is already done (files, git, the state of the tools), and do not repeat a step with effects outside that already went through. If the work was finished, give the answer you would have given.'

/**
 * Comes before the words the owner wrote to a session while the gateway was restarting, when the
 * gateway also asks that session to go on or tells it how a deploy ended: one input carries both,
 * so that the session does not ask again what the owner has already answered.
 */
const OWNER_WROTE_MEANWHILE =
  'While the gateway was restarting, the owner wrote to you in this conversation. Their words below are newer than anything above: answer them as well, and do not ask the owner again what they already answer.'

/** Sessions whose background work a stop ended, kept until the next start tells them. */
const CUT_WORK_KEY = 'background:cut'

interface CutWork {
  sessionId: string
  /** What the work was: the descriptions Claude Code gave it. */
  work: string[]
}

/** Tells a session that the restart ended its background work. */
const backgroundCut = (work: readonly string[]) =>
  `A restart of the gateway ended the Claude Code process of this session, and with it the background work that was still running: ${work.join('; ')}. No notification of its end will come. Check what it got done (files, git, its transcripts), then start again what is still needed or finish the work yourself, and end the turn with its status.`

/** Tells the session that asked for a deploy how it ended. */
const deployOutcome = (outcome: string) =>
  `A deploy started in this conversation restarted the gateway, which may have cut your turn short. Outcome: ${outcome}\nTell the owner the result in a sentence or two.`

/**
 * Who the turn that takes up a cut one answers: the party of the cut turn. A turn cut by a crash
 * left no record of it, so it is told from the session: the one that started it, a task, or the
 * owner.
 */
function continuationOrigin(session: SessionRow): TurnOrigin {
  const stored = session.resume_origin
  if (stored === 'owner' || stored === 'assistant' || stored === 'scheduler')
    return stored
  if (session.parent_id) return 'assistant'
  return session.task_id ? 'scheduler' : 'owner'
}

/** The party a turn answered: the session that sent any of its inputs, else a task, else the owner. */
function originOf(inputs: readonly TurnInput[]): TurnOrigin {
  if (inputs.some(input => input.origin === 'assistant')) return 'assistant'
  if (inputs.some(input => input.origin === 'scheduler')) return 'scheduler'
  return 'owner'
}

/**
 * Sessions: the conversations between the owner and agents.
 * One Telegram thread is one session. A session of kind `assistant` has the personal
 * context; a session of kind `executor` is plain Claude Code in a project folder.
 *
 * A session belongs to one realm for its whole life: its memory, projects, tools and the
 * other sessions it can see are those of that realm.
 */
export class Sessions {
  readonly approvals: Approvals
  /**
   * The realms whose Linear application is installed; only changes what the assistant of the
   * realm is told about its tools.
   */
  readonly linearRealms = new Set<string>()

  private readonly config: Config
  private readonly store: Store
  private readonly transport: Transport
  private readonly limits: Limits
  private readonly realms: Realms

  private readonly live = new Map<string, LiveSession>()
  private readonly aborts = new Map<string, AbortController>()
  private readonly drafts = new Map<number, string>()
  private readonly waiting: { sessionId: string; input: TurnInput }[] = []
  private readonly listeners: TurnListener[] = []
  private readonly reports = new Map<string, TaskReport>()
  /** When the turn that runs now began, for the summary: kept in memory, a restart cuts turns anyway. */
  private readonly turnStarted = new Map<string, number>()
  /** Statuses declared during the running turn, stored when the turn ends. */
  private readonly statuses = new Map<string, TurnStatus>()
  /** Set on shutdown: a turn that ends from now on was cut short by the restart. */
  private stopping = false
  /**
   * Set when the gateway is about to stop: running turns go on to their end, and no new turn
   * starts; inputs for one wait on disk for the next start.
   */
  private draining = false
  /** When the graceful stop began. */
  private stopBegan: number | undefined
  /** When the last deploy a turn of the session waited for ended, by session. */
  private readonly deployEnded = new Map<string, number>()
  /** Sessions whose thread heard during this stop that their message waits for the restart. */
  private readonly toldDeferred = new Set<string>()
  private readonly retried = new Set<string>()
  /** Number of tool calls of a session waiting for the owner's confirmation. */
  private readonly asking = new Map<string, number>()
  /** Threads being opened for sessions without a chat that ask the owner, by session. */
  private readonly opening = new Map<string, Promise<ChatTarget>>()
  /** Clones of project repositories under way, by project folder. */
  private readonly clones = new Map<string, Promise<void>>()
  /** Inputs waiting for the clone the first process of their session needs, by session. */
  private readonly awaitingClone = new Map<string, Set<TurnInput>>()
  private readonly restartAfterTurn = new Set<string>()
  /**
   * Sessions whose process Claude Code started outside the folder the gateway checked, with the
   * Claude session they had before that process.
   */
  private readonly startedElsewhere = new Map<
    string,
    OptionsInput['resume'] | undefined
  >()
  private draftSequence = Math.floor(Math.random() * 1_000_000) + 1
  private toolFactory: ToolFactory = () => ({})

  constructor(deps: SessionsDeps) {
    this.config = deps.config
    this.store = deps.store
    this.transport = deps.transport
    this.limits = deps.limits
    this.realms = deps.realms
    this.approvals = new Approvals(deps.transport)
    this.detachMisplaced()
  }

  /**
   * A session stays in the realm it was opened in. When the realm files change and its chat
   * now belongs to another realm or to none, the session leaves the chat: the thread is free
   * for a session of the new realm, and nothing of the old one can be continued from it.
   * A session of a realm that has no file any more is deleted: the number of the realm may be
   * given to someone else later, who must not find it among their sessions.
   */
  private detachMisplaced(): void {
    for (const session of this.store.listSessions()) {
      if (!this.realms.get(session.realm)) {
        log.warn('session deleted: its realm is not configured any more', {
          session: session.id,
          realm: session.realm,
        })
        this.store.kvDelete(forkKey(session.id))
        this.store.kvDelete(answerKey(session.id))
        this.store.kvDelete(lostKey(session.id))
        this.store.deleteSession(session.id)
      } else if (
        session.chat_id !== null &&
        this.realms.ofAccount(session.chat_id)?.key !== session.realm
      ) {
        log.warn('session detached: its chat is not of its realm any more', {
          session: session.id,
          realm: session.realm,
        })
        this.store.detachSession(session.id)
      }
    }
  }

  /** The realm of a session. One whose realm file is gone cannot run. */
  private realmOf(session: SessionRow): Realm {
    const realm = this.realms.get(session.realm)
    if (!realm) {
      throw new SessionError(
        `The realm "${session.realm}" of this session is not configured any more`,
      )
    }
    return realm
  }

  /** A configured realm by its key. */
  private realmByKey(key: string): Realm {
    const realm = this.realms.get(key)
    if (!realm) throw new SessionError(`Realm "${key}" is not configured`)
    return realm
  }

  /** The realm of a chat the bot serves. */
  private realmOfChat(chatId: number): Realm {
    const realm = this.realms.ofAccount(chatId)
    if (!realm) throw new SessionError('This chat belongs to no realm')
    return realm
  }

  setToolFactory(factory: ToolFactory): void {
    this.toolFactory = factory
  }

  onTurnEnd(listener: TurnListener): void {
    this.listeners.push(listener)
  }

  target(session: SessionRow): ChatTarget | undefined {
    return session.chat_id === null
      ? undefined
      : { chatId: session.chat_id, threadId: session.thread_id }
  }

  /** The open session that started this one and hears how its turns end, if any. */
  private parentOf(session: SessionRow): SessionRow | undefined {
    if (!session.parent_id || session.parent_id === session.id) return undefined
    return this.store.getSession(session.parent_id)
  }

  /**
   * Where the owner reads what a session sends on its own, without opening a thread: its own
   * thread, else the thread of the session that started it, as far up as one has a thread.
   */
  reachable(session: SessionRow): ChatTarget | undefined {
    for (const current of this.lineage(session)) {
      const own = this.target(current)
      if (own) return own
    }
    return undefined
  }

  /**
   * The session and those that started it, up to the first without a parent. Sessions that
   * pass messages to each other each adopt the other, so the walk stops at one it has seen.
   */
  private lineage(session: SessionRow): SessionRow[] {
    const chain: SessionRow[] = []
    for (
      let current: SessionRow | undefined = session;
      current && !chain.some(seen => seen.id === current?.id);
      current = this.parentOf(current)
    )
      chain.push(current)
    return chain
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
    // Every message of an album leads to the session: a reply to any of them is found there.
    for (const messageId of [
      message.messageId,
      ...(message.alsoMessageIds ?? []),
    ])
      this.store.bindMessage({
        chat_id: message.chatId,
        message_id: messageId,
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
    if (threadId !== undefined) this.markReadyThread(chatId, threadId)
    const thread =
      threadId ??
      (await this.transport.createThread(chatId, title, { assistant: true }))
    const realm = this.realmOfChat(chatId)
    return this.store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      chatId,
      threadId: thread ?? null,
      title,
    })
  }

  /**
   * Puts the assistant icon on a thread Telegram opened itself, which the gateway did not
   * create with it. Does not hold the answer back; a failure only goes to the log.
   */
  private markReadyThread(chatId: number, threadId: number): void {
    void this.transport
      .markAssistantThread(chatId, threadId)
      .then(marked => {
        if (!marked)
          log.warn('assistant thread icon not set', { chatId, threadId })
        return undefined
      })
      .catch((error: unknown) => {
        log.warn('assistant thread icon failed', {
          chatId,
          threadId,
          error: String(error),
        })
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
    // Inputs that wait for a clone are dropped with the process they would start, and their turn
    // ends stopped.
    const waiting = this.awaitingClone.get(sessionId)
    const dropped = this.awaitingClone.delete(sessionId)
    const session = this.store.getSession(sessionId)
    if (waiting && waiting.size > 0 && session)
      await this.endUntaken(session, [...waiting], {
        interrupted: true,
        text: '',
      })
    const live = this.live.get(sessionId)
    if (!live?.busy) return dropped
    await live.interrupt()
    return true
  }

  // --- Turns ------------------------------------------------------------------------------

  private markRunning(sessionId: string): void {
    this.store.updateSession(sessionId, { status: 'running' })
    if (!this.turnStarted.has(sessionId))
      this.turnStarted.set(sessionId, Date.now())
  }

  /**
   * Hands an input to a session, starting its process when needed. The first process of an
   * executor waits for the clone of its project's repository; `cloned` marks the input handed on
   * once the clone is done.
   */
  dispatch(session: SessionRow, input: TurnInput, cloned = false): void {
    // Kept apart from the transcript, so that a turn cut short still shows what was asked. The
    // time tells a question of the last turn the owner has answered from one still open.
    if (input.origin === 'owner' && !cloned && !input.continued)
      this.store.updateSession(session.id, {
        last_request: clip(input.text, REQUEST_LIMIT),
        last_request_at: Date.now(),
      })
    // A stopping gateway starts no turn and lets no running one grow: what comes waits for the
    // next start, so the restart waits only for the work it found.
    if (this.draining || this.stopping) {
      this.defer(session, input)
      return
    }
    const live = this.live.get(session.id)
    if (live && !live.isClosed) {
      live.push(input)
      this.markRunning(session.id)
      return
    }
    // The owner's own message is never queued behind background work; the gateway taking up the
    // turns a restart cut short is.
    const overCapacity =
      session.kind === 'executor' &&
      (input.origin !== 'owner' || input.continued === true) &&
      this.busyExecutors() >= this.config.executor.maxParallel
    if (overCapacity) {
      this.waiting.push({ sessionId: session.id, input })
      return
    }
    try {
      const clone = cloned ? undefined : this.pendingClone(session)
      if (clone) {
        const waiting = this.awaitingClone.get(session.id) ?? new Set()
        waiting.add(input)
        this.awaitingClone.set(session.id, waiting)
        void this.afterClone(clone, session, input)
        return
      }
      this.spawn(session).push(input)
      this.markRunning(session.id)
    } catch (error) {
      this.startFailed(session, error, input)
    }
  }

  /**
   * Hands the input on once the clone it waits for is done, unless the session was stopped or
   * deleted meanwhile: the input then goes with it.
   */
  private async afterClone(
    clone: Promise<void>,
    session: SessionRow,
    input: TurnInput,
  ): Promise<void> {
    let failure: { error: unknown } | undefined
    try {
      await clone
    } catch (error) {
      failure = { error }
    }
    const waiting = this.awaitingClone.get(session.id)
    const kept = waiting?.delete(input) ?? false
    if (waiting?.size === 0) this.awaitingClone.delete(session.id)
    const current = this.store.getSession(session.id)
    if (!kept || current === undefined) {
      log.info('input dropped: its session stopped during the clone', {
        session: session.id,
      })
      return
    }
    if (failure) this.startFailed(current, failure.error, input)
    else this.dispatch(current, input, true)
  }

  /**
   * Tells the thread of a session that its process could not start; a session without a thread,
   * the thread of the session that started it. The input ends as a failed turn: a task of the
   * tracker is reported and stops running.
   */
  private startFailed(
    session: SessionRow,
    error: unknown,
    input: TurnInput,
  ): void {
    log.error('cannot start session process', { session: session.id, error })
    const reason = reasonOf(error)
    const target = this.reachable(session)
    if (target)
      void this.send(
        target,
        this.target(session)
          ? t('session.startFailed', { reason })
          : t('session.startFailedNamed', {
              session: session.title || t('session.untitled'),
              reason,
            }),
      )
    void this.endUntaken(session, [input], {
      interrupted: false,
      text: t('session.notStarted', { reason }),
    })
  }

  /**
   * Ends a turn no process took up: its process could not start, or the turn was stopped while
   * it waited for the clone. It is recorded and heard by the listeners as any turn is, so the
   * task of the tracker it runs gets its outcome. A stopping gateway keeps the inputs of a turn
   * that could not start for the next start instead.
   */
  private async endUntaken(
    session: SessionRow,
    inputs: TurnInput[],
    ended: { interrupted: boolean; text: string },
  ): Promise<void> {
    if ((this.stopping || this.draining) && !ended.interrupted) {
      for (const input of inputs) this.defer(session, input)
      return
    }
    const outcome: TurnOutcome = {
      ok: false,
      interrupted: ended.interrupted,
      text: ended.text,
      claudeUuid: null,
      durationMs: 0,
      inputs,
      neverStarted: true,
      historyNotice: false,
    }
    this.recordTurn(session, outcome)
    await Promise.all(
      this.listeners.map(listener =>
        listener(session, outcome).catch((error: unknown) => {
          log.error('turn listener failed', { session: session.id, error })
        }),
      ),
    )
  }

  /**
   * Gives up on the turns of background tasks whose process shows no sign of life: one that has
   * not started `START_SILENCE_MS` after it got its input, or one silent for `TURN_SILENCE_MS`.
   * Nobody watches such a turn, and its task would stay running until the gateway restarts. The
   * process is killed, and the turn ends as failed with the reason. Returns the sessions given up.
   */
  abandonStalled(now: number = Date.now()): string[] {
    if (this.stopping) return []
    const abandoned: string[] = []
    for (const [id, live] of this.live) {
      const silence = live.silence(now)
      if (!silence) continue
      const limit = silence.started ? TURN_SILENCE_MS : START_SILENCE_MS
      if (silence.ms < limit) continue
      const session = this.store.getSession(id)
      const task = session?.task_id
        ? this.store.getTask(session.realm, session.task_id)
        : undefined
      if (!task?.running) continue
      const minutes = Math.round(limit / MINUTE_MS)
      live.abandon(
        t(silence.started ? 'session.silent' : 'session.noStart', { minutes }),
      )
      abandoned.push(id)
    }
    return abandoned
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
    if (this.draining || this.stopping) return
    while (
      this.waiting.length > 0 &&
      this.busyExecutors() < this.config.executor.maxParallel
    ) {
      const next = this.waiting.shift()
      const session = next ? this.store.getSession(next.sessionId) : undefined
      if (next && session) this.dispatch(session, next.input)
    }
  }

  /**
   * The text appended to Claude Code's system prompt for a session. Everything in it comes
   * from the realm of the session: its memory, its projects, its sessions, its tools.
   */
  systemPrompt(session: SessionRow): string {
    const realm = this.realmOf(session)
    const now = Date.now()
    const task = session.task_id
      ? this.store.getTask(session.realm, session.task_id)
      : undefined
    if (session.kind === 'assistant') {
      return assistantPrompt(realm.config, {
        session,
        home: realm.home.context(),
        projects: realm.projects.list(),
        sessions: this.store.listSessions(realm.key),
        connectors: realm.connectors,
        limits: this.limits.current(),
        linearEnabled: this.linearRealms.has(realm.key),
        task,
        now,
      })
    }
    const project = session.project
      ? realm.projects.get(session.project)
      : undefined
    if (!project) {
      throw new SessionError(`Project "${session.project ?? '?'}" not found`)
    }
    const siblings = this.store
      .listSessions(realm.key)
      .filter(other => other.project === project.slug)
    return executorPrompt(realm.config, {
      session,
      project,
      siblings,
      task,
      now,
    })
  }

  private spawn(row: SessionRow): LiveSession {
    const realm = this.realmOf(row)
    // The folder of a project can be replaced by a link at any time, so it is checked again
    // each time a process starts there.
    const session =
      row.kind === 'executor' ? this.inCheckedFolder(realm, row) : row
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
      for (const connector of realm.connectors) {
        const { server } = connector
        if (server)
          connectorServers[connector.name] =
            typeof server === 'function' ? server() : server
      }
    } else {
      // A browser is no personal tool: an executor gets its own, with a profile of its own and
      // without the vault.
      Object.assign(connectorServers, browserServers(realm.config, 'executor'))
    }

    this.startedElsewhere.delete(session.id)
    const inFolder = folderCheck(
      session.cwd,
      cwd => {
        try {
          return this.projectDir(realm, {
            slug: session.project ?? '?',
            dir: cwd,
          })
        } catch {
          return undefined
        }
      },
      () => {
        this.startedElsewhere.set(session.id, resume)
      },
    )
    const options = buildOptions({
      config: realm.config,
      session,
      systemPrompt: this.systemPrompt(session),
      mcpServers: { ...this.toolFactory(session), ...connectorServers },
      canUseTool: (toolName, input, context) =>
        this.authorize(session.id, toolName, input, context.signal),
      abortController: abort,
      connectors: realm.connectors,
      resume,
      inFolder,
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
        // Drafts belong to the conversations of the owner with the assistant: an executor reports
        // in finished messages, and a draft that hangs while it waits blocks the chat.
        if (session.kind === 'executor') return undefined
        const current = this.store.getSession(session.id)
        return current ? this.target(current) : undefined
      },
      waitsForOwner: () => this.asking.has(session.id),
      historyNotice: () =>
        this.store.kvGet<boolean>(lostKey(session.id))
          ? HISTORY_LOST
          : undefined,
      onClaudeSession: (claudeSessionId, cwd) => {
        // A built-in command such as `/compact` that starts the process runs without the hook
        // that checks the folder; its turn is dropped all the same.
        if (session.kind === 'executor') inFolder(cwd)
        this.store.updateSession(session.id, {
          claude_session_id: claudeSessionId,
        })
        this.store.kvDelete(forkKey(session.id))
        this.retried.delete(session.id)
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

  /**
   * Takes a process out of its session before it exits: the next input starts a new one. Returns
   * the inputs it was given and has not taken yet.
   */
  private letGo(sessionId: string, live: LiveSession): TurnInput[] {
    this.live.delete(sessionId)
    this.aborts.delete(sessionId)
    return live.release()
  }

  private async finishTurn(
    sessionId: string,
    ended: TurnOutcome,
  ): Promise<void> {
    const session = this.store.getSession(sessionId)
    if (!session) return
    // Claude Code stays in the folder it started in: the next turn starts a new process,
    // checked again. The process that started elsewhere has written where it started into the
    // conversation it took up, so the next one branches off before that, at the last answer.
    const elsewhere = this.startedElsewhere.has(sessionId)
    if (elsewhere) {
      this.restartAfterTurn.add(sessionId)
      const resumed = this.startedElsewhere.get(sessionId)
      const answer = this.store.kvGet<{ resume: string; at: string }>(
        answerKey(sessionId),
      )
      const branch = resumed?.fork
        ? resumed.at && { resume: resumed.claudeSessionId, at: resumed.at }
        : resumed && answer
      this.store.updateSession(sessionId, { claude_session_id: null })
      if (branch) this.store.kvSet(forkKey(sessionId), branch)
      else {
        this.store.kvDelete(forkKey(sessionId))
        // With nothing to branch off at, the next process starts over and says so.
        if (resumed) this.store.kvSet(lostKey(sessionId), true)
      }
    } else if (session.kind === 'executor' && ended.ok) {
      if (ended.claudeUuid && session.claude_session_id)
        this.store.kvSet(answerKey(sessionId), {
          resume: session.claude_session_id,
          at: ended.claudeUuid,
        })
      // A turn without an answer of its own, such as `/compact` or `/clear`, leaves no place
      // to branch off at: Claude Code cannot branch off before a compaction.
      else this.store.kvDelete(answerKey(sessionId))
    }
    const outcome: TurnOutcome = elsewhere
      ? { ...ended, ok: false, text: STARTED_ELSEWHERE }
      : ended
    // Inputs of a process the restart stopped before it began never reached the agent: they wait
    // for the next start as they are.
    if (this.stopping && outcome.neverStarted)
      for (const input of outcome.inputs) this.defer(session, input)
    // A process can report its session before it has taken the input. If that turn was stopped
    // before an answer, the next turn still needs the notice, even in the same process.
    if (
      !elsewhere &&
      outcome.historyNotice &&
      (outcome.ok || outcome.claudeUuid !== null)
    )
      this.store.kvDelete(lostKey(sessionId))

    // The conversation this session pointed at cannot be taken up: its transcript was deleted,
    // or Claude Code cannot branch off where the fork key says. Start over once with the same
    // inputs, in a new process: the failing one is still on its way out.
    const pointed =
      session.claude_session_id !== null ||
      this.store.kvGet(forkKey(sessionId)) !== undefined
    if (
      outcome.neverStarted &&
      NOT_FOUND.test(outcome.text) &&
      !elsewhere &&
      pointed &&
      !this.stopping &&
      !this.retried.has(sessionId)
    ) {
      this.retried.add(sessionId)
      const failing = this.live.get(sessionId)
      const left = failing ? this.letGo(sessionId, failing) : []
      this.store.updateSession(sessionId, {
        claude_session_id: null,
        status: 'idle',
      })
      this.store.kvDelete(forkKey(sessionId))
      this.store.kvDelete(answerKey(sessionId))
      this.store.kvSet(lostKey(sessionId), true)
      for (const input of [...outcome.inputs, ...left]) {
        const fresh = this.store.getSession(sessionId)
        if (fresh) this.dispatch(fresh, input)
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

    // A turn the gateway takes up after the restart, or whose inputs wait for it, is reported
    // when the turn after the restart ends.
    const later =
      this.stopping &&
      (outcome.neverStarted ||
        this.store.getSession(sessionId)?.resume === 'due')
    if (!later)
      await Promise.all(
        this.listeners.map(listener =>
          listener(session, outcome).catch((error: unknown) => {
            log.error('turn listener failed', { session: sessionId, error })
          }),
        ),
      )
    if (!this.stopping) this.notifyParent(session, outcome)

    // A stopping gateway keeps no process warm for a follow-up.
    if (
      (this.restartAfterTurn.delete(sessionId) || this.draining) &&
      live &&
      !live.busy
    )
      live.close()
    this.drain()
  }

  /**
   * The session that hears how this turn ended: the parent, when the turn answered it. A turn the
   * process ran by itself, when its background work ended or another Claude Code session wrote to
   * it, answers nobody: the parent hears of it unless it ended well and still waits (`status`).
   */
  private parentToTell(
    session: SessionRow,
    outcome: TurnOutcome,
    status: string | undefined,
  ): SessionRow | undefined {
    if (!session.parent_id) return undefined
    const answered = outcome.inputs.some(input => input.origin === 'assistant')
    const byItself =
      outcome.inputs.length === 0 &&
      !(outcome.ok && !outcome.interrupted && status === 'waiting')
    if (!answered && !byItself) return undefined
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
    // A turn cut by the restart is taken up at the next start once: a turn that was itself taken
    // up is left to the owner, so a turn that brings the gateway down does not run in a loop.
    // One whose process never began has its inputs waiting as they are.
    const resume: Partial<SessionRow> = !this.stopping
      ? { resume: '', resume_origin: '' }
      : outcome.neverStarted
        ? {}
        : session.resume === 'sent'
          ? { resume: '', resume_origin: '' }
          : { resume: 'due', resume_origin: originOf(outcome.inputs) }
    const now = Date.now()
    const stillRunning = !this.stopping && this.live.get(session.id)?.busy
    if (stillRunning) this.turnStarted.set(session.id, now)
    else this.turnStarted.delete(session.id)
    this.store.updateSession(session.id, {
      status: stillRunning ? 'running' : 'idle',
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
      handoff: this.parentToTell(session, outcome, status?.status)
        ? 'pending'
        : '',
      ...resume,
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
    const current = this.store.getSession(session.id)
    const parent = current
      ? this.parentToTell(session, outcome, current.turn_status || undefined)
      : undefined
    if (!parent || !current) return
    const verdict = outcome.interrupted
      ? 'was stopped'
      : outcome.ok
        ? 'finished its turn'
        : 'finished its turn with an error'
    const byItself =
      outcome.inputs.length === 0
        ? ' It started this turn by itself: its background work ended, or another Claude Code session wrote to it.'
        : ''
    const status =
      outcome.ok && !outcome.interrupted
        ? current.turn_status
          ? `Turn status: ${current.turn_status}${current.turn_note ? ` — ${current.turn_note}` : ''}`
          : 'Turn status: none declared, so the outcome of the turn is unclear.'
        : undefined
    const work = this.live.get(session.id)?.backgroundWork ?? []
    const text = [
      GATEWAY_EVENT,
      `Session "${session.title}" (${shortId(session.id)}) of project ${session.project ?? '—'} ${verdict}.${byItself}`,
      '',
      'Result:',
      outcome.text.length > EVENT_TEXT_LIMIT
        ? `${outcome.text.slice(0, EVENT_TEXT_LIMIT)}…`
        : outcome.text || '(no text)',
      ...(status ? ['', status] : []),
      ...(work.length > 0
        ? [
            '',
            `Its background work is still running: ${work.join('; ')}. The session takes up its end in a turn of its own, and the gateway sends another event when such a turn ends with something other than waiting.`,
          ]
        : []),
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
        : classifyExecutorCall(toolName, input, this.config.executor.sandbox)
    if (verdict === 'allow') return { behavior: 'allow', updatedInput: input }
    this.asking.set(sessionId, (this.asking.get(sessionId) ?? 0) + 1)
    const allowed = await this.askingTarget(session)
      .then(target => {
        // In the thread of another session the request names the session that asks.
        const current = this.store.getSession(sessionId)
        const own = current ? this.target(current) : undefined
        const elsewhere =
          own?.chatId !== target.chatId || own.threadId !== target.threadId
        return this.approvals.request(
          target,
          describeCall(toolName, input),
          signal,
          elsewhere ? session.title : undefined,
        )
      })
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

  /**
   * Where a call of the session asks the owner: the thread of the session. A session without a
   * chat that another session started, an executor of the assistant, asks where that one asks:
   * the owner talks to the assistant there, and the executor gets no thread. Any other session
   * without a chat (a task of the tracker, events of the server) gets a thread of its own first,
   * as it does when its turn ends with a question: a button among the silent lines of the
   * background thread goes unseen, and the turn waits for nobody. Calls that ask at once share
   * the thread.
   */
  private askingTarget(session: SessionRow): Promise<ChatTarget> {
    const reached = this.reachable(session)
    if (reached) return Promise.resolve(reached)
    // No session up the line has a thread: the one at the top, which started the others, gets it.
    const top = this.lineage(session).at(-1) ?? session
    const known = this.opening.get(top.id)
    if (known) return known
    const opened = this.attachThread(top, top.title).finally(() => {
      this.opening.delete(top.id)
    })
    this.opening.set(top.id, opened)
    return opened
  }

  // --- Sessions for projects and tasks ----------------------------------------------------

  /**
   * The clone the first process of an executor session waits for: the project has a repository,
   * and the session works in the project folder, which holds nothing yet.
   */
  private pendingClone(session: SessionRow): Promise<void> | undefined {
    if (session.kind !== 'executor' || !session.project) return undefined
    const realm = this.realmOf(session)
    const card = realm.projects.get(session.project)
    if (!card?.repo) return undefined
    const dir = this.projectDir(realm, card)
    if (dir !== session.cwd || !awaitsClone(dir)) return undefined
    return this.cloneOnce(realm.config, card.repo, dir)
  }

  /** Clones the repository of a project whose folder holds nothing yet, one clone per folder at a time. */
  private async cloneOnce(
    config: Config,
    repo: string,
    dir: string,
  ): Promise<void> {
    const running = this.clones.get(dir)
    if (running) return running
    if (!awaitsClone(dir)) return
    const clone = cloneProject(config, repo, dir)
      .catch((error: unknown) => {
        throw new SessionError(
          `Cannot clone ${repo} into ${dir}: ${clip(error instanceof Error ? error.message : String(error), 500)}`,
        )
      })
      .finally(() => this.clones.delete(dir))
    this.clones.set(dir, clone)
    return clone
  }

  private projectOrThrow(realm: Realm, slug: string): ProjectCard {
    const card = realm.projects.get(slug)
    if (!card) throw new SessionError(`Project "${slug}" not found`)
    return card
  }

  /**
   * The file at `path` when an agent of the session may read it: where it leads and its bytes,
   * else undefined. The gateway reads files on its behalf outside the sandbox, so it keeps to
   * what the sandbox and the deny rules close to the agent, and to regular files: `/dev` holds
   * the gateway's own open files under other names, and a pipe would never end. The bytes come
   * from the one open that was checked: an agent can swap a folder on the path for a link at any
   * moment, and a path read again later would lead there.
   */
  readable(
    session: SessionRow,
    path: string,
  ): { path: string; bytes: Buffer } | undefined {
    const closed = [
      ...closedPaths(this.realmOf(session).config, session.kind),
      PROCESSES,
      DEVICES,
    ]
    let fd: number | undefined
    let size: number
    // Links are followed only outside the closed folders: what lies in them, in another realm
    // too, makes no difference to the answer.
    const target = realOutside(path, closed)
    if (target === undefined) return undefined
    try {
      fd = openSync(
        target,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      )
      const at = openedAt(fd)
      const stat = fstatSync(fd)
      if ((at !== undefined && at !== target) || !stat.isFile())
        return undefined
      size = stat.size
      if (size <= SEND_LIMIT) {
        const bytes = Buffer.alloc(size)
        let read = 0
        while (read < size) {
          const got = readSync(fd, bytes, read, size - read, read)
          if (got === 0) break
          read += got
        }
        return { path: target, bytes: bytes.subarray(0, read) }
      }
    } catch {
      return undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    throw new SessionError(
      `${target} is larger than 50 MB, the most Telegram takes from a bot`,
    )
  }

  /**
   * The folder an executor of the realm may work in, links followed. A session writes to its
   * working directory whatever else is closed to it, so a folder that holds or lies in a path
   * closed to the executor is refused, and so is the inbox, which the gateway fills. So is the
   * code of the instance, whose plugins give hooks to every agent, the folders the gateway runs
   * programs from, and the home of the executor user, whose files (`.npmrc`, packages of the
   * user) the executors of every realm load. A
   * project lies in the workspace of its realm when there is more than one realm: the rest of
   * the server, the folder of all realms included, is shared with the other realms.
   */
  private projectDir(
    realm: Realm,
    card: Pick<ProjectCard, 'slug' | 'dir'>,
  ): string {
    const { config } = realm
    const refuse = (why: string) =>
      new SessionError(`The folder of project "${card.slug}" ${why}`)
    let dir: string
    try {
      // With other realms, the workspace of the main realm is all that is closed to them. The
      // links of the path are followed only as far as the workspace: what lies outside it, in
      // another realm too, makes no difference to the answer.
      if (realm !== this.realms.main || this.realms.all.length > 1) {
        const inside = realWithin(card.dir, config.paths.workspace)
        if (inside === undefined)
          throw refuse(
            'lies outside the workspace of its realm or cannot be followed',
          )
        dir = inside
      } else dir = real(card.dir)
      if (overlaps(dir, closedPaths(config, 'executor')))
        throw refuse(LEADS_ELSEWHERE)
      const inbox = config.paths.inbox
      const base = inboxRoot(config.paths)
      const target = base === undefined ? undefined : realWithin(inbox, base)
      const project = foldName(dir)
      if (
        [inbox, target].some(path => {
          if (path === undefined) return false
          const entry = foldName(path)
          return within(project, entry) || within(entry, project)
        })
      )
        throw refuse('holds or lies in the inbox')
      if (overlaps(dir, config.paths.code))
        throw refuse('holds or lies in the code of the instance')
      const programs = programPlaces(config)
      const unknown = programs.unknown[0]
      if (unknown !== undefined)
        throw refuse(
          `cannot be checked: the gateway cannot tell where the settings of its programs lead (${unknown})`,
        )
      const program = programPlaceOf(dir, programs)
      if (program !== undefined)
        throw refuse(
          `holds or lies in ${program}, a place the gateway runs programs from or takes their settings from`,
        )
      // Without a separate executor user its home is the owner's own, where projects usually lie.
      const home = executorHome(config)
      if (
        config.executor.user
          ? overlaps(dir, [home])
          : within(closedReal(home), dir)
      )
        throw refuse('holds or lies in the home folder of the executor user')
    } catch (error) {
      if (error instanceof SessionError) throw error
      throw refuse(whyUnfollowed(card.dir, error))
    }
    return dir
  }

  /**
   * Starts an executor session in a project folder, without a thread unless `thread` is set: it
   * reports to the session that started it. The session belongs to the realm of its parent or of
   * its chat; with neither, to the realm it is started for, the main realm when none is named.
   */
  async startExecutor(input: StartExecutorInput): Promise<SessionRow> {
    const realm = input.parent
      ? this.realmOf(input.parent)
      : input.chatId === undefined
        ? this.realmByKey(input.realm ?? MAIN_REALM)
        : this.realmOfChat(input.chatId)
    const card = this.projectOrThrow(realm, input.project)
    const cwd = this.projectDir(realm, card)
    realm.projects.ensureDir(cwd)
    if (card.repo) await this.cloneOnce(realm.config, card.repo, cwd)
    const chatId = input.thread
      ? (input.chatId ??
        input.parent?.chat_id ??
        realm.config.telegram.primaryUserId)
      : null
    const title = clip(input.title, TITLE_LIMIT) || t('session.untitled')
    const threadTitle = `${card.slug} · ${title}`
    const threadId =
      chatId === null
        ? undefined
        : await this.transport.createThread(chatId, threadTitle)
    const session = this.store.createSession({
      kind: 'executor',
      realm: realm.key,
      project: card.slug,
      cwd,
      title: threadTitle,
      chatId,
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

  /**
   * Starts an assistant-profile session of a realm without a chat, for a task of the realm's
   * tracker that needs personal tools.
   */
  startBackgroundAssistant(input: {
    realm: string
    title: string
    brief: string
    taskId?: string
    linearSessionId?: string
    model?: string
    effort?: string
  }): SessionRow {
    const realm = this.realmByKey(input.realm)
    const session = this.store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      title: clip(input.title, TITLE_LIMIT),
      taskId: input.taskId ?? null,
      linearSessionId: input.linearSessionId ?? null,
      model: input.model ?? null,
      effort: input.effort ?? null,
    })
    this.dispatch(session, { text: input.brief, origin: 'scheduler' })
    return session
  }

  /** The session with its folder checked and followed to where it leads. */
  private inCheckedFolder(realm: Realm, session: SessionRow): SessionRow {
    const cwd = this.projectDir(realm, {
      slug: session.project ?? '?',
      // A folder stored before cards were read as one spelling may end in a slash.
      dir: folderPath(session.cwd),
    })
    if (cwd === session.cwd) return session
    this.store.updateSession(session.id, { cwd })
    return { ...session, cwd }
  }

  /** Follows a project rename: sessions of the project point at its new folder. */
  projectRenamed(realm: string, oldSlug: string, card: ProjectCard): void {
    const own = this.realms.get(realm)
    if (!own) throw new SessionError(`Realm "${realm}" is not configured`)
    const dir = this.projectDir(own, card)
    this.store.renameProject(realm, oldSlug, card.slug, dir)
    const sessions = this.store
      .listSessions(realm)
      .filter(candidate => candidate.project === card.slug)
    for (const session of sessions) this.live.get(session.id)?.close()
  }

  /**
   * Gives a session without a chat its own thread in the primary chat of its realm, so the
   * owner can read the result and answer.
   */
  async attachThread(session: SessionRow, title: string): Promise<ChatTarget> {
    const chatId = this.realmOf(session).config.telegram.primaryUserId
    const threadId = await this.transport.createThread(
      chatId,
      clip(title, TITLE_LIMIT),
      { assistant: session.kind === 'assistant' },
    )
    this.store.updateSession(session.id, {
      chat_id: chatId,
      thread_id: threadId ?? null,
    })
    const target = { chatId, threadId: threadId ?? null }
    // The first line of the thread of a task: what it is, before any request or answer.
    const task = session.task_id
      ? this.store.getTask(session.realm, session.task_id)
      : undefined
    if (task) {
      const summary = taskSummary(task.description)
      await this.transport
        .send(
          target,
          t('task.intro', {
            task: `${task.identifier} ${task.title}`.replaceAll(/[[\]]/gu, ''),
            url: task.url,
            summary: summary ? `\n${summary}` : '',
          }),
          { silent: true },
        )
        .catch((error: unknown) => {
          log.warn('cannot send the task intro', { error })
        })
    }
    return target
  }

  /**
   * Marks the open threads of assistant sessions with the assistant icon, once: threads made
   * before the icons existed have none. Tried again at the next start while Telegram has no icon.
   */
  async markAssistantThreads(): Promise<void> {
    // The number goes up when threads can have missed the icon again.
    const key = 'assistant-thread-icons-2'
    if (this.store.kvGet<boolean>(key)) {
      log.info('assistant thread icons: already done, skipped')
      return
    }
    const open = this.store.listSessions()
    const threads = open.filter(
      session =>
        session.kind === 'assistant' &&
        session.chat_id !== null &&
        session.thread_id !== null,
    )
    log.info('assistant thread icons: started', {
      sessions: open.length,
      threads: threads.length,
    })
    for (const session of threads) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time stays within the limits of Telegram
      const marked = await this.transport.markAssistantThread(
        session.chat_id ?? 0,
        session.thread_id ?? 0,
      )
      if (!marked) {
        log.warn(
          'assistant thread icons: no icon, will retry at the next start',
        )
        return
      }
    }
    this.store.kvSet(key, true)
    log.info('assistant thread icons: done', { threads: threads.length })
  }

  /** The pinned "background" thread: silent reports of sessions without a chat and notices of the gateway. */
  async backgroundTarget(chatId: number): Promise<ChatTarget> {
    const known = this.store.kvGet<string>(backgroundKey(chatId))
    const session = known ? this.store.getSession(known) : undefined
    // A session that has left the chat is not its background thread any more.
    if (session?.chat_id === chatId)
      return { chatId, threadId: session.thread_id }
    const realm = this.realmOfChat(chatId)
    const title = t('session.background')
    const threadId = await this.transport.createThread(chatId, title, {
      assistant: true,
    })
    const created = this.store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      title,
      chatId,
      threadId: threadId ?? null,
      pinned: true,
    })
    this.store.kvSet(backgroundKey(chatId), created.id)
    return { chatId, threadId: threadId ?? null }
  }

  /**
   * A message from the gateway itself, in the background thread of the account that
   * administers the instance: the primary account of the main realm. `chatId` sends it to the
   * primary account of another realm instead, about a matter of that realm. False when the
   * message did not reach Telegram.
   */
  async notify(
    markdown: string,
    options: { silent?: boolean; chatId?: number } = {},
  ): Promise<boolean> {
    const chatId = options.chatId ?? this.config.telegram.primaryUserId
    for (const again of [false, true]) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- the second attempt follows a failed first
        const target = await this.backgroundTarget(chatId)
        // oxlint-disable-next-line no-await-in-loop -- the second attempt follows a failed first
        await this.transport.send(target, markdown, { silent: options.silent })
        return true
      } catch (error) {
        // A background thread the owner deleted in Telegram would swallow every notice: the
        // next one opens a new thread.
        // oxlint-disable-next-line no-await-in-loop -- the second attempt follows a failed first
        if (!again && threadGone(error) && (await this.dropBackground(chatId)))
          continue
        log.error('cannot notify the owner', { error })
        return false
      }
    }
    return false
  }

  /** Forgets the background thread of `chatId`; false when there was none. */
  private async dropBackground(chatId: number): Promise<boolean> {
    const known = this.store.kvGet<string>(backgroundKey(chatId))
    if (!known) return false
    this.store.kvDelete(backgroundKey(chatId))
    const session = this.store.getSession(known)
    if (session) await this.remove(session)
    log.warn('the background thread is gone, a new one is opened', { chatId })
    return true
  }

  // --- Management -------------------------------------------------------------------------

  /** Open sessions of a realm, most recently active first. */
  list(realm: string): SessionRow[] {
    return this.store.listSessions(realm)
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
      deploying:
        this.store.kvGet<string>(deployKey(session.realm)) === session.id,
      busyChildren: this.store
        .listSessions()
        .filter(
          child =>
            child.parent_id === session.id &&
            (isRunning(child) || queuedIds.has(child.id)),
        ),
    }
  }

  /**
   * The turns at work in every realm, for the share of background work (see `backgroundSlots`).
   * A turn is at work while its process has inputs to answer and no tool call of it waits for
   * the owner's button. A session whose turn has ended, whatever its status says it waits for,
   * an input queued for a free executor and one waiting for the clone of its repository have no
   * turn at work. A turn of a tracker task whose run is not reported yet is background work.
   */
  workload(): Workload {
    const load: Workload = { background: 0, other: 0 }
    for (const [id, live] of this.live) {
      if (!live.busy || this.asking.has(id)) continue
      const session = this.store.getSession(id)
      if (!session) continue
      const task = session.task_id
        ? this.store.getTask(session.realm, session.task_id)
        : undefined
      if (task?.running) load.background += 1
      else load.other += 1
    }
    return load
  }

  /** Finds a session of a realm by its id or by the short id shown to the model. */
  resolve(ref: string, realm: string): SessionRow {
    const needle = ref.trim().toLowerCase()
    const matches = this.store
      .listSessions(realm)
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
      session.kind === 'executor' && session.project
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
    file: OutgoingFile,
    caption?: string,
  ): Promise<void> {
    await this.transport.sendFile(target, file, caption)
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
    this.awaitingClone.delete(session.id)
    this.aborts.get(session.id)?.abort()
    this.live.get(session.id)?.close()
    this.live.delete(session.id)
    this.reports.delete(session.id)
    this.statuses.delete(session.id)
    this.asking.delete(session.id)
    this.deployEnded.delete(session.id)
    this.store.kvDelete(forkKey(session.id))
    this.store.kvDelete(answerKey(session.id))
    this.store.kvDelete(lostKey(session.id))
    this.store.kvDelete(commandKey(session.id))
    if (session.chat_id !== null && session.thread_id !== null) {
      await this.transport
        .deleteThread(session.chat_id, session.thread_id)
        .catch((error: unknown) => {
          log.warn('thread delete failed', { session: session.id, error })
        })
    }
    const realm = this.realms.get(session.realm)
    if (realm && session.kind === 'assistant' && session.claude_session_id) {
      // Executor transcripts belong to another unix user and expire through Claude Code's own cleanup.
      const folder = session.cwd.replace(/[^a-zA-Z0-9]/g, '-')
      rmSync(
        join(
          realm.config.paths.assistantConfig,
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
    const session = this.store.getSession(sessionId)
    if (session) this.store.kvSet(deployKey(session.realm), sessionId)
  }

  /**
   * The deploy that `sessionId` asked for ended. `inTurn`: a turn of the session waited for it,
   * as a tool call does.
   */
  noteDeployFinished(sessionId: string, inTurn = false): void {
    if (inTurn) this.deployEnded.set(sessionId, Date.now())
    // A deploy that ends as the gateway begins to stop is the one that stops it: the session
    // hears how it ended after the start.
    if (this.draining || this.stopping) return
    const session = this.store.getSession(sessionId)
    if (!session) return
    const key = deployKey(session.realm)
    if (this.store.kvGet<string>(key) === sessionId) this.store.kvDelete(key)
  }

  /** After a restart no deploy of the old process reports back any more. */
  forgetDeploys(): void {
    for (const realm of this.realms.all)
      this.store.kvDelete(deployKey(realm.key))
  }

  // --- Restarts ---------------------------------------------------------------------------

  /** Whether the gateway is stopping: letting its turns end or cutting them. */
  get isStopping(): boolean {
    return this.draining || this.stopping
  }

  /**
   * Begins a graceful stop: running turns go on to their end, no new turn starts, and every input
   * for one, the queued ones included, waits on disk for the next start. Warm processes without a
   * turn exit.
   */
  beginStop(): void {
    if (this.draining || this.stopping) return
    this.draining = true
    this.stopBegan = Date.now()
    // The deploy script signals the gateway and exits at once: its end may be heard first.
    for (const sessionId of this.restartingDeploys()) {
      const session = this.store.getSession(sessionId)
      const key = session ? deployKey(session.realm) : undefined
      if (key && this.store.kvGet<string>(key) === undefined)
        this.store.kvSet(key, sessionId)
    }
    for (const { sessionId, input } of this.waiting.splice(0)) {
      const session = this.store.getSession(sessionId)
      if (session) this.defer(session, input)
    }
    for (const live of this.live.values()) if (!live.busy) live.close()
  }

  /** The sessions with a turn in progress. */
  busySessions(): string[] {
    return [...this.live].filter(([, live]) => live.busy).map(([id]) => id)
  }

  /** Sessions whose turn waited for a deploy that ended just before the stop began, or since. */
  private restartingDeploys(): string[] {
    if (this.stopBegan === undefined) return []
    const since = this.stopBegan - DEPLOY_GRACE_MS
    return [...this.deployEnded]
      .filter(([, at]) => at >= since)
      .map(([id]) => id)
  }

  /**
   * The turns a graceful stop waits for: the ones at work. A turn that waits for the owner's
   * confirmation, or one whose deploy stops the gateway, would only hold the restart: it is cut
   * at the stop and taken up after the start, the deploy outcome with it.
   */
  awaitedTurns(): string[] {
    const restarting = new Set(this.restartingDeploys())
    return this.busySessions().filter(
      id => !this.asking.has(id) && !restarting.has(id),
    )
  }

  /** The restart that waits for turns, as a realm sees it; undefined while none waits. */
  restartWait(realm: string): RestartWait | undefined {
    if (!this.draining || this.stopping || this.stopBegan === undefined)
      return undefined
    const awaited = this.awaitedTurns().flatMap(id => {
      const row = this.store.getSession(id)
      return row ? [row] : []
    })
    const here = awaited.filter(row => row.realm === realm)
    return {
      since: this.stopBegan,
      limitMs: this.config.sessions.drainSeconds * 1000,
      awaited: here,
      elsewhere: here.length < awaited.length,
    }
  }

  /**
   * Waits until no awaited turn is in progress (see `awaitedTurns`), for at most `timeoutMs`.
   * Returns whether they all ended in time.
   */
  async waitForTurns(timeoutMs: number, pollMs = 1_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.awaitedTurns().length > 0) {
      if (Date.now() >= deadline) return false
      // oxlint-disable-next-line no-await-in-loop -- polls until the turns end or the time is up
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
    return true
  }

  /** Waits until every session process has exited, for at most `timeoutMs`. */
  async waitForProcesses(timeoutMs: number, pollMs = 200): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.live.size > 0 && Date.now() < deadline)
      // oxlint-disable-next-line no-await-in-loop -- polls until the processes exit or the time is up
      await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  /** Keeps an input on disk until the next start; the owner hears that their message waits. */
  private defer(session: SessionRow, input: TurnInput): void {
    const deferred = this.store.kvGet<PendingInput[]>(DEFERRED_KEY) ?? []
    deferred.push({ sessionId: session.id, input })
    this.store.kvSet(DEFERRED_KEY, deferred)
    log.info('input waits for the restart', {
      session: session.id,
      origin: input.origin,
    })
    const target = this.target(session)
    if (
      input.origin !== 'owner' ||
      input.continued ||
      !target ||
      this.stopping ||
      this.toldDeferred.has(session.id)
    )
      return
    this.toldDeferred.add(session.id)
    const notice = this.deferredNotice(session)
    // Telegram's Markdown parser leaves the underscores as text when links sit inside the
    // italics, so a notice with thread links goes as it is.
    void this.send(target, notice.includes('](') ? notice : `_${notice}_`, {
      silent: true,
    })
  }

  /** What the owner hears when their message waits for the restart: what the restart waits for. */
  private deferredNotice(session: SessionRow): string {
    const wait = this.restartWait(session.realm)
    if (!wait || (wait.awaited.length === 0 && !wait.elsewhere))
      return t('restart.deferredSoon')
    const minutes = Math.max(
      1,
      Math.ceil((wait.since + wait.limitMs - Date.now()) / MINUTE_MS),
    )
    if (wait.awaited.length === 0)
      return t('restart.deferredElsewhere', { minutes })
    const threadLink = (threadId: number) => this.transport.threadLink(threadId)
    const sessions = this.store.listSessions(session.realm)
    return t('restart.deferred', {
      minutes,
      threads: wait.awaited
        .map(row => threadName(row, { threadLink, sessions }))
        .join(', '),
    })
  }

  /**
   * What a gateway that has just started hands to its sessions, in order: a request to take up
   * each turn a restart cut short, the outcome of a deploy that restarted it, and the inputs the
   * stopping gateway kept for it. A turn is taken up once, and only one a restart cut: a turn the
   * owner stopped or one that failed is left as it is. What the owner wrote meanwhile to a session
   * that hears of the restart goes in the same input, after the gateway's words. Marks what it
   * hands out as handed out.
   *
   * `deploy` is the outcome of an update when the start follows one. Only the main realm
   * administers the instance, so only a deploy of its own hears of it. `deployReported` is false
   * when no session waits for that outcome.
   */
  takeRestartWork(deploy?: string): {
    work: PendingInput[]
    deployReported: boolean
  } {
    const key = deployKey(MAIN_REALM)
    const deployId =
      deploy === undefined ? undefined : this.store.kvGet<string>(key)
    if (deploy !== undefined) this.store.kvDelete(key)
    const asked = deployId ? this.store.getSession(deployId) : undefined
    const deploySession =
      deploy !== undefined && typeof asked?.chat_id === 'number'
        ? asked
        : undefined

    const work: PendingInput[] = []
    let deployReported = false
    for (const session of this.store.dueSessions()) {
      // A session with no conversation to take up has nothing to continue.
      const resumable =
        session.claude_session_id !== null ||
        this.store.kvGet(forkKey(session.id)) !== undefined
      if (!resumable) {
        log.warn('a turn cut by the restart has no conversation to take up', {
          session: session.id,
        })
        this.store.updateSession(session.id, { resume: '', resume_origin: '' })
        continue
      }
      const deployHere = deploySession?.id === session.id
      if (deployHere) deployReported = true
      this.store.updateSession(session.id, { resume: 'sent' })
      work.push({
        sessionId: session.id,
        input: {
          text: [
            GATEWAY_EVENT,
            CONTINUE_CUT_TURN,
            ...(deployHere && deploy !== undefined
              ? [deployOutcome(deploy)]
              : []),
          ].join('\n'),
          origin: continuationOrigin(session),
          continued: true,
        },
      })
    }
    if (deploySession && deploy !== undefined && !deployReported) {
      deployReported = true
      work.push({
        sessionId: deploySession.id,
        input: {
          text: `${GATEWAY_EVENT}\n${deployOutcome(deploy)}`,
          origin: 'assistant',
        },
      })
    }
    // Background work the stop ended dies unheard of: its session is told, once.
    const cut = this.store.kvGet<CutWork[]>(CUT_WORK_KEY) ?? []
    this.store.kvDelete(CUT_WORK_KEY)
    for (const { sessionId, work: tasks } of cut) {
      const session = this.store.getSession(sessionId)
      if (!session?.claude_session_id) continue
      const notice = backgroundCut(tasks)
      const due = work.find(entry => entry.sessionId === sessionId)
      if (due)
        due.input = { ...due.input, text: `${due.input.text}\n${notice}` }
      else
        work.push({
          sessionId,
          input: {
            text: `${GATEWAY_EVENT}\n${notice}`,
            origin: continuationOrigin(session),
            continued: true,
          },
        })
    }
    const deferred = this.store.kvGet<PendingInput[]>(DEFERRED_KEY) ?? []
    this.store.kvDelete(DEFERRED_KEY)
    // The owner's words kept for a session the gateway also writes to join that input: sent on
    // their own, they would reach the session after it had gone on without them.
    const events = new Map(work.map(entry => [entry.sessionId, entry]))
    const joined = new Map<string, string[]>()
    for (const entry of deferred) {
      const { input } = entry
      if (
        input.origin === 'owner' &&
        !input.continued &&
        events.has(entry.sessionId)
      )
        joined.set(entry.sessionId, [
          ...(joined.get(entry.sessionId) ?? []),
          input.text,
        ])
      else work.push(entry)
    }
    for (const [sessionId, texts] of joined) {
      const event = events.get(sessionId)
      if (event)
        event.input = {
          ...event.input,
          text: [event.input.text, OWNER_WROTE_MEANWHILE, ...texts].join(
            '\n\n',
          ),
        }
    }
    // The run of a task goes on in its session: the tracker must not start it anew.
    for (const { sessionId, input } of work) {
      const session = this.store.getSession(sessionId)
      if (session?.task_id && input.origin !== 'owner')
        this.store.markTaskRunning(session.realm, session.task_id, true)
    }
    return { work, deployReported }
  }

  /**
   * Hands out what a restart left to do (see `takeRestartWork`). Returns false when a deploy
   * outcome was given and no session waits for it.
   */
  resumeAfterRestart(deploy?: string): boolean {
    const { work, deployReported } = this.takeRestartWork(deploy)
    for (const { sessionId, input } of work) {
      const session = this.store.getSession(sessionId)
      if (session) this.dispatch(session, input)
    }
    if (work.length > 0)
      log.info('work left by the restart handed out', { inputs: work.length })
    return deployReported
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

  /**
   * The session of the thread a gateway command came from. A command sent from the list of
   * threads arrives in a thread Telegram opened for it, which no session has yet: it becomes an
   * assistant session, so that the thread is listed, cleaned up and deleted like any other.
   * Undefined in a chat without threads, where the answer goes to the chat itself.
   */
  commandSession(
    ref: { chatId: number; threadId?: number; replyToMessageId?: number },
    command: string,
  ): SessionRow | undefined {
    const known = this.sessionOf(ref)
    if (known || ref.threadId === undefined) return known
    this.markReadyThread(ref.chatId, ref.threadId)
    const realm = this.realmOfChat(ref.chatId)
    const created = this.store.createSession({
      kind: 'assistant',
      realm: realm.key,
      cwd: realm.home.dir,
      chatId: ref.chatId,
      threadId: ref.threadId,
      title: clip(command, TITLE_LIMIT) || t('session.new'),
    })
    this.store.updateSession(created.id, {
      last_request: clip(command, REQUEST_LIMIT),
    })
    this.store.kvSet(commandKey(created.id), true)
    log.info('thread of a command taken as a session', {
      session: created.id,
      threadId: ref.threadId,
    })
    return this.store.getSession(created.id)
  }

  /**
   * Sends the answer of a gateway command. In a thread opened by the command, it is also stored
   * as the outcome of the session, the way a turn of an agent is: the session list then tells a
   * finished command from one that still waits. Once an agent works in the thread, its turns
   * alone decide the state of the session.
   */
  async answerCommand(
    target: ChatTarget,
    markdown: string,
    outcome: CommandOutcome & SendOptions = {},
  ): Promise<void> {
    const { status, note, failed, ...options } = outcome
    await this.send(target, markdown, options)
    this.noteCommand(target, markdown, { status, note, failed })
  }

  /** Stores how a command ended when the owner already sees it, as after a pressed button. */
  noteCommand(
    target: ChatTarget,
    markdown: string,
    outcome: CommandOutcome = {},
  ): void {
    const { status = 'done', note = '', failed = false } = outcome
    if (target.threadId === undefined || target.threadId === null) return
    const session = this.store.findSessionByThread(
      target.chatId,
      target.threadId,
    )
    if (
      !session ||
      !this.store.kvGet<boolean>(commandKey(session.id)) ||
      session.claude_session_id !== null ||
      session.status === 'running' ||
      this.live.get(session.id)?.busy === true ||
      this.waiting.some(entry => entry.sessionId === session.id)
    )
      return
    this.store.updateSession(session.id, {
      last_text: tail(markdown, LAST_TEXT_LIMIT),
      summary: clip(markdown, SUMMARY_LIMIT),
      // As after a turn of an agent, a failed one declares nothing.
      last_turn: failed ? 'error' : 'ok',
      turn_status: failed ? '' : status,
      turn_note: failed || status === 'done' ? '' : clip(note, SUMMARY_LIMIT),
      waiting_tasks: '',
      last_activity_at: Date.now(),
    })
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
      await this.answerCommand(reply, t('fork.usage'))
      return
    }
    const title = clip(`⑂ ${source.title}`, TITLE_LIMIT)
    const threadId = await this.transport.createThread(message.chatId, title, {
      assistant: source.kind === 'assistant',
    })
    const session = this.store.createSession({
      kind: source.kind,
      realm: source.realm,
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
      await this.answerCommand(
        reply,
        t('fork.opened', { session: `[${title}](${link})` }),
      )
    }
  }

  /** List of sessions of a chat with links to their threads. */
  describe(chatId: number): string {
    const realm = this.realmOfChat(chatId)
    const sessions = this.store
      .listSessions(realm.key)
      .filter(session => session.chat_id === chatId)
    if (sessions.length === 0) return t('sessions.none')
    const timezone = realm.config.owner.timezone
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
      .listSessions(realm.key)
      .filter(session => session.chat_id === null).length
    if (headless > 0) {
      lines.push(`\n${t('sessions.headless', { count: headless })}`)
    }
    return `**${t('sessions.title')}**\n\n${lines.join('\n')}`
  }

  /**
   * The part of the status summary the gateway knows at once, for the realm of a chat or of a
   * session. A session asking for it does not hear of its own question and task.
   */
  quickSummary(
    where: { chatId: number } | { self: SessionRow },
    now: number = Date.now(),
  ): string {
    const realm =
      'self' in where
        ? this.realmByKey(where.self.realm)
        : this.realmOfChat(where.chatId)
    const { config } = realm
    const queued = new Set(this.waiting.map(entry => entry.sessionId))
    return quickSummary({
      now,
      timezone: config.owner.timezone,
      language: config.assistant.language,
      sessions: this.store.listSessions(realm.key),
      tasks: this.store.listTasks(realm.key),
      limits: this.limits.current(),
      policy: config.limits,
      self: 'self' in where ? where.self : undefined,
      threadLink: threadId => this.transport.threadLink(threadId),
      work: session => ({
        running:
          this.live.get(session.id)?.busy === true ||
          session.status === 'running',
        queued: queued.has(session.id),
        since: this.turnStarted.get(session.id),
        asking: this.asking.has(session.id),
        background: (this.live.get(session.id)?.backgroundWork.length ?? 0) > 0,
      }),
      restart: this.restartWait(realm.key),
    })
  }

  /**
   * Stops every process. Sessions stay resumable: their transcripts are on disk. Inputs no process
   * has taken yet wait on disk for the next start.
   */
  shutdown(): void {
    this.stopping = true
    // Background work dies with its process, and Claude Code tells of it only when the session
    // is next given an input: the next start gives it one (see `takeRestartWork`).
    const cut: CutWork[] = []
    for (const [sessionId, live] of this.live) {
      const work = live.backgroundWork
      if (work.length > 0) cut.push({ sessionId, work })
    }
    if (cut.length > 0) {
      this.store.kvSet(CUT_WORK_KEY, cut)
      log.info('background work ended by the stop', {
        sessions: cut.map(entry => entry.sessionId),
      })
    }
    for (const [sessionId, live] of this.live) {
      const session = this.store.getSession(sessionId)
      const left = live.release()
      if (session) for (const input of left) this.defer(session, input)
    }
    for (const [sessionId, inputs] of this.awaitingClone) {
      const session = this.store.getSession(sessionId)
      if (session) for (const input of inputs) this.defer(session, input)
    }
    this.awaitingClone.clear()
    for (const { sessionId, input } of this.waiting.splice(0)) {
      const session = this.store.getSession(sessionId)
      if (session) this.defer(session, input)
    }
    for (const abort of this.aborts.values()) abort.abort()
  }
}
