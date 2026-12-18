import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

import { MAIN_REALM } from './config.ts'

export type SessionKind = 'assistant' | 'executor'
export type SessionStatus = 'idle' | 'running' | 'deleted'

/** One conversation with an agent: one Telegram thread, one Claude session lineage. */
export interface SessionRow {
  id: string
  kind: SessionKind
  /** Key of the realm the session belongs to; it never changes. */
  realm: string
  /** Project slug for executor sessions; null for assistant sessions. */
  project: string | null
  chat_id: number | null
  /** Telegram topic id; null for headless sessions and for chats without topics. */
  thread_id: number | null
  claude_session_id: string | null
  title: string
  status: SessionStatus
  /** 1 = exempt from the idle time-to-live (project main threads, the background thread). */
  pinned: number
  model: string | null
  effort: string | null
  ultracode: number
  cwd: string
  /** Linear issue this session works on, if any. */
  task_id: string | null
  linear_session_id: string | null
  /** Assistant session that started this one and wants to hear when a turn finishes. */
  parent_id: string | null
  summary: string
  /** Full text of the last answer, as the owner saw it; empty before the first finished turn. */
  last_text: string
  /**
   * How the last turn ended: `ok`, `error`, `stopped` (by the owner) or `interrupted` (cut by a
   * restart of the gateway); empty before the first finished turn.
   */
  last_turn: string
  /**
   * What the agent declared about its last turn: `done`, `question` or `waiting`.
   * Empty when it declared nothing or the turn did not end normally: the outcome is unknown.
   */
  turn_status: string
  /** The question to the owner or what the session waits for, in one line. */
  turn_note: string
  /** Identifiers of the tracker tasks that hold a `waiting` status, comma-separated. */
  waiting_tasks: string
  /** The latest message of the owner in this session, so an unfinished turn still shows what was asked. */
  last_request: string
  /**
   * When the owner last wrote to the session, kept or not; 0 before the first message. A question
   * the last turn asked before it counts as answered, even while no turn has ended on it.
   */
  last_request_at: number
  /**
   * Whether the parent heard how the last turn ended: `pending` — the gateway sent it the event,
   * `accepted` — the parent finished a turn on it; empty when the last turn was not reported.
   */
  handoff: string
  /**
   * How the run of the session's tracker task was reported: `done`, `blocked` or `failed`;
   * empty while it is not. A repeating task stays open after a run, so only this tells that
   * the run of this session is over.
   */
  task_run: string
  /**
   * Whether the gateway takes up a turn a restart cut short: `due` — at its next start, `sent` —
   * it did, and the turn it started has not ended normally yet; empty otherwise. A turn it took
   * up that a restart cuts again is left to the owner.
   */
  resume: string
  /** Who caused the turn that is to be taken up: the continuation answers the same party. */
  resume_origin: string
  created_at: number
  last_activity_at: number
}

/**
 * Whether the last turn of a session asked the owner something they have not written since. A
 * message that came after the question answers it, though the turn on it may still run, wait for
 * a restart or be lost; one that came within the turn that asked does not.
 */
export const awaitsAnswer = (session: SessionRow): boolean =>
  session.turn_status === 'question' &&
  session.last_request_at <= session.last_activity_at

export interface MessageRow {
  chat_id: number
  message_id: number
  session_id: string
  role: 'user' | 'assistant'
  /** Claude message uuid of the assistant turn; the fork point for this Telegram message. */
  claude_uuid: string | null
  /** Excerpt of an assistant message, quoted back to the session when the owner reacts to it. */
  text: string | null
  created_at: number
}

/** Cached copy of a Linear issue delegated to the assistant of a realm. */
export interface TaskRow {
  /** Key of the realm whose tracker the issue comes from. */
  realm: string
  id: string
  identifier: string
  title: string
  url: string
  description: string
  state_type: string
  team_id: string
  due_date: string | null
  linear_project_id: string | null
  updated_at: string
  last_run_at: number | null
  last_outcome: string | null
  running: number
}

const MIGRATIONS: string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    project TEXT,
    chat_id INTEGER,
    thread_id INTEGER,
    claude_session_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle',
    pinned INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    effort TEXT,
    ultracode INTEGER NOT NULL DEFAULT 0,
    cwd TEXT NOT NULL,
    task_id TEXT,
    linear_session_id TEXT,
    parent_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_thread ON sessions (chat_id, thread_id);
  CREATE INDEX sessions_task ON sessions (task_id);

  CREATE TABLE messages (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    claude_uuid TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_id)
  );
  CREATE INDEX messages_session ON messages (session_id);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    state_type TEXT NOT NULL,
    team_id TEXT NOT NULL,
    due_date TEXT,
    linear_project_id TEXT,
    updated_at TEXT NOT NULL,
    last_run_at INTEGER,
    last_outcome TEXT,
    running INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE senders (
    user_id INTEGER PRIMARY KEY,
    last_alert_at INTEGER NOT NULL,
    suppressed INTEGER NOT NULL DEFAULT 0
  );
  `,
  `ALTER TABLE messages ADD COLUMN text TEXT;`,
  `
  ALTER TABLE sessions ADD COLUMN last_text TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN last_turn TEXT NOT NULL DEFAULT '';
  `,
  `ALTER TABLE sessions ADD COLUMN last_request TEXT NOT NULL DEFAULT '';`,
  `
  ALTER TABLE sessions ADD COLUMN turn_status TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN turn_note TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN waiting_tasks TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN handoff TEXT NOT NULL DEFAULT '';
  `,
  `ALTER TABLE sessions ADD COLUMN realm TEXT NOT NULL DEFAULT 'main';`,
  // Every realm may have a tracker of its own: a task is cached under the realm it came from.
  `
  CREATE TABLE tasks_by_realm (
    realm TEXT NOT NULL,
    id TEXT NOT NULL,
    identifier TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    state_type TEXT NOT NULL,
    team_id TEXT NOT NULL,
    due_date TEXT,
    linear_project_id TEXT,
    updated_at TEXT NOT NULL,
    last_run_at INTEGER,
    last_outcome TEXT,
    running INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (realm, id)
  );
  INSERT INTO tasks_by_realm SELECT 'main', * FROM tasks;
  DROP TABLE tasks;
  ALTER TABLE tasks_by_realm RENAME TO tasks;
  `,
  // Sessions of earlier runs take the last reported outcome of their task when it came after them.
  `
  ALTER TABLE sessions ADD COLUMN task_run TEXT NOT NULL DEFAULT '';
  UPDATE sessions SET task_run = COALESCE((SELECT last_outcome FROM tasks
      WHERE tasks.realm = sessions.realm AND tasks.id = sessions.task_id
        AND tasks.last_run_at >= sessions.created_at), '')
    WHERE task_id IS NOT NULL AND last_turn != '';
  `,
  // A turn a restart cut short is taken up at the next start. The version that brings this was
  // started by a restart of a gateway that did not know it: a turn cut in the last minutes is due.
  `
  ALTER TABLE sessions ADD COLUMN resume TEXT NOT NULL DEFAULT '';
  ALTER TABLE sessions ADD COLUMN resume_origin TEXT NOT NULL DEFAULT '';
  UPDATE sessions SET resume = 'due'
    WHERE status != 'deleted' AND last_turn = 'interrupted'
      AND last_activity_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 900000;
  `,
  `ALTER TABLE sessions ADD COLUMN last_request_at INTEGER NOT NULL DEFAULT 0;`,
  // The restart notice tells each realm what changed since the version it heard of last (see
  // `announcedKey`). Before, it reached the main realm alone, and not always: every realm of a
  // database from then hears of what came after fc96a30. A new database has no realm to start.
  `
  INSERT OR IGNORE INTO kv (key, value)
    SELECT 'announced:' || realm, '"fc96a30e092005a2e8f6e66dc1845440834f9256"'
    FROM sessions GROUP BY realm;
  `,
]

const SESSION_COLUMNS = new Set<keyof SessionRow>([
  'project',
  'chat_id',
  'thread_id',
  'claude_session_id',
  'title',
  'status',
  'pinned',
  'model',
  'effort',
  'ultracode',
  'cwd',
  'task_id',
  'linear_session_id',
  'parent_id',
  'summary',
  'last_text',
  'last_turn',
  'turn_status',
  'turn_note',
  'waiting_tasks',
  'last_request',
  'last_request_at',
  'handoff',
  'task_run',
  'resume',
  'resume_origin',
  'last_activity_at',
])

export interface NewSession {
  kind: SessionKind
  cwd: string
  /** The main realm when left out. */
  realm?: string
  title?: string
  project?: string | null
  chatId?: number | null
  threadId?: number | null
  pinned?: boolean
  model?: string | null
  effort?: string | null
  ultracode?: boolean
  taskId?: string | null
  linearSessionId?: string | null
  parentId?: string | null
  claudeSessionId?: string | null
}

/**
 * The sessions of `realm` in the database at `path`, read without writing: a gateway that is
 * running keeps using the same file. A database the gateway has not opened since realms came
 * holds sessions of the main realm alone.
 */
export function readSessions(path: string, realm: string): SessionRow[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as {
      name: string
    }[]
    const realms = columns.some(column => column.name === 'realm')
    if (!realms && realm !== MAIN_REALM) return []
    return db
      .prepare(
        `SELECT * FROM sessions WHERE status != 'deleted'${realms ? ' AND realm = ?' : ''} ORDER BY last_activity_at DESC`,
      )
      .all(...(realms ? [realm] : [])) as unknown as SessionRow[]
  } finally {
    db.close()
  }
}

/** All persistent gateway state. Everything here is a cache or a binding; tasks live in Linear. */
export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    )
    this.migrate()
  }

  /**
   * Records what a restart of the gateway cut short: a turn cannot survive it. Such a turn is due
   * to be taken up, unless it was itself the one taken up after the previous restart. Only the
   * gateway calls this as it starts; a command run beside a running gateway shares the file.
   */
  recoverFromRestart(): void {
    this.db.exec(
      `UPDATE sessions SET status = 'idle', last_turn = 'interrupted', turn_status = '', turn_note = '',
         waiting_tasks = '', resume = CASE resume WHEN 'sent' THEN '' ELSE 'due' END
         WHERE status = 'running';
       UPDATE tasks SET running = 0;`,
    )
  }

  /** Sessions whose turn a restart cut short and that the gateway is to take up, oldest first. */
  dueSessions(): SessionRow[] {
    return this.all<SessionRow>(
      `SELECT * FROM sessions WHERE resume = 'due' AND status != 'deleted'
       ORDER BY last_activity_at ASC, rowid ASC`,
    )
  }

  close(): void {
    this.db.close()
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number
    }
    for (const [version, migration] of MIGRATIONS.entries()) {
      if (version < row.user_version) continue
      this.db.exec('BEGIN')
      try {
        this.db.exec(migration)
        this.db.exec(`PRAGMA user_version = ${String(version + 1)}`)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the row shape of the query at the call site
  private get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  /** The row a statement has just written. */
  private written<T>(row: T | undefined): T {
    if (row === undefined) throw new Error('a row just written is missing')
    return row
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params)
  }

  // --- Sessions ---------------------------------------------------------------------------

  createSession(input: NewSession, now: number = Date.now()): SessionRow {
    const id = randomUUID()
    this.run(
      `INSERT INTO sessions (id, kind, realm, project, chat_id, thread_id, claude_session_id, title, pinned, model,
         effort, ultracode, cwd, task_id, linear_session_id, parent_id, created_at, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.kind,
      input.realm ?? MAIN_REALM,
      input.project ?? null,
      input.chatId ?? null,
      input.threadId ?? null,
      input.claudeSessionId ?? null,
      input.title ?? '',
      input.pinned ? 1 : 0,
      input.model ?? null,
      input.effort ?? null,
      input.ultracode ? 1 : 0,
      input.cwd,
      input.taskId ?? null,
      input.linearSessionId ?? null,
      input.parentId ?? null,
      now,
      now,
    )
    return this.written(this.getSession(id))
  }

  getSession(id: string): SessionRow | undefined {
    return this.get<SessionRow>(
      `SELECT * FROM sessions WHERE id = ? AND status != 'deleted'`,
      id,
    )
  }

  findSessionByThread(
    chatId: number,
    threadId: number,
  ): SessionRow | undefined {
    return this.get<SessionRow>(
      `SELECT * FROM sessions WHERE chat_id = ? AND thread_id = ? AND status != 'deleted'
       ORDER BY created_at DESC LIMIT 1`,
      chatId,
      threadId,
    )
  }

  /** The latest session of a realm that works on a task of its tracker. */
  findSessionByTask(realm: string, taskId: string): SessionRow | undefined {
    return this.get<SessionRow>(
      `SELECT * FROM sessions WHERE realm = ? AND task_id = ? AND status != 'deleted'
       ORDER BY created_at DESC LIMIT 1`,
      realm,
      taskId,
    )
  }

  /** The latest session of a realm bound to an agent session of its Linear application. */
  findSessionByLinearSession(
    realm: string,
    linearSessionId: string,
  ): SessionRow | undefined {
    return this.get<SessionRow>(
      `SELECT * FROM sessions WHERE realm = ? AND linear_session_id = ? AND status != 'deleted'
       ORDER BY created_at DESC LIMIT 1`,
      realm,
      linearSessionId,
    )
  }

  /**
   * The pinned main session of a project in a chat: the thread named after the project. Sessions
   * created within one millisecond keep the order they were inserted in.
   */
  findProjectMainSession(
    project: string,
    chatId: number,
  ): SessionRow | undefined {
    return this.get<SessionRow>(
      `SELECT * FROM sessions WHERE project = ? AND chat_id = ? AND pinned = 1 AND status != 'deleted'
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      project,
      chatId,
    )
  }

  /** Open sessions, most recently active first: of one realm, or of all when none is named. */
  listSessions(realm?: string): SessionRow[] {
    return this.all<SessionRow>(
      `SELECT * FROM sessions WHERE status != 'deleted' AND (?1 IS NULL OR realm = ?1)
       ORDER BY last_activity_at DESC`,
      realm ?? null,
    )
  }

  /** Sessions that were idle since before `cutoff` and are not exempt from the time-to-live. */
  expiredSessions(cutoff: number): SessionRow[] {
    return this.all<SessionRow>(
      `SELECT * FROM sessions WHERE status = 'idle' AND pinned = 0 AND last_activity_at < ?`,
      cutoff,
    )
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    // A field passed as `undefined` is left as it is, like a field that was not passed.
    const entries = (
      Object.entries(patch) as [string, SQLInputValue | undefined][]
    ).filter(
      ([column, value]) =>
        SESSION_COLUMNS.has(column as keyof SessionRow) && value !== undefined,
    )
    if (entries.length === 0) return
    const assignments = entries.map(([column]) => `${column} = ?`).join(', ')
    this.run(
      `UPDATE sessions SET ${assignments} WHERE id = ?`,
      ...entries.map(([, value]) => value as SQLInputValue),
      id,
    )
  }

  /** Marks a session deleted and forgets its message bindings. The row stays for the audit trail. */
  deleteSession(id: string): void {
    this.run(`UPDATE sessions SET status = 'deleted' WHERE id = ?`, id)
    this.run(`DELETE FROM messages WHERE session_id = ?`, id)
  }

  /** Takes a session out of its chat: it keeps its history and loses its thread and message bindings. */
  detachSession(id: string): void {
    this.run(
      `UPDATE sessions SET chat_id = NULL, thread_id = NULL WHERE id = ?`,
      id,
    )
    this.run(`DELETE FROM messages WHERE session_id = ?`, id)
  }

  /** Points the sessions of a project of one realm at its new slug and folder. */
  renameProject(
    realm: string,
    oldSlug: string,
    newSlug: string,
    newCwd: string,
  ): void {
    // The Claude transcript is stored under the old directory name, so the session cannot be resumed.
    this.run(
      `UPDATE sessions SET project = ?, cwd = ?, claude_session_id = NULL
       WHERE realm = ? AND project = ? AND status != 'deleted'`,
      newSlug,
      newCwd,
      realm,
      oldSlug,
    )
  }

  // --- Telegram message bindings ----------------------------------------------------------

  bindMessage(
    row: Omit<MessageRow, 'created_at' | 'text'> & { text?: string | null },
    now: number = Date.now(),
  ): void {
    this.run(
      `INSERT OR REPLACE INTO messages (chat_id, message_id, session_id, role, claude_uuid, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.chat_id,
      row.message_id,
      row.session_id,
      row.role,
      row.claude_uuid,
      row.text ?? null,
      now,
    )
  }

  findMessage(chatId: number, messageId: number): MessageRow | undefined {
    return this.get<MessageRow>(
      `SELECT * FROM messages WHERE chat_id = ? AND message_id = ?`,
      chatId,
      messageId,
    )
  }

  // --- Task cache -------------------------------------------------------------------------

  /** Stores the current state of an issue of a realm's tracker and returns its row, run history included. */
  upsertTask(
    task: Omit<TaskRow, 'last_run_at' | 'last_outcome' | 'running'>,
  ): TaskRow {
    this.run(
      `INSERT INTO tasks (realm, id, identifier, title, url, description, state_type, team_id, due_date,
         linear_project_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (realm, id) DO UPDATE SET identifier = excluded.identifier, title = excluded.title,
         url = excluded.url, description = excluded.description, state_type = excluded.state_type,
         team_id = excluded.team_id, due_date = excluded.due_date,
         linear_project_id = excluded.linear_project_id, updated_at = excluded.updated_at`,
      task.realm,
      task.id,
      task.identifier,
      task.title,
      task.url,
      task.description,
      task.state_type,
      task.team_id,
      task.due_date,
      task.linear_project_id,
      task.updated_at,
    )
    return this.written(this.getTask(task.realm, task.id))
  }

  getTask(realm: string, id: string): TaskRow | undefined {
    return this.get<TaskRow>(
      `SELECT * FROM tasks WHERE realm = ? AND id = ?`,
      realm,
      id,
    )
  }

  /** The cached tasks of a realm, the ones due soonest first. */
  listTasks(realm: string): TaskRow[] {
    return this.all<TaskRow>(
      `SELECT * FROM tasks WHERE realm = ? ORDER BY due_date IS NULL, due_date, identifier`,
      realm,
    )
  }

  /** Drops cached tasks of a realm that are no longer delegated to its assistant or are closed. */
  retainTasks(realm: string, ids: string[]): void {
    const marks = ids.map(() => '?').join(', ')
    this.run(
      `DELETE FROM tasks WHERE realm = ? AND running = 0${ids.length > 0 ? ` AND id NOT IN (${marks})` : ''}`,
      realm,
      ...ids,
    )
  }

  markTaskRunning(realm: string, id: string, running: boolean): void {
    this.run(
      `UPDATE tasks SET running = ? WHERE realm = ? AND id = ?`,
      running ? 1 : 0,
      realm,
      id,
    )
  }

  markTaskRun(
    realm: string,
    id: string,
    outcome: string,
    now: number = Date.now(),
  ): void {
    this.run(
      `UPDATE tasks SET running = 0, last_run_at = ?, last_outcome = ? WHERE realm = ? AND id = ?`,
      now,
      outcome,
      realm,
      id,
    )
  }

  /**
   * Forgets the task cache of every realm but the given ones: of a realm whose file is gone.
   * Its number may go to someone else later, who must not find its tasks.
   */
  forgetTasksExcept(realms: readonly string[]): void {
    const marks = realms.map(() => '?').join(', ')
    this.run(
      `DELETE FROM tasks${realms.length > 0 ? ` WHERE realm NOT IN (${marks})` : ''}`,
      ...realms,
    )
  }

  // --- Key-value --------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the shape the caller stored under the key
  kvGet<T>(key: string): T | undefined {
    const row = this.get<{ value: string }>(
      `SELECT value FROM kv WHERE key = ?`,
      key,
    )
    return row ? (JSON.parse(row.value) as T) : undefined
  }

  kvSet(key: string, value: unknown): void {
    this.run(
      `INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      JSON.stringify(value),
    )
  }

  kvDelete(key: string): void {
    this.run(`DELETE FROM kv WHERE key = ?`, key)
  }

  /** The keys that start with `prefix`. */
  kvKeys(prefix: string): string[] {
    return this.all<{ key: string }>(
      `SELECT key FROM kv WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key`,
      prefix,
    ).map(row => row.key)
  }

  // --- Unknown senders --------------------------------------------------------------------

  /**
   * Rate-limits alerts about one unknown sender. Returns how many of their messages were
   * swallowed since the previous alert when an alert is due, or `undefined` to stay silent.
   */
  noteUnknownSender(
    userId: number,
    quietMs: number,
    now: number = Date.now(),
  ): number | undefined {
    const row = this.get<{ last_alert_at: number; suppressed: number }>(
      `SELECT last_alert_at, suppressed FROM senders WHERE user_id = ?`,
      userId,
    )
    if (row && now - row.last_alert_at < quietMs) {
      this.run(
        `UPDATE senders SET suppressed = suppressed + 1 WHERE user_id = ?`,
        userId,
      )
      return undefined
    }
    this.run(
      `INSERT INTO senders (user_id, last_alert_at, suppressed) VALUES (?, ?, 0)
       ON CONFLICT (user_id) DO UPDATE SET last_alert_at = excluded.last_alert_at, suppressed = 0`,
      userId,
      now,
    )
    return row?.suppressed ?? 0
  }
}
