import type { Home } from './home.ts'
import { logger } from './log.ts'
import type { Sessions } from './sessions/service.ts'
import type { Trackers } from './trackers.ts'

const log = logger('scheduler')

const TASK_TICK_MS = 30_000
const HOME_SYNC_MS = 5 * 60_000
const SWEEP_MS = 3_600_000

export interface SchedulerDeps {
  sessions: Sessions
  /** The home repository of every realm. */
  homes: Home[]
  /** The task trackers of the realms; a realm whose application is not installed yet is left out. */
  trackers: Pick<Trackers, 'tick'>
  /** Removes the old files of the temporary folders of the realms. */
  sweepTemp: () => Promise<unknown>
}

/** A periodic job whose failure is logged and does not stop the following runs. */
function guarded(name: string, job: () => Promise<unknown>): () => void {
  return () => {
    job().catch((error: unknown) => {
      log.error(`${name} failed`, { error })
    })
  }
}

/**
 * The gateway's clock. Three periodic jobs: give up on background turns that show no sign of
 * life and start due tasks, commit and push the home repositories, delete expired sessions and
 * the old files of the temporary folders. Returns a function that stops them.
 */
export function startScheduler(deps: SchedulerDeps): () => void {
  const tick = guarded('task tick', () => {
    deps.sessions.abandonStalled()
    return deps.trackers.tick()
  })
  const sync = guarded('home sync', () =>
    Promise.all(deps.homes.map(home => home.sync())),
  )
  const sweep = guarded('session sweep', async () => {
    await deps.sessions.sweepExpired()
    await deps.sweepTemp()
  })

  const timers = [
    setInterval(tick, TASK_TICK_MS),
    setInterval(sync, HOME_SYNC_MS),
    setInterval(sweep, SWEEP_MS),
  ]
  // Catch up right after a start: tasks that came due and sessions that expired while the gateway was down.
  const boot = setTimeout(() => {
    tick()
    sweep()
  }, 10_000)

  return () => {
    clearTimeout(boot)
    for (const timer of timers) clearInterval(timer)
  }
}
