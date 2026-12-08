import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  isPublicAddress,
  performUnsubscribe,
  pickUnsubscribe,
  type Send,
  unsubscribeUris,
} from '../src/unsubscribe.ts'

test('every address of the header is listed in order', () => {
  assert.deepEqual(
    unsubscribeUris('<mailto:u@shop.example>, <https://shop.example/u?a=1>'),
    ['mailto:u@shop.example', 'https://shop.example/u?a=1'],
  )
})

test('one-click is chosen only when the sender declares it', () => {
  const header = '<mailto:u@shop.example>, <https://shop.example/u>'
  const post = pickUnsubscribe(header, 'List-Unsubscribe=One-Click')
  assert.ok(!('error' in post))
  assert.equal(post.method, 'POST')
  assert.equal(post.url.href, 'https://shop.example/u')
  const get = pickUnsubscribe(header, undefined)
  assert.ok(!('error' in get))
  assert.equal(get.method, 'GET')
})

test('mailto and plain http cannot be used', () => {
  assert.ok('error' in pickUnsubscribe(undefined, undefined))
  assert.ok('error' in pickUnsubscribe('<mailto:u@shop.example>', undefined))
  assert.ok('error' in pickUnsubscribe('<http://shop.example/u>', undefined))
})

test('only public addresses are reachable', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '192.168.0.1',
    '172.16.5.5',
    '169.254.169.254',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    'not-an-address',
  ])
    assert.equal(isPublicAddress(address), false, address)
  for (const address of ['8.8.8.8', '93.184.216.34', '2606:4700::1111'])
    assert.equal(isPublicAddress(address), true, address)
})

test('the one-click request carries the fixed body', async () => {
  const calls: [string, string, string | undefined][] = []
  const send: Send = (method, url, body) => {
    calls.push([method, url.href, body])
    return Promise.resolve({ status: 200 })
  }
  const target = pickUnsubscribe(
    '<https://shop.example/u>',
    'List-Unsubscribe=One-Click',
  )
  assert.ok(!('error' in target))
  const result = await performUnsubscribe(target, send)
  assert.deepEqual(calls, [
    ['POST', 'https://shop.example/u', 'List-Unsubscribe=One-Click'],
  ])
  assert.deepEqual(result, {
    method: 'POST',
    host: 'shop.example',
    status: 200,
    ok: true,
  })
})

const toInternal: Send = () =>
  Promise.resolve({ status: 302, location: 'https://127.0.0.1/admin' })
const loop: Send = () => Promise.resolve({ status: 302, location: '/a' })

test('redirects are followed and every hop is checked', async () => {
  const hops: string[] = []
  const send: Send = (_method, url) => {
    hops.push(url.href)
    return Promise.resolve(
      url.pathname === '/a' ? { status: 302, location: '/b' } : { status: 204 },
    )
  }
  const result = await performUnsubscribe(
    { method: 'GET', url: new URL('https://shop.example/a') },
    send,
  )
  assert.deepEqual(hops, ['https://shop.example/a', 'https://shop.example/b'])
  assert.equal(result.ok, true)

  await assert.rejects(
    performUnsubscribe(
      { method: 'GET', url: new URL('https://shop.example/a') },
      toInternal,
    ),
    /public internet/,
  )
  await assert.rejects(
    performUnsubscribe({ method: 'GET', url: new URL('https://[::1]/u') }, () =>
      Promise.resolve({ status: 200 }),
    ),
    /public internet/,
  )
})

test('a redirect loop ends with an error', async () => {
  await assert.rejects(
    performUnsubscribe(
      { method: 'GET', url: new URL('https://shop.example/a') },
      loop,
    ),
    /Too many redirects/,
  )
})

test('an error status is reported, not thrown', async () => {
  const result = await performUnsubscribe(
    { method: 'GET', url: new URL('https://shop.example/a') },
    () => Promise.resolve({ status: 404 }),
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 404)
})
