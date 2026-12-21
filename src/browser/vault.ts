import { spawn } from 'node:child_process'

import { takeLock } from './lock.ts'

/**
 * Read-only access to the owner's password vault in Bitwarden through its command-line client
 * `bw`. The browser server (`chromium.ts`) holds a `Vault` and types what it gives into a page
 * itself: a value never goes back to the model, into a tool result or into a log.
 *
 * The client keeps its sign-in and the encrypted copy of the vault in `appData`, a folder that
 * no agent reads. An unlock gives a session key that only this process knows; the vault is locked
 * again as soon as its entries are read, and the entries stay in the memory of the process.
 */

/** How the gateway signs in: the API key of the account and its master password. */
export interface VaultAccount {
  clientId: string
  clientSecret: string
  password: string
  /** Address of a self-hosted or EU server; the US cloud of bitwarden.com without it. */
  server?: string
}

export interface VaultSettings extends VaultAccount {
  /** The command that runs `bw`: the program and its first arguments. */
  command: readonly string[]
  /** The folder of the client's own data (`BITWARDENCLI_APPDATA_DIR`). */
  appData: string
  /** Name of the lock that keeps two processes from signing in or unlocking at once. */
  lock?: string
}

/** What one run of `bw` gave. */
export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs `bw` with arguments and extra environment. Replaced in tests. */
export type Runner = (
  args: readonly string[],
  env: Record<string, string>,
) => Promise<RunResult>

/** One login of the vault, with its values. Never leaves the browser server. */
export interface VaultItem {
  id: string
  name: string
  /** Website addresses of the entry, as Bitwarden keeps them. */
  uris: string[]
  /** `username`, `password` and the custom fields of the entry, by name. */
  fields: Map<string, string>
}

/** A reason the vault cannot give a value, worded for the model. It never holds a value. */
export class VaultError extends Error {}

/** How a vault value is named in a tool call: `vault:<entry>:<field>`. */
export const REFERENCE_PREFIX = 'vault:'

export const reference = (item: string, field: string): string =>
  `${REFERENCE_PREFIX}${item}:${field}`

/** The entry and field a reference names, or undefined when the text is not a reference. */
export function parseReference(
  text: string,
): { item: string; field: string } | undefined {
  if (!text.startsWith(REFERENCE_PREFIX)) return undefined
  const rest = text.slice(REFERENCE_PREFIX.length)
  const colon = rest.lastIndexOf(':')
  if (colon <= 0 || colon === rest.length - 1) return undefined
  return { item: rest.slice(0, colon), field: rest.slice(colon + 1) }
}

/** The web addresses among the URIs of an entry; one without a scheme counts as https. */
function websites(uris: readonly string[]): URL[] {
  return uris.flatMap(uri => {
    const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ? uri : `https://${uri}`
    if (!URL.canParse(text)) return []
    const url = new URL(text)
    return url.protocol === 'https:' || url.protocol === 'http:' ? [url] : []
  })
}

/** Host names of an entry's websites, for the list the model sees. */
export const hostsOf = (uris: readonly string[]): string[] => [
  ...new Set(websites(uris).map(url => url.hostname)),
]

/**
 * Whether a page belongs to one of the websites of an entry: the same host, or a subdomain of it
 * (`www.` of the entry does not count), over https or the scheme the entry names. This is what
 * keeps a password from being typed into a page that only looks like the site.
 */
export function onWebsite(page: string, uris: readonly string[]): boolean {
  if (!URL.canParse(page)) return false
  const url = new URL(page)
  return websites(uris).some(site => {
    const base = site.hostname.replace(/^www\./, '')
    const hostMatches =
      url.hostname === site.hostname ||
      url.hostname === base ||
      url.hostname.endsWith(`.${base}`)
    const schemeMatches =
      url.protocol === 'https:' || url.protocol === site.protocol
    return hostMatches && schemeMatches
  })
}

interface RawItem {
  id?: unknown
  name?: unknown
  type?: unknown
  login?: {
    username?: unknown
    password?: unknown
    uris?: { uri?: unknown }[] | null
  } | null
  fields?: { name?: unknown; value?: unknown }[] | null
}

const LOGIN = 1

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/** The logins among what `bw list items` printed. */
export function parseItems(json: string): VaultItem[] {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    // The message of a parse error quotes the text, and the text holds the values.
    throw new VaultError('Bitwarden gave a list that does not read as JSON')
  }
  if (!Array.isArray(raw)) throw new VaultError('Bitwarden gave no list')
  return (raw as RawItem[]).flatMap(item => {
    const id = text(item.id)
    const name = text(item.name)
    if (item.type !== LOGIN || !id || !name) return []
    const fields = new Map<string, string>()
    for (const field of item.fields ?? []) {
      const key = text(field.name)
      const value = text(field.value)
      if (key && value) fields.set(key, value)
    }
    const username = text(item.login?.username)
    const password = text(item.login?.password)
    if (username) fields.set('username', username)
    if (password) fields.set('password', password)
    const uris = (item.login?.uris ?? []).flatMap(uri => text(uri.uri) ?? [])
    return [{ id, name, uris, fields }]
  })
}

/** The US cloud of Bitwarden, which `bw` uses when no server is configured. */
export const DEFAULT_SERVER = 'https://vault.bitwarden.com'

const BW_TIMEOUT_MS = 90_000
/** How long a process waits while another one signs in or unlocks with the same folder. */
const LOCK_WAIT_MS = 120_000

/** Runs the command of `bw` with a small environment of its own. */
export function spawnRunner(command: readonly string[]): Runner {
  return (args, env) =>
    new Promise((resolve, reject) => {
      const [program, ...first] = command
      if (!program) {
        reject(new VaultError('the Bitwarden client is not configured'))
        return
      }
      const child = spawn(program, [...first, ...args], {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/',
          LANG: 'C.UTF-8',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: AbortSignal.timeout(BW_TIMEOUT_MS),
      })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
      child.once('error', reject)
      child.once('close', code => {
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        })
      })
    })
}

export class Vault {
  private loading: Promise<VaultItem[]> | undefined
  private readonly run: Runner
  private readonly settings: VaultSettings

  constructor(settings: VaultSettings, run?: Runner) {
    this.settings = settings
    this.run = run ?? spawnRunner(settings.command)
  }

  /** The logins of the vault, read once per process. A failed read is tried again next time. */
  items(): Promise<VaultItem[]> {
    this.loading ??= this.load().catch((error: unknown) => {
      this.loading = undefined
      throw error
    })
    return this.loading
  }

  /** The entry a name gives, the one with that id, or a reason why there is none. */
  async item(name: string): Promise<VaultItem> {
    const items = await this.items()
    const named = items.filter(item => item.name === name)
    if (named.length > 1)
      throw new VaultError(
        `several vault entries are named "${name}": the owner should give them different names in Bitwarden`,
      )
    const found = named[0] ?? items.find(item => item.id === name)
    if (!found)
      throw new VaultError(
        `there is no vault entry "${name}": see vault_list, or ask the owner to add one in Bitwarden`,
      )
    return found
  }

  /** Text without the secrets of the account: what `bw` prints on failure may repeat them. */
  private scrub(message: string, extra: readonly string[] = []): string {
    let clean = message
    for (const secret of [
      this.settings.password,
      this.settings.clientSecret,
      ...extra,
    ]) {
      if (secret) clean = clean.replaceAll(secret, '***')
    }
    return clean.trim().slice(0, 300)
  }

  private async bw(
    args: readonly string[],
    env: Record<string, string> = {},
    session = '',
  ): Promise<string> {
    const result = await this.run(args, {
      BITWARDENCLI_APPDATA_DIR: this.settings.appData,
      BW_NOINTERACTION: 'true',
      ...(session ? { BW_SESSION: session } : {}),
      ...env,
    }).catch((error: unknown) => {
      throw new VaultError(
        `the Bitwarden client did not run: ${this.scrub(error instanceof Error ? error.message : String(error))}`,
      )
    })
    if (result.code !== 0) {
      const said = this.scrub(result.stderr || result.stdout, [session])
      throw new VaultError(
        `Bitwarden: \`bw ${args[0] ?? ''}\` failed${said ? `: ${said}` : ''}`,
      )
    }
    return result.stdout
  }

  private async load(): Promise<VaultItem[]> {
    const release = await takeLock(
      this.settings.lock ?? `assistant-bitwarden-${this.settings.appData}`,
      LOCK_WAIT_MS,
    )
    if (!release)
      throw new VaultError(
        'Bitwarden is busy in another session for too long; try again later',
      )
    try {
      await this.signIn()
      const session = (
        await this.bw(['unlock', '--passwordenv', 'BW_PASSWORD', '--raw'], {
          BW_PASSWORD: this.settings.password,
        })
      ).trim()
      if (!session)
        throw new VaultError('Bitwarden: the unlock gave no session key')
      try {
        await this.bw(['sync'], {}, session)
        return parseItems(await this.bw(['list', 'items'], {}, session))
      } finally {
        await this.bw(['lock']).catch(() => undefined)
      }
    } finally {
      release()
    }
  }

  /** Signs in with the API key unless the client already is, on the server the settings name. */
  private async signIn(): Promise<void> {
    const status = JSON.parse(await this.bw(['status'])) as {
      status?: string
      serverUrl?: string | null
    }
    const wanted = (this.settings.server ?? DEFAULT_SERVER).replace(/\/+$/, '')
    const current = status.serverUrl?.replace(/\/+$/, '')
    let signedIn = status.status !== 'unauthenticated'
    if (signedIn && wanted !== current) {
      await this.bw(['logout'])
      signedIn = false
    }
    if (signedIn) return
    if (wanted !== current) await this.bw(['config', 'server', wanted])
    await this.bw(['login', '--apikey'], {
      BW_CLIENTID: this.settings.clientId,
      BW_CLIENTSECRET: this.settings.clientSecret,
    })
  }
}
