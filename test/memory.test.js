import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { estimateItemTokens, estimateTokens, packItems } from '../lib/budget.js'
import { extractCues, extractEntities, extractFacts, moodOf, redact } from '../lib/extract.js'
import { computeHeat, levelOf, refreshEntry } from '../lib/heat.js'
import { ownPairingBalanced, pickShrinkRange, runCheckpoint } from '../lib/shrink.js'
import { MemoryStore } from '../lib/store.js'

test('normalizeConfig fills defaults without drift', async () => {
  const { DEFAULTS, normalizeConfig, Config } = await import('../index.js')
  const cfg = normalizeConfig({})
  const expected = structuredClone(DEFAULTS)
  assert.ok(cfg.dataDir.length > 0, 'dataDir should resolve to a concrete path')
  delete cfg.dataDir
  delete expected.dataDir
  assert.deepEqual(cfg, expected)
  assert.equal(DEFAULTS.budget.total, DEFAULTS.budget.facts + DEFAULTS.budget.active + DEFAULTS.budget.recall)
  assert.ok(Config === undefined || typeof Config === 'object', 'Config must be a schema or undefined')
})

test('extracts stable facts as labelled lines', () => {
  const facts = extractFacts('我叫小林，住在西安市，我特别喜欢猫，我不喜欢吃香菜。')
  const texts = facts.map((fact) => fact.text)
  assert.ok(texts.includes('名字：小林'), texts.join('|'))
  assert.ok(texts.some((text) => text.startsWith('住处：')), texts.join('|'))
  assert.ok(texts.some((text) => text.startsWith('喜欢：')), texts.join('|'))
  assert.ok(texts.some((text) => text.startsWith('不喜欢：')), texts.join('|'))
})

test('extracts place and person entities', () => {
  const entities = extractEntities('上个月我和朋友小红去了大雁塔，还去了西安市。')
  assert.ok(entities.people.includes('小红'), entities.people.join('|'))
  assert.ok(entities.places.includes('大雁塔'), entities.places.join('|'))
  assert.ok(entities.places.some((place) => place.includes('西安')), entities.places.join('|'))
  assert.ok(entities.times.includes('上个月'), entities.times.join('|'))
})

test('cues: explicit place vs vague reference', () => {
  const explicit = extractCues('你还记得大雁塔那次吗？')
  assert.equal(explicit.explicit, true)
  assert.equal(explicit.vague, false)
  assert.ok(explicit.entities.places.includes('大雁塔'))

  const vague = extractCues('你还记得上次那个事吗')
  assert.equal(vague.explicit, false)
  assert.equal(vague.vague, true)
})

test('redacts obvious credentials', () => {
  const text = redact('key sk-abc123def456 password: hunter2hunter2 and token=abcdefghijk')
  assert.ok(!text.includes('sk-abc123def456'))
  assert.ok(text.includes('[已脱敏]'))
})

test('mood detection', () => {
  assert.equal(moodOf('今天好累，有点难过'), 'low')
  assert.equal(moodOf('今天太开心了哈哈'), 'high')
  assert.equal(moodOf('今天在写代码'), undefined)
})

test('budget packer respects cap, item cap and per-topic cap', () => {
  const items = [
    { text: 'a'.repeat(20), topic: 'x' },
    { text: 'b'.repeat(20), topic: 'x' },
    { text: 'c'.repeat(20), topic: 'x' },
    { text: 'd'.repeat(20), topic: 'y' },
  ]
  const result = packItems(items, {
    budgetTokens: 1000,
    maxItems: 10,
    perTopicLimit: 2,
    topicOf: (item) => item.topic,
    costOf: (item) => estimateItemTokens(item.text),
  })
  assert.equal(result.picked.length, 3)
  assert.equal(result.picked.filter((item) => item.topic === 'x').length, 2)
})

test('token estimate is CJK heavy and latin light', () => {
  assert.ok(estimateTokens('你好世界') > estimateTokens('hello'))
  assert.equal(estimateTokens(''), 0)
})

test('heat decays with age and levels cool down monotonically', () => {
  const lifecycle = { summarizeTurns: 8, coldTurns: 30, coldHeat: 0.2, recencyTurns: 24, mentionNorm: 8 }
  const fresh = { turn: 10, clock: 10, lastMentionedTurn: 10, mentions: 3, entities: { people: ['a'], places: ['b'], times: [], objects: [] }, factBearing: true }
  const stale = { ...fresh, turn: 1, clock: 1, lastMentionedTurn: 1 }
  assert.ok(computeHeat(fresh, 10, lifecycle) > computeHeat(stale, 10, lifecycle))

  const entry = { turn: 0, mentions: 1, entities: {}, factBearing: false }
  refreshEntry(entry, 0, lifecycle)
  assert.equal(entry.level, 'detail')
  refreshEntry(entry, 9, lifecycle)
  assert.equal(entry.level, 'summary')
  refreshEntry(entry, 31, lifecycle)
  assert.equal(entry.level, 'cold')
  assert.equal(entry.detail, undefined, 'cold entries drop their detail text')

  const hot = { turn: 0, mentions: 8, entities: {}, factBearing: true }
  assert.equal(levelOf({ ...hot, heat: 0.9 }, 10, lifecycle), 'summary')
})

function fakeSession(spec) {
  const events = spec.map((type, index) => ({ seq: index + 1, type, data: {} }))
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    events: bySeq,
    ownEvents: () => events,
    surface: { nodes: events.map((event) => event.seq) },
    eventAt: (seq) => bySeq.get(seq),
    deriveEventMessage: () => ({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(40) }] }),
  }
}

test('shrink range cuts immediately before a user message', () => {
  const session = fakeSession([
    'user/message',
    'assistant/message',
    'user/message',
    'assistant/message',
    'user/message',
    'assistant/message',
    'user/message',
    'assistant/message',
  ])
  const deps = { toolPairingBalancedBefore: () => true, toolPairingBalancedAfter: () => true }
  const range = pickShrinkRange(session, { retainTokens: 10, deps })
  assert.ok(range)
  assert.equal(range.start, 1)
  assert.equal(range.keepFrom, 7)
  assert.equal(range.end, 6)
  assert.deepEqual(range.shadowedSeqs, [1, 2, 3, 4, 5, 6])
})

test('shrink range skips when the surface is too small', () => {
  const session = fakeSession(['user/message', 'assistant/message'])
  const deps = { toolPairingBalancedBefore: () => true, toolPairingBalancedAfter: () => true }
  assert.equal(pickShrinkRange(session, { retainTokens: 10, deps }), undefined)
})

test('store archives a turn and rebuilds the cache from the archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-test-'))
  const cfg = {
    capture: { maxChars: 4000 },
    lifecycle: { summarizeTurns: 8, coldTurns: 30, coldHeat: 0.2, recencyTurns: 24, mentionNorm: 8, archiveMax: 5000 },
    budget: { factsMax: 4 },
    continuity: { maxItems: 3, versionsMax: 3 },
  }
  try {
    const store = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    await store.init()
    await store.capture({
      sessionId: 's1',
      unit: { turn: 3, userSeq: 12, userText: '我叫小林，住在西安市，喜欢猫。', assistantText: '记下了', toolNames: ['read'] },
      cfg,
    })
    await store.flush()
    assert.equal(store.state.entries.length, 1)
    assert.ok(store.state.facts.some((fact) => fact.text === '名字：小林'))

    // Same session re-capture below the watermark must be ignored.
    await store.capture({ sessionId: 's1', unit: { turn: 3, userSeq: 12, userText: '重复', assistantText: '' }, cfg })
    await store.flush()
    assert.equal(store.state.entries.length, 1)

    const rebuilt = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    await rebuilt.init()
    await rebuilt.rebuildFromArchive(cfg)
    assert.equal(rebuilt.state.entries.length, 1)
    assert.equal(rebuilt.getWatermark('s1'), 12)
    assert.equal(rebuilt.state.entries[0].title.includes('小林'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('capture started before init finished still counts the turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-race-'))
  const cfg = { capture: { maxChars: 4000 }, lifecycle: { summarizeTurns: 8, coldTurns: 30, coldHeat: 0.2, recencyTurns: 24, mentionNorm: 8, archiveMax: 5000 }, budget: { factsMax: 4 }, continuity: { maxItems: 3, versionsMax: 3 } }
  try {
    const store = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    const loading = store.init()
    const capturing = store.capture({
      sessionId: 's1',
      unit: { turn: 1, userSeq: 2, userText: '我养了一只猫，名字叫年糕。', assistantText: '年糕这名字不错。' },
      cfg,
    })
    await Promise.all([loading, capturing])
    await store.flush()
    assert.equal(store.state.stats.turns, 1)
    assert.equal(store.state.stats.captured, 1)
    assert.equal(store.state.entries.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rebuild restores the lifecycle clock so new turns keep cooling', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-clock-'))
  const cfg = { capture: { maxChars: 4000 }, lifecycle: { summarizeTurns: 8, coldTurns: 30, coldHeat: 0.2, recencyTurns: 24, mentionNorm: 8, archiveMax: 5000 }, budget: { factsMax: 4 }, continuity: { maxItems: 3, versionsMax: 3 } }
  try {
    const store = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    await store.init()
    await store.capture({ sessionId: 's1', unit: { turn: 1, userSeq: 2, userText: '第一轮', assistantText: '' }, cfg })
    await store.capture({ sessionId: 's1', unit: { turn: 2, userSeq: 5, userText: '第二轮', assistantText: '' }, cfg })
    await store.flush()
    assert.equal(store.state.stats.turns, 2)

    const rebuilt = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    await rebuilt.init()
    await rebuilt.rebuildFromArchive(cfg)
    assert.equal(rebuilt.state.stats.turns, 2)
    assert.equal(rebuilt.state.stats.captured, 2)

    await rebuilt.capture({ sessionId: 's1', unit: { turn: 3, userSeq: 9, userText: '第三轮', assistantText: '' }, cfg })
    await rebuilt.flush()
    const last = rebuilt.state.entries[rebuilt.state.entries.length - 1]
    assert.equal(last.clock, 3)
    assert.equal(rebuilt.state.stats.turns, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function recordingSession() {
  const events = []
  const session = {
    ownEvents: () => events,
    events: {},
    surface: { nodes: [1] },
    append(type, data, opts) {
      const event = { seq: events.length + 1, type, data, opts }
      events.push(event)
      return event
    },
    deriveEventMessage: () => ({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(40) }] }),
  }
  return session
}

const checkpointDeps = {
  createUserMessage: (init) => ({ role: 'user', content: init.content, source: init.source }),
  compactCheckpointSource: (id) => ({ kind: 'compaction-checkpoint', compactionId: id }),
}

test('local pairing fallback keeps cuts off an open tool call', () => {
  const events = [
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'tool/call' },
    { seq: 3, type: 'tool/result' },
    { seq: 4, type: 'tool/call' },
  ]
  const session = { ownEvents: () => events }
  assert.equal(ownPairingBalanced(session, 4, 'before'), true)
  assert.equal(ownPairingBalanced(session, 4, 'after'), false)
  assert.equal(ownPairingBalanced(session, 2, 'after'), false)
})

test('shrink decision works standalone and only yields to a real DSH provider', async () => {
  const { shrinkDecision, FOREIGN_COMPRESSOR_WARNING } = await import('../index.js')
  const auto = { mode: 'auto', hasProvider: false, hasForeignCompressor: false }
  assert.equal(shrinkDecision(auto).land, true)

  const withBili = shrinkDecision({ ...auto, hasForeignCompressor: true })
  assert.equal(withBili.land, true, 'a wire-level compressor must not block the plugin')
  assert.equal(withBili.warning, FOREIGN_COMPRESSOR_WARNING)

  assert.equal(shrinkDecision({ ...auto, hasProvider: true }).land, false)
  assert.equal(shrinkDecision({ ...auto, mode: 'off' }).land, false)
  assert.equal(shrinkDecision({ ...auto, mode: 'force', hasProvider: true }).land, true)
})

test('checkpoint transaction appends the legal four-event sequence', async () => {
  const session = recordingSession()
  const range = { start: 1, end: 2, keepFrom: 3, shadowedSeqs: [1, 2], shadowedTokenCount: 500 }
  const result = await runCheckpoint({ session, deps: checkpointDeps, range, summaryText: '旧事摘要' })
  assert.equal(session.ownEvents().map((event) => event.type).join(','), 'compaction/start,compaction/summary,user/message,compaction/end')
  const replace = session.ownEvents()[2]
  assert.deepEqual(replace.opts.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 2 })
  assert.deepEqual(replace.opts.sourceEventSeqs.slice(0, 2), [1, 2])
  assert.equal(result.checkpointTokens < result.shadowedTokenCount, true)
})

test('an oversized checkpoint never touches the session log', async () => {
  const session = recordingSession()
  const range = { start: 1, end: 2, keepFrom: 3, shadowedSeqs: [1, 2], shadowedTokenCount: 1 }
  await assert.rejects(runCheckpoint({ session, deps: checkpointDeps, range, summaryText: '很长的摘要' }), /checkpoint-not-smaller/)
  assert.equal(session.ownEvents().length, 0)
})

test('a failed replacement still releases the compaction lock', async () => {
  const session = recordingSession()
  const append = session.append.bind(session)
  session.append = (type, data, opts) => {
    if (type === 'user/message') throw new Error('surface-rejected')
    return append(type, data, opts)
  }
  const range = { start: 1, end: 2, keepFrom: 3, shadowedSeqs: [1, 2], shadowedTokenCount: 500 }
  await assert.rejects(runCheckpoint({ session, deps: checkpointDeps, range, summaryText: '摘要' }), /surface-rejected/)
  assert.equal(session.ownEvents().map((event) => event.type).join(','), 'compaction/start,compaction/summary,compaction/end')
})
