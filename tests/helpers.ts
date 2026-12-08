import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Config, parseConfig, ROOT_DIR } from '../src/config.ts'
import type { ChatTarget, SendOptions, Transport } from '../src/transport.ts'

/** Telegram ids used in tests; privacy tests assert that they never reach a prompt. */
export const PRIMARY_ID = 111_000_111
export const SECOND_ID = 222_000_222

export const BASE_ENV: Record<string, string> = {
  ASSISTANT_NAME: 'Marta',
  ASSISTANT_ALIASES: 'Mart, Martie',
  OWNER_NAME: 'Testoslav',
  OWNER_TIMEZONE: 'Europe/Berlin',
  TELEGRAM_BOT_TOKEN: '123:test-token',
  TELEGRAM_ALLOWED_USER_IDS: [PRIMARY_ID, SECOND_ID].join(', '),
  CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token',
}

/** A configuration whose data lives in a fresh temporary directory. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  return parseConfig({ ...BASE_ENV, DATA_DIR: data, ...overrides }, ROOT_DIR)
}

export interface SentMessage {
  target: ChatTarget
  markdown: string
  options?: SendOptions
}

/** Records what the gateway would have sent to the chat. */
export class FakeTransport implements Transport {
  readonly sent: SentMessage[] = []
  readonly deletedThreads: number[] = []
  readonly renamed: { threadId: number; title: string }[] = []
  readonly created: string[] = []
  /** Set to false to imitate a chat that cannot have threads. */
  threads = true
  private nextThread = 100
  private nextMessage = 1

  createThread(_chatId: number, title: string): Promise<number | undefined> {
    if (!this.threads) return Promise.resolve(undefined)
    this.created.push(title)
    this.nextThread += 1
    return Promise.resolve(this.nextThread)
  }

  renameThread(
    _chatId: number,
    threadId: number,
    title: string,
  ): Promise<void> {
    this.renamed.push({ threadId, title })
    return Promise.resolve()
  }

  deleteThread(_chatId: number, threadId: number): Promise<void> {
    this.deletedThreads.push(threadId)
    return Promise.resolve()
  }

  threadLink(threadId: number): string {
    return `https://t.me/test_bot/${String(threadId)}`
  }

  send(
    target: ChatTarget,
    markdown: string,
    options?: SendOptions,
  ): Promise<number[]> {
    this.sent.push({ target, markdown, options })
    this.nextMessage += 1
    return Promise.resolve([this.nextMessage])
  }

  edit(): Promise<void> {
    return Promise.resolve()
  }

  draft(): Promise<void> {
    return Promise.resolve()
  }

  sendFile(): Promise<number> {
    this.nextMessage += 1
    return Promise.resolve(this.nextMessage)
  }
}
