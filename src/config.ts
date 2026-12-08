import { existsSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { z } from 'zod'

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
  OWNER_NAME: z.string().min(1),
  OWNER_TIMEZONE: z.string().default('UTC'),

  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().min(1),

  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1),
  CLAUDE_EXECUTABLE: z.string().optional(),

  ASSISTANT_MODEL: z.string().default('opus'),
  ASSISTANT_EFFORT: z.enum(EFFORTS).default('medium'),
  ADVISOR_MODEL: z.string().default('fable'),
  ADVISOR_EFFORT: z.enum(EFFORTS).default('high'),
  EXECUTOR_MODEL: z.string().default('sonnet'),
  EXECUTOR_EFFORT: z.enum(EFFORTS).default('high'),

  DATA_DIR: z.string().default('.data'),
  HOME_DIR: z.string().optional(),
  HOME_REPO: z.string().optional(),
  WORKSPACE_DIR: z.string().optional(),
  INBOX_DIR: z.string().optional(),
  JOURNAL_TAIL_LINES: positiveInt(60),

  EXECUTOR_USER: z.string().optional(),
  EXECUTOR_CONFIG_DIR: z.string().optional(),
  EXECUTOR_MAX_PARALLEL: positiveInt(2),
  SANDBOX: z.enum(['on', 'off']).default('on'),
  SANDBOX_EXTRA_DOMAINS: z.string().default(''),

  SESSION_TTL_DAYS: positiveInt(7),
  SESSION_KEEPALIVE_SECONDS: z.coerce.number().int().min(0).default(120),

  LIMIT_BACKGROUND_PAUSE_PERCENT: percent(85),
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
  CLOUDFLARE_API_TOKEN: z.string().optional(),
})

/** Every environment variable the gateway understands. */
export const ENV_KEYS: readonly string[] = Object.keys(EnvSchema.shape)

export interface Config {
  rootDir: string
  assistant: {
    name: string
    aliases: string[]
    language: string
    model: string
    effort: Effort
  }
  owner: { name: string; timezone: string }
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
  sessions: { ttlDays: number; keepAliveSeconds: number }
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
    cloudflareToken?: string
  }
}

export class ConfigError extends Error {}

/** Variables without which the gateway cannot start. Their absence is reported in one message. */
const REQUIRED = [
  'ASSISTANT_NAME',
  'OWNER_NAME',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_ALLOWED_USER_IDS',
  'CLAUDE_CODE_OAUTH_TOKEN',
]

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

/** Builds the typed configuration from environment variables. Empty values count as unset. */
export function parseConfig(
  env: Record<string, string | undefined>,
  rootDir: string = ROOT_DIR,
): Config {
  const present = Object.fromEntries(
    Object.entries(env).filter(
      ([, value]) => value !== undefined && value.trim() !== '',
    ),
  )
  const missing = REQUIRED.filter(name => !(name in present))
  if (missing.length > 0) {
    throw new ConfigError(
      `Required variables are missing in .env: ${missing.join(', ')}`,
    )
  }
  const parsed = EnvSchema.safeParse(present)
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      issue => `${issue.path.join('.')}: ${issue.message}`,
    )
    throw new ConfigError(`Invalid .env:\n  ${problems.join('\n  ')}`)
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
  if (problems.length > 0) {
    throw new ConfigError(`Invalid .env:\n  ${problems.join('\n  ')}`)
  }

  const abs = (path: string) =>
    isAbsolute(path) ? path : resolve(rootDir, path)
  const data = abs(e.DATA_DIR)
  const workspace = e.WORKSPACE_DIR
    ? abs(e.WORKSPACE_DIR)
    : resolve(data, 'workspace')

  return {
    rootDir,
    assistant: {
      name: e.ASSISTANT_NAME,
      aliases: list(e.ASSISTANT_ALIASES),
      language: e.ASSISTANT_LANGUAGE,
      model: e.ASSISTANT_MODEL,
      effort: e.ASSISTANT_EFFORT,
    },
    owner: { name: e.OWNER_NAME, timezone: e.OWNER_TIMEZONE },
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
      state: resolve(data, 'state'),
      home: e.HOME_DIR ? abs(e.HOME_DIR) : resolve(data, 'home'),
      workspace,
      inbox: e.INBOX_DIR ? abs(e.INBOX_DIR) : resolve(workspace, 'inbox'),
      assistantConfig: resolve(data, 'claude-assistant'),
      executorConfig: e.EXECUTOR_CONFIG_DIR
        ? abs(e.EXECUTOR_CONFIG_DIR)
        : resolve(data, 'claude-executor'),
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
      cloudflareToken: e.CLOUDFLARE_API_TOKEN,
    },
  }
}

/** Loads `.env` from the repository root (or `ASSISTANT_ENV_FILE`) and parses the configuration. */
export function loadConfig(): Config {
  const envFile = process.env.ASSISTANT_ENV_FILE ?? resolve(ROOT_DIR, '.env')
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  return parseConfig(process.env)
}
