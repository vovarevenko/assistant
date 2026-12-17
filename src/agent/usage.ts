import type { Query } from '@anthropic-ai/claude-agent-sdk'

import type { Limits } from '../limits.ts'
import { logger } from '../log.ts'

const log = logger('usage')

/**
 * Asks a running Claude Code process for the subscription usage windows and records them.
 * The request is experimental in the SDK: when it is missing or fails, the last reading stays.
 * A token made by `claude setup-token` lacks the profile scope the request needs, so with it
 * the answer carries no limits; the windows of rate-limit events are then the only source.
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
    if (!usage.rate_limits_available)
      log.debug('usage request has no plan limits for this login')
    limits.recordUsage(usage.rate_limits)
  } catch (error) {
    log.debug('usage request failed', { error })
  }
}
