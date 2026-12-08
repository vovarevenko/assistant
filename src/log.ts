const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const
type Level = keyof typeof LEVELS

function isLevel(value: string | undefined): value is Level {
  return value !== undefined && value in LEVELS
}

const threshold =
  LEVELS[isLevel(process.env.LOG_LEVEL) ? process.env.LOG_LEVEL : 'info']

function format(fields: Record<string, unknown> | undefined): string {
  if (!fields) return ''
  const parts = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(
      ([key, value]) =>
        `${key}=${value instanceof Error ? JSON.stringify(value.message) : JSON.stringify(value)}`,
    )
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

function write(
  level: Level,
  scope: string,
  message: string,
  fields?: Record<string, unknown>,
): void {
  if (LEVELS[level] < threshold) return
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${format(fields)}`
  if (level === 'error' || level === 'warn') console.error(line)
  else console.log(line)
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

/**
 * Scoped logger. Log metadata only: never pass message texts, prompts or tokens,
 * because logs end up in journald and outlive the sessions they describe.
 */
export function logger(scope: string): Logger {
  return {
    debug: (message, fields) => {
      write('debug', scope, message, fields)
    },
    info: (message, fields) => {
      write('info', scope, message, fields)
    },
    warn: (message, fields) => {
      write('warn', scope, message, fields)
    },
    error: (message, fields) => {
      write('error', scope, message, fields)
    },
  }
}
