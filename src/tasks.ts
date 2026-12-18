import type { Config } from './config.ts'
import type {
  IssueInput,
  LinearApi,
  LinearIssue,
  LinearState,
} from './linear/api.ts'
import {
  parseTask,
  type ReportMode,
  type RunMode,
  type TaskMeta,
  withMeta,
} from './linear/meta.ts'
import { logger } from './log.ts'
import type { Projects } from './projects.ts'
import type { Store, TaskRow } from './store.ts'

const log = logger('tasks')

/** What a caller may set on a task. Scheduling fields end up in the settings block of the issue. */
export interface TaskDraft {
  title?: string
  description?: string
  /** Project slug. Sets the Linear project and makes the task run as an executor in that folder. */
  project?: string
  /** Due date, YYYY-MM-DD. An empty string clears it. */
  due?: string
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority?: number
  /** Identifier or id of the parent issue: the task becomes its sub-issue. */
  parent?: string
  run?: RunMode
  at?: string
  repeat?: string
  lead?: string
  model?: string
  effort?: string
  ultracode?: boolean
  /** The owner takes part (does it, or discusses or decides it), whoever runs it; the summary marks it 👨‍💻. */
  reminder?: boolean
  report?: ReportMode
}

export type TaskState = 'backlog' | 'todo' | 'started' | 'done' | 'canceled'

const STATE_TYPES: Record<TaskState, string> = {
  backlog: 'backlog',
  todo: 'unstarted',
  started: 'started',
  done: 'completed',
  canceled: 'canceled',
}

export class TaskError extends Error {}

function toRow(
  realm: string,
  issue: LinearIssue,
): Omit<TaskRow, 'last_run_at' | 'last_outcome' | 'running'> {
  return {
    realm,
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    description: issue.description ?? '',
    state_type: issue.state.type,
    team_id: issue.team.id,
    due_date: issue.dueDate,
    linear_project_id: issue.project?.id ?? null,
    updated_at: issue.updatedAt,
  }
}

/** Applies the scheduling fields of a draft on top of existing task settings. */
function mergeMeta(meta: TaskMeta, draft: TaskDraft): TaskMeta {
  const merged: TaskMeta = { ...meta }
  if (draft.run) merged.run = draft.run
  if (draft.report) merged.report = draft.report
  for (const key of [
    'at',
    'repeat',
    'lead',
    'project',
    'model',
    'effort',
  ] as const) {
    const value = draft[key]
    // An empty string clears the setting.
    if (value !== undefined) merged[key] = value === '' ? undefined : value
  }
  if (draft.ultracode !== undefined) merged.ultracode = draft.ultracode
  if (draft.reminder !== undefined) merged.reminder = draft.reminder
  // A task with a time but no explicit mode is a scheduled task.
  if (merged.at && merged.run === 'now') merged.run = 'scheduled'
  return merged
}

/**
 * Tasks are Linear issues. This service creates and edits them and keeps a local cache of
 * the issues delegated to the assistant; the cache is rebuilt from Linear at any time.
 * One service serves one realm: its application, its workspace, its projects.
 */
export class Tasks {
  readonly realm: string
  private readonly api: LinearApi
  private readonly store: Store
  private readonly projects: Projects
  private readonly teamKey: string | undefined
  private viewerId: string | undefined
  private teamId: string | undefined
  private readonly states = new Map<string, LinearState[]>()

  constructor(deps: {
    config: Config
    store: Store
    api: LinearApi
    projects: Projects
  }) {
    this.realm = deps.config.realm
    this.api = deps.api
    this.store = deps.store
    this.projects = deps.projects
    this.teamKey = deps.config.linear?.teamKey
  }

  /** The application's user id in the workspace: the delegate of the assistant's tasks. */
  async appUserId(): Promise<string> {
    this.viewerId ??= (await this.api.viewer()).id
    return this.viewerId
  }

  private async defaultTeamId(): Promise<string> {
    if (this.teamId) return this.teamId
    const teams = await this.api.teams()
    const team = this.teamKey
      ? teams.find(
          candidate =>
            candidate.key.toLowerCase() === this.teamKey?.toLowerCase(),
        )
      : teams[0]
    if (!team)
      throw new TaskError(
        this.teamKey
          ? `Linear team "${this.teamKey}" not found`
          : 'No Linear team is available to the application',
      )
    this.teamId = team.id
    return team.id
  }

  private async stateId(
    teamId: string,
    state: TaskState,
  ): Promise<string | undefined> {
    let states = this.states.get(teamId)
    if (!states) {
      states = await this.api.teamStates(teamId)
      this.states.set(teamId, states)
    }
    const type = STATE_TYPES[state]
    return states
      .filter(candidate => candidate.type === type)
      .toSorted((a, b) => a.position - b.position)[0]?.id
  }

  /** Pulls the issues delegated to the assistant into the cache and drops the ones that are gone. */
  async sync(): Promise<void> {
    const issues = await this.api.delegatedIssues()
    for (const issue of issues) this.store.upsertTask(toRow(this.realm, issue))
    this.store.retainTasks(
      this.realm,
      issues.map(issue => issue.id),
    )
    log.debug('tasks synced', { realm: this.realm, count: issues.length })
  }

  list(): TaskRow[] {
    return this.store.listTasks(this.realm)
  }

  /** Finds a cached task by identifier (ENG-12) or id. */
  find(ref: string): TaskRow | undefined {
    const needle = ref.trim().toLowerCase()
    return this.list().find(
      task => task.id === needle || task.identifier.toLowerCase() === needle,
    )
  }

  /** A task by identifier or id, fetched from Linear when it is not in the cache. */
  async get(ref: string): Promise<TaskRow> {
    const cached = this.find(ref)
    if (cached) return cached
    return this.remember(await this.api.issue(ref.trim()))
  }

  private remember(issue: LinearIssue): TaskRow {
    return this.store.upsertTask(toRow(this.realm, issue))
  }

  /** Linear project of a project card, created on first use and saved to the card. */
  private async linearProjectId(
    slug: string,
    teamId: string,
  ): Promise<string | undefined> {
    const card = this.projects.get(slug)
    if (!card) throw new TaskError(`Unknown project "${slug}"`)
    if (card.linearProject) return card.linearProject
    const project = await this.api.createProject(card.title, teamId)
    this.projects.save({ ...card, linearProject: project.id })
    return project.id
  }

  async create(draft: TaskDraft & { title: string }): Promise<TaskRow> {
    const teamId = await this.defaultTeamId()
    const meta = mergeMeta({ run: 'now', report: 'important' }, draft)
    const input: IssueInput & { teamId: string; title: string } = {
      teamId,
      title: draft.title,
      description: withMeta(draft.description ?? '', meta),
    }
    if (draft.due) input.dueDate = draft.due
    if (draft.priority !== undefined) input.priority = draft.priority
    if (draft.parent) input.parentId = (await this.get(draft.parent)).id
    if (draft.project)
      input.projectId = await this.linearProjectId(draft.project, teamId)
    // A manual task is a tracked item that some session works through itself:
    // delegating it would make Linear open an agent session nobody is going to answer.
    if (meta.run !== 'manual') input.delegateId = await this.appUserId()
    return this.remember(await this.api.createIssue(input))
  }

  async update(
    ref: string,
    draft: TaskDraft & { state?: TaskState },
  ): Promise<TaskRow> {
    const task = await this.get(ref)
    const { meta, body } = parseTask(task.description)
    const input: IssueInput = {}
    if (draft.title) input.title = draft.title
    if (draft.due !== undefined)
      input.dueDate = draft.due === '' ? null : draft.due
    if (draft.priority !== undefined) input.priority = draft.priority
    if (draft.project)
      input.projectId = await this.linearProjectId(draft.project, task.team_id)
    if (draft.state)
      input.stateId = await this.stateId(task.team_id, draft.state)
    const nextBody = draft.description ?? body
    const nextDescription = withMeta(nextBody, mergeMeta(meta, draft))
    if (nextDescription !== task.description)
      input.description = nextDescription
    if (Object.keys(input).length === 0) return task
    return this.remember(await this.api.updateIssue(task.id, input))
  }

  /** Replaces the settings block of a task, keeping the human-written text. */
  async saveMeta(
    task: TaskRow,
    meta: TaskMeta,
    state?: TaskState,
  ): Promise<TaskRow> {
    const { body } = parseTask(task.description)
    const input: IssueInput = { description: withMeta(body, meta) }
    if (state) input.stateId = await this.stateId(task.team_id, state)
    return this.remember(await this.api.updateIssue(task.id, input))
  }

  async setState(task: TaskRow, state: TaskState): Promise<TaskRow> {
    const stateId = await this.stateId(task.team_id, state)
    if (!stateId) return task
    return this.remember(await this.api.updateIssue(task.id, { stateId }))
  }

  async comment(ref: string, text: string): Promise<TaskRow> {
    const task = await this.get(ref)
    await this.api.createComment(task.id, text)
    return task
  }
}
