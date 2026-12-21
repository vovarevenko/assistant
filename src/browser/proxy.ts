import {
  hostsOf,
  onWebsite,
  parseReference,
  reference,
  VaultError,
  type VaultItem,
} from './vault.ts'

/**
 * The protocol side of the Chromium server: it stands between Claude Code and the Playwright MCP
 * server and decides what of Playwright an agent gets.
 *
 * - Tools that reach outside the browser are not offered: running code in the server process,
 *   uploading or dropping local files, and the tools a page registers itself.
 * - `browser_submit` is `browser_click` for a control that acts on behalf of the owner (pays,
 *   books, sends). It has a name of its own so that the permission policy holds it for the owner.
 * - A vault reference (`vault:<entry>:<field>`) in `browser_type` or `browser_fill_form` becomes
 *   the value Playwright types, but only into a page of the entry's website. Every value the
 *   vault gave is cut out of whatever goes back to the client.
 * - Playwright is loaded on the first tool call: the list of tools comes from a cache, and a
 *   session that never browses does not pay for it.
 */

export type Id = string | number

export interface Message {
  jsonrpc: '2.0'
  id?: Id
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

/** A tool as `tools/list` gives it. */
export interface Tool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  [key: string]: unknown
}

/** The inner Playwright server once it is connected. */
export interface InnerServer {
  send(message: Message): void
}

/** Connects the inner server; what it says comes to `receive`. */
export type Connect = (
  receive: (message: Message) => void,
) => Promise<InnerServer>

/** What the vault gives the proxy: entries with their values, or a `VaultError`. */
export interface VaultSource {
  items(): Promise<VaultItem[]>
  item(name: string): Promise<VaultItem>
}

export interface ProxyOptions {
  /** Name of the server as the client sees it. */
  name: string
  version: string
  connect: Connect
  /** Sends a message to the client. */
  write(message: Message): void
  /**
   * The secrets Playwright types for a name and cuts out of its own answers: the proxy adds a
   * vault value under its reference right before the call that types it.
   */
  secrets: Record<string, string>
  vault?: VaultSource
  /** URLs of the pages open in the browser, or undefined while it does not run. */
  pages(): string[] | undefined
  /** Called on every tool call: the browser closes after a while without them. */
  activity(): void
  /** The raw tool list of Playwright, when an earlier process kept it. */
  cachedTools?(): Tool[] | undefined
  storeTools?(tools: Tool[]): void
  /** Text the client shows the model about the server. */
  instructions?: string
}

/** Playwright tools that reach outside the browser, and the tools pages register (WebMCP). */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  // Runs code in the server process, outside every sandbox.
  'browser_run_code_unsafe',
  // Read local files and hand them to a website.
  'browser_file_upload',
  'browser_drop',
  // Run tools a website defines for itself.
  'browser_webmcp_list',
  'browser_webmcp_call',
])

/** The click that acts on behalf of the owner; the permission policy holds it for the owner. */
export const SUBMIT_TOOL = 'browser_submit'
export const VAULT_TOOL = 'vault_list'

/** Tools that take a vault reference for the value they type. */
const TYPING_TOOLS = new Set(['browser_type', 'browser_fill_form'])

const PREFIX = 'Chromium: '

const REFERENCE_HINT =
  ' To enter a password or a login from the vault, pass its reference from vault_list (`vault:<entry>:<field>`) as the text: the browser types the value itself, only on a page of the entry’s website, and the value never comes back.'

/** The tools of the server: Playwright's without the hidden ones, plus the proxy's own. */
export function serverTools(tools: readonly Tool[], vault: boolean): Tool[] {
  const shown = tools
    .filter(tool => !HIDDEN_TOOLS.has(tool.name))
    // oxlint-disable-next-line no-map-spread -- the cached list is kept as Playwright gave it
    .map(tool => ({
      ...tool,
      description: `${PREFIX}${tool.description ?? ''}${
        vault && TYPING_TOOLS.has(tool.name) ? REFERENCE_HINT : ''
      }`,
    }))
  const click = tools.find(tool => tool.name === 'browser_click')
  if (click) {
    const schema = (click.inputSchema ?? {}) as {
      properties?: Record<string, unknown>
      required?: string[]
    }
    shown.push({
      name: SUBMIT_TOOL,
      description: `${PREFIX}Click a control that acts on behalf of the owner: pays, buys, books, orders, signs up, sends or publishes something. The owner confirms the click first; describe it in \`effect\`. Use browser_click for every other click.`,
      inputSchema: {
        ...schema,
        properties: {
          effect: {
            type: 'string',
            description:
              'What the click does, for the owner to confirm: what, how much, where. Example: "pays for 2 tickets, 3,500 RUB, on kassir.ru".',
          },
          ...schema.properties,
        },
        required: ['effect', ...(schema.required ?? [])],
      },
    })
  }
  if (vault) {
    shown.push({
      name: VAULT_TOOL,
      description: `${PREFIX}List the entries of the owner's password vault (Bitwarden): names, websites and the references to type. Values are never shown. Pass a reference as the text of browser_type or the value of a browser_fill_form field.`,
      inputSchema: { type: 'object', properties: {} },
    })
  }
  return shown
}

/** The URL of the current page in a Playwright answer (`- Page URL: …`). */
export function reportedUrl(result: unknown): string | undefined {
  let found: string | undefined
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/^- Page URL: (\S+)$/gm))
        found = match[1]
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item)
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) visit(item)
    }
  }
  visit(result)
  return found
}

/**
 * `value` with every secret cut out of its strings. Image data is left alone: a short value could
 * occur in base64 by chance, and a picture shows a typed password as dots anyway.
 */
export function redact<T>(value: T, secrets: Record<string, string>): T {
  const pairs = Object.entries(secrets).filter(([, secret]) => secret !== '')
  if (pairs.length === 0) return value
  const clean = (item: unknown, key?: string): unknown => {
    if (typeof item === 'string') {
      if (key === 'data') return item
      let text = item
      for (const [name, secret] of pairs)
        text = text.replaceAll(secret, `<secret>${name}</secret>`)
      return text
    }
    if (Array.isArray(item)) return item.map(entry => clean(entry))
    if (typeof item === 'object' && item !== null)
      return Object.fromEntries(
        Object.entries(item).map(([name, entry]) => [name, clean(entry, name)]),
      )
    return item
  }
  return clean(value) as T
}

/**
 * Whether two addresses name the same page: the same origin and path. The query is left out,
 * because Playwright reports addresses with the values of sign-in parameters cut out.
 */
export function samePage(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return a === b
  const first = new URL(a)
  const second = new URL(b)
  return first.origin === second.origin && first.pathname === second.pathname
}

const errorResult = (text: string) => ({
  content: [{ type: 'text', text: `### Error\n${text}` }],
  isError: true,
})

/** The newest protocol version the proxy speaks when the client names none. */
const PROTOCOL_VERSION = '2025-06-18'

export class BrowserProxy {
  /** Requests of the client the inner server answers, by id, with what to do with the answer. */
  private readonly pending = new Map<Id, 'tools' | 'call'>()
  /** Requests of the proxy itself to the inner server. */
  private readonly own = new Map<Id, (message: Message) => void>()
  private sequence = 0
  private inner: Promise<InnerServer> | undefined
  private protocolVersion = PROTOCOL_VERSION
  /** The current page as Playwright last reported it. */
  private currentUrl: string | undefined
  private readonly options: ProxyOptions

  constructor(options: ProxyOptions) {
    this.options = options
  }

  /** A message from the client. */
  async fromClient(message: Message): Promise<void> {
    const { id } = message
    if (message.method === undefined || id === undefined) {
      // Notifications and answers to requests of the server matter only to a running server.
      if (message.method !== 'notifications/initialized' && this.inner)
        (await this.inner).send(message)
      return
    }
    try {
      switch (message.method) {
        case 'initialize':
          this.initialize(id, message.params)
          return
        case 'ping':
          this.reply(id, {})
          return
        case 'tools/list':
          await this.listTools(message, id)
          return
        case 'tools/call':
          await this.callTool(message, id)
          return
        default:
          this.options.write({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method not found: ${message.method ?? ''}`,
            },
          })
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      if (message.method === 'tools/call')
        this.reply(id, redact(errorResult(text), this.options.secrets))
      else
        this.options.write({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: text },
        })
    }
  }

  /** A message from the inner server. */
  fromInner(message: Message): void {
    const id = message.id
    if (id !== undefined && message.method === undefined) {
      const own = this.own.get(id)
      if (own) {
        this.own.delete(id)
        own(message)
        return
      }
      const kind = this.pending.get(id)
      this.pending.delete(id)
      if (kind === 'tools' && message.result) {
        const tools = (message.result as { tools?: Tool[] }).tools ?? []
        this.options.storeTools?.(tools)
        this.reply(id, {
          ...message.result,
          tools: serverTools(tools, this.options.vault !== undefined),
        })
        return
      }
      if (kind === 'call' && message.result) {
        this.currentUrl = reportedUrl(message.result) ?? this.currentUrl
      }
    }
    this.options.write(redact(message, this.options.secrets))
  }

  private reply(id: Id, result: unknown): void {
    this.options.write({ jsonrpc: '2.0', id, result })
  }

  private initialize(id: Id, params: Record<string, unknown> = {}): void {
    if (typeof params.protocolVersion === 'string')
      this.protocolVersion = params.protocolVersion
    this.reply(id, {
      protocolVersion: this.protocolVersion,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: this.options.name, version: this.options.version },
      ...(this.options.instructions
        ? { instructions: this.options.instructions }
        : {}),
    })
  }

  /** The inner server, connected and initialized on the first need. */
  private server(): Promise<InnerServer> {
    this.inner ??= this.start().catch((error: unknown) => {
      this.inner = undefined
      throw error
    })
    return this.inner
  }

  private async start(): Promise<InnerServer> {
    const inner = await this.options.connect(message => {
      this.fromInner(message)
    })
    this.sequence += 1
    const id = `proxy-${String(this.sequence)}`
    const answer = new Promise<Message>(resolve => this.own.set(id, resolve))
    inner.send({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { name: this.options.name, version: this.options.version },
      },
    })
    const initialized = await answer
    if (initialized.error)
      throw new Error(
        `the browser server did not start: ${initialized.error.message}`,
      )
    inner.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return inner
  }

  private async listTools(message: Message, id: Id): Promise<void> {
    const cached = this.options.cachedTools?.()
    if (cached) {
      this.reply(id, {
        tools: serverTools(cached, this.options.vault !== undefined),
      })
      return
    }
    const inner = await this.server()
    this.pending.set(id, 'tools')
    inner.send(message)
  }

  private async callTool(message: Message, id: Id): Promise<void> {
    this.options.activity()
    const params = (message.params ?? {}) as {
      name?: string
      arguments?: Record<string, unknown>
    }
    const name = params.name ?? ''
    const args = params.arguments ?? {}
    if (HIDDEN_TOOLS.has(name)) {
      this.reply(id, errorResult(`${name} is not available in this browser`))
      return
    }
    if (name === VAULT_TOOL) {
      this.reply(id, await this.vaultList())
      return
    }
    let forwarded = params
    if (name === SUBMIT_TOOL) {
      const { effect: _effect, ...click } = args
      forwarded = { ...params, name: 'browser_click', arguments: click }
    }
    if (TYPING_TOOLS.has(name)) {
      const problem = await this.prepareSecrets(name, args)
      if (problem) {
        this.reply(id, errorResult(problem))
        return
      }
    }
    const inner = await this.server()
    this.pending.set(id, 'call')
    inner.send({ ...message, params: forwarded })
  }

  private async vaultList(): Promise<unknown> {
    const { vault } = this.options
    if (!vault)
      return errorResult('No password vault is connected to this browser.')
    try {
      const items = await vault.items()
      if (items.length === 0)
        return {
          content: [
            {
              type: 'text',
              text: 'The vault has no logins. The owner adds them in Bitwarden.',
            },
          ],
        }
      const lines = items.map(item => {
        const hosts = hostsOf(item.uris)
        const where =
          hosts.length > 0
            ? hosts.join(', ')
            : 'no website: cannot be typed until the owner adds the site to the entry in Bitwarden'
        const refs = [...item.fields.keys()]
          .map(field => `\`${reference(item.name, field)}\``)
          .join(', ')
        return `- "${item.name}" — ${where} — ${refs || 'no fields'}`
      })
      return {
        content: [
          {
            type: 'text',
            text: `Vault entries. Values are never shown: type a reference instead.\n${lines.join('\n')}`,
          },
        ],
      }
    } catch (error) {
      return errorResult(
        error instanceof VaultError
          ? error.message
          : 'the vault could not be read',
      )
    }
  }

  /**
   * Puts the values of the vault references among the typed texts into the secrets Playwright
   * types from. Gives the reason when one cannot be typed here.
   */
  private async prepareSecrets(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<string | undefined> {
    const texts =
      tool === 'browser_type'
        ? [args.text]
        : Array.isArray(args.fields)
          ? (args.fields as { value?: unknown }[]).map(field => field.value)
          : []
    const references = texts.filter(
      (text): text is string =>
        typeof text === 'string' && parseReference(text) !== undefined,
    )
    if (references.length === 0) return undefined
    const { vault } = this.options
    if (!vault) return 'No password vault is connected to this browser.'
    for (const text of references) {
      const ref = parseReference(text)
      if (!ref) continue
      let item: VaultItem
      try {
        // oxlint-disable-next-line no-await-in-loop -- the entries load once, on the first reference
        item = await vault.item(ref.item)
      } catch (error) {
        return error instanceof VaultError
          ? error.message
          : 'the vault could not be read'
      }
      const value = item.fields.get(ref.field)
      if (value === undefined)
        return `the vault entry "${item.name}" has no field "${ref.field}"; it has: ${[...item.fields.keys()].join(', ') || 'nothing'}`
      const problem = this.pageProblem(item)
      if (problem) return problem
      this.options.secrets[text] = value
    }
    return undefined
  }

  /** Why the current page is not one to type the entry's values into, if it is not. */
  private pageProblem(item: VaultItem): string | undefined {
    const hosts = hostsOf(item.uris)
    if (hosts.length === 0)
      return `the vault entry "${item.name}" has no website, so its values are typed nowhere: the owner should add the site's address to the entry in Bitwarden`
    const open = this.options.pages()
    const current = this.currentUrl
    if (
      !open ||
      current === undefined ||
      !open.some(page => samePage(page, current))
    )
      return `open the sign-in page of ${hosts.join(', ')} and take a snapshot first: the browser types vault values only into the page it last reported`
    if (!onWebsite(current, item.uris)) {
      const shown = URL.canParse(current) ? new URL(current).host : current
      return `the current page (${shown}) is not on a website of the vault entry "${item.name}" (${hosts.join(', ')}): its values are typed only there`
    }
    return undefined
  }
}
