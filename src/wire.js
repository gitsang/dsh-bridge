/**
 * Wire projection for browser-facing transcripts.
 *
 * A durable session read keeps everything the engines recorded; the browser
 * needs far less to paint the same transcript. This module owns that boundary
 * for every engine:
 *
 * - `thinkingSignature` is an opaque provider round-trip blob the browser
 *   never renders. It dominated long-session payloads (and barely compresses),
 *   so it never travels.
 * - The `tools` summary array duplicates the `toolCall` blocks already inside
 *   `messages`; the transcript folds results by `toolCallId`, not by this
 *   array, so it is dropped from session responses.
 * - Tool results are clipped to a bounded head/tail window. The full text is
 *   one request away (`GET /api/bridge/tool-result`) and the browser fetches it
 *   only when the user expands that tool row.
 *
 * The projection must stay lossless for everything the transcript renders:
 * text, thinking text, tool names/arguments, error flags, and message order.
 */

/** Tool outputs above this many characters travel clipped. */
export const TOOL_RESULT_THRESHOLD_CHARS = 4096
/** Characters kept from the head of a clipped tool output. */
export const TOOL_RESULT_HEAD_CHARS = 3072
/** Characters kept from the tail of a clipped tool output. */
export const TOOL_RESULT_TAIL_CHARS = 1024

/**
 * Clip one long tool output into head + marker + tail. The marker records the
 * exact omitted length so the browser can label the gap honestly.
 */
export function clipToolText(text) {
  if (typeof text !== 'string' || text.length <= TOOL_RESULT_THRESHOLD_CHARS) return text
  const omitted = text.length - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS
  return `${text.slice(0, TOOL_RESULT_HEAD_CHARS)}\n\n[… ${omitted} characters omitted — expand to load the full output …]\n\n${text.slice(text.length - TOOL_RESULT_TAIL_CHARS)}`
}

function projectContent(content, clipTools) {
  if (!Array.isArray(content)) return content
  let changed = false
  const projected = content.map((block) => {
    if (block === null || typeof block !== 'object') return block
    if (block.type === 'thinking' && 'thinkingSignature' in block) {
      const { thinkingSignature: _signature, ...rest } = block
      changed = true
      return rest
    }
    if (clipTools && block.type === 'text' && typeof block.text === 'string') {
      const clipped = clipToolText(block.text)
      if (clipped !== block.text) {
        changed = true
        return { ...block, text: clipped }
      }
    }
    return block
  })
  return changed ? projected : content
}

/**
 * Project one durable session for the wire. Returns the same object when
 * nothing needed changing, so cheap reads stay allocation-free.
 */
export function wireSession(session) {
  if (session === null || typeof session !== 'object') return session
  let changed = false
  let messages = session.messages
  if (Array.isArray(messages)) {
    let messagesChanged = false
    const projected = messages.map((message) => {
      if (message === null || typeof message !== 'object') return message
      const clipTools = message.role === 'toolResult' || message.role === 'bashExecution'
      const content = projectContent(message.content, clipTools)
      if (content === message.content) return message
      messagesChanged = true
      return { ...message, content }
    })
    if (messagesChanged) {
      messages = projected
      changed = true
    }
  }
  if ('tools' in session) changed = true
  if (!changed) return session
  const { tools: _tools, ...rest } = session
  return { ...rest, messages }
}