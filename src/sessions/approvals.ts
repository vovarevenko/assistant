import { randomBytes } from 'node:crypto'

import { logger } from '../log.ts'
import { t } from '../texts.ts'
import type { ChatTarget, Transport } from '../transport.ts'

const log = logger('approvals')

interface Pending {
  chatId: number
  messageId: number | undefined
  description: string
  /** The line naming the session that asks, when the request is in the thread of another. */
  from: string
  settle(allowed: boolean): void
}

/** Callback payload prefix of the confirmation buttons. */
export const APPROVAL_PREFIX = 'ap'

const codeBlock = (text: string): string => `\`\`\`\n${text}\n\`\`\``

/**
 * Confirmations of outward or irreversible actions. A request is a chat message with two
 * buttons; the agent's tool call waits until the owner presses one or the turn is stopped.
 * Requests live in memory only: after a restart the waiting turn is gone anyway.
 */
export class Approvals {
  private readonly pending = new Map<string, Pending>()
  private readonly transport: Transport

  constructor(transport: Transport) {
    this.transport = transport
  }

  /**
   * Asks the owner and resolves with the decision. Resolves `false` when the turn is aborted.
   * `from` names the session that asks, when the request goes to the thread of another one.
   */
  async request(
    target: ChatTarget,
    description: string,
    signal: AbortSignal,
    from?: string,
  ): Promise<boolean> {
    const id = randomBytes(6).toString('hex')
    const asker = from ? `\n${t('approval.from', { session: from })}` : ''
    const text = `**${t('approval.title')}**${asker}\n\n${codeBlock(description)}`
    const ids = await this.transport.send(target, text, {
      buttons: [
        [
          { text: t('approval.allow'), data: `${APPROVAL_PREFIX}:${id}:y` },
          { text: t('approval.deny'), data: `${APPROVAL_PREFIX}:${id}:n` },
        ],
      ],
    })
    return new Promise<boolean>(resolve => {
      this.pending.set(id, {
        chatId: target.chatId,
        messageId: ids[0],
        description,
        from: asker,
        settle: resolve,
      })
      signal.addEventListener(
        'abort',
        () => {
          this.finish(id, false, t('approval.cancelled'))
        },
        { once: true },
      )
    })
  }

  /**
   * Applies a button press and returns the text for the button's toast. A request is settled
   * from the chat it was asked in and from nowhere else: a button's payload is whatever the
   * pressing client sends.
   */
  settle(id: string, allowed: boolean, chatId: number): string {
    const note = t(allowed ? 'approval.allowed' : 'approval.denied')
    if (
      this.pending.get(id)?.chatId !== chatId ||
      !this.finish(id, allowed, note)
    )
      return t('approval.toast.gone')
    return t(allowed ? 'approval.toast.allowed' : 'approval.toast.denied')
  }

  private finish(id: string, allowed: boolean, note: string): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    this.pending.delete(id)
    entry.settle(allowed)
    if (entry.messageId !== undefined) {
      this.transport
        .edit(
          entry.chatId,
          entry.messageId,
          `${note}${entry.from}\n\n${codeBlock(entry.description)}`,
        )
        .catch((error: unknown) => {
          log.debug('approval message edit failed', { error })
        })
    }
    return true
  }
}
