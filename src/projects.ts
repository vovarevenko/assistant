import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Config } from './config.ts'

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

export class ProjectError extends Error {}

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
    dir: fields.path ?? join(workspace, slug),
    repo: fields.repo,
    linearProject: fields.linear_project,
    model: fields.model,
    effort: fields.effort,
    deploy: fields.deploy,
    body: match ? text.slice(match[0].length).trim() : text.trim(),
  }
}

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

/** The project registry: cards in `<home>/projects/`, folders in the workspace. */
export class Projects {
  private readonly cardsDir: string
  private readonly workspace: string

  constructor(config: Config) {
    this.cardsDir = join(config.paths.home, 'projects')
    this.workspace = config.paths.workspace
  }

  private cardPath(slug: string): string {
    return join(this.cardsDir, `${slug}.md`)
  }

  list(): ProjectCard[] {
    if (!existsSync(this.cardsDir)) return []
    return readdirSync(this.cardsDir)
      .filter(name => name.endsWith('.md'))
      .map(name => name.slice(0, -3))
      .filter(isValidSlug)
      .toSorted()
      .map(slug => this.get(slug))
      .filter((card): card is ProjectCard => card !== undefined)
  }

  get(slug: string): ProjectCard | undefined {
    if (!isValidSlug(slug) || !existsSync(this.cardPath(slug))) return undefined
    return parseCard(
      slug,
      readFileSync(this.cardPath(slug), 'utf8'),
      this.workspace,
    )
  }

  save(card: ProjectCard): void {
    mkdirSync(this.cardsDir, { recursive: true })
    writeFileSync(this.cardPath(card.slug), renderCard(card, this.workspace))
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
    if (this.get(input.slug))
      throw new ProjectError(`Project "${input.slug}" already exists`)
    const card: ProjectCard = {
      slug: input.slug,
      title: input.title,
      status: input.status ?? 'active',
      dir: join(this.workspace, input.slug),
      repo: input.repo,
      body: input.notes ?? '',
    }
    this.ensureDir(card.dir)
    this.save(card)
    return this.get(card.slug) ?? card
  }

  /** Renames a project: its folder, its card and its slug. Used to turn a draft into a real project. */
  rename(slug: string, newSlug: string): ProjectCard {
    const card = this.get(slug)
    if (!card) throw new ProjectError(`Unknown project "${slug}"`)
    if (!isValidSlug(newSlug))
      throw new ProjectError(`Invalid project slug "${newSlug}"`)
    if (this.get(newSlug))
      throw new ProjectError(`Project "${newSlug}" already exists`)
    const newDir = join(this.workspace, newSlug)
    if (existsSync(newDir))
      throw new ProjectError(`Folder ${newDir} already exists`)
    if (existsSync(card.dir)) renameSync(card.dir, newDir)
    else this.ensureDir(newDir)
    renameSync(this.cardPath(slug), this.cardPath(newSlug))
    const renamed: ProjectCard = { ...card, slug: newSlug, dir: newDir }
    this.save(renamed)
    return renamed
  }

  /** Project folders are shared between the gateway user and the executor user through the group. */
  ensureDir(dir: string): void {
    mkdirSync(dir, { recursive: true })
    try {
      chmodSync(dir, 0o2775)
    } catch {
      // Not the owner of an existing folder: the bootstrap script already set its mode.
    }
  }
}
