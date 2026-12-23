import { existsSync } from 'node:fs'
import { join, parse } from 'node:path'

import { autoRetry } from '@grammyjs/auto-retry'
import { type Api, Bot, type Context } from 'grammy'
import type { Message, ReactionType, User } from 'grammy/types'

import type { Config } from '../config.ts'
import { type DeployResult, runTracked } from '../deploy.ts'
import { folderInside, inboxRoot, writeInside } from '../files.ts'
import { logger } from '../log.ts'
import { shownTitle } from '../projects.ts'
import type { Realms } from '../realms.ts'
import { replyContext } from '../replies.ts'
import { APPROVAL_PREFIX } from '../sessions/approvals.ts'
import type { InboundMessage, Sessions } from '../sessions/service.ts'
import type { Store } from '../store.ts'
import { STATUS_REQUEST } from '../summary.ts'
import { t } from '../texts.ts'
import type { ChatTarget } from '../transport.ts'
import { describeStranger, senderId } from './access.ts'

const log = logger('bot')

/** The cloud Bot API does not hand out files larger than this. */
const DOWNLOAD_LIMIT = 20 * 1024 * 1024
/**
 * How long an album waits for its next message. Telegram sends the files of an album as separate
 * updates a moment apart; a pause this long after the last one means the album is complete.
 */
const ALBUM_QUIET_MS = 1500
/** At most one report per unknown sender in this period. */
const STRANGER_QUIET_MS = 10 * 60_000

const COMMANDS = [
  'status',
  'cleanup',
  'deploy',
  'sessions',
  'stop',
  'fork',
  'pin',
  'delete',
] as const

/** Callback payload prefix of the project buttons of `/deploy`. */
export const DEPLOY_PREFIX = 'dp'

/**
 * What `/cleanup` hands to the assistant. A text that starts with a slash would reach Claude
 * Code as a command of its own, so the request is put into words.
 */
export const CLEANUP_REQUEST =
  'The owner sent the /cleanup command: clean up the open sessions following the `cleanup` skill.'

/**
 * A request of a command to the assistant with what the owner wrote after the command, as in
 * `/cleanup except the media thread`. Without such a text the request is the same as before.
 */
export function withOwnerNote(request: string, note: string): string {
  return note
    ? `${request}\n\nThe owner wrote after the command, take it into account:\n${note}`
    : request
}

/** The command menu. Built on demand: the language of the texts is chosen at startup. */
function commandMenu(): { command: string; description: string }[] {
  return COMMANDS.map(command => ({
    command,
    description: t(`command.${command}`),
  }))
}

export interface BotDeps {
  realms: Realms
  store: Store
}

function safeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120) || 'file'
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
}

/** Creates the bot with access control installed. Handlers are attached by `attachHandlers`. */
export function createBot(deps: BotDeps): Bot {
  const { realms, store } = deps
  // The instance is administered from the main realm: its primary account hears of strangers.
  const { config } = realms.main
  const bot = new Bot(config.telegram.token)
  bot.api.config.use(autoRetry())

  bot.use(async (ctx, next) => {
    const id = senderId(ctx.update)
    // Service messages about the bot's own actions (forum topic created or edited, pinned
    // message) come from the bot itself: not a stranger, and nothing for the handlers.
    if (id !== undefined && id === ctx.me.id) return
    if (id !== undefined && realms.ofAccount(id)) {
      // The assistant talks to the owner in private only; the owner's messages elsewhere are not for it.
      if (!ctx.chat || ctx.chat.type === 'private') await next()
      return
    }
    // An update from anyone else stops here: it never reaches a model.
    if (id === undefined) return
    const suppressed = store.noteUnknownSender(id, STRANGER_QUIET_MS)
    if (suppressed === undefined) return
    log.warn('message from an unknown account', { id })
    await ctx.api
      .sendMessage(
        config.telegram.primaryUserId,
        describeStranger(ctx.update, suppressed, config.owner.timezone),
      )
      .catch((error: unknown) => {
        log.error('cannot report an unknown sender', { error })
      })
  })

  bot.catch(failure => {
    log.error('update handler failed', { error: failure.error })
  })
  return bot
}

/**
 * The path for a file in a folder. The stamp tells seconds only, and the files of an album come
 * within one: a name that is taken gets a number, so that no file replaces another.
 */
function freePath(folder: string, name: string): string {
  const { name: base, ext } = parse(name)
  let path = join(folder, name)
  for (let n = 2; existsSync(path); n += 1)
    path = join(folder, `${base}-${String(n)}${ext}`)
  return path
}

/** Saves an attachment into the inbox and returns its path, or a note for the model when it cannot be saved. */
async function saveAttachment(
  ctx: Context,
  config: Config,
  fileId: string,
  name: string,
  size: number | undefined,
): Promise<string> {
  if (size !== undefined && size > DOWNLOAD_LIMIT) {
    return `[Attachment "${name}" is larger than 20 MB, and Telegram does not hand such files to a bot. Ask the owner to put the file into ${config.paths.inbox} or to send a link.]`
  }
  try {
    const file = await ctx.api.getFile(fileId)
    if (!file.file_path) throw new Error('Telegram did not return a file path')
    const response = await fetch(
      `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`,
    )
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    // Agents write in the folder that holds the inbox, so a link put in place of the inbox
    // must still lead into that folder. The executor user reads the inbox through the group.
    const root = inboxRoot(config.paths)
    const inbox =
      root === undefined ? undefined : folderInside(config.paths.inbox, root)
    if (inbox === undefined || root === undefined)
      throw new Error(
        `${config.paths.inbox} leads out of the workspace and the home folder`,
      )
    const path = freePath(inbox, `${stamp(new Date())}-${safeName(name)}`)
    writeInside(path, root, Buffer.from(await response.arrayBuffer()), 0o664)
    return `[Attachment saved: ${path}]`
  } catch (error) {
    log.warn('cannot save attachment', { error })
    return `[Attachment "${name}" could not be saved.]`
  }
}

const fullName = (user: { first_name: string; last_name?: string }): string =>
  [user.first_name, user.last_name].filter(Boolean).join(' ')

/** How the model is told that a forwarded message was written by the owner. */
const OWN_MESSAGE = 'the owner'

/**
 * The accounts the instance serves, as far as forwarded messages need them. A message forwarded
 * from an account that hides the link to itself carries nothing but a display name, so the
 * names of the served accounts are kept here, in memory only.
 */
class ServedAccounts {
  private readonly realms: Realms
  private readonly names = new Map<number, string>()
  private readonly asked = new Set<number>()

  constructor(realms: Realms) {
    this.realms = realms
  }

  /** The key of the realm a served account belongs to. */
  realmOf(id: number): string | undefined {
    return this.realms.ofAccount(id)?.key
  }

  /** Remembers the current name of a served account. */
  note(user: User): void {
    if (this.realms.ofAccount(user.id)) this.names.set(user.id, fullName(user))
  }

  /**
   * Asks Telegram, once per process, for the names of the served accounts that have not
   * written since the start. An account that never opened the bot stays unknown.
   */
  async complete(api: Api): Promise<void> {
    for (const realm of this.realms.all) {
      for (const id of realm.config.telegram.allowedUserIds) {
        if (this.names.has(id) || this.asked.has(id)) continue
        this.asked.add(id)
        // oxlint-disable-next-line no-await-in-loop -- a few accounts, asked once per process
        const chat = await api.getChat(id).catch(() => undefined)
        if (chat?.type === 'private') this.names.set(id, fullName(chat))
      }
    }
  }

  /** The keys of the realms that have an account with this display name. */
  realmsNamed(name: string): string[] {
    const keys: string[] = []
    for (const [id, known] of this.names) {
      const key = this.realmOf(id)
      if (known === name && key !== undefined) keys.push(key)
    }
    return keys
  }
}

/**
 * The author of a forwarded message. A message the owner wrote comes back without the name of
 * the account: what Telegram knows about the owner's accounts stays in the gateway. A message
 * written from an account of another realm comes back without an author at all: the name of
 * an account the instance serves never reaches the model. An account that hides the link to
 * itself is told apart by its name alone.
 */
function forwardedFrom(
  message: Message,
  realm: string,
  accounts: ServedAccounts,
): string | undefined {
  const origin = message.forward_origin
  if (!origin) return undefined
  switch (origin.type) {
    case 'user': {
      const owner = accounts.realmOf(origin.sender_user.id)
      if (owner === undefined) return fullName(origin.sender_user)
      return owner === realm ? OWN_MESSAGE : undefined
    }
    case 'hidden_user': {
      const owners = accounts.realmsNamed(origin.sender_user_name)
      if (owners.length === 0) return origin.sender_user_name
      return owners.includes(realm) ? OWN_MESSAGE : undefined
    }
    case 'chat':
      return 'title' in origin.sender_chat ? origin.sender_chat.title : 'a chat'
    case 'channel':
      return 'title' in origin.chat ? origin.chat.title : 'a channel'
    default:
      return undefined
  }
}

/** The notes for the model about the files and the location a message carries, in its order. */
async function attachmentsOf(
  ctx: Context,
  config: Config,
  message: Message,
): Promise<string[]> {
  const parts: string[] = []
  if (message.document) {
    parts.push(
      await saveAttachment(
        ctx,
        config,
        message.document.file_id,
        message.document.file_name ?? 'document',
        message.document.file_size,
      ),
    )
  }
  const photo = message.photo?.at(-1)
  if (photo)
    parts.push(
      await saveAttachment(
        ctx,
        config,
        photo.file_id,
        'photo.jpg',
        photo.file_size,
      ),
    )
  if (message.audio) {
    parts.push(
      await saveAttachment(
        ctx,
        config,
        message.audio.file_id,
        message.audio.file_name ?? 'audio',
        message.audio.file_size,
      ),
    )
  }
  if (message.video) {
    parts.push(
      await saveAttachment(
        ctx,
        config,
        message.video.file_id,
        message.video.file_name ?? 'video.mp4',
        message.video.file_size,
      ),
    )
  }
  if (message.voice || message.video_note) {
    parts.push(
      '[Voice or video message: speech recognition is not connected. Ask the owner to send text.]',
    )
  }
  if (message.location) {
    const { latitude, longitude } = message.location
    parts.push(`[Location: ${String(latitude)}, ${String(longitude)}]`)
  }
  return parts
}

/**
 * Turns a Telegram message into the text an agent receives. Nothing about the account that
 * sent it is included: every account of a realm is the same owner to the model. `config` is
 * the configuration of the realm the chat belongs to: attachments go to its inbox. The messages
 * of one album come together, in the order they were sent: one text, with the caption and the
 * files of all of them.
 */
async function toInbound(
  ctx: Context,
  config: Config,
  messages: readonly Message[],
  accounts: ServedAccounts,
): Promise<InboundMessage | undefined> {
  const [message, ...rest] = messages
  if (!message) return undefined
  const parts: string[] = []
  for (const each of messages) {
    if (each.from) accounts.note(each.from)
  }
  if (message.forward_origin?.type === 'hidden_user')
    await accounts.complete(ctx.api)
  const origin = forwardedFrom(message, config.realm, accounts)
  if (message.forward_origin) {
    parts.push(
      origin ? `[Forwarded message, author: ${origin}]` : '[Forwarded message]',
    )
  }
  const lead = parts.length
  // Telegram puts the caption of an album on one of its messages; two captions are both kept.
  const texts = new Set(
    messages.flatMap(each => {
      const text = each.text ?? each.caption
      return text ? [text] : []
    }),
  )
  parts.push(...texts)
  for (const each of messages) {
    // The files are saved one after another: their names are told apart by what is already there.
    // oxlint-disable-next-line no-await-in-loop -- see above
    parts.push(...(await attachmentsOf(ctx, config, each)))
  }

  if (parts.length === 0) return undefined
  // What the owner answers goes before the text. A service message that is a reply says nothing.
  const replying = messages.map(each => replyContext(each)).find(Boolean)
  if (replying) parts.splice(lead, 0, replying)
  return {
    chatId: message.chat.id,
    threadId: message.message_thread_id,
    messageId: message.message_id,
    alsoMessageIds: rest.map(each => each.message_id),
    text: parts.join('\n\n'),
    replyToMessageId: messages.find(each => each.reply_to_message)
      ?.reply_to_message?.message_id,
  }
}

/** An album being received: the messages that came so far, and the timer of its end. */
interface Album {
  ctx: Context
  messages: Message[]
  timer?: NodeJS.Timeout
}

/**
 * Collects the messages of an album. Telegram sends each file as an update of its own with a
 * common `media_group_id`; they would otherwise be taken for separate messages, each opening a
 * session of its own. An album is handed on once no message of it has come for `quietMs`.
 */
class Albums {
  private readonly pending = new Map<string, Album>()
  private readonly quietMs: number
  private readonly done: (ctx: Context, messages: Message[]) => Promise<void>

  constructor(
    quietMs: number,
    done: (ctx: Context, messages: Message[]) => Promise<void>,
  ) {
    this.quietMs = quietMs
    this.done = done
  }

  add(ctx: Context, message: Message, groupId: string): void {
    // Keyed by chat as well: identifiers of groups are not promised to differ between chats.
    const key = `${String(message.chat.id)}:${groupId}`
    const album = this.pending.get(key) ?? { ctx, messages: [] }
    clearTimeout(album.timer)
    album.messages.push(message)
    album.timer = setTimeout(() => {
      this.pending.delete(key)
      const messages = album.messages.toSorted(
        (a, b) => a.message_id - b.message_id,
      )
      this.done(album.ctx, messages).catch((error: unknown) => {
        log.error('cannot hand on an album', { error })
      })
    }, this.quietMs)
    album.timer.unref()
    this.pending.set(key, album)
  }
}

function ref(ctx: Context): InboundMessage | undefined {
  const message = ctx.message
  if (!message) return undefined
  return {
    chatId: message.chat.id,
    threadId: message.message_thread_id,
    messageId: message.message_id,
    text: '',
    replyToMessageId: message.reply_to_message?.message_id,
  }
}

function reactionKey(reaction: ReactionType): string {
  switch (reaction.type) {
    case 'emoji':
      return `emoji:${reaction.emoji}`
    case 'custom_emoji':
      return `custom:${reaction.custom_emoji_id}`
    default:
      return reaction.type
  }
}

/**
 * Log fields of a service message about a thread being opened or edited, undefined for any
 * other message. The name is left out: Telegram takes it from the text of the owner. It tells
 * what icon a thread Telegram opened starts with and who changes it after the gateway marks it.
 */
export function threadEvent(
  message: Message,
): Record<string, unknown> | undefined {
  const created = message.forum_topic_created
  const edited = message.forum_topic_edited
  if (!created && !edited) return undefined
  return {
    chatId: message.chat.id,
    threadId: message.message_thread_id,
    event: created ? 'created' : 'edited',
    iconId: (created ?? edited)?.icon_custom_emoji_id,
    renamed: edited ? edited.name !== undefined : undefined,
    implicitName: created ? created.is_name_implicit === true : undefined,
    fromBot: message.from?.is_bot === true,
  }
}

/** Reactions present in `now` and absent `before`: a removed reaction says nothing. */
export function addedReactions(
  before: readonly ReactionType[],
  now: readonly ReactionType[],
): ReactionType[] {
  const old = new Set(before.map(reactionKey))
  return now.filter(reaction => !old.has(reactionKey(reaction)))
}

/**
 * Turns reactions into plain emoji. A custom emoji from a pack stands for an ordinary one,
 * which Telegram tells through its sticker; the answers are cached for the life of the process.
 */
export class ReactionEmoji {
  private readonly api: Api
  private readonly custom = new Map<string, string>()

  constructor(api: Api) {
    this.api = api
  }

  async resolve(reactions: readonly ReactionType[]): Promise<string[]> {
    const unknown = [
      ...new Set(
        reactions.flatMap(reaction =>
          reaction.type === 'custom_emoji' &&
          !this.custom.has(reaction.custom_emoji_id)
            ? [reaction.custom_emoji_id]
            : [],
        ),
      ),
    ]
    if (unknown.length > 0) {
      try {
        const stickers = await this.api.getCustomEmojiStickers(unknown)
        for (const sticker of stickers) {
          if (sticker.custom_emoji_id && sticker.emoji)
            this.custom.set(sticker.custom_emoji_id, sticker.emoji)
        }
      } catch (error) {
        log.warn('cannot resolve custom emoji', { error })
      }
    }
    return reactions.flatMap(reaction => {
      if (reaction.type === 'emoji') return [reaction.emoji]
      if (reaction.type === 'custom_emoji') {
        const emoji = this.custom.get(reaction.custom_emoji_id)
        return emoji ? [emoji] : []
      }
      return []
    })
  }
}

/**
 * The text after a command, as in `/fork try it shorter`. grammY drops the name of the bot in
 * `/fork@bot try` and the line break of a text that starts on the next line.
 */
function commandText(ctx: Context): string {
  return typeof ctx.match === 'string' ? ctx.match.trim() : ''
}

/** The name of the command a message starts with, without the slash and the name of the bot. */
function commandName(ctx: Context): string {
  return /^\/([^\s@]+)/.exec(ctx.message?.text ?? '')?.[1] ?? ''
}

/** Output of a deploy command as a message: fenced, and with no fence of its own inside. */
function deployOutput(output: string): string {
  const text = output.trim().replaceAll('```', "'''")
  return text ? `\n\n\`\`\`\n${text}\n\`\`\`` : ''
}

/** Lets a promise run on its own: a failure goes to the log. */
function inBackground(work: Promise<unknown>): void {
  work.catch((error: unknown) => {
    log.error('background command failed', { error })
  })
}

/** Attaches commands and message handlers. Handlers return at once: a turn runs in the background. */
export function attachHandlers(
  bot: Bot,
  realms: Realms,
  sessions: Sessions,
  albumQuietMs = ALBUM_QUIET_MS,
): void {
  const answer = (ctx: Context, markdown: string) => {
    const message = ctx.message
    if (!message) return Promise.resolve()
    return sessions.answerCommand(
      { chatId: message.chat.id, threadId: message.message_thread_id },
      markdown,
    )
  }
  // A command sent from the list of threads comes in a thread Telegram opened for it. That
  // thread becomes a session before the command runs, so that it is listed and deleted like any
  // other, and the answer of the command tells the session list how it ended.
  bot.command(['start', 'help', ...COMMANDS], async (ctx, next) => {
    const message = ref(ctx)
    if (message) sessions.commandSession(message, ctx.message?.text ?? '')
    await next()
  })
  // A command that takes no text does not pass over one in silence. One that only shows
  // something shows it and says the text was left out; one that changes something does not
  // run, since the text may have narrowed it, as in `/delete only if done`.
  const showing = (ctx: Context, markdown: string) =>
    answer(
      ctx,
      commandText(ctx)
        ? `${markdown}\n\n${t('arguments.ignored', { command: commandName(ctx) })}`
        : markdown,
    )
  bot.command(['stop', 'pin', 'delete'], async (ctx, next) => {
    if (!commandText(ctx)) return next()
    return answer(ctx, t('arguments.refused', { command: commandName(ctx) }))
  })
  bot.command(['start', 'help'], ctx => {
    const menu = commandMenu()
      .map(item => `- /${item.command} — ${item.description}`)
      .join('\n')
    return showing(ctx, `${t('help.intro')}\n\n${menu}`)
  })
  bot.command('sessions', ctx => showing(ctx, sessions.describe(ctx.chat.id)))
  bot.command('stop', async ctx => {
    const message = ref(ctx)
    if (!message) return
    const stopped = await sessions.stop(message)
    await answer(ctx, t(stopped ? 'stop.stopping' : 'stop.idle'))
  })
  bot.command('fork', async ctx => {
    const message = ref(ctx)
    if (message) await sessions.commandFork(message, commandText(ctx))
  })
  bot.command('pin', async ctx => {
    const message = ref(ctx)
    const session = message ? sessions.sessionOf(message) : undefined
    if (!session) return answer(ctx, t('thread.noSession'))
    sessions.setPinned(session.id, session.pinned === 0)
    return answer(ctx, t(session.pinned === 0 ? 'pin.on' : 'pin.off'))
  })
  bot.command('delete', async ctx => {
    const message = ref(ctx)
    const session = message ? sessions.sessionOf(message) : undefined
    if (!session) return answer(ctx, t('thread.noSession'))
    await sessions.remove(session)
    // In a chat without threads there is no topic to disappear, so confirm in words.
    if (session.thread_id === null) await answer(ctx, t('delete.done'))
    return undefined
  })

  // Skills of the assistant are not loaded in the thread of an executor.
  bot.command('cleanup', async ctx => {
    const message = ref(ctx)
    if (!message) return undefined
    const current = sessions.sessionOf(message)
    if (current && current.kind !== 'assistant') {
      return answer(ctx, t('cleanup.notAssistant'))
    }
    await sessions.receive({
      ...message,
      text: withOwnerNote(CLEANUP_REQUEST, commandText(ctx)),
    })
    return undefined
  })
  // One answer: the assistant makes the whole summary by its skill, the gateway's part included.
  bot.command('status', async ctx => {
    const message = ref(ctx)
    if (!message) return undefined
    const current = sessions.sessionOf(message)
    if (current && current.kind !== 'assistant') {
      return answer(ctx, t('status.notAssistant'))
    }
    // What the owner adds, as in `/status mail only`, is for the skill: the quick part the
    // gateway counts is the same either way.
    await sessions.receive({
      ...message,
      text: withOwnerNote(STATUS_REQUEST, commandText(ctx)),
    })
    return undefined
  })

  // Polling handles updates one by one, so a deploy waiting for its confirmation button
  // must not hold the handler: the press of that button is the next update.
  // Keyed by realm and slug: two realms may each have a project of the same name.
  const deploying = new Set<string>()
  const deploy = async (
    target: ChatTarget,
    slug: string,
    origin: string | undefined,
  ) => {
    // A project is deployed from a chat of its realm, by its card and with its tokens.
    const realm = realms.ofAccount(target.chatId)
    const card = realm?.projects.get(slug)
    if (!realm || !card)
      return sessions.answerCommand(target, t('deploy.unknown', { slug }))
    const command = card.deploy
    if (!command)
      return sessions.answerCommand(
        target,
        t('deploy.noCommand', { project: slug }),
      )
    const question = t('deploy.confirm', { project: slug, command })
    const allowed = await sessions.approvals.request(
      target,
      question,
      new AbortController().signal,
    )
    if (!allowed) {
      sessions.noteCommand(target, `${question}\n\n${t('approval.denied')}`)
      return undefined
    }
    const running = `${realm.key}:${slug}`
    if (deploying.has(running))
      return sessions.answerCommand(target, t('deploy.busy', { project: slug }))
    deploying.add(running)
    try {
      let result: DeployResult
      try {
        result = await runTracked(realm.deployer, sessions, card, origin)
      } catch (error) {
        await sessions.answerCommand(
          target,
          t('deploy.refused', {
            project: slug,
            reason: error instanceof Error ? error.message : String(error),
          }),
          { failed: true },
        )
        return undefined
      }
      const headline = !result.finished
        ? t('deploy.running', { project: slug, log: result.logPath })
        : result.code === 0
          ? t('deploy.done', { project: slug })
          : t('deploy.failed', {
              project: slug,
              code: String(result.code ?? '?'),
            })
      // A deploy that outlives the wait goes on without the gateway watching it.
      await sessions.answerCommand(
        target,
        `${headline}${deployOutput(result.output)}`,
        !result.finished
          ? { status: 'waiting', note: headline }
          : { failed: result.code !== 0 },
      )
      return undefined
    } finally {
      deploying.delete(running)
    }
  }
  bot.command('deploy', async ctx => {
    const message = ref(ctx)
    if (!message) return undefined
    const session = sessions.sessionOf(message)
    const slug = commandText(ctx) || session?.project
    if (slug) {
      inBackground(deploy(message, slug, session?.id))
      return undefined
    }
    const candidates = (
      realms.ofAccount(message.chatId)?.projects.list() ?? []
    ).filter(card => card.deploy)
    if (candidates.length === 0) return answer(ctx, t('deploy.none'))
    return sessions.answerCommand(message, t('deploy.choose'), {
      buttons: candidates.map(card => [
        { text: shownTitle(card.title), data: `${DEPLOY_PREFIX}:${card.slug}` },
      ]),
      status: 'question',
      note: t('deploy.choose'),
    })
  })

  bot.on('callback_query:data', async ctx => {
    const [prefix, id, decision] = ctx.callbackQuery.data.split(':')
    if (prefix === DEPLOY_PREFIX && id) {
      await ctx.answerCallbackQuery()
      const origin = ctx.callbackQuery.message
      if (!origin) return
      // The list has done its job; a second press would only ask again.
      await ctx.editMessageReplyMarkup().catch((error: unknown) => {
        log.debug('cannot remove the project buttons', { error })
      })
      const target = {
        chatId: origin.chat.id,
        threadId:
          'message_thread_id' in origin ? origin.message_thread_id : undefined,
      }
      inBackground(deploy(target, id, sessions.sessionOf(target)?.id))
      return
    }
    const text =
      prefix === APPROVAL_PREFIX && id
        ? // In a private chat the account that presses is the chat.
          sessions.approvals.settle(
            id,
            decision === 'y',
            ctx.callbackQuery.from.id,
          )
        : t('approval.toast.gone')
    await ctx.answerCallbackQuery({ text })
  })

  bot.on('stopped_message_generation', async ctx => {
    const stopped = ctx.update.stopped_message_generation
    await sessions.stop({
      chatId: stopped.chat.id,
      threadId: stopped.message_thread_id,
      draftId: stopped.draft_id,
    })
  })

  const reactionEmoji = new ReactionEmoji(bot.api)
  bot.on('message_reaction', async ctx => {
    const update = ctx.messageReaction
    const added = addedReactions(update.old_reaction, update.new_reaction)
    if (added.length === 0) return
    const emoji = await reactionEmoji.resolve(added)
    if (emoji.length === 0) return
    const taken = sessions.react({
      chatId: update.chat.id,
      messageId: update.message_id,
      emoji,
    })
    if (!taken) log.debug('reaction ignored', { emoji })
  })

  const accounts = new ServedAccounts(realms)
  const receiveAll = async (ctx: Context, messages: Message[]) => {
    const [first] = messages
    const realm = first ? realms.ofAccount(first.chat.id) : undefined
    if (!realm) return
    const inbound = await toInbound(ctx, realm.config, messages, accounts)
    if (inbound) await sessions.receive(inbound)
  }
  const albums = new Albums(albumQuietMs, receiveAll)
  bot.on('message', async ctx => {
    const { message } = ctx
    if (!realms.ofAccount(message.chat.id)) return
    const event = threadEvent(message)
    if (event) log.info('thread service message', event)
    // A message of an album waits for the rest of it; any other goes on at once.
    if (message.media_group_id !== undefined) {
      albums.add(ctx, message, message.media_group_id)
      return
    }
    await receiveAll(ctx, [message])
  })
}

/** Configures the bot in Telegram and starts long polling. Resolves when polling stops. */
export async function runBot(bot: Bot): Promise<void> {
  await bot.init()
  await bot.api
    .setMySettings({
      has_topics_enabled: true,
      allows_users_to_create_topics: true,
      has_topic_sidebar: true,
      can_join_groups: false,
    })
    .catch((error: unknown) => {
      log.warn(
        'cannot apply bot settings; enable Threaded Mode in @BotFather by hand',
        { error },
      )
    })
  await bot.api.setMyCommands(commandMenu()).catch((error: unknown) => {
    log.warn('cannot set bot commands', { error })
  })
  log.info('bot started', { username: bot.botInfo.username })
  await bot.start({
    allowed_updates: [
      'message',
      'callback_query',
      'stopped_message_generation',
      'message_reaction',
    ],
  })
}
