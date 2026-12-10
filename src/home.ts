import { execFile } from 'node:child_process'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { Config } from './config.ts'
import {
  lstatInside,
  namesInside,
  openFileInside,
  readHeadInside,
  readInside,
  readTailInside,
  walkBudget,
  writeInside,
} from './files.ts'
import { logger } from './log.ts'
import { formatZoned } from './time.ts'

const exec = promisify(execFile)
const log = logger('home')

/**
 * Environment of the `git` commands of a home repository. `git` reaches a private repository
 * through the GitHub CLI, which takes the token from the environment: each realm works with
 * its own token, and with none when it has none. Nobody is there to type a password, so git
 * and ssh fail at once instead of asking for one.
 */
export function gitEnvironment(config: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
  }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  const token = config.connectors.githubToken
  return token ? { ...env, GH_TOKEN: token, GITHUB_TOKEN: token } : env
}

/** Paths inside the home repository that are versioned. Everything else stays local. */
const TRACKED = [
  'memory',
  'reference',
  'projects',
  'journal.md',
  'models.md',
  'CLAUDE.md',
  'README.md',
  '.claude',
  '.gitignore',
]

/** Memory files are loaded into every assistant session whole, up to this many characters. */
const MEMORY_BUDGET = 24_000
/** A character takes at most four bytes, so a larger note cannot fit the budget and is not read. */
const MEMORY_FILE_BYTES = MEMORY_BUDGET * 4
const REFERENCE_ENTRIES_PER_FILE = 80
/**
 * The reference index takes headings from the start of each note, and reads no more than
 * `REFERENCE_BYTES` of all notes together, counted as read: a session start must not hold every
 * realm up.
 */
const REFERENCE_FILE_BYTES = 64 * 1024
const REFERENCE_BYTES = 1 << 20
const NEWLINE = 0x0a
/**
 * Notes of a folder the gateway looks at when a session starts. An agent can make any number of
 * files, and each one is read on the gateway's only thread.
 */
const FOLDER_ENTRIES = 500
/** Names of a folder the gateway reads to find its notes; the rest of a larger folder stays unread. */
const FOLDER_SCAN = FOLDER_ENTRIES * 10
/**
 * What finding the notes for a session start may cost all together, as `walkBudget` counts it:
 * each note can be a link that costs its walk all it may.
 */
const CONTEXT_COST = 8 << 20

export interface HomeContext {
  /** Text of the memory files: what is true now and how the assistant is expected to act. */
  memory: string
  /** Names of the entries in the reference book, by file; details are read on demand. */
  reference: string
  /** Last lines of the journal. */
  journal: string
  /** The owner's free-text rules for choosing a model for an executor. */
  modelPolicy: string
}

/**
 * The assistant writes its home repository freely, links included. The gateway reads and
 * writes it outside the sandbox, so it takes only regular files that lie inside the repository
 * once the links are followed: a link into another realm's notes stays unread.
 */
function markdownFiles(dir: string, home: string): string[] {
  try {
    const listed = namesInside(dir, home, FOLDER_SCAN)
    if (listed === undefined) return []
    const { names: all, complete } = listed
    const names = all
      .filter(name => name.endsWith('.md') && name !== 'README.md')
      .toSorted()
    if (!complete || names.length > FOLDER_ENTRIES)
      log.warn('folder holds too many notes, the rest are left out', {
        folder: dir,
        count: names.length,
      })
    return names.slice(0, FOLDER_ENTRIES)
  } catch {
    return []
  }
}

/**
 * True when `path` names a regular file itself, not a link or anything else, looked up through
 * its checked folder inside `home`.
 */
function isPlainFile(path: string, home: string): boolean {
  try {
    return lstatInside(path, home)?.isFile() ?? false
  } catch {
    return false
  }
}

/**
 * Adds what the template has and the home lacks. Nothing in place is overwritten or followed:
 * a file, a folder of another kind or a link at a name of the template, a broken link
 * included, stays as it is.
 */
function addMissing(template: string, dir: string, home: string): void {
  for (const entry of readdirSync(template, { withFileTypes: true })) {
    const source = join(template, entry.name)
    const target = join(dir, entry.name)
    const present = lstatSync(target, { throwIfNoEntry: false })
    if (entry.isDirectory()) {
      if (present === undefined) mkdirSync(target)
      else if (!present.isDirectory()) continue
      addMissing(source, target, home)
    } else if (present === undefined) {
      writeInside(target, home, readFileSync(source))
    }
  }
}

/**
 * The home repository: the assistant's private, versioned notes.
 * - `memory/`    what is true now: rules, preferences, agreements (edited in place);
 * - `reference/` the reference book: people, contacts, services, names, terms;
 * - `journal.md` an append-only timeline of decisions and outcomes;
 * - `projects/`  project cards;
 * - `models.md`  the owner's rules for choosing models.
 */
export class Home {
  readonly dir: string
  private readonly config: Config

  constructor(config: Config) {
    this.config = config
    this.dir = config.paths.home
  }

  private path(...parts: string[]): string {
    return join(this.dir, ...parts)
  }

  private async git(...args: string[]): Promise<string> {
    const { stdout } = await exec('git', args, {
      cwd: this.dir,
      maxBuffer: 10 * 1024 * 1024,
      env: gitEnvironment(this.config),
    })
    return stdout.trim()
  }

  /** Clones or initialises the repository and adds template files that are missing. Never overwrites. */
  async ensure(): Promise<void> {
    const fresh = !existsSync(this.path('.git'))
    if (fresh) {
      if (
        this.config.home.repo &&
        (!existsSync(this.dir) || readdirSync(this.dir).length === 0)
      ) {
        mkdirSync(this.dir, { recursive: true })
        await exec('git', ['clone', this.config.home.repo, this.dir], {
          env: gitEnvironment(this.config),
        })
      } else {
        mkdirSync(this.dir, { recursive: true })
        await this.git('init', '-b', 'dev')
        if (this.config.home.repo)
          await this.git('remote', 'add', 'origin', this.config.home.repo)
      }
    }
    await this.git('config', 'user.name', this.config.assistant.name)
    await this.git('config', 'user.email', 'assistant@localhost')

    addMissing(
      join(this.config.rootDir, 'templates', 'home'),
      this.dir,
      this.dir,
    )
    await this.sync('chore: initialise home')
  }

  /** Everything an assistant session needs to know from the home repository at its start. */
  context(): HomeContext {
    // The single files first: a budget spent on the notes leaves them read.
    const { value, complete } = walkBudget(CONTEXT_COST, spent => {
      const journal = this.journalTail()
      const modelPolicy = (
        readInside(this.path('models.md'), this.dir) ?? ''
      ).trim()
      const memory = this.memoryText(spent)
      return {
        memory,
        reference: this.referenceIndex(spent),
        journal,
        modelPolicy,
      }
    })
    if (!complete)
      log.warn('the notes lead through too many links, the rest are left out', {
        home: this.dir,
      })
    return value
  }

  private memoryText(spent: () => boolean): string {
    const dir = this.path('memory')
    const sections: string[] = []
    const skipped: string[] = []
    let used = 0
    for (const name of markdownFiles(dir, this.dir)) {
      if (spent()) break
      const path = join(dir, name)
      const text = readInside(path, this.dir, MEMORY_FILE_BYTES)?.trim()
      // Left unread: a note too large to fit is named, anything but a file is passed over.
      if (text === '' || (text === undefined && !isPlainFile(path, this.dir)))
        continue
      if (text === undefined || used + text.length > MEMORY_BUDGET) {
        skipped.push(`memory/${name}`)
        continue
      }
      used += text.length
      sections.push(`### memory/${name}\n\n${text}`)
    }
    if (skipped.length > 0) {
      sections.push(`Did not fit, read when needed: ${skipped.join(', ')}`)
    }
    return sections.join('\n\n')
  }

  private referenceIndex(spent: () => boolean): string {
    const dir = this.path('reference')
    const lines: string[] = []
    const names = markdownFiles(dir, this.dir)
    let left = REFERENCE_BYTES
    let indexed = 0
    for (const name of names) {
      if (left <= 0 || spent()) break
      indexed += 1
      const head = readHeadInside(
        join(dir, name),
        this.dir,
        Math.min(REFERENCE_FILE_BYTES, left),
      )
      const text = head?.text ?? ''
      left -= Math.max(head?.read ?? 0, 1)
      const headings = text
        .split(/\r?\n/)
        .filter(line => line.startsWith('## '))
        .map(line => line.slice(3).trim())
        .filter(Boolean)
      const shown = headings.slice(0, REFERENCE_ENTRIES_PER_FILE)
      const more =
        headings.length > shown.length
          ? ` … and ${String(headings.length - shown.length)} more`
          : ''
      lines.push(
        `- reference/${name}: ${shown.length > 0 ? shown.join('; ') : 'empty so far'}${more}`,
      )
    }
    if (indexed < names.length)
      lines.push(
        `- … ${String(names.length - indexed)} more notes are not indexed: list the folder when needed`,
      )
    return lines.join('\n')
  }

  private journalTail(): string {
    const lines = (readTailInside(this.path('journal.md'), this.dir) ?? '')
      .split(/\r?\n/)
      .filter(line => line.startsWith('- '))
    return lines.slice(-this.config.home.journalTailLines).join('\n')
  }

  /** Appends one line to the journal and returns it. The journal is never edited or trimmed. */
  appendJournal(text: string, now: number = Date.now()): string {
    const entry = `- ${formatZoned(now, this.config.owner.timezone)} — ${text.replace(/\s+/g, ' ').trim()}`
    // Opened where it leads, through its checked folder, and only as a regular file.
    const fd = openFileInside(
      this.path('journal.md'),
      this.dir,
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NONBLOCK,
      0o644,
    )
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw new Error('journal.md is not a regular file')
      // The journal can be of any size: only its last byte tells whether a line was left open.
      const last = Buffer.alloc(1)
      const needsNewline =
        stat.size > 0 &&
        readSync(fd, last, 0, 1, stat.size - 1) === 1 &&
        last[0] !== NEWLINE
      writeFileSync(fd, `${needsNewline ? '\n' : ''}${entry}\n`)
    } finally {
      closeSync(fd)
    }
    return entry
  }

  /** Commits changes in the tracked paths and pushes them when a remote is configured. */
  async sync(message = 'chore: sync'): Promise<void> {
    try {
      for (const name of TRACKED.filter(candidate =>
        existsSync(this.path(candidate)),
      )) {
        // One path per command: a path hidden by a machine-wide ignore rule must not block the others.
        // oxlint-disable-next-line no-await-in-loop -- git locks the index, so the commands cannot overlap
        await this.git('add', '--', name).catch((error: unknown) => {
          log.debug('home path not staged', { name, error })
        })
      }
      const staged = await this.git('diff', '--cached', '--name-only')
      if (staged) await this.git('commit', '--quiet', '-m', message)
      const remotes = await this.git('remote')
      if (!remotes.split('\n').includes('origin')) return
      const branch = await this.git('rev-parse', '--abbrev-ref', 'HEAD')
      const unpushed = await this.git(
        'rev-list',
        '--count',
        `origin/${branch}..HEAD`,
      ).catch(() => '1')
      if (staged || unpushed !== '0')
        await this.git('push', '--quiet', '-u', 'origin', branch)
    } catch (error) {
      // The notes are safe on disk; a failed push is retried on the next sync.
      log.warn('home sync failed', { error })
    }
  }
}
