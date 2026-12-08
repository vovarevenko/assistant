import { lookup as dnsLookup } from 'node:dns'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'

/**
 * Unsubscribing from a mailing by its List-Unsubscribe header (RFC 2369, RFC 8058).
 *
 * The header comes from the sender, so the address in it is untrusted: only https is
 * followed, and a request never reaches a private, loopback or link-local address, whether
 * the host is named by an address, resolves to one, or a redirect leads to one. Mailto
 * addresses are skipped: the gateway has no SMTP.
 */

export interface UnsubscribeTarget {
  method: 'POST' | 'GET'
  url: URL
}

export interface UnsubscribeResult {
  method: 'POST' | 'GET'
  /** Host of the address that gave the final answer. */
  host: string
  status: number
  ok: boolean
}

export interface SentRequest {
  status: number
  location?: string
}

/** Sends one request without following redirects; injected so that tests need no network. */
export type Send = (
  method: 'POST' | 'GET',
  url: URL,
  body?: string,
) => Promise<SentRequest>

const ONE_CLICK_BODY = 'List-Unsubscribe=One-Click'
const ONE_CLICK_MARK = /(^|[\s;,])List-Unsubscribe=One-Click($|[\s;,])/i
const REDIRECT_LIMIT = 5
const REQUEST_TIMEOUT_MS = 15_000

/** Every `<…>` entry of a List-Unsubscribe value, in the order of the header. */
export function unsubscribeUris(header: string): string[] {
  return [...header.matchAll(/<([^<>]*)>/g)]
    .map(match => (match[1] ?? '').trim())
    .filter(uri => uri.length > 0)
}

/**
 * What to do for the header, or why nothing can be done. One-click POST wins when the sender
 * declares it; otherwise the first https address is fetched with GET.
 */
export function pickUnsubscribe(
  listUnsubscribe: string | undefined,
  listUnsubscribePost: string | undefined,
): UnsubscribeTarget | { error: string } {
  if (!listUnsubscribe) return { error: 'The message has no List-Unsubscribe' }
  const urls: URL[] = []
  for (const uri of unsubscribeUris(listUnsubscribe)) {
    try {
      const url = new URL(uri)
      if (url.protocol === 'https:') urls.push(url)
    } catch {
      // Not a URL (for example a malformed entry): skipped like a mailto address.
    }
  }
  const [url] = urls
  if (!url)
    return {
      error:
        'List-Unsubscribe has no https address (only mailto, which cannot be used: no SMTP)',
    }
  const oneClick = ONE_CLICK_MARK.test(listUnsubscribePost ?? '')
  return { method: oneClick ? 'POST' : 'GET', url }
}

// --- Addresses the gateway must not reach -------------------------------------------------

const PRIVATE = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  PRIVATE.addSubnet(net, prefix, 'ipv6')

const MAPPED_IPV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i

/** True for an address on the public internet. */
export function isPublicAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '')
  const mapped = MAPPED_IPV4.exec(host)?.[1]
  if (mapped) return isPublicAddress(mapped)
  const family = isIP(host)
  if (family === 0) return false
  return !PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

function assertReachable(url: URL): void {
  if (url.protocol !== 'https:') throw new Error('Only https is followed')
  if (url.username || url.password)
    throw new Error('An address with credentials is not followed')
  const host = url.hostname
  if (isIP(host.replace(/^\[|\]$/g, '')) !== 0 && !isPublicAddress(host))
    throw new Error('The address is not on the public internet')
  if (host === 'localhost' || host.endsWith('.localhost'))
    throw new Error('The address is not on the public internet')
}

/** A DNS lookup that refuses names resolving to a non-public address, against DNS rebinding. */
const guardedLookup: NonNullable<Parameters<typeof request>[1]>['lookup'] = (
  hostname,
  options,
  callback,
) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, '', 0)
      return
    }
    const list = addresses as { address: string; family: number }[]
    if (!list.length || list.some(entry => !isPublicAddress(entry.address))) {
      callback(new Error('The address is not on the public internet'), '', 0)
      return
    }
    if (options.all) {
      ;(callback as unknown as (e: null, a: typeof list) => void)(null, list)
      return
    }
    const [first] = list
    callback(null, first?.address ?? '', first?.family ?? 4)
  })
}

/** The real `Send`: one https request through the guarded lookup, the body of the reply dropped. */
export const sendHttps: Send = async (method, url, body) =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        lookup: guardedLookup,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          'user-agent': 'assistant-unsubscribe',
          ...(body === undefined
            ? {}
            : {
                'content-type': 'application/x-www-form-urlencoded',
                'content-length': Buffer.byteLength(body),
              }),
        },
      },
      response => {
        const location = response.headers.location
        response.destroy()
        resolve({ status: response.statusCode ?? 0, location })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('The unsubscribe service did not answer in time'))
    })
    req.on('error', reject)
    req.end(body)
  })

/** Performs the unsubscription, following a few redirects and checking each hop. */
export async function performUnsubscribe(
  target: UnsubscribeTarget,
  send: Send = sendHttps,
): Promise<UnsubscribeResult> {
  let { method, url } = target
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop += 1) {
    assertReachable(url)
    const body = method === 'POST' ? ONE_CLICK_BODY : undefined
    // oxlint-disable-next-line no-await-in-loop -- each hop depends on the previous answer
    const { status, location } = await send(method, url, body)
    if (status >= 300 && status < 400 && location) {
      // 301–303 turn the request into a GET, 307 and 308 repeat it as it was.
      if (status <= 303) method = 'GET'
      url = new URL(location, url)
      continue
    }
    return {
      method,
      host: url.host,
      status,
      ok: status >= 200 && status < 300,
    }
  }
  throw new Error('Too many redirects')
}
