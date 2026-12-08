import { type ChildProcess, spawn } from 'node:child_process'

import type {
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk'

import { logger } from '../log.ts'

const log = logger('spawn')

/**
 * The launcher receives the environment on the first line of stdin: base64 of
 * NUL-separated `NAME=value` pairs. Secrets therefore never appear in argv, where any
 * local user could read them, and do not depend on what sudo keeps in the environment.
 */
export function encodeEnvironment(
  env: Record<string, string | undefined>,
): string {
  const pairs = Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${value}\0`)
  return Buffer.from(pairs.join(''), 'utf8').toString('base64')
}

function sudo(
  user: string,
  launcher: string,
  command: string[],
  options: Parameters<typeof spawn>[2],
): ChildProcess {
  return spawn('sudo', ['-n', '-u', user, '--', launcher, ...command], options)
}

/**
 * Returns the SDK spawn hook that starts Claude Code as another unix user.
 * The child gets its own process group so that the whole tree can be signalled as that user:
 * the gateway itself is not allowed to signal processes of the executor user.
 */
export function spawnAsUser(
  user: string,
  launcher: string,
): (options: SpawnOptions) => SpawnedProcess {
  return options => {
    const child = sudo(user, launcher, [options.command, ...options.args], {
      cwd: options.cwd,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    child.stdin?.write(`${encodeEnvironment(options.env)}\n`)
    child.stderr?.on('data', (chunk: Buffer) => {
      log.debug('executor stderr', {
        text: chunk.toString('utf8').slice(0, 500),
      })
    })
    child.on('error', error => {
      log.error('executor spawn failed', { error })
    })

    const signalGroup = (signal: NodeJS.Signals): boolean => {
      if (child.pid === undefined || child.exitCode !== null) return false
      const killer = sudo(
        user,
        launcher,
        [
          '/bin/kill',
          `-${signal.replace(/^SIG/, '')}`,
          '--',
          `-${String(child.pid)}`,
        ],
        {
          stdio: ['pipe', 'ignore', 'ignore'],
        },
      )
      killer.stdin?.end('\n')
      killer.on('error', error => {
        log.warn('executor kill failed', { error })
      })
      return true
    }

    if (!child.stdin || !child.stdout)
      throw new Error('executor process has no stdio pipes')
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return child.killed
      },
      get exitCode() {
        return child.exitCode
      },
      get signalCode() {
        return child.signalCode
      },
      kill: signalGroup,
      on: (event: 'exit' | 'error', listener: (...args: unknown[]) => void) =>
        void child.on(event, listener),
      once: (event: 'exit' | 'error', listener: (...args: unknown[]) => void) =>
        void child.once(event, listener),
      off: (event: 'exit' | 'error', listener: (...args: unknown[]) => void) =>
        void child.off(event, listener),
    } as SpawnedProcess
  }
}
