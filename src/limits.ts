import type { Config } from './config.ts'
import type { Store } from './store.ts'

/** One subscription usage window as last reported by Claude Code. */
export interface UsageWindow {
  /** Share of the window already used, 0–100. */
  utilization: number
  /** When the window resets, epoch milliseconds; absent if the report did not say. */
  resetsAt?: number
  observedAt: number
}

export interface LimitsSnapshot {
  fiveHour?: UsageWindow
  sevenDay?: UsageWindow
}

const WEEK_HOURS = 168
/** A reading older than this says nothing about the window any more. */
const STALE_MS = 6 * 3_600_000

export type LimitsPolicy = Config['limits']

function fresh(
  window: UsageWindow | undefined,
  now: number,
): UsageWindow | undefined {
  if (!window) return undefined
  // A window that has reset since the reading is empty again, whatever the reading said.
  if (window.resetsAt !== undefined && window.resetsAt <= now) {
    return { utilization: 0, observedAt: window.observedAt }
  }
  if (now - window.observedAt > STALE_MS) return undefined
  return window
}

/**
 * Background work (scheduled and idle tasks) must not starve the owner's own sessions:
 * it starts only while the 5-hour window is below the configured share. Unknown usage
 * does not block, because the first run is what produces a reading.
 */
export function canRunBackground(
  snapshot: LimitsSnapshot,
  policy: LimitsPolicy,
  now: number,
): boolean {
  const fiveHour = fresh(snapshot.fiveHour, now)
  if (fiveHour && fiveHour.utilization >= policy.backgroundPausePercent)
    return false
  const sevenDay = fresh(snapshot.sevenDay, now)
  return !(sevenDay && sevenDay.utilization >= 100)
}

export type BackgroundPolicy = Config['background']

/**
 * The turns at work right now. A turn that waits for the owner's confirmation, a session whose
 * turn has ended (with a question, a wait or a result) and an input queued for a free executor
 * are not at work: they spend neither the subscription nor the processor.
 */
export interface Workload {
  /** Runs of tracker tasks the scheduler started and that have not reported yet. */
  background: number
  /** Every other turn: the owner's conversations, executors, events of the server. */
  other: number
}

/**
 * How many more tracker tasks may start now, for all realms together. Normally up to
 * `maxParallel` background turns work at once; one, when other turns keep the server busy or
 * the 5-hour window runs high; none while the limits pause background work or the total of
 * turns at work reaches the ceiling a small server bears.
 */
export function backgroundSlots(
  load: Workload,
  snapshot: LimitsSnapshot,
  limits: LimitsPolicy,
  policy: BackgroundPolicy,
  now: number,
): number {
  if (!canRunBackground(snapshot, limits, now)) return 0
  const fiveHour = fresh(snapshot.fiveHour, now)
  const single =
    load.other >= policy.busyTurns ||
    (fiveHour !== undefined && fiveHour.utilization >= policy.singlePercent)
  const allowed = Math.min(
    single ? 1 : policy.maxParallel,
    policy.maxTotalTurns - load.other,
  )
  return Math.max(0, allowed - load.background)
}

/**
 * Idle tasks exist to spend what would otherwise expire. They run when the week is being
 * used slower than an even pace, and more freely in the last hours before the weekly reset,
 * but never above the ceiling. With no fresh weekly reading the answer is no: guessing here
 * would burn the owner's limit on non-urgent work.
 */
export function shouldDrainIdle(
  snapshot: LimitsSnapshot,
  policy: LimitsPolicy,
  now: number,
): boolean {
  if (!canRunBackground(snapshot, policy, now)) return false
  const sevenDay = fresh(snapshot.sevenDay, now)
  if (sevenDay?.resetsAt === undefined) return false
  if (sevenDay.utilization >= policy.idleCeilingPercent) return false
  const hoursLeft = (sevenDay.resetsAt - now) / 3_600_000
  if (hoursLeft <= policy.idleFinalHours) return true
  const evenPace = 100 * (1 - Math.min(hoursLeft, WEEK_HOURS) / WEEK_HOURS)
  return sevenDay.utilization + policy.idlePaceMarginPercent <= evenPace
}

/** True when deciding about idle work needs a fresher weekly reading than we have. */
export function needsUsageProbe(
  snapshot: LimitsSnapshot,
  now: number,
): boolean {
  const sevenDay = fresh(snapshot.sevenDay, now)
  return (
    sevenDay?.resetsAt === undefined || now - sevenDay.observedAt > 3_600_000
  )
}

/**
 * One window of a rate-limit event as Claude Code reads it from the response headers: the
 * share used as a fraction of the cap (above 1 past it) and the reset in epoch seconds.
 */
interface EventWindow {
  utilization?: unknown
  resetsAt?: unknown
}

/**
 * The SDK `rate_limit_event` payload. The top level describes only the window that limits the
 * account right now, and carries its utilization only near a threshold, so it almost never
 * tells about the week. `unifiedWindows` holds every window on every event; the SDK types
 * mark it internal, so it is read defensively.
 */
export interface RateLimitInfo {
  rateLimitType?: string
  utilization?: number
  resetsAt?: number
  unifiedWindows?: {
    five_hour?: EventWindow
    seven_day?: EventWindow
  }
}

const WINDOWS = [
  ['five_hour', 'fiveHour'],
  ['seven_day', 'sevenDay'],
] as const

/** Rate-limit events give epoch seconds; a value that already looks like milliseconds stays. */
function eventTime(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    return undefined
  return value < 1e12 ? value * 1000 : value
}

/** The shown reading of a window: nothing once it is stale or has reset since it was taken. */
export function currentReading(
  window: UsageWindow | undefined,
  now: number,
): UsageWindow | undefined {
  if (!window) return undefined
  if (window.resetsAt !== undefined && window.resetsAt <= now) return undefined
  if (now - window.observedAt > STALE_MS) return undefined
  return window
}

const KV_KEY = 'limits'

/** Holds the latest usage readings and persists them across restarts. */
export class Limits {
  private snapshot: LimitsSnapshot
  private readonly store: Store

  constructor(store: Store) {
    this.store = store
    this.snapshot = store.kvGet<LimitsSnapshot>(KV_KEY) ?? {}
  }

  current(): LimitsSnapshot {
    return this.snapshot
  }

  /** Feed for the SDK `rate_limit_event` message; its utilizations are fractions. */
  recordEvent(info: RateLimitInfo, now: number = Date.now()): void {
    const seen = new Set<keyof LimitsSnapshot>()
    for (const [source, key] of WINDOWS) {
      const window = info.unifiedWindows?.[source]
      if (typeof window?.utilization !== 'number') continue
      seen.add(key)
      this.set(key, {
        utilization: window.utilization * 100,
        resetsAt: eventTime(window.resetsAt),
        observedAt: now,
      })
    }
    if (info.utilization === undefined) return
    const key =
      info.rateLimitType === 'five_hour'
        ? 'fiveHour'
        : info.rateLimitType === 'seven_day'
          ? 'sevenDay'
          : undefined
    if (!key || seen.has(key)) return
    this.set(key, {
      utilization: info.utilization * 100,
      resetsAt: eventTime(info.resetsAt),
      observedAt: now,
    })
  }

  /** Feed for the SDK usage request: percentages and ISO timestamps. */
  recordUsage(
    limits: {
      five_hour?: {
        utilization: number | null
        resets_at: string | null
      } | null
      seven_day?: {
        utilization: number | null
        resets_at: string | null
      } | null
    } | null,
    now: number = Date.now(),
  ): void {
    if (!limits) return
    for (const [source, key] of WINDOWS) {
      const window = limits[source]
      if (typeof window?.utilization !== 'number') continue
      const resetsAt = Date.parse(window.resets_at ?? '')
      this.set(key, {
        utilization: window.utilization,
        resetsAt: Number.isNaN(resetsAt) ? undefined : resetsAt,
        observedAt: now,
      })
    }
  }

  private set(key: keyof LimitsSnapshot, window: UsageWindow): void {
    this.snapshot = { ...this.snapshot, [key]: window }
    this.store.kvSet(KV_KEY, this.snapshot)
  }
}
