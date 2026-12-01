// Budget arithmetic: a cheap token estimate plus a cap-respecting packer.
// Budgets are caps, not targets: unused budget stays empty.

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/u

const DEFAULT_RATIO = { cjk: 1, ascii: 0.28 }

/**
 * Rough token estimate: CJK ≈ 1 token/char, latin/digits ≈ 0.28 token/char.
 * Slightly generous on purpose — the snapshot must never overflow its budget.
 */
export function estimateTokens(text, ratio = DEFAULT_RATIO) {
  if (!text) return 0
  let cjk = 0
  let ascii = 0
  for (const char of String(text)) {
    if (CJK.test(char)) cjk += 1
    else ascii += 1
  }
  return Math.ceil(cjk * (ratio.cjk ?? DEFAULT_RATIO.cjk) + ascii * (ratio.ascii ?? DEFAULT_RATIO.ascii))
}

/** Rendered list item cost: content plus the newline/indent overhead. */
export function estimateItemTokens(text, overhead = 3) {
  return estimateTokens(text) + overhead
}

const DEFAULT_OPTIONS = {
  budgetTokens: 0,
  maxItems: 0,
  perTopicLimit: 0,
  topicOf: () => '',
  costOf: (item) => estimateItemTokens(typeof item === 'string' ? item : item?.text ?? ''),
}

/**
 * Greedy pack: keeps input order, skips items that would overflow the budget,
 * enforces a total item cap and a per-topic cap. Never reorders — callers sort first.
 */
export function packItems(items, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options }
  const picked = []
  const topicCounts = new Map()
  let used = 0

  for (const item of items) {
    if (opts.maxItems > 0 && picked.length >= opts.maxItems) break
    const topic = opts.topicOf(item) || ''
    if (topic && opts.perTopicLimit > 0) {
      const count = topicCounts.get(topic) ?? 0
      if (count >= opts.perTopicLimit) continue
    }
    const cost = opts.costOf(item)
    if (used + cost > opts.budgetTokens) continue
    picked.push(item)
    used += cost
    if (topic) topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1)
  }

  return { picked, used }
}

/** Trim rendered lines from the tail until the whole snapshot fits the hard cap. */
export function trimToBudget(lines, totalBudget, ratio = DEFAULT_RATIO) {
  const out = [...lines]
  let tokens = estimateTokens(out.join('\n'), ratio)
  while (tokens > totalBudget && out.length > 0) {
    out.pop()
    tokens = estimateTokens(out.join('\n'), ratio)
  }
  return { lines: out, tokens }
}

export { DEFAULT_RATIO }
