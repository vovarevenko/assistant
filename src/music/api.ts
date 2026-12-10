import { logger } from '../log.ts'
import {
  ACCOUNT_LIFETIME_MS,
  type MusicAccount,
  type MusicAccounts,
} from './accounts.ts'
import { type DeveloperTokens, MusicSetupError } from './developer.ts'

const log = logger('music')

export const API_ORIGIN = 'https://api.music.apple.com'

/** What the agent does when its realm has no Apple Music account yet. */
const CONNECT_HINT =
  'Call `connect` and give the owner the link: they open it in a browser and sign in with the Apple ID that has the Apple Music subscription (a family plan works too).'

/** The realm has no usable Apple Music account: the owner signs in, the administrator has nothing to do. */
export class MusicNotConnectedError extends Error {}

type Query = Record<string, string | number | undefined>

interface RequestInput {
  method?: 'GET' | 'POST'
  query?: Query
  body?: unknown
  /** The Music User Token of the realm, for the `/v1/me` endpoints. */
  userToken?: string
}

export interface AppleMusicDeps {
  developer: DeveloperTokens
  accounts: MusicAccounts
  /** Address of the gateway from outside: the sign-in page lives there. */
  baseUrl: string
  fetch?: typeof fetch
}

/**
 * Apple Music for every realm of the instance. The gateway makes every request itself, with
 * the developer token of the instance and the user token of the realm that asks: nothing of
 * either reaches an agent, and the sandbox of the agents needs no way to Apple.
 */
export class AppleMusic {
  readonly accounts: MusicAccounts
  readonly developer: DeveloperTokens
  readonly baseUrl: string
  private readonly fetch: typeof fetch

  constructor(deps: AppleMusicDeps) {
    this.developer = deps.developer
    this.accounts = deps.accounts
    this.baseUrl = deps.baseUrl
    this.fetch = deps.fetch ?? globalThis.fetch
  }

  /** A one-time sign-in link that connects the Apple Music account of whoever opens it to `realm`. */
  connectUrl(realm: string): string {
    const code = this.accounts.createLink(realm)
    return `${this.baseUrl}/music/connect?code=${code}`
  }

  /** The account of a realm, or an error that tells the agent how to connect one. */
  account(realm: string): MusicAccount {
    const account = this.accounts.get(realm)
    if (!account)
      throw new MusicNotConnectedError(
        `Apple Music is not connected in this realm. ${CONNECT_HINT}`,
      )
    return account
  }

  /** The catalog of the storefront of the realm's account. */
  catalog(realm: string, path: string, query: Query = {}): Promise<unknown> {
    const { storefront } = this.account(realm)
    return this.request(
      `/v1/catalog/${encodeURIComponent(storefront)}${path}`,
      { query },
    )
  }

  /** An endpoint under `/v1/me` with the realm's own user token. */
  me(
    realm: string,
    path: string,
    input: Omit<RequestInput, 'userToken'> = {},
  ): Promise<unknown> {
    const { token } = this.account(realm)
    return this.request(`/v1/me${path}`, { ...input, userToken: token })
  }

  /**
   * Checks a user token the sign-in page brought and finds its storefront. A token Apple does
   * not accept is not stored.
   */
  async storefrontOf(userToken: string): Promise<string> {
    const answer = (await this.request('/v1/me/storefront', {
      userToken,
    })) as { data?: { id?: string }[] }
    const id = answer.data?.[0]?.id
    if (!id) throw new Error('Apple Music returned no storefront')
    return id
  }

  /** When the token of the realm is expected to run out, ms since the epoch. */
  expectedExpiry(account: MusicAccount): number {
    return account.connectedAt + ACCOUNT_LIFETIME_MS
  }

  private async request(path: string, input: RequestInput): Promise<unknown> {
    const url = new URL(path, API_ORIGIN)
    for (const [name, value] of Object.entries(input.query ?? {}))
      if (value !== undefined) url.searchParams.set(name, String(value))
    let response = await this.send(url, input)
    // A developer token Apple refuses may be one signed before the key file was replaced.
    if (response.status === 401) {
      this.developer.invalidate()
      response = await this.send(url, input)
    }
    return this.answer(response, input.userToken !== undefined)
  }

  private send(url: URL, input: RequestInput): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.developer.api()}`,
    }
    if (input.userToken) headers['Music-User-Token'] = input.userToken
    if (input.body !== undefined) headers['Content-Type'] = 'application/json'
    return this.fetch(url, {
      method: input.method ?? 'GET',
      headers,
      body: input.body === undefined ? undefined : JSON.stringify(input.body),
      signal: AbortSignal.timeout(30_000),
    })
  }

  private async answer(
    response: Response,
    withUser: boolean,
  ): Promise<unknown> {
    const text = await response.text()
    if (response.ok) return text ? (JSON.parse(text) as unknown) : {}
    log.warn('apple music request failed', {
      status: response.status,
      body: text.slice(0, 300),
    })
    if (response.status === 401)
      throw new MusicSetupError(
        'Apple Music refused the developer token: the Team ID, the Key ID or the key do not match, the key was revoked, or MusicKit is off for it',
      )
    if (response.status === 403 && withUser)
      throw new MusicNotConnectedError(
        `Apple Music refused the token of this realm: it lives about six months, and signing out or ending the subscription revokes it earlier. ${CONNECT_HINT}`,
      )
    if (response.status === 429)
      throw new Error('Apple Music limits the rate of requests: try later')
    throw new Error(
      `Apple Music answered ${String(response.status)}: ${text.slice(0, 300)}`,
    )
  }
}
