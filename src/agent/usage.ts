import type { Query } from '@anthropic-ai/claude-agent-sdk'

import type { Limits } from '../limits.ts'
import { logger } from '../log.ts'

const log = logger('usage')

/**
 * Asks a running Claude Code process for the subscription usage windows and records them.
 * The request is experimental in the SDK: when it is missing or fails, the last reading stays.
 */
export async function recordUsage(
  stream: Query,
  limits: Limits,
): Promise<void> {
  try {
    const usage =
      await stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      })
    limits.recordUsage(usage.rate_limits)
  } catch (error) {
    log.debug('usage request failed', { error })
  }
}
