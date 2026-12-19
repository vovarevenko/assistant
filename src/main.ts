import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

import { changelogWriter } from './agent/changelog.ts'
import { launcherPath } from './agent/options.ts'
import { runAsUser } from './agent/spawn.ts'
import {
  announceRestart,
  commitsBetween,
  headRevision,
  short,
} from './announce.ts'
import { type Config, ConfigError, loadConfigs } from './config.ts'
import { Events, startEvents } from './events.ts'
import { startHttp } from './http.ts'
import { Limits } from './limits.ts'
import { linearUrl } from './linear/paths.ts'
import { logger } from './log.ts'
import { MusicAccounts } from './music/accounts.ts'
import { AppleMusic } from './music/api.ts'
import { DeveloperTokens } from './music/developer.ts'
import { Outbox, startOutboxes } from './outbox.ts'
import { Realms } from './realms.ts'
import { startScheduler } from './scheduler.ts'
import { Sessions } from './sessions/service.ts'
import { Store } from './store.ts'
import { attachHandlers, createBot, runBot } from './telegram/bot.ts'
import { TelegramTransport } from './telegram/transport.ts'
import { sweepTemp } from './temp.ts'
import { selectLanguage, t } from './texts.ts'
import { toolServers } from './tools.ts'
import { Trackers } from './trackers.ts'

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

/**
 * Makes the folders Claude Code keeps for each realm, as the unix user that uses them. A sandbox
 * puts nothing in place of a closed path that does not exist yet, and a command already running
 * there reads the folder once another realm's first session makes it: every realm's folders
 * exist before any session starts. Claude Code takes only folders of its own user.
 */
async function makePrivateFolders(
  instance: Config,
  configs: readonly Config[],
): Promise<void> {
  for (const own of configs)
    if (own.paths.temp)
      mkdirSync(own.paths.temp.assistant, { recursive: true, mode: 0o700 })
  const executor = configs.flatMap(own => [
    own.paths.executorConfig,
    ...(own.paths.temp ? [own.paths.temp.executor] : []),
  ])
  const { user } = instance.executor
  if (!user) {
    for (const dir of executor) mkdirSync(dir, { recursive: true, mode: 0o700 })
    return
  }
  try {
    await runAsUser(user, launcherPath(instance), [
      'mkdir',
      '-p',
      '-m',
      '700',
      ...executor,
    ])
  } catch (error) {
    // Without these folders the closing of realms is weaker, without the gateway the owner has
    // no assistant at all: it starts, and the executor's own Claude Code makes them later.
    log.error('cannot make the folders of the executor user', { error })
  }
}

/**
 * Keeps only the absolute entries of `PATH`. A relative or empty entry finds programs in the
 * folder a command runs in, and the gateway runs git by name in the home of a realm, which its
 * assistant writes.
 */
function keepAbsolutePath(): void {
  // Without a PATH programs are looked up in the folders of the system.
  if (process.env.PATH === undefined) return
  const entries = process.env.PATH.split(delimiter)
  const kept = entries.filter(isAbsolute)
  if (kept.length === entries.length) return
  log.warn('relative entries of PATH are dropped', {
    dropped: entries.filter(entry => !isAbsolute(entry)),
  })
  // An empty PATH is a relative entry itself: without one the folders of the system are used.
  if (kept.length === 0) delete process.env.PATH
  else process.env.PATH = kept.join(delimiter)
}

async function main(): Promise<void> {
  keepAbsolutePath()
  const configs = loadConfigs()
  // The settings of the instance are those of the main realm, which comes first.
  const [config] = configs
  selectLanguage(config.rootDir, config.assistant.language)
  // Files in the workspace are shared with the executor user through the group.
  process.umask(0o002)
  mkdirSync(config.paths.state, { recursive: true, mode: 0o700 })
  const store = new Store(join(config.paths.state, 'assistant.db'))
  store.recoverFromRestart()

  // The MusicKit key of the main realm serves every realm; each connects its own library.
  const music = config.appleMusic
    ? new AppleMusic({
        developer: new DeveloperTokens(config.appleMusic),
        accounts: new MusicAccounts(store),
        baseUrl: config.http.baseUrl,
      })
    : undefined
  const realms = Realms.from(configs, { music })
  for (const { config: own } of realms.all) {
    for (const dir of [
      own.paths.workspace,
      own.paths.inbox,
      own.paths.assistantConfig,
    ])
      mkdirSync(dir, { recursive: true })
  }
  await makePrivateFolders(
    config,
    realms.all.map(realm => realm.config),
  )

  await Promise.all(realms.all.map(realm => realm.home.ensure()))
  const limits = new Limits(store)

  const bot = createBot({ realms, store })
  const transport = new TelegramTransport(bot)
  const sessions = new Sessions({ config, store, transport, limits, realms })

  // Each realm whose file configures Linear has a tracker of its own: its application, its
  // workspace, its projects and sessions.
  const trackers = Trackers.create({ realms, store, sessions, limits })
  for (const tracker of trackers.all)
    if (tracker.auth.installed) sessions.linearRealms.add(tracker.realm)

  sessions.setToolFactory(session => {
    const realm = realms.get(session.realm)
    if (!realm) throw new Error(`Realm "${session.realm}" is not configured`)
    return toolServers(
      {
        sessions,
        home: realm.home,
        projects: realm.projects,
        deployer: realm.deployer,
        tasks: trackers.installed(realm.key)?.tasks,
      },
      session,
    )
  })
  attachHandlers(bot, realms, sessions)

  const http = startHttp({
    config,
    trackers,
    onLinearInstalled: realm => {
      const tracker = trackers.get(realm)
      if (!tracker) return
      sessions.linearRealms.add(realm)
      void tracker.api
        .viewer()
        .then(viewer =>
          sessions.notify(
            t(
              viewer.isAssignable ? 'linear.connected' : 'linear.notAssignable',
              { name: viewer.name },
            ),
            { chatId: tracker.config.telegram.primaryUserId },
          ),
        )
        .catch((error: unknown) => {
          log.error('linear viewer check failed', { realm, error })
        })
    },
    music,
    onMusicConnected: realm => {
      const chatId = realms.get(realm)?.config.telegram.primaryUserId
      if (chatId !== undefined)
        void sessions.notify(t('music.connected'), { chatId })
    },
  })
  const homes = realms.all.map(realm => realm.home)
  const stopScheduler = startScheduler({
    sessions,
    homes,
    trackers,
    sweepTemp: () => sweepTemp(configs),
  })

  // Local programs leave plain text for the threads of sessions in the outbox of their realm.
  const stopOutboxes = startOutboxes(
    realms.all.map(
      realm =>
        new Outbox({
          realm: realm.key,
          workspace: realm.config.paths.workspace,
          sessions,
          transport,
        }),
    ),
  )

  // Local programs wake the assistant of their realm with events left in its events folder. A
  // batch the restart lost before its turn began is handed out again first.
  const events = realms.all.map(
    realm =>
      new Events({
        realm: realm.key,
        workspace: realm.config.paths.workspace,
        chatId: realm.config.telegram.primaryUserId,
        timezone: realm.config.owner.timezone,
        store,
        sessions,
      }),
  )
  let eventsWatch: ReturnType<typeof startEvents> | undefined
  sessions.onTurnEnd(async (session, outcome) => {
    const own = events.find(candidate => candidate.realm === session.realm)
    await own?.onTurnEnd(session, outcome)
    eventsWatch?.nudge()
  })

  // A stop is graceful: the gateway starts no new turn, keeps answering the owner (buttons,
  // stops), and waits for the running turns at work to end. A turn that waits for the owner's
  // confirmation or for the deploy that stops the gateway is not waited for. What is still running
  // when the time is up, or at a second signal, is cut and taken up at the next start; inputs that
  // come meanwhile wait on disk.
  let phase: 'running' | 'draining' | 'stopping' = 'running'
  const stop = () => {
    if (phase === 'stopping') return
    phase = 'stopping'
    sessions.shutdown()
    http.close()
    void sessions
      // Processes still alive at the exit are killed by systemd with SIGKILL.
      .waitForProcesses(10_000)
      .then(() => bot.stop())
      .catch(() => undefined)
      .then(() => Promise.all(homes.map(home => home.sync())))
      .finally(() => {
        store.close()
        process.exit(0)
      })
    // A session process that ignores the stop must not keep the service from restarting.
    setTimeout(() => process.exit(0), 20_000).unref()
  }
  const shutdown = (signal: string) => {
    if (phase === 'draining') {
      log.info('stopping at once', { signal })
      stop()
      return
    }
    if (phase !== 'running') return
    phase = 'draining'
    stopScheduler()
    stopOutboxes()
    eventsWatch?.stop()
    sessions.beginStop()
    const waitMs = config.sessions.drainSeconds * 1000
    log.info('shutting down: waiting for the running turns', {
      signal,
      awaited: sessions.awaitedTurns(),
      busy: sessions.busySessions(),
      seconds: config.sessions.drainSeconds,
    })
    void (async () => {
      const ended = await sessions.waitForTurns(waitMs)
      if (!ended)
        log.warn('turns cut by the stop: taken up after the start', {
          sessions: sessions.awaitedTurns(),
        })
      const left = sessions.busySessions()
      if (left.length > 0)
        log.info('turns cut without a wait: taken up after the start', {
          sessions: left,
        })
      stop()
    })()
  }
  process.on('SIGTERM', () => {
    shutdown('SIGTERM')
  })
  process.on('SIGINT', () => {
    shutdown('SIGINT')
  })

  await bot.init()
  // Threads of the assistant made before the icons existed get theirs, in the background.
  void sessions.markAssistantThreads().catch((error: unknown) => {
    log.warn('cannot mark the threads of the assistant', { error })
  })

  const updated = takeMarker(join(config.paths.state, 'update.json'))
  const rolledBack = takeMarker(join(config.paths.state, 'rollback.json'))
  rmSync(join(config.paths.state, 'update.failures'), { force: true })
  // Turns the restart cut short are taken up, the deploy that caused it hears how it ended, and
  // inputs the stopping gateway kept are handed on.
  if (rolledBack)
    sessions.resumeAfterRestart(
      `the new version ${short(rolledBack.failed)} did not start, the gateway went back to ${short(rolledBack.restored)}.`,
    )
  else if (updated)
    sessions.resumeAfterRestart(
      `the update was applied: ${short(updated.previous)} → ${short(updated.current)}.`,
    )
  else sessions.resumeAfterRestart()
  // A restart for any other reason must not be mistaken for the end of a deploy, and a deploy
  // the restart cut short in another realm has nothing left to report to.
  sessions.forgetDeploys()
  for (const own of events) own.recover()
  if (!sessions.isStopping) eventsWatch = startEvents(events)
  // Every realm hears of the restart in its background thread, whether or not a deploy session
  // heard of it too. The changelog takes a model request: the bot does not wait for it.
  const current = await headRevision(config.rootDir)
  void announceRestart({
    realms: realms.all.map(realm => ({
      key: realm.key,
      chatId: realm.config.telegram.primaryUserId,
    })),
    store,
    notify: (markdown, options) => sessions.notify(markdown, options),
    current,
    updatedFrom: rolledBack ? undefined : updated?.previous,
    rolledBack,
    commits: (since, until) => commitsBetween(config.rootDir, since, until),
    changelog: changelogWriter(config, limits),
  }).catch((error: unknown) => {
    log.error('the restart notice failed', { error })
  })
  await Promise.all(
    trackers.all
      .filter(tracker => !tracker.auth.installed)
      .map(tracker =>
        sessions.notify(
          t('linear.notInstalled', {
            url: linearUrl(tracker.config, 'oauth/start'),
          }),
          { chatId: tracker.config.telegram.primaryUserId },
        ),
      ),
  )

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
