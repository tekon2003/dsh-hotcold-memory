// The only legal way for a plugin to shrink the real model request: the session
// surface checkpoint transaction. Mirrors @deepseek-ai/dsh-compaction-basic.
// Everything here is best-effort: if the platform rejects a step, the caller
// disables shrinking and keeps the plugin alive.

import { estimateTokens } from './budget.js'
import { contentText, eventData } from './units.js'

let depsPromise

function pairCounts(events, seq, inclusive) {
  let calls = 0
  let results = 0
  for (const event of events) {
    if (typeof event?.seq !== 'number') continue
    if (event.seq > seq) break
    if (!inclusive && event.seq === seq) break
    if (event.type === 'tool/call') calls += 1
    else if (event.type === 'tool/result') results += 1
  }
  return { calls, results }
}

/**
 * Local fallback for the platform's tool-pairing checks: a cut is safe when the
 * prefix it keeps contains the same number of calls and results. This is
 * deliberately conservative — an unbalanced prefix blocks the cut instead of
 * splitting a tool pair.
 */
export function ownPairingBalanced(session, seq, edge = 'before') {
  const events = session.ownEvents?.() ?? []
  const { calls, results } = pairCounts(events, seq, edge === 'after')
  return calls === results
}

function newMessageId() {
  const random = globalThis.crypto?.randomUUID?.()
  if (typeof random === 'string') return random
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Local fallback for `createUserMessage`. The persisted message must carry a
 * non-empty id: the session loader rejects any message event without one
 * (`lacks an identified message`), and a log with such an event stops loading
 * for good. Never omit it, even when the core module is unavailable.
 */
function fallbackUserMessage(init) {
  const source = init?.source ?? { kind: 'user' }
  const id = init?.id ?? newMessageId()
  return { id, role: 'user', content: init?.content ?? [], source }
}

/** Local fallback for `compactCheckpointSource`: keep the real marker shape. */
function fallbackCheckpointSource(compactionId) {
  return { kind: 'compact-checkpoint', compactionId }
}

/**
 * Lazily resolve core modules. Both are part of the Host, not other plugins, but
 * the plugin must keep shrinking even on a build where either is unavailable:
 * the checkpoint transaction only needs a user message and pairing checks.
 */
export async function loadShrinkDeps() {
  depsPromise ??= (async () => {
    const llm = await import('@deepseek-ai/dsh-llm').catch(() => undefined)
    const compaction = await import('@deepseek-ai/dsh-compaction').catch(() => undefined)
    return {
      createUserMessage: llm?.createUserMessage ?? fallbackUserMessage,
      compactCheckpointSource: compaction?.compactCheckpointSource ?? fallbackCheckpointSource,
      toolPairingBalancedBefore:
        compaction?.toolPairingBalancedBefore ?? ((session, seq) => ownPairingBalanced(session, seq, 'before')),
      toolPairingBalancedAfter:
        compaction?.toolPairingBalancedAfter ?? ((session, seq) => ownPairingBalanced(session, seq, 'after')),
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

  // A DSH session's first surface node is its system prompt, and the v4 format
  // marks that node as a protected head: any compaction whose shadowed span
  // includes it makes the whole log unloadable
  // ("compaction cannot shadow the protected system head"). Start from the
  // first non-system node so the span can only ever cover real turns.
  let startIdx = 0
  while (startIdx < keepFromIdx && nodeType(session, nodes[startIdx]) === 'system/message') startIdx += 1
  if (startIdx >= keepFromIdx) return undefined

  let endIdx = keepFromIdx - 1
  while (endIdx > startIdx && !deps.toolPairingBalancedAfter(session, nodes[endIdx])) endIdx -= 1
  if (endIdx <= startIdx) return undefined

  const start = nodes[startIdx]
  if (!deps.toolPairingBalancedBefore(session, start)) return undefined

  let shadowedTokenCount = 0
  for (let i = startIdx; i < keepFromIdx; i += 1) shadowedTokenCount += nodeTokens(session, nodes[i])

  return {
    start,
    end: nodes[endIdx],
    keepFrom: nodes[keepFromIdx],
    shadowedSeqs: nodes.slice(startIdx, keepFromIdx),
    shadowedTokenCount,
  }
}

export function lastTurn(session) {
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
  const text = `${preamble ?? ''}${summaryText ?? ''}`

  // Validate before touching the log: a rejected checkpoint must not leave an
  // unmatched `compaction/start` behind (that would lock every later attempt).
  // Never even summarize a span that contains the protected system head: the
  // summary would persist while the replacement is rejected, leaving dead
  // compaction events that make the session log unloadable.
  const head = session.surface?.nodes?.[0]
  if (
    head !== undefined &&
    range.shadowedSeqs?.includes(head) &&
    nodeType(session, head) === 'system/message'
  ) {
    throw new Error('range-shadows-protected-head')
  }
  const checkpoint = deps.createUserMessage({
    content: [{ type: 'text', text }],
    source: deps.compactCheckpointSource(id),
  })
  const shadowedTokens = range.shadowedTokenCount
  const checkpointTokens = estimateTokens(contentText(checkpoint.content))
  if (checkpointTokens >= shadowedTokens) {
    throw new Error('checkpoint-not-smaller')
  }

  const startEvent = session.append('compaction/start', { compactionId: id, turn })
  try {
    const summaryEvent = session.append('compaction/summary', {
      compactionId: id,
      summary: [{ type: 'text', text: String(summaryText ?? '').slice(0, 4000) }],
      shadowedRange: { start: range.start, end: range.end },
      shadowedSeqs: range.shadowedSeqs,
      shadowedTokenCount: range.shadowedTokenCount,
      provider: 'dsh-hotcold-memory',
      model: 'memory-snapshot',
    })

    session.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...range.shadowedSeqs],
    })
  } catch (error) {
    try {
      session.append('compaction/end', { compactionId: id, turn })
    } catch {
      // Best effort: releasing the lock must never mask the original failure.
    }
    throw error
  }

  session.append('compaction/end', { compactionId: id, turn })
  return { compactionId: id, shadowedTokenCount: shadowedTokens, checkpointTokens }
}
