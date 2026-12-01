// The only legal way for a plugin to shrink the real model request: the session
// surface checkpoint transaction. Mirrors @deepseek-ai/dsh-compaction-basic.
// Everything here is best-effort: if the platform rejects a step, the caller
// disables shrinking and keeps the plugin alive.

import { estimateTokens } from './budget.js'
import { contentText, eventData } from './units.js'

let depsPromise

/** Lazily resolve @deepseek-ai/dsh-llm / @deepseek-ai/dsh-compaction. */
export async function loadShrinkDeps() {
  depsPromise ??= (async () => {
    const llm = await import('@deepseek-ai/dsh-llm')
    const compaction = await import('@deepseek-ai/dsh-compaction')
    return {
      createUserMessage: llm.createUserMessage,
      compactCheckpointSource: compaction.compactCheckpointSource,
      toolPairingBalancedBefore: compaction.toolPairingBalancedBefore,
      toolPairingBalancedAfter: compaction.toolPairingBalancedAfter,
    }
  })()
  return depsPromise
}

/** Returns the compactionId of an unmatched `compaction/start`, if any. */
export function openCompactionLock(session) {
  let open = undefined
  for (const event of session.ownEvents?.() ?? []) {
    const data = eventData(event)
    if (event.type === 'compaction/start') open = data?.compactionId ?? 'unknown'
    else if (event.type === 'compaction/end' && open !== undefined) open = undefined
  }
  return open
}

function nodeTokens(session, seq) {
  try {
    const message = session.deriveEventMessage(session.events?.[seq] ?? session.eventAt(seq))
    return estimateTokens(contentText(message?.content))
  } catch {
    return 32
  }
}

/** Total estimated tokens currently visible in the model request surface. */
export function surfaceTokens(session) {
  const nodes = session.surface?.nodes ?? []
  let total = 0
  for (const seq of nodes) total += nodeTokens(session, seq)
  return total
}

function nodeType(session, seq) {
  return session.events?.[seq]?.type ?? session.eventAt?.(seq)?.type
}

/**
 * Choose a replaceable span: from the first surface node up to the last node
 * before the retained tail, always cutting immediately before a user message so
 * a turn's tool call/result pairing is never split.
 */
export function pickShrinkRange(session, { retainTokens = 4000, deps } = {}) {
  const nodes = [...(session.surface?.nodes ?? [])]
  if (nodes.length < 4) return undefined
  if (!deps?.toolPairingBalancedBefore || !deps?.toolPairingBalancedAfter) return undefined

  let keepFromIdx = nodes.length
  let accumulated = 0
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    accumulated += nodeTokens(session, nodes[i])
    if (accumulated >= retainTokens) {
      keepFromIdx = i
      break
    }
  }
  while (keepFromIdx > 0 && nodeType(session, nodes[keepFromIdx]) !== 'user/message') keepFromIdx -= 1
  if (keepFromIdx < 2) return undefined

  let endIdx = keepFromIdx - 1
  while (endIdx > 0 && !deps.toolPairingBalancedAfter(session, nodes[endIdx])) endIdx -= 1
  if (endIdx < 1) return undefined

  const start = nodes[0]
  if (!deps.toolPairingBalancedBefore(session, start)) return undefined

  let shadowedTokenCount = 0
  for (let i = 0; i < keepFromIdx; i += 1) shadowedTokenCount += nodeTokens(session, nodes[i])

  return {
    start,
    end: nodes[endIdx],
    keepFrom: nodes[keepFromIdx],
    shadowedSeqs: nodes.slice(0, keepFromIdx),
    shadowedTokenCount,
  }
}

function lastTurn(session) {
  const events = session.ownEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'turn/start') {
      const data = eventData(events[i])
      if (typeof data?.turn === 'number') return data.turn
    }
  }
  return 0
}

/**
 * Append the checkpoint transaction. `summaryText` becomes the framed user
 * message that replaces the shadowed span in the model request.
 */
export async function runCheckpoint({ session, deps, range, summaryText, compactionId, preamble }) {
  const turn = lastTurn(session)
  const id = compactionId ?? `hotcold-${Date.now().toString(36)}`
  const startEvent = session.append('compaction/start', { compactionId: id, turn })

  const summaryBlocks = [{ type: 'text', text: String(summaryText ?? '').slice(0, 4000) }]
  const summaryEvent = session.append('compaction/summary', {
    compactionId: id,
    summary: summaryBlocks,
    shadowedRange: { start: range.start, end: range.end },
    shadowedSeqs: range.shadowedSeqs,
    shadowedTokenCount: range.shadowedTokenCount,
    provider: 'dsh-hotcold-memory',
    model: 'memory-snapshot',
  })

  const checkpoint = deps.createUserMessage({
    content: [{ type: 'text', text: `${preamble ?? ''}${summaryText ?? ''}` }],
    source: deps.compactCheckpointSource(id),
  })

  const shadowedTokens = range.shadowedTokenCount
  const checkpointTokens = estimateTokens(contentText(checkpoint.content))
  if (checkpointTokens >= shadowedTokens) {
    throw new Error('checkpoint-not-smaller')
  }

  session.append('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...range.shadowedSeqs],
  })
  session.append('compaction/end', { compactionId: id, turn })
  return { compactionId: id, shadowedTokenCount: shadowedTokens, checkpointTokens }
}
