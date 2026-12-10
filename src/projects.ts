import { closeSync, lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { Config } from './config.ts'
import {
  chmodOpened,
  folderInside,
  foldName,
  inboxRoot,
  locate,
  lstatInside,
  namesInside,
  openFolderStrict,
  plain,
  readInside,
  real,
  renameInside,
  walkBudget,
  writeInside,
} from './files.ts'
import { logger } from './log.ts'

const log = logger('projects')

export type ProjectStatus = 'draft' | 'active' | 'archived'

/**
 * A project card: the record that ties together a folder in the workspace, a repository,
 * a Linear project and the project's defaults. Cards live in the home repository.
 */
export interface ProjectCard {
  slug: string
  title: string
  status: ProjectStatus
  /** Absolute path of the project folder. */
  dir: string
  repo?: string
  /** Linear project id. */
  linearProject?: string
  model?: string
  effort?: string
  /** Command the gateway runs to deploy the project, only after the owner confirms. */
  deploy?: string
  /** Free-form notes below the front matter. */
  body: string
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/
const STATUSES = new Set<string>(['draft', 'active', 'archived'])
/**
 * The gateway reads every card on its only thread whenever the projects are listed, and the
 * assistant writes the cards: their size, their number and the bytes read for a list are bounded.
 */
const CARD_BYTES = 64 * 1024
const CARDS_LISTED = 500
const CARDS_BYTES = 1 << 20
/**
 * What finding the cards of a list may cost all together, as `walkBudget` counts it: each card
 * can be a link that costs its walk all it may.
 */
const CARDS_COST = 4 << 20
/** The most of a project's title shown: it goes into every system prompt of its realm. */
const TITLE_SHOWN = 200

/** The title of a project as it is shown, cut between characters. */
export const shownTitle = (title: string): string =>
  Array.from(title).slice(0, TITLE_SHOWN).join('')
/** Names of the cards folder read to find the cards; the rest of a larger folder stays unread. */
const CARDS_SCANNED = CARDS_LISTED * 10

export class ProjectError extends Error {}

/** The code of a system error, or its message. */
const reasonOf = (error: unknown): string =>
  error instanceof Error
    ? 'code' in error && typeof error.code === 'string'
      ? error.code
      : error.message
    : String(error)

export function isValidSlug(slug: string): boolean {
  return SLUG.test(slug)
}

function parseCard(slug: string, text: string, workspace: string): ProjectCard {
  const fields: Record<string, string> = {}
  const match = FRONT_MATTER.exec(text)
  if (match) {
    for (const line of (match[1] ?? '').split(/\r?\n/)) {
      const separator = line.indexOf(':')
      const value = line.slice(separator + 1).trim()
      // A field left empty in the card counts as absent.
      if (separator > 0 && value) {
        fields[line.slice(0, separator).trim()] = value
      }
    }
  }
  const status =
    fields.status && STATUSES.has(fields.status)
      ? (fields.status as ProjectStatus)
      : 'active'
  return {
    slug,
    title: fields.title ?? slug,
    status,
    dir: fields.path ? folderPath(fields.path) : join(workspace, slug),
    repo: fields.repo,
    linearProject: fields.linear_project,
    model: fields.model,
    effort: fields.effort,
    deploy: fields.deploy,
    body: match ? text.slice(match[0].length).trim() : text.trim(),
  }
}

/**
 * The folder of a card as one spelling: a doubled or trailing slash written by hand is dropped.
 * A `.` or `..` stays, and the path is refused where it is used.
 */
export const folderPath = (path: string): string =>
  path.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1')

function renderCard(card: ProjectCard, workspace: string): string {
  const lines = [`title: ${card.title}`, `status: ${card.status}`]
  if (card.dir !== join(workspace, card.slug)) lines.push(`path: ${card.dir}`)
  if (card.repo) lines.push(`repo: ${card.repo}`)
  if (card.linearProject) lines.push(`linear_project: ${card.linearProject}`)
  if (card.model) lines.push(`model: ${card.model}`)
  if (card.effort) lines.push(`effort: ${card.effort}`)
  if (card.deploy) lines.push(`deploy: ${card.deploy}`)
  return `---\n${lines.join('\n')}\n---\n\n${card.body.trim()}\n`
}

/**
 * The project registry: cards in `<home>/projects/`, folders in the workspace. The assistant
 * edits the cards itself, so the registry reads and writes only cards that lie inside the home
 * repository once links are followed, and moves only folders that lie inside the workspace.
 */
export class Projects {
  private readonly home: string
  private readonly cardsDir: string
  private readonly workspace: string
  private readonly inbox: string
  private readonly inboxBase: string | undefined

  constructor(config: Config) {
    this.home = config.paths.home
    this.cardsDir = join(config.paths.home, 'projects')
    this.workspace = config.paths.workspace
    this.inbox = config.paths.inbox
    this.inboxBase = inboxRoot(config.paths)
  }

  private cardPath(slug: string): string {
    return join(this.cardsDir, `${slug}.md`)
  }

  list(): ProjectCard[] {
    let listed: { names: string[]; complete: boolean } | undefined
    try {
      listed = namesInside(this.cardsDir, this.home, CARDS_SCANNED)
    } catch (error) {
      // The assistant can put anything at this name; its sessions must still start.
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        log.warn('project cards cannot be listed', { error })
      return []
    }
    if (listed === undefined) return []
    const slugs = listed.names
      .filter(name => name.endsWith('.md'))
      .map(name => name.slice(0, -3))
      .filter(isValidSlug)
      .toSorted()
    if (!listed.complete || slugs.length > CARDS_LISTED)
      log.warn('too many project cards, the rest are left out', {
        count: slugs.length,
      })
    const { value: cards, complete } = walkBudget(CARDS_COST, spent => {
      const read: ProjectCard[] = []
      let left = CARDS_BYTES
      for (const slug of slugs.slice(0, CARDS_LISTED)) {
        if (spent()) break
        if (left <= 0) {
          log.warn(
            'project cards are too large together, the rest are left out',
            { limit: CARDS_BYTES },
          )
          break
        }
        const text = this.read(slug)
        left -= Buffer.byteLength(text ?? '')
        if (text !== undefined) read.push(parseCard(slug, text, this.workspace))
      }
      return read
    })
    if (!complete)
      log.warn(
        'the project cards lead through too many links, the rest are left out',
      )
    return cards
  }

  get(slug: string): ProjectCard | undefined {
    if (!isValidSlug(slug)) return undefined
    const text = this.read(slug)
    return text === undefined
      ? undefined
      : parseCard(slug, text, this.workspace)
  }

  /** The text of a card, or undefined when there is none or it cannot be read. */
  private read(slug: string): string | undefined {
    const text = readInside(this.cardPath(slug), this.home, CARD_BYTES)
    if (text !== undefined) return text
    let present = true
    try {
      present = this.taken(slug)
    } catch {
      // A card that cannot be checked is reported as one that cannot be read.
    }
    if (present)
      log.warn('project card is unreadable or too large', {
        slug,
        limit: CARD_BYTES,
      })
    return undefined
  }

  /**
   * True when something lies at the card's name, readable or not: a new card must not replace
   * it. The name is looked up through the checked folder of cards, so a folder of cards that
   * leads elsewhere answers nothing about what lies there. Throws when it cannot be told.
   */
  private taken(slug: string): boolean {
    try {
      return lstatInside(this.cardPath(slug), this.home) !== undefined
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return false
      throw new ProjectError(
        error instanceof Error && 'code' in error
          ? `The card of project "${slug}" cannot be checked: ${reasonOf(error)}`
          : 'The project cards lead out of the home repository',
      )
    }
  }

  save(card: ProjectCard): void {
    if (folderInside(this.cardsDir, this.home) === undefined)
      throw new ProjectError(
        'The project cards lead out of the home repository',
      )
    try {
      writeInside(
        this.cardPath(card.slug),
        this.home,
        renderCard(card, this.workspace),
      )
    } catch {
      throw new ProjectError(
        `The card of project "${card.slug}" leads out of the home repository`,
      )
    }
  }

  /** Creates the folder in the workspace and the card. Fails if the slug is taken. */
  create(input: {
    slug: string
    title: string
    status?: ProjectStatus
    notes?: string
    repo?: string
  }): ProjectCard {
    if (!isValidSlug(input.slug)) {
      throw new ProjectError(
        `Invalid project slug "${input.slug}": use lowercase latin letters, digits and hyphens`,
      )
    }
    if (this.taken(input.slug))
      throw new ProjectError(`Project "${input.slug}" already exists`)
    const card: ProjectCard = {
      slug: input.slug,
      title: input.title,
      status: input.status ?? 'active',
      dir: join(this.workspace, input.slug),
      repo: input.repo,
      body: input.notes ?? '',
    }
    if (this.isInbox(card.dir))
      throw new ProjectError(`The inbox cannot be a project: ${card.dir}`)
    this.ensureDir(join(real(this.workspace), input.slug))
    this.save(card)
    return this.get(card.slug) ?? card
  }

  /**
   * Renames a project: its card, its slug and its folder when the folder is a folder of its
   * own right named directly in the workspace. A folder elsewhere, or a link, stays where it
   * is: the card is written by the assistant, and a move must not carry off a folder it only
   * points at. The workspace is the gateway's, so no agent puts a link on the way to it, and a
   * rename takes the last part of a path as it is. Used to turn a draft into a real project.
   */
  rename(slug: string, newSlug: string): ProjectCard {
    const card = this.get(slug)
    if (!card) throw new ProjectError(`Unknown project "${slug}"`)
    if (!isValidSlug(newSlug))
      throw new ProjectError(`Invalid project slug "${newSlug}"`)
    if (this.taken(newSlug))
      throw new ProjectError(`Project "${newSlug}" already exists`)
    if (!plain(card.dir))
      throw new ProjectError(
        `The folder of project "${slug}" is not a plain absolute path`,
      )
    // Only what lies in the workspace is looked at: a card may name any path, and what the
    // gateway found there would tell the assistant what lies in another realm.
    const named = dirname(card.dir) === this.workspace
    const entry = named
      ? lstatSync(card.dir, { throwIfNoEntry: false })
      : undefined
    // A folder that is not there is made in the workspace under the new name.
    const moves = named && (entry === undefined || entry.isDirectory())
    const newDir = moves ? join(this.workspace, newSlug) : card.dir
    if (moves) {
      if (this.isInbox(card.dir))
        throw new ProjectError(`The inbox cannot be moved: ${card.dir}`)
      if (this.isInbox(newDir))
        throw new ProjectError(`The inbox cannot be a project: ${newDir}`)
      if (lstatSync(newDir, { throwIfNoEntry: false }) !== undefined)
        throw new ProjectError(`Folder ${newDir} already exists`)
      if (entry === undefined)
        this.ensureDir(join(real(this.workspace), newSlug))
      else
        renameInside(
          this.workspace,
          this.workspace,
          basename(card.dir),
          newSlug,
        )
    }
    try {
      renameInside(this.cardsDir, this.home, `${slug}.md`, `${newSlug}.md`)
    } catch (error) {
      throw new ProjectError(
        `The card of project "${slug}" cannot be renamed: ${reasonOf(error)}`,
      )
    }
    const renamed: ProjectCard = { ...card, slug: newSlug, dir: newDir }
    this.save(renamed)
    return renamed
  }

  /** True when the entry itself is the inbox, under either spelling of its path. */
  private isInbox(dir: string): boolean {
    if (foldName(dir) === foldName(this.inbox)) return true
    if (this.inboxBase === undefined) return false
    const inbox = locate(this.inbox, this.inboxBase)
    if (inbox === undefined) return false
    if (foldName(join(real(this.workspace), basename(dir))) === foldName(inbox))
      return true
    try {
      const entry = lstatInside(dir, this.workspace)
      const other = lstatInside(inbox, this.inboxBase)
      return (
        entry !== undefined &&
        entry.dev === other?.dev &&
        entry.ino === other.ino
      )
    } catch {
      return false
    }
  }

  /**
   * Makes the project folder `dir`, a path with its links followed, and shares it with the
   * executor user through the group. An agent writes in the folders around it, so the folder is
   * reached without following a link put on the way since, and its mode is set on the open folder.
   */
  ensureDir(dir: string): void {
    let folder: { fd: number; path: string }
    try {
      folder = openFolderStrict(dir, true)
    } catch (error) {
      throw new ProjectError(
        `The project folder ${dir} cannot be made or opened: ${reasonOf(error)}`,
      )
    }
    try {
      chmodOpened(folder, 0o2775)
    } catch {
      // Not the owner of an existing folder: the bootstrap script already set its mode.
    } finally {
      closeSync(folder.fd)
    }
  }
}
