import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { launcherPath } from './agent/options.ts'
import { executorHome } from './agent/settings.ts'
import { runAsUser } from './agent/spawn.ts'
import type { Config } from './config.ts'
import { namesIn } from './files.ts'

const exec = promisify(execFile)

/** A large repository takes a while; a clone that hangs must not hold the session back forever. */
const CLONE_TIMEOUT = 10 * 60 * 1000
/** git is stopped this long before the clone itself is, so that the clone still cleans up after it. */
const GIT_MARGIN = 30 * 1000

/**
 * True when the folder `dir` holds no name, or only `name` when `name` is given. An agent can
 * fill the folder with millions of names, so no more than two are read.
 */
function holdsOnly(dir: string, name?: string): boolean {
  const { names } = namesIn(dir, 2)
  return names.length === 0 || (names.length === 1 && names[0] === name)
}

/**
 * True when the project folder holds nothing but what Claude Code leaves in a session folder: an
 * empty `.claude/.cc-writes`. The sandbox puts placeholders of protected files (`.gitconfig`,
 * `.vscode`, `.mcp.json`) into the working directory of a session, so `git clone <url> .` never
 * finds it empty there: the gateway clones the repository of a project before its first executor
 * starts. Whatever else lies there stays, and the gateway does not clone.
 */
export function awaitsClone(dir: string): boolean {
  try {
    if (!holdsOnly(dir, '.claude')) return false
    if (holdsOnly(dir)) return true
    const claude = join(dir, '.claude')
    if (!holdsOnly(claude, '.cc-writes')) return false
    return holdsOnly(claude) || holdsOnly(join(claude, '.cc-writes'))
  } catch {
    return false
  }
}

/**
 * Run by Node.js as the executor user, outside the sandbox, with the project folder (its links
 * followed), the repository, the folder of clones, the name of this clone, the time git may take
 * and whether the files are shared with the gateway user through the group. git clones into a
 * folder of its own among the clones, inside the settings of the executor, which no agent writes;
 * the clone then takes the place of the project folder in one rename. Agents write in the project
 * folder and in the folders around it, so git never runs there: a `.git` or a link put there
 * during a clone would lead git, and the hooks and filters it runs, elsewhere. On Linux the
 * folder around the project folder is opened before the clone, one folder at a time and never
 * through a link (`O_PATH`, which needs no right to read a folder on the way), and the rename
 * goes through that open folder: a folder on the way swapped for a link during the clone is not
 * followed. Elsewhere the folder is checked again just before the rename, which leaves a short
 * window. A rename takes the place of an empty folder only, and fails on a link or on a folder
 * written to since.
 */
const SCRIPT = `
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const [dir, repo, clones, name, timeout, share] = process.argv.slice(1)
const linux = process.platform === 'linux'
// O_PATH of Linux, which Node does not name; the value of x86-64 and arm64.
const FOLDER = linux
  ? 0o10000000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
  : fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW
const at = (folder, entry) => linux ? '/proc/self/fd/' + folder.fd + '/' + entry : path.join(folder.path, entry)
const openIn = (folder, entry) => ({ fd: fs.openSync(at(folder, entry), FOLDER), path: path.join(folder.path, entry) })
const fail = message => { throw new Error(message) }
const CHANGED = 'the folder around the project folder has changed'

function openAround(around) {
  if (!linux) {
    if (fs.realpathSync.native(around) !== around) fail(CHANGED)
    return { fd: fs.openSync(around, FOLDER), path: around }
  }
  let folder = { fd: fs.openSync('/', FOLDER), path: '/' }
  try {
    for (const part of around.split('/').filter(Boolean)) {
      const opened = openIn(folder, part)
      fs.closeSync(folder.fd)
      folder = opened
    }
    return folder
  } catch (error) {
    fs.closeSync(folder.fd)
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') fail(CHANGED)
    // A name is looked up in the folder before it: that folder is the one closed to the user.
    if (error.code === 'EACCES') fail('the executor user cannot pass ' + folder.path)
    throw error
  }
}

/** Elsewhere than on Linux the folder is reached by its path again: it must still be the one opened. */
function checkAround(around) {
  if (linux) return
  const opened = fs.fstatSync(around.fd)
  const found = fs.lstatSync(around.path)
  if (fs.realpathSync.native(around.path) !== around.path || found.dev !== opened.dev || found.ino !== opened.ino)
    fail(CHANGED)
}

function clearTraces(around, entry) {
  let folder
  try { folder = openIn(around, entry) } catch { return }
  try {
    try {
      const claude = openIn(folder, '.claude')
      try { fs.rmdirSync(at(claude, '.cc-writes')) } catch {} finally { fs.closeSync(claude.fd) }
    } catch {}
    try { fs.rmdirSync(at(folder, '.claude')) } catch {}
  } finally {
    fs.closeSync(folder.fd)
  }
}

try {
  process.umask(0o002)
  fs.mkdirSync(clones, { recursive: true, mode: 0o700 })
  // A clone stopped before it cleaned up leaves its folder behind.
  for (const left of fs.readdirSync(clones))
    if (left.startsWith(name + '-'))
      fs.rmSync(path.join(clones, left), { recursive: true, force: true })
  const around = openAround(path.dirname(dir))
  const entry = path.basename(dir)
  try {
    const stat = fs.fstatSync(around.fd)
    if (stat.dev !== fs.statSync(clones).dev)
      fail('the settings of the executor and the project folder lie on different file systems')
    try { fs.accessSync(linux ? '/proc/self/fd/' + around.fd : around.path, fs.constants.W_OK) }
    catch { fail('the executor user cannot write ' + around.path) }
    const own = fs.mkdtempSync(path.join(clones, name + '-'))
    try {
      if (share === 'group') {
        // The files of a project are shared with the gateway user through the group of its folder.
        try { fs.chownSync(own, -1, stat.gid) }
        catch { fail('the executor user is not in the group of ' + around.path) }
        fs.chmodSync(own, 0o2700)
      }
      const tree = path.join(own, 'tree')
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--', repo, tree], {
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: Number(timeout),
        killSignal: 'SIGKILL',
      })
      if (share === 'group') fs.chmodSync(tree, 0o2775)
      checkAround(around)
      clearTraces(around, entry)
      try {
        fs.renameSync(tree, at(around, entry))
      } catch (error) {
        if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOTDIR')
          fail('the project folder is no longer empty')
        throw error
      }
    } finally {
      fs.rmSync(own, { recursive: true, force: true })
    }
  } finally {
    fs.closeSync(around.fd)
  }
} catch (error) {
  process.stderr.write(String(error && error.message ? error.message : error) + '\\n')
  process.exit(1)
}
`

/**
 * Clones `repo` into the empty project folder `dir`, a path with its links followed, as the
 * executor user, outside the sandbox. The address comes from a card the assistant writes, so
 * only https is taken: a local path or another transport would let it copy a project of another
 * realm into this one.
 */
export async function cloneProject(
  config: Config,
  repo: string,
  dir: string,
): Promise<void> {
  if (!/^https:\/\/[^\s/]+\//.test(repo))
    throw new Error(
      `the repository ${repo} is not an https address; the gateway clones only over https`,
    )
  // Submodules and redirects included: nothing but https.
  await cloneOver(config, repo, dir, 'https')
}

/**
 * Clones as `cloneProject` does, over the transports git takes from `protocols`, a list of the
 * form of `GIT_ALLOW_PROTOCOL`. The tests clone from a folder through it.
 */
export async function cloneOver(
  config: Config,
  repo: string,
  dir: string,
  protocols: string,
): Promise<void> {
  const token = config.connectors.githubToken
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: executorHome(config),
    GIT_ALLOW_PROTOCOL: protocols,
    GIT_TERMINAL_PROMPT: '0',
    ...(token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {}),
  }
  const command = [
    process.execPath,
    '-e',
    SCRIPT,
    dir,
    repo,
    join(config.paths.executorConfig, 'clones'),
    createHash('sha256').update(dir).digest('hex').slice(0, 16),
    String(CLONE_TIMEOUT - GIT_MARGIN),
    // Without a separate executor user the gateway reads its files as their owner.
    config.executor.user ? 'group' : 'own',
  ]
  const { user } = config.executor
  if (user)
    await runAsUser(user, launcherPath(config), command, {
      env,
      timeout: CLONE_TIMEOUT,
    })
  else {
    const [file = process.execPath, ...args] = command
    // The message of a failed command repeats the script; what the clone said is on stderr.
    await exec(file, args, { env, timeout: CLONE_TIMEOUT }).catch(
      (error: unknown) => {
        const said =
          typeof error === 'object' && error !== null && 'stderr' in error
            ? String(error.stderr).trim()
            : ''
        throw new Error(said || 'the clone stopped without a word')
      },
    )
  }
}
