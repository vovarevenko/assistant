/**
 * Reactions of the owner to messages of the bot: a short answer without typing.
 * This table is the single place that says which emoji answers what. A custom emoji from
 * the owner's pack counts as the ordinary emoji it stands for. Emoji outside the table are
 * ignored.
 */
const MEANINGS: readonly (readonly [string, readonly string[]])[] = [
  ['ok, agreed, go ahead', ['👌', '😐', '🫡']],
  ['yes', ['👍']],
  ['no', ['👎']],
  ['I did not get it — explain in more detail, why?', ['❓']],
  ['up to you — decide yourself', ['🫠', '🙃', '🤷']],
]

export const REACTIONS: ReadonlyMap<string, string> = new Map(
  MEANINGS.flatMap(([meaning, emoji]) =>
    emoji.map(item => [item, meaning] as const),
  ),
)

/** Spellings of the same reaction that Telegram or an emoji pack may use. */
const ALIASES: ReadonlyMap<string, string> = new Map([
  ['❔', '❓'],
  ['?', '❓'],
])

/**
 * The emoji as the table spells it: without variation selectors, skin tones and the
 * gender of a person, so that 🤷‍♂️ and 👍🏽 count as 🤷 and 👍.
 */
export function baseEmoji(emoji: string): string {
  const plain = emoji
    .replace(/[\u{FE0E}\u{FE0F}]/gu, '')
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')
    .replace(/\u{200D}[\u{2640}\u{2642}]$/u, '')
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

/**
 * The input a session gets for reactions just set on one of its messages, or `undefined`
 * when none of them is in the table.
 */
export function reactionInput(
  emoji: readonly string[],
  messageText: string | null,
): string | undefined {
  const said = emoji.flatMap(raw => {
    const base = baseEmoji(raw)
    const meaning = REACTIONS.get(base)
    return meaning ? [`${base} "${meaning}"`] : []
  })
  if (said.length === 0) return undefined
  return `[Owner's reaction instead of a text reply: ${said.join(', ')}]\nSet on ${quoted(messageText)}`
}
