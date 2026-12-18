import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'

import { classifyAssistantCall } from '../src/agent/permissions.ts'
import { easterSunday, isDayOff } from '../src/holidays.ts'
import { decodeFeed, expandEvents, parseIcs } from '../src/ics.ts'
import {
  describeInstances,
  discoverSubscriptions,
  feedUrl,
  requestWindow,
  subscribedFromHome,
  SubscriptionSource,
} from '../src/subscriptions.ts'

const ZONE = 'Europe/Madrid'

const feed = (...lines: string[]) => [...lines, ''].join('\r\n')

/** Starts and titles of the instances of a feed within a window of dates in ZONE. */
function occurrences(text: string, from: string, to: string): string[] {
  const calendar = parseIcs(text)
  const { fromMs, toMs } = requestWindow(from, to, ZONE)
  return expandEvents(calendar.events, fromMs, toMs, ZONE).map(
    instance => `${instance.start} ${instance.event.summary}`,
  )
}

// A shortened Apple holiday feed in the shape calendars.icloud.com serves it.
const SPAIN = feed(
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:icalendar-ruby',
  'X-WR-CALNAME:Festivos en España',
  'X-APPLE-LANGUAGE:es',
  'X-APPLE-REGION:ES',
  'BEGIN:VEVENT',
  'UID:new-year',
  'DTSTART;VALUE=DATE:20240101',
  'SUMMARY;LANGUAGE=es:Año Nuevo',
  'RRULE:FREQ=YEARLY;COUNT=6',
  'CATEGORIES:Día festivo',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:good-friday-2026',
  'DTSTART;VALUE=DATE:20260403',
  'SUMMARY;LANGUAGE=es:Viernes Santo',
  'CATEGORIES:Día festivo',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:easter-monday-2026',
  'DTSTART;VALUE=DATE:20260406',
  'DESCRIPTION:Esta festividad no es de ámbito nacional\\; puede que en tu reg',
  ' ión no se celebre.',
  'SUMMARY;LANGUAGE=es:Lunes de Pascua',
  'CATEGORIES:Día festivo',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:san-juan',
  'DTSTART;VALUE=DATE:20240624',
  'SUMMARY;LANGUAGE=es:San Juan',
  'RRULE:FREQ=YEARLY;COUNT=6',
  'CATEGORIES:Día festivo',
  'END:VEVENT',
  'END:VCALENDAR',
)

test('a feed is read with its name, region, folded lines and escapes', () => {
  const calendar = parseIcs(SPAIN)
  assert.equal(calendar.name, 'Festivos en España')
  assert.equal(calendar.region, 'ES')
  assert.equal(calendar.events.length, 4)
  const monday = calendar.events.find(
    event => event.uid === 'easter-monday-2026',
  )
  assert.ok(monday)
  assert.equal(
    monday.description,
    'Esta festividad no es de ámbito nacional; puede que en tu región no se celebre.',
  )
  assert.deepEqual(monday.categories, ['Día festivo'])
  assert.deepEqual(monday.start, { kind: 'date', date: '2026-04-06' })
})

test('a gzipped feed, as Apple sends it, is unpacked', () => {
  assert.equal(decodeFeed(gzipSync(SPAIN)), SPAIN)
  assert.equal(decodeFeed(Buffer.from(SPAIN)), SPAIN)
})

test('webcal addresses are fetched over https', () => {
  assert.equal(
    feedUrl('webcal://calendars.example.com/holidays/es_es.ics'),
    'https://calendars.example.com/holidays/es_es.ics',
  )
  assert.equal(
    feedUrl('https://calendars.example.com/a.ics'),
    'https://calendars.example.com/a.ics',
  )
})

test('a yearly rule repeats until its count runs out', () => {
  assert.deepEqual(occurrences(SPAIN, '2026-01-01', '2026-01-01'), [
    '2026-01-01 Año Nuevo',
  ])
  assert.deepEqual(occurrences(SPAIN, '2029-01-01', '2029-01-01'), [
    '2029-01-01 Año Nuevo',
  ])
  // COUNT=6 from 2024 ends with 2029.
  assert.deepEqual(occurrences(SPAIN, '2030-01-01', '2030-12-31'), [])
})

test('only public non-working holidays of a holiday feed are days off', () => {
  const calendar = parseIcs(SPAIN)
  const { fromMs, toMs } = requestWindow('2026-01-01', '2026-12-31', ZONE)
  const events = describeInstances(
    calendar,
    expandEvents(calendar.events, fromMs, toMs, ZONE),
  )
  assert.deepEqual(
    events.map(event => [event.start, event.title, event.dayOff]),
    [
      ['2026-01-01', 'Año Nuevo', true],
      ['2026-04-03', 'Viernes Santo', true],
      // Regional holidays are not days off for the country.
      ['2026-04-06', 'Lunes de Pascua', false],
      ['2026-06-24', 'San Juan', false],
    ],
  )
})

test('Russian holidays: the days of the Labour Code are off, observances are not', () => {
  for (const date of [
    '2026-01-01',
    '2026-01-05',
    '2026-01-07',
    '2026-01-08',
    '2026-02-23',
    '2026-03-08',
    '2026-05-01',
    '2026-05-09',
    '2026-06-12',
    '2026-11-04',
  ])
    assert.equal(isDayOff(date, 'RU', undefined), true, date)
  for (const date of [
    '2026-01-14', // Старый Новый год
    '2026-01-25', // Татьянин день
    '2026-04-01', // День смеха
    '2026-04-12', // День космонавтики
    '2026-12-12', // День Конституции, a working day since 2005
    '2027-12-31', // a possible transfer, not a holiday
  ])
    assert.equal(isDayOff(date, 'RU', undefined), false, date)
})

test('Spanish national holidays are off, Good Friday moves with Easter', () => {
  for (const date of [
    '2026-01-06',
    '2026-04-03',
    '2027-03-26',
    '2026-08-15',
    '2026-10-12',
    '2026-11-01',
    '2026-12-06',
    '2026-12-08',
    '2026-12-25',
  ])
    assert.equal(isDayOff(date, 'ES', undefined), true, date)
  for (const date of ['2026-04-05', '2026-04-06', '2026-06-24', '2026-12-26'])
    assert.equal(isDayOff(date, 'ES', undefined), false, date)
})

test("Apple's own day-off mark wins, and an unknown country stays unknown", () => {
  assert.equal(isDayOff('2026-10-01', 'CN', 'WORK-HOLIDAY'), true)
  assert.equal(isDayOff('2026-09-27', 'CN', 'ALTERNATE-WORKDAY'), false)
  assert.equal(isDayOff('2026-01-01', 'RU', 'ALTERNATE-WORKDAY'), false)
  assert.equal(isDayOff('2026-07-04', 'US', undefined), undefined)
  assert.equal(isDayOff('2026-07-04', undefined, undefined), undefined)
})

test('Western Easter falls where the church calendar puts it', () => {
  assert.equal(easterSunday(2024), '03-31')
  assert.equal(easterSunday(2025), '04-20')
  assert.equal(easterSunday(2026), '04-05')
  assert.equal(easterSunday(2027), '03-28')
  assert.equal(easterSunday(2038), '04-25')
})

const FIXTURES = feed(
  'BEGIN:VCALENDAR',
  'X-WR-CALNAME:Football Club',
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Madrid',
  'BEGIN:STANDARD',
  'DTSTART:19701025T030000',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:match-1',
  'DTSTART:20261220T200000Z',
  'DTEND:20261220T220000Z',
  'SUMMARY:Club - Rivals',
  'LOCATION:Stadium\\, City',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:training',
  'DTSTART;TZID=Europe/Madrid:20260319T200000',
  'DURATION:PT1H30M',
  'RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20260416T190000Z',
  'EXDATE;TZID=Europe/Madrid:20260402T200000',
  'SUMMARY:Training',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:training',
  'RECURRENCE-ID;TZID=Europe/Madrid:20260409T200000',
  'DTSTART;TZID=Europe/Madrid:20260410T180000',
  'DTEND;TZID=Europe/Madrid:20260410T193000',
  'SUMMARY:Training (moved)',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:cancelled',
  'DTSTART:20261221T200000Z',
  'STATUS:CANCELLED',
  'SUMMARY:Called off',
  'END:VEVENT',
  'END:VCALENDAR',
)

test('times are given in the owner zone, and events of a sport feed carry no day-off mark', () => {
  const calendar = parseIcs(FIXTURES)
  const { fromMs, toMs } = requestWindow('2026-12-20', '2026-12-21', ZONE)
  const events = describeInstances(
    calendar,
    expandEvents(calendar.events, fromMs, toMs, ZONE),
  )
  assert.deepEqual(events, [
    {
      title: 'Club - Rivals',
      allDay: false,
      start: '2026-12-20 21:00',
      end: '2026-12-20 23:00',
      location: 'Stadium, City',
    },
  ])
})

test('a weekly series keeps its local time across the DST change, skips EXDATE and follows a moved instance', () => {
  assert.deepEqual(occurrences(FIXTURES, '2026-03-01', '2026-04-30'), [
    '2026-03-19 20:00 Training',
    '2026-03-26 20:00 Training', // after the switch to summer time on 29 March: still 20:00
    '2026-04-10 18:00 Training (moved)',
    '2026-04-16 20:00 Training', // UNTIL 19:00Z is 21:00 local, so this one is in
  ])
})

test('monthly rules: nth weekday from the end, month days and set positions', () => {
  const rules = feed(
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:last-friday',
    'DTSTART;VALUE=DATE:20260130',
    'RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=4',
    'SUMMARY:Last Friday',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:last-workday',
    'DTSTART;VALUE=DATE:20260130',
    'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3',
    'SUMMARY:Last workday',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:every-other-day',
    'DTSTART;VALUE=DATE:20260201',
    'RRULE:FREQ=DAILY;INTERVAL=10;UNTIL=20260221',
    'SUMMARY:Every ten days',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:thirty-first',
    'DTSTART;VALUE=DATE:20260131',
    'RRULE:FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3',
    'SUMMARY:31st',
    'END:VEVENT',
    'END:VCALENDAR',
  )
  assert.deepEqual(occurrences(rules, '2026-01-01', '2026-12-31'), [
    '2026-01-30 Last Friday',
    '2026-01-30 Last workday',
    '2026-01-31 31st',
    '2026-02-01 Every ten days',
    '2026-02-11 Every ten days',
    '2026-02-21 Every ten days',
    '2026-02-27 Last Friday',
    '2026-02-27 Last workday',
    '2026-03-27 Last Friday',
    '2026-03-31 Last workday',
    '2026-03-31 31st',
    '2026-04-24 Last Friday',
    '2026-05-31 31st',
  ])
})

test('a multi-day event shows on every day it covers and ends on its last day', () => {
  const trip = feed(
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:trip',
    'DTSTART;VALUE=DATE:20261224',
    'DTEND;VALUE=DATE:20261227',
    'SUMMARY:Trip',
    'END:VEVENT',
    'END:VCALENDAR',
  )
  const calendar = parseIcs(trip)
  const { fromMs, toMs } = requestWindow('2026-12-26', '2026-12-31', ZONE)
  const [instance] = expandEvents(calendar.events, fromMs, toMs, ZONE)
  assert.ok(instance)
  assert.equal(instance.start, '2026-12-24')
  assert.equal(instance.end, '2026-12-26')
  assert.deepEqual(occurrences(trip, '2026-12-27', '2026-12-31'), [])
})

test('the window takes a bare end date whole and refuses a reversed one', () => {
  const { fromMs, toMs } = requestWindow('2026-12-18', '2026-12-18', ZONE)
  assert.equal(toMs - fromMs, 86_400_000)
  assert.throws(() => requestWindow('2026-12-18', '2026-12-17', ZONE), /before/)
  assert.throws(() => requestWindow('2026-01-01', '2028-01-01', ZONE), /longer/)
})

// --- CalDAV ---------------------------------------------------------------------------------

const HOME = `<?xml version="1.0" encoding="UTF-8"?>
<multistatus xmlns="DAV:">
  <response>
    <href>/123/calendars/home/</href>
    <propstat>
      <prop>
        <displayname>Home</displayname>
        <resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
    <propstat>
      <prop><source xmlns="http://calendarserver.org/ns/"/></prop>
      <status>HTTP/1.1 404 Not Found</status>
    </propstat>
  </response>
  <response>
    <href>/123/calendars/ABC-DEF/</href>
    <propstat>
      <prop>
        <displayname>Football Club</displayname>
        <resourcetype><collection/><subscribed xmlns="http://calendarserver.org/ns/"/></resourcetype>
        <source xmlns="http://calendarserver.org/ns/"><href xmlns="DAV:">webcal://ics.example.com/club.ics?token=a&amp;b=1</href></source>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
  <response>
    <href>/123/calendars/HOL/</href>
    <propstat>
      <prop>
        <D:displayname xmlns:D="DAV:">Праздники России</D:displayname>
        <CS:source xmlns:CS="http://calendarserver.org/ns/"><D:href xmlns:D="DAV:">https://calendars.example.com/holidays/ru_ru.ics/</D:href></CS:source>
      </prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
  </response>
</multistatus>`

test('subscribed calendars are found by their source address, whatever the prefixes', () => {
  assert.deepEqual(subscribedFromHome(HOME), [
    {
      name: 'Football Club',
      url: 'https://ics.example.com/club.ics?token=a&b=1',
      origin: 'icloud',
    },
    {
      name: 'Праздники России',
      url: 'https://calendars.example.com/holidays/ru_ru.ics/',
      origin: 'icloud',
    },
  ])
})

const multistatusWith = (prop: string) =>
  `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop>${prop}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`

const answer = (
  status: number,
  body = '',
  headers: Record<string, string> = {},
) => Promise.resolve(new Response(body, { status, headers }))

/** A CalDAV server that sends the client to the account's own host, as iCloud does. */
function fakeIcloud(
  calls: { url: string; auth: string | null }[],
): typeof fetch {
  return (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    const headers = new Headers(init?.headers)
    calls.push({ url, auth: headers.get('authorization') })
    if (url === 'https://caldav.example.com/')
      return answer(301, '', { Location: 'https://p01-caldav.example.com/' })
    if (url === 'https://p01-caldav.example.com/')
      return answer(
        207,
        multistatusWith(
          '<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>',
        ),
      )
    if (url === 'https://p01-caldav.example.com/123/principal/')
      return answer(
        207,
        multistatusWith(
          '<c:calendar-home-set xmlns:c="urn:ietf:params:xml:ns:caldav"><d:href>https://p02-caldav.example.com:443/123/calendars/</d:href></c:calendar-home-set>',
        ),
      )
    if (url === 'https://p02-caldav.example.com/123/calendars/')
      return answer(207, HOME)
    return answer(404)
  }
}

test('discovery follows the redirects of iCloud with the credentials and reaches the calendar home', async () => {
  const calls: { url: string; auth: string | null }[] = []
  const found = await discoverSubscriptions(
    { username: 'me@example.com', password: 'pw' },
    fakeIcloud(calls),
    'https://caldav.example.com/',
  )
  assert.deepEqual(
    found.map(calendar => calendar.name),
    ['Football Club', 'Праздники России'],
  )
  const auth = `Basic ${Buffer.from('me@example.com:pw').toString('base64')}`
  assert.ok(calls.every(call => call.auth === auth))
  assert.deepEqual(
    calls.map(call => call.url),
    [
      'https://caldav.example.com/',
      'https://p01-caldav.example.com/',
      'https://p01-caldav.example.com/123/principal/',
      'https://p02-caldav.example.com/123/calendars/',
    ],
  )
})

test('a feed is downloaded once an hour and a failed download is tried again', async () => {
  let now = 0
  let downloads = 0
  let fail = true
  const source = new SubscriptionSource(
    () => {
      downloads += 1
      if (fail) return Promise.resolve(new Response('', { status: 503 }))
      return Promise.resolve(new Response(gzipSync(SPAIN), { status: 200 }))
    },
    () => now,
  )
  const url = 'https://calendars.example.com/holidays/es_es.ics'
  await assert.rejects(source.feed(url), /503/)
  fail = false
  assert.equal((await source.feed(url)).name, 'Festivos en España')
  await source.feed(url)
  assert.equal(downloads, 2)
  now += 61 * 60 * 1000
  await source.feed(url)
  assert.equal(downloads, 3)
})

test('addresses from the configuration join the found ones without repeats', async () => {
  const source = new SubscriptionSource(fakeIcloud([]))
  const { calendars } = await source.calendars(undefined, [
    'webcal://calendars.example.com/holidays/es_es.ics',
    'https://calendars.example.com/holidays/es_es.ics',
  ])
  assert.deepEqual(calendars, [
    {
      name: undefined,
      url: 'https://calendars.example.com/holidays/es_es.ics',
      origin: 'config',
    },
  ])
})

test('reading subscribed calendars needs no confirmation', () => {
  assert.equal(
    classifyAssistantCall('mcp__subscriptions__list_calendars'),
    'allow',
  )
  assert.equal(
    classifyAssistantCall('mcp__subscriptions__list_events'),
    'allow',
  )
  assert.equal(classifyAssistantCall('mcp__subscriptions__refresh'), 'ask')
})
