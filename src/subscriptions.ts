import {
  createSdkMcpServer,
  type McpServerConfig,
  tool,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

import { isDayOff } from './holidays.ts'
import {
  decodeFeed,
  expandEvents,
  type IcsCalendar,
  type IcsInstance,
  parseIcs,
} from './ics.ts'
import { logger } from './log.ts'
import { zonedToEpoch } from './time.ts'

const log = logger('subscriptions')

/**
 * Calendars the owner is subscribed to, as an in-process MCP server.
 *
 * iCloud keeps a subscribed calendar as an empty collection whose `source` property
 * (calendarserver.org namespace) holds the feed address; clients download the events from
 * that address themselves, so the CalDAV tool lists such a calendar with no events. This server
 * finds the addresses over CalDAV, adds the ones from `.env`, downloads the feeds and expands
 * their events. It runs inside the gateway process, so the downloads go out from the server
 * and not through the sandbox of an agent.
 */

const CALDAV_ROOT = 'https://caldav.icloud.com/'
const FEED_TTL_MS = 60 * 60 * 1000
const DISCOVERY_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 20_000
const FEED_MAX_BYTES = 10_000_000
const MAX_REDIRECTS = 5
const RANGE_MAX_DAYS = 400
const USER_AGENT = 'assistant-calendar/1.0'

export interface SubscriptionAccount {
  username: string
  password: string
}

export interface SubscribedCalendar {
  /** Name from iCloud, or from the feed itself for an address from `.env`. */
  name: string | undefined
  /** The feed address, `webcal:` turned into `https:`. */
  url: string
  origin: 'icloud' | 'config'
}

/** `webcal://` and `webcals://` are https feeds with another scheme for the system to catch. */
export function feedUrl(address: string): string {
  return address.trim().replace(/^webcals?:\/\//i, 'https://')
}

// --- CalDAV discovery ---------------------------------------------------------------------

interface XmlNode {
  name: string
  children: XmlNode[]
  text: string
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (whole, code: string) => {
      if (code.startsWith('#x') || code.startsWith('#X'))
        return String.fromCodePoint(Number.parseInt(code.slice(2), 16))
      if (code.startsWith('#'))
        return String.fromCodePoint(Number(code.slice(1)))
      return ENTITIES[code.toLowerCase()] ?? whole
    },
  )
}

/** A tolerant reader of the WebDAV answers: element names lose their namespace prefixes. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#root', children: [], text: '' }
  const stack = [root]
  const token =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<[?!][\s\S]*?>|<(\/?)([^\s/>]+)[^>]*?(\/?)>|([^<]+)/g
  for (const match of xml.matchAll(token)) {
    const [, cdata, closing, tag, selfClosing, text] = match
    const top = stack.at(-1) ?? root
    if (cdata !== undefined) top.text += cdata
    else if (text !== undefined) top.text += decodeEntities(text)
    else if (tag) {
      const name = tag.slice(tag.indexOf(':') + 1).toLowerCase()
      if (closing) {
        if (stack.length > 1) stack.pop()
      } else {
        const node: XmlNode = { name, children: [], text: '' }
        top.children.push(node)
        if (!selfClosing) stack.push(node)
      }
    }
  }
  return root
}

function* descendants(node: XmlNode, name: string): Generator<XmlNode> {
  for (const child of node.children) {
    if (child.name === name) yield child
    yield* descendants(child, name)
  }
}

const firstDescendant = (node: XmlNode, name: string) =>
  descendants(node, name).next().value as XmlNode | undefined

interface DavResponse {
  href: string
  props: XmlNode[]
}

/** The `response` elements of a multistatus answer with their successful properties. */
export function multistatus(xml: string): DavResponse[] {
  return [...descendants(parseXml(xml), 'response')].map(response => ({
    href:
      response.children.find(child => child.name === 'href')?.text.trim() ?? '',
    props: response.children
      .filter(child => child.name === 'propstat')
      .filter(propstat => {
        const status = firstDescendant(propstat, 'status')?.text ?? ' 200 '
        return / 2\d\d /.test(status)
      })
      .flatMap(propstat =>
        propstat.children.filter(child => child.name === 'prop'),
      )
      .flatMap(prop => prop.children),
  }))
}

/** Subscribed calendars among the collections of a calendar home. */
export function subscribedFromHome(xml: string): SubscribedCalendar[] {
  return multistatus(xml).flatMap(response => {
    const prop = (name: string) =>
      response.props.find(property => property.name === name)
    const source = prop('source')
    const href = source
      ? (firstDescendant(source, 'href')?.text ?? source.text).trim()
      : ''
    if (!href) return []
    const name = prop('displayname')?.text.trim()
    return [
      {
        name: name === '' ? undefined : name,
        url: feedUrl(href),
        origin: 'icloud' as const,
      },
    ]
  })
}

const PRINCIPAL_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`

const HOME_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`

const COLLECTIONS_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:displayname/><d:resourcetype/><cs:source/></d:prop></d:propfind>`

type Fetch = typeof fetch

/**
 * PROPFIND that follows redirects itself: iCloud sends the client from caldav.icloud.com to the
 * server of the account, and fetch drops the authorization header on a redirect to another host.
 */
async function propfind(
  fetcher: Fetch,
  account: SubscriptionAccount,
  url: string,
  depth: '0' | '1',
  body: string,
): Promise<{ url: string; xml: string }> {
  const authorization = `Basic ${Buffer.from(`${account.username}:${account.password}`).toString('base64')}`
  let target = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each hop goes where the previous answer sent it
    const response = await fetcher(target, {
      method: 'PROPFIND',
      headers: {
        'Authorization': authorization,
        'Depth': depth,
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': USER_AGENT,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      target = new URL(location, target).toString()
      continue
    }
    if (response.status !== 207)
      throw new Error(
        `CalDAV answered ${String(response.status)} for ${new URL(target).pathname}`,
      )
    // oxlint-disable-next-line no-await-in-loop -- the loop ends here with the answer
    return { url: target, xml: await response.text() }
  }
  throw new Error('CalDAV redirected too many times')
}

/** Finds the subscribed calendars of an iCloud account and their feed addresses. */
export async function discoverSubscriptions(
  account: SubscriptionAccount,
  fetcher: Fetch = fetch,
  root = CALDAV_ROOT,
): Promise<SubscribedCalendar[]> {
  const principal = await propfind(fetcher, account, root, '0', PRINCIPAL_BODY)
  const principalHref = multistatus(principal.xml)
    .flatMap(response => response.props)
    .filter(prop => prop.name === 'current-user-principal')
    .map(prop => firstDescendant(prop, 'href')?.text.trim())
    .find(Boolean)
  if (!principalHref) throw new Error('CalDAV gave no principal')
  const home = await propfind(
    fetcher,
    account,
    new URL(principalHref, principal.url).toString(),
    '0',
    HOME_BODY,
  )
  const homeHref = multistatus(home.xml)
    .flatMap(response => response.props)
    .filter(prop => prop.name === 'calendar-home-set')
    .map(prop => firstDescendant(prop, 'href')?.text.trim())
    .find(Boolean)
  if (!homeHref) throw new Error('CalDAV gave no calendar home')
  const collections = await propfind(
    fetcher,
    account,
    new URL(homeHref, home.url).toString(),
    '1',
    COLLECTIONS_BODY,
  )
  return subscribedFromHome(collections.xml)
}

// --- Feeds --------------------------------------------------------------------------------

async function downloadFeed(fetcher: Fetch, url: string): Promise<IcsCalendar> {
  const response = await fetcher(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/calendar, */*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok)
    throw new Error(`the feed answered ${String(response.status)}`)
  const body = new Uint8Array(await response.arrayBuffer())
  if (body.length > FEED_MAX_BYTES) throw new Error('the feed is too large')
  const text = decodeFeed(body)
  if (!text.includes('BEGIN:VCALENDAR'))
    throw new Error('the address does not return a calendar')
  return parseIcs(text)
}

interface Cached<T> {
  at: number
  value: Promise<T>
}

/**
 * Feeds and discovered lists for every agent process of the gateway: a feed is downloaded once
 * an hour, however many sessions ask. A failed download is not kept.
 */
export class SubscriptionSource {
  private readonly feeds = new Map<string, Cached<IcsCalendar>>()
  private readonly discovered = new Map<string, Cached<SubscribedCalendar[]>>()
  private readonly fetcher: Fetch
  private readonly now: () => number

  constructor(fetcher: Fetch = fetch, now: () => number = Date.now) {
    this.fetcher = fetcher
    this.now = now
  }

  private cached<T>(
    map: Map<string, Cached<T>>,
    key: string,
    ttl: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const hit = map.get(key)
    if (hit && this.now() - hit.at < ttl) return hit.value
    const value = load()
    map.set(key, { at: this.now(), value })
    value.catch(() => {
      if (map.get(key)?.value === value) map.delete(key)
    })
    return value
  }

  feed(url: string): Promise<IcsCalendar> {
    return this.cached(this.feeds, url, FEED_TTL_MS, () =>
      downloadFeed(this.fetcher, url),
    )
  }

  /** Subscriptions found in iCloud and listed in `.env`, without repeats. */
  async calendars(
    account: SubscriptionAccount | undefined,
    configured: readonly string[],
  ): Promise<{ calendars: SubscribedCalendar[]; error?: string }> {
    let found: SubscribedCalendar[] = []
    let error: string | undefined
    if (account) {
      try {
        found = await this.cached(
          this.discovered,
          account.username,
          DISCOVERY_TTL_MS,
          () => discoverSubscriptions(account, this.fetcher),
        )
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason)
        log.warn('could not list the subscribed calendars in iCloud', { error })
      }
    }
    const seen = new Set(found.map(calendar => calendar.url))
    const extra = configured
      .map(feedUrl)
      .filter(url => !seen.has(url) && seen.add(url))
      .map(url => ({ name: undefined, url, origin: 'config' as const }))
    return { calendars: [...found, ...extra], error }
  }
}

// --- Tools --------------------------------------------------------------------------------

export interface SubscriptionEvent {
  title: string
  allDay: boolean
  start: string
  end: string
  location?: string
  categories?: string[]
  /** For a holiday feed: whether the day is a public day off; absent when unknown. */
  dayOff?: boolean
}

/** Events of one feed in the shape the tool gives them. */
export function describeInstances(
  calendar: IcsCalendar,
  instances: IcsInstance[],
): SubscriptionEvent[] {
  const holidays =
    calendar.region !== undefined ||
    calendar.events.some(event => event.appleSpecialDay !== undefined)
  return instances.map(instance => {
    const { event } = instance
    const described: SubscriptionEvent = {
      title: event.summary,
      allDay: instance.allDay,
      start: instance.start,
      end: instance.end,
    }
    if (event.location) described.location = event.location
    if (event.categories.length > 0) described.categories = event.categories
    if (holidays && instance.allDay) {
      const dayOff = isDayOff(
        instance.start,
        calendar.region,
        event.appleSpecialDay,
      )
      if (dayOff !== undefined) described.dayOff = dayOff
    }
    return described
  })
}

const WHEN = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/,
    'expected YYYY-MM-DD or YYYY-MM-DD HH:mm',
  )

/** The window of a request: a bare `to` date includes that whole day. */
export function requestWindow(
  from: string,
  to: string,
  zone: string,
): { fromMs: number; toMs: number } {
  const fromMs = zonedToEpoch(from, zone)
  const toStart = zonedToEpoch(to, zone)
  if (fromMs === undefined || toStart === undefined)
    throw new Error('from and to are dates in the owner time zone')
  let toMs = toStart
  if (!to.includes(' ')) {
    const [year = 0, month = 1, day = 1] = to.split('-').map(Number)
    const next = new Date(Date.UTC(year, month - 1, day + 1))
    toMs = zonedToEpoch(next.toISOString().slice(0, 10), zone) ?? toStart
  }
  if (toMs <= fromMs) throw new Error('to comes before from')
  if (toMs - fromMs > RANGE_MAX_DAYS * 86_400_000)
    throw new Error(`the window is longer than ${String(RANGE_MAX_DAYS)} days`)
  return { fromMs, toMs }
}

interface ToolResult {
  [key: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

function reply<Args>(
  handler: (args: Args) => Promise<string>,
): (args: Args) => Promise<ToolResult> {
  return async args => {
    try {
      return { content: [{ type: 'text', text: await handler(args) }] }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        content: [{ type: 'text', text: `Error: ${reason}` }],
        isError: true,
      }
    }
  }
}

const json = (value: unknown) => JSON.stringify(value)

export interface SubscriptionSettings {
  account: SubscriptionAccount | undefined
  /** Feed addresses from `.env`. */
  configured: readonly string[]
  timezone: string
}

/** The MCP server over the subscriptions of one realm. */
export function subscriptionsServer(
  source: SubscriptionSource,
  settings: SubscriptionSettings,
): McpServerConfig {
  const named = async () => {
    const { calendars, error } = await source.calendars(
      settings.account,
      settings.configured,
    )
    const feeds = await Promise.all(
      calendars.map(async calendar => {
        try {
          const feed = await source.feed(calendar.url)
          return {
            calendar,
            name: calendar.name ?? feed.name ?? new URL(calendar.url).hostname,
            feed,
          }
        } catch (reason) {
          return {
            calendar,
            name: calendar.name ?? new URL(calendar.url).hostname,
            error: reason instanceof Error ? reason.message : String(reason),
          }
        }
      }),
    )
    return { feeds, error }
  }

  return createSdkMcpServer({
    name: 'subscriptions',
    version: '1.0.0',
    tools: [
      tool(
        'list_calendars',
        'Lists the calendars the owner is subscribed to (sport fixtures, holidays and other feeds): the ones found in iCloud and the ones from the configuration, with the feed address, the country of a holiday feed and how many events it holds.',
        {},
        reply(async () => {
          const { feeds, error } = await named()
          return [
            ...(error ? [json({ icloudError: error })] : []),
            ...feeds.map(item =>
              json({
                name: item.name,
                url: item.calendar.url,
                origin: item.calendar.origin,
                region: item.feed?.region,
                events: item.feed?.events.length,
                error: item.error,
              }),
            ),
          ].join('\n')
        }),
      ),
      tool(
        'list_events',
        'Events of the subscribed calendars in a window, with recurrences expanded, sorted by start; times are in the owner time zone. Each line names its calendar. Events of a holiday feed carry `dayOff`: true for a public non-working holiday, false for an observance or a working day; absent when unknown.',
        {
          from: WHEN.describe(
            'Start of the window in the owner time zone, YYYY-MM-DD or YYYY-MM-DD HH:mm',
          ),
          to: WHEN.describe(
            'End of the window in the owner time zone; a bare date includes that whole day',
          ),
          calendars: z
            .array(z.string().min(1))
            .optional()
            .describe(
              'Names of the calendars to read, as `list_calendars` gives them; all by default',
            ),
          days_off_only: z
            .boolean()
            .default(false)
            .describe('Give only the days off of holiday feeds'),
        },
        reply(async ({ from, to, calendars, days_off_only }) => {
          const { fromMs, toMs } = requestWindow(from, to, settings.timezone)
          const wanted = calendars?.map(name => name.trim().toLowerCase())
          const { feeds, error } = await named()
          const lines: string[] = []
          if (error) lines.push(json({ icloudError: error }))
          const picked = feeds.filter(
            item => !wanted || wanted.includes(item.name.toLowerCase()),
          )
          if (wanted && picked.length < wanted.length) {
            const known = new Set(picked.map(item => item.name.toLowerCase()))
            const missing = wanted.filter(name => !known.has(name))
            lines.push(json({ unknownCalendars: missing }))
          }
          const events: (SubscriptionEvent & { calendar: string })[] = []
          for (const item of picked) {
            if (!item.feed) {
              lines.push(json({ calendar: item.name, error: item.error }))
              continue
            }
            const instances = expandEvents(
              item.feed.events,
              fromMs,
              toMs,
              settings.timezone,
            )
            for (const event of describeInstances(item.feed, instances))
              if (!days_off_only || event.dayOff === true)
                events.push({ calendar: item.name, ...event })
          }
          events.sort((a, b) => a.start.localeCompare(b.start))
          lines.push(...events.map(json))
          if (events.length === 0) lines.push(json({ events: 0 }))
          return lines.join('\n')
        }),
      ),
    ],
  })
}
