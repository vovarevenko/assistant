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

const log = logger('telegram')

/** A rich message holds 32,768 characters; a plain one 4,096. Both limits are approached with a margin. */
const RICH_LIMIT = 30_000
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

/** The Telegram implementation of the chat transport: rich Markdown messages, drafts and topics. */
export class TelegramTransport implements Transport {
  private readonly bot: Bot

  constructor(bot: Bot) {
    this.bot = bot
  }

  async createThread(
    chatId: number,
    title: string,
  ): Promise<number | undefined> {
    try {
      const topic = await this.bot.api.createForumTopic(
        chatId,
        title.slice(0, 128) || t('session.untitled'),
      )
      return topic.message_thread_id
    } catch (error) {
      // Topics are off for the bot, or this client cannot have them: the chat works without threads.
      log.warn('cannot create a thread', { error })
      return undefined
    }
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
    const parts = splitText(markdown, RICH_LIMIT)
    for (const [index, part] of parts.entries()) {
      const other = {
        ...thread(target),
        disable_notification: options.silent,
        // Buttons belong to the last part: that is where the reader ends up.
        reply_markup:
          index === parts.length - 1 ? keyboard(options.buttons) : undefined,
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- the parts must arrive in order
        const message = await this.bot.api.sendRichMessage(
          target.chatId,
          { markdown: part },
          other,
        )
        ids.push(message.message_id)
      } catch (error) {
        // Markdown that Telegram cannot parse is still worth delivering as plain text.
        log.warn('rich message rejected, sending plain text', { error })
        for (const plain of splitText(part, PLAIN_LIMIT)) {
          // oxlint-disable-next-line no-await-in-loop -- the parts must arrive in order
          const message = await this.bot.api.sendMessage(
            target.chatId,
            plain,
            other,
          )
          ids.push(message.message_id)
        }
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
    await this.bot.api.editMessageText(
      chatId,
      messageId,
      { markdown },
      { reply_markup: keyboard(buttons) },
    )
  }

  async draft(
    target: ChatTarget,
    draftId: number,
    markdown: string,
  ): Promise<void> {
    const other = { ...thread(target), can_stop: true }
    if (!markdown) {
      // An empty draft shows the "thinking" placeholder.
      await this.bot.api.sendMessageDraft(target.chatId, draftId, '', other)
      return
    }
    try {
      await this.bot.api.sendRichMessageDraft(
        target.chatId,
        draftId,
        { markdown },
        other,
      )
    } catch {
      // Half-written Markdown (an unclosed code fence) may not parse yet.
      await this.bot.api.sendMessageDraft(
        target.chatId,
        draftId,
        markdown.slice(0, PLAIN_LIMIT),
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
}
