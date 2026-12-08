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

type LimitsPolicy = Config['limits']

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

/** Rate-limit events report a fraction, the usage request reports a percentage. */
function toPercent(value: number): number {
  return value <= 1 ? value * 100 : value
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

  /** Feed for the SDK `rate_limit_event` message. */
  recordEvent(
    info: { rateLimitType?: string; utilization?: number; resetsAt?: number },
    now: number = Date.now(),
  ): void {
    if (info.utilization === undefined) return
    const key =
      info.rateLimitType === 'five_hour'
        ? 'fiveHour'
        : info.rateLimitType === 'seven_day'
          ? 'sevenDay'
          : undefined
    if (!key) return
    this.set(key, {
      utilization: toPercent(info.utilization),
      // The event carries seconds since the epoch.
      resetsAt: info.resetsAt
        ? info.resetsAt < 1e12
          ? info.resetsAt * 1000
          : info.resetsAt
        : undefined,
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
    for (const [source, key] of [
      ['five_hour', 'fiveHour'],
      ['seven_day', 'sevenDay'],
    ] as const) {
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
