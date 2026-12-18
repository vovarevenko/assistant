import { type ChildProcess, spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { spawnIn } from './agent/spawn.ts'
import { type Config, MAIN_REALM } from './config.ts'
import {
  isMissing,
  LEADS_ELSEWHERE,
  overlaps,
  plain,
  realOutside,
  whyUnfollowed,
} from './files.ts'
import type { ProjectCard } from './projects.ts'
import type { Sessions } from './sessions/service.ts'

const WAIT_MS = 10 * 60_000
const TAIL_CHARS = 3_000

export interface DeployResult {
  /** False when the command was still running when the wait ended. */
  finished: boolean
  code: number | null
  /** Tail of the combined output. */
  output: string
  logPath: string
}

/**
 * Starts a deploy command in the project folder `dir`. A project without its folder is refused:
 * the folder is made with the project, an agent of the realm can take it away, and a command such
 * as `rsync --delete ./` run anywhere else would publish what lies there instead. On Linux the
 * folder is told missing by the open that enters it, which never follows a link, so a folder an
 * agent swaps for a link that leads nowhere is refused as well.
 */
function startIn(
  slug: string,
  dir: string,
  start: (cwd: string | undefined) => ChildProcess,
): ChildProcess {
  const missing = new Error(
    `The folder of project "${slug}" does not exist: ${dir}`,
  )
  if (process.platform !== 'linux') {
    if (!existsSync(dir)) throw missing
    return spawnIn(dir, start)
  }
  try {
    return spawnIn(dir, start)
  } catch (error) {
    if (error instanceof Error && isMissing(error.cause)) throw missing
    throw error
  }
}

/**
 * Runs the deploy command of a project card. The command belongs to the project, the
 * confirmation belongs to the owner: this runs only after the owner approved the call.
 *
 * The command is detached and writes to a log file, because the gateway's own deploy
 * ends by restarting the gateway, and the command must not die halfway with its parent.
 */
export class Deployer {
  private readonly config: Config

  constructor(config: Config) {
    this.config = config
  }

  run(card: ProjectCard): Promise<DeployResult> {
    if (!card.deploy)
      return Promise.reject(
        new Error(
          `The card of project "${card.slug}" has no deploy command (field \`deploy\`)`,
        ),
      )
    // The card is the assistant's to edit: its folder must not lead into another realm. The
    // command runs where the folder led when it was checked. Links are followed only outside the
    // other realms, so what lies there makes no difference to the answer.
    const { foreign } = this.config.paths
    const dir = realOutside(card.dir, foreign)
    // A folder that holds one of another realm is refused as well, and so is one that cannot be
    // followed any more: the answer must not tell which of the two it was.
    const holdsForeign = (folder: string): boolean => {
      try {
        return overlaps(folder, foreign)
      } catch {
        return true
      }
    }
    if (dir === undefined || holdsForeign(dir))
      return Promise.reject(
        new Error(
          `The folder of project "${card.slug}" ${plain(card.dir) ? LEADS_ELSEWHERE : whyUnfollowed(card.dir, undefined)}`,
        ),
      )
    mkdirSync(this.config.paths.state, { recursive: true })
    // A slug has no dot, so the logs of two realms never share a name.
    const realm =
      this.config.realm === MAIN_REALM ? '' : `${this.config.realm}.`
    const logPath = join(
      this.config.paths.state,
      `deploy-${realm}${card.slug}.log`,
    )
    const logFile = openSync(logPath, 'w')
    const command = card.deploy
    const start = (cwd: string | undefined) =>
      spawn('/bin/sh', ['-c', command], {
        cwd,
        detached: true,
        stdio: ['ignore', logFile, logFile],
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME ?? '',
          ASSISTANT_ROOT: this.config.rootDir,
          ASSISTANT_DATA_DIR: this.config.paths.data,
          // Fetching a private repository goes through the GitHub CLI credential helper.
          ...(this.config.connectors.githubToken
            ? { GH_TOKEN: this.config.connectors.githubToken }
            : {}),
        },
      })
    let child: ChildProcess
    try {
      child = startIn(card.slug, dir, start)
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      )
    } finally {
      closeSync(logFile)
    }
    child.unref()

    const tail = () => {
      const text = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
      return text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve({ finished: false, code: null, output: tail(), logPath })
      }, WAIT_MS)
      child.on('error', error => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', code => {
        clearTimeout(timer)
        resolve({ finished: true, code, output: tail(), logPath })
      })
    })
  }
}

/**
 * Runs a deploy so that a restart of the gateway in the middle of it is reported back: the
 * session that is told about the outcome is remembered until the command ends. Without a
 * session the owner gets the general notice after the restart. Shared by the assistant's
 * `project_deploy` tool and the `/deploy` command; `inTurn` tells the tool, whose turn waits
 * for the deploy.
 */
export async function runTracked(
  deployer: Deployer,
  sessions: Pick<Sessions, 'noteDeployStarted' | 'noteDeployFinished'>,
  card: ProjectCard,
  originSessionId: string | undefined,
  inTurn = false,
): Promise<DeployResult> {
  if (originSessionId) sessions.noteDeployStarted(originSessionId)
  try {
    return await deployer.run(card)
  } finally {
    // Reaching this line during a stop means the deploy is the one that stops the gateway.
    if (originSessionId) sessions.noteDeployFinished(originSessionId, inTurn)
  }
}
