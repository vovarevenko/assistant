import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { autoRetry } from '@grammyjs/auto-retry'
import { type Api, Bot, type Context } from 'grammy'
import type { Message, ReactionType } from 'grammy/types'

import type { Config } from '../config.ts'
import { type Deployer, runTracked } from '../deploy.ts'
import { logger } from '../log.ts'
import type { Projects } from '../projects.ts'
import { APPROVAL_PREFIX } from '../sessions/approvals.ts'
import type { InboundMessage, Sessions } from '../sessions/service.ts'
import type { Store } from '../store.ts'
import { t } from '../texts.ts'
import type { ChatTarget } from '../transport.ts'
import { describeStranger, senderId } from './access.ts'

const log = logger('bot')

/** The cloud Bot API does not hand out files larger than this. */
const DOWNLOAD_LIMIT = 20 * 1024 * 1024
/** At most one report per unknown sender in this period. */
const STRANGER_QUIET_MS = 10 * 60_000

const COMMANDS = [
  'deploy',
  'cleanup',
  'sessions',
  'new',
  'stop',
  'fork',
  'pin',
  'delete',
  'status',
] as const

/** Callback payload prefix of the project buttons of `/deploy`. */
export const DEPLOY_PREFIX = 'dp'

/**
 * What `/cleanup` hands to the assistant. A text that starts with a slash would reach Claude
 * Code as a command of its own, so the request is put into words.
 */
export const CLEANUP_REQUEST =
  'The owner sent the /cleanup command: clean up the open sessions following the `cleanup` skill.'

/** The command menu. Built on demand: the language of the texts is chosen at startup. */
function commandMenu(): { command: string; description: string }[] {
  return COMMANDS.map(command => ({
    command,
    description: t(`command.${command}`),
  }))
}

export interface BotDeps {
  config: Config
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
  const { config, store } = deps
  const bot = new Bot(config.telegram.token)
  bot.api.config.use(autoRetry())
  const allowed = new Set(config.telegram.allowedUserIds)

  bot.use(async (ctx, next) => {
    const id = senderId(ctx.update)
    // Service messages about the bot's own actions (forum topic created or edited, pinned
    // message) come from the bot itself: not a stranger, and nothing for the handlers.
    if (id !== undefined && id === ctx.me.id) return
    if (id !== undefined && allowed.has(id)) {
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
    mkdirSync(config.paths.inbox, { recursive: true })
    const path = join(
      config.paths.inbox,
      `${stamp(new Date())}-${safeName(name)}`,
    )
    writeFileSync(path, Buffer.from(await response.arrayBuffer()))
    // The executor user reads the inbox through the shared group.
    chmodSync(path, 0o664)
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
 * The author of a forwarded message. A message the owner wrote comes back without the name of
 * the account: what Telegram knows about the owner's accounts stays in the gateway.
 */
function forwardedFrom(
  message: Message,
  ownAccounts: readonly number[],
): string | undefined {
  const origin = message.forward_origin
  if (!origin) return undefined
  switch (origin.type) {
    case 'user':
      return ownAccounts.includes(origin.sender_user.id)
        ? OWN_MESSAGE
        : fullName(origin.sender_user)
    case 'hidden_user':
      // An account that hides the link to itself is told apart by its name alone.
      return message.from && origin.sender_user_name === fullName(message.from)
        ? OWN_MESSAGE
        : origin.sender_user_name
    case 'chat':
      return 'title' in origin.sender_chat ? origin.sender_chat.title : 'a chat'
    case 'channel':
      return 'title' in origin.chat ? origin.chat.title : 'a channel'
    default:
      return undefined
  }
}

/**
 * Turns a Telegram message into the text an agent receives. Nothing about the account that
 * sent it is included: every allowed account is the same owner to the model.
 */
async function toInbound(
  ctx: Context,
  config: Config,
  message: Message,
): Promise<InboundMessage | undefined> {
  const parts: string[] = []
  const origin = forwardedFrom(message, config.telegram.allowedUserIds)
  if (message.forward_origin) {
    parts.push(
      origin ? `[Forwarded message, author: ${origin}]` : '[Forwarded message]',
    )
  }
  const text = message.text ?? message.caption
  if (text) parts.push(text)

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

  if (parts.length === 0) return undefined
  return {
    chatId: message.chat.id,
    threadId: message.message_thread_id,
    messageId: message.message_id,
    text: parts.join('\n\n'),
    replyToMessageId: message.reply_to_message?.message_id,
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

/** The text after a command, as in `/new fix the footer`. */
function commandText(ctx: Context): string {
  return typeof ctx.match === 'string' ? ctx.match.trim() : ''
}

/** What `/deploy` needs besides the sessions. */
export interface DeployDeps {
  projects: Projects
  deployer: Deployer
}

/** Output of a deploy command as a message: fenced, and with no fence of its own inside. */
function deployOutput(output: string): string {
  const text = output.trim().replaceAll('```', "'''")
  return text ? `\n\n\`\`\`\n${text}\n\`\`\`` : ''
}

/** Lets a promise run on its own: a failure goes to the log. */
function inBackground(work: Promise<unknown>): void {
  work.catch((error: unknown) => {
    log.error('deploy failed', { error })
  })
}

/** Attaches commands and message handlers. Handlers return at once: a turn runs in the background. */
export function attachHandlers(
  bot: Bot,
  config: Config,
  sessions: Sessions,
  deploys: DeployDeps,
): void {
  const answer = (ctx: Context, markdown: string) => {
    const message = ctx.message
    if (!message) return Promise.resolve()
    return sessions.send(
      { chatId: message.chat.id, threadId: message.message_thread_id },
      markdown,
    )
  }
  bot.command(['start', 'help'], ctx => {
    const menu = commandMenu()
      .map(item => `- /${item.command} — ${item.description}`)
      .join('\n')
    return answer(ctx, `${t('help.intro')}\n\n${menu}`)
  })
  bot.command('sessions', ctx => answer(ctx, sessions.describe(ctx.chat.id)))
  bot.command('status', ctx => answer(ctx, sessions.status()))
  bot.command('stop', async ctx => {
    const message = ref(ctx)
    if (!message) return
    const stopped = await sessions.stop(message)
    await answer(ctx, t(stopped ? 'stop.stopping' : 'stop.idle'))
  })
  bot.command('new', async ctx => {
    const message = ref(ctx)
    if (message) await sessions.commandNew(message, commandText(ctx))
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

  bot.command('cleanup', async ctx => {
    const message = ref(ctx)
    if (!message) return undefined
    const current = sessions.sessionOf(message)
    if (current && current.kind !== 'assistant') {
      return answer(ctx, t('cleanup.notAssistant'))
    }
    await sessions.receive({ ...message, text: CLEANUP_REQUEST })
    return undefined
  })

  // Polling handles updates one by one, so a deploy waiting for its confirmation button
  // must not hold the handler: the press of that button is the next update.
  const deploying = new Set<string>()
  const deploy = async (
    target: ChatTarget,
    slug: string,
    origin: string | undefined,
  ) => {
    const card = deploys.projects.get(slug)
    if (!card) return sessions.send(target, t('deploy.unknown', { slug }))
    const command = card.deploy
    if (!command)
      return sessions.send(target, t('deploy.noCommand', { project: slug }))
    const allowed = await sessions.approvals.request(
      target,
      t('deploy.confirm', { project: slug, command }),
      new AbortController().signal,
    )
    if (!allowed) return undefined
    if (deploying.has(slug))
      return sessions.send(target, t('deploy.busy', { project: slug }))
    deploying.add(slug)
    try {
      const result = await runTracked(deploys.deployer, sessions, card, origin)
      const headline = !result.finished
        ? t('deploy.running', { project: slug, log: result.logPath })
        : result.code === 0
          ? t('deploy.done', { project: slug })
          : t('deploy.failed', {
              project: slug,
              code: String(result.code ?? '?'),
            })
      await sessions.send(target, `${headline}${deployOutput(result.output)}`)
      return undefined
    } finally {
      deploying.delete(slug)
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
    const candidates = deploys.projects.list().filter(card => card.deploy)
    if (candidates.length === 0) return answer(ctx, t('deploy.none'))
    return sessions.send(message, t('deploy.choose'), {
      buttons: candidates.map(card => [
        { text: card.title, data: `${DEPLOY_PREFIX}:${card.slug}` },
      ]),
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
        ? sessions.approvals.settle(id, decision === 'y')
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

  bot.on('message', async ctx => {
    const inbound = await toInbound(ctx, config, ctx.message)
    if (inbound) await sessions.receive(inbound)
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
