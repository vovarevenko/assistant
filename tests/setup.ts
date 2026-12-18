// Loaded before every test file (`--import`): the file gets a temporary folder of its own and
// removes it when it ends. Tests make their folders with `mkdtempSync(join(tmpdir(), …))`, and
// before this a run left all of them behind: on the server they filled the tmpfs of `/tmp`.
import { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// No test may start Claude Code. A test that let a session reach the real `query` started the
// bundled binary with the test token: it kept retrying the API for minutes and held its test
// file open after the last test passed. Every asynchronous child process (`spawn`, `execFile`,
// `exec`, `fork`, the SDK's own launch and the `sudo` launcher of an executor) goes through
// `ChildProcess.prototype.spawn`, so the check here covers them all.
const isClaude = (part: unknown): boolean =>
  typeof part === 'string' &&
  (part.includes('claude-agent-sdk') ||
    /^claude(?:\.exe)?$/u.test(basename(part)))

// The method is internal to Node and absent from its types: it gets the resolved command.
interface ChildStart {
  spawn: (
    this: ChildProcess,
    options: { file: string; args?: string[] },
  ) => unknown
}
const prototype = ChildProcess.prototype as unknown as ChildStart
const startChild = prototype.spawn
prototype.spawn = function guarded(options) {
  if ([options.file, ...(options.args ?? [])].some(isClaude)) {
    const error = new Error(
      `a test started Claude Code (${options.file}): stub \`dispatch\` or \`spawn\` of the sessions instead`,
    )
    // The SDK catches what its launch throws and the session only logs it: thrown once more
    // outside, the error fails the test that got here.
    setImmediate(() => {
      throw error
    })
    throw error
  }
  return startChild.call(this, options)
}

const own = mkdtempSync(join(realpathSync(tmpdir()), 'assistant-run-'))
process.env.TMPDIR = own

const remove = (path: string): void => {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // A folder that cannot be removed must not strand the rest.
  }
}

process.on('exit', () => {
  remove(own)
  // Whatever one stuck entry kept the first pass from removing.
  try {
    for (const name of readdirSync(own)) remove(join(own, name))
    remove(own)
  } catch {
    // Already gone.
  }
})
