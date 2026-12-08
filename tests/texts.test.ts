import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { ConfigError, ROOT_DIR } from '../src/config.ts'
import { selectLanguage, t } from '../src/texts.ts'

const REFERENCE = 'ru'

function catalog(language: string): Record<string, string> {
  const file = join(ROOT_DIR, 'texts', `${language}.json`)
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
}

/** Every file under a directory of the repository, as a path from its root. */
function files(dir: string): string[] {
  return readdirSync(join(ROOT_DIR, dir), { withFileTypes: true }).flatMap(
    entry => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? files(path) : [path]
    },
  )
}

const read = (path: string): string =>
  readFileSync(join(ROOT_DIR, path), 'utf8')

afterEach(() => {
  selectLanguage(ROOT_DIR, REFERENCE)
})

test('a text has its placeholders filled in', () => {
  const text = t('sessions.headless', { count: 3 })
  assert.ok(text.includes('3'), text)
  assert.ok(!text.includes('{'), text)
})

test('a language without a catalog is a configuration error', () => {
  assert.throws(() => {
    selectLanguage(ROOT_DIR, 'tlh')
  }, ConfigError)
})

test('a partial catalog keeps the reference wording for the keys it lacks', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-texts-'))
  mkdirSync(join(root, 'texts'))
  writeFileSync(
    join(root, 'texts', 'en.json'),
    JSON.stringify({ 'session.new': 'New session' }),
  )
  selectLanguage(root, 'en')
  assert.equal(t('session.new'), 'New session')
  assert.equal(
    t('session.background'),
    catalog(REFERENCE)['session.background'],
  )
})

test('every text in the catalog is used by the gateway', () => {
  const code = files('src').map(read).join('\n')
  const unused = Object.keys(catalog(REFERENCE)).filter(key => {
    const group = key.slice(0, key.lastIndexOf('.') + 1)
    // A key is either written out or built from its group, as in `command.${name}`.
    return !code.includes(`'${key}'`) && !code.includes(`\`${group}\${`)
  })
  assert.deepEqual(unused, [])
})

test('wording for the owner lives in the catalog, not in the code', () => {
  // The reference catalog is Russian, so Cyrillic in the code is a text that missed it.
  const offenders = ['src', 'scripts', 'deploy']
    .flatMap(files)
    .filter(path => /\p{Script=Cyrillic}/u.test(read(path)))
  assert.deepEqual(offenders, [])
})
