import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  BrowserProxy,
  HIDDEN_TOOLS,
  type Message,
  redact,
  reportedUrl,
  samePage,
  serverTools,
  SUBMIT_TOOL,
  type Tool,
  VAULT_TOOL,
} from '../src/browser/proxy.ts'
import { VaultError, type VaultItem } from '../src/browser/vault.ts'

const PLAYWRIGHT_TOOLS: Tool[] = [
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_snapshot',
  ...HIDDEN_TOOLS,
].map(name => ({
  name,
  description: `does ${name}`,
  inputSchema:
    name === 'browser_click'
      ? {
          type: 'object',
          properties: { target: { type: 'string' } },
          required: ['target'],
        }
      : { type: 'object' },
}))

const SECRET = 'ticket-password'

const ignore = (): void => undefined

const ITEMS: VaultItem[] = [
  {
    id: 'id-1',
    name: 'Tickets',
    uris: ['https://tickets.example/login'],
    fields: new Map([
      ['username', 'ticket-user'],
      ['password', SECRET],
    ]),
  },
  {
    id: 'id-2',
    name: 'No site',
    uris: [],
    fields: new Map([['password', 'other-secret']]),
  },
]

const fakeVault = {
  loads: 0,
  items() {
    this.loads += 1
    return Promise.resolve(ITEMS)
  },
  async item(name: string) {
    const found = (await this.items()).find(item => item.name === name)
    if (!found) throw new VaultError(`there is no vault entry "${name}"`)
    return found
  },
}

/** The text parts of a tool result. */
const textOf = (result: { content: { text?: string }[] }) =>
  result.content.map(part => part.text ?? '').join('\n')

/**
 * A proxy over a fake Playwright: every call is answered with the page `page` and the text the
 * call typed, the way a page that shows the typed value would.
 */
function setup(options: { vault?: boolean; cache?: Tool[] } = {}) {
  const written: Message[] = []
  const forwarded: Message[] = []
  const secrets: Record<string, string> = {}
  const state = { page: 'https://tickets.example/login', connects: 0 }
  let receive: (message: Message) => void = ignore
  const proxy = new BrowserProxy({
    name: 'chromium',
    version: '1',
    secrets,
    vault: options.vault === false ? undefined : fakeVault,
    write: message => written.push(message),
    pages: () => [state.page],
    activity: () => undefined,
    cachedTools: () => options.cache,
    connect: deliver => {
      state.connects += 1
      receive = deliver
      return Promise.resolve({
        send: (message: Message) => {
          forwarded.push(message)
          if (message.method === 'initialize')
            receive({ jsonrpc: '2.0', id: message.id, result: {} })
          else if (message.method === 'tools/list')
            receive({
              jsonrpc: '2.0',
              id: message.id,
              result: { tools: PLAYWRIGHT_TOOLS },
            })
          else if (message.method === 'tools/call') {
            const args = (message.params?.arguments ?? {}) as Record<
              string,
              unknown
            >
            const typed =
              typeof args.text === 'string'
                ? (secrets[args.text] ?? args.text)
                : ''
            receive({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `### Page\n- Page URL: ${state.page}\nvalue: ${typed}`,
                  },
                  { type: 'image', data: 'aW1hZ2U=' },
                ],
              },
            })
          }
        },
      })
    },
  })
  let id = 0
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    id += 1
    await proxy.fromClient({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    // The fake answers synchronously.
    const answer = written.find(message => message.id === id)
    return answer?.result as {
      content: { type: string; text?: string }[]
      isError?: boolean
    }
  }
  return { proxy, written, forwarded, secrets, state, call }
}

test('hidden tools are left out and the proxy adds its own', () => {
  const tools = serverTools(PLAYWRIGHT_TOOLS, true)
  const names = new Set(tools.map(tool => tool.name))
  for (const hidden of HIDDEN_TOOLS) assert.ok(!names.has(hidden), hidden)
  assert.ok(names.has(SUBMIT_TOOL))
  assert.ok(names.has(VAULT_TOOL))
  for (const tool of tools) assert.match(tool.description ?? '', /^Chromium: /)
  const submit = tools.find(tool => tool.name === SUBMIT_TOOL)
  assert.deepEqual(
    (submit?.inputSchema as { required: string[] } | undefined)?.required,
    ['effect', 'target'],
  )
  assert.match(
    tools.find(tool => tool.name === 'browser_type')?.description ?? '',
    /vault:<entry>:<field>/,
  )
  const plain = new Set(
    serverTools(PLAYWRIGHT_TOOLS, false).map(tool => tool.name),
  )
  assert.ok(!plain.has(VAULT_TOOL))
  assert.ok(plain.has(SUBMIT_TOOL))
})

test('the tool list comes from the cache without starting Playwright', async () => {
  const { proxy, written, state } = setup({ cache: PLAYWRIGHT_TOOLS })
  await proxy.fromClient({ jsonrpc: '2.0', id: 1, method: 'initialize' })
  await proxy.fromClient({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(state.connects, 0)
  const list = written.find(message => message.id === 2)?.result as {
    tools: Tool[]
  }
  assert.ok(list.tools.some(tool => tool.name === SUBMIT_TOOL))
})

test('without a cache the list is asked from Playwright and changed the same way', async () => {
  const { proxy, written, state } = setup()
  await proxy.fromClient({ jsonrpc: '2.0', id: 7, method: 'tools/list' })
  assert.equal(state.connects, 1)
  const list = written.find(message => message.id === 7)?.result as {
    tools: Tool[]
  }
  assert.ok(!list.tools.some(tool => tool.name === 'browser_run_code_unsafe'))
})

test('a hidden tool is refused even when called by name', async () => {
  const { call, forwarded } = setup()
  const result = await call('browser_run_code_unsafe', {
    code: 'process.exit()',
  })
  assert.equal(result.isError, true)
  assert.ok(!forwarded.some(message => message.method === 'tools/call'))
})

test('browser_submit reaches Playwright as a click without the effect', async () => {
  const { call, forwarded } = setup()
  await call(SUBMIT_TOOL, { target: 'e5', effect: 'pays 10 EUR' })
  const sent = forwarded.find(message => message.method === 'tools/call')
  assert.deepEqual(sent?.params, {
    name: 'browser_click',
    arguments: { target: 'e5' },
  })
})

test('vault_list shows names, sites and references, never values', async () => {
  const { call, state } = setup()
  const listed = textOf(await call(VAULT_TOOL))
  assert.match(
    listed,
    /"Tickets" — tickets\.example — `vault:Tickets:username`/,
  )
  assert.match(listed, /"No site" — no website/)
  assert.ok(!listed.includes(SECRET))
  assert.ok(!listed.includes('ticket-user'))
  assert.equal(state.connects, 0)
})

test('a reference is typed on the site of its entry and cut out of the answer', async () => {
  const { call, secrets, forwarded } = setup()
  await call('browser_navigate', { url: 'https://tickets.example/login' })
  const result = await call('browser_type', {
    target: 'e3',
    text: 'vault:Tickets:password',
  })
  assert.equal(result.isError, undefined)
  // Playwright gets the reference and types the value from its secrets.
  const typed = forwarded.filter(message => message.method === 'tools/call')
  assert.equal(
    (typed.at(-1)?.params?.arguments as { text: string } | undefined)?.text,
    'vault:Tickets:password',
  )
  assert.equal(secrets['vault:Tickets:password'], SECRET)
  const shown = textOf(result)
  assert.ok(!shown.includes(SECRET))
  assert.match(shown, /<secret>vault:Tickets:password<\/secret>/)
  // Image data is left alone.
  assert.equal(result.content[1]?.type, 'image')
})

test('a reference is refused before the page is known, on another site and without a site', async () => {
  const fresh = setup()
  const before = await fresh.call('browser_type', {
    target: 'e1',
    text: 'vault:Tickets:password',
  })
  assert.equal(before.isError, true)
  assert.match(textOf(before), /take a snapshot first/)

  const { call, state, secrets } = setup()
  state.page = 'https://tickets.example.evil.test/login'
  await call('browser_navigate', { url: state.page })
  const elsewhere = await call('browser_fill_form', {
    fields: [{ target: 'e1', value: 'vault:Tickets:password' }],
  })
  assert.equal(elsewhere.isError, true)
  assert.match(textOf(elsewhere), /not on a website of the vault entry/)
  const bare = await call('browser_type', {
    target: 'e1',
    text: 'vault:No site:password',
  })
  assert.match(textOf(bare), /has no website/)
  const missing = await call('browser_type', {
    target: 'e1',
    text: 'vault:Tickets:pin',
  })
  assert.match(textOf(missing), /has no field "pin"/)
  assert.deepEqual(secrets, {})
  for (const result of [elsewhere, bare, missing])
    assert.ok(!textOf(result).includes(SECRET))
})

test('a page that navigated away after the last answer is not typed into', async () => {
  const { call, state } = setup()
  await call('browser_navigate', { url: state.page })
  state.page = 'https://other.example/'
  const result = await call('browser_type', {
    target: 'e1',
    text: 'vault:Tickets:password',
  })
  assert.match(textOf(result), /take a snapshot first/)
})

test('without a vault a reference is refused', async () => {
  const { call } = setup({ vault: false })
  await call('browser_navigate', { url: 'https://tickets.example/login' })
  const result = await call('browser_type', {
    target: 'e1',
    text: 'vault:Tickets:password',
  })
  assert.match(textOf(result), /No password vault/)
})

test('addresses with cut-out sign-in values name the same page', () => {
  assert.equal(
    samePage(
      'https://tickets.example/login?code=abc',
      'https://tickets.example/login?code=<redacted>',
    ),
    true,
  )
  assert.equal(
    samePage('https://tickets.example/login', 'https://tickets.example/pay'),
    false,
  )
  assert.equal(
    samePage('https://tickets.example/', 'https://evil.example/'),
    false,
  )
})

test('the reported page address and redaction', () => {
  assert.equal(
    reportedUrl({
      content: [{ text: '### Page\n- Page URL: https://a.test/x\n' }],
    }),
    'https://a.test/x',
  )
  assert.deepEqual(
    redact({ text: `a ${SECRET} b`, data: SECRET }, { ref: SECRET }),
    { text: 'a <secret>ref</secret> b', data: SECRET },
  )
})
