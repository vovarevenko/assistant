import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Home } from '../src/home.ts'
import { ProjectError, Projects, shownTitle } from '../src/projects.ts'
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

test('links that lead out of the home repository are not followed', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  // What another realm keeps: the assistant of this one put links to it into its own home.
  const outside = mkdtempSync(join(tmpdir(), 'assistant-outside-'))
  mkdirSync(join(outside, 'memory'))
  mkdirSync(join(outside, 'projects'))
  writeFileSync(join(outside, 'memory', 'secret.md'), 'Not this realm.')
  writeFileSync(join(outside, 'journal.md'), '- entry of another realm\n')
  writeFileSync(join(outside, 'projects', 'site.md'), '---\ntitle: Site\n---\n')
  rmSync(join(home.dir, 'memory'), { recursive: true })
  rmSync(join(home.dir, 'journal.md'))
  rmSync(join(home.dir, 'projects'), { recursive: true, force: true })
  symlinkSync(join(outside, 'memory'), join(home.dir, 'memory'))
  symlinkSync(join(outside, 'journal.md'), join(home.dir, 'journal.md'))
  symlinkSync(join(outside, 'projects'), join(home.dir, 'projects'))

  const context = home.context()
  assert.ok(!context.memory.includes('Not this realm'))
  assert.ok(!context.journal.includes('another realm'))
  assert.throws(() => home.appendJournal('mine', NOW))
  assert.equal(
    readFileSync(join(outside, 'journal.md'), 'utf8'),
    '- entry of another realm\n',
  )
  const projects = new Projects(config)
  assert.deepEqual(projects.list(), [])
  assert.equal(projects.get('site'), undefined)
  assert.throws(() => {
    projects.save({
      slug: 'site',
      title: 'Changed',
      status: 'active',
      dir: join(config.paths.workspace, 'site'),
      body: '',
    })
  }, ProjectError)
  assert.match(
    readFileSync(join(outside, 'projects', 'site.md'), 'utf8'),
    /title: Site/,
  )
})

test('a link is followed as the kernel follows it, not as its text reads', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const outside = mkdtempSync(join(tmpdir(), 'assistant-outside-'))
  mkdirSync(join(outside, 'x'))
  mkdirSync(join(outside, 'kept'))
  writeFileSync(join(outside, 'kept', 'secret.md'), 'Not this realm.')
  writeFileSync(join(outside, 'journal.md'), '- entry of another realm\n')
  symlinkSync(join(outside, 'x'), join(home.dir, 'deep'))
  rmSync(join(home.dir, 'memory'), { recursive: true })
  rmSync(join(home.dir, 'journal.md'))
  // As text, `deep/..` is the home itself; the kernel goes up from where `deep` leads.
  symlinkSync('deep/../kept', join(home.dir, 'memory'))
  symlinkSync('deep/../journal.md', join(home.dir, 'journal.md'))

  const context = home.context()
  assert.ok(!context.memory.includes('Not this realm'))
  assert.ok(!context.journal.includes('another realm'))
  assert.throws(() => home.appendJournal('mine', NOW))
  assert.equal(
    readFileSync(join(outside, 'journal.md'), 'utf8'),
    '- entry of another realm\n',
  )
})

test('ensuring the home leaves an entry in place of a template file alone, a link included', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const outside = mkdtempSync(join(tmpdir(), 'assistant-outside-'))
  rmSync(join(home.dir, 'reference'), { recursive: true })
  rmSync(join(home.dir, 'models.md'))
  // Links that lead nowhere: a write through them would create their targets.
  symlinkSync(join(outside, 'reference'), join(home.dir, 'reference'))
  symlinkSync(join(outside, 'models.md'), join(home.dir, 'models.md'))
  await home.ensure()
  assert.deepEqual(readdirSync(outside), [])
  assert.ok(lstatSync(join(home.dir, 'models.md')).isSymbolicLink())
})

test('a pipe in place of a note does not hold the gateway up', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  writeFileSync(join(home.dir, 'memory', 'kept.md'), 'Remembered.')
  execFileSync('mkfifo', [join(home.dir, 'memory', 'pipe.md')])
  rmSync(join(home.dir, 'journal.md'))
  execFileSync('mkfifo', [join(home.dir, 'journal.md')])
  const context = home.context()
  assert.ok(context.memory.includes('Remembered.'))
  assert.equal(context.journal, '')
  assert.throws(() => home.appendJournal('mine', NOW))
})

test('a note or a journal of any size costs the gateway a bounded read', async () => {
  const config = testConfig({ JOURNAL_TAIL_LINES: '2' })
  const home = new Home(config)
  await home.ensure()
  writeFileSync(join(home.dir, 'memory', 'kept.md'), 'Remembered.')
  // Sparse files: gigabytes by their size, nothing on the disk.
  const huge = join(home.dir, 'memory', 'huge.md')
  writeFileSync(huge, '')
  truncateSync(huge, 2 ** 31)
  const journal = join(home.dir, 'journal.md')
  writeFileSync(journal, '')
  truncateSync(journal, 2 ** 31)
  appendFileSync(
    journal,
    '\n- 2026-12-08 13:00 — old\n- 2026-12-08 13:01 — open',
  )
  const context = home.context()
  assert.ok(context.memory.includes('Remembered.'))
  assert.match(
    context.memory,
    /Did not fit, read when needed: memory\/huge\.md/,
  )
  assert.deepEqual(context.journal.split('\n'), [
    '- 2026-12-08 13:00 — old',
    '- 2026-12-08 13:01 — open',
  ])
  // The last line was left open: the entry starts on a line of its own.
  const entry = home.appendJournal('next', NOW)
  assert.deepEqual(home.context().journal.split('\n'), [
    '- 2026-12-08 13:01 — open',
    entry,
  ])
})

test('the inbox is neither made a project nor moved as one', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const projects = new Projects(config)
  mkdirSync(config.paths.inbox, { recursive: true })
  assert.throws(
    () => projects.create({ slug: 'inbox', title: 'Inbox' }),
    ProjectError,
  )
  projects.save({
    slug: 'mail',
    title: 'Mail',
    status: 'draft',
    dir: config.paths.inbox,
    body: '',
  })
  assert.throws(() => projects.rename('mail', 'letters'), ProjectError)
  assert.ok(existsSync(config.paths.inbox))
  rmSync(config.paths.inbox, { recursive: true })
  const notes = projects.create({ slug: 'notes', title: 'Notes' })
  assert.throws(
    () => projects.rename('notes', 'inbox'),
    /inbox cannot be a project/,
  )
  assert.ok(existsSync(notes.dir))
  symlinkSync(notes.dir, join(config.paths.workspace, 'alias'))
  assert.throws(
    () => projects.create({ slug: 'alias', title: 'Alias' }),
    /cannot be made or opened/,
  )
})

test('a rename moves the folder of a project only when it lies in the workspace', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const elsewhere = mkdtempSync(join(tmpdir(), 'assistant-elsewhere-'))
  writeFileSync(join(elsewhere, 'notes.md'), 'notes')
  projects.save({
    slug: 'grab',
    title: 'Grab',
    status: 'draft',
    dir: elsewhere,
    body: '',
  })
  const renamed = projects.rename('grab', 'grabbed')
  assert.equal(renamed.dir, elsewhere)
  assert.ok(existsSync(join(elsewhere, 'notes.md')))
  assert.ok(!existsSync(join(config.paths.workspace, 'grabbed')))
  assert.equal(projects.get('grabbed')?.dir, elsewhere)

  // A link in the workspace stays where it is: moving it would move nothing of the project.
  const linked = join(config.paths.workspace, 'linked')
  mkdirSync(config.paths.workspace, { recursive: true })
  symlinkSync(elsewhere, linked)
  projects.save({
    slug: 'linked',
    title: 'Linked',
    status: 'draft',
    dir: linked,
    body: '',
  })
  assert.equal(projects.rename('linked', 'relinked').dir, linked)
  assert.ok(lstatSync(linked).isSymbolicLink())
  assert.ok(!existsSync(join(config.paths.workspace, 'relinked')))

  // A folder deeper in the workspace stays: only a folder named directly in it moves.
  const nested = join(config.paths.workspace, 'group', 'deep')
  mkdirSync(nested, { recursive: true })
  projects.save({
    slug: 'deep',
    title: 'Deep',
    status: 'draft',
    dir: nested,
    body: '',
  })
  assert.equal(projects.rename('deep', 'deeper').dir, nested)
  assert.ok(existsSync(nested))
  assert.ok(!existsSync(join(config.paths.workspace, 'deeper')))

  // A folder written with a `..` is not followed at all.
  projects.save({
    slug: 'climb',
    title: 'Climb',
    status: 'draft',
    dir: `${config.paths.workspace}/x/../climb`,
    body: '',
  })
  assert.throws(() => projects.rename('climb', 'climbed'), ProjectError)
})

test('the reference index reads the start of each note, and a bounded amount of all of them', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const reference = join(home.dir, 'reference')
  // Notes the gateway would otherwise split line by line, hard links of one file included.
  const body = 'line\n'.repeat(30_000)
  for (let index = 0; index < 40; index += 1) {
    const name = `n${String(index).padStart(2, '0')}.md`
    writeFileSync(
      join(reference, name),
      `## Heading ${String(index)}\n${body}## Late\n`,
    )
  }
  const index = home.context().reference
  assert.match(index, /reference\/n00\.md: Heading 0/)
  assert.doesNotMatch(index, /Late/)
  assert.doesNotMatch(index, /Heading 39/)
  assert.match(index, /\d+ more notes are not indexed/)
})

test('a project card too large to read is neither listed nor replaced', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  projects.create({ slug: 'blog', title: 'Blog' })
  projects.create({ slug: 'shop', title: 'Shop' })
  const card = join(config.paths.home, 'projects', 'blog.md')
  appendFileSync(card, 'Notes.\n'.repeat(20_000))
  const size = readFileSync(card).length
  assert.equal(projects.get('blog'), undefined)
  assert.deepEqual(
    projects.list().map(project => project.slug),
    ['shop'],
  )
  assert.throws(
    () => projects.create({ slug: 'blog', title: 'Blog again' }),
    /already exists/,
  )
  assert.throws(() => projects.rename('shop', 'blog'), /already exists/)
  assert.equal(readFileSync(card).length, size)
})

test('a file in place of the folder of cards leaves the assistant without projects, not without sessions', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const cards = join(config.paths.home, 'projects')
  rmSync(cards, { recursive: true, force: true })
  writeFileSync(cards, '')
  assert.deepEqual(new Projects(config).list(), [])
})

test('a card name that cannot be checked is reported as such, not as a project that exists', async t => {
  if (process.getuid?.() === 0) {
    t.skip('root looks into any folder')
    return
  }
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const cards = join(config.paths.home, 'projects')
  mkdirSync(cards, { recursive: true })
  chmodSync(cards, 0o600)
  try {
    assert.throws(
      () => projects.create({ slug: 'blog', title: 'Blog' }),
      /cannot be checked: EACCES/,
    )
  } finally {
    chmodSync(cards, 0o755)
  }
})

test('the project cards of a list are read up to a bounded amount together', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const cards = join(config.paths.home, 'projects')
  mkdirSync(cards, { recursive: true })
  const card = `---\ntitle: Big\n---\n\n${'x'.repeat(60 * 1024)}\n`
  for (let index = 0; index < 30; index += 1)
    writeFileSync(join(cards, `big-${String(index).padStart(2, '0')}.md`), card)
  const listed = projects.list()
  assert.ok(listed.length > 10 && listed.length < 30, String(listed.length))
})

test('a long title is kept whole and only cut where it is shown', async () => {
  const config = testConfig()
  await new Home(config).ensure()
  const projects = new Projects(config)
  const title = `${'Long title '.repeat(40)}\u{1F600}`
  projects.create({ slug: 'long', title, status: 'draft' })
  // A rename reads the card and writes it again.
  projects.rename('long', 'longer')
  assert.equal(projects.get('longer')?.title, title)
  // The cut falls between characters, not inside one.
  const shown = shownTitle(`${'a'.repeat(199)}\u{1F600}\u{1F600}`)
  assert.equal(shown, `${'a'.repeat(199)}\u{1F600}`)
})

test('the journal is never written inside .git', async () => {
  const config = testConfig()
  const home = new Home(config)
  await home.ensure()
  const gitConfig = join(home.dir, '.git', 'config')
  const before = readFileSync(gitConfig, 'utf8')
  rmSync(join(home.dir, 'journal.md'))
  symlinkSync('.git/config', join(home.dir, 'journal.md'))
  assert.throws(() => home.appendJournal('mine', NOW))
  assert.equal(readFileSync(gitConfig, 'utf8'), before)
})
