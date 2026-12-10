import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'

import {
  closedPlaces,
  closedReal,
  closedTarget,
  folderInside,
  inboxRoot,
  inside,
  locate,
  lstatInside,
  namesIn,
  namesInside,
  openFileInside,
  openFolderStrict,
  overlaps,
  readHeadInside,
  readInside,
  readTailInside,
  real,
  realOutside,
  realWithin,
  renameInside,
  walkBudget,
  within,
  writeInside,
} from '../src/files.ts'

/** A fresh folder, named as the kernel names it. */
const folder = (prefix: string): string =>
  realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))

test('a path is followed as the kernel follows it, or not at all', () => {
  const root = folder('assistant-files-')
  mkdirSync(join(root, 'deep', 'er'), { recursive: true })
  symlinkSync(join(root, 'deep', 'er'), join(root, 'a'))
  // As text, `a/../..` is the folder above the root; the kernel goes up from where `a` leads.
  symlinkSync('a/../..', join(root, 'up'))
  assert.equal(real(join(root, 'up')), root)
  assert.equal(
    real(join(root, 'a', 'missing', 'x')),
    join(root, 'deep', 'er', 'missing', 'x'),
  )

  for (const path of [
    'relative/x',
    `${root}/a/../x`,
    `${root}//a`,
    `${root}/a/`,
    `${root}/./a`,
  ])
    assert.throws(() => real(path), /plain absolute path/, path)
  // A link that leads nowhere, a link to itself, a folder the gateway may not look into.
  symlinkSync(join(root, 'gone'), join(root, 'dangling'))
  symlinkSync(join(root, 'loop'), join(root, 'loop'))
  assert.throws(() => real(join(root, 'dangling')))
  assert.throws(() => real(join(root, 'loop')))
  mkdirSync(join(root, 'locked'))
  chmodSync(join(root, 'locked'), 0o000)
  try {
    assert.throws(() => real(join(root, 'locked', 'x')))
  } finally {
    chmodSync(join(root, 'locked'), 0o755)
  }
})

test('only a regular file is read, and a file is written with the mode asked for', () => {
  const root = folder('assistant-files-')
  writeFileSync(join(root, 'note.md'), 'note')
  execFileSync('mkfifo', [join(root, 'pipe.md')])
  mkdirSync(join(root, 'dir.md'))
  assert.equal(readInside(join(root, 'note.md'), root), 'note')
  assert.equal(readInside(join(root, 'pipe.md'), root), undefined)
  assert.equal(readInside(join(root, 'dir.md'), root), undefined)
  assert.equal(readInside(join(root, 'missing.md'), root), undefined)

  writeInside(join(root, 'shared.jpg'), root, 'photo', 0o664)
  assert.equal(statSync(join(root, 'shared.jpg')).mode & 0o777, 0o664)
  // A folder in place of the file is not removed to make room.
  assert.throws(() => {
    writeInside(join(root, 'dir.md'), root, 'x')
  })
})

test('a path is inside a folder only once its links are followed', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-files-'))
  const outside = mkdtempSync(join(tmpdir(), 'assistant-outside-'))
  mkdirSync(join(root, 'notes'))
  symlinkSync(outside, join(root, 'away'))
  symlinkSync(join(root, 'notes'), join(root, 'near'))
  symlinkSync(join(outside, 'missing'), join(root, 'dangling'))
  assert.equal(inside(join(root, 'notes', 'a.md'), root), true)
  assert.equal(inside(join(root, 'near', 'a.md'), root), true)
  assert.equal(inside(join(root, 'away'), root), false)
  assert.equal(inside(join(root, 'away', 'a.md'), root), false)
  // A write through a link that leads nowhere would create its target.
  assert.equal(inside(join(root, 'dangling'), root), false)
  assert.equal(inside(join(root, 'no', 'such', 'folder'), root), false)
})

test('a file is written in place of a link, not through it', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-files-'))
  const outside = mkdtempSync(join(tmpdir(), 'assistant-outside-'))
  const target = join(outside, 'memory.md')
  writeFileSync(target, 'of another realm')
  mkdirSync(join(root, 'inbox'))
  symlinkSync(target, join(root, 'inbox', 'photo.jpg'))
  writeInside(join(root, 'inbox', 'photo.jpg'), root, 'photo')
  assert.equal(readFileSync(target, 'utf8'), 'of another realm')
  assert.equal(lstatSync(join(root, 'inbox', 'photo.jpg')).isFile(), true)

  // An inbox replaced by a link to another folder is not written to.
  symlinkSync(outside, join(root, 'moved'))
  assert.throws(() => {
    writeInside(join(root, 'moved', 'photo.jpg'), root, 'photo')
  })
})

test('a closed folder the gateway may not look into still closes what lies around it', () => {
  const root = folder('assistant-files-')
  const project = join(root, 'project')
  mkdirSync(project)
  // As a home of another unix user with mode 0750: the gateway may not look into it.
  const other = join(root, 'other-home')
  mkdirSync(join(other, '.claude'), { recursive: true })
  chmodSync(other, 0o000)
  try {
    const closed = join(other, '.claude')
    assert.throws(() => real(closed))
    assert.equal(closedReal(closed), closed)
    assert.equal(overlaps(project, [closed]), false)
    // What holds the closed folder is refused, and what lies in it cannot be followed at all.
    assert.equal(overlaps(root, [closed]), true)
    assert.throws(() => overlaps(join(closed, 'projects'), [closed]))
  } finally {
    chmodSync(other, 0o755)
  }
})

test('a file larger than the limit is not read, and the end of one is read from a line start', () => {
  const root = folder('assistant-files-')
  const big = join(root, 'big.md')
  // A sparse file takes no room on the disk, whatever its size.
  writeFileSync(big, '')
  truncateSync(big, 2 ** 31)
  assert.equal(readInside(big, root), undefined)

  const journal = join(root, 'journal.md')
  writeFileSync(journal, '- first\n- second\n- third\n')
  assert.equal(readInside(journal, root, 8), undefined)
  assert.equal(readTailInside(journal, root, 12), '- third\n')
  assert.equal(readTailInside(journal, root), '- first\n- second\n- third\n')
  assert.equal(readTailInside(join(root, 'missing.md'), root), undefined)
})

test('the inbox is checked against the workspace that holds it, under any spelling', () => {
  const root = folder('assistant-files-')
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  mkdirSync(join(workspace, 'inbox'), { recursive: true })
  mkdirSync(home)
  symlinkSync(workspace, join(root, 'alias'))
  assert.equal(
    inboxRoot({ inbox: join(workspace, 'inbox'), workspace, home }),
    workspace,
  )
  assert.equal(
    inboxRoot({ inbox: join(root, 'alias', 'inbox'), workspace, home }),
    workspace,
  )
  assert.equal(inboxRoot({ inbox: join(home, 'inbox'), workspace, home }), home)
  // An inbox that lies in neither gets nothing written.
  const apart = join(root, 'inbox')
  assert.equal(inboxRoot({ inbox: apart, workspace, home }), undefined)
})

test(
  'a path under the data volume of macOS is the same place as its root spelling',
  { skip: process.platform !== 'darwin' },
  () => {
    const root = folder('assistant-files-')
    mkdirSync(join(root, 'closed'))
    const alias = `/System/Volumes/Data${root}`
    assert.equal(real(join(alias, 'closed', 'x')), join(root, 'closed', 'x'))
    assert.equal(overlaps(join(alias, 'closed'), [join(root, 'closed')]), true)
    assert.equal(locate(join(alias, 'closed'), root), join(root, 'closed'))
  },
)

test('a folder is made inside its root part by part, never through a link', () => {
  const root = folder('assistant-make-')
  const elsewhere = folder('assistant-elsewhere-')
  assert.equal(
    folderInside(join(root, 'a', 'b', 'c'), root),
    join(root, 'a', 'b', 'c'),
  )
  assert.ok(statSync(join(root, 'a', 'b', 'c')).isDirectory())
  assert.equal(folderInside(join(root, 'a'), root), join(root, 'a'))
  symlinkSync(elsewhere, join(root, 'link'))
  assert.equal(folderInside(join(root, 'link', 'x', 'y'), root), undefined)
  assert.equal(existsSync(join(elsewhere, 'x')), false)
  writeFileSync(join(root, 'file'), '')
  assert.equal(folderInside(join(root, 'file'), root), undefined)
  // A folder removed since is made again.
  rmSync(join(root, 'a'), { recursive: true })
  assert.equal(folderInside(join(root, 'a', 'b'), root), join(root, 'a', 'b'))
})

test('a folder lists no more names than asked, and tells whether it had more', () => {
  const root = folder('assistant-names-')
  for (const name of ['a', 'b', 'c']) writeFileSync(join(root, name), '')
  assert.deepEqual(namesIn(root, 5).names.toSorted(), ['a', 'b', 'c'])
  assert.equal(namesIn(root, 5).complete, true)
  assert.equal(namesIn(root, 3).complete, true)
  const two = namesIn(root, 2)
  assert.equal(two.names.length, 2)
  assert.equal(two.complete, false)
})

test('the start of a file is read up to the last line that ends within the limit', () => {
  const root = folder('assistant-head-')
  const note = join(root, 'note.md')
  writeFileSync(note, 'one\ntwo\nthree\n')
  assert.deepEqual(readHeadInside(note, root, 100), {
    text: 'one\ntwo\nthree\n',
    read: 14,
  })
  assert.deepEqual(readHeadInside(note, root, 14), {
    text: 'one\ntwo\nthree\n',
    read: 14,
  })
  assert.deepEqual(readHeadInside(note, root, 13), {
    text: 'one\ntwo\n',
    read: 14,
  })
  // A sparse file of gigabytes costs a read of the limit, whatever is kept of it.
  const huge = join(root, 'huge.md')
  writeFileSync(huge, '')
  truncateSync(huge, 2 ** 31)
  assert.deepEqual(readHeadInside(huge, root, 1024), { text: '', read: 1025 })
})

test('a file is opened, a folder listed and an entry renamed only through a folder inside the root', () => {
  const root = folder('assistant-through-')
  const elsewhere = folder('assistant-elsewhere-')
  mkdirSync(join(root, 'sub'))
  writeFileSync(join(elsewhere, 'secret.md'), 'secret')
  symlinkSync(elsewhere, join(root, 'out'))
  const append = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
  // A link inside the root leads to its file; a link that leads nowhere is refused.
  symlinkSync(join('sub', 'journal.md'), join(root, 'journal.md'))
  assert.throws(() => openFileInside(join(root, 'journal.md'), root, append))
  assert.equal(existsSync(join(root, 'sub', 'journal.md')), false)
  writeFileSync(join(root, 'sub', 'journal.md'), '')
  const fd = openFileInside(join(root, 'journal.md'), root, append, 0o644)
  writeSync(fd, 'line\n')
  closeSync(fd)
  assert.equal(readFileSync(join(root, 'sub', 'journal.md'), 'utf8'), 'line\n')
  assert.throws(() =>
    openFileInside(join(root, 'out', 'journal.md'), root, append),
  )
  assert.equal(existsSync(join(elsewhere, 'journal.md')), false)

  assert.deepEqual(namesInside(join(root, 'sub'), root, 10)?.names, [
    'journal.md',
  ])
  assert.equal(namesInside(join(root, 'out'), root, 10), undefined)

  renameInside(join(root, 'sub'), root, 'journal.md', 'renamed.md')
  assert.deepEqual(readdirSync(join(root, 'sub')), ['renamed.md'])
  assert.throws(() => {
    renameInside(join(root, 'out'), root, 'secret.md', 'gone.md')
  })
  assert.deepEqual(readdirSync(elsewhere), ['secret.md'])
})

test('a folder opened strictly is made part by part and is never a link', () => {
  const root = folder('assistant-strict-')
  closeSync(openFolderStrict(join(root, 'a', 'b'), true).fd)
  assert.ok(statSync(join(root, 'a', 'b')).isDirectory())
  symlinkSync(join(root, 'a'), join(root, 'link'))
  assert.throws(() => openFolderStrict(join(root, 'link'), true))
  assert.throws(() => openFolderStrict(join(root, 'missing'), false))
  assert.equal(existsSync(join(root, 'missing')), false)
  assert.throws(() => openFolderStrict(`${root}/a/../a`, true))
  // On Linux a link on the way is refused too, and nothing is made behind it.
  if (process.platform === 'linux') {
    assert.throws(() => openFolderStrict(join(root, 'link', 'c'), true))
    assert.equal(existsSync(join(root, 'a', 'c')), false)
  }
})

test('a link that leads nowhere counts by its target, taken as written', () => {
  const root = folder('assistant-target-')
  symlinkSync(join(root, 'gone', 'deep'), join(root, 'dangling'))
  symlinkSync('dangling', join(root, 'relative'))
  assert.equal(closedTarget(join(root, 'dangling')), join(root, 'gone', 'deep'))
  assert.equal(
    closedTarget(join(root, 'dangling', 'bin')),
    join(root, 'gone', 'deep', 'bin'),
  )
  assert.equal(closedTarget(join(root, 'relative')), join(root, 'gone', 'deep'))
  assert.equal(closedTarget(join(root, 'missing')), join(root, 'missing'))
  // As the kernel does, `..` goes up from where the link before it leads.
  mkdirSync(join(root, 'real', 'sub'), { recursive: true })
  symlinkSync(join(root, 'real', 'sub'), join(root, 'lnk'))
  symlinkSync('lnk/../v2', join(root, 'dotdot'))
  assert.equal(
    closedTarget(join(root, 'dotdot', 'bin')),
    join(root, 'real', 'v2', 'bin'),
  )
  // A path that cannot be followed at all counts as written.
  symlinkSync(join(root, 'loop'), join(root, 'loop'))
  assert.equal(closedTarget(join(root, 'loop')), join(root, 'loop'))
})

test('a link through a folder outside the root and back is refused, whatever lies there', () => {
  const root = folder('assistant-walk-')
  const outside = folder('assistant-walk-out-')
  mkdirSync(join(root, 'notes'))
  writeFileSync(join(root, 'notes', 'a.md'), 'mine')
  mkdirSync(join(outside, 'exists'))
  const back = relative(outside, root)
  for (const guess of ['exists', 'missing']) {
    // As text the link goes out and back; the kernel goes back only from a folder that exists.
    symlinkSync(
      `${join(outside, guess)}/../${back}/notes/a.md`,
      join(root, `probe-${guess}`),
    )
    assert.equal(locate(join(root, `probe-${guess}`), root), undefined, guess)
    assert.equal(readInside(join(root, `probe-${guess}`), root), undefined)
    assert.equal(realWithin(join(root, `probe-${guess}`), root), undefined)
    assert.equal(
      realOutside(join(root, `probe-${guess}`), [outside]),
      undefined,
    )
  }
  // A link that stays inside goes where the kernel goes.
  symlinkSync('notes/../notes/a.md', join(root, 'near'))
  assert.equal(readInside(join(root, 'near'), root), 'mine')
  assert.equal(
    realWithin(join(root, 'near'), root),
    join(root, 'notes', 'a.md'),
  )
})

test('nothing inside a .git folder is reached, not even through a link', () => {
  const root = folder('assistant-git-')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'config'), '[core]\n')
  symlinkSync(join(root, '.git', 'config'), join(root, 'journal.md'))
  assert.equal(locate(join(root, '.git', 'config'), root), undefined)
  assert.equal(locate(join(root, 'journal.md'), root), undefined)
  assert.throws(() =>
    openFileInside(
      join(root, 'journal.md'),
      root,
      constants.O_WRONLY | constants.O_APPEND,
    ),
  )
  assert.throws(() => {
    writeInside(join(root, '.git', 'hooks'), root, 'x')
  })
  assert.equal(readFileSync(join(root, '.git', 'config'), 'utf8'), '[core]\n')
})

test('an entry is looked up only through a folder inside the root', () => {
  const root = folder('assistant-lstat-')
  const elsewhere = folder('assistant-lstat-out-')
  writeFileSync(join(elsewhere, 'secret.md'), 'x')
  writeFileSync(join(root, 'card.md'), 'x')
  symlinkSync(elsewhere, join(root, 'out'))
  symlinkSync(join(elsewhere, 'secret.md'), join(root, 'link.md'))
  assert.ok(lstatInside(join(root, 'card.md'), root)?.isFile())
  assert.ok(lstatInside(join(root, 'link.md'), root)?.isSymbolicLink())
  assert.equal(lstatInside(join(root, 'none.md'), root), undefined)
  // Through a folder that leads out the answer is the same, whether the file is there or not.
  assert.throws(
    () => lstatInside(join(root, 'out', 'secret.md'), root),
    /leads out/,
  )
  assert.throws(
    () => lstatInside(join(root, 'out', 'none.md'), root),
    /leads out/,
  )
})

test('a folder holds every path inside it, the top of the file system too', () => {
  assert.ok(within('/srv/x', '/srv'))
  assert.ok(!within('/srvx', '/srv'))
  assert.ok(within('/srv/x', '/'))
  assert.ok(within('/', '/'))
  assert.ok(overlaps('/', [folder('assistant-top-')]))
})

test('a path is within a root only when it ends up inside it', () => {
  const root = folder('assistant-within-')
  mkdirSync(join(root, 'ws'))
  symlinkSync('..', join(root, 'ws', 'up'))
  assert.equal(realWithin('/', join(root, 'ws')), undefined)
  assert.equal(realWithin(dirname(root), join(root, 'ws')), undefined)
  assert.equal(realWithin(join(root, 'ws', 'up'), join(root, 'ws')), undefined)
  assert.equal(
    realWithin(join(root, 'ws', 'project'), join(root, 'ws')),
    join(root, 'ws', 'project'),
  )
})

test('a link written through another spelling of the root is followed', () => {
  const base = folder('assistant-alias-')
  mkdirSync(join(base, 'disk', 'ws', 'notes'), { recursive: true })
  writeFileSync(join(base, 'disk', 'ws', 'notes', 'a.md'), 'mine')
  symlinkSync(join(base, 'disk'), join(base, 'alias'))
  const root = join(base, 'alias', 'ws')
  symlinkSync(join(root, 'notes'), join(base, 'disk', 'ws', 'byAlias'))
  assert.equal(
    locate(join(root, 'byAlias', 'a.md'), root),
    join(base, 'disk', 'ws', 'notes', 'a.md'),
  )
  assert.equal(readInside(join(root, 'byAlias', 'a.md'), root), 'mine')
  assert.equal(
    realWithin(join(root, 'byAlias'), root),
    join(base, 'disk', 'ws', 'notes'),
  )
})

test('a closed file or folder is known under any name that leads to it', () => {
  const base = folder('assistant-same-')
  mkdirSync(join(base, 'Closed'))
  writeFileSync(join(base, 'Closed', 'note.md'), 'x')
  writeFileSync(join(base, 'secret'), 'x')
  execFileSync('ln', [join(base, 'secret'), join(base, 'hard')])
  assert.equal(
    realOutside(join(base, 'hard'), [join(base, 'secret')]),
    undefined,
  )
  assert.equal(
    realOutside(join(base, 'Closed', 'note.md'), [join(base, 'Closed')]),
    undefined,
  )
  // A disk that ignores letter case reaches the folder under another spelling as well.
  const other = join(base, 'CLOSED', 'note.md')
  if (existsSync(other))
    assert.equal(realOutside(other, [join(base, 'Closed')]), undefined)
  // macOS reaches the data volume under `/System/Volumes/Data` too.
  const long = join('/System/Volumes/Data', base, 'Closed')
  if (process.platform === 'darwin' && existsSync(long)) {
    symlinkSync(long, join(base, 'viaData'))
    assert.equal(
      realOutside(join(base, 'viaData', 'note.md'), [join(base, 'Closed')]),
      undefined,
    )
  }
  assert.equal(
    realOutside(join(base, 'hard'), [join(base, 'Closed')]),
    join(base, 'hard'),
  )
})

test('a path whose folder cannot be followed counts as written', () => {
  const root = folder('assistant-unfollowed-')
  symlinkSync(join(root, 'loop'), join(root, 'loop'))
  writeFileSync(join(root, 'file'), 'x')
  assert.equal(
    closedTarget(join(root, 'loop', 'bin')),
    join(root, 'loop', 'bin'),
  )
  assert.equal(
    closedTarget(join(root, 'file', 'bin')),
    join(root, 'file', 'bin'),
  )
})

test('the places a path depends on are the links met on the way and where it leads', () => {
  const root = folder('assistant-places-')
  mkdirSync(join(root, 'dotfiles', 'ssh'), { recursive: true })
  mkdirSync(join(root, 'home', '.ssh'), { recursive: true })
  symlinkSync(join(root, 'dotfiles'), join(root, 'links'))
  symlinkSync(
    join(root, 'links', 'ssh', 'config'),
    join(root, 'home', '.ssh', 'config'),
  )
  assert.deepEqual(closedPlaces(join(root, 'home', '.ssh', 'config')), [
    join(root, 'home', '.ssh', 'config'),
    join(root, 'links'),
    join(root, 'dotfiles', 'ssh', 'config'),
  ])
  assert.deepEqual(closedPlaces(join(root, 'dotfiles')), [
    join(root, 'dotfiles'),
  ])
})

test('a `..` in a path is taken after the link in front of it', () => {
  const root = folder('assistant-dotdot-')
  mkdirSync(join(root, 'opt', 'tools', 'lib'), { recursive: true })
  mkdirSync(join(root, 'opt', 'tools', 'bin'))
  mkdirSync(join(root, 'dev'))
  symlinkSync(join(root, 'opt', 'tools', 'lib'), join(root, 'dev', 'link'))
  assert.deepEqual(closedPlaces(`${join(root, 'dev', 'link')}/../bin`), [
    join(root, 'dev', 'link'),
    join(root, 'opt', 'tools', 'bin'),
  ])
  symlinkSync(join(root, 'opt', 'tools', 'missing'), join(root, 'dev', 'new'))
  assert.deepEqual(closedPlaces(`${join(root, 'dev', 'new')}/../bin`), [
    join(root, 'dev', 'new'),
    join(root, 'opt', 'tools', 'bin'),
  ])
})

test('a walk ends after a bounded number of names, however long the links make it', () => {
  const root = folder('assistant-steps-')
  mkdirSync(join(root, 'a'))
  // Twelve links of 200 steps there and back each: the kernel follows them, the gateway's walk
  // gives up instead of holding the only thread.
  const hops = 12
  for (let index = 0; index < hops; index += 1)
    symlinkSync(
      `${'a/../'.repeat(200)}${index + 1 < hops ? `l${String(index + 1)}` : 'a'}`,
      join(root, `l${String(index)}`),
    )
  assert.equal(realpathSync.native(join(root, 'l0')), join(root, 'a'))
  assert.equal(realWithin(join(root, 'l0'), root), undefined)
  assert.equal(realWithin(join(root, 'l11'), root), join(root, 'a'))
})

test('the places of a path that leads further than a walk goes are not known', () => {
  const root = folder('assistant-far-')
  mkdirSync(join(root, 'a'))
  const hops = 12
  for (let index = 0; index < hops; index += 1)
    symlinkSync(
      `${'a/../'.repeat(200)}${index + 1 < hops ? `l${String(index + 1)}` : 'tools'}`,
      join(root, `l${String(index)}`),
    )
  assert.throws(() => closedPlaces(join(root, 'l0')), /further/)
  assert.equal(closedTarget(join(root, 'l11')), join(root, 'tools'))
  // A `.` after a link that leads nowhere is where the link leads, as the kernel takes it.
  symlinkSync('nowhere', join(root, 'dangling'))
  assert.deepEqual(closedPlaces(`${join(root, 'dangling')}/.`), [
    join(root, 'dangling'),
    join(root, 'nowhere'),
  ])
})

test('the walks of one budget find nothing once it is spent', () => {
  const root = folder('assistant-budget-')
  mkdirSync(join(root, 'notes'))
  for (let index = 0; index < 20; index += 1)
    writeFileSync(join(root, 'notes', `n${String(index)}.md`), 'note')
  const read = (cost: number) =>
    walkBudget(cost, spent => {
      const texts: string[] = []
      for (let index = 0; index < 20 && !spent(); index += 1) {
        const text = readInside(
          join(root, 'notes', `n${String(index)}.md`),
          root,
        )
        if (text !== undefined) texts.push(text)
      }
      return texts
    })
  const whole = read(1 << 20)
  assert.equal(whole.complete, true)
  assert.equal(whole.value.length, 20)
  const cut = read(4 * 1024)
  assert.equal(cut.complete, false)
  assert.ok(
    cut.value.length > 0 && cut.value.length < 20,
    String(cut.value.length),
  )
  // Outside a budget every walk has its own.
  assert.equal(readInside(join(root, 'notes', 'n19.md'), root), 'note')
})

test('a closed folder that cannot be followed is closed where it lies and refuses nothing else', () => {
  const root = folder('assistant-closed-loop-')
  symlinkSync(join(root, 'loop'), join(root, 'loop'))
  mkdirSync(join(root, 'project'))
  assert.equal(overlaps(join(root, 'project'), [join(root, 'loop')]), false)
  assert.equal(overlaps(root, [join(root, 'loop')]), true)
  assert.equal(
    realOutside(join(root, 'project', 'file'), [join(root, 'loop')]),
    join(root, 'project', 'file'),
  )
})
