import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { launcherPath } from './agent/options.ts'
import { runAsUser } from './agent/spawn.ts'
import type { Config } from './config.ts'
import { logger } from './log.ts'

const log = logger('temp')

const run = promisify(execFile)

/** How long an entry of a temporary folder lies untouched before the sweep removes it. */
export const TEMP_MAX_AGE_MS = 2 * 24 * 3_600_000

/** A sweep that takes longer is cut off, so that a hung `find` does not pile up with the next ones. */
const TIMEOUT_MS = 5 * 60_000

/**
 * The command that removes what is old in the folder Claude Code makes inside a temporary folder
 * of a realm, `claude-<uid>`: the output of background commands, whatever an agent saved to
 * `$TMPDIR`, leftovers of its builds. The folders of Claude Code next to it (`cc-socks` and the
 * like) belong to processes that may still run, and the settings files in `claude-<uid>` are read
 * by a session that has not ended: both stay. Entries are judged by their own change time, so
 * a command that works for longer than `TEMP_MAX_AGE_MS` in a project that has no newer session
 * can lose its output; Claude Code does not wait for such a command anyway.
 */
export function sweepCommand(dir: string, maxAgeMs: number): string[] {
  const minutes = Math.max(1, Math.round(maxAgeMs / 60_000))
  return [
    'find',
    dir,
    '-mindepth',
    '2',
    '-maxdepth',
    '2',
    '-path',
    `${dir}/claude-[0-9]*/*`,
    '!',
    '-name',
    'claude-settings-*',
    '-mmin',
    `+${String(minutes)}`,
    // Read-only folders (module caches) cannot be removed as they are.
    '-exec',
    'chmod',
    '-R',
    'u+w',
    '--',
    '{}',
    '+',
    '-exec',
    'rm',
    '-rf',
    '--',
    '{}',
    '+',
  ]
}

/**
 * Removes the old files of the temporary folders of every realm. The folder of the executor
 * belongs to its unix user, so the command runs as that user. A realm whose folders are the
 * shared `/tmp/claude-<uid>` has no folder of its own to sweep.
 */
export async function sweepTemp(
  configs: readonly Config[],
  maxAgeMs: number = TEMP_MAX_AGE_MS,
): Promise<void> {
  const [instance] = configs
  if (!instance) return
  const jobs = configs.flatMap(config => {
    const { temp } = config.paths
    if (!temp) return []
    return [
      { config, profile: 'assistant', dir: temp.assistant, user: undefined },
      {
        config,
        profile: 'executor',
        dir: temp.executor,
        user: config.executor.user,
      },
    ]
  })
  await Promise.all(
    jobs.map(async ({ config, profile, dir, user }) => {
      const [command, ...args] = sweepCommand(dir, maxAgeMs)
      if (!command) return
      try {
        if (user)
          await runAsUser(user, launcherPath(instance), [command, ...args], {
            timeout: TIMEOUT_MS,
          })
        else await run(command, args, { timeout: TIMEOUT_MS })
      } catch (error) {
        log.warn('temporary folder not swept', {
          realm: config.realm,
          profile,
          error,
        })
      }
    }),
  )
}
