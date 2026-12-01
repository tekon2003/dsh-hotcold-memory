// Heat / lifecycle: how warm a memory is, and when it cools down.
// Deterministic and pure; the caller passes the current turn number.

export function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** Structural salience: entity kinds present + whether the turn carries a stable fact. */
export function salience(entry) {
  const entities = entry.entities ?? {}
  const kinds = ['people', 'places', 'times', 'objects'].filter((kind) => (entities[kind]?.length ?? 0) > 0).length
  const structural = Math.min(1, kinds / 3)
  return clamp01(0.6 * structural + (entry.factBearing ? 0.4 : 0))
}

/**
 * heat = 0.45 * mention frequency + 0.35 * recency decay + 0.20 * salience.
 * Mention frequency and recency both use effective user mentions only.
 */
export function computeHeat(entry, turn, lifecycle = {}) {
  const norm = lifecycle.mentionNorm ?? 8
  const f = Math.min(1, Math.log1p(Math.max(1, entry.mentions ?? 1)) / Math.log1p(norm))
  const reference = entry.lastMentionedTurn ?? entry.turn ?? 0
  const age = Math.max(0, (turn ?? 0) - reference)
  const r = Math.exp(-age / (lifecycle.recencyTurns ?? 24))
  return clamp01(0.45 * f + 0.35 * r + 0.2 * salience(entry))
}

/** detail → summary → cold, monotonic in age. */
export function levelOf(entry, turn, lifecycle = {}) {
  if (entry.pinned) return 'detail'
  const age = (turn ?? 0) - (entry.turn ?? 0)
  if (age >= (lifecycle.coldTurns ?? 30)) return 'cold'
  if (age >= (lifecycle.summarizeTurns ?? 8)) return 'summary'
  if ((entry.heat ?? 0) < (lifecycle.coldHeat ?? 0.2)) return 'summary'
  return 'detail'
}

/**
 * Recompute heat/level on a mutable entry. Detail text is dropped once the entry
 * leaves the detail level, mirroring 细节 → 摘要 → 冷库 ("cold storage").
 */
export function refreshEntry(entry, turn, lifecycle = {}) {
  entry.heat = computeHeat(entry, turn, lifecycle)
  entry.level = levelOf(entry, turn, lifecycle)
  if (entry.level !== 'detail') {
    entry.detail = undefined
  }
  return entry
}

/** Order for the active block: relevance heat first, then whatever was mentioned later. */
export function compareHot(a, b) {
  const heatDiff = (b.heat ?? 0) - (a.heat ?? 0)
  if (Math.abs(heatDiff) > 1e-9) return heatDiff
  const mentionDiff = (b.lastMentionedTurn ?? b.turn ?? 0) - (a.lastMentionedTurn ?? a.turn ?? 0)
  if (mentionDiff !== 0) return mentionDiff
  return (b.turn ?? 0) - (a.turn ?? 0)
}
