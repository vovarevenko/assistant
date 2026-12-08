import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import reference from '../texts/ru.json' with { type: 'json' }
import { ConfigError } from './config.ts'

/**
 * Texts the gateway itself shows to the owner: replies in Telegram, activities in Linear.
 * They live in `texts/<language>.json`, outside the code, so the owner edits wording
 * without touching logic. Everything the code says to a model, to the log or to the
 * administrator is English and stays in the code.
 */

export type TextKey = keyof typeof reference

let active: Record<string, string> = reference

/** Switches the owner-facing texts to `texts/<language>.json`. Keys it lacks keep the reference wording. */
export function selectLanguage(rootDir: string, language: string): void {
  const file = join(rootDir, 'texts', `${language}.json`)
  if (!existsSync(file)) {
    throw new ConfigError(
      `ASSISTANT_LANGUAGE: no texts for "${language}", expected ${file}`,
    )
  }
  const catalog = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    string
  >
  active = { ...reference, ...catalog }
}

/** A text for the owner with its `{name}` placeholders filled in. */
export function t(
  key: TextKey,
  values: Record<string, string | number> = {},
): string {
  const template = active[key] ?? reference[key]
  return template.replaceAll(/\{(\w+)\}/g, (placeholder, name: string) =>
    name in values ? String(values[name]) : placeholder,
  )
}
