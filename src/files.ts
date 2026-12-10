import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/**
 * Paths the gateway touches on behalf of an agent. The gateway runs outside the sandbox, and an
 * agent can put a symbolic link wherever it may write: a link followed by the gateway would
 * carry files of another realm into this one, or write this realm's files into another.
 *
 * Links are followed the way the kernel follows them, with realpath(3). Node's own realpath and
 * `resolve()` drop a `..` before the link in front of it is followed, so they can name another
 * file than the one an open reaches. A path an agent wrote is taken only when it is plain.
 */

/** True when `path` is `parent` or lies inside it. Both are taken as written. */
export const within = (path: string, parent: string): boolean =>
  path === parent ||
  path.startsWith(parent.endsWith(sep) ? parent : parent + sep)

/** True when `path` is absolute and has no `.` or `..` part and no doubled or trailing slash. */
export const plain = (path: string): boolean =>
  isAbsolute(path) && resolve(path) === path

/** On macOS the data volume is also reachable under this folder: `/Users` is `<it>/Users`. */
const DATA_VOLUME = '/System/Volumes/Data'

/**
 * The spelling of `path` without the data volume prefix of macOS, when both name the same
 * folder. realpath(3) keeps whichever spelling it is given, and a check that compares paths as
 * text would take the long one for another place.
 */
function rootSpelling(path: string): string {
  if (process.platform !== 'darwin' || !within(path, DATA_VOLUME)) return path
  const short = path.slice(DATA_VOLUME.length) || '/'
  const long = statSync(path, { throwIfNoEntry: false })
  const same = statSync(short, { throwIfNoEntry: false })
  if (long === undefined || same === undefined) return path
  return long.dev === same.dev && long.ino === same.ino ? short : path
}

/** An error of a folder the gateway may not look into. */
const isAccessError = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'EACCES' || error.code === 'EPERM')

/** An error of a path that goes on under something that is not a folder. */
const isNotFolder = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOTDIR'

/**
 * The refusal of a path that leads where an agent of the realm may not go. The same words answer
 * a path that cannot be followed: an agent chooses the path, and an answer that differs would
 * tell it what lies in another realm.
 */
export const LEADS_ELSEWHERE =
  'belongs to another realm or to the gateway, or cannot be followed'

/** Why `real` could not follow `path`, in words for the owner. */
export function whyUnfollowed(path: string, error: unknown): string {
  if (!plain(path))
    return 'cannot be followed: it must be a plain absolute path'
  if (isAccessError(error)) return 'lies where the gateway user may not look'
  return LEADS_ELSEWHERE
}

/**
 * Follows the links of a plain absolute path as far as it exists and takes the rest as written.
 * `blind` decides whether a folder the gateway may not look into ends the walk as a missing
 * entry does, or throws.
 */
function follow(path: string, blind: boolean): string {
  if (!plain(path)) throw new Error(`${path} is not a plain absolute path`)
  let existing = path
  const rest: string[] = []
  for (;;) {
    try {
      if (lstatSync(existing, { throwIfNoEntry: false }) !== undefined) break
    } catch (error) {
      // A name under a file is missing as any other: an error would tell that the file is there.
      if (!isNotFolder(error) && (!blind || !isAccessError(error))) throw error
    }
    rest.unshift(basename(existing))
    existing = dirname(existing)
  }
  return join(rootSpelling(realpathSync.native(existing)), ...rest)
}

/**
 * A plain absolute path with its links followed as far as it exists; the rest is taken as
 * written. Throws for a path that is not plain, for a link that leads nowhere and for a folder
 * the gateway may not look into: a path it cannot follow is a path it cannot vouch for.
 */
export const real = (path: string): string => follow(path, false)

/**
 * A closed folder as far as the gateway sees it: its links followed up to a folder the gateway
 * may not look into, the rest as written. Nothing the gateway vouches for lies behind such a
 * folder, because `real` throws for every path there.
 */
export const closedReal = (path: string): string => follow(path, true)

/** Links followed in a row before a path is taken for one that loops. */
const HOPS = 40

/**
 * The longest path, in bytes, that the kernel takes. A walk through open folders could go on
 * deeper, but nothing found there could be reached by its path afterwards.
 */
const PATH_MAX = 4096

/**
 * What one walk may cost, counted in bytes of the paths it looks at, each name at least
 * `NAME_COST`: every name is a system call and a path as long as it is, links of `x/..` pairs
 * lead nowhere at any cost, and the walk holds up the gateway's only thread.
 */
const WALK_COST = 1 << 20
const NAME_COST = 256

/** The budget the walks of a `walkBudget` share, while one runs. */
let shared: { left: number } | undefined

/**
 * Runs `read` with one budget of `cost` for all the walks in it: an agent can make any number of
 * files, each a link that costs a walk all it may, and a list of them is read on the gateway's
 * only thread. Once the budget is spent, every walk in it finds nothing, and `spent` tells
 * `read` to stop. Returns what `read` returns and whether the budget held out.
 */
export function walkBudget<T>(
  cost: number,
  read: (spent: () => boolean) => T,
): { value: T; complete: boolean } {
  const outer = shared
  const budget = outer ?? { left: cost }
  const spent = () => budget.left < 0
  shared = budget
  try {
    const value = read(spent)
    return { value, complete: !spent() }
  } finally {
    shared = outer
  }
}

/** Takes `cost` from the walk's own budget and from the shared one; false once either is spent. */
function charge(own: { left: number }, cost: number): boolean {
  own.left -= cost
  if (shared !== undefined) shared.left -= cost
  return own.left >= 0 && (shared === undefined || shared.left >= 0)
}

/** `name` in `folder`, both plain. */
const into = (folder: string, name: string): string =>
  folder === sep ? `${sep}${name}` : `${folder}${sep}${name}`

/**
 * A path as the file system compares names: on macOS in one Unicode form and one letter case,
 * folded as APFS folds it (`ẞ` and `ß` as `ss`, `ſ` as `s`, `ﬁ` as `fi`). The gateway
 * also refuses names that this comparison equates but APFS keeps apart.
 */
export const foldName = (path: string): string =>
  process.platform === 'darwin'
    ? path
        .normalize('NFC')
        .toLowerCase()
        .toUpperCase()
        .toLowerCase()
        .normalize('NFC')
    : path

/**
 * The spelling of `path` without the data volume prefix of macOS, when its first folder is the
 * same under both: the walk below looks at nothing outside the folders it is allowed.
 */
function shortSpelling(path: string): string {
  if (process.platform !== 'darwin' || !within(path, DATA_VOLUME)) return path
  const short = path.slice(DATA_VOLUME.length) || '/'
  const first = short.split(sep)[1] ?? ''
  const long = statSync(join(DATA_VOLUME, first), { throwIfNoEntry: false })
  const same = statSync(join('/', first), { throwIfNoEntry: false })
  if (long === undefined || same === undefined) return path
  return long.dev === same.dev && long.ino === same.ino ? short : path
}

/** How `walk` takes what it cannot look at. */
interface WalkRules {
  /** Whether the walk may look at `path`; the answer must not depend on what lies there. */
  may: (path: string) => boolean
  /** Whether more than the last name may be missing; the rest is then taken as written. */
  rest: boolean
  /** Whether a folder the gateway may not look into counts as missing rather than failing. */
  blind?: boolean
  /** Whether the walk may go on from an entry it found that is not a link. */
  enter?: (entry: Stats) => boolean
  /** Told of every link the walk meets, by the path it was met at. */
  link?: (path: string) => void
  /** Whether `path` may hold `.` and `..`, taken after the link in front of them as the kernel does. */
  written?: boolean
  /** Told when the walk stops on what it may cost or on the longest path, not on what it found. */
  cut?: () => void
}

/**
 * The folder a walk stands in. On Linux it is held open, with every folder above it, and the
 * names in it are looked at through the open folder: a folder an agent swaps for a link after
 * the walk went into it is not followed, so the walk looks at nothing in another realm, not even
 * the text of a link there. Elsewhere names are looked at by path.
 */
interface Standing {
  path: string
  /** The open folders from the top of the file system down to `path`, on Linux. */
  open: number[]
}

/** The flags that open a folder as a place on the way, never through a link. */
const PLACE = (): number =>
  O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW

/** The path of `name` in the folder the walk stands in. */
function nameIn(standing: Standing, name: string): string {
  const folder = standing.open.at(-1)
  return folder === undefined
    ? into(standing.path, name)
    : `/proc/self/fd/${String(folder)}/${name}`
}

/** Closes the open folders below the first `keep` of them. */
function closeBelow(standing: Standing, keep: number): void {
  while (standing.open.length > Math.max(keep, 0)) {
    const fd = standing.open.pop()
    if (fd !== undefined) closeSync(fd)
  }
}

/** Stands the walk in `path`, a folder whose links are followed, opened from the top down. */
function standIn(standing: Standing, path: string): void {
  closeBelow(standing, 0)
  standing.path = path
  if (process.platform !== 'linux') return
  standing.open.push(openSync('/', PLACE()))
  try {
    for (const name of path.split(sep).filter(Boolean))
      standing.open.push(openSync(nameIn(standing, name), PLACE()))
  } catch (error) {
    if (!isMissing(error)) throw error
    // Nothing lies in a folder the gateway has not made yet: every name there is missing.
    closeBelow(standing, 0)
  }
}

/** Goes into `name`, the folder `entry` found in the folder the walk stands in. */
function goInto(standing: Standing, name: string, entry: Stats): void {
  if (standing.open.length > 0) {
    const fd = openSync(nameIn(standing, name), PLACE())
    standing.open.push(fd)
    // What was opened must be what was looked at: anything else was put there in between.
    const opened = fstatSync(fd)
    if (opened.dev !== entry.dev || opened.ino !== entry.ino)
      throw new Error(`${into(standing.path, name)} changed while walked`)
  }
  standing.path = into(standing.path, name)
}

/** Goes up to the folder that holds the one the walk stands in. */
function goUp(standing: Standing): void {
  if (standing.path === sep) return
  standing.path = standing.path.slice(0, standing.path.lastIndexOf(sep)) || sep
  closeBelow(standing, standing.open.length - 1)
}

/**
 * Where `path` leads once every link is followed, worked out one name at a time as the kernel
 * does it, or undefined. An agent writes the links: a link that leads through a folder of
 * another realm and back with `..` would tell by the answer whether that folder exists, so the
 * walk stops before it looks at a name `may` refuses, and every failure gives the same answer.
 * A path under `root` starts the walk where `root` leads: the gateway chose that part. When only
 * the last name may be missing, it must not be one a link leads to: a write would create it.
 */
function walk(
  path: string,
  root: string | undefined,
  rules: WalkRules,
): string | undefined {
  if (!isAbsolute(path) || (!rules.written && !plain(path))) return undefined
  const standing: Standing = { path: sep, open: [] }
  try {
    let start = shortSpelling(path)
    if (root !== undefined && within(path, root)) {
      standIn(standing, real(root))
      start = path.slice(root.length)
    } else standIn(standing, sep)
    // Names still to walk, the next one last, each with whether a link gave it.
    const names = start
      .split(sep)
      .filter(Boolean)
      .toReversed()
      .map(name => ({ name, linked: false }))
    let hops = 0
    const budget = { left: WALK_COST }
    for (let next = names.pop(); next !== undefined; next = names.pop()) {
      const { name } = next
      const look = into(standing.path, name)
      if (
        !charge(budget, Math.max(look.length, NAME_COST)) ||
        Buffer.byteLength(look) >= PATH_MAX
      ) {
        rules.cut?.()
        return undefined
      }
      if (name === '.') continue
      if (name === '..') {
        goUp(standing)
        continue
      }
      if (!rules.may(look)) return undefined
      let entry: Stats | undefined
      try {
        entry = lstatSync(nameIn(standing, name), { throwIfNoEntry: false })
      } catch (error) {
        if (!rules.blind || !isAccessError(error)) throw error
      }
      if (entry === undefined) {
        if (!rules.rest && (names.length > 0 || next.linked)) return undefined
        // A missing path holds no links. A program's settings path can become reachable if
        // that part is created later. When it climbs back to an existing folder, resume walking.
        let missing = look
        while (missing !== standing.path) {
          const more = names.pop()
          if (more === undefined) return missing
          if (more.name === '.') continue
          if (more.name === '..') {
            if (!rules.written) return undefined
            missing = dirname(missing)
            continue
          }
          missing = into(missing, more.name)
          if (
            !charge(budget, Math.max(missing.length, NAME_COST)) ||
            Buffer.byteLength(missing) >= PATH_MAX
          ) {
            rules.cut?.()
            return undefined
          }
          if (!rules.may(missing)) return undefined
        }
        continue
      }
      if (entry.isSymbolicLink()) {
        hops += 1
        if (hops > HOPS) return undefined
        rules.link?.(look)
        const text = readlinkSync(nameIn(standing, name))
        if (isAbsolute(text)) standIn(standing, sep)
        names.push(
          ...text
            .split(sep)
            .filter(Boolean)
            .toReversed()
            .map(part => ({ name: part, linked: true })),
        )
        continue
      }
      if (rules.enter && !rules.enter(entry)) return undefined
      if (names.length === 0) return look
      if (!entry.isDirectory()) return undefined
      goInto(standing, name, entry)
    }
    return standing.path
  } catch {
    return undefined
  } finally {
    closeBelow(standing, 0)
  }
}

/**
 * True when `path` is `folder`, lies in it or on the way to it, or is a name at the top of the
 * file system: none of those tells anything of the folders of a realm, and `/var` of macOS
 * leads to `/private/var`.
 */
const onTheWay = (path: string, folder: string): boolean =>
  dirname(path) === '/' || within(path, folder) || within(folder, path)

/**
 * Whether the walk may look at `path` on its way into the folder `root`, which leads to `top`:
 * the names on the way to either spelling of it were chosen by the gateway.
 */
const towards =
  (root: string, top: string) =>
  (path: string): boolean =>
    onTheWay(path, top) || onTheWay(path, root)

/**
 * Where `path` leads, links followed, when it lies in the folder `root` and every name on the way
 * lies there or on the way to it; the missing rest is taken as written. Undefined otherwise,
 * whatever lies outside: the answer to an agent of one realm tells nothing of the folders of
 * another.
 */
export function realWithin(path: string, root: string): string | undefined {
  try {
    const top = real(root)
    const target = walk(path, root, { may: towards(root, top), rest: true })
    return target !== undefined && within(target, top) ? target : undefined
  } catch {
    return undefined
  }
}

/** What a file is, whatever names lead to it. */
const identity = (entry: Stats): string =>
  `${String(entry.dev)}:${String(entry.ino)}`

/**
 * Where `path` leads, links followed, when no name on the way lies in one of the closed
 * `folders`; only the last name may be missing. Undefined otherwise, whatever lies there. A
 * closed folder is also known by what it is rather than by its name: macOS reaches it under the
 * name in other letter case and under the data volume.
 */
export function realOutside(
  path: string,
  folders: readonly string[],
): string | undefined {
  try {
    const closed = folders.map(closedAt)
    const known = new Set(
      closed.flatMap(folder => {
        try {
          const entry = statSync(folder, { throwIfNoEntry: false })
          return entry === undefined ? [] : [identity(entry)]
        } catch {
          // Nothing the gateway may not look into is reached by another name either.
          return []
        }
      }),
    )
    return walk(path, undefined, {
      may: next => !closed.some(folder => within(next, folder)),
      rest: false,
      enter: entry => !known.has(identity(entry)),
    })
  } catch {
    return undefined
  }
}

/**
 * Where `path` leads as `closedReal` follows it, except that a link that leads nowhere leads to
 * its target: a folder made there later is reached through the link. A path that cannot be
 * followed at all, through a link that loops or through a file, counts as written. Throws as
 * `closedPlaces` does.
 */
export const closedTarget = (path: string): string =>
  closedPlaces(path).at(-1) ?? path

/**
 * The places an absolute path depends on, in the spelling `real` gives the paths they are checked
 * against: every link met on the way, at the place the link lies, and last where the path leads,
 * as `closedTarget` tells. Whoever may write where one of them lies decides what the path
 * reaches. A `..` goes up from where the link in front of it leads, as the kernel takes it.
 * Throws for a path whose links lead further than a walk may go: what lies past that is unknown.
 */
export function closedPlaces(path: string): string[] {
  const links: string[] = []
  const walked = { cut: false }
  const target = walk(path, undefined, {
    may: () => true,
    rest: true,
    blind: true,
    link: at => links.push(at),
    written: true,
    cut: () => {
      walked.cut = true
    },
  })
  if (walked.cut)
    throw new Error(`${path} leads further than the gateway follows`)
  const written = plain(path) ? path : resolve(path)
  return [...links.map(linkPlace), closedAt(target ?? linkPlace(written))]
}

/** Where the entry `path` lies, its folder followed and its own name as written. */
function linkPlace(path: string): string {
  if (path === sep) return sep
  try {
    return join(closedReal(dirname(path)), basename(path))
  } catch {
    return path
  }
}

/**
 * A closed folder as `closedReal` follows it, or as written when it cannot be followed: a link
 * that loops or leads through a file has nothing behind it, and the place it lies stays closed.
 */
function closedAt(folder: string): string {
  try {
    return closedReal(folder)
  } catch {
    return folder
  }
}

/**
 * True when `path` lies in one of the closed `folders` or holds one of them, links followed.
 * Throws when `real` does for `path`: the caller refuses what it cannot check.
 */
export const overlaps = (path: string, folders: readonly string[]): boolean =>
  meets(path, folders.map(closedAt))

/**
 * True when `path`, links followed, lies in one of `places` or holds one, each taken as
 * written: a place where a link lies is closed itself, not where the link leads. Throws when
 * `real` does for `path`.
 */
export function meets(path: string, places: readonly string[]): boolean {
  const target = real(path)
  return places.some(spot => within(target, spot) || within(spot, target))
}

/**
 * Where `path` leads once every link is followed, and where `root` does, when the first lies
 * inside the second and outside every `.git` in it. The links are followed as `walk` follows
 * them, never looking outside `root`. A path that does not exist yet counts by its folder, which
 * must exist; a link that leads nowhere does not count, because a write would create its target.
 */
function place(
  path: string,
  root: string,
): { target: string; top: string } | undefined {
  let top: string
  try {
    top = rootSpelling(realpathSync.native(root))
  } catch {
    return undefined
  }
  const target = walk(path, root, { may: towards(root, top), rest: false })
  if (target === undefined || !within(target, top)) return undefined
  // The gateway keeps out of the repositories inside: a note written there could break git.
  // A name of macOS differs from `.git` in case only and still names it.
  const names = target.slice(top.length).split(sep)
  const inGit = names.some(name => foldName(name) === '.git')
  return inGit ? undefined : { target, top }
}

/** Where `path` leads once every link is followed, when that place lies inside `root`. */
export const locate = (path: string, root: string): string | undefined =>
  place(path, root)?.target

/**
 * Where an open file or folder lies, as the kernel names it, on a system that tells: Linux does
 * under `/proc`. A path checked before an open is reached again by the open, and an agent can
 * swap a folder of that path for a link in between.
 */
export function openedAt(fd: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  return readlinkSync(`/proc/self/fd/${String(fd)}`)
}

/**
 * Opens `target`, which `place` found inside `top`. On Linux the open goes down from `top` one
 * folder at a time and never through a link: a folder an agent swaps for a link in between is
 * refused rather than followed, so the open never reaches into `.git` or into another realm,
 * and its errors tell only of the folders of `top`. Elsewhere the check found by `place` stands
 * alone.
 */
function openInside(target: string, top: string, flags: number): number {
  if (process.platform !== 'linux') return openSync(target, flags)
  const names = target.slice(top.length).split(sep).filter(Boolean)
  const last = names.pop()
  let folder = openFolderStrict(top, false)
  try {
    for (const name of names) {
      const next = openSync(
        `${folder.path}/${name}`,
        O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      closeSync(folder.fd)
      folder = { fd: next, path: `/proc/self/fd/${String(next)}` }
    }
    // The open folder is reached through a link of `/proc`, which `O_NOFOLLOW` would refuse.
    return last === undefined
      ? openSync(folder.path, flags & ~constants.O_NOFOLLOW)
      : openSync(`${folder.path}/${last}`, flags | constants.O_NOFOLLOW)
  } finally {
    closeSync(folder.fd)
  }
}

/**
 * The open folder `folder` as a path: on Linux the path leads through the open folder itself, so
 * no link put in place of a folder on the way is followed after the check.
 */
const reach = (folder: { fd: number; path: string }): string =>
  process.platform === 'linux'
    ? `/proc/self/fd/${String(folder.fd)}`
    : folder.path

/** The name `name` in the open folder `folder`, reached as `reach` reaches the folder. */
const inFolder = (folder: { fd: number; path: string }, name: string): string =>
  `${reach(folder)}/${name}`

/** Opens the folder `path` that lies inside `root`, checked as `openInside` checks. */
function openFolderInside(
  path: string,
  root: string,
): { fd: number; path: string } | undefined {
  const found = place(path, root)
  if (found === undefined) return undefined
  const fd = openInside(
    found.target,
    found.top,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  return { fd, path: found.target }
}

/** True when `path` lies inside `root` once every link is followed. */
export const inside = (path: string, root: string): boolean =>
  locate(path, root) !== undefined

/**
 * The most the gateway reads of a file an agent writes. Reading blocks every realm, and an agent
 * makes a file of gigabytes at no cost: a sparse file takes no room on the disk.
 */
export const READ_LIMIT = 1 << 20

/**
 * Bytes of a regular file that lies inside `root`, or undefined. A pipe or a device in its
 * place would hold the gateway up or never end, so only a regular file is read. `pick` chooses
 * the part to read from the size of the file, or nothing.
 */
function readPart(
  path: string,
  root: string,
  pick: (size: number) => { start: number; length: number } | undefined,
): { bytes: Buffer; start: number } | undefined {
  const found = place(path, root)
  if (found === undefined) return undefined
  let fd: number | undefined
  try {
    fd = openInside(
      found.target,
      found.top,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    )
    const stat = fstatSync(fd)
    const part = stat.isFile() ? pick(stat.size) : undefined
    if (part === undefined) return undefined
    const buffer = Buffer.alloc(part.length)
    // A file that grew since the size was taken is still read only as far as asked.
    const read = readSync(fd, buffer, 0, part.length, part.start)
    return { bytes: buffer.subarray(0, read), start: part.start }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The text of a regular file inside `root` no longer than `limit` bytes, or undefined. */
export function readInside(
  path: string,
  root: string,
  limit = READ_LIMIT,
): string | undefined {
  return readPart(path, root, size =>
    size <= limit ? { start: 0, length: size } : undefined,
  )?.bytes.toString('utf8')
}

/**
 * The start of a regular file inside `root`: its first `limit` bytes, up to the last line that
 * ends within them, and the number of bytes read for it.
 */
export function readHeadInside(
  path: string,
  root: string,
  limit: number,
): { text: string; read: number } | undefined {
  // One byte more than asked tells whether the file goes on.
  const part = readPart(path, root, size => ({
    start: 0,
    length: Math.min(size, limit + 1),
  }))
  if (part === undefined) return undefined
  const read = part.bytes.length
  if (read <= limit) return { text: part.bytes.toString('utf8'), read }
  // A read that stops within the file stops within a line, which is dropped.
  const text = part.bytes.subarray(0, limit).toString('utf8')
  return { text: text.slice(0, text.lastIndexOf('\n') + 1), read }
}

/**
 * The end of a regular file inside `root`: its last `limit` bytes, from the first line that
 * starts within them.
 */
export function readTailInside(
  path: string,
  root: string,
  limit = READ_LIMIT,
): string | undefined {
  const part = readPart(path, root, size => ({
    start: Math.max(0, size - limit),
    length: Math.min(size, limit),
  }))
  if (part === undefined) return undefined
  const text = part.bytes.toString('utf8')
  // A read that starts within the file starts within a line, which is dropped.
  return part.start > 0 ? text.slice(text.indexOf('\n') + 1) : text
}

/**
 * Writes a whole file whose folder lies inside `root`. The name is freed first, so a link left
 * in its place is replaced rather than followed.
 */
export function writeInside(
  path: string,
  root: string,
  data: string | Uint8Array,
  mode?: number,
): void {
  const folder = openFolderInside(dirname(path), root)
  if (folder === undefined) throw new Error(`${path} leads out of ${root}`)
  try {
    const target = inFolder(folder, basename(path))
    try {
      unlinkSync(target)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    const fd = openSync(target, 'wx', mode)
    try {
      // The mode is set as asked, whatever the umask of the process.
      if (mode !== undefined) fchmodSync(fd, mode)
      writeFileSync(fd, data)
    } finally {
      closeSync(fd)
    }
  } finally {
    closeSync(folder.fd)
  }
}

/**
 * Opens the file `path` inside `root` with `flags`. The file is reached through its folder, opened
 * and checked first, and never through a link put in its place: `O_CREAT` acts before a check
 * made after the open could refuse it.
 */
export function openFileInside(
  path: string,
  root: string,
  flags: number,
  mode?: number,
): number {
  const target = locate(path, root)
  const folder =
    target === undefined ? undefined : openFolderInside(dirname(target), root)
  if (target === undefined || folder === undefined)
    throw new Error(`${path} leads out of ${root}`)
  try {
    return openSync(
      inFolder(folder, basename(target)),
      flags | constants.O_NOFOLLOW,
      mode,
    )
  } finally {
    closeSync(folder.fd)
  }
}

/** Renames the entry `from` of the folder `path` inside `root` to `to`, through the checked open. */
export function renameInside(
  path: string,
  root: string,
  from: string,
  to: string,
): void {
  const folder = openFolderInside(path, root)
  if (folder === undefined) throw new Error(`${path} leads out of ${root}`)
  try {
    renameSync(inFolder(folder, from), inFolder(folder, to))
  } finally {
    closeSync(folder.fd)
  }
}

/**
 * What lies at `path` inside `root`, not followed if it is a link, or undefined when nothing does.
 * The entry is looked up through its checked folder; throws when the folder leads out of `root`.
 */
export function lstatInside(path: string, root: string): Stats | undefined {
  const folder = openFolderInside(dirname(path), root)
  if (folder === undefined) throw new Error(`${path} leads out of ${root}`)
  try {
    return lstatSync(inFolder(folder, basename(path)), {
      throwIfNoEntry: false,
    })
  } finally {
    closeSync(folder.fd)
  }
}

/** An error of an entry that is not there. */
export const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'

/** An error of an entry that is there already. */
const isExisting = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'EEXIST'

/** True when `path` is a folder inside `root`, opened as `openInside` opens it. */
function isFolderInside(path: string, root: string): boolean {
  try {
    const folder = openFolderInside(path, root)
    if (folder === undefined) return false
    closeSync(folder.fd)
    return true
  } catch {
    return false
  }
}

/**
 * Makes the folder `path` with its missing parents and returns where it leads, or undefined
 * when it leads out of `root`. Each folder is made inside one already checked, so a link put
 * in place of a missing part is not followed.
 */
export function folderInside(path: string, root: string): string | undefined {
  const target = locate(path, root)
  if (target !== undefined && isFolderInside(path, root)) return target
  const parent = dirname(path)
  if (parent === path || folderInside(parent, root) === undefined)
    return undefined
  const folder = openFolderInside(parent, root)
  if (folder === undefined) return undefined
  try {
    mkdirSync(inFolder(folder, basename(path)))
  } catch (error) {
    if (!isExisting(error)) throw error
  } finally {
    closeSync(folder.fd)
  }
  const made = locate(path, root)
  return made !== undefined && isFolderInside(path, root) ? made : undefined
}

/**
 * `O_PATH` of Linux, which Node does not name: an open that only marks a place and needs no
 * right to read the folder it opens. The value is the one of x86-64 and arm64.
 */
const O_PATH = 0o10000000

/**
 * Opens the folder `path`, whose links are followed already, making it and its missing parents
 * first when `make` is set; returns the open folder and a path that leads to it. On Linux each
 * folder on the way is opened through the one before it and never through a link, so a folder
 * an agent swaps for a link after `path` was followed is refused rather than followed. The open
 * only marks the place (`O_PATH`), so a folder the gateway may pass but not read is passed as
 * before, and the path returned leads through the open folder. Elsewhere only the last part is
 * kept from being a link.
 */
export function openFolderStrict(
  path: string,
  make: boolean,
): { fd: number; path: string } {
  if (!plain(path)) throw new Error(`${path} is not a plain absolute path`)
  if (process.platform !== 'linux') {
    if (make) mkdirSync(path, { recursive: true })
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    return { fd, path }
  }
  const flags = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW
  const step = (folder: number, name: string): number => {
    const next = `/proc/self/fd/${String(folder)}/${name}`
    try {
      return openSync(next, flags)
    } catch (error) {
      if (!make || !isMissing(error)) throw error
    }
    try {
      mkdirSync(next)
    } catch (error) {
      if (!isExisting(error)) throw error
    }
    return openSync(next, flags)
  }
  let fd = openSync('/', flags)
  let reached = ''
  try {
    for (const name of path.split(sep).filter(Boolean)) {
      reached = `${reached}/${name}`
      const next = step(fd, name)
      closeSync(fd)
      fd = next
    }
    return { fd, path: `/proc/self/fd/${String(fd)}` }
  } catch (error) {
    closeSync(fd)
    const why =
      error instanceof Error && 'code' in error
        ? String(error.code)
        : String(error)
    throw new Error(`${reached} cannot be opened: ${why}`, { cause: error })
  }
}

/** Sets the mode of a folder opened by `openFolderStrict`, on the folder that was opened. */
export function chmodOpened(
  folder: { fd: number; path: string },
  mode: number,
): void {
  // An open that only marks a place takes no mode of its own, the path through it does.
  if (process.platform === 'linux') chmodSync(folder.path, mode)
  else fchmodSync(folder.fd, mode)
}

/**
 * The names in the folder `path`, at most `limit` of them in the order the folder keeps them,
 * and whether that was all. A folder an agent writes can hold millions of names, and listing
 * them all holds the gateway's only thread up.
 */
export function namesIn(
  path: string,
  limit: number,
): { names: string[]; complete: boolean } {
  const dir = opendirSync(path)
  try {
    const names: string[] = []
    for (;;) {
      const entry = dir.readSync()
      if (entry === null) return { names, complete: true }
      if (names.length === limit) return { names, complete: false }
      names.push(entry.name)
    }
  } finally {
    dir.closeSync()
  }
}

/**
 * The names in the folder `path` inside `root`, as `namesIn` gives them, or undefined when the
 * folder leads out of `root`. The folder is listed through the open that was checked.
 */
export function namesInside(
  path: string,
  root: string,
  limit: number,
): { names: string[]; complete: boolean } | undefined {
  const folder = openFolderInside(path, root)
  if (folder === undefined) return undefined
  try {
    return namesIn(reach(folder), limit)
  } finally {
    closeSync(folder.fd)
  }
}

/**
 * The folder the inbox is checked against: the workspace or the home, whichever holds the inbox,
 * else undefined, and the gateway writes nothing there. Agents write in the folder that holds
 * the inbox, so a link put in place of the inbox, or of a folder inside it, must still lead into
 * that folder. The inbox counts as lying in a folder when its path says so, or when the folder
 * that holds it leads there: the same place may be written under two spellings.
 */
export function inboxRoot(paths: {
  inbox: string
  workspace: string
  home: string
}): string | undefined {
  const holds = (folder: string): boolean => {
    if (within(paths.inbox, folder)) return true
    try {
      const parent = walk(dirname(paths.inbox), undefined, {
        may: () => true,
        rest: false,
      })
      return parent !== undefined && within(parent, real(folder))
    } catch {
      return false
    }
  }
  return [paths.workspace, paths.home].find(holds)
}
