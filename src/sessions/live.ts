import {
  type Options,
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import { recordUsage } from '../agent/usage.ts'
import type { Limits } from '../limits.ts'
import { logger } from '../log.ts'
import type { ChatTarget, Transport } from '../transport.ts'

const log = logger('live')

/** Who caused a turn. Decides where the result is reported. */
export type TurnOrigin = 'owner' | 'assistant' | 'scheduler'

export interface TurnInput {
  text: string
  origin: TurnOrigin
  /** For the gateway event about a finished turn of a child session: which session and turn. */
  about?: { session: string; turnEndedAt: number }
  /**
   * The gateway's request to take up a turn a restart cut short. It answers the party of that
   * turn, the owner too, but it is not the owner's words.
   */
  continued?: boolean
}

export interface TurnOutcome {
  ok: boolean
  interrupted: boolean
  /** Final text of the turn. For a failed turn: the reason, never empty. */
  text: string
  /**
   * Uuid of the last assistant message of this turn in the conversation the process ended in:
   * the point a fork of this turn starts from. Null for a turn without one, such as `/compact`.
   */
  claudeUuid: string | null
  durationMs: number
  /** The inputs this turn answered: usually one, more when messages arrived mid-turn. */
  inputs: TurnInput[]
  /** The process died before Claude Code reported a session: typically a transcript that no longer exists. */
  neverStarted: boolean
  /** This turn's first input carried the notice that its earlier history is unavailable. */
  historyNotice: boolean
}

export interface LiveSessionOptions {
  sessionId: string
  options: Options
  transport: Transport
  limits: Limits
  /** How long the process stays warm after a turn, waiting for a follow-up. */
  keepAliveMs: number
  draftId: number
  /**
   * Where drafts go right now; `undefined` for a session without a chat and for one that shows
   * no drafts.
   */
  target(): ChatTarget | undefined
  /** Whether the turn waits for the owner now, as for a confirmation: "typing…" is not shown. */
  waitsForOwner?(): boolean
  historyNotice(): string | undefined
  /** Told of the conversation and the folder of each start Claude Code reports. */
  onClaudeSession(claudeSessionId: string, cwd: string): void
  onTurnEnd(outcome: TurnOutcome): Promise<void>
  onClosed(): void
  /** Starts the process; the SDK's own `query` unless a test gives another. */
  query?: typeof query
}

/** How long a process has kept silent while it has inputs to answer (see `LiveSession.silence`). */
export interface Silence {
  ms: number
  /** Whether the process has reported its start: a process that never did may not be running at all. */
  started: boolean
}

const DRAFT_INTERVAL_MS = 1_500
/** Telegram shows the typing indicator for about 5 seconds: it is renewed a little sooner. */
const TYPING_INTERVAL_MS = 4_000
const DRAFT_TEXT_LIMIT = 3_500

/**
 * Keeps the ephemeral "answer in progress" draft in the chat up to date. Only the text of the
 * answer is shown: no draft appears before the first text, and tool calls do not touch it. A
 * body is sent only when it changes: the client retypes a resent draft letter by letter and
 * swaps its send button for "Stop", so an unchanged draft is left to disappear on its own after
 * 30 seconds.
 */
export class DraftStream {
  private text = ''
  private sent: string | null = null
  private timer: NodeJS.Timeout | null = null
  private readonly send: (body: string) => Promise<void>

  constructor(send: (body: string) => Promise<void>) {
    this.send = send
  }

  start(): void {
    this.flush()
    this.timer = setInterval(() => {
      this.flush()
    }, DRAFT_INTERVAL_MS)
  }

  setText(text: string): void {
    this.text = text
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private body(): string {
    const text =
      this.text.length > DRAFT_TEXT_LIMIT
        ? `…${this.text.slice(-DRAFT_TEXT_LIMIT)}`
        : this.text
    return text.trim()
  }

  private flush(): void {
    const body = this.body()
    if (body === this.sent || (body === '' && this.sent === null)) return
    this.sent = body
    // A draft is a preview: a failed update is not worth interrupting the turn for.
    this.send(body).catch((error: unknown) => {
      log.debug('draft update failed', { error })
    })
  }
}

interface StreamEvent {
  type: string
  delta?: { type: string; text?: string }
  content_block?: { type: string; name?: string }
}

export interface ContentBlock {
  type: string
  text?: string
  name?: string
}

/**
 * The gateway's end-of-turn tools (see `src/tools.ts`). The agent calls them after its answer and
 * often adds a closing line: the text on both sides is one answer, or only that line would reach
 * the chat and the answer itself would vanish with the draft.
 */
const CLOSING_TOOLS = new Set([
  'mcp__assistant__turn_status',
  'mcp__bridge__turn_status',
  'mcp__bridge__task_report',
])

/** Whether a tool call ends the text before it: any call but a closing one. */
export function splitsAnswer(toolName: string | undefined): boolean {
  return !CLOSING_TOOLS.has(toolName ?? '')
}

/**
 * Joins the text before a closing tool and the text after it. After a closing tool with no
 * closing line the SDK asks the agent to continue and it repeats the answer: a repeat adds nothing.
 */
export function joinAnswer(prev: string, next: string): string {
  const p = prev.trim()
  const n = next.trim()
  if (!p) return next
  if (n === p) return prev
  if (n.includes(p)) return next
  if (p.includes(n)) return prev
  return `${prev}\n\n${next}`
}

/** The answer of a turn: the text after its last tool call, the closing tools aside. */
export class TurnAnswer {
  private text = ''
  private split = false

  add(block: ContentBlock): void {
    if (block.type === 'tool_use') {
      if (splitsAnswer(block.name)) this.split = true
    } else if (block.type === 'text' && block.text) {
      this.text = this.split ? block.text : joinAnswer(this.text, block.text)
      this.split = false
    }
  }

  get value(): string {
    return this.text
  }
}

/**
 * One running Claude Code process bound to a session. Inputs are streamed in, so a message
 * that arrives mid-turn joins the running turn, and the process stays warm for a while
 * after a turn to answer a follow-up without a cold start.
 */
export class LiveSession {
  private readonly opts: LiveSessionOptions
  private readonly queue: TurnInput[] = []
  private readonly inflight: TurnInput[] = []
  private wake: (() => void) | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private stream: Query | null = null
  private draft: DraftStream | null = null
  private typing: NodeJS.Timeout | null = null
  private closed = false
  private started = false
  private interrupted = false
  private historyNotice = false
  private turnStartedAt = 0
  private blockText = ''
  /** The draft text before the current text block, when a closing tool lay between them. */
  private draftPrev = ''
  /** A tool call that ends the text shown in the draft: the next text starts it anew. */
  private draftSplit = false
  private answer = new TurnAnswer()
  private lastUuid: string | null = null
  private claudeSessionId: string | null = null
  /** Since when the process has said nothing while it has inputs to answer. */
  private quietSince = Date.now()
  /** Why the gateway gave up on the process: the reason its pending turn fails with. */
  private abandoned: string | undefined

  constructor(opts: LiveSessionOptions) {
    this.opts = opts
  }

  get busy(): boolean {
    return this.inflight.length > 0 || this.queue.length > 0
  }

  get isClosed(): boolean {
    return this.closed
  }

  start(): void {
    void this.run()
  }

  push(input: TurnInput): void {
    if (this.closed) throw new Error('session process is closed')
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (!this.busy) this.quietSince = Date.now()
    this.queue.push(input)
    this.wake?.()
  }

  /** Stops the running turn. The session stays open and can be told what to do instead. */
  async interrupt(): Promise<void> {
    if (this.inflight.length === 0) return
    this.interrupted = true
    await this.stream?.interrupt().catch((error: unknown) => {
      log.warn('interrupt failed', { session: this.opts.sessionId, error })
    })
  }

  /**
   * How long the process has given no sign of life while it has inputs to answer; `undefined`
   * when it has none, or while its turn waits for the owner: that wait is no silence of the
   * process, and the silence after it counts from its end.
   */
  silence(now: number = Date.now()): Silence | undefined {
    if (!this.busy || this.closed) return undefined
    if (this.opts.waitsForOwner?.()) {
      this.quietSince = now
      return undefined
    }
    return { ms: now - this.quietSince, started: this.started }
  }

  /**
   * Gives up on a process that does not answer: it is killed, and what it was given ends as a
   * failed turn with this reason.
   */
  abandon(reason: string): void {
    if (this.abandoned !== undefined || this.closed) return
    this.abandoned = reason
    log.warn('session process abandoned', {
      session: this.opts.sessionId,
      reason,
    })
    this.opts.options.abortController?.abort()
  }

  /** Ends the input stream: the process finishes and exits. */
  close(): void {
    this.closed = true
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.wake?.()
  }

  /** Ends the input stream at once and returns the inputs the process has not taken yet. */
  release(): TurnInput[] {
    const left = this.queue.splice(0)
    this.close()
    return left
  }

  private async *inputs(): AsyncGenerator<SDKUserMessage> {
    let next = await this.take()
    while (next) {
      let notice: string | undefined
      if (this.inflight.length === 0) {
        this.beginTurn()
        notice = this.opts.historyNotice()
        this.historyNotice = notice !== undefined
      }
      this.inflight.push(next)
      yield {
        type: 'user',
        message: {
          role: 'user',
          content:
            notice === undefined ? next.text : `${notice}\n\n${next.text}`,
        },
        parent_tool_use_id: null,
      }
      // oxlint-disable-next-line no-await-in-loop -- inputs are handed over one by one, as they arrive
      next = await this.take()
    }
  }

  private take(): Promise<TurnInput | undefined> {
    return new Promise(resolve => {
      const attempt = () => {
        const next = this.queue.shift()
        if (next) {
          this.wake = null
          resolve(next)
        } else if (this.closed) {
          this.wake = null
          resolve(undefined)
        } else {
          this.wake = attempt
        }
      }
      attempt()
    })
  }

  private beginTurn(): void {
    this.interrupted = false
    this.turnStartedAt = Date.now()
    this.blockText = ''
    this.draftPrev = ''
    this.draftSplit = false
    this.answer = new TurnAnswer()
    this.lastUuid = null
    const target = this.opts.target()
    if (!target) return
    this.draft = new DraftStream(body =>
      this.opts.transport.draft(target, this.opts.draftId, body),
    )
    this.draft.start()
    this.startTyping(target)
  }

  /**
   * Shows "typing…" for the whole turn, tool calls and thinking included, but not while the turn
   * waits for the owner.
   */
  private startTyping(target: ChatTarget): void {
    this.stopTyping()
    const send = () => {
      if (this.opts.waitsForOwner?.()) return
      // The indicator is a hint: a failed one is not worth interrupting the turn for.
      this.opts.transport.typing(target).catch((error: unknown) => {
        log.debug('typing update failed', { error })
      })
    }
    send()
    this.typing = setInterval(send, TYPING_INTERVAL_MS)
  }

  private stopTyping(): void {
    if (this.typing) clearInterval(this.typing)
    this.typing = null
  }

  private async run(): Promise<void> {
    let failure = 'session process exited before the turn ended'
    try {
      const start = this.opts.query ?? query
      this.stream = start({ prompt: this.inputs(), options: this.opts.options })
      for await (const message of this.stream) await this.handle(message)
    } catch (error) {
      log.error('session process failed', {
        session: this.opts.sessionId,
        error,
      })
      const reason = error instanceof Error ? error.message : String(error)
      failure = `session process failed: ${reason}`
    }
    try {
      // The process is gone and answers nothing more: what it was given, or had not taken yet,
      // ends as a failed turn, or the session would wait for it for good.
      if (this.busy) await this.failPending(this.abandoned ?? failure)
    } finally {
      this.closed = true
      this.draft?.stop()
      this.stopTyping()
      if (this.idleTimer) clearTimeout(this.idleTimer)
      this.opts.onClosed()
    }
  }

  /** Ends the inputs of a process that is gone as one failed turn. */
  private async failPending(reason: string): Promise<void> {
    if (this.inflight.length === 0) {
      // The process died before it took any of them: the turn begins and ends here.
      this.interrupted = false
      this.turnStartedAt = Date.now()
      this.answer = new TurnAnswer()
      this.lastUuid = null
      this.historyNotice = false
    }
    this.inflight.push(...this.queue.splice(0))
    await this.endTurn(false, reason)
  }

  private async handle(message: SDKMessage): Promise<void> {
    this.quietSince = Date.now()
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          this.started = true
          // `/clear` goes on in a new conversation: an answer of the old one is no place in it.
          if (message.session_id !== this.claudeSessionId) this.lastUuid = null
          this.claudeSessionId = message.session_id
          this.opts.onClaudeSession(message.session_id, message.cwd)
        }
        break
      case 'stream_event':
        // Sub-agent output is not the answer: only the main thread is streamed to the chat.
        if (message.parent_tool_use_id === null)
          this.onStreamEvent(message.event as StreamEvent)
        break
      case 'assistant':
        if (message.parent_tool_use_id === null) {
          this.lastUuid = message.uuid
          for (const block of message.message.content as ContentBlock[])
            this.answer.add(block)
        }
        break
      case 'rate_limit_event':
        this.opts.limits.recordEvent(message.rate_limit_info)
        break
      case 'result': {
        if (message.subtype === 'success') {
          // `result` holds only the text after the last tool call, a closing one included.
          const text = message.is_error
            ? message.result || this.answer.value
            : this.answer.value || message.result
          await this.endTurn(!message.is_error, text)
        } else if (this.interrupted) {
          // A stopped turn ends as an error of the process; what matters is the text written so far.
          await this.endTurn(false, this.answer.value)
        } else {
          const errors = message.errors.join('; ')
          await this.endTurn(
            false,
            `turn not completed (${message.subtype})${errors ? `: ${errors}` : ''}`,
          )
        }
        if (this.stream) void recordUsage(this.stream, this.opts.limits)
        break
      }
      default:
        break
    }
  }

  private onStreamEvent(event: StreamEvent): void {
    if (!this.draft) return
    if (event.type === 'content_block_start') {
      if (event.content_block?.type === 'text') {
        // The draft shows what the answer will be: text before a closing tool stays in it.
        this.draftPrev = this.draftSplit
          ? ''
          : joinAnswer(this.draftPrev, this.blockText)
        this.blockText = ''
        this.draftSplit = false
      } else if (event.content_block?.type === 'tool_use') {
        // The draft shows no tool: the typing indicator covers the work.
        if (splitsAnswer(event.content_block.name)) this.draftSplit = true
      }
    } else if (
      event.type === 'content_block_delta' &&
      event.delta?.type === 'text_delta'
    ) {
      this.blockText += event.delta.text ?? ''
      this.draft.setText(joinAnswer(this.draftPrev, this.blockText))
    }
  }

  private async endTurn(ok: boolean, text: string): Promise<void> {
    this.draft?.stop()
    this.draft = null
    this.stopTyping()
    const inputs = this.inflight.splice(0)
    const failed = !ok && !this.interrupted
    const outcome: TurnOutcome = {
      ok: ok && !this.interrupted,
      interrupted: this.interrupted,
      text: text || (failed ? 'turn failed without a message' : ''),
      claudeUuid: this.lastUuid,
      durationMs: Date.now() - this.turnStartedAt,
      inputs,
      neverStarted: !this.started,
      historyNotice: this.historyNotice,
    }
    try {
      await this.opts.onTurnEnd(outcome)
    } catch (error) {
      log.error('turn end handler failed', {
        session: this.opts.sessionId,
        error,
      })
    }
    if (!this.closed && this.queue.length === 0) {
      this.idleTimer = setTimeout(() => {
        this.close()
      }, this.opts.keepAliveMs)
    }
  }
}
