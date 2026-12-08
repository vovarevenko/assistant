import type { LinearAuth } from './auth.ts'

const ENDPOINT = 'https://api.linear.app/graphql'

export interface LinearIssue {
  id: string
  identifier: string
  title: string
  description: string | null
  url: string
  dueDate: string | null
  priority: number
  updatedAt: string
  state: { id: string; name: string; type: string }
  team: { id: string; key: string }
  project: { id: string; name: string } | null
  parent: { id: string; identifier: string } | null
  delegate: { id: string } | null
}

export interface LinearState {
  id: string
  name: string
  /** One of triage, backlog, unstarted, started, completed, canceled, duplicate. */
  type: string
  position: number
}

export interface LinearTeam {
  id: string
  key: string
  name: string
}

export interface IssueInput {
  teamId?: string
  title?: string
  description?: string
  parentId?: string
  dueDate?: string | null
  priority?: number
  projectId?: string
  stateId?: string
  delegateId?: string | null
}

/** Content of an agent activity: what the agent shows inside a Linear agent session. */
export type AgentActivityContent =
  | { type: 'thought' | 'elicitation' | 'response' | 'error'; body: string }
  | { type: 'action'; action: string; parameter: string; result?: string }

export class LinearError extends Error {}

const ISSUE_FIELDS = `
  id identifier title description url dueDate priority updatedAt
  state { id name type }
  team { id key }
  project { id name }
  parent { id identifier }
  delegate { id }
`

interface IssuesPage {
  issues: {
    nodes: LinearIssue[]
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
  }
}

const DELEGATED_ISSUES = `query Delegated($after: String) {
  issues(first: 50, after: $after, orderBy: updatedAt, filter: {
    delegate: { isMe: { eq: true } }
    state: { type: { nin: ["completed", "canceled", "duplicate"] } }
  }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } }
}`

/** Minimal Linear GraphQL client: only the operations the gateway uses. */
export class LinearApi {
  private readonly auth: LinearAuth

  constructor(auth: LinearAuth) {
    this.auth = auth
  }

  private async request<T>(
    query: string,
    variables: Record<string, unknown>,
    retry: boolean,
  ): Promise<T> {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${await this.auth.token()}`,
      },
      body: JSON.stringify({ query, variables }),
    })
    if (response.status === 401 && retry) {
      await this.auth.invalidate()
      return this.request<T>(query, variables, false)
    }
    const payload = (await response.json().catch(() => undefined)) as
      | { data?: T; errors?: { message: string }[] }
      | undefined
    if (
      !response.ok ||
      !payload ||
      payload.errors?.length ||
      payload.data === undefined
    ) {
      const reason =
        payload?.errors?.map(error => error.message).join('; ') ??
        `HTTP ${String(response.status)}`
      throw new LinearError(`Linear API: ${reason}`)
    }
    return payload.data
  }

  private gql<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.request<T>(query, variables, true)
  }

  /** The application's own account in the workspace. */
  async viewer(): Promise<{
    id: string
    name: string
    isAssignable: boolean
    isMentionable: boolean
  }> {
    const data = await this.gql<{
      viewer: {
        id: string
        name: string
        isAssignable: boolean
        isMentionable: boolean
      }
    }>(`query { viewer { id name isAssignable isMentionable } }`)
    return data.viewer
  }

  /** Open issues delegated to the application, newest change first. */
  async delegatedIssues(): Promise<LinearIssue[]> {
    const issues: LinearIssue[] = []
    let after: string | null = null
    do {
      // oxlint-disable-next-line no-await-in-loop -- the cursor of a page comes from the previous one
      const data: IssuesPage = await this.gql(DELEGATED_ISSUES, { after })
      issues.push(...data.issues.nodes)
      after = data.issues.pageInfo.hasNextPage
        ? data.issues.pageInfo.endCursor
        : null
    } while (after)
    return issues
  }

  /** One issue by UUID or by identifier such as ENG-123. */
  async issue(id: string): Promise<LinearIssue> {
    const data = await this.gql<{ issue: LinearIssue }>(
      `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
      { id },
    )
    return data.issue
  }

  async createIssue(
    input: IssueInput & { teamId: string; title: string },
  ): Promise<LinearIssue> {
    const data = await this.gql<{ issueCreate: { issue: LinearIssue } }>(
      `mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
      { input },
    )
    return data.issueCreate.issue
  }

  async updateIssue(id: string, input: IssueInput): Promise<LinearIssue> {
    const data = await this.gql<{ issueUpdate: { issue: LinearIssue } }>(
      `mutation Update($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } }
      }`,
      { id, input },
    )
    return data.issueUpdate.issue
  }

  async createComment(issueId: string, body: string): Promise<void> {
    await this.gql(
      `mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
      {
        input: { issueId, body },
      },
    )
  }

  async teams(): Promise<LinearTeam[]> {
    const data = await this.gql<{ teams: { nodes: LinearTeam[] } }>(
      `query { teams(first: 50) { nodes { id key name } } }`,
    )
    return data.teams.nodes
  }

  async teamStates(teamId: string): Promise<LinearState[]> {
    const data = await this.gql<{ team: { states: { nodes: LinearState[] } } }>(
      `query States($teamId: String!) { team(id: $teamId) { states(first: 50) { nodes { id name type position } } } }`,
      { teamId },
    )
    return data.team.states.nodes
  }

  async createProject(
    name: string,
    teamId: string,
  ): Promise<{ id: string; name: string; url: string }> {
    const data = await this.gql<{
      projectCreate: { project: { id: string; name: string; url: string } }
    }>(
      `mutation Project($input: ProjectCreateInput!) { projectCreate(input: $input) { success project { id name url } } }`,
      { input: { name, teamIds: [teamId] } },
    )
    return data.projectCreate.project
  }

  /** Publishes an activity into an agent session. `ephemeral` activities vanish after the next one. */
  async createAgentActivity(
    agentSessionId: string,
    content: AgentActivityContent,
    ephemeral = false,
  ): Promise<void> {
    await this.gql(
      `mutation Activity($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }`,
      {
        input: {
          agentSessionId,
          content,
          ...(ephemeral ? { ephemeral: true } : {}),
        },
      },
    )
  }

  /** Opens an agent session on an issue on the application's own initiative. Returns the session id. */
  async createAgentSession(issueId: string): Promise<string> {
    const data = await this.gql<{
      agentSessionCreateOnIssue: { agentSession: { id: string } }
    }>(
      `mutation Session($input: AgentSessionCreateOnIssue!) {
        agentSessionCreateOnIssue(input: $input) { success agentSession { id } }
      }`,
      { input: { issueId } },
    )
    return data.agentSessionCreateOnIssue.agentSession.id
  }
}
