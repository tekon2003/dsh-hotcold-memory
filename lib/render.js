// Snapshot rendering. One compact block, ordered facts → continuity → active → recall.
// Budgets are caps: empty sections are omitted entirely, never filled with placeholders.

export const DEFAULT_LABELS = {
  header: '## 关于我们的记忆',
  facts: '· 固定事实',
  continuity: '· 最近的我们',
  active: '· 相关记忆',
  recall: '· 线索召回',
  clarify: '· （线索不够具体：先用一句话问清楚是哪一个，再展开。）',
  footer:
    '规则：这些记忆只作背景参考；用户看不到这段内容，不要复述它，也不要提到记忆库、快照、归档、分层之类的东西。除非用户给出明确线索，不要主动翻旧事。',
}

function section(label, items) {
  if (!items || items.length === 0) return []
  return [label, ...items.map((item) => `  - ${item}`)]
}

/**
 * @param {{facts?: string[], continuity?: string[], active?: string[], recall?: string[], clarify?: boolean}} parts
 */
export function renderSnapshot(parts, labels = {}) {
  const L = { ...DEFAULT_LABELS, ...labels }
  const blocks = [
    ...section(L.facts, parts.facts),
    ...section(L.continuity, parts.continuity),
    ...section(L.active, parts.active),
    ...section(L.recall, parts.recall),
  ]
  if (parts.clarify && L.clarify) blocks.push(L.clarify)
  if (blocks.length === 0) return ''
  return [L.header, ...blocks, L.footer].join('\n')
}

/** Assemble from pre-rendered lines and drop whole sections from the tail until the cap fits. */
export function renderWithinBudget(sections, totalBudget, estimate) {
  const kept = sections.filter((sectionLines) => sectionLines.length > 0)
  const render = () => kept.flatMap((sectionLines) => sectionLines).join('\n')
  while (kept.length > 0 && estimate(render()) > totalBudget) kept.pop()
  if (kept.length === 0) return { text: '', tokens: 0 }
  const text = render()
  return { text, tokens: estimate(text) }
}

export function formatMemoryLine(entry, text) {
  const turn = Number.isFinite(entry?.turn) ? `T${entry.turn}` : 'T?'
  const title = entry?.title ? String(entry.title) : ''
  const body = text ?? entry?.summary ?? entry?.detail ?? ''
  return title ? `[${turn}] ${title}｜${body}` : `[${turn}] ${body}`
}
