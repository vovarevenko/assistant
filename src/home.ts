import { execFile } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { Config } from './config.ts'
import { logger } from './log.ts'
import { formatZoned } from './time.ts'

const exec = promisify(execFile)
const log = logger('home')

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
const REFERENCE_ENTRIES_PER_FILE = 80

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

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.endsWith('.md') && name !== 'README.md')
    .toSorted()
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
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
        await exec('git', ['clone', this.config.home.repo, this.dir])
      } else {
        mkdirSync(this.dir, { recursive: true })
        await this.git('init', '-b', 'dev')
        if (this.config.home.repo)
          await this.git('remote', 'add', 'origin', this.config.home.repo)
      }
    }
    await this.git('config', 'user.name', this.config.assistant.name)
    await this.git('config', 'user.email', 'assistant@localhost')

    const template = join(this.config.rootDir, 'templates', 'home')
    cpSync(template, this.dir, {
      recursive: true,
      force: false,
      errorOnExist: false,
    })
    await this.sync('chore: initialise home')
  }

  /** Everything an assistant session needs to know from the home repository at its start. */
  context(): HomeContext {
    return {
      memory: this.memoryText(),
      reference: this.referenceIndex(),
      journal: this.journalTail(),
      modelPolicy: readIfExists(this.path('models.md')).trim(),
    }
  }

  private memoryText(): string {
    const dir = this.path('memory')
    const sections: string[] = []
    const skipped: string[] = []
    let used = 0
    for (const name of markdownFiles(dir)) {
      const text = readFileSync(join(dir, name), 'utf8').trim()
      if (!text) continue
      if (used + text.length > MEMORY_BUDGET) {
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

  private referenceIndex(): string {
    const dir = this.path('reference')
    const lines: string[] = []
    for (const name of markdownFiles(dir)) {
      const headings = readFileSync(join(dir, name), 'utf8')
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
    return lines.join('\n')
  }

  private journalTail(): string {
    const lines = readIfExists(this.path('journal.md'))
      .split(/\r?\n/)
      .filter(line => line.startsWith('- '))
    return lines.slice(-this.config.home.journalTailLines).join('\n')
  }

  /** Appends one line to the journal and returns it. The journal is never edited or trimmed. */
  appendJournal(text: string, now: number = Date.now()): string {
    const entry = `- ${formatZoned(now, this.config.owner.timezone)} — ${text.replace(/\s+/g, ' ').trim()}`
    const path = this.path('journal.md')
    const needsNewline =
      existsSync(path) &&
      statSync(path).size > 0 &&
      !readFileSync(path, 'utf8').endsWith('\n')
    appendFileSync(path, `${needsNewline ? '\n' : ''}${entry}\n`)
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
