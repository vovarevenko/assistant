import type { MessageEntity } from 'grammy/types'

/**
 * Markdown of the model turned into the text and entities of a plain Telegram message.
 *
 * A rich message has its Markdown parsed by Telegram, which shows paragraphs with no gap between
 * them, so a blank line of the text was lost. A plain message shows its text as it is: every
 * newline is a line break and every blank line is a blank line. The gateway therefore parses the
 * Markdown itself and keeps the lines of the text exactly; only the markup becomes entities.
 *
 * - `**bold**`, `__bold__`, `*italic*`, `_italic_`, `~~strike~~`, `||spoiler||`, `` `code` ``
 *   and `[text](url)` become entities; a backslash escapes a punctuation character.
 * - A heading becomes a bold line, a quote a blockquote, a code fence a `pre` block.
 * - A bullet item (`-`, `*`, `+`) starts with `•`; a task item with `☐` or `☑`; a numbered item
 *   stays as it is written.
 * - A rule becomes a line of em dashes, and a table a `pre` block with aligned columns.
 */
export interface Formatted {
  text: string
  entities: MessageEntity[]
}

type EntityType = 'bold' | 'italic' | 'strikethrough' | 'spoiler'

/** Paired delimiters, longer ones first: `**` must not be taken for two `*`. */
const PAIRS: [string, EntityType][] = [
  ['**', 'bold'],
  ['__', 'bold'],
  ['~~', 'strikethrough'],
  ['||', 'spoiler'],
  ['*', 'italic'],
  ['_', 'italic'],
]

const PUNCTUATION = /[!-/:-@[-`{-~]/
const WORD = /[\p{L}\p{N}]/u
const SPACE = /\s/
/** Schemes Telegram accepts in a link; a link to anything else is shown as text. */
const LINKABLE = /^(?:https?|tg|mailto|tel):/i

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const BULLET = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

const RULE_TEXT = '—'.repeat(3)

class Builder {
  text = ''
  entities: MessageEntity[] = []

  get offset(): number {
    return this.text.length
  }

  add(text: string): void {
    this.text += text
  }

  /** An entity from `start` to the current end of the text; an empty one is dropped. */
  mark(type: EntityType | 'code' | 'blockquote', start: number): void {
    const length = this.offset - start
    if (length > 0) this.entities.push({ type, offset: start, length })
  }

  link(url: string, start: number): void {
    const length = this.offset - start
    if (length > 0)
      this.entities.push({ type: 'text_link', offset: start, length, url })
  }

  pre(start: number, language: string): void {
    const length = this.offset - start
    if (length <= 0) return
    this.entities.push(
      language
        ? { type: 'pre', offset: start, length, language }
        : { type: 'pre', offset: start, length },
    )
  }
}

/** The index of the bracket that closes the one at `open`, or -1. */
function closing(source: string, open: number, left: string, right: string) {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') index += 1
    else if (char === left) depth += 1
    else if (char === right) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** A link or an image at `start`: its text, its address and where it ends. */
function linkAt(source: string, start: number) {
  const open = source[start] === '!' ? start + 1 : start
  const close = closing(source, open, '[', ']')
  if (close === -1 || source[close + 1] !== '(') return undefined
  const end = closing(source, close + 1, '(', ')')
  if (end === -1) return undefined
  const url = (
    source
      .slice(close + 2, end)
      .trim()
      .split(/\s+/)[0] ?? ''
  ).replace(/^<(.*)>$/, '$1')
  if (!url) return undefined
  return { label: source.slice(open + 1, close), url, end: end + 1 }
}

/** Whether a delimiter at `index` may open a span: text follows, and `_` does not sit in a word. */
function opens(source: string, index: number, delimiter: string): boolean {
  const next = source[index + delimiter.length]
  if (next === undefined || SPACE.test(next)) return false
  if (delimiter.length === 1 && next === delimiter) return false
  if (delimiter.startsWith('_') && WORD.test(source[index - 1] ?? ''))
    return false
  return true
}

/** The index of the delimiter that closes a span opened before `from`, or -1. */
function closes(source: string, from: number, delimiter: string): number {
  let index = source.indexOf(delimiter, from)
  while (index !== -1) {
    const before = source[index - 1] ?? ''
    const after = source[index + delimiter.length] ?? ''
    const single = delimiter.length === 1
    const fits =
      index > from &&
      !SPACE.test(before) &&
      before !== '\\' &&
      !(single && (before === delimiter || after === delimiter)) &&
      !(delimiter.startsWith('_') && WORD.test(after))
    if (fits) return index
    index = source.indexOf(delimiter, index + 1)
  }
  return -1
}

/** Adds one line of inline Markdown to the builder. */
function inline(out: Builder, source: string): void {
  let index = 0
  while (index < source.length) {
    const char = source[index] ?? ''
    const next = source[index + 1] ?? ''
    if (char === '\\' && PUNCTUATION.test(next)) {
      out.add(next)
      index += 2
      continue
    }
    if (char === '`') {
      const fence = /^`+/.exec(source.slice(index))?.[0] ?? '`'
      const end = source.indexOf(fence, index + fence.length)
      if (end !== -1) {
        let code = source.slice(index + fence.length, end)
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim())
          code = code.slice(1, -1)
        const start = out.offset
        out.add(code)
        out.mark('code', start)
        index = end + fence.length
      } else {
        out.add(fence)
        index += fence.length
      }
      continue
    }
    if (char === '[' || (char === '!' && next === '[')) {
      const link = linkAt(source, index)
      if (link) {
        const start = out.offset
        if (link.label) inline(out, link.label)
        else out.add(link.url)
        if (LINKABLE.test(link.url)) out.link(link.url, start)
        else if (link.label) out.add(` (${link.url})`)
        index = link.end
        continue
      }
    }
    if (char === '<') {
      const auto = /^<((?:https?|mailto|tg):[^\s<>]+)>/i.exec(
        source.slice(index),
      )
      if (auto?.[1]) {
        out.add(auto[1])
        index += auto[0].length
        continue
      }
    }
    const pair = PAIRS.find(
      ([delimiter]) =>
        source.startsWith(delimiter, index) && opens(source, index, delimiter),
    )
    if (pair) {
      const [delimiter, type] = pair
      const end = closes(source, index + delimiter.length, delimiter)
      if (end !== -1) {
        const start = out.offset
        inline(out, source.slice(index + delimiter.length, end))
        out.mark(type, start)
        index = end + delimiter.length
        continue
      }
    }
    out.add(char)
    index += 1
  }
}

/** The text of inline Markdown without its markup, for a table cell. */
function plain(source: string): string {
  const out = new Builder()
  inline(out, source)
  return out.text
}

function cells(row: string): string[] {
  const inner = row
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
  return inner.split(/(?<!\\)\|/).map(cell => plain(cell.trim()))
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Width of a cell in characters as a reader counts them, not in UTF-16 units. */
const width = (text: string) => Array.from(GRAPHEMES.segment(text)).length

/** A table as lines of aligned columns, the header underlined. */
function table(rows: string[], rule: string): string[] {
  const right = cells(rule).map(cell => /^[^:]*:$/.test(cell.trim()))
  const grid = rows.map(cells)
  const columns = Math.max(...grid.map(row => row.length))
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(...grid.map(row => width(row[column] ?? ''))),
  )
  const line = (row: string[]) =>
    widths
      .map((size, column) => {
        const cell = row[column] ?? ''
        const fill = ' '.repeat(size - width(cell))
        return right[column] ? fill + cell : cell + fill
      })
      .join('  ')
      .trimEnd()
  const [head, ...body] = grid
  return [
    line(head ?? []),
    widths.map(size => '─'.repeat(size)).join('  '),
    ...body.map(line),
  ]
}

/** Drops the hard line break Markdown writes at the end of a line: the line ends there anyway. */
const unbreak = (line: string) => line.trimEnd().replace(/(?<!\\)\\$/, '')

/** Turns Markdown into the text and entities of a plain message, keeping every line of it. */
export function formatMarkdown(markdown: string): Formatted {
  const lines = markdown.replaceAll(/\r\n?/g, '\n').trimEnd().split('\n')
  while (lines.length > 0 && lines[0]?.trim() === '') lines.shift()
  const out = new Builder()
  let index = 0
  const newline = () => {
    if (index > 0) out.add('\n')
  }
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const fence = FENCE.exec(line)
    if (fence) {
      const [, indent = '', marker = '```', language = ''] = fence
      const code: string[] = []
      let end = index + 1
      const close = new RegExp(
        `^\\s*${marker[0] ?? '`'}{${String(marker.length)},}\\s*$`,
      )
      while (end < lines.length && !close.test(lines[end] ?? '')) {
        const text = lines[end] ?? ''
        code.push(text.startsWith(indent) ? text.slice(indent.length) : text)
        end += 1
      }
      newline()
      const start = out.offset
      out.add(code.join('\n'))
      out.pre(start, language)
      index = end + 1
      continue
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? '')) {
      const rule = lines[index + 1] ?? ''
      const rows = [line]
      let end = index + 2
      while (end < lines.length && TABLE_ROW.test(lines[end] ?? '')) {
        rows.push(lines[end] ?? '')
        end += 1
      }
      newline()
      const start = out.offset
      out.add(table(rows, rule).join('\n'))
      out.pre(start, '')
      index = end
      continue
    }
    if (QUOTE.test(line)) {
      newline()
      const start = out.offset
      let end = index
      while (end < lines.length) {
        const quoted = QUOTE.exec(lines[end] ?? '')
        if (!quoted) break
        if (end > index) out.add('\n')
        inline(out, unbreak(quoted[1] ?? ''))
        end += 1
      }
      out.mark('blockquote', start)
      index = end
      continue
    }
    newline()
    const heading = HEADING.exec(line)
    const bullet = BULLET.exec(line)
    if (heading) {
      const start = out.offset
      inline(out, heading[1] ?? '')
      out.mark('bold', start)
    } else if (RULE.test(line)) {
      out.add(RULE_TEXT)
    } else if (bullet) {
      const [, indent = '', box, rest = ''] = bullet
      const marker = box === undefined ? '•' : box === ' ' ? '☐' : '☑'
      out.add(`${indent}${marker} `)
      inline(out, unbreak(rest))
    } else {
      inline(out, unbreak(line))
    }
    index += 1
  }
  return { text: out.text, entities: out.entities }
}

/** The part of a formatted text from `start` to `end`, its entities cut to fit. */
export function sliceFormatted(
  formatted: Formatted,
  start: number,
  end: number,
): Formatted {
  const text = formatted.text.slice(start, end).trimEnd()
  const stop = start + text.length
  const entities = formatted.entities.flatMap(entity => {
    const from = Math.max(entity.offset, start)
    const to = Math.min(entity.offset + entity.length, stop)
    return to > from
      ? [{ ...entity, offset: from - start, length: to - from }]
      : []
  })
  return { text, entities }
}

/** Splits a formatted text at paragraph or line boundaries so that no part exceeds `limit`. */
export function splitFormatted(
  formatted: Formatted,
  limit: number,
): Formatted[] {
  const parts: Formatted[] = []
  const { text } = formatted
  let start = 0
  while (text.length - start > limit) {
    const window = text.slice(start, start + limit)
    const paragraph = window.lastIndexOf('\n\n')
    const line = window.lastIndexOf('\n')
    const cut =
      paragraph > limit / 2 ? paragraph : line > limit / 2 ? line : limit
    parts.push(sliceFormatted(formatted, start, start + cut))
    start += cut
    while (start < text.length && /\s/.test(text[start] ?? '')) start += 1
  }
  const rest = sliceFormatted(formatted, start, text.length)
  if (rest.text) parts.push(rest)
  return parts
}
