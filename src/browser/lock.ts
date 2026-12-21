import { createServer, type Server } from 'node:net'

/**
 * A lock that every process on the machine sees, whatever its unix user: a socket in the abstract
 * namespace of Linux, which only one process can listen on at a time. The kernel lets it go when
 * the process ends, however it ends, so a crash leaves no stale lock behind. Commands in the
 * sandbox have a network namespace of their own and neither see nor take it.
 *
 * Other systems have no abstract namespace: there the lock always succeeds at once. They run the
 * gateway for development only, where one Chromium more or less makes no difference. The same
 * holds where sockets are forbidden altogether (a sandbox that filters system calls): a lock
 * nobody can take keeps nobody out.
 */

/** Releases a lock; calling it again does nothing. */
export type Release = () => void

const RETRY_MS = 500

/** The listening server, `held` when another process listens, `unavailable` when nobody can. */
function listen(name: string): Promise<Server | 'held' | 'unavailable'> {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', (error: NodeJS.ErrnoException) => {
      resolve(error.code === 'EADDRINUSE' ? 'held' : 'unavailable')
    })
    server.listen(`\0${name}`, () => {
      // A lock must not keep the process alive by itself.
      server.unref()
      resolve(server)
    })
  })
}

/**
 * Takes the lock `name`, waiting up to `waitMs` for the process that holds it. Undefined when it
 * is still held after that.
 */
export async function takeLock(
  name: string,
  waitMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<Release | undefined> {
  if (platform !== 'linux') return () => undefined
  const until = Date.now() + waitMs
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each attempt waits for the one before it
    const server = await listen(name)
    if (server === 'unavailable') return () => undefined
    if (server !== 'held') {
      let released = false
      return () => {
        if (released) return
        released = true
        server.close()
      }
    }
    if (Date.now() >= until) return undefined
    // oxlint-disable-next-line no-await-in-loop -- the next attempt comes after a pause
    await new Promise(resolve => setTimeout(resolve, RETRY_MS))
  }
}
