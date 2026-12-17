import { probe } from './agent/probe.ts'
import type { Config } from './config.ts'
import { type Limits, needsUsageProbe, shouldDrainIdle } from './limits.ts'
import { LinearApi } from './linear/api.ts'
import { forgetRemovedRealms, LinearAuth } from './linear/auth.ts'
import { logger } from './log.ts'
import type { Realms } from './realms.ts'
import { TaskRunner, type TickResult } from './runner.ts'
import type { Sessions } from './sessions/service.ts'
import type { Store, TaskRow } from './store.ts'
import { Tasks } from './tasks.ts'

const log = logger('trackers')

/** How often the subscription usage may be asked for when idle work waits for a reading. */
const PROBE_INTERVAL_MS = 3_600_000

/**
 * The task tracker of one realm: the Linear application from its realm file, the tasks of its
 * workspace and the runner that starts them in sessions of the realm.
 */
export interface Tracker {
  realm: string
  config: Config
  auth: LinearAuth
  api: LinearApi
  tasks: Tasks
  runner: TaskRunner
}

/** What the instance needs of the runner of a realm to share the spare capacity among realms. */
export interface RealmRunner {
  readonly realm: string
  tick(now: number): Promise<TickResult>
  start(task: TaskRow): Promise<void>
}

/**
 * The background work of every realm on the one subscription of the instance. Each realm
 * starts its due tasks itself, one at a time. Idle tasks spend what would otherwise expire, so
 * they run only while no realm has a background task under way, one at a time for the whole
 * instance, and the turn goes round: the next one belongs to the realm whose idle task started
 * longest ago, or never, and to the realm listed first on a tie.
 */
export class BackgroundWork {
  private readonly runners: () => readonly RealmRunner[]
  private readonly limits: Limits
  private readonly config: Config
  private readonly probe: () => Promise<unknown>
  /** When an idle task of each realm last started; kept in memory, a restart starts anew. */
  private readonly idleStarted = new Map<string, number>()
  private probedAt = 0
  private ticking = false

  /**
   * `config` gives the limits policy of the instance and signs the usage probe in; `probe`
   * replaces the request to Claude Code that refreshes the usage readings.
   */
  constructor(deps: {
    runners: () => readonly RealmRunner[]
    limits: Limits
    config: Config
    probe?: () => Promise<unknown>
  }) {
    this.runners = deps.runners
    this.limits = deps.limits
    this.config = deps.config
    this.probe = deps.probe ?? (() => probe(deps.config, deps.limits))
  }

  async tick(now: number = Date.now()): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const results = await Promise.all(
        this.runners().map(async runner => ({
          runner,
          result: await runner.tick(now),
        })),
      )
      if (results.some(({ result }) => result.busy)) return
      const waiting = results.flatMap(({ runner, result }) =>
        result.idle ? [{ runner, task: result.idle }] : [],
      )
      if (waiting.length === 0) return
      if (
        needsUsageProbe(this.limits.current(), now) &&
        now - this.probedAt >= PROBE_INTERVAL_MS
      ) {
        this.probedAt = now
        await this.probe()
        if (needsUsageProbe(this.limits.current(), now))
          log.warn('usage probe gave no weekly reading; idle tasks wait', {
            waiting: waiting.length,
          })
      }
      if (!shouldDrainIdle(this.limits.current(), this.config.limits, now))
        return
      const started = (realm: string) => this.idleStarted.get(realm) ?? 0
      const [next] = waiting.toSorted(
        (a, b) => started(a.runner.realm) - started(b.runner.realm),
      )
      if (!next) return
      this.idleStarted.set(next.runner.realm, now)
      await next.runner.start(next.task)
    } catch (error) {
      log.error('background tick failed', { error })
    } finally {
      this.ticking = false
    }
  }
}

/** The trackers of the realms whose files configure Linear, the main realm first. */
export class Trackers {
  readonly all: readonly Tracker[]
  private readonly work: BackgroundWork
  private readonly byRealm = new Map<string, Tracker>()

  constructor(trackers: Tracker[], deps: { limits: Limits; config: Config }) {
    this.all = trackers
    for (const tracker of trackers) this.byRealm.set(tracker.realm, tracker)
    this.work = new BackgroundWork({
      runners: () =>
        this.all
          .filter(tracker => tracker.auth.installed)
          .map(tracker => tracker.runner),
      ...deps,
    })
  }

  /**
   * Builds the tracker of every realm that configures Linear. What the database keeps of the
   * trackers of removed realms is forgotten: their numbers may go to someone else.
   */
  static create(deps: {
    realms: Realms
    store: Store
    sessions: Sessions
    limits: Limits
  }): Trackers {
    const { realms, store, sessions, limits } = deps
    const keys = realms.all.map(realm => realm.key)
    forgetRemovedRealms(store, keys)
    store.forgetTasksExcept(keys)
    const trackers = realms.all.flatMap(realm => {
      const { config, projects } = realm
      if (!config.linear) return []
      const auth = new LinearAuth(config, store)
      const api = new LinearApi(auth)
      const tasks = new Tasks({ config, store, api, projects })
      const runner = new TaskRunner({
        config,
        store,
        tasks,
        api,
        sessions,
        limits,
        projects,
      })
      return [{ realm: realm.key, config, auth, api, tasks, runner }]
    })
    return new Trackers(trackers, { limits, config: realms.main.config })
  }

  /** The tracker of a realm, installed or not. */
  get(realm: string): Tracker | undefined {
    return this.byRealm.get(realm)
  }

  /** The tracker of a realm once its application is installed: what its tools work with. */
  installed(realm: string): Tracker | undefined {
    const tracker = this.byRealm.get(realm)
    return tracker?.auth.installed ? tracker : undefined
  }

  /** Called on a timer: every installed tracker syncs and starts what is due. */
  tick(now: number = Date.now()): Promise<void> {
    return this.work.tick(now)
  }
}
