import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { Home } from '../src/home.ts'
import { ProjectError, Projects } from '../src/projects.ts'
import { testConfig } from './helpers.ts'

const NOW = Date.UTC(2026, 11, 8, 12, 5)

test('a fresh home is a git repository filled from the template', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  for (const file of [
    'journal.md',
    'models.md',
    'memory/preferences.md',
    'reference/people.md',
    'CLAUDE.md',
  ]) {
    assert.ok(existsSync(join(home.dir, file)), `${file} should exist`)
  }
  const log = execFileSync('git', ['log', '--oneline'], {
    cwd: home.dir,
    encoding: 'utf8',
  })
  assert.match(log, /initialise home/)
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], {
      cwd: home.dir,
      encoding: 'utf8',
    }),
    '',
  )
})

test('ensuring the home again never overwrites what is there', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  writeFileSync(join(home.dir, 'models.md'), 'my rules')
  await home.ensure()
  assert.equal(readFileSync(join(home.dir, 'models.md'), 'utf8'), 'my rules')
})

test('journal entries are appended as single timestamped lines', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const entry = home.appendJournal('Decided to move the blog\nto Astro', NOW)
  assert.equal(entry, '- 2026-12-08 13:05 — Decided to move the blog to Astro')
  home.appendJournal('Second entry', NOW + 60_000)
  const lines = readFileSync(join(home.dir, 'journal.md'), 'utf8')
    .trimEnd()
    .split('\n')
  assert.deepEqual(lines.slice(-2), [
    entry,
    '- 2026-12-08 13:06 — Second entry',
  ])
})

test('the context holds the memory, the reference index and the journal tail', async () => {
  const config = testConfig({ JOURNAL_TAIL_LINES: '2' })
  const home = new Home(config)
  await home.ensure()
  writeFileSync(
    join(home.dir, 'memory', 'preferences.md'),
    '# Preferences\n\n- Update dependencies on spare subscription capacity.',
  )
  writeFileSync(
    join(home.dir, 'reference', 'people.md'),
    '# People\n\n## Alice\n\nSister.\n\n## Bob Example\n\nAccountant, +1 555 0100.',
  )
  for (const text of ['first', 'second', 'third']) home.appendJournal(text, NOW)

  const context = home.context()
  assert.match(context.memory, /### memory\/preferences\.md/)
  assert.match(context.memory, /on spare subscription capacity/)
  assert.match(context.reference, /reference\/people\.md: Alice; Bob Example/)
  assert.ok(
    !context.reference.includes('555 0100'),
    'only entry names are indexed, not their contents',
  )
  assert.deepEqual(context.journal.split('\n'), [
    '- 2026-12-08 13:05 — second',
    '- 2026-12-08 13:05 — third',
  ])
  assert.match(context.modelPolicy, /Haiku/)
})

test('changes in the home are committed by sync', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  home.appendJournal('an entry', NOW)
  await home.sync('chore: sync')
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], {
      cwd: home.dir,
      encoding: 'utf8',
    }),
    '',
  )
  assert.match(
    execFileSync('git', ['log', '-1', '--format=%s'], {
      cwd: home.dir,
      encoding: 'utf8',
    }),
    /chore: sync/,
  )
})

test('a project is a folder in the workspace plus a card in the home', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const card = projects.create({
    slug: 'blog',
    title: 'Blog',
    notes: 'A personal blog on Astro.',
    repo: 'git@github.com:me/blog.git',
  })
  assert.equal(card.dir, join(config.paths.workspace, 'blog'))
  assert.ok(existsSync(card.dir))
  assert.deepEqual(projects.get('blog'), card)
  assert.deepEqual(
    projects.list().map(project => project.slug),
    ['blog'],
  )
})

test('card fields survive a save, including a deploy command with colons', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const card = projects.create({ slug: 'assistant', title: 'Assistant' })
  projects.save({
    ...card,
    deploy: '/opt/assistant/scripts/update.sh --branch dev:latest',
    model: 'opus',
    linearProject: 'abc-123',
  })
  const loaded = projects.get('assistant')
  assert.ok(loaded)
  assert.equal(
    loaded.deploy,
    '/opt/assistant/scripts/update.sh --branch dev:latest',
  )
  assert.equal(loaded.model, 'opus')
  assert.equal(loaded.linearProject, 'abc-123')
})

test('a draft becomes a real project by renaming it', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const draft = projects.create({
    slug: 'tmp-shop-idea',
    title: 'Shop idea',
    status: 'draft',
  })
  writeFileSync(join(draft.dir, 'notes.md'), 'notes')
  const renamed = projects.rename('tmp-shop-idea', 'shop')
  assert.equal(renamed.dir, join(config.paths.workspace, 'shop'))
  assert.equal(readFileSync(join(renamed.dir, 'notes.md'), 'utf8'), 'notes')
  assert.equal(projects.get('tmp-shop-idea'), undefined)
  assert.equal(projects.get('shop')?.title, 'Shop idea')
})

test('bad slugs and duplicates are refused', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  projects.create({ slug: 'blog', title: 'Blog' })
  assert.throws(
    () => projects.create({ slug: 'blog', title: 'Another blog' }),
    ProjectError,
  )
  assert.throws(
    () => projects.create({ slug: 'My Blog', title: 'x' }),
    ProjectError,
  )
  assert.throws(
    () => projects.create({ slug: 'blög', title: 'x' }),
    ProjectError,
  )
  assert.throws(
    () => projects.create({ slug: '../escape', title: 'x' }),
    ProjectError,
  )
  assert.equal(projects.get('../escape'), undefined)
})
