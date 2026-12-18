import { gunzipSync } from 'node:zlib'

import { formatZoned, wallClock, zonedToEpoch } from './time.ts'

/**
 * A reader of iCalendar feeds (RFC 5545) for subscribed calendars: unfolding, properties,
 * events and the expansion of their recurrence rules into instances within a window.
 *
 * It covers what calendar feeds use in practice — DAILY, WEEKLY, MONTHLY and YEARLY rules with
 * INTERVAL, COUNT, UNTIL, BYMONTH, BYMONTHDAY, BYDAY and BYSETPOS, EXDATE, RDATE and moved
 * instances (RECURRENCE-ID) — and reads TZID as an IANA zone name, which is what Apple, Google
 * and most generators write. A time zone it does not know is taken as the owner's.
 */

export interface IcsProperty {
  name: string
  params: Record<string, string>
  value: string
}

/** A moment of an event: a whole day, or a wall-clock time in a zone (or in UTC). */
export type IcsTime =
  | { kind: 'date'; date: string }
  | { kind: 'time'; local: string; zone: string | undefined; utc: boolean }

export interface IcsEvent {
  uid: string
  summary: string
  start: IcsTime
  end: IcsTime | undefined
  /** ISO 8601 duration, when the event gives one instead of an end. */
  duration: string | undefined
  rrule: string | undefined
  exdates: IcsTime[]
  rdates: IcsTime[]
  recurrenceId: IcsTime | undefined
  status: string | undefined
  location: string | undefined
  description: string | undefined
  categories: string[]
  /** Apple's mark of a day off or a moved working day in its holiday feeds. */
  appleSpecialDay: string | undefined
}

export interface IcsCalendar {
  name: string | undefined
  /** Country of an Apple holiday feed (`X-APPLE-REGION`), upper case. */
  region: string | undefined
  events: IcsEvent[]
}

/** Feeds from Apple come gzipped without saying so in a header. */
export function decodeFeed(body: Uint8Array): string {
  const gzipped = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b
  return Buffer.from(gzipped ? gunzipSync(body) : body).toString('utf8')
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_, char: string) =>
    char === 'n' || char === 'N' ? '\n' : char,
  )
}

function parseLine(line: string): IcsProperty | undefined {
  // The value starts at the first colon outside a quoted parameter value.
  let quoted = false
  let colon = -1
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (char === '"') quoted = !quoted
    else if (char === ':' && !quoted) {
      colon = i
      break
    }
  }
  if (colon <= 0) return undefined
  const [name = '', ...rawParams] = line.slice(0, colon).split(';')
  const params: Record<string, string> = {}
  for (const raw of rawParams) {
    const equals = raw.indexOf('=')
    if (equals <= 0) continue
    params[raw.slice(0, equals).toUpperCase()] = raw
      .slice(equals + 1)
      .replace(/^"|"$/g, '')
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) }
}

/** Lines of a feed with continuation lines joined back. */
export function unfold(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n')
    .filter(line => line.length > 0)
}

const DATE_VALUE = /^(\d{4})(\d{2})(\d{2})$/
const TIME_VALUE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/

function parseTimeValue(
  value: string,
  zone: string | undefined,
): IcsTime | undefined {
  const date = DATE_VALUE.exec(value.trim())
  if (date) {
    const [, y = '', mo = '', d = ''] = date
    return { kind: 'date', date: `${y}-${mo}-${d}` }
  }
  const time = TIME_VALUE.exec(value.trim())
  if (!time) return undefined
  const [, y = '', mo = '', d = '', h = '', mi = '', s = '', z = ''] = time
  return {
    kind: 'time',
    local: `${y}-${mo}-${d} ${h}:${mi}:${s}`,
    zone: z ? undefined : zone,
    utc: z === 'Z',
  }
}

function parseTimes(property: IcsProperty): IcsTime[] {
  return property.value
    .split(',')
    .flatMap(value => parseTimeValue(value, property.params.TZID) ?? [])
}

function eventFrom(properties: IcsProperty[]): IcsEvent | undefined {
  const first = (name: string) => properties.find(p => p.name === name)
  const text = (name: string) => {
    const property = first(name)
    return property ? unescapeText(property.value) : undefined
  }
  const startProperty = first('DTSTART')
  const start = startProperty ? parseTimes(startProperty)[0] : undefined
  if (!start) return undefined
  const endProperty = first('DTEND')
  const recurrence = first('RECURRENCE-ID')
  return {
    uid: text('UID') ?? '',
    summary: text('SUMMARY') ?? '',
    start,
    end: endProperty ? parseTimes(endProperty)[0] : undefined,
    duration: first('DURATION')?.value.trim(),
    rrule: first('RRULE')?.value.trim(),
    exdates: properties
      .filter(p => p.name === 'EXDATE')
      .flatMap(p => parseTimes(p)),
    rdates: properties
      .filter(p => p.name === 'RDATE')
      .flatMap(p => parseTimes(p)),
    recurrenceId: recurrence ? parseTimes(recurrence)[0] : undefined,
    status: text('STATUS')?.toUpperCase(),
    location: text('LOCATION'),
    description: text('DESCRIPTION'),
    categories: properties
      .filter(p => p.name === 'CATEGORIES')
      .flatMap(p => p.value.split(/(?<!\\),/).map(unescapeText))
      .map(category => category.trim())
      .filter(Boolean),
    appleSpecialDay: text('X-APPLE-SPECIAL-DAY')?.trim().toUpperCase(),
  }
}

/** Reads the calendar name, the region of a holiday feed and the events of a feed. */
export function parseIcs(text: string): IcsCalendar {
  const calendar: IcsCalendar = {
    name: undefined,
    region: undefined,
    events: [],
  }
  const stack: string[] = []
  let event: IcsProperty[] | undefined
  for (const line of unfold(text)) {
    const property = parseLine(line)
    if (!property) continue
    if (property.name === 'BEGIN') {
      const component = property.value.trim().toUpperCase()
      stack.push(component)
      if (component === 'VEVENT') event = []
      continue
    }
    if (property.name === 'END') {
      const component = stack.pop()
      if (component === 'VEVENT' && event) {
        const parsed = eventFrom(event)
        if (parsed) calendar.events.push(parsed)
        event = undefined
      }
      continue
    }
    const inside = stack.at(-1)
    if (inside === 'VEVENT') event?.push(property)
    else if (inside === 'VCALENDAR') {
      if (property.name === 'X-WR-CALNAME')
        calendar.name = unescapeText(property.value).trim() || undefined
      else if (property.name === 'X-APPLE-REGION')
        calendar.region = property.value.trim().toUpperCase() || undefined
    }
  }
  return calendar
}

// --- Instances ----------------------------------------------------------------------------

const DAY_MS = 86_400_000
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
/** Instances one series may produce before the expansion gives up: a guard, not a limit. */
const MAX_STEPS = 50_000

interface Civil {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0')

function civilOf(time: IcsTime): Civil {
  const text = time.kind === 'date' ? `${time.date} 00:00:00` : time.local
  const [date = '', clock = ''] = text.split(' ')
  const [year = 1970, month = 1, day = 1] = date.split('-').map(Number)
  const [hour = 0, minute = 0, second = 0] = clock.split(':').map(Number)
  return { year, month, day, hour, minute, second }
}

const dateText = (c: Civil) => `${pad(c.year, 4)}-${pad(c.month)}-${pad(c.day)}`

/** Days since 1970-01-01 of a calendar date; months and days may overflow. */
const dayNumber = (year: number, month: number, day: number) =>
  Math.floor(Date.UTC(year, month - 1, day) / DAY_MS)

function civilFromDayNumber(days: number, clock: Civil): Civil {
  const date = new Date(days * DAY_MS)
  return {
    ...clock,
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

const daysInMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate()

function isZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format()
    return true
  } catch {
    return false
  }
}

/** The instant of a wall-clock time; a whole day starts at midnight in the owner's zone. */
function epochOf(
  civil: Civil,
  time: IcsTime,
  ownerZone: string,
): number | undefined {
  const local = `${dateText(civil)} ${pad(civil.hour)}:${pad(civil.minute)}`
  const seconds = civil.second * 1000
  if (time.kind === 'time' && time.utc) {
    const epoch = Date.UTC(
      civil.year,
      civil.month - 1,
      civil.day,
      civil.hour,
      civil.minute,
    )
    return epoch + seconds
  }
  const zone =
    time.kind === 'time' && time.zone && isZone(time.zone)
      ? time.zone
      : ownerZone
  const epoch = zonedToEpoch(local, zone)
  return epoch === undefined ? undefined : epoch + seconds
}

const DURATION =
  /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/** Splits an ISO 8601 duration into whole days and the remaining milliseconds. */
function parseDuration(text: string): { days: number; ms: number } | undefined {
  const match = DURATION.exec(text)
  if (!match) return undefined
  const sign = match[1] === '-' ? -1 : 1
  const [weeks, days, hours, minutes, seconds] = match
    .slice(2)
    .map(part => (part ? Number(part) : 0))
  return {
    days: sign * ((weeks ?? 0) * 7 + (days ?? 0)),
    ms:
      sign *
      (((hours ?? 0) * 60 + (minutes ?? 0)) * 60 + (seconds ?? 0)) *
      1000,
  }
}

interface Rule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval: number
  count: number | undefined
  until: IcsTime | undefined
  byMonth: number[]
  byMonthDay: number[]
  byDay: { weekday: number; nth: number }[]
  bySetPos: number[]
}

function parseRule(text: string): Rule | undefined {
  const parts = new Map<string, string>()
  for (const part of text.split(';')) {
    const [key, value] = part.split('=')
    if (key && value !== undefined) parts.set(key.toUpperCase(), value)
  }
  const freq = parts.get('FREQ')?.toUpperCase()
  if (
    freq !== 'DAILY' &&
    freq !== 'WEEKLY' &&
    freq !== 'MONTHLY' &&
    freq !== 'YEARLY'
  )
    return undefined
  const numbers = (key: string) =>
    (parts.get(key) ?? '')
      .split(',')
      .filter(Boolean)
      .map(Number)
      .filter(value => Number.isInteger(value) && value !== 0)
  const byDay = (parts.get('BYDAY') ?? '')
    .split(',')
    .filter(Boolean)
    .flatMap(item => {
      const match = /^([+-]?\d+)?([A-Z]{2})$/i.exec(item.trim())
      const weekday = WEEKDAYS.indexOf(match?.[2]?.toUpperCase() ?? '')
      if (!match || weekday < 0) return []
      return [{ weekday, nth: Number(match[1] ?? 0) }]
    })
  const until = parts.get('UNTIL')
  const count = Number(parts.get('COUNT'))
  return {
    freq,
    interval: Math.max(1, Number(parts.get('INTERVAL') ?? 1) || 1),
    count: Number.isInteger(count) && count > 0 ? count : undefined,
    until: until ? parseTimeValue(until, undefined) : undefined,
    byMonth: numbers('BYMONTH'),
    byMonthDay: numbers('BYMONTHDAY'),
    byDay,
    bySetPos: numbers('BYSETPOS'),
  }
}

/** Day numbers of one month that a MONTHLY or YEARLY rule picks. */
function daysOfMonth(
  rule: Rule,
  year: number,
  month: number,
  startDay: number,
  daysFromWeekdays: boolean,
): number[] {
  const length = daysInMonth(year, month)
  const first = dayNumber(year, month, 1)
  let days: number[]
  if (rule.byMonthDay.length > 0) {
    days = rule.byMonthDay
      .map(day => (day > 0 ? day : length + day + 1))
      .filter(day => day >= 1 && day <= length)
    if (rule.byDay.length > 0)
      days = days.filter(day =>
        rule.byDay.some(
          by => by.weekday === new Date((first + day - 1) * DAY_MS).getUTCDay(),
        ),
      )
  } else if (rule.byDay.length > 0 && daysFromWeekdays) {
    days = []
    for (const by of rule.byDay) {
      const matching: number[] = []
      for (let day = 1; day <= length; day += 1)
        if (new Date((first + day - 1) * DAY_MS).getUTCDay() === by.weekday)
          matching.push(day)
      if (by.nth === 0) days.push(...matching)
      else {
        const picked = by.nth > 0 ? matching[by.nth - 1] : matching.at(by.nth)
        if (picked !== undefined) days.push(picked)
      }
    }
  } else days = startDay <= length ? [startDay] : []
  return [...new Set(days)].toSorted((a, b) => a - b)
}

function applySetPos(rule: Rule, days: number[]): number[] {
  if (rule.bySetPos.length === 0) return days
  return rule.bySetPos
    .map(pos => (pos > 0 ? days[pos - 1] : days.at(pos)))
    .filter(day => day !== undefined)
    .toSorted((a, b) => a - b)
}

/**
 * Day numbers of the occurrences of a rule, in order, from the start day on; the caller stops
 * the walk. Occurrences keep the wall-clock time of the start.
 */
function* ruleDays(
  rule: Rule,
  start: Civil,
  endDay: number,
): Generator<number> {
  const startDay = dayNumber(start.year, start.month, start.day)
  const inMonths = (month: number) =>
    rule.byMonth.length === 0 || rule.byMonth.includes(month)
  if (rule.freq === 'DAILY') {
    for (let day = startDay; day <= endDay; day += rule.interval) {
      const date = new Date(day * DAY_MS)
      if (!inMonths(date.getUTCMonth() + 1)) continue
      if (
        rule.byMonthDay.length > 0 &&
        !daysOfMonth(
          rule,
          date.getUTCFullYear(),
          date.getUTCMonth() + 1,
          date.getUTCDate(),
          false,
        ).includes(date.getUTCDate())
      )
        continue
      if (
        rule.byDay.length > 0 &&
        !rule.byDay.some(by => by.weekday === date.getUTCDay())
      )
        continue
      yield day
    }
  }
  if (rule.freq === 'WEEKLY') {
    const weekdays =
      rule.byDay.length > 0
        ? rule.byDay.map(by => by.weekday)
        : [new Date(startDay * DAY_MS).getUTCDay()]
    // Weeks start on Monday (WKST=MO, the default).
    const monday =
      startDay - ((new Date(startDay * DAY_MS).getUTCDay() + 6) % 7)
    for (let week = monday; week <= endDay; week += 7 * rule.interval) {
      const days = weekdays
        .map(weekday => week + ((weekday + 6) % 7))
        .filter(day => inMonths(new Date(day * DAY_MS).getUTCMonth() + 1))
        .toSorted((a, b) => a - b)
      yield* applySetPos(rule, days)
    }
  }
  if (rule.freq === 'MONTHLY') {
    for (let index = 0; ; index += rule.interval) {
      const year = start.year + Math.floor((start.month - 1 + index) / 12)
      const month = ((start.month - 1 + index) % 12) + 1
      if (dayNumber(year, month, 1) > endDay) return
      if (!inMonths(month)) continue
      const days = daysOfMonth(rule, year, month, start.day, true)
      yield* applySetPos(rule, days).map(day => dayNumber(year, month, day))
    }
  }
  if (rule.freq === 'YEARLY') {
    const months = rule.byMonth.length > 0 ? rule.byMonth : [start.month]
    for (
      let year = start.year;
      dayNumber(year, 1, 1) <= endDay;
      year += rule.interval
    ) {
      const days = months
        .toSorted((a, b) => a - b)
        .flatMap(month =>
          daysOfMonth(rule, year, month, start.day, true).map(day =>
            dayNumber(year, month, day),
          ),
        )
      yield* applySetPos(rule, days)
    }
  }
}

/** One occurrence of an event, with its times as the owner sees them. */
export interface IcsInstance {
  event: IcsEvent
  allDay: boolean
  /** "YYYY-MM-DD" for a whole day, "YYYY-MM-DD HH:mm" otherwise, in the owner's zone. */
  start: string
  /** The last day for a whole-day event (inclusive), the end time otherwise. */
  end: string
  startMs: number
  endMs: number
}

/**
 * Occurrences of the events that overlap [fromMs, toMs), sorted by start. A moved instance
 * replaces the one it was moved from; cancelled ones are left out.
 */
export function expandEvents(
  events: IcsEvent[],
  fromMs: number,
  toMs: number,
  ownerZone: string,
): IcsInstance[] {
  // An excluded or moved instance is matched by its day, or by its instant: EXDATE may be
  // written in UTC for a series kept in a zone.
  const keyOf = (time: IcsTime) =>
    time.kind === 'date'
      ? time.date
      : String(epochOf(civilOf(time), time, ownerZone))
  const moved = new Map<string, Set<string>>()
  for (const event of events) {
    if (!event.recurrenceId) continue
    const keys = moved.get(event.uid) ?? new Set()
    keys.add(keyOf(event.recurrenceId))
    moved.set(event.uid, keys)
  }

  const instances: IcsInstance[] = []
  for (const event of events) {
    const start = civilOf(event.start)
    const allDay = event.start.kind === 'date'
    const firstStart = epochOf(start, event.start, ownerZone)
    if (firstStart === undefined) continue
    // The length of one occurrence: whole days for a whole-day event, milliseconds otherwise.
    let lengthDays = allDay ? 1 : 0
    let lengthMs = 0
    if (event.end) {
      const end = civilOf(event.end)
      if (allDay)
        lengthDays = Math.max(
          1,
          dayNumber(end.year, end.month, end.day) -
            dayNumber(start.year, start.month, start.day),
        )
      else
        lengthMs = Math.max(
          0,
          (epochOf(end, event.end, ownerZone) ?? firstStart) - firstStart,
        )
    } else if (event.duration) {
      const duration = parseDuration(event.duration)
      if (duration) {
        if (allDay) lengthDays = Math.max(1, duration.days)
        else lengthMs = Math.max(0, duration.days * DAY_MS + duration.ms)
      }
    }

    const skipped = new Set(event.exdates.map(keyOf))
    if (!event.recurrenceId)
      for (const key of moved.get(event.uid) ?? []) skipped.add(key)

    const add = (civil: Civil) => {
      if (event.status === 'CANCELLED') return
      const startMs = epochOf(civil, event.start, ownerZone)
      if (startMs === undefined) return
      if (skipped.has(allDay ? dateText(civil) : String(startMs))) return
      let endMs: number
      let startText: string
      let endText: string
      if (allDay) {
        const first = dayNumber(civil.year, civil.month, civil.day)
        const last = civilFromDayNumber(first + lengthDays - 1, civil)
        endMs =
          epochOf(
            civilFromDayNumber(first + lengthDays, civil),
            event.start,
            ownerZone,
          ) ?? startMs + lengthDays * DAY_MS
        startText = dateText(civil)
        endText = dateText(last)
      } else {
        endMs = startMs + lengthMs
        startText = formatZoned(startMs, ownerZone)
        endText = formatZoned(endMs, ownerZone)
      }
      // A zero-length event still shows at its moment.
      const overlaps =
        startMs < toMs &&
        (endMs > fromMs || (endMs === startMs && startMs >= fromMs))
      if (!overlaps) return
      instances.push({
        event,
        allDay,
        start: startText,
        end: endText,
        startMs,
        endMs,
      })
    }

    const rule =
      event.rrule && !event.recurrenceId ? parseRule(event.rrule) : undefined
    if (!rule) add(start)
    else {
      const untilMs = rule.until
        ? rule.until.kind === 'date'
          ? epochOf(
              { ...civilOf(rule.until), hour: 23, minute: 59, second: 59 },
              event.start,
              ownerZone,
            )
          : epochOf(civilOf(rule.until), rule.until, ownerZone)
        : undefined
      const startDay = dayNumber(start.year, start.month, start.day)
      const endDay = Math.floor(toMs / DAY_MS) + 1
      // Occurrences that end well before the window are only counted, not converted to instants.
      const earlyDay =
        Math.floor(fromMs / DAY_MS) -
        lengthDays -
        Math.ceil(lengthMs / DAY_MS) -
        2
      let produced = 0
      let steps = 0
      // DTSTART is always the first instance, whether or not the rule matches it.
      add(start)
      produced += 1
      for (const day of ruleDays(rule, start, endDay)) {
        steps += 1
        if (steps > MAX_STEPS) break
        if (day <= startDay) continue
        if (rule.count !== undefined && produced >= rule.count) break
        if (day < earlyDay) {
          if (untilMs !== undefined && day * DAY_MS > untilMs + DAY_MS) break
          produced += 1
          continue
        }
        const civil = civilFromDayNumber(day, start)
        const occurrence = epochOf(civil, event.start, ownerZone)
        if (occurrence === undefined) continue
        if (untilMs !== undefined && occurrence > untilMs) break
        if (occurrence >= toMs) break
        produced += 1
        add(civil)
      }
    }
    for (const rdate of event.rdates) add(civilOf(rdate))
  }
  return instances.toSorted((a, b) => a.startMs - b.startMs)
}

/** "YYYY-MM-DD" of an instant in a zone. */
export function dateIn(epochMs: number, zone: string): string {
  const w = wallClock(epochMs, zone)
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`
}
