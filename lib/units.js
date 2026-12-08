// Message/event projection helpers. Pure functions over committed session events.

/** Session events may carry their payload under `data`; tolerate both shapes. */
export function eventData(event) {
  if (!event || typeof event !== 'object') return event
  return 'data' in event && event.data !== undefined ? event.data : event
}

/** Flatten a message's content blocks into plain conversational text. */
export function contentText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (block.type === 'image') {
      parts.push('[图片]')
      continue
    }
    if (block.type === 'file') {
      parts.push(`[文件${block.name ? `: ${block.name}` : ''}]`)
    }
  }
  return parts.join('\n').trim()
}

export function messageText(message) {
  if (!message) return ''
  return contentText(message.content)
}

export function messageSourceKind(message) {
  const source = message?.source
  if (!source) return undefined
  if (typeof source === 'string') return source
  return source.kind
}

export function isUserAuthored(message) {
  return message?.role === 'user' && messageSourceKind(message) === 'user'
}

function collectToolNames(content, into) {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block?.type === 'tool-call' && block.name) into.add(block.name)
  }
}

/**
 * Group the committed event log into interaction units:
 * one authored user message plus the assistant/tool traffic it produced.
 * Only these units are archived and only user-authored text counts for heat.
 */
export function collectTurnUnits(events) {
  const units = []
  let current = null
  let turn = 0

  const close = () => {
    if (current && (current.userText || current.assistantText)) units.push(current)
    current = null
  }

  for (const event of events ?? []) {
    const data = eventData(event)
    const type = event?.type
    if (type === 'turn/start') {
      turn = data?.turn ?? turn
      continue
    }
    if (type === 'user/message') {
      const message = data
      if (!isUserAuthored(message)) continue
      close()
      current = {
        turn: turn ?? 0,
        userSeq: event.seq,
        userText: messageText(message),
        assistantText: '',
        toolNames: new Set(),
        lastSeq: event.seq,
      }
      continue
    }
    if (!current) continue
    if (type === 'assistant/message') {
      const message = data?.message ?? data
      const text = messageText(message)
      if (text) current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text
      collectToolNames(message?.content, current.toolNames)
      current.lastSeq = event.seq
      continue
    }
    if (type === 'tool/result') {
      const message = data?.message ?? data
      collectToolNames(message?.content, current.toolNames)
      current.lastSeq = event.seq
    }
  }
  close()
  return units.map((unit) => ({ ...unit, toolNames: [...unit.toolNames] }))
}

/**
 * Synthetic "user" messages: injected memory blocks, persona/time preambles, and
 * compaction preambles all arrive with source.kind === 'user', so the source kind
 * alone cannot tell them from real user speech. They must never be archived: doing
 * so feeds the plugin's own output back into its extractor (the "还没完：- 还没完" loop).
 */
const SYNTHETIC_MARKERS = [
  '关于我们的记忆',
  '这些记忆只作背景参考',
  '下面是仍然记得的内容，属于真实发生过的事',
  '【当前时间】',
  '【当前角色】',
  '【身份底座】',
  '【人格核心】',
  '（更早的对话已归档为长期记忆',
  '(更早的对话已归档为长期记忆',
  '（已收尾，不必再补话',
  '[Compressed conversation section]',
  '<compacted-summary>',
  'This is a summary of the conversation',
]

export function isSyntheticUserText(text) {
  if (typeof text !== 'string' || !text.trim()) return false
  return SYNTHETIC_MARKERS.some((marker) => text.includes(marker))
}

/**
 * Which channel a host session came from. QQ sessions are created by the
 * onebot bridge with a channel prefix in their id ("onebot-group-…" or
 * "onebot-…"), everything else is the web/CLI side. Used to decide capture
 * (which talk should reach long-term memory) and injection (where a hot
 * snapshot is actually worth its tokens).
 */
export function sessionSourceKind(sessionId) {
  const id = String(sessionId ?? '')
  if (id.startsWith('onebot-group')) return 'qq-group'
  if (id.startsWith('onebot')) return 'qq-private'
  return 'web'
}
