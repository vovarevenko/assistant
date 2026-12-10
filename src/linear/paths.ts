import { type Config, MAIN_REALM } from '../config.ts'

/** What the gateway serves to a Linear application: its webhook and the two steps of the installation. */
export type LinearEndpoint = 'webhook' | 'oauth/start' | 'oauth/callback'

const ENDPOINTS: readonly LinearEndpoint[] = [
  'webhook',
  'oauth/start',
  'oauth/callback',
]

/** A realm number as it stands in a path: the number of its realm file. */
const REALM_SEGMENT = /^[1-9]\d{0,2}$/

/**
 * The path of an endpoint for the Linear application of a realm. Each realm has an application
 * of its own, in its own workspace: the main realm keeps the paths it had before realms got a
 * tracker, so an application already installed needs no change, and another realm adds its
 * number, `/linear/webhook/2`.
 */
export function linearPath(realm: string, endpoint: LinearEndpoint): string {
  return realm === MAIN_REALM
    ? `/linear/${endpoint}`
    : `/linear/${endpoint}/${realm}`
}

/** The public address of an endpoint for the Linear application of the realm of `config`. */
export function linearUrl(config: Config, endpoint: LinearEndpoint): string {
  return `${config.http.baseUrl}${linearPath(config.realm, endpoint)}`
}

/** The endpoint and the realm a request path names, or nothing when it is not a Linear path. */
export function linearRoute(
  pathname: string,
): { endpoint: LinearEndpoint; realm: string } | undefined {
  for (const endpoint of ENDPOINTS) {
    const base = `/linear/${endpoint}`
    if (pathname === base) return { endpoint, realm: MAIN_REALM }
    if (!pathname.startsWith(`${base}/`)) continue
    const realm = pathname.slice(base.length + 1)
    return REALM_SEGMENT.test(realm) ? { endpoint, realm } : undefined
  }
  return undefined
}
