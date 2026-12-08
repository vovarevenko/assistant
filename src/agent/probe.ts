import { mkdirSync } from 'node:fs'

import {
  type Query,
  query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import type { Config } from '../config.ts'
import type { Limits } from '../limits.ts'
import { baseEnvironment } from './options.ts'
import { recordUsage } from './usage.ts'

export interface ProbeResult {
  ok: boolean
  /** The model's answer, or the reason the request failed. */
  text: string
}

/**
 * The cheapest possible request to Claude Code: one word from the smallest model, no tools,
 * nothing written to disk. It proves that the subscription login works and, as a side
 * effect, yields a fresh reading of the usage windows.
 */
export async function probe(
  config: Config,
  limits?: Limits,
): Promise<ProbeResult> {
  mkdirSync(config.paths.assistantConfig, { recursive: true })
  const answered = Promise.withResolvers<undefined>()
  async function* input(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: 'user',
      message: { role: 'user', content: 'Reply with one word: ok' },
      parent_tool_use_id: null,
    }
    // The stream stays open until the answer arrives, so that the usage request can be sent.
    await answered.promise
  }

  const env = {
    ...baseEnvironment(config),
    CLAUDE_CONFIG_DIR: config.paths.assistantConfig,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  }
  let result: ProbeResult = { ok: false, text: 'Claude Code did not answer' }
  try {
    const stream: Query = query({
      prompt: input(),
      options: {
        cwd: config.paths.data,
        model: 'haiku',
        maxTurns: 1,
        tools: [],
        settingSources: [],
        persistSession: false,
        systemPrompt: 'This is a connectivity check. Reply with one word.',
        env,
        ...(config.claude.executable
          ? { pathToClaudeCodeExecutable: config.claude.executable }
          : {}),
      },
    })
    for await (const message of stream) {
      if (message.type === 'rate_limit_event')
        limits?.recordEvent(message.rate_limit_info)
      if (message.type !== 'result') continue
      result =
        message.subtype === 'success' && !message.is_error
          ? { ok: true, text: message.result.trim() }
          : {
              ok: false,
              text:
                message.subtype === 'success'
                  ? message.result
                  : message.subtype,
            }
      if (limits) await recordUsage(stream, limits)
      answered.resolve(undefined)
    }
  } catch (error) {
    result = {
      ok: false,
      text: error instanceof Error ? error.message : String(error),
    }
  } finally {
    answered.resolve(undefined)
  }
  return result
}
