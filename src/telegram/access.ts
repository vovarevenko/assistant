import type { Message, Update, User } from 'grammy/types'

import { t } from '../texts.ts'
import { formatZoned } from '../time.ts'

/**
 * Access control: the bot serves only the accounts listed in `TELEGRAM_ALLOWED_USER_IDS`.
 * A message from anyone else is never shown to a model; the primary account gets a report
 * about it, assembled here from the raw update.
 */

/** The Telegram account behind an update. In a private chat the chat id is the user id. */
export function senderId(update: Update): number | undefined {
  return (
    update.message?.from.id ??
    update.edited_message?.from.id ??
    update.callback_query?.from.id ??
    update.message_reaction?.user?.id ??
    update.stopped_message_generation?.chat.id
  )
}

function sender(update: Update): User | undefined {
  return (
    update.message?.from ??
    update.edited_message?.from ??
    update.callback_query?.from ??
    update.message_reaction?.user
  )
}

/** Attachment kinds that are reported by name only. */
const ATTACHMENT_KINDS = [
  'photo',
  'voice',
  'video',
  'video_note',
  'audio',
  'sticker',
] as const

function describeContent(message: Message): string {
  const parts: string[] = []
  if (message.forward_origin) {
    parts.push(`[forwarded: ${message.forward_origin.type}]`)
  }
  if (message.text) parts.push(message.text)
  if (message.caption) parts.push(message.caption)
  if (message.document) {
    parts.push(`[document: ${message.document.file_name ?? 'unnamed'}]`)
  }
  for (const kind of ATTACHMENT_KINDS) {
    if (message[kind]) parts.push(`[${kind}]`)
  }
  if (message.contact) {
    const { first_name: name, phone_number: phone } = message.contact
    parts.push(`[contact: ${name} ${phone}]`)
  }
  if (message.location) {
    const { latitude, longitude } = message.location
    parts.push(`[location: ${String(latitude)}, ${String(longitude)}]`)
  }
  return parts.join('\n') || '[no text]'
}

const yesNo = (value: boolean | undefined): string => t(value ? 'yes' : 'no')

/**
 * Plain-text report about an update from an account outside the allow list: who wrote
 * and what, with everything Telegram tells about them.
 */
export function describeStranger(
  update: Update,
  suppressed: number,
  timeZone: string,
): string {
  const user = sender(update)
  const message =
    update.message ?? update.edited_message ?? update.callback_query?.message
  const chat =
    message?.chat ??
    update.message_reaction?.chat ??
    update.stopped_message_generation?.chat
  const name = user
    ? [user.first_name, user.last_name].filter(Boolean).join(' ')
    : ''
  const chatTitle =
    chat && 'title' in chat && chat.title ? ` "${chat.title}"` : ''
  const sentAt = message && 'date' in message ? message.date : 0

  const lines = [
    t('stranger.title'),
    '',
    `ID: ${String(user?.id ?? senderId(update) ?? '?')}`,
    name ? t('stranger.name', { name }) : '',
    user?.username ? `Username: @${user.username}` : '',
    user?.language_code
      ? t('stranger.language', { language: user.language_code })
      : '',
    user
      ? t('stranger.flags', {
          bot: yesNo(user.is_bot),
          premium: yesNo(user.is_premium),
        })
      : '',
    chat
      ? t('stranger.chat', {
          chat: `${chat.type} (${String(chat.id)})${chatTitle}`,
        })
      : '',
    sentAt
      ? t('stranger.time', {
          time: formatZoned(sentAt * 1000, timeZone),
          timezone: timeZone,
        })
      : '',
    suppressed > 0 ? t('stranger.suppressed', { count: suppressed }) : '',
    '',
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '')

  if (update.callback_query) {
    lines.push(
      t('stranger.button', { data: update.callback_query.data ?? '—' }),
    )
  } else if (message && sentAt) {
    lines.push(t('stranger.message'), describeContent(message))
  } else {
    lines.push(t('stranger.noMessage'))
  }
  return lines.join('\n')
}
