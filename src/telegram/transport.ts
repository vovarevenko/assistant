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

/** Emoji of the icon of an assistant thread, the first one Telegram offers to bots wins. */
const ASSISTANT_ICONS = ['🤖', '🧠', '💡']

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

/**
 * A line with a single em dash. Telegram drops the blank line between a list and the next block,
 * so the heading of that block sticks to the last item; this line separates them instead.
 */
export const BLOCK_GAP = '\u2014'

/**
 * Two trailing spaces: a hard line break. Telegram parses Markdown like GitHub does, where a
 * single newline inside a paragraph is soft and shows as a space; at the end of a block the
 * spaces are dropped, so they are safe wherever the block ends.
 */
export const HARD_BREAK = '  '

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/
const FENCE = /^\s*(?:```|~~~)/
const TABLE_ROW = /^\s*\|/
/** A line that already ends with a hard break, a backslash one included. */
const BROKEN = /(?: {2}|\\)$/

const blank = (line: string | undefined): boolean =>
  line === undefined || line.trim() === ''

/**
 * Prepares Markdown for Telegram so that it shows the lines the text has.
 *
 * - Every newline inside a block becomes a hard line break, so a line never joins the previous one.
 * - After the blank line that ends a list and precedes a block that is not part of it (a heading,
 *   a paragraph, a line of another kind) goes a `BLOCK_GAP` line. The blank line stays, so the
 *   list ends there: the gap and the heading are not taken for a lazy continuation of the last
 *   item, and the next list is numbered from its own start.
 *
 * Code blocks and table rows are left as they are.
 */
export function richMarkdown(markdown: string): string {
  const lines = markdown.split('\n')
  const out: string[] = []
  let fenced = false
  let inList = false
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1]
    if (FENCE.test(line)) {
      fenced = !fenced
      inList = false
      out.push(line)
      continue
    }
    if (fenced) {
      out.push(line)
      continue
    }
    if (blank(line)) {
      out.push(line)
      const ends =
        inList &&
        next !== undefined &&
        !blank(next) &&
        !LIST_ITEM.test(next) &&
        !/^\s/.test(next)
      if (ends) out.push(BLOCK_GAP + HARD_BREAK)
      continue
    }
    if (LIST_ITEM.test(line)) inList = true
    else if (!/^\s/.test(line)) inList = false
    const continues =
      !blank(next) &&
      !FENCE.test(next ?? '') &&
      !TABLE_ROW.test(line) &&
      !BROKEN.test(line)
    out.push(continues ? line + HARD_BREAK : line)
  }
  return out.join('\n')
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
          { markdown: richMarkdown(part) },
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
      { markdown: richMarkdown(markdown) },
      { reply_markup: keyboard(buttons) },
    )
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
    try {
      await this.bot.api.sendRichMessageDraft(
        target.chatId,
        draftId,
        { markdown: richMarkdown(markdown) },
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
