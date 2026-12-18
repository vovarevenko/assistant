// Loaded before every test file (`--import`): the file gets a temporary folder of its own and
// removes it when it ends. Tests make their folders with `mkdtempSync(join(tmpdir(), …))`, and
// before this a run left all of them behind: on the server they filled the tmpfs of `/tmp`.
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
