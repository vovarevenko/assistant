import { createPrivateKey, type KeyObject, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'

import type { Config } from '../config.ts'

/**
 * Developer tokens of Apple Music: ES256 JSON web tokens signed with the MusicKit key of the
 * instance. The gateway signs them itself and keeps them: no agent of any realm sees the key or
 * a token, and the requests to Apple Music go from the gateway.
 */

export type DeveloperKey = NonNullable<Config['appleMusic']>

/** Apple accepts a developer token for at most this long. */
export const MAX_TOKEN_SECONDS = 15_777_000

/**
 * The token the gateway sends with its own requests. It never leaves the process, so it lives
 * for a few hours and a revoked key stops working soon.
 */
const API_TOKEN_SECONDS = 12 * 3600
/** A cached token is replaced while it still has this much time left. */
const RENEW_MARGIN_SECONDS = 3600
/**
 * The token the sign-in page gives MusicKit JS in the owner's browser lives for an hour: the page
 * opens for anyone with a valid one-time link. It names no origin: MusicKit JS hands it to the
 * sign-in window of Apple, which works from Apple's own address, and a token bound to the address
 * of the gateway fails there with "Unauthorized".
 */
export const PAGE_TOKEN_SECONDS = 3600
/** Tokens are dated a little back, so that a clock slightly ahead of Apple's does not void them. */
const CLOCK_SKEW_SECONDS = 60

/** Where the administrator of the server reads how to set the key up. */
const SETUP_HINT =
  'The administrator of the server checks APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID and APPLE_MUSIC_KEY_FILE in .env of the main realm and the key file, see the section on Apple Music in README.md, then runs `ctl restart`.'

/** The developer key of the instance cannot be used: a matter for the administrator, not the owner. */
export class MusicSetupError extends Error {
  constructor(reason: string) {
    super(
      `Apple Music is not set up on this instance: ${reason}. ${SETUP_HINT}`,
    )
  }
}

const encode = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

export interface TokenOptions {
  /** Seconds since the epoch the token is issued at. */
  issuedAt: number
  /** How long the token is valid, in seconds, at most `MAX_TOKEN_SECONDS`. */
  seconds: number
}

/** Signs a developer token: `{alg: ES256, kid}` and `{iss, iat, exp}`. */
export function signDeveloperToken(
  key: { teamId: string; keyId: string; privateKey: KeyObject },
  options: TokenOptions,
): string {
  if (options.seconds <= 0 || options.seconds > MAX_TOKEN_SECONDS)
    throw new RangeError(
      `A developer token lives from 1 to ${String(MAX_TOKEN_SECONDS)} seconds`,
    )
  const header = { alg: 'ES256', kid: key.keyId }
  const payload: Record<string, unknown> = {
    iss: key.teamId,
    iat: options.issuedAt,
    exp: options.issuedAt + options.seconds,
  }
  const input = `${encode(header)}.${encode(payload)}`
  // A JSON web token carries the bare pair of numbers of the signature, not its DER form.
  const signature = sign('sha256', Buffer.from(input), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  })
  return `${input}.${signature.toString('base64url')}`
}

/** Reads a MusicKit key: a P-256 private key in PEM, as Apple gives it in a `.p8` file. */
export function readPrivateKey(file: string): KeyObject {
  let pem: string
  try {
    pem = readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable'
    throw new MusicSetupError(`the key file ${file} cannot be read (${code})`)
  }
  let key: KeyObject
  try {
    key = createPrivateKey(pem)
  } catch {
    throw new MusicSetupError(
      `the key file ${file} holds no private key in PEM form`,
    )
  }
  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  )
    throw new MusicSetupError(
      `the key in ${file} is not a P-256 key of MusicKit`,
    )
  return key
}

/**
 * The developer tokens of the instance. The key is read when a token is first needed, so a
 * missing file breaks Apple Music alone and not the start of the gateway.
 */
export class DeveloperTokens {
  private privateKey: KeyObject | undefined
  private cached: { token: string; expiresAt: number } | undefined
  private readonly key: DeveloperKey
  private readonly now: () => number

  constructor(key: DeveloperKey, now: () => number = Date.now) {
    this.key = key
    this.now = now
  }

  /** The token of the gateway's own requests, signed anew when the cached one runs out. */
  api(): string {
    const now = this.seconds()
    if (this.cached && this.cached.expiresAt - now > RENEW_MARGIN_SECONDS)
      return this.cached.token
    const token = this.sign({ issuedAt: now, seconds: API_TOKEN_SECONDS })
    this.cached = { token, expiresAt: now + API_TOKEN_SECONDS }
    return token
  }

  /** A short token for the sign-in page. */
  page(): string {
    return this.sign({ issuedAt: this.seconds(), seconds: PAGE_TOKEN_SECONDS })
  }

  /** Forgets the token and the key after Apple refused them: the file may have been replaced. */
  invalidate(): void {
    this.cached = undefined
    this.privateKey = undefined
  }

  private sign(options: TokenOptions): string {
    this.privateKey ??= readPrivateKey(this.key.keyFile)
    return signDeveloperToken(
      {
        teamId: this.key.teamId,
        keyId: this.key.keyId,
        privateKey: this.privateKey,
      },
      {
        issuedAt: options.issuedAt - CLOCK_SKEW_SECONDS,
        seconds: options.seconds + CLOCK_SKEW_SECONDS,
      },
    )
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000)
  }
}
