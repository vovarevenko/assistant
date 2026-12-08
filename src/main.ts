import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { ConfigError, loadConfig } from './config.ts'
import { enabledConnectors } from './connectors.ts'
import { Deployer } from './deploy.ts'
import { Home } from './home.ts'
import { startHttp } from './http.ts'
import { Limits } from './limits.ts'
import { LinearApi } from './linear/api.ts'
import { LinearAuth } from './linear/auth.ts'
import { logger } from './log.ts'
import { Projects } from './projects.ts'
import { TaskRunner } from './runner.ts'
import { startScheduler } from './scheduler.ts'
import { Sessions } from './sessions/service.ts'
import { Store } from './store.ts'
import { Tasks } from './tasks.ts'
import { attachHandlers, createBot, runBot } from './telegram/bot.ts'
import { TelegramTransport } from './telegram/transport.ts'
import { selectLanguage, t } from './texts.ts'
import { toolServers } from './tools.ts'

const log = logger('main')

/** Reads and removes a one-shot marker file left by the update scripts: a flat object of revisions. */
function takeMarker(
  path: string,
): Record<string, string | undefined> | undefined {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<
      string,
      string | undefined
    >
  } catch {
    return undefined
  } finally {
    rmSync(path, { force: true })
  }
}

const short = (revision: string | undefined) =>
  revision ? `\`${revision.slice(0, 7)}\`` : '?'

async function main(): Promise<void> {
  const config = loadConfig()
  selectLanguage(config.rootDir, config.assistant.language)
  // Files in the workspace are shared with the executor user through the group.
  process.umask(0o002)
  mkdirSync(config.paths.state, { recursive: true, mode: 0o700 })
  for (const dir of [
    config.paths.workspace,
    config.paths.inbox,
    config.paths.assistantConfig,
  ])
    mkdirSync(dir, { recursive: true })
  if (!config.executor.user)
    mkdirSync(config.paths.executorConfig, { recursive: true })

  const store = new Store(join(config.paths.state, 'assistant.db'))
  const home = new Home(config)
  await home.ensure()
  const projects = new Projects(config)
  const limits = new Limits(store)

  const bot = createBot({ config, store })
  const transport = new TelegramTransport(bot)
  const sessions = new Sessions({
    config,
    store,
    transport,
    limits,
    home,
    projects,
    connectors: enabledConnectors(config),
  })

  const auth = config.linear ? new LinearAuth(config, store) : undefined
  const api = auth ? new LinearApi(auth) : undefined
  const tasks = api ? new Tasks({ config, store, api, projects }) : undefined
  const runner =
    api && tasks
      ? new TaskRunner({
          config,
          store,
          tasks,
          api,
          sessions,
          limits,
          projects,
        })
      : undefined
  sessions.linearEnabled = Boolean(auth?.installed)

  const deployer = new Deployer(config)
  sessions.setToolFactory(session =>
    toolServers(
      {
        sessions,
        home,
        projects,
        deployer,
        tasks: auth?.installed ? tasks : undefined,
      },
      session,
    ),
  )
  attachHandlers(bot, config, sessions, { projects, deployer })

  const installUrl = `${config.http.baseUrl}/linear/oauth/start`
  const http = startHttp({
    config,
    auth,
    runner,
    onLinearInstalled: () => {
      sessions.linearEnabled = true
      void api
        ?.viewer()
        .then(viewer =>
          sessions.notify(
            t(
              viewer.isAssignable ? 'linear.connected' : 'linear.notAssignable',
              { name: viewer.name },
            ),
          ),
        )
        .catch((error: unknown) => {
          log.error('linear viewer check failed', { error })
        })
    },
  })
  const stopScheduler = startScheduler({
    sessions,
    home,
    runner: () => (auth?.installed ? runner : undefined),
  })

  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('shutting down', { signal })
    stopScheduler()
    sessions.shutdown()
    http.close()
    void bot
      .stop()
      .catch(() => undefined)
      .then(() => home.sync())
      .finally(() => {
        store.close()
        process.exit(0)
      })
    // A session process that ignores the stop must not keep the service from restarting.
    setTimeout(() => process.exit(0), 15_000).unref()
  }
  process.on('SIGTERM', () => {
    shutdown('SIGTERM')
  })
  process.on('SIGINT', () => {
    shutdown('SIGINT')
  })

  await bot.init()

  const updated = takeMarker(join(config.paths.state, 'update.json'))
  const rolledBack = takeMarker(join(config.paths.state, 'rollback.json'))
  rmSync(join(config.paths.state, 'update.failures'), { force: true })
  if (rolledBack) {
    const failed = short(rolledBack.failed)
    const restored = short(rolledBack.restored)
    const reported = sessions.reportRestart(
      `the new version ${failed} did not start, the gateway went back to ${restored}.`,
    )
    if (!reported) {
      await sessions.notify(
        `⚠️ ${t('update.rolledBack', { failed, restored })}`,
      )
    }
  } else if (updated) {
    const previous = short(updated.previous)
    const current = short(updated.current)
    const reported = sessions.reportRestart(
      `the update was applied: ${previous} → ${current}.`,
    )
    if (!reported) {
      await sessions.notify(t('update.applied', { previous, current }), {
        silent: true,
      })
    }
  } else {
    // A restart for any other reason must not be mistaken for the end of a deploy.
    sessions.noteDeployFinished()
  }
  if (auth && !auth.installed) {
    await sessions.notify(t('linear.notInstalled', { url: installUrl }))
  }

  await runBot(bot)
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) console.error(error.message)
  else
    log.error('fatal', {
      error,
      stack: error instanceof Error ? error.stack : undefined,
    })
  process.exit(1)
})
