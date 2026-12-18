import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { logger } from './log.ts'
import type { Store } from './store.ts'
import { t } from './texts.ts'

const exec = promisify(execFile)
const log = logger('announce')

/** A commit of the gateway's own repository, as a changelog is written from it. */
export interface Commit {
  hash: string
  subject: string
  body: string
  files: string[]
}

/**
 * Writes what `commits` change for the owner, one item per change, the most important first.
 * Undefined when it cannot; an empty list when nothing in them reaches the owner.
 */
export type ChangelogWriter = (
  commits: readonly Commit[],
) => Promise<string[] | undefined>

/**
 * The version a realm heard of last. A migration of the store writes it for the realms of a
 * database made before the notice reached every realm: keep the key in step with it.
 */
export const announcedKey = (realm: string): string => `announced:${realm}`

/** The items the fallback lists at most: past that the notice says how many are left out. */
const FALLBACK_ITEMS = 20
/** The items of a changelog the model wrote, at most. */
const CHANGELOG_ITEMS = 12
/** Commit types that never change what the owner sees. */
const INTERNAL = /^(?:test|ci|build|style|refactor|chore)(?:\([^)]*\))?!?:/u
const ATTEMPTS = 3
const RETRY_MS = 30_000

export const short = (revision: string | undefined): string =>
  revision ? `\`${revision.slice(0, 7)}\`` : '?'

/** The revision checked out in `dir`; undefined when git cannot tell. */
export async function headRevision(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: dir })
    return stdout.trim() || undefined
  } catch (error) {
    log.warn('cannot read the revision of the gateway', { error })
    return undefined
  }
}

/**
 * The commits after `since` up to `until` in `dir`, newest first, without merges. Undefined
 * when `since` is not an ancestor of `until`, as after a rollback, or git cannot tell.
 */
export async function commitsBetween(
  dir: string,
  since: string,
  until: string,
): Promise<Commit[] | undefined> {
  try {
    await exec('git', ['merge-base', '--is-ancestor', since, until], {
      cwd: dir,
    })
    const { stdout } = await exec(
      'git',
      [
        'log',
        '--no-merges',
        '--name-only',
        '--format=%x1e%H%x1f%s%x1f%b%x1f',
        `${since}..${until}`,
      ],
      { cwd: dir, maxBuffer: 16 * 1024 * 1024 },
    )
    return stdout
      .split('\x1e')
      .filter(record => record.trim() !== '')
      .map(record => {
        const [hash = '', subject = '', body = '', files = ''] =
          record.split('\x1f')
        return {
          hash: hash.trim(),
          subject: subject.trim(),
          body: body.trim(),
          files: files
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean),
        }
      })
  } catch (error) {
    log.warn('cannot list the commits of the update', { since, until, error })
    return undefined
  }
}

/**
 * The items of a changelog in the answer of a model: one per line, numbers and bullets taken
 * off. `NONE` alone means nothing reaches the owner.
 */
export function changelogItems(answer: string): string[] {
  const lines = answer
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 1 && /^none\.?$/iu.test(lines[0] ?? '')) return []
  return lines
    .map(line => line.replace(/^(?:\d+[.)]|[-*•])\s+/u, '').trim())
    .filter(Boolean)
    .slice(0, CHANGELOG_ITEMS)
}

/**
 * The changelog when no model wrote it: the subjects of the commits that can reach the owner,
 * and how many of them are left out for the length.
 */
export function fallbackItems(commits: readonly Commit[]): {
  items: string[]
  more: number
} {
  const subjects = commits.map(commit => commit.subject).filter(Boolean)
  const visible = subjects.filter(subject => !INTERNAL.test(subject))
  const shown = visible.length > 0 ? visible : subjects
  return {
    items: shown.slice(0, FALLBACK_ITEMS),
    more: Math.max(0, shown.length - FALLBACK_ITEMS),
  }
}

export interface RestartAnnouncement {
  /** Every realm of the instance and the account whose background thread hears of the restart. */
  realms: readonly { key: string; chatId: number }[]
  store: Pick<Store, 'kvGet' | 'kvSet'>
  /** Sends a message of the gateway into the background thread; false when it did not reach it. */
  notify: (
    markdown: string,
    options: { chatId: number; silent: boolean },
  ) => Promise<boolean>
  /** The revision the gateway runs; undefined when git cannot tell. */
  current: string | undefined
  /** The revision an update started from, when this start follows one. */
  updatedFrom?: string
  /** Set when the start follows an update that did not start and was rolled back. */
  rolledBack?: { failed?: string; restored?: string }
  commits: (since: string, until: string) => Promise<Commit[] | undefined>
  changelog: ChangelogWriter
  /** Pause between attempts to deliver; tests make it instant. */
  wait?: (ms: number) => Promise<void>
}

/**
 * Tells every realm, in its background thread, that the gateway has started: what changed since
 * the version the realm heard of last, or that it restarted on the same version. Whatever caused
 * the restart, a deploy of any realm, the update script or the service manager, every realm
 * hears of it. A realm hears of a version once: the version is stored only once the notice is
 * delivered, so a notice lost to a failure is covered by the next one.
 *
 * The changelog is written by a model; without it the notice lists the subjects of the commits.
 */
export async function announceRestart(
  input: RestartAnnouncement,
): Promise<void> {
  const { current, rolledBack } = input
  const wait =
    input.wait ??
    ((ms: number) =>
      new Promise<void>(resolve => {
        setTimeout(resolve, ms).unref()
      }))
  const texts = new Map<string, Promise<string>>()
  const textSince = (since: string | undefined): Promise<string> => {
    const key = since ?? ''
    let text = texts.get(key)
    if (!text) {
      text = noticeText(input, since)
      texts.set(key, text)
    }
    return text
  }

  await Promise.all(
    input.realms.map(async realm => {
      const since =
        input.store.kvGet<string>(announcedKey(realm.key)) ??
        input.updatedFrom ??
        current
      const text = await textSince(since)
      for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        // oxlint-disable-next-line no-await-in-loop -- an attempt follows the failure of the one before
        const delivered = await input.notify(text, {
          chatId: realm.chatId,
          silent: !rolledBack,
        })
        if (delivered) {
          if (current) input.store.kvSet(announcedKey(realm.key), current)
          return
        }
        // oxlint-disable-next-line no-await-in-loop -- an attempt follows the failure of the one before
        if (attempt < ATTEMPTS) await wait(RETRY_MS * attempt)
      }
      log.error('the restart notice did not reach a realm', {
        realm: realm.key,
      })
    }),
  )
}

async function noticeText(
  input: RestartAnnouncement,
  since: string | undefined,
): Promise<string> {
  const { current, rolledBack } = input
  const parts: string[] = []
  if (rolledBack)
    parts.push(
      `⚠️ ${t('update.rolledBack', {
        failed: short(rolledBack.failed),
        restored: short(rolledBack.restored),
      })}`,
    )
  if (!current || !since || since === current) {
    if (!rolledBack)
      parts.push(t('update.restarted', { current: short(current) }))
  } else parts.push(await changes(input, since, current))
  return parts.join('\n\n')
}

async function changes(
  input: RestartAnnouncement,
  since: string,
  current: string,
): Promise<string> {
  const versions = { previous: short(since), current: short(current) }
  const commits = await input.commits(since, current).catch(() => undefined)
  if (!commits || commits.length === 0) return t('update.applied', versions)
  let written: string[] | undefined
  try {
    written = await input.changelog(commits)
  } catch (error) {
    log.warn('the changelog was not written', { error })
  }
  if (written === undefined)
    log.warn('the changelog lists the commit subjects', {
      commits: commits.length,
    })
  const { items, more } = written
    ? { items: written, more: 0 }
    : fallbackItems(commits)
  if (items.length === 0) return t('update.applied', versions)
  return [
    t('update.appliedChanges', versions),
    ...items.map((item, index) => `${String(index + 1)}. ${item}`),
    ...(more > 0 ? [t('update.moreChanges', { count: more })] : []),
  ].join('\n')
}
