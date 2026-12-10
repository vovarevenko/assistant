import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
  sep,
} from 'node:path'

import type { Config } from './config.ts'
import {
  closedPlaces,
  closedTarget,
  foldName,
  namesIn,
  readInside,
  within,
} from './files.ts'

/**
 * The places the gateway runs programs from, outside the sandbox and for every realm: its
 * programs and their installations, and the settings of git and ssh, whose commands
 * (`core.fsmonitor`, `ProxyCommand`, `Match exec`) run with every commit and push of a home. An
 * executor working where one of them lies could put a program or a setting there that the
 * gateway runs. The settings are the owner's: where they lead was chosen by the owner.
 *
 * Paths are taken as the programs take them, never shortened: `resolve()` drops a `..` before
 * the link in front of it is followed. On macOS a place is compared in any letter case: a
 * place that does not exist yet keeps the case it was written in.
 */

/**
 * Programs the gateway runs outside the sandbox, found on its `PATH`: git runs `ssh` for a push
 * over ssh, an executor of another user is started with `sudo`, the calendar server with `sh`,
 * and Claude Code wraps the commands of its sandbox in `bwrap` and `socat` on Linux and in `env`
 * on macOS.
 */
const PROGRAMS = [
  'git',
  'gh',
  'node',
  'npx',
  'claude',
  'ssh',
  'sudo',
  'sh',
  'env',
  'bwrap',
  'socat',
]

/** Folders an installation keeps next to its `bin`: settings, libraries and what they lead to. */
const INSTALLATION = ['etc', 'lib', 'opt', 'share']

/** How deep ssh follows `Include` and git follows `include.path`; deeper is an error for both. */
const SSH_DEPTH = 16
const GIT_DEPTH = 10

/** The most names read of a folder that a pattern of the ssh settings searches. */
const PATTERN_NAMES = 10_000

/** Where the gateway runs programs from, as `closedPlaces` tells places. */
export interface ProgramPlaces {
  /** Folders and files, each with the links on the way to it. */
  places: string[]
  /**
   * Folders a path of the settings goes up from with `..`: the folder that holds one or is one
   * could swap it for a link and send the path elsewhere, what lies inside it changes nothing.
   */
  entries: string[]
  /** Files named by a pattern: the text of the pattern and one test for each name of its path. */
  patterns: { text: string; names: ((name: string) => boolean)[] }[]
  /** Settings that name a place the gateway cannot tell, as they were written. */
  unknown: string[]
}

/**
 * A place among `programs` that `dir`, a folder whose links are followed, holds or lies in, or
 * undefined.
 */
export function programPlaceOf(
  dir: string,
  programs: ProgramPlaces,
): string | undefined {
  const folded = foldName(dir)
  const names = dir.split(sep).filter(Boolean)
  return (
    programs.places.find(place => {
      const spot = foldName(place)
      return within(folded, spot) || within(spot, folded)
    }) ??
    programs.entries.find(entry => within(foldName(entry), folded)) ??
    programs.patterns.find(
      pattern =>
        names.length <= pattern.names.length &&
        names.every((name, index) => pattern.names[index]?.(name)),
    )?.text
  )
}

/** The home folder of `user` as the password database tells it, or undefined. */
function homeOf(user: string): string | undefined {
  try {
    const own = userInfo()
    if (own.username === user) return own.homedir
  } catch {
    // A user missing from the database is looked up below as any other.
  }
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const fields = line.split(':')
      if (fields[0] === user && fields[5]) return fields[5]
    }
  } catch {
    // Without the file no other user is known.
  }
  return undefined
}

/** `text` for a regular expression that matches it as written. */
const literally = (text: string): string =>
  text.replaceAll(/[$()*+.?[\\\]^{|}]/g, '\\$&')

/**
 * A name with one character for each of its bytes in UTF-8: glob(3) matches a
 * name byte by byte or character by character, as the locale of ssh has it.
 */
const bytesOf = (name: string): string =>
  Buffer.from(name, 'utf8').toString('latin1')

/** A test for one name of a path that matches `name` and nothing else. */
function exactName(name: string): (entry: string) => boolean {
  const folded = foldName(name)
  return entry => foldName(entry) === folded
}

/** One character of a name: a byte, or all the bytes of one character in UTF-8. */
const ONE = '(?:.|[\\xc0-\\xff][\\x80-\\xbf]+)'

/**
 * The end of a glob(3) set. Different implementations read initial ^, collating symbols and
 * equivalence classes differently, so leave the rest of the name unrestricted in those cases.
 */
function setEnd(glob: string, start: number): number | undefined {
  let index = start + 1
  if (glob.charAt(index) === '^') return undefined
  if (glob.charAt(index) === '!') index += 1
  if (glob.charAt(index) === ']') index += 1
  for (; index < glob.length; index += 1) {
    const char = glob.charAt(index)
    if (char === ']') return index
    if (char === '\\') index += 1
    else if (char === '[') {
      const marker = glob.charAt(index + 1)
      if (marker === '=' || marker === '.') return undefined
      if (marker === ':') {
        const close = glob.indexOf(':]', index + 2)
        if (close === -1) return undefined
        index = close + 1
      }
    }
  }
  return undefined
}

/** A regular expression covering what glob(3) matches, in bytes. */
function globRegex(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index)
    if (char === '\\' && index + 1 < glob.length) {
      // glob(3) takes the character after a backslash as it is; the name that keeps the
      // backslash is matched as well.
      index += 1
      source += `\\\\?${literally(glob.charAt(index))}`
    } else if (char === '*') source += '.*'
    else if (char === '?') source += ONE
    else if (char === '[') {
      // A set matches one character, and no more than any one character does. A set the
      // gateway cannot read leaves the rest of the name to anything.
      const end = setEnd(glob, index)
      if (end === undefined) {
        source += '.*'
        break
      }
      source += ONE
      index = end
    } else source += literally(char)
  }
  return new RegExp(`^${source}$`, 's')
}

/** Also compare the raw bytes: Unicode folding can change how many bytes a wildcard takes. */
function namePattern(glob: string): (name: string) => boolean {
  const raw = globRegex(bytesOf(glob))
  if (process.platform !== 'darwin') return name => raw.test(bytesOf(name))
  const folded = globRegex(bytesOf(foldName(glob)))
  return name => raw.test(bytesOf(name)) || folded.test(bytesOf(foldName(name)))
}

/** True when a name of a path has a pattern of glob(3) or a backslash it takes out in it. */
const isPattern = (name: string): boolean => /[*?[\\]/.test(name)

/** What the gateway learns of settings: the places they name and where it cannot tell. */
interface Findings extends ProgramPlaces {
  /** Settings files already read, so that a file that includes itself ends. */
  read: Set<string>
}

/**
 * The places an absolute path as written depends on, as `closedPlaces` tells them, the last where
 * it leads, and the folders a `..` in it goes up from: where each of them lies decides where the
 * path leads, together with the links on the way to it. Throws as `closedPlaces` does.
 */
function placesOf(path: string): { places: string[]; entries: string[] } {
  const names = path.split(sep)
  const places: string[] = []
  const entries: string[] = []
  for (const [index, name] of names.entries()) {
    if (name !== '..' || index < 2) continue
    const way = closedPlaces(names.slice(0, index).join(sep))
    const folder = way.pop()
    places.push(...way)
    if (folder !== undefined) entries.push(folder)
  }
  places.push(...closedPlaces(path))
  return { places, entries }
}

/**
 * Adds `path` and the places it depends on; returns where it leads. A path whose links lead
 * further than the gateway follows is a place it cannot tell.
 */
function addPlace(found: Findings, path: string): string {
  try {
    const { places, entries } = placesOf(path)
    found.places.push(...places)
    found.entries.push(...entries)
    return places.at(-1) ?? path
  } catch {
    found.unknown.push(
      `${path}, whose links the gateway cannot follow to the end`,
    )
    return path
  }
}

/** Where `path` leads, as `closedTarget` tells; as `addPlace` for a path it cannot follow. */
function targetOf(found: Findings, path: string): string {
  try {
    return closedTarget(path)
  } catch {
    found.unknown.push(
      `${path}, whose links the gateway cannot follow to the end`,
    )
    return path
  }
}

/** The device numbers of `/dev/null`, or undefined. */
function nullDevice(): number | undefined {
  try {
    return statSync('/dev/null').rdev
  } catch {
    return undefined
  }
}

/**
 * True when the file `path` leads to is one the gateway's user may read but `readInside` does
 * not read whole: too long, or not a regular file. ssh and git, run as that user, read it.
 */
function unread(path: string): boolean {
  try {
    const entry = statSync(path, { throwIfNoEntry: false })
    if (entry === undefined || entry.isDirectory()) return false
    // `/dev/null` reads as empty settings: the usual way to turn the settings of git off.
    if (entry.isCharacterDevice() && entry.rdev === nullDevice()) return false
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The text of the settings file `path` leads to, and where it leads, or undefined when there
 * is none to read. A file is read once, or once for each `folder` it is read from when what it
 * includes lies next to the path it was opened by.
 */
function settingsText(
  found: Findings,
  path: string,
  folder = '',
): { text: string; target: string } | undefined {
  const target = addPlace(found, path)
  const key = `${target}\n${folder}`
  if (found.read.has(key)) return undefined
  found.read.add(key)
  const text = readInside(target, dirname(target))
  if (text === undefined && unread(target))
    found.unknown.push(`${path}, which the gateway cannot read whole`)
  return text === undefined ? undefined : { text, target }
}

/**
 * The paths that match `path`, a path whose names may hold patterns, as far as they exist now,
 * or undefined when the gateway cannot tell them: a folder it searches holds more names than are
 * read, or a `..` goes up from what a pattern matched. The pattern is kept as well, rooted at
 * every folder it searches through a link: a file made later that matches it is read as well.
 */
function expandPattern(found: Findings, written: string): string[] | undefined {
  // glob(3) takes an escaped `/` as one that parts names.
  const path = written.replaceAll(/\\(.)/gsu, (escape, char: string) =>
    char === sep ? sep : escape,
  )
  const names = path.split(sep).filter(Boolean)
  const first = names.findIndex(isPattern)
  if (first === -1) return [path]
  const rest = names.slice(first).filter(name => name !== '.')
  if (rest.includes('..')) return undefined
  // The folders before the first pattern are followed, as ssh follows them: the links on the
  // way are closed, the folders themselves only where the pattern can match.
  let way: { places: string[]; entries: string[] }
  try {
    way = placesOf(sep + names.slice(0, first).join(sep))
  } catch {
    return undefined
  }
  const prefix = way.places.pop() ?? sep
  found.places.push(...way.places)
  found.entries.push(...way.entries)
  const keep = (folder: string, from: number) => {
    found.patterns.push({
      text: path,
      names: [
        ...folder.split(sep).filter(Boolean).map(exactName),
        ...rest.slice(from).map(namePattern),
      ],
    })
  }
  keep(prefix, 0)
  let matches = [prefix]
  for (const [index, name] of rest.entries()) {
    const next: string[] = []
    for (const match of matches) {
      let folder = match
      if (index > 0) {
        // A folder matched through a link: ssh follows it, so the link is closed where it lies
        // and the rest of the pattern is kept from where it leads.
        let places: string[]
        try {
          places = closedPlaces(match)
        } catch {
          return undefined
        }
        folder = places.pop() ?? match
        if (places.length > 0) {
          found.places.push(...places)
          keep(folder, index)
        }
      }
      if (!isPattern(name)) {
        next.push(join(folder, name))
        continue
      }
      let listed: { names: string[]; complete: boolean }
      try {
        listed = namesIn(folder, PATTERN_NAMES)
      } catch {
        // A folder that is missing or closed to the gateway holds no match it could tell.
        continue
      }
      if (!listed.complete) return undefined
      const test = namePattern(name)
      next.push(...listed.names.filter(test).map(entry => join(folder, entry)))
    }
    if (next.length > PATTERN_NAMES) return undefined
    matches = next
  }
  return matches.filter(match => {
    try {
      return lstatSync(match, { throwIfNoEntry: false }) !== undefined
    } catch {
      return false
    }
  })
}

/**
 * The words of the arguments of a line of ssh settings, split and unquoted the way ssh splits
 * them (`argv_split` of OpenSSH): quotes of either kind anywhere in a word, a backslash before a
 * quote, a backslash or a space, and nothing from a word that starts with `#` on. Undefined for
 * a quote left open, which ssh refuses.
 */
export function sshWords(line: string): string[] | undefined {
  const words: string[] = []
  let index = 0
  while (index < line.length) {
    const start = line.charAt(index)
    if (start === ' ' || start === '\t') {
      index += 1
      continue
    }
    if (start === '#') break
    let quote = ''
    let word = ''
    for (; index < line.length; index += 1) {
      const char = line.charAt(index)
      const next = line.charAt(index + 1)
      if (char === '\\') {
        if (
          next === "'" ||
          next === '"' ||
          next === '\\' ||
          (quote === '' && next === ' ')
        ) {
          index += 1
          word += next
        } else word += char
      } else if (quote === '' && (char === ' ' || char === '\t')) break
      else if (quote === '' && (char === '"' || char === "'")) quote = char
      else if (quote !== '' && char === quote) quote = ''
      else word += char
    }
    if (quote !== '') return undefined
    words.push(word)
  }
  return words
}

/** Text after the spaces it starts with, as ssh skips them. */
const unspaced = (text: string): string => text.replace(/^[ \t\r\n]*/, '')

/**
 * The first word of `text` as `strdelim` of OpenSSH takes it, and the text after it: a word ends
 * at a space, at `=` or at a quote, and a quote takes the word on to the next one. One `=` may
 * stand after the word, with or without spaces around it. No text after the word is undefined,
 * and so is the whole answer for a quote left open.
 */
function sshToken(
  text: string,
): { token: string; rest: string | undefined } | undefined {
  const at = text.search(/[ \t\r\n"=]/)
  if (at === -1) return { token: text, rest: undefined }
  if (text.charAt(at) === '"') {
    const close = text.indexOf('"', at + 1)
    if (close === -1) return undefined
    return {
      token: text.slice(0, at) + text.slice(at + 1, close),
      rest: unspaced(text.slice(close + 1)),
    }
  }
  let rest = unspaced(text.slice(at + 1))
  if (text.charAt(at) !== '=' && rest.startsWith('='))
    rest = unspaced(rest.slice(1))
  return { token: text.slice(0, at), rest }
}

/**
 * The keyword of a line of ssh settings in lower case and the text of its arguments, as ssh
 * reads them, or undefined for a line with neither. A line that starts with spaces or `=` gives
 * an empty first word, and ssh takes the next one.
 */
export function sshKeyword(
  line: string,
): { keyword: string; rest: string } | undefined {
  let first = sshToken(line)
  if (first?.token === '' && first.rest !== undefined)
    first = sshToken(first.rest)
  if (
    first === undefined ||
    first.token === '' ||
    first.token.startsWith('#') ||
    first.rest === undefined
  )
    return undefined
  return { keyword: first.token.toLowerCase(), rest: first.rest }
}

/**
 * The path an `Include` word of ssh names, with what ssh fills in itself filled in: variables of
 * the environment, the tokens of the local user and host, a leading `~`. A token that depends on
 * the host becomes a pattern. Undefined when the gateway cannot tell what ssh fills in.
 */
function sshPath(word: string, home: string, base: string): string | undefined {
  let me: { username: string; uid: number } | undefined
  try {
    me = userInfo()
  } catch {
    // The tokens of the local user are then unknown.
  }
  const local: Record<string, string | undefined> = {
    '%': '%',
    'd': home,
    'u': me?.username,
    'i': me === undefined ? undefined : String(me.uid),
    'l': hostname(),
    'L': hostname().split('.')[0],
  }
  const unknown: string[] = []
  const filled = word
    .replaceAll(/\$\{([^}]*)\}/g, (variable, name: string) => {
      const value = process.env[name]
      if (value === undefined) unknown.push(variable)
      return value ?? ''
    })
    .replaceAll(/%(.)/g, (token, letter: string) => {
      // A token of the host is filled in for each host: any name can stand there.
      if (!(letter in local)) return '*'
      const value = local[letter]
      if (value === undefined) unknown.push(token)
      return value ?? ''
    })
  if (unknown.length > 0) return undefined
  const tilde = /^~([^/]*)(.*)$/s.exec(filled)
  if (tilde) {
    const [, user = '', rest = ''] = tilde
    const folder = user === '' ? home : homeOf(user)
    return folder === undefined ? undefined : folder + rest
  }
  return isAbsolute(filled) ? filled : `${base}${sep}${filled}`
}

/** Reads the ssh settings file `path` and the files it includes, `depth` includes deep. */
function sshSettings(
  found: Findings,
  path: string,
  home: string,
  base: string,
  depth: number,
): void {
  const settings = settingsText(found, path)
  if (settings === undefined || depth > SSH_DEPTH) return
  for (const raw of settings.text.split('\n')) {
    const line = sshKeyword(raw.replace(/[ \t\r\n\f]+$/, ''))
    if (line?.keyword !== 'include') continue
    for (const word of sshWords(line.rest) ?? []) {
      const included = sshPath(word, home, base)
      if (included === undefined) {
        found.unknown.push(`Include ${word} of the ssh settings`)
        continue
      }
      const matches = expandPattern(found, included)
      if (matches === undefined) {
        found.unknown.push(`Include ${word} of the ssh settings`)
        continue
      }
      for (const match of matches)
        sshSettings(found, match, home, base, depth + 1)
    }
  }
}

/**
 * The settings of ssh: `~/.ssh`, the files its entries lead to, and the files the settings of
 * the user and of the system include. The home is the one of the gateway's user: the service
 * starts the gateway with that `HOME`.
 */
function sshPlaces(found: Findings): void {
  const home = homedir()
  const ssh = addPlace(found, join(home, '.ssh'))
  let entries: string[] = []
  try {
    const listed = namesIn(ssh, PATTERN_NAMES)
    if (!listed.complete)
      found.unknown.push(`${ssh}, which holds too many names`)
    entries = listed.names
  } catch {
    // Without the folder there is nothing in it.
  }
  for (const name of entries) {
    const entry = join(ssh, name)
    try {
      if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink())
        addPlace(found, entry)
    } catch {
      // An entry gone since the folder was listed leads nowhere.
    }
  }
  sshSettings(found, join(ssh, 'config'), home, ssh, 1)
  sshSettings(found, '/etc/ssh/ssh_config', home, '/etc/ssh', 1)
}

/**
 * The value of a variable of git settings from `index` on, read as git reads it: quotes kept
 * out, escapes filled in, a line ended by a backslash continued, a comment dropped. Undefined
 * for what git refuses.
 */
function gitValue(
  text: string,
  start: number,
): { value: string; end: number } | undefined {
  let value = ''
  let spaces = ''
  let quote = false
  let comment = false
  let index = start
  for (; index < text.length; index += 1) {
    const char = text.charAt(index)
    if (char === '\n') {
      if (quote) return undefined
      break
    }
    if (comment) continue
    if (!quote && (char === ';' || char === '#')) {
      comment = true
      continue
    }
    if (!quote && (char === ' ' || char === '\t' || char === '\r')) {
      // Spaces inside a value stay as they are; those around it are dropped.
      if (value !== '') spaces += char
      continue
    }
    value += spaces
    spaces = ''
    if (char === '\\') {
      index += 1
      const next = text.charAt(index)
      if (next === '\n') continue
      if (next === '\r' && text.charAt(index + 1) === '\n') {
        index += 1
        continue
      }
      const escaped = { 't': '\t', 'b': '\b', 'n': '\n', '\\': '\\', '"': '"' }[
        next
      ]
      if (escaped === undefined) return undefined
      value += escaped
    } else if (char === '"') quote = !quote
    else value += char
  }
  return { value, end: index }
}

/**
 * The `path` values of the `include` and `includeIf` sections of git settings, whatever their
 * conditions, or undefined for text git refuses.
 */
export function gitIncludes(text: string): string[] | undefined {
  const paths: string[] = []
  let section = ''
  let index = 0
  while (index < text.length) {
    const char = text.charAt(index)
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === '#' || char === ';') {
      const end = text.indexOf('\n', index)
      index = end === -1 ? text.length : end
      continue
    }
    if (char === '[') {
      const header = /^\[\s*([\w.-]+)(?:\s+"(?:[^"\\\n]|\\.)*")?\s*\]/.exec(
        text.slice(index),
      )
      if (!header) return undefined
      section = (header[1] ?? '').split('.')[0]?.toLowerCase() ?? ''
      index += header[0].length
      continue
    }
    const key = /^[A-Za-z][\w-]*/.exec(text.slice(index))
    if (!key) return undefined
    index += key[0].length
    while (text.charAt(index) === ' ' || text.charAt(index) === '\t') index += 1
    if (text.charAt(index) !== '=') continue
    const read = gitValue(text, index + 1)
    if (read === undefined) return undefined
    index = read.end
    if (
      (section === 'include' || section === 'includeif') &&
      key[0].toLowerCase() === 'path'
    )
      paths.push(read.value)
  }
  return paths
}

/**
 * The files a `path` of git includes names, as git fills it in, or undefined. A relative path
 * lies next to the file that includes it as git opened it, which may be a link: both of its
 * folders count.
 */
function gitPaths(
  value: string,
  file: string,
  target: string,
): string[] | undefined {
  const tilde = /^~([^/]*)(.*)$/s.exec(value)
  if (tilde) {
    const [, user = '', rest = ''] = tilde
    const folder = user === '' ? homedir() : homeOf(user)
    return folder === undefined ? undefined : [folder + rest]
  }
  // `%(prefix)` names where git itself is installed, which the gateway does not ask git.
  if (value.startsWith('%(')) return undefined
  if (isAbsolute(value)) return [value]
  return [
    ...new Set([
      `${dirname(file)}${sep}${value}`,
      `${dirname(target)}${sep}${value}`,
    ]),
  ]
}

/** Reads the git settings file `path` and the files it includes, `depth` includes deep. */
function gitSettings(found: Findings, path: string, depth: number): void {
  const settings = settingsText(found, path, dirname(path))
  if (settings === undefined || depth > GIT_DEPTH) return
  const paths = gitIncludes(settings.text)
  if (paths === undefined) {
    found.unknown.push(`${path}, which the gateway cannot read as git does`)
    return
  }
  for (const value of paths) {
    const included = gitPaths(value, path, settings.target)
    if (included === undefined)
      found.unknown.push(`include ${value} of ${path}`)
    else for (const file of included) gitSettings(found, file, depth + 1)
  }
}

/** An absolute path as written, or a relative one in the gateway's working folder. */
const asWritten = (path: string): string =>
  isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`

/**
 * The files git includes by settings its environment gives (`GIT_CONFIG_COUNT`), and the ssh
 * settings `GIT_SSH_COMMAND` names with `-F`. A relative path depends on where git is run.
 */
function gitEnvironment(found: Findings): void {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? '0')
  for (let index = 0; index < count && index < 1000; index += 1) {
    const key = process.env[`GIT_CONFIG_KEY_${String(index)}`] ?? ''
    const value = process.env[`GIT_CONFIG_VALUE_${String(index)}`] ?? ''
    if (!/^include(?:if\..*)?\.path$/isu.test(key)) continue
    const included = gitPaths(value, '', '')
    if (!included?.every(file => isAbsolute(file)))
      found.unknown.push(`include ${value} of GIT_CONFIG_COUNT`)
    else for (const file of included) gitSettings(found, file, 1)
  }
  if (/include/iu.test(process.env.GIT_CONFIG_PARAMETERS ?? ''))
    found.unknown.push(
      'GIT_CONFIG_PARAMETERS, which may include settings files',
    )
  const command = process.env.GIT_SSH_COMMAND
  if (command === undefined) return
  const files = sshFiles(command)
  if (files === undefined) {
    found.unknown.push(
      'GIT_SSH_COMMAND, which must name ssh directly with literal arguments',
    )
    return
  }
  const home = homedir()
  for (const file of files) {
    const path = file.startsWith('~/') ? home + file.slice(1) : file
    if (isAbsolute(path)) sshSettings(found, path, home, join(home, '.ssh'), 1)
    else found.unknown.push(`-F ${file} of GIT_SSH_COMMAND`)
  }
}

/** Options of ssh that take an argument. */
const SSH_ARGUMENTS = new Set('BDEFIJLOPQRSWbceilmopw')

/**
 * The settings files the ssh command `command` reads instead of its own with `-F`, the options
 * of ssh read as it reads them, or undefined when the shell would change the words. A command
 * that does not name ssh directly has settings the gateway cannot determine.
 */
function sshFiles(command: string): string[] | undefined {
  if (/[\r\n]/u.test(command) || /["'\\$`*?[\]{}()<>|&;#]/u.test(command))
    return undefined
  const words = command.trim().split(/[ \t]+/u)
  const executable = words[0] ?? ''
  if (
    executable !== 'ssh' &&
    !(isAbsolute(executable) && basename(executable) === 'ssh')
  )
    return undefined
  if (words.some(word => word.replace(/^~\//u, '/').includes('~')))
    return undefined
  const files: string[] = []
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? ''
    if (word === '--' || !word.startsWith('-') || word === '-') break
    for (let at = 1; at < word.length; at += 1) {
      const option = word.charAt(at)
      if (!SSH_ARGUMENTS.has(option)) continue
      let value = word.slice(at + 1)
      if (value === '') {
        index += 1
        value = words[index] ?? ''
      }
      if (option === 'F' && value !== 'none') files.push(value)
      break
    }
  }
  return files
}

/** The settings of git the gateway's commands take: of the user and of the system. */
function gitPlaces(found: Findings, prefixes: readonly string[]): void {
  const home = homedir()
  const user = process.env.GIT_CONFIG_GLOBAL
  const xdg = process.env.XDG_CONFIG_HOME
  const files =
    user === undefined
      ? [
          join(home, '.gitconfig'),
          `${xdg && isAbsolute(xdg) ? xdg : join(home, '.config')}${sep}git${sep}config`,
        ]
      : [asWritten(user)]
  const system = process.env.GIT_CONFIG_SYSTEM
  files.push(
    ...(system === undefined
      ? [
          '/etc/gitconfig',
          ...prefixes.map(prefix => `${prefix}${sep}etc${sep}gitconfig`),
        ]
      : [asWritten(system)]),
  )
  for (const file of files) gitSettings(found, file, 1)
  gitEnvironment(found)
}

/**
 * A path value of npm settings as npm takes it: environment references with optional defaults
 * and backslash escapes, then `~/` and relative paths resolved as paths.
 */
function npmPath(value: string, home: string): string {
  const filled = value
    .trim()
    .replaceAll(
      /(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/gu,
      (
        reference,
        escapes: string,
        name: string,
        optional: string | undefined,
      ) => {
        if (escapes.length % 2 !== 0)
          return reference.slice((escapes.length + 1) / 2)
        const fallback = optional ? '' : `\${${name}}`
        return (
          escapes.slice(escapes.length / 2) + (process.env[name] ?? fallback)
        )
      },
    )
  return filled.startsWith('~/')
    ? resolve(home, filled.slice(2))
    : resolve(filled)
}

/** The npm settings the gateway's environment gives (`npm_config_cache`, in any letter case). */
function npmEnvironment(home: string): Map<string, string[]> {
  const settings = new Map<string, string[]>()
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^npm_config_/iu.test(key) || value === undefined || value === '')
      continue
    const name = key.slice('npm_config_'.length).toLowerCase()
    settings.set(name, [...(settings.get(name) ?? []), npmPath(value, home)])
  }
  return settings
}

/**
 * A value of an npm settings file as npm reads it (`ini`): a value quoted at both ends taken as
 * JSON, any other one up to a comment, with escapes taken out.
 */
function npmValue(raw: string): string {
  const text = raw.trim()
  const quoted =
    text.length > 1 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  if (quoted) {
    const inner = text.startsWith("'") ? text.slice(1, -1) : text
    try {
      const parsed: unknown = JSON.parse(inner)
      return typeof parsed === 'string' ? parsed : inner
    } catch {
      return inner
    }
  }
  let value = ''
  let escaped = false
  for (const char of text) {
    if (escaped) {
      value += '\\;#'.includes(char) ? char : `\\${char}`
      escaped = false
    } else if (char === ';' || char === '#') break
    else if (char === '\\') escaped = true
    else value += char
  }
  return (escaped ? `${value}\\` : value).trim()
}

/** The path settings of npm the settings file `path` gives, read as npm reads them. */
function npmSettings(
  found: Findings,
  path: string,
  home: string,
): Map<string, string> {
  const settings = new Map<string, string>()
  const text = settingsText(found, path)?.text ?? ''
  for (const line of text.split(/[\r\n]+/u)) {
    // What follows a section belongs to it, and npm takes nothing of it.
    if (/^\[[^\]]*\]\s*$/u.test(line)) break
    const pair = /^([^=]+)=(.*)$/su.exec(line)
    if (!pair || /^\s*[;#]/u.test(line)) continue
    const name = npmValue(pair[1] ?? '')
    if (NPM_PATHS.has(name))
      settings.set(name, npmPath(npmValue(pair[2] ?? ''), home))
  }
  return settings
}

/** Settings of npm that move its settings files or the cache npx runs packages from. */
const NPM_PATHS = new Set(['cache', 'globalconfig', 'prefix', 'userconfig'])

/**
 * The settings of npm and the cache npx runs packages from, read on every run of npx: of the
 * user (`~/.npmrc`), of the installation (`<prefix>/etc/npmrc`) and from the environment. Every
 * place a setting could lead is closed, whichever of them npm takes.
 */
function npmPlaces(found: Findings, home: string): void {
  const environment = npmEnvironment(home)
  const named = (name: string, files: readonly Map<string, string>[]) => [
    ...(environment.get(name) ?? []),
    ...files.flatMap(file => file.get(name) ?? []),
  ]
  const user = [
    ...(environment.get('userconfig') ?? []),
    join(home, '.npmrc'),
  ].map(file => npmSettings(found, file, home))
  const installed = dirname(dirname(process.execPath))
  const { PREFIX, DESTDIR } = process.env
  const prefixes = [
    ...named('prefix', user),
    ...[PREFIX, installed]
      .filter(prefix => prefix !== undefined && prefix !== '')
      .flatMap(prefix =>
        DESTDIR ? [prefix ?? '', join(DESTDIR, prefix ?? '')] : [prefix ?? ''],
      ),
  ]
  const global = [
    ...named('globalconfig', user),
    ...prefixes.map(prefix => resolve(prefix, 'etc', 'npmrc')),
  ].map(file => npmSettings(found, file, home))
  for (const prefix of new Set([...prefixes, ...named('prefix', global)])) {
    addPlace(found, join(prefix, 'bin'))
    addPlace(found, join(prefix, 'lib', 'node_modules'))
  }
  for (const cache of [
    ...named('cache', [...user, ...global]),
    join(home, '.npm'),
  ])
    addPlace(found, cache)
}

/**
 * Where the gateway runs programs from: the folders of its `PATH`, the installation around a
 * `bin` of it (`/opt/homebrew` around `/opt/homebrew/bin`, with the system settings of its git
 * in `etc` and the libraries in `opt`), the installations its programs lead to (Node.js, git,
 * ssh, Claude Code), the folder of the Claude Code it was given, the cache npx runs packages
 * from and the settings of npm, and the settings of ssh and git with the files they include. A
 * link that leads nowhere counts by its target: a folder made there later is reached through the
 * link. What the settings name as a program (`core.hooksPath`, `ProxyCommand`) is not followed.
 */
export function programPlaces(config: Config): ProgramPlaces {
  const found: Findings = {
    places: [],
    entries: [],
    patterns: [],
    unknown: [],
    read: new Set(),
  }
  const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const home = homedir()
  // A folder that holds the home holds every project: a program kept there is closed alone.
  const homeAt = targetOf(found, home)
  const broad = (folder: string): boolean =>
    within(homeAt, targetOf(found, folder))
  // A folder that only holds a `bin`, such as `~/dev` with scripts in `~/dev/bin`, holds
  // projects rather than an installation.
  const prefixes = path
    .filter(folder => basename(folder) === 'bin')
    .map(folder => dirname(folder))
    .filter(
      prefix =>
        !broad(prefix) &&
        INSTALLATION.some(name => existsSync(`${prefix}${sep}${name}`)),
    )
  for (const folder of [...path, ...prefixes]) addPlace(found, folder)
  const { executable } = config.claude
  const programs = [
    process.execPath,
    // Every entry of that name counts, a link that leads nowhere yet included: the search for a
    // program passes over one it cannot run and runs the next. An entry the gateway cannot look
    // at is passed over.
    ...PROGRAMS.flatMap(name =>
      path
        .map(folder => `${folder}${sep}${name}`)
        .filter(file => {
          try {
            return lstatSync(file, { throwIfNoEntry: false }) !== undefined
          } catch {
            return false
          }
        }),
    ),
    ...(executable && isAbsolute(executable) ? [executable] : []),
  ]
  for (const program of new Set(programs)) {
    addPlace(found, program)
    if (!broad(dirname(program))) addPlace(found, dirname(program))
    // The installation the program leads to, such as `<prefix>/lib/node_modules/<package>`;
    // for a program kept right in a folder at the top, the folder that holds it.
    const target = targetOf(found, program)
    const installation = [dirname(dirname(target)), dirname(target)].find(
      folder => folder !== sep && !broad(folder),
    )
    if (installation !== undefined) addPlace(found, installation)
  }
  // npx reads the settings of npm on every run: where packages come from, the cache it runs
  // them from, the programs it starts.
  npmPlaces(found, home)
  sshPlaces(found)
  gitPlaces(found, prefixes)
  return {
    places: [...new Set(found.places)],
    entries: [...new Set(found.entries)],
    patterns: found.patterns,
    unknown: [...new Set(found.unknown)],
  }
}
