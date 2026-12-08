import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Config } from './config.ts'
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
    mkdirSync(this.config.paths.state, { recursive: true })
    const logPath = join(this.config.paths.state, `deploy-${card.slug}.log`)
    const logFile = openSync(logPath, 'w')
    const child = spawn('/bin/sh', ['-c', card.deploy], {
      cwd: existsSync(card.dir) ? card.dir : this.config.rootDir,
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
    closeSync(logFile)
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
 * `project_deploy` tool and the `/deploy` command.
 */
export async function runTracked(
  deployer: Deployer,
  sessions: Pick<Sessions, 'noteDeployStarted' | 'noteDeployFinished'>,
  card: ProjectCard,
  originSessionId: string | undefined,
): Promise<DeployResult> {
  if (originSessionId) sessions.noteDeployStarted(originSessionId)
  try {
    return await deployer.run(card)
  } finally {
    // Reaching this line means the deploy did not restart the gateway.
    sessions.noteDeployFinished()
  }
}
