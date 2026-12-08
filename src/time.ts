const partsFormatters = new Map<string, Intl.DateTimeFormat>()

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = partsFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    partsFormatters.set(timeZone, formatter)
  }
  return formatter
}

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** Wall-clock fields of an instant as seen in `timeZone`. */
export function wallClock(epochMs: number, timeZone: string): WallClock {
  const fields: Record<string, number> = {}
  for (const part of partsFormatter(timeZone).formatToParts(
    new Date(epochMs),
  )) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value)
  }
  return {
    year: fields.year ?? 1970,
    month: fields.month ?? 1,
    day: fields.day ?? 1,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
    second: fields.second ?? 0,
  }
}

function offsetMs(epochMs: number, timeZone: string): number {
  const w = wallClock(epochMs, timeZone)
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second)
  return asUtc - Math.floor(epochMs / 1000) * 1000
}

const LOCAL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/

/**
 * Converts a wall-clock time in `timeZone` ("2026-12-21 15:00" or a bare date, which means
 * midnight) to epoch milliseconds. Returns `undefined` when the text is not in that format.
 */
export function zonedToEpoch(
  local: string,
  timeZone: string,
): number | undefined {
  const match = LOCAL_PATTERN.exec(local.trim())
  if (!match) return undefined
  const [, year, month, day, hour = '00', minute = '00'] = match
  const naive = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  )
  if (Number.isNaN(naive)) return undefined
  // Two passes: the offset at the naive guess can differ from the offset at the real instant
  // when the guess falls on the other side of a daylight-saving change.
  const first = naive - offsetMs(naive, timeZone)
  return naive - offsetMs(first, timeZone)
}

const pad = (value: number) => String(value).padStart(2, '0')

/** Formats an instant as "YYYY-MM-DD HH:mm" in `timeZone`. */
export function formatZoned(epochMs: number, timeZone: string): string {
  const w = wallClock(epochMs, timeZone)
  return `${String(w.year)}-${pad(w.month)}-${pad(w.day)} ${pad(w.hour)}:${pad(w.minute)}`
}

const DURATION_PATTERN = /^(\d+)\s*(h|d|w|m)$/i

export interface Period {
  amount: number
  unit: 'h' | 'd' | 'w' | 'm'
}

/** Parses "6h", "1d", "2w", "1m" (months). */
export function parsePeriod(text: string): Period | undefined {
  const match = DURATION_PATTERN.exec(text.trim())
  if (!match) return undefined
  const amount = Number(match[1])
  const unit = match[2]?.toLowerCase()
  if (amount <= 0 || !unit) return undefined
  return { amount, unit: unit as Period['unit'] }
}

/** Adds a period to a wall-clock time in `timeZone`, so "every day at 09:00" survives DST changes. */
export function addPeriod(
  epochMs: number,
  period: Period,
  timeZone: string,
): number {
  if (period.unit === 'h') return epochMs + period.amount * 3_600_000
  const w = wallClock(epochMs, timeZone)
  const days =
    period.unit === 'd'
      ? period.amount
      : period.unit === 'w'
        ? period.amount * 7
        : 0
  const months = period.unit === 'm' ? period.amount : 0
  const shifted = new Date(
    Date.UTC(w.year, w.month - 1 + months, w.day + days, w.hour, w.minute),
  )
  // The shifted wall clock is carried in the UTC fields of the date, so UTC is the zone to read it in.
  const local = formatZoned(shifted.getTime(), 'UTC')
  return zonedToEpoch(local, timeZone) ?? epochMs
}

/** First occurrence of `start + n * period` that lies strictly after `after`. */
export function nextOccurrence(
  start: number,
  period: Period,
  after: number,
  timeZone: string,
): number {
  let next = start
  // Bounded loop: a task that was dormant for years must not spin here forever.
  for (let i = 0; i < 10_000 && next <= after; i += 1) {
    next = addPeriod(next, period, timeZone)
  }
  return next
}
