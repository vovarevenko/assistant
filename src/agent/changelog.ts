import { query } from '@anthropic-ai/claude-agent-sdk'

import {
  changelogItems,
  type ChangelogWriter,
  type Commit,
} from '../announce.ts'
import type { Config } from '../config.ts'
import type { Limits } from '../limits.ts'
import { logger } from '../log.ts'
import { baseEnvironment } from './options.ts'
import { changelogPrompt } from './prompt.ts'

const log = logger('changelog')

/** A cheap model: the changelog is a short text written once per update. */
const MODEL = 'sonnet'
const TIMEOUT_MS = 3 * 60_000
/** What a commit body adds at most: the subject says most of it. */
const BODY_CHARS = 1_500
const FILES_SHOWN = 15
/** The whole request at most, so that a long range cannot make it fail. */
const REQUEST_CHARS = 60_000

/** The commits as the model reads them. */
export function describeCommits(commits: readonly Commit[]): string {
  const blocks = commits.map(commit => {
    const body =
      commit.body.length > BODY_CHARS
        ? `${commit.body.slice(0, BODY_CHARS)}…`
        : commit.body
    const files =
      commit.files.length > FILES_SHOWN
        ? [
            ...commit.files.slice(0, FILES_SHOWN),
            `… ${String(commit.files.length - FILES_SHOWN)} more`,
          ]
        : commit.files
    return [
      `## ${commit.subject}`,
      ...(body ? [body] : []),
      ...(files.length > 0 ? [`Files: ${files.join(', ')}`] : []),
    ].join('\n\n')
  })
  const text = `The commits of the update, newest first:\n\n${blocks.join('\n\n')}`
  return text.length > REQUEST_CHARS
    ? `${text.slice(0, REQUEST_CHARS)}\n\n…`
    : text
}

/**
 * Writes the changelog of an update with one request to a cheap model: no tools, nothing kept
 * on disk. Undefined when the request fails or takes too long; the notice then lists the
 * commit subjects.
 */
export function changelogWriter(
  config: Config,
  limits?: Limits,
): ChangelogWriter {
  return async commits => {
    const abortController = new AbortController()
    const timer = setTimeout(() => {
      abortController.abort()
    }, TIMEOUT_MS)
    try {
      const stream = query({
        prompt: describeCommits(commits),
        options: {
          cwd: config.paths.data,
          model: MODEL,
          maxTurns: 1,
          tools: [],
          settingSources: [],
          persistSession: false,
          systemPrompt: changelogPrompt(config),
          abortController,
          env: {
            ...baseEnvironment(config),
            CLAUDE_CONFIG_DIR: config.paths.assistantConfig,
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          },
          ...(config.claude.executable
            ? { pathToClaudeCodeExecutable: config.claude.executable }
            : {}),
        },
      })
      for await (const message of stream) {
        if (message.type === 'rate_limit_event')
          limits?.recordEvent(message.rate_limit_info)
        if (message.type !== 'result') continue
        if (message.subtype === 'success' && !message.is_error)
          return changelogItems(message.result)
        log.warn('the model did not write the changelog', {
          subtype: message.subtype,
        })
        return undefined
      }
      return undefined
    } catch (error) {
      log.warn('the changelog request failed', { error })
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }
}
