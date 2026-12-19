import { type Bot, InputFile } from 'grammy'

import { logger } from '../log.ts'
import { t } from '../texts.ts'
import type {
  Button,
  ChatTarget,
  OutgoingFile,
  SendOptions,
  Transport,
} from '../transport.ts'
import { formatMarkdown, splitFormatted } from './markdown.ts'

const log = logger('telegram')

/** Emoji of the icon of an assistant thread, the first one Telegram offers to bots wins. */
const ASSISTANT_ICONS = ['🤖', '🧠', '💡']

/** A plain message holds 4,096 characters; the limit is approached with a margin. */
const PLAIN_LIMIT = 4_000

/** Splits text at paragraph or line boundaries so that no part exceeds `limit`. */
export function splitText(text: string, limit: number): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    const paragraph = window.lastIndexOf('\n\n')
    const line = window.lastIndexOf('\n')
    const cut =
      paragraph > limit / 2 ? paragraph : line > limit / 2 ? line : limit
    parts.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest) parts.push(rest)
  return parts
}

/**
 * Links in an answer are references, not news: a preview of the first one would push the text
 * aside, and a summary links to threads of the chat itself.
 */
const NO_PREVIEW = { link_preview_options: { is_disabled: true } }

function keyboard(buttons: Button[][] | undefined) {
  if (!buttons) return undefined
  return {
    inline_keyboard: buttons.map(row =>
      row.map(button => ({ text: button.text, callback_data: button.data })),
    ),
  }
}

function thread(target: ChatTarget): { message_thread_id?: number } {
  return target.threadId ? { message_thread_id: target.threadId } : {}
}

/**
 * The Telegram implementation of the chat transport: messages formatted from Markdown by the
 * gateway, drafts and topics.
 */
export class TelegramTransport implements Transport {
  private readonly bot: Bot
  private icon: Promise<string | undefined> | undefined

  constructor(bot: Bot) {
    this.bot = bot
  }

  /** The custom emoji id of the assistant icon, asked of Telegram once; undefined when there is none. */
  private assistantIcon(): Promise<string | undefined> {
    this.icon ??= this.bot.api
      .getForumTopicIconStickers()
      .then(stickers => {
        for (const emoji of ASSISTANT_ICONS) {
          const found = stickers.find(sticker => sticker.emoji === emoji)
          if (found?.custom_emoji_id) {
            log.info('thread icon chosen', {
              emoji,
              iconId: found.custom_emoji_id,
              offered: stickers.length,
            })
            return found.custom_emoji_id
          }
        }
        log.warn('no suitable thread icon among those Telegram offers', {
          offered: stickers.map(sticker => sticker.emoji),
        })
        return undefined
      })
      .catch((error: unknown) => {
        // A failed lookup is not remembered: the next thread asks again.
        this.icon = undefined
        log.warn('cannot get the thread icons', { error })
        return undefined
      })
    return this.icon
  }

  async createThread(
    chatId: number,
    title: string,
    options: { assistant?: boolean } = {},
  ): Promise<number | undefined> {
    const name = title.slice(0, 128) || t('session.untitled')
    const icon = options.assistant ? await this.assistantIcon() : undefined
    try {
      if (icon) {
        try {
          const topic = await this.bot.api.createForumTopic(chatId, name, {
            icon_custom_emoji_id: icon,
          })
          log.info('thread created with the assistant icon', {
            chatId,
            threadId: topic.message_thread_id,
            iconId: icon,
          })
          return topic.message_thread_id
        } catch (error) {
          // An icon Telegram refuses must not cost the thread.
          log.warn('cannot create a thread with an icon', { error })
        }
      }
      const topic = await this.bot.api.createForumTopic(chatId, name)
      return topic.message_thread_id
    } catch (error) {
      // Topics are off for the bot, or this client cannot have them: the chat works without threads.
      log.warn('cannot create a thread', { error })
      return undefined
    }
  }

  async markAssistantThread(
    chatId: number,
    threadId: number,
  ): Promise<boolean> {
    const icon = await this.assistantIcon()
    if (!icon) {
      log.info('thread not marked: no icon', { chatId, threadId })
      return false
    }
    try {
      // Without `name` the title stays as it is.
      await this.bot.api.editForumTopic(chatId, threadId, {
        icon_custom_emoji_id: icon,
      })
      log.info('thread marked with the assistant icon', {
        chatId,
        threadId,
        iconId: icon,
      })
    } catch (error) {
      // The icon is already there, or the thread is gone: this thread stays as it is.
      log.warn('cannot mark a thread', {
        chatId,
        threadId,
        iconId: icon,
        error,
      })
    }
    return true
  }

  async renameThread(
    chatId: number,
    threadId: number,
    title: string,
  ): Promise<void> {
    await this.bot.api.editForumTopic(chatId, threadId, {
      name: title.slice(0, 128),
    })
  }

  async deleteThread(chatId: number, threadId: number): Promise<void> {
    await this.bot.api.deleteForumTopic(chatId, threadId)
  }

  threadLink(threadId: number): string | undefined {
    const username = this.bot.isInited() ? this.bot.botInfo.username : undefined
    return username ? `https://t.me/${username}/${String(threadId)}` : undefined
  }

  async send(
    target: ChatTarget,
    markdown: string,
    options: SendOptions = {},
  ): Promise<number[]> {
    if (options.plain) return this.sendPlain(target, markdown, options)
    const ids: number[] = []
    const parts = splitFormatted(formatMarkdown(markdown), PLAIN_LIMIT)
    for (const [index, part] of parts.entries()) {
      const other = {
        ...thread(target),
        ...NO_PREVIEW,
        disable_notification: options.silent,
        // Buttons belong to the last part: that is where the reader ends up.
        reply_markup:
          index === parts.length - 1 ? keyboard(options.buttons) : undefined,
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- the parts must arrive in order
        const message = await this.bot.api.sendMessage(
          target.chatId,
          part.text,
          { ...other, entities: part.entities },
        )
        ids.push(message.message_id)
      } catch (error) {
        // Entities Telegram refuses (a link it finds wrong) must not cost the text itself.
        log.warn('formatted message rejected, sending plain text', { error })
        // oxlint-disable-next-line no-await-in-loop -- the parts must arrive in order
        const message = await this.bot.api.sendMessage(
          target.chatId,
          part.text,
          other,
        )
        ids.push(message.message_id)
      }
    }
    return ids
  }

  /** Sends text as it is, in plain messages: no Markdown is parsed, no character is lost. */
  private async sendPlain(
    target: ChatTarget,
    text: string,
    options: SendOptions,
  ): Promise<number[]> {
    const ids: number[] = []
    const parts = splitText(text, PLAIN_LIMIT)
    for (const [index, part] of parts.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the parts must arrive in order
      const message = await this.bot.api.sendMessage(target.chatId, part, {
        ...thread(target),
        disable_notification: options.silent,
        reply_markup:
          index === parts.length - 1 ? keyboard(options.buttons) : undefined,
      })
      ids.push(message.message_id)
    }
    return ids
  }

  async edit(
    chatId: number,
    messageId: number,
    markdown: string,
    buttons?: Button[][],
  ): Promise<void> {
    const { text, entities } = formatMarkdown(markdown)
    await this.bot.api.editMessageText(chatId, messageId, text, {
      ...NO_PREVIEW,
      entities,
      reply_markup: keyboard(buttons),
    })
  }

  async typing(target: ChatTarget): Promise<void> {
    await this.bot.api.sendChatAction(target.chatId, 'typing', thread(target))
  }

  async draft(
    target: ChatTarget,
    draftId: number,
    markdown: string,
  ): Promise<void> {
    const other = { ...thread(target), can_stop: true }
    if (!markdown) return
    const [part] = splitFormatted(formatMarkdown(markdown), PLAIN_LIMIT)
    if (!part) return
    try {
      await this.bot.api.sendMessageDraft(target.chatId, draftId, part.text, {
        ...other,
        entities: part.entities,
      })
    } catch {
      // A half-written answer may hold entities Telegram refuses; the bare text still shows.
      await this.bot.api.sendMessageDraft(
        target.chatId,
        draftId,
        part.text,
        other,
      )
    }
  }

  async sendFile(
    target: ChatTarget,
    file: OutgoingFile,
    caption?: string,
  ): Promise<number> {
    const message = await this.bot.api.sendDocument(
      target.chatId,
      new InputFile(file.bytes, file.name),
      { ...thread(target), caption },
    )
    return message.message_id
  }

  async sendPhoto(
    target: ChatTarget,
    photo: OutgoingFile,
    caption?: string,
  ): Promise<number> {
    const message = await this.bot.api.sendPhoto(
      target.chatId,
      new InputFile(photo.bytes, photo.name),
      { ...thread(target), caption },
    )
    return message.message_id
  }
}
