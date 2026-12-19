/** Where a message goes: a chat and, when the chat has threads, one thread of it. */
export interface ChatTarget {
  chatId: number
  threadId?: number | null
}

export interface Button {
  text: string
  /** Callback payload, at most 64 bytes. */
  data: string
}

export interface SendOptions {
  /** Deliver without a notification sound. */
  silent?: boolean
  buttons?: Button[][]
  /** Send the text as it is, without Markdown: text a program wrote, not the model. */
  plain?: boolean
}

/**
 * The chat side of the gateway, as the session logic sees it. Telegram implements it;
 * tests replace it with a recorder.
 */
export interface Transport {
  /**
   * Creates a thread and returns its id, or `undefined` when the chat cannot have threads.
   * A thread of the assistant itself is marked with an icon, to tell it from the threads of executors.
   */
  createThread(
    chatId: number,
    title: string,
    options?: { assistant?: boolean },
  ): Promise<number | undefined>
  /** Marks an existing thread as one of the assistant; false when the platform has no icon for it. */
  markAssistantThread(chatId: number, threadId: number): Promise<boolean>
  renameThread(chatId: number, threadId: number, title: string): Promise<void>
  /** Deletes a thread together with every message in it. */
  deleteThread(chatId: number, threadId: number): Promise<void>
  /** Link that opens the thread, when the platform has one. */
  threadLink(threadId: number): string | undefined
  /**
   * Sends Markdown text, or plain text with `plain`, split into several messages when it is long.
   * Returns the message ids.
   */
  send(
    target: ChatTarget,
    markdown: string,
    options?: SendOptions,
  ): Promise<number[]>
  /** Replaces the text and the buttons of a message sent earlier. */
  edit(
    chatId: number,
    messageId: number,
    markdown: string,
    buttons?: Button[][],
  ): Promise<void>
  /** Shows or updates an ephemeral draft of the answer being generated. */
  draft(target: ChatTarget, draftId: number, markdown: string): Promise<void>
  /** Shows the "typing…" indicator; the platform keeps it for a few seconds only. */
  typing(target: ChatTarget): Promise<void>
  /** Sends a file read beforehand: a path read again later could lead elsewhere by then. */
  sendFile(
    target: ChatTarget,
    file: OutgoingFile,
    caption?: string,
  ): Promise<number>
  /**
   * Sends a PNG or JPEG as a picture, with a caption in the same message. The caption is plain
   * text of at most `CAPTION_LIMIT` characters.
   */
  sendPhoto(
    target: ChatTarget,
    photo: OutgoingFile,
    caption?: string,
  ): Promise<number>
}

/** The most characters a caption of a picture may hold. */
export const CAPTION_LIMIT = 1024

/** A file to send: its name and its bytes. */
export interface OutgoingFile {
  name: string
  bytes: Uint8Array
}
