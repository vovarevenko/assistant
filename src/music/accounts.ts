import { randomBytes } from 'node:crypto'

import type { Store } from '../store.ts'

/**
 * The Apple Music accounts of the realms and the one-time links that connect them. Each realm
 * has a token of its own (a Music User Token): the owner of the realm gets it by signing in on
 * the gateway's page with the Apple ID that has the subscription. The tokens live in the state
 * of the gateway, which no agent reads.
 */

export interface MusicAccount {
  /** The Music User Token of the realm. */
  token: string
  /** The storefront of the account, such as `us`: the catalog is searched there. */
  storefront: string
  /** When the owner signed in, ms since the epoch. */
  connectedAt: number
}

interface PendingLink {
  code: string
  realm: string
  expiresAt: number
}

/** How long a sign-in link stays valid. */
export const LINK_TTL_MS = 30 * 60_000
/** Apple does not say when a user token runs out; in practice it lives about six months. */
export const ACCOUNT_LIFETIME_MS = 180 * 86_400_000

const accountKey = (realm: string) => `music:account:${realm}`
const LINKS_KEY = 'music:links'

export class MusicAccounts {
  private readonly store: Store
  private readonly now: () => number

  constructor(store: Store, now: () => number = Date.now) {
    this.store = store
    this.now = now
  }

  /** The account of a realm; each realm sees its own only. */
  get(realm: string): MusicAccount | undefined {
    return this.store.kvGet<MusicAccount>(accountKey(realm))
  }

  save(realm: string, account: Omit<MusicAccount, 'connectedAt'>): void {
    this.store.kvSet(accountKey(realm), {
      ...account,
      connectedAt: this.now(),
    } satisfies MusicAccount)
  }

  /** A new one-time code that binds the token signed in with it to `realm`. */
  createLink(realm: string): string {
    const code = randomBytes(24).toString('base64url')
    this.store.kvSet(LINKS_KEY, [
      ...this.pending(),
      { code, realm, expiresAt: this.now() + LINK_TTL_MS },
    ])
    return code
  }

  /** The realm a valid code belongs to, leaving the code valid. */
  peekLink(code: string): string | undefined {
    return this.pending().find(link => link.code === code)?.realm
  }

  /** The realm a valid code belongs to; the code is spent. */
  takeLink(code: string): string | undefined {
    const links = this.pending()
    const realm = links.find(link => link.code === code)?.realm
    this.store.kvSet(
      LINKS_KEY,
      links.filter(link => link.code !== code),
    )
    return realm
  }

  /** The links that have not expired. */
  private pending(): PendingLink[] {
    const now = this.now()
    return (this.store.kvGet<PendingLink[]>(LINKS_KEY) ?? []).filter(
      link => link.expiresAt > now,
    )
  }
}
