import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Config } from './config.ts'
import { namesIn, openFolderStrict, real } from './files.ts'
import { logger } from './log.ts'
import type { SessionRow } from './store.ts'
import type { ChatTarget, Transport } from './transport.ts'

const log = logger('outbox')

/** The name of the outbox folder in the workspace of a realm. */
export const OUTBOX_FOLDER = '.outbox'

/**
 * How often the outbox is looked into. A message of a local program is a notice, not a reply:
 * a few seconds of delay cost nothing, and an empty folder costs one listing.
 */
export const OUTBOX_POLL_MS = 3000

/** The most a message file may hold; a larger one is a mistake of the program and is dropped. */
export const MESSAGE_LIMIT = 16 * 1024

/** The most files taken in one look: a folder others write can hold millions of names. */
const SCAN_LIMIT = 200

/**
 * The name of a message file: the session it goes to (its id or the short id the agents see),
 * an optional part that keeps the name unique, and `.txt`. A name that starts with a dot is a
 * file still being written and is left alone.
 */
const MESSAGE_NAME = /^([0-9a-f-]{6,36})(?:\.[^/]*)?\.txt$/i

/** Where local programs put messages for the threads of the realm's sessions. */
export const outboxPath = (config: Config): string =>
  join(config.paths.workspace, OUTBOX_FOLDER)

/**
 * The outbox as the sandbox of an executor may write it: only when it is a folder and not a
 * link, which would open to every executor the folder it leads to, another project among them.
 */
export function writableOutbox(config: Config): string[] {
  const path = outboxPath(config)
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true
    ? [path]
    : []
}

/** The session a message file names, or undefined for a name that is not a message. */
export function messageSession(name: string): string | undefined {
  if (name.startsWith('.')) return undefined
  return MESSAGE_NAME.exec(name)?.[1]?.toLowerCase()
}

export interface OutboxDeps {
  realm: string
  /** The workspace of the realm, which holds the outbox. */
  workspace: string
  sessions: {
    resolve(ref: string, realm: string): SessionRow
    target(session: SessionRow): ChatTarget | undefined
  }
  transport: Pick<Transport, 'send'>
}

/** One message file: its name, its session and when it was written. */
interface Pending {
  name: string
  session: string
  written: number
}

/** What a message file holds, or why it is not taken. */
export type Content = { text: string } | { problem: string }

/**
 * Reads a text file of the open folder `folder`, up to `limit` bytes. The file is opened without
 * following a link and read only when it is a regular file: a pipe in its place would hold the
 * gateway up.
 */
export function readMessage(
  folder: string,
  name: string,
  limit: number = MESSAGE_LIMIT,
): Content {
  let fd: number | undefined
  try {
    fd = openSync(
      `${folder}/${name}`,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    )
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { problem: 'not a regular file' }
    if (stat.size > limit) return { problem: 'too large' }
    const buffer = Buffer.alloc(stat.size)
    const read = readSync(fd, buffer, 0, stat.size, 0)
    const text = buffer
      .subarray(0, read)
      .toString('utf8')
      .replace(/^﻿/u, '')
      .trim()
    return text ? { text } : { problem: 'empty' }
  } catch (error) {
    return {
      problem:
        error instanceof Error && 'code' in error
          ? `cannot be read: ${String(error.code)}`
          : 'cannot be read',
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * The outbox of one realm: a folder in its workspace where local programs (cron jobs, project
 * scripts, executors' commands) leave plain text for the thread of a session. The gateway sends
 * each file as it is, without Markdown and without waking the session's agent, and deletes it.
 * A file is deleted before it is sent: a message is delivered at most once, and a file that
 * cannot be delivered does not come back on every look. See `docs/outbox.md`.
 */
export class Outbox {
  private readonly deps: OutboxDeps
  /** Files that could not be deleted: they are reported once, not on every look. */
  private readonly stuck = new Set<string>()
  private failure: string | undefined

  constructor(deps: OutboxDeps) {
    this.deps = deps
  }

  /** Makes the outbox when it is missing; true when it is a folder of its own. */
  ensure(): boolean {
    try {
      closeSync(this.open().fd)
      return true
    } catch (error) {
      this.fail(error)
      return false
    }
  }

  /**
   * Opens the outbox, making it first when it is missing. Each folder on the way is opened
   * without following a link, so an outbox replaced by a link is refused, not followed into a
   * folder whose files the gateway would delete.
   */
  private open(): { fd: number; path: string } {
    return openFolderStrict(
      join(real(this.deps.workspace), OUTBOX_FOLDER),
      true,
    )
  }

  private fail(error: unknown): void {
    const why = error instanceof Error ? error.message : String(error)
    if (why === this.failure) return
    this.failure = why
    log.error('the outbox cannot be opened', {
      realm: this.deps.realm,
      error: why,
    })
  }

  /** Sends every message waiting in the outbox; returns how many were sent. */
  async deliver(): Promise<number> {
    let folder: { fd: number; path: string }
    try {
      folder = this.open()
    } catch (error) {
      this.fail(error)
      return 0
    }
    this.failure = undefined
    const messages: { pending: Pending; content: Content }[] = []
    try {
      const pending = this.pending(folder.path)
      for (const entry of pending) {
        const content = readMessage(folder.path, entry.name)
        if (this.remove(folder.path, entry.name))
          messages.push({ pending: entry, content })
      }
    } finally {
      closeSync(folder.fd)
    }
    let sent = 0
    for (const { pending, content } of messages) {
      // oxlint-disable-next-line no-await-in-loop -- messages of a session must arrive in order
      if (await this.send(pending, content)) sent += 1
    }
    return sent
  }

  /** The message files of the open folder, oldest first. */
  private pending(folder: string): Pending[] {
    const found: Pending[] = []
    for (const name of namesIn(folder, SCAN_LIMIT).names) {
      const session = messageSession(name)
      if (session === undefined) continue
      const stat = lstatSync(`${folder}/${name}`, { throwIfNoEntry: false })
      if (stat === undefined) continue
      found.push({ name, session, written: stat.mtimeMs })
    }
    return found.toSorted(
      (a, b) =>
        a.written - b.written ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
  }

  /** Deletes a message file; false when it stays, and then it is not sent. */
  private remove(folder: string, name: string): boolean {
    try {
      unlinkSync(`${folder}/${name}`)
      this.stuck.delete(name)
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return false
      if (!this.stuck.has(name)) {
        this.stuck.add(name)
        log.error('a message file cannot be deleted and is not sent', {
          realm: this.deps.realm,
          file: name,
          error,
        })
      }
      return false
    }
  }

  /** Sends one message to the thread of its session; false when it could not be. */
  private async send(pending: Pending, content: Content): Promise<boolean> {
    const { realm, sessions, transport } = this.deps
    const fields = { realm, file: pending.name, session: pending.session }
    if ('problem' in content) {
      log.warn(`a message file is dropped: ${content.problem}`, fields)
      return false
    }
    let target: ChatTarget | undefined
    try {
      target = sessions.target(sessions.resolve(pending.session, realm))
    } catch (error) {
      log.warn('a message is dropped: no such session', { ...fields, error })
      return false
    }
    if (target === undefined) {
      log.warn('a message is dropped: the session has no chat', fields)
      return false
    }
    try {
      await transport.send(target, content.text, { plain: true })
      log.info('a message from the outbox was sent', fields)
      return true
    } catch (error) {
      log.error('a message from the outbox cannot be sent', {
        ...fields,
        error,
      })
      return false
    }
  }
}

/**
 * Looks into the outbox of every realm every `interval` milliseconds. A look starts only after
 * the previous one ended. Returns a function that stops it.
 */
export function startOutboxes(
  outboxes: readonly Outbox[],
  interval: number = OUTBOX_POLL_MS,
): () => void {
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  const look = async (): Promise<void> => {
    for (const outbox of outboxes) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one look at a time keeps the order of messages
        await outbox.deliver()
      } catch (error) {
        log.error('outbox delivery failed', { error })
      }
    }
    if (!stopped) timer = setTimeout(() => void look(), interval)
  }
  for (const outbox of outboxes) outbox.ensure()
  timer = setTimeout(() => void look(), interval)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
