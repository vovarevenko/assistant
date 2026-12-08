/**
 * Reactions of the owner to messages of the bot: a short answer without typing.
 * This table is the single place that says what each emoji means and whether it wakes the
 * session. Emoji outside the table are ignored.
 */

export interface ReactionMeaning {
  /** What the owner says with the emoji, as the model reads it. */
  meaning: string
  /** False: no turn is started; the reaction joins the next input of the session as a note. */
  wake: boolean
}

export const REACTIONS: ReadonlyMap<string, ReactionMeaning> = new Map([
  ['👌', { meaning: 'ok — yes, agreed, go on', wake: true }],
  ['👍', { meaning: 'yes — agreed, go on', wake: true }],
  ['🫡', { meaning: 'agreed — yes, go on', wake: true }],
  ['😐', { meaning: 'fine, acceptable — yes, go on', wake: true }],
  ['👎', { meaning: 'no', wake: true }],
  ['🙃', { meaning: 'up to you — decide yourself', wake: true }],
  [
    '🤷',
    {
      meaning: 'I do not know — decide yourself or suggest an option',
      wake: true,
    },
  ],
  [
    '❓',
    {
      meaning: 'I did not get it / what next? — explain briefly',
      wake: true,
    },
  ],
  ['😘', { meaning: 'thanks', wake: false }],
  ['🤩', { meaning: 'wow, great', wake: false }],
  ['⏳', { meaning: 'wait, I will answer later', wake: false }],
])

/** Spellings of the same reaction that Telegram or an emoji pack may use. */
const ALIASES: ReadonlyMap<string, string> = new Map([
  ['❔', '❓'],
  ['?', '❓'],
  ['⌛', '⏳'],
])

/**
 * The emoji as the table spells it: without variation selectors, skin tones and the
 * gender of a person, so that 🤷‍♂️ and 👍🏽 count as 🤷 and 👍.
 */
export function baseEmoji(emoji: string): string {
  const plain = emoji
    .replace(/[︎️]/gu, '')
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')
    .replace(/‍[♀♂]$/u, '')
    .trim()
  return ALIASES.get(plain) ?? plain
}

const QUOTE_HEAD = 300
const QUOTE_TAIL = 700

/** The part of a message worth quoting back: the beginning and the end, where questions usually are. */
export function quoteExcerpt(text: string): string {
  const clean = text.trim()
  if (clean.length <= QUOTE_HEAD + QUOTE_TAIL) return clean
  return `${clean.slice(0, QUOTE_HEAD)} […] ${clean.slice(-QUOTE_TAIL)}`
}

function quoted(text: string | null): string {
  if (!text) {
    return 'one of your earlier messages in this thread (its text is not kept by the gateway)'
  }
  const lines = quoteExcerpt(text)
    .split('\n')
    .map(line => `> ${line}`)
  return `your message:\n${lines.join('\n')}`
}

export interface ReactionInput {
  text: string
  wake: boolean
}

/**
 * The input a session gets for reactions just set on one of its messages, or `undefined`
 * when none of them is in the table.
 */
export function reactionInput(
  emoji: readonly string[],
  messageText: string | null,
): ReactionInput | undefined {
  const known = emoji.flatMap(raw => {
    const base = baseEmoji(raw)
    const entry = REACTIONS.get(base)
    return entry ? [{ base, ...entry }] : []
  })
  if (known.length === 0) return undefined
  const wake = known.some(item => item.wake)
  const said = known.map(item => `${item.base} "${item.meaning}"`).join(', ')
  const header = wake
    ? `[Owner's reaction instead of a text reply: ${said}]`
    : `[Owner's reaction, no reply expected: ${said}]`
  return { text: `${header}\nSet on ${quoted(messageText)}`, wake }
}
