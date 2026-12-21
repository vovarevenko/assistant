import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type Config,
  parseConfig,
  parseConfigs,
  ROOT_DIR,
} from '../src/config.ts'
import { createRealm, type Realm, Realms } from '../src/realms.ts'
import type {
  ChatTarget,
  OutgoingFile,
  SendOptions,
  Transport,
} from '../src/transport.ts'

// The gateway follows the settings files git and ssh take from its environment, so a session
// that runs the tests with its own (a proxy in `GIT_SSH_COMMAND`, `GIT_CONFIG_*` pairs) would
// see every project refused. Tests that need such settings set them themselves.
for (const name of Object.keys(process.env))
  if (/^GIT_(?:CONFIG|SSH)/u.test(name))
    Reflect.deleteProperty(process.env, name)

/** Telegram ids used in tests; privacy tests assert that they never reach a prompt. */
export const PRIMARY_ID = 111_000_111
export const SECOND_ID = 222_000_222
/** The account of the additional realm in the tests that have one. */
export const OTHER_REALM_ID = 333_000_333

export const BASE_ENV: Record<string, string> = {
  ASSISTANT_NAME: 'Marta',
  ASSISTANT_ALIASES: 'Mart, Martie',
  OWNER_TIMEZONE: 'Europe/Berlin',
  TELEGRAM_BOT_TOKEN: '123:test-token',
  TELEGRAM_ALLOWED_USER_IDS: [PRIMARY_ID, SECOND_ID].join(', '),
  CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token',
  // Whether a checkout has the browser programs in `.tools/` must not change the tests; the
  // browser tests turn them on with programs of their own.
  BROWSERS: 'off',
}

/** A configuration whose data lives in a fresh temporary directory. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  return parseConfig({ ...BASE_ENV, DATA_DIR: data, ...overrides }, ROOT_DIR)
}

/**
 * Configurations of the main realm and of one more realm per given set of variables: the
 * realm files `.env.2`, `.env.3` and so on, as if they lay in the repository root.
 */
export function testConfigs(
  realmFiles: Record<string, string>[],
  overrides: Record<string, string> = {},
): [Config, ...Config[]] {
  const data = mkdtempSync(join(tmpdir(), 'assistant-test-'))
  return parseConfigs(
    { ...BASE_ENV, DATA_DIR: data, ...overrides },
    realmFiles.map((env, index) => ({
      key: String(index + 2),
      path: join(ROOT_DIR, `.env.${String(index + 2)}`),
      env,
    })),
    ROOT_DIR,
  )
}

/** The realms of the given configurations, without connectors unless `parts` brings them. */
export function testRealms(
  configs: Config | Config[],
  parts: Partial<Omit<Realm, 'key' | 'config'>> = {},
): Realms {
  return new Realms(
    [configs]
      .flat()
      .map(config => createRealm(config, { connectors: [], ...parts })),
  )
}

export interface SentMessage {
  target: ChatTarget
  markdown: string
  options?: SendOptions
}

/** Records what the gateway would have sent to the chat. */
export class FakeTransport implements Transport {
  readonly sent: SentMessage[] = []
  /** The pictures sent with `sendPhoto`. */
  readonly photos: {
    target: ChatTarget
    photo: OutgoingFile
    caption?: string
  }[] = []
  readonly deletedThreads: number[] = []
  readonly renamed: { threadId: number; title: string }[] = []
  readonly created: string[] = []
  /** The titles of the threads created with the assistant icon. */
  readonly createdAssistant: string[] = []
  /** The threads marked afterwards as threads of the assistant. */
  readonly marked: number[] = []
  /** The chat of every thread in `created`, in the same order. */
  readonly createdIn: number[] = []
  /** Set to false to imitate a chat that cannot have threads. */
  threads = true
  private nextThread = 100
  private nextMessage = 1

  createThread(
    chatId: number,
    title: string,
    options: { assistant?: boolean } = {},
  ): Promise<number | undefined> {
    if (!this.threads) return Promise.resolve(undefined)
    this.created.push(title)
    if (options.assistant) this.createdAssistant.push(title)
    this.createdIn.push(chatId)
    this.nextThread += 1
    return Promise.resolve(this.nextThread)
  }

  markAssistantThread(_chatId: number, threadId: number): Promise<boolean> {
    this.marked.push(threadId)
    return Promise.resolve(true)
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

  typing(): Promise<void> {
    return Promise.resolve()
  }

  sendFile(): Promise<number> {
    this.nextMessage += 1
    return Promise.resolve(this.nextMessage)
  }

  sendPhoto(
    target: ChatTarget,
    photo: OutgoingFile,
    caption?: string,
  ): Promise<number> {
    this.photos.push({ target, photo, caption })
    this.nextMessage += 1
    return Promise.resolve(this.nextMessage)
  }
}
