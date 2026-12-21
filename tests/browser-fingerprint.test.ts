import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { chromiumUserAgent } from '../src/browser/fingerprint.ts'

/**
 * A folder of Playwright MCP with a `playwright-core` that, like the real one, exports its
 * `package.json` but not `browsers.json`.
 */
function playwrightFolder(browsers: unknown): NodeJS.Require {
  const root = mkdtempSync(join(tmpdir(), 'fingerprint-'))
  const core = join(root, 'node_modules', 'playwright-core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"private":true}\n')
  writeFileSync(
    join(core, 'package.json'),
    JSON.stringify({
      name: 'playwright-core',
      version: '1.67.0',
      exports: { '.': './index.js', './package.json': './package.json' },
    }),
  )
  writeFileSync(join(core, 'browsers.json'), JSON.stringify(browsers))
  return createRequire(join(root, 'package.json'))
}

test('the user agent names the Chrome of the headless shell, not HeadlessChrome', () => {
  const load = playwrightFolder({
    browsers: [
      { name: 'chromium', browserVersion: '150.0.1.2' },
      { name: 'chromium-headless-shell', browserVersion: '160.0.8195.19' },
    ],
  })
  assert.throws(() => load.resolve('playwright-core/browsers.json'), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  })
  const agent = chromiumUserAgent(load)
  assert.equal(
    agent,
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
  )
  assert.doesNotMatch(agent, /Headless/)
})

test('a missing version of the headless shell is an error, not a silent fallback', () => {
  const load = playwrightFolder({
    browsers: [{ name: 'chromium', browserVersion: '160.0.1.2' }],
  })
  assert.throws(() => chromiumUserAgent(load), /chromium-headless-shell/)
})
