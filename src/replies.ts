import type { Message } from 'grammy/types'

import { quoteExcerpt } from './reactions.ts'

/** What a message without text is, in a few words, for the model that cannot see it. */
function kindOf(message: object): string {
  const kinds: readonly (readonly [string, string])[] = [
    ['photo', 'a photo'],
    ['live_photo', 'a live photo'],
    ['video', 'a video'],
    ['video_note', 'a video message'],
    ['voice', 'a voice message'],
    ['audio', 'an audio file'],
    ['animation', 'an animation'],
    ['sticker', 'a sticker'],
    ['document', 'a file'],
    ['location', 'a location'],
    ['venue', 'a venue'],
    ['contact', 'a contact'],
    ['poll', 'a poll'],
    ['story', 'a story'],
  ]
  return (
    kinds.find(([key]) => (message as Record<string, unknown>)[key])?.[1] ??
    'a message without text'
  )
}

function named(message: object): string {
  const { document } = message as { document?: { file_name?: string } }
  const name = document?.file_name
  return name ? `${kindOf(message)} "${name}"` : kindOf(message)
}

/** The text of a replied-to message in guillemets, or what kind of message it is. */
function contentOf(message: Message): string {
  const text = message.text ?? message.caption
  if (!text?.trim()) return named(message)
  const body = `«${quoteExcerpt(text)}»`
  return message.text === undefined
    ? `${named(message)} with the caption ${body}`
    : body
}

/**
 * The service message that opens a thread. Telegram makes every message of a thread a reply to
 * it, so it says nothing about what the owner answers.
 */
function opensThread(message: Message, reply: Message): boolean {
  if (reply.forum_topic_created) return true
  return (
    message.is_topic_message === true &&
    message.message_thread_id !== undefined &&
    reply.message_id === message.message_thread_id
  )
}

/** The name of the chat a message from another chat comes from, when Telegram tells it. */
function externalSource(message: Message): string {
  const origin = message.external_reply?.origin
  const chat = origin?.type === 'chat' ? origin.sender_chat : undefined
  if (chat && 'title' in chat && chat.title) return `the chat "${chat.title}"`
  const channel = origin?.type === 'channel' ? origin.chat : undefined
  if (channel && 'title' in channel && channel.title)
    return `the channel "${channel.title}"`
  return 'another chat'
}

/**
 * The line that tells a session what the owner answers, or `undefined` for a message that
 * answers nothing: no reply at all, or the reply every message of a thread carries to the
 * service message that opened it. A part of the message the owner quoted is given instead of
 * the whole message. The name and the account of the author stay out: only whether it was the
 * assistant or the owner.
 */
export function replyContext(message: Message): string | undefined {
  const quote = message.quote?.text.trim() ? message.quote.text : undefined
  const reply = message.reply_to_message
  if (reply && !opensThread(message, reply)) {
    const whose = reply.from?.is_bot
      ? 'your message'
      : 'an earlier message of the owner'
    const place =
      reply.message_thread_id === message.message_thread_id
        ? ''
        : ' in another thread'
    if (quote) {
      return `[Owner replies, quoting a passage of ${whose}${place}: «${quoteExcerpt(quote)}»]`
    }
    return `[Owner replies to ${whose}${place}: ${contentOf(reply)}]`
  }
  const external = message.external_reply
  if (external) {
    const source = externalSource(message)
    if (quote) {
      return `[Owner replies, quoting a passage of a message from ${source}: «${quoteExcerpt(quote)}»]`
    }
    return `[Owner replies to a message from ${source}; its text is not available (${kindOf(external)})]`
  }
  return undefined
}
