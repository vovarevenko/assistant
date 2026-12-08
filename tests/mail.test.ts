import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { FetchMessageObject } from 'imapflow'

import { classifyAssistantCall } from '../src/agent/permissions.ts'
import {
  aggregateSenders,
  buildQuery,
  htmlToText,
  listAttachments,
  loginCandidates,
  MAIL_CHANGING_TOOLS,
  MAIL_READING_TOOLS,
  parseHeaders,
  pickTextPart,
  selector,
  summarize,
} from '../src/mail.ts'

function message(
  uid: number,
  address: string,
  options: {
    name?: string
    subject?: string
    seen?: boolean
    headers?: string
  } = {},
): FetchMessageObject {
  return {
    seq: uid,
    uid,
    flags: new Set(options.seen ? ['\\Seen'] : []),
    envelope: {
      date: new Date(Date.UTC(2026, 10, uid)),
      subject: options.subject ?? `Subject ${String(uid)}`,
      from: [{ name: options.name, address }],
    },
    headers: options.headers ? Buffer.from(options.headers) : undefined,
  }
}

test('mail reads freely and changes the mailbox only after confirmation', () => {
  for (const name of MAIL_READING_TOOLS)
    assert.equal(classifyAssistantCall(`mcp__mail__${name}`), 'allow', name)
  for (const name of MAIL_CHANGING_TOOLS)
    assert.equal(classifyAssistantCall(`mcp__mail__${name}`), 'ask', name)
  // A tool that is not known to read is held back, whatever its name.
  assert.equal(classifyAssistantCall('mcp__mail__archive_all'), 'ask')
})

test('an Apple mail address is also tried without its domain', () => {
  assert.deepEqual(loginCandidates('jane.doe@icloud.com'), [
    'jane.doe@icloud.com',
    'jane.doe',
  ])
  assert.deepEqual(loginCandidates('jane@example.com'), ['jane@example.com'])
})

test('search criteria become an IMAP query', () => {
  assert.deepEqual(buildQuery({}), { all: true })
  assert.deepEqual(
    buildQuery({ since: '2026-10-08', from: ['shop.example'], unread: true }),
    { since: '2026-10-08', from: 'shop.example', seen: false },
  )
  assert.deepEqual(buildQuery({ from: ['a.example', 'b.example'] }), {
    or: [{ from: 'a.example' }, { from: 'b.example' }],
  })
  assert.deepEqual(buildQuery({ from: [] }), { all: true })
})

test('folded headers are unfolded and names are lower-cased', () => {
  const headers = parseHeaders(
    Buffer.from(
      'List-Unsubscribe: <mailto:u@shop.example>,\r\n <https://shop.example/u>\r\nList-ID: News <news.shop.example>\r\n\r\n',
    ),
  )
  assert.equal(
    headers.get('list-unsubscribe'),
    '<mailto:u@shop.example>, <https://shop.example/u>',
  )
  assert.equal(headers.get('list-id'), 'News <news.shop.example>')
})

test('a search result carries headers and marks, not the body', () => {
  const summary = summarize(
    message(7, 'deals@shop.example', {
      name: 'Shop',
      headers: 'List-Unsubscribe: <https://shop.example/u>\r\n',
    }),
  )
  assert.deepEqual(summary, {
    uid: 7,
    date: '2026-11-07T00:00',
    from: 'Shop <deals@shop.example>',
    subject: 'Subject 7',
    listUnsubscribe: '<https://shop.example/u>',
    unread: true,
  })
})

test('senders are counted by address or by domain, most frequent first', () => {
  const unsubscribe = 'List-Unsubscribe: <https://shop.example/u>\r\n'
  const messages = [
    message(1, 'Deals@Shop.example', { headers: unsubscribe, name: 'Shop' }),
    message(2, 'deals@shop.example', { headers: unsubscribe, seen: true }),
    message(3, 'news@shop.example', { headers: unsubscribe }),
    message(4, 'friend@mail.example', { seen: true }),
  ]
  const byAddress = aggregateSenders(messages, 'address')
  assert.deepEqual(
    byAddress.map(stat => [stat.sender, stat.count, stat.bulk, stat.unread]),
    [
      ['deals@shop.example', 2, 2, 1],
      ['friend@mail.example', 1, 0, 0],
      ['news@shop.example', 1, 1, 1],
    ],
  )
  const [top] = byAddress
  assert.ok(top)
  assert.deepEqual(top.names, ['Shop'])
  assert.equal(top.latest, '2026-11-02T00:00')
  const byDomain = aggregateSenders(messages, 'domain')
  assert.deepEqual(
    byDomain.map(stat => [stat.sender, stat.count]),
    [
      ['shop.example', 3],
      ['mail.example', 1],
    ],
  )
})

test('the readable part is plain text, otherwise HTML, never an attachment', () => {
  const structure = {
    type: 'multipart/mixed',
    childNodes: [
      {
        type: 'multipart/alternative',
        part: '1',
        childNodes: [
          { type: 'text/plain', part: '1.1' },
          { type: 'text/html', part: '1.2' },
        ],
      },
      {
        type: 'text/plain',
        part: '2',
        disposition: 'attachment',
        dispositionParameters: { filename: 'notes.txt' },
        size: 42,
      },
    ],
  }
  assert.deepEqual(pickTextPart(structure), { part: '1.1', html: false })
  assert.deepEqual(listAttachments(structure), [
    'notes.txt (text/plain, 42 bytes)',
  ])
  assert.deepEqual(pickTextPart({ type: 'text/html' }), {
    part: '1',
    html: true,
  })
  assert.equal(pickTextPart({ type: 'image/png', part: '1' }), undefined)
})

test('HTML turns into readable text with links kept', () => {
  const text = htmlToText(
    '<html><head><style>p{}</style></head><body><p>Hello&nbsp;there &amp; welcome</p><p><a href="https://shop.example/x">Shop now</a><br>Bye &#8212; &#x41;</p><script>alert(1)</script></body></html>',
  )
  assert.equal(
    text,
    'Hello there & welcome\nShop now [https://shop.example/x]\nBye — A',
  )
})

test('a changing tool needs an explicit selection, checked before connecting', () => {
  assert.throws(() => selector({ folder: 'INBOX' }), /Nothing selected/)
  assert.throws(
    () => selector({ folder: 'INBOX', uids: [1], from: ['shop.example'] }),
    /either/,
  )
  assert.doesNotThrow(() => selector({ folder: 'INBOX', uids: [1, 2] }))
  assert.doesNotThrow(() =>
    selector({ folder: 'INBOX', from: ['shop.example'] }),
  )
})

test('a long List-Unsubscribe is given whole, with its Post header', () => {
  const long = `<https://shop.example/u?token=${'a'.repeat(400)}>`
  const summary = summarize(
    message(1, 'deals@shop.example', {
      headers: `List-Unsubscribe: ${long}\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n`,
    }),
  )
  assert.equal(summary.listUnsubscribe, long)
  assert.equal(summary.listUnsubscribePost, 'List-Unsubscribe=One-Click')
})
