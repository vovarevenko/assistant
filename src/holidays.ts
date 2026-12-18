/**
 * Which days of a holiday feed are days off.
 *
 * Apple's holiday feeds put every holiday of a country into one category, days off and
 * observances alike (April Fools' Day sits next to Victory Day in the Russian feed). Only the feeds of a few regions
 * (China, for one) mark days off with `X-APPLE-SPECIAL-DAY: WORK-HOLIDAY` and moved working
 * days with `ALTERNATE-WORKDAY`; that mark wins when present. For the other countries the day is
 * checked against the public holidays fixed by law, listed here. A country with neither stays
 * unknown rather than guessed.
 */

/** Month and day, "MM-DD". */
type MonthDay = string

interface Statute {
  fixed: MonthDay[]
  /** Days off counted from Western Easter Sunday: -2 is Good Friday. */
  fromEaster: number[]
}

const STATUTES: Record<string, Statute> = {
  // Labour Code of the Russian Federation, article 112: non-working public holidays.
  RU: {
    fixed: [
      '01-01',
      '01-02',
      '01-03',
      '01-04',
      '01-05',
      '01-06',
      '01-07',
      '01-08',
      '02-23',
      '03-08',
      '05-01',
      '05-09',
      '06-12',
      '11-04',
    ],
    fromEaster: [],
  },
  // Spain, national public holidays (Workers' Statute, art. 37.2, and the yearly resolution
  // of the Ministry of Labour). Regional holidays differ by community and are not days off
  // for the whole country, so they are left out.
  ES: {
    fixed: [
      '01-01',
      '01-06',
      '05-01',
      '08-15',
      '10-12',
      '11-01',
      '12-06',
      '12-08',
      '12-25',
    ],
    fromEaster: [-2],
  },
}

/** Western (Gregorian) Easter Sunday of a year, "MM-DD" (the anonymous Gregorian algorithm). */
export function easterSunday(year: number): MonthDay {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function shift(year: number, monthDay: MonthDay, days: number): MonthDay {
  const [month = 1, day = 1] = monthDay.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day + days))
  return date.toISOString().slice(5, 10)
}

/** Countries whose days off this module knows without a mark in the feed. */
export const STATUTE_REGIONS: readonly string[] = Object.keys(STATUTES)

/**
 * Whether a whole-day holiday on `date` ("YYYY-MM-DD") is a day off: `true`, `false`, or
 * `undefined` when neither the feed nor the law of `region` says.
 */
export function isDayOff(
  date: string,
  region: string | undefined,
  appleSpecialDay: string | undefined,
): boolean | undefined {
  if (appleSpecialDay === 'WORK-HOLIDAY') return true
  if (appleSpecialDay === 'ALTERNATE-WORKDAY') return false
  const statute = region ? STATUTES[region.toUpperCase()] : undefined
  if (!statute) return undefined
  const year = Number(date.slice(0, 4))
  const monthDay = date.slice(5, 10)
  if (statute.fixed.includes(monthDay)) return true
  const easter = easterSunday(year)
  return statute.fromEaster.some(days => shift(year, easter, days) === monthDay)
}
