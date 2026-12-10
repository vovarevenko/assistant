import { randomBytes } from 'node:crypto'

import { type Config, MAIN_REALM } from '../config.ts'
import { logger } from '../log.ts'
import type { Store } from '../store.ts'
import { linearPath, linearUrl } from './paths.ts'

const log = logger('linear-auth')
const TOKEN_URL = 'https://api.linear.app/oauth/token'
const AUTHORIZE_URL = 'https://linear.app/oauth/authorize'
/** Must stay byte-identical between requests: a different scope set replaces the installation. */
const SCOPE = 'read,write,app:assignable,app:mentionable'
const STATE_TTL_MS = 15 * 60_000

interface StoredToken {
  accessToken: string
  refreshToken?: string
  expiresAt: number
  /**
   * The application the token was issued to. A token of another application belongs to another
   * workspace, possibly of another owner, and is not used; tokens stored before it was
   * recorded have none and are kept.
   */
  clientId?: string
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
}

/**
 * Where the token of a realm's application is kept. The main realm keeps the keys it had before
 * realms got a tracker, so its installation survives the update.
 */
const tokenKey = (realm: string) =>
  realm === MAIN_REALM ? 'linear:token' : `linear:token:${realm}`
const stateKey = (realm: string) =>
  realm === MAIN_REALM ? 'linear:oauth-state' : `linear:oauth-state:${realm}`

/**
 * Forgets the tokens and installation states of the realms that are gone: the number of a
 * removed realm may go to someone else, whose assistant must not reach the old workspace.
 */
export function forgetRemovedRealms(
  store: Store,
  realms: readonly string[],
): void {
  for (const prefix of ['linear:token:', 'linear:oauth-state:'])
    for (const key of store.kvKeys(prefix))
      if (!realms.includes(key.slice(prefix.length))) store.kvDelete(key)
}

export class LinearNotInstalledError extends Error {
  constructor(realm: string) {
    super(
      `The Linear application is not installed yet: open ${linearPath(realm, 'oauth/start')} on the gateway to install it`,
    )
  }
}

type LinearConfig = NonNullable<Config['linear']>

/**
 * Access tokens of the Linear application acting as an agent (`actor=app`).
 *
 * Two ways to get one, chosen by `LINEAR_AUTH` and never mixed for the same application:
 * - `oauth`, the default: a workspace admin approves the application once in the browser,
 *   after which the token is refreshed here. Linear documents this path for agents;
 * - `client_credentials`: the token is requested with the client secret alone, no browser step.
 *
 * Every realm with a tracker has an application of its own: its token, its installation state
 * and its redirect address are those of its realm.
 */
export class LinearAuth {
  readonly realm: string
  private readonly config: LinearConfig
  private readonly store: Store
  private readonly redirectUri: string
  private readonly tokenKey: string
  private readonly stateKey: string
  private refreshing: Promise<StoredToken> | null = null

  constructor(config: Config, store: Store) {
    if (!config.linear) throw new Error('Linear is not configured')
    this.realm = config.realm
    this.config = config.linear
    this.store = store
    this.redirectUri = linearUrl(config, 'oauth/callback')
    this.tokenKey = tokenKey(config.realm)
    this.stateKey = stateKey(config.realm)
  }

  get installed(): boolean {
    return (
      this.config.auth === 'client_credentials' || this.stored() !== undefined
    )
  }

  /** The stored token of this realm's application. */
  private stored(): StoredToken | undefined {
    const token = this.store.kvGet<StoredToken>(this.tokenKey)
    return token?.clientId === undefined ||
      token.clientId === this.config.clientId
      ? token
      : undefined
  }

  /** URL the workspace admin opens to install the application as an agent. */
  authorizeUrl(): string {
    const state = randomBytes(24).toString('hex')
    this.store.kvSet(this.stateKey, { state, createdAt: Date.now() })
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: SCOPE,
      state,
      actor: 'app',
    })
    return `${AUTHORIZE_URL}?${params.toString()}`
  }

  /** Completes the installation: checks the state, exchanges the code and stores the token pair. */
  async completeAuthorization(code: string, state: string): Promise<void> {
    const expected = this.store.kvGet<{ state: string; createdAt: number }>(
      this.stateKey,
    )
    if (
      expected?.state !== state ||
      Date.now() - expected.createdAt > STATE_TTL_MS
    ) {
      throw new Error('Linear authorization: unknown or expired state')
    }
    this.store.kvDelete(this.stateKey)
    const token = await this.request({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    })
    this.save(token)
    log.info('linear application installed', { realm: this.realm })
  }

  /** A valid access token, refreshed or re-requested when it is close to expiry. */
  async token(): Promise<string> {
    const stored = this.stored()
    const margin =
      this.config.auth === 'client_credentials' ? 3 * 86_400_000 : 3_600_000
    if (stored && stored.expiresAt - Date.now() > margin)
      return stored.accessToken
    return (await this.renew(stored)).accessToken
  }

  /** Called after a 401: the stored token is no longer accepted. */
  async invalidate(): Promise<void> {
    const stored = this.stored()
    await this.renew(stored).catch((error: unknown) => {
      log.warn('linear token renewal failed', { error })
    })
  }

  private renew(stored: StoredToken | undefined): Promise<StoredToken> {
    // Refresh tokens rotate: two concurrent refreshes would invalidate each other.
    this.refreshing ??= this.doRenew(stored).finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async doRenew(stored: StoredToken | undefined): Promise<StoredToken> {
    if (this.config.auth === 'client_credentials') {
      return this.save(
        await this.request({
          grant_type: 'client_credentials',
          scope: SCOPE,
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }),
      )
    }
    if (!stored?.refreshToken) throw new LinearNotInstalledError(this.realm)
    return this.save(
      await this.request({
        grant_type: 'refresh_token',
        refresh_token: stored.refreshToken,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }),
    )
  }

  private async request(body: Record<string, string>): Promise<TokenResponse> {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    })
    if (!response.ok)
      throw new Error(
        `Linear token request failed: ${String(response.status)} ${await response.text()}`,
      )
    return (await response.json()) as TokenResponse
  }

  /** The new pair is persisted before anything uses it: the old refresh token is already spent. */
  private save(response: TokenResponse): StoredToken {
    const token: StoredToken = {
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresAt: Date.now() + response.expires_in * 1000,
      clientId: this.config.clientId,
    }
    this.store.kvSet(this.tokenKey, token)
    return token
  }
}
