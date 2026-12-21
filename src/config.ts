import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

import { z } from 'zod'

import type { VaultAccount } from './browser/vault.ts'
import { closedReal, inboxRoot, within } from './files.ts'

/** Repository root: the directory that contains `src/`. */
export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORTS)[number]

const percent = (fallback: number) =>
  z.coerce.number().min(1).max(100).default(fallback)
const positiveInt = (fallback: number) =>
  z.coerce.number().int().min(1).default(fallback)

const EnvSchema = z.object({
  ASSISTANT_NAME: z.string().min(1),
  ASSISTANT_ALIASES: z.string().default(''),
  ASSISTANT_LANGUAGE: z.string().default('ru'),
  OWNER_TIMEZONE: z.string().default('UTC'),

  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().min(1),

  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1),
  CLAUDE_EXECUTABLE: z.string().optional(),

  ASSISTANT_MODEL: z.string().default('opus'),
  ASSISTANT_EFFORT: z.enum(EFFORTS).default('medium'),
  MODEL_USAGE_PROMPT: z.string().optional(),
  ADVISOR_MODEL: z.string().default('fable'),
  ADVISOR_EFFORT: z.enum(EFFORTS).default('high'),
  EXECUTOR_MODEL: z.string().default('sonnet'),
  EXECUTOR_EFFORT: z.enum(EFFORTS).default('high'),

  DATA_DIR: z.string().default('.data'),
  HOME_DIR: z.string().optional(),
  HOME_REPO: z.string().optional(),
  WORKSPACE_DIR: z.string().optional(),
  INBOX_DIR: z.string().optional(),
  REALMS_DIR: z.string().optional(),
  JOURNAL_TAIL_LINES: positiveInt(60),

  EXECUTOR_USER: z.string().optional(),
  EXECUTOR_CONFIG_DIR: z.string().optional(),
  EXECUTOR_MAX_PARALLEL: positiveInt(2),
  SANDBOX: z.enum(['on', 'off']).default('on'),
  SANDBOX_EXTRA_DOMAINS: z.string().default(''),

  SESSION_TTL_DAYS: positiveInt(7),
  SESSION_KEEPALIVE_SECONDS: z.coerce.number().int().min(0).default(120),
  SESSION_DRAIN_SECONDS: z.coerce.number().int().min(0).default(600),

  BACKGROUND_MAX_PARALLEL: positiveInt(2),
  BACKGROUND_BUSY_TURNS: positiveInt(2),
  BACKGROUND_MAX_TOTAL_TURNS: positiveInt(4),
  LIMIT_BACKGROUND_PAUSE_PERCENT: percent(85),
  LIMIT_BACKGROUND_SINGLE_PERCENT: percent(60),
  LIMIT_IDLE_CEILING_PERCENT: percent(95),
  LIMIT_IDLE_PACE_MARGIN_PERCENT: z.coerce.number().min(0).max(100).default(10),
  LIMIT_IDLE_FINAL_HOURS: z.coerce.number().min(0).max(168).default(24),

  LINEAR_CLIENT_ID: z.string().optional(),
  LINEAR_CLIENT_SECRET: z.string().optional(),
  LINEAR_WEBHOOK_SECRET: z.string().optional(),
  LINEAR_AUTH: z.enum(['oauth', 'client_credentials']).default('oauth'),
  LINEAR_TEAM_KEY: z.string().optional(),
  LINEAR_POLL_MINUTES: positiveInt(5),

  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  PUBLIC_URL: z.string().optional(),

  GITHUB_TOKEN: z.string().optional(),
  GIT_USER_NAME: z.string().optional(),
  GIT_USER_EMAIL: z.string().optional(),
  ICLOUD_USERNAME: z.string().optional(),
  ICLOUD_APP_PASSWORD: z.string().optional(),
  ICLOUD_MAIL_USERNAME: z.string().optional(),
  ICLOUD_CALENDAR_SUBSCRIPTIONS: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().optional(),

  APPLE_MUSIC_TEAM_ID: z.string().optional(),
  APPLE_MUSIC_KEY_ID: z.string().optional(),
  APPLE_MUSIC_KEY_FILE: z.string().optional(),

  BROWSERS: z.enum(['on', 'off']).default('on'),
  BROWSER_IDLE_MINUTES: positiveInt(10),
  BW_CLIENTID: z.string().optional(),
  BW_CLIENTSECRET: z.string().optional(),
  BW_PASSWORD: z.string().optional(),
  BW_SERVER: z.string().optional(),
})

/** Every environment variable the gateway understands. */
export const ENV_KEYS: readonly string[] = Object.keys(EnvSchema.shape)

/** Key of the realm that `.env` describes. */
export const MAIN_REALM = 'main'

/**
 * What a realm file (`.env.<number>`) may set: the accounts of the realm and what is its own.
 * Everything else describes the instance and is set in `.env`.
 */
export const REALM_KEYS: readonly string[] = [
  'TELEGRAM_ALLOWED_USER_IDS',
  'OWNER_TIMEZONE',
  'MODEL_USAGE_PROMPT',
  'HOME_REPO',
  'GITHUB_TOKEN',
  'GIT_USER_NAME',
  'GIT_USER_EMAIL',
  'ICLOUD_USERNAME',
  'ICLOUD_APP_PASSWORD',
  'ICLOUD_MAIL_USERNAME',
  'ICLOUD_CALENDAR_SUBSCRIPTIONS',
  'CLOUDFLARE_API_TOKEN',
  'LINEAR_CLIENT_ID',
  'LINEAR_CLIENT_SECRET',
  'LINEAR_WEBHOOK_SECRET',
  'LINEAR_AUTH',
  'LINEAR_TEAM_KEY',
  'LINEAR_POLL_MINUTES',
  'BW_CLIENTID',
  'BW_CLIENTSECRET',
  'BW_PASSWORD',
  'BW_SERVER',
]

/**
 * Of those, what a realm takes from `.env` when its own file leaves it out. Accounts, tools,
 * the task tracker and the commit author are never taken over: a realm that names no mailbox
 * must not get the mailbox of another one, nor its tasks.
 */
const REALM_INHERITED = new Set(['OWNER_TIMEZONE'])

/** Set in `.env` for the main realm only: the folders of another realm follow from its number. */
const MAIN_ONLY = new Set([
  'HOME_DIR',
  'WORKSPACE_DIR',
  'INBOX_DIR',
  'EXECUTOR_CONFIG_DIR',
])

/**
 * The configuration of one realm, including the shared instance settings and the realm's own
 * accounts, tools, folders and model usage prompt.
 */
export interface Config {
  rootDir: string
  /** The realm this configuration describes: `main` for `.env`, the number for `.env.<number>`. */
  realm: string
  assistant: {
    name: string
    aliases: string[]
    language: string
    model: string
    effort: Effort
    modelUsagePrompt?: string
  }
  owner: { timezone: string }
  telegram: { token: string; allowedUserIds: number[]; primaryUserId: number }
  claude: { oauthToken: string; executable?: string }
  models: {
    advisor: string
    advisorEffort: Effort
    executor: string
    executorEffort: Effort
  }
  paths: {
    data: string
    state: string
    home: string
    workspace: string
    inbox: string
    assistantConfig: string
    executorConfig: string
    /** Files and folders with the gateway's secrets: no agent reads them. */
    secrets: string[]
    /** What belongs to the other realms: the agents of this realm read none of it. */
    foreign: string[]
    /**
     * The code of the instance, which no agent changes: its plugins give every agent hooks,
     * skills and subagents, and the gateway runs the rest.
     */
    code: string[]
    /**
     * Where Claude Code keeps the temporary files of the sessions of this realm, by profile.
     * Set when the instance has several realms; a single realm uses Claude Code's own folder.
     */
    temp?: { assistant: string; executor: string }
  }
  home: { repo?: string; journalTailLines: number }
  executor: {
    user?: string
    sandbox: boolean
    extraDomains: string[]
    maxParallel: number
    /** Author of the commits executors make; unset means git's own configuration decides. */
    gitName?: string
    gitEmail?: string
  }
  sessions: {
    ttlDays: number
    keepAliveSeconds: number
    /** How long a stopping gateway waits for the running turns to end before it cuts them. */
    drainSeconds: number
  }
  /** How many tracker tasks of all realms work at once, see `backgroundSlots`. */
  background: {
    /** Background turns at work at once when nothing else holds them back. */
    maxParallel: number
    /** With this many other turns at work, one background turn at a time. */
    busyTurns: number
    /** No background task starts while this many turns of every kind are at work. */
    maxTotalTurns: number
    /** With the 5-hour window used this much, one background turn at a time. */
    singlePercent: number
  }
  limits: {
    backgroundPausePercent: number
    idleCeilingPercent: number
    idlePaceMarginPercent: number
    idleFinalHours: number
  }
  linear?: {
    clientId: string
    clientSecret: string
    webhookSecret?: string
    auth: 'oauth' | 'client_credentials'
    teamKey?: string
    pollMinutes: number
  }
  http: {
    port: number
    /** Address the gateway is reached at from outside: `PUBLIC_URL`, or localhost without it. */
    baseUrl: string
  }
  connectors: {
    githubToken?: string
    icloud?: {
      username: string
      appPassword: string
      /** IMAP login when the Apple ID is not the iCloud mail address. */
      mailUsername?: string
    }
    /** Feed addresses of subscribed calendars that iCloud does not give over CalDAV. */
    calendarSubscriptions: string[]
    cloudflareToken?: string
    /** The owner's password vault in Bitwarden: the Chromium of the assistant types from it. */
    bitwarden?: VaultAccount
  }
  /** The browser tools of every session (see `src/browser/servers.ts`). */
  browsers: {
    enabled: boolean
    /** Chromium closes after this many minutes without a tool call. */
    idleMinutes: number
  }
  /**
   * The MusicKit key of the instance, set in `.env` only. The gateway signs developer tokens
   * with it for every realm; the key file is one of the secrets no agent reads.
   */
  appleMusic?: { teamId: string; keyId: string; keyFile: string }
}

export class ConfigError extends Error {}

/** Variables without which the gateway cannot start. Their absence is reported in one message. */
const REQUIRED = [
  'ASSISTANT_NAME',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_ALLOWED_USER_IDS',
  'CLAUDE_CODE_OAUTH_TOKEN',
]

/** The key files a configuration names: secrets of the gateway, like `.env` itself. */
const keyFiles = (key: Config['appleMusic']): string[] =>
  key ? [key.keyFile] : []

const list = (value: string): string[] =>
  value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format()
    return true
  } catch {
    return false
  }
}

type Env = Record<string, string | undefined>

/** The variables that are set: an empty value counts as unset. */
const presentIn = (env: Env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && entry[1].trim() !== '',
    ),
  )

/**
 * Builds the typed configuration of the main realm from environment variables. `source` names
 * the file in error messages.
 */
export function parseConfig(
  env: Env,
  rootDir: string = ROOT_DIR,
  source = '.env',
): Config {
  const present = presentIn(env)
  const missing = REQUIRED.filter(name => !(name in present))
  if (missing.length > 0) {
    throw new ConfigError(
      `Required variables are missing in ${source}: ${missing.join(', ')}`,
    )
  }
  const parsed = EnvSchema.safeParse(present)
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      issue => `${issue.path.join('.')}: ${issue.message}`,
    )
    throw new ConfigError(`Invalid ${source}:\n  ${problems.join('\n  ')}`)
  }
  const e = parsed.data
  const problems: string[] = []

  const allowedUserIds = list(e.TELEGRAM_ALLOWED_USER_IDS).map(Number)
  // An empty list leaves the primary id as NaN, which the check below rejects.
  const [primaryUserId = Number.NaN] = allowedUserIds
  if (
    [primaryUserId, ...allowedUserIds].some(
      id => !Number.isSafeInteger(id) || id <= 0,
    )
  ) {
    problems.push(
      'TELEGRAM_ALLOWED_USER_IDS: expected numeric Telegram account ids separated by commas',
    )
  }
  if (!isValidTimezone(e.OWNER_TIMEZONE)) {
    problems.push(`OWNER_TIMEZONE: unknown time zone "${e.OWNER_TIMEZONE}"`)
  }
  if (Boolean(e.LINEAR_CLIENT_ID) !== Boolean(e.LINEAR_CLIENT_SECRET)) {
    problems.push('LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET are set together')
  }
  if (Boolean(e.ICLOUD_USERNAME) !== Boolean(e.ICLOUD_APP_PASSWORD)) {
    problems.push('ICLOUD_USERNAME and ICLOUD_APP_PASSWORD are set together')
  }
  const subscriptions = (e.ICLOUD_CALENDAR_SUBSCRIPTIONS ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
  for (const [index, address] of subscriptions.entries()) {
    // The address itself is not repeated: a private feed carries its token in it.
    if (!/^(webcals?|https?):\/\/[^/\s]+/i.test(address)) {
      problems.push(
        `ICLOUD_CALENDAR_SUBSCRIPTIONS: address ${String(index + 1)} is not a webcal:// or https:// address`,
      )
    }
  }
  const appleMusic = [
    e.APPLE_MUSIC_TEAM_ID,
    e.APPLE_MUSIC_KEY_ID,
    e.APPLE_MUSIC_KEY_FILE,
  ]
  if (appleMusic.some(Boolean) && !appleMusic.every(Boolean)) {
    problems.push(
      'APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID and APPLE_MUSIC_KEY_FILE are set together',
    )
  }
  const vault = [e.BW_CLIENTID, e.BW_CLIENTSECRET, e.BW_PASSWORD]
  if (vault.some(Boolean) && !vault.every(Boolean)) {
    problems.push(
      'BW_CLIENTID, BW_CLIENTSECRET and BW_PASSWORD are set together',
    )
  }
  if (e.BW_SERVER && !/^https:\/\/[^/\s]+/i.test(e.BW_SERVER)) {
    problems.push('BW_SERVER: expected an https:// address')
  }
  if (problems.length > 0) {
    throw new ConfigError(`Invalid ${source}:\n  ${problems.join('\n  ')}`)
  }

  // Paths are compared as text in many places, so each is spelled one way: no `.`, `..`, doubled or trailing slash.
  const abs = (path: string) => resolve(rootDir, path)
  const data = abs(e.DATA_DIR)
  const state = resolve(data, 'state')
  const musicKey =
    e.APPLE_MUSIC_TEAM_ID && e.APPLE_MUSIC_KEY_ID && e.APPLE_MUSIC_KEY_FILE
      ? {
          teamId: e.APPLE_MUSIC_TEAM_ID,
          keyId: e.APPLE_MUSIC_KEY_ID,
          keyFile: abs(e.APPLE_MUSIC_KEY_FILE),
        }
      : undefined
  const workspace = e.WORKSPACE_DIR
    ? abs(e.WORKSPACE_DIR)
    : resolve(data, 'workspace')
  const home = e.HOME_DIR ? abs(e.HOME_DIR) : resolve(data, 'home')
  const inbox = e.INBOX_DIR ? abs(e.INBOX_DIR) : resolve(workspace, 'inbox')
  // The gateway writes attachments and mail into the inbox through its links. A link named as
  // the inbox leads wherever its target is moved to, and the target may lie where agents write.
  if (
    e.INBOX_DIR &&
    lstatSync(inbox, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new ConfigError(
      `Invalid ${source}: INBOX_DIR is a symbolic link, name the folder it leads to`,
    )
  }
  // The gateway checks what it writes there against the folder that holds the inbox.
  if (inboxRoot({ inbox, workspace, home }) === undefined) {
    throw new ConfigError(
      `Invalid ${source}: INBOX_DIR lies neither in the workspace nor in the home folder`,
    )
  }

  return {
    rootDir,
    realm: MAIN_REALM,
    assistant: {
      name: e.ASSISTANT_NAME,
      aliases: list(e.ASSISTANT_ALIASES),
      language: e.ASSISTANT_LANGUAGE,
      model: e.ASSISTANT_MODEL,
      effort: e.ASSISTANT_EFFORT,
      modelUsagePrompt: e.MODEL_USAGE_PROMPT,
    },
    owner: { timezone: e.OWNER_TIMEZONE },
    telegram: {
      token: e.TELEGRAM_BOT_TOKEN,
      allowedUserIds,
      primaryUserId,
    },
    claude: {
      oauthToken: e.CLAUDE_CODE_OAUTH_TOKEN,
      executable: e.CLAUDE_EXECUTABLE,
    },
    models: {
      advisor: e.ADVISOR_MODEL,
      advisorEffort: e.ADVISOR_EFFORT,
      executor: e.EXECUTOR_MODEL,
      executorEffort: e.EXECUTOR_EFFORT,
    },
    paths: {
      data,
      state,
      home,
      workspace,
      inbox,
      assistantConfig: resolve(data, 'claude-assistant'),
      executorConfig: e.EXECUTOR_CONFIG_DIR
        ? abs(e.EXECUTOR_CONFIG_DIR)
        : resolve(data, 'claude-executor'),
      secrets: [join(rootDir, '.env'), state, ...keyFiles(musicKey)],
      foreign: [],
      code: [],
    },
    home: { repo: e.HOME_REPO, journalTailLines: e.JOURNAL_TAIL_LINES },
    executor: {
      user: e.EXECUTOR_USER,
      sandbox: e.SANDBOX === 'on',
      extraDomains: list(e.SANDBOX_EXTRA_DOMAINS),
      maxParallel: e.EXECUTOR_MAX_PARALLEL,
      gitName: e.GIT_USER_NAME,
      gitEmail: e.GIT_USER_EMAIL,
    },
    sessions: {
      ttlDays: e.SESSION_TTL_DAYS,
      keepAliveSeconds: e.SESSION_KEEPALIVE_SECONDS,
      drainSeconds: e.SESSION_DRAIN_SECONDS,
    },
    background: {
      maxParallel: e.BACKGROUND_MAX_PARALLEL,
      busyTurns: e.BACKGROUND_BUSY_TURNS,
      maxTotalTurns: e.BACKGROUND_MAX_TOTAL_TURNS,
      singlePercent: e.LIMIT_BACKGROUND_SINGLE_PERCENT,
    },
    limits: {
      backgroundPausePercent: e.LIMIT_BACKGROUND_PAUSE_PERCENT,
      idleCeilingPercent: e.LIMIT_IDLE_CEILING_PERCENT,
      idlePaceMarginPercent: e.LIMIT_IDLE_PACE_MARGIN_PERCENT,
      idleFinalHours: e.LIMIT_IDLE_FINAL_HOURS,
    },
    linear:
      e.LINEAR_CLIENT_ID && e.LINEAR_CLIENT_SECRET
        ? {
            clientId: e.LINEAR_CLIENT_ID,
            clientSecret: e.LINEAR_CLIENT_SECRET,
            webhookSecret: e.LINEAR_WEBHOOK_SECRET,
            auth: e.LINEAR_AUTH,
            teamKey: e.LINEAR_TEAM_KEY,
            pollMinutes: e.LINEAR_POLL_MINUTES,
          }
        : undefined,
    http: {
      port: e.HTTP_PORT,
      baseUrl:
        e.PUBLIC_URL?.replace(/\/+$/, '') ??
        `http://localhost:${String(e.HTTP_PORT)}`,
    },
    connectors: {
      githubToken: e.GITHUB_TOKEN,
      icloud:
        e.ICLOUD_USERNAME && e.ICLOUD_APP_PASSWORD
          ? {
              username: e.ICLOUD_USERNAME,
              appPassword: e.ICLOUD_APP_PASSWORD,
              mailUsername: e.ICLOUD_MAIL_USERNAME,
            }
          : undefined,
      calendarSubscriptions: subscriptions,
      cloudflareToken: e.CLOUDFLARE_API_TOKEN,
      bitwarden:
        e.BW_CLIENTID && e.BW_CLIENTSECRET && e.BW_PASSWORD
          ? {
              clientId: e.BW_CLIENTID,
              clientSecret: e.BW_CLIENTSECRET,
              password: e.BW_PASSWORD,
              ...(e.BW_SERVER ? { server: e.BW_SERVER } : {}),
            }
          : undefined,
    },
    browsers: {
      enabled: e.BROWSERS === 'on',
      idleMinutes: e.BROWSER_IDLE_MINUTES,
    },
    appleMusic: musicKey,
  }
}

/** A realm file as it was read: `.env.<key>` and the variables it sets. */
export interface RealmFile {
  /** The number after `.env.`: it names the realm in the state and in the paths of its folders. */
  key: string
  path: string
  env: Env
}

/** The paths that are not inside another path of the list. */
const outermost = (paths: string[]): string[] =>
  [...new Set(paths)].filter(
    path => !paths.some(other => other !== path && within(path, other)),
  )

/**
 * By default Claude Code keeps the temporary files of every session of a unix user in one folder,
 * `/tmp/claude-<uid>`: documents it unpacks, output of background commands, whatever an agent
 * saves to `$TMPDIR`. Realms get a folder each. It lies right in the temporary folder of the
 * system because Claude Code gives the path to shell commands only while it is short, and goes
 * back to the shared folder without a word when it is not.
 */
const TEMP_ROOT = realpathSync('/tmp')

/** A realm file is named after the main one, with a number: `.env.2` next to `.env`. */
const REALM_NUMBER = /^[1-9]\d{0,2}$/

/** The temporary folders of a realm, by profile. */
const tempOf = (realm: string): { assistant: string; executor: string } => ({
  assistant: join(TEMP_ROOT, `assistant-${realm}`),
  executor: join(TEMP_ROOT, `executor-${realm}`),
})

/** Names in a folder; a folder that is not there yet has none. */
const entries = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir) : []

/**
 * The entries of the instance folder that hold no folder of a realm: a data folder kept inside
 * the instance folder stays open to its agents, everything else there is code.
 */
const instanceCode = (
  rootDir: string,
  data: readonly string[],
  secrets: readonly string[],
): string[] =>
  entries(rootDir)
    .map(name => join(rootDir, name))
    .filter(
      path =>
        !secrets.includes(path) && !data.some(folder => within(folder, path)),
    )

/** A path with its links followed as far as the gateway sees, or as written when it cannot be followed. */
function followed(path: string): string {
  try {
    return closedReal(path)
  } catch {
    return path
  }
}

/**
 * Checks that no folder an agent writes holds the instance, links followed: its agents would
 * change the code that every realm runs, and add realm files next to `.env`.
 */
function checkApart(config: Config): void {
  const instance = followed(config.rootDir)
  const holder = ownFolders(config).find(folder =>
    within(instance, followed(folder)),
  )
  if (holder) {
    throw new ConfigError(
      `Invalid .env: ${holder} of the realm "${config.realm}" holds the folder of the instance ${config.rootDir}. ` +
        'Folders the agents write (WORKSPACE_DIR, HOME_DIR, INBOX_DIR, EXECUTOR_CONFIG_DIR) must lie outside it',
    )
  }
}

/**
 * Names the system itself keeps in a folder: the root of a file system has `lost+found`, and the
 * Finder of macOS leaves `.DS_Store` in a folder it shows.
 */
const SYSTEM_ENTRIES = new Set(['lost+found', '.DS_Store'])

/** The folders a realm keeps its own data in. */
const ownFolders = (config: Config): string[] =>
  outermost([
    config.paths.home,
    config.paths.assistantConfig,
    config.paths.workspace,
    config.paths.inbox,
    config.paths.executorConfig,
    ...Object.values(config.paths.temp ?? {}),
  ])

function parseRealm(
  main: Config,
  env: Env,
  file: RealmFile,
  shared: string,
): Config {
  const source = basename(file.path)
  const present = presentIn(file.env)
  const misplaced = Object.keys(present).filter(
    name => !REALM_KEYS.includes(name),
  )
  if (misplaced.length > 0) {
    throw new ConfigError(
      `Invalid ${source}: ${misplaced.join(', ')} cannot differ between realms and is set in .env. ` +
        `A realm file takes: ${REALM_KEYS.join(', ')}`,
    )
  }
  const inherited = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !MAIN_ONLY.has(name) &&
        (!REALM_KEYS.includes(name) || REALM_INHERITED.has(name)),
    ),
  )
  if (!('TELEGRAM_ALLOWED_USER_IDS' in present)) {
    throw new ConfigError(
      `Required variables are missing in ${source}: TELEGRAM_ALLOWED_USER_IDS`,
    )
  }
  const config = parseConfig({ ...inherited, ...present }, main.rootDir, source)
  const own = resolve(main.paths.data, 'realms', file.key)
  const workspace = resolve(shared, file.key, 'workspace')
  return {
    ...config,
    realm: file.key,
    paths: {
      ...config.paths,
      home: resolve(own, 'home'),
      assistantConfig: resolve(own, 'claude-assistant'),
      workspace,
      inbox: resolve(workspace, 'inbox'),
      executorConfig: resolve(shared, file.key, 'claude-executor'),
    },
  }
}

/**
 * Builds the configuration of every realm: the main one from `env`, one more from each realm
 * file. The main realm comes first. `stray` lists the files next to `.env` that look like realm
 * files and are not realm files: they may hold tokens, and closing them to the agents would
 * hand their names to the model, so the gateway does not start beside them. With no realm
 * files and no folders of a removed realm the result is what `parseConfig` gives.
 */
export function parseConfigs(
  env: Env,
  files: RealmFile[],
  rootDir: string = ROOT_DIR,
  stray: readonly string[] = [],
  envFile: string = join(rootDir, '.env'),
): [Config, ...Config[]] {
  if (stray.length > 0) {
    throw new ConfigError(
      `Files next to .env that carry its name and are not realm files: ${stray.map(path => basename(path)).join(', ')}. ` +
        'A realm file is named .env.<number> from 1 to 999; copies of .env hold its secrets: rename them or move them out of the folder',
    )
  }
  const main = parseConfig(env, rootDir)
  main.paths.secrets = [envFile, main.paths.state, ...keyFiles(main.appleMusic)]

  const { data } = main.paths
  const realmsDir = presentIn(env).REALMS_DIR
  // What the gateway alone reads of a realm, and what the executor user shares with it.
  const kept = resolve(data, 'realms')
  const shared = realmsDir ? resolve(rootDir, realmsDir) : kept
  // A realm that lost its file keeps its folders until the administrator removes them: the
  // realms found on the disk are closed just as the realms that have a file. A folder under any
  // other name (`2.old`, kept aside) may hold a realm's notes and projects as well, and closing
  // it would hand its name to the model with the rules: the gateway does not start beside it.
  const found = [...new Set([...entries(kept), ...entries(shared)])].filter(
    name => !SYSTEM_ENTRIES.has(name),
  )
  const odd = found.filter(name => !REALM_NUMBER.test(name))
  if (odd.length > 0) {
    throw new ConfigError(
      `Entries in ${[...new Set([kept, shared])].join(' and ')} that are not realm numbers: ${odd.join(', ')}. ` +
        'Only the folders of realms lie there. Keep the rest where neither unix user reads, for example as an archive in /root, and remove it from both folders',
    )
  }
  checkApart(main)
  if (files.length === 0 && found.length === 0) {
    main.paths.code = instanceCode(
      rootDir,
      [main.paths.data, ...ownFolders(main)],
      main.paths.secrets,
    )
    return [main]
  }

  if (files.length > 0 && main.executor.user && !realmsDir) {
    throw new ConfigError(
      'Invalid .env: REALMS_DIR is not set. With EXECUTOR_USER the folders of the additional realms ' +
        'lie where both unix users reach them, see the section on realms in README.md',
    )
  }
  if (!main.executor.sandbox) {
    throw new ConfigError(
      'Invalid .env: SANDBOX=off. The realms share two unix users, and only the sandbox keeps ' +
        'the agents of one realm out of the folders of another. The folders of a removed realm ' +
        'count too: delete them, see the section on realms in README.md',
    )
  }
  const realms = files.map(file => parseRealm(main, env, file, shared))
  const all: [Config, ...Config[]] = [main, ...realms]

  const owners = new Map<number, string>()
  for (const config of all) {
    for (const id of config.telegram.allowedUserIds) {
      const other = owners.get(id)
      if (other !== undefined) {
        throw new ConfigError(
          `Telegram account ${String(id)} is listed for the realms "${other}" and "${config.realm}": an account belongs to one realm`,
        )
      }
      owners.set(id, config.realm)
    }
  }

  const secrets = [
    envFile,
    ...files.map(file => file.path),
    main.paths.state,
    ...keyFiles(main.appleMusic),
  ]
  if (realms.length > 0)
    for (const config of all) config.paths.temp = tempOf(config.realm)
  for (const config of realms) checkApart(config)
  const code = instanceCode(
    rootDir,
    [main.paths.data, kept, shared, ...all.flatMap(ownFolders)],
    secrets,
  )
  const others = [
    ...new Set([...realms.map(realm => realm.realm), ...found]),
  ].map(key => ({
    key,
    folders: [resolve(kept, key), resolve(shared, key)],
    temp: Object.values(tempOf(key)),
  }))
  for (const config of all) {
    const foreign = others.filter(other => other.key !== config.realm)
    config.paths.secrets = secrets
    config.paths.code = code
    config.paths.foreign = outermost(
      config === main
        ? [kept, shared, ...foreign.flatMap(other => other.temp)]
        : [
            ...ownFolders(main),
            ...foreign.flatMap(other => other.folders),
            ...foreign.flatMap(other => other.temp),
          ],
    )
    for (const own of ownFolders(config)) {
      const clash = config.paths.foreign.find(
        other => within(own, other) || within(other, own),
      )
      if (clash) {
        throw new ConfigError(
          `Invalid .env: ${own} of the realm "${config.realm}" and ${clash} of another realm lie one inside the other. ` +
            'Set REALMS_DIR, WORKSPACE_DIR and HOME_DIR apart',
        )
      }
    }
  }
  return all
}

/**
 * Names in the folder of `envFile` that carry its name, split into realm files and the rest.
 * The rest are copies an editor or a person left (`.env~`, `#.env#`, `.env.2.bak`), and a copy
 * holds the secrets of the file it was made from.
 */
function siblings(envFile: string): { realms: string[]; other: string[] } {
  const dir = dirname(envFile)
  const base = basename(envFile)
  const prefix = `${base}.`
  const names = existsSync(dir)
    ? readdirSync(dir).filter(name => name !== base && name.includes(base))
    : []
  const isRealm = (name: string) =>
    name.startsWith(prefix) && REALM_NUMBER.test(name.slice(prefix.length))
  return {
    realms: names.filter(isRealm),
    other: names.filter(name => !isRealm(name) && name !== `${base}.example`),
  }
}

/** Reads the realm files next to the main file, in the order of their numbers. */
export function readRealmFiles(envFile: string): RealmFile[] {
  const dir = dirname(envFile)
  const prefix = `${basename(envFile)}.`
  return siblings(envFile)
    .realms.map(name => ({
      key: name.slice(prefix.length),
      path: join(dir, name),
      env: parseEnv(readFileSync(join(dir, name), 'utf8')),
    }))
    .toSorted((a, b) => Number(a.key) - Number(b.key))
}

/** Files that look like a realm file by their name and are not loaded as one. */
export function strayRealmFiles(envFile: string): string[] {
  return siblings(envFile).other
}

/** The main settings file: `.env` in the repository root, or `ASSISTANT_ENV_FILE`. */
export const envFilePath = (): string =>
  resolve(process.env.ASSISTANT_ENV_FILE ?? join(ROOT_DIR, '.env'))

/**
 * Loads `.env` and the realm files next to it and builds the configuration of every realm,
 * the main one first. The variables of a realm file never enter the environment of the process.
 */
export function loadConfigs(): [Config, ...Config[]] {
  const envFile = envFilePath()
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  return parseConfigs(
    process.env,
    readRealmFiles(envFile),
    ROOT_DIR,
    strayRealmFiles(envFile).map(name => join(dirname(envFile), name)),
    envFile,
  )
}
