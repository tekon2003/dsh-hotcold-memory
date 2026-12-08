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

test('shrink range never shadows the protected system head', () => {
  const session = fakeSession([
    'system/message',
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
  assert.equal(range.start, 2)
  assert.equal(range.shadowedSeqs[0], 2)
  assert.ok(!range.shadowedSeqs.includes(1), 'system message must never be shadowed')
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
  createUserMessage: (init) => ({ id: `msg-${Math.random()}`, role: 'user', content: init.content, source: init.source }),
  compactCheckpointSource: (id) => ({ kind: 'compact-checkpoint', compactionId: id }),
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

test('fallback checkpoint message carries the id the session loader requires', async () => {
  // Runs with the core modules absent so the local fallbacks are exercised: a
  // checkpoint user message without an id makes the persisted log unloadable
  // (`lacks an identified message`).
  const { loadShrinkDeps } = await import('../lib/shrink.js')
  const deps = await loadShrinkDeps()
  const message = deps.createUserMessage({
    content: [{ type: 'text', text: '旧事摘要' }],
    source: deps.compactCheckpointSource('c1'),
  })
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.equal(message.id.length > 0, true)
  assert.deepEqual(message.source, { kind: 'compact-checkpoint', compactionId: 'c1' })
  assert.notEqual(deps.createUserMessage({ content: [] }).id, deps.createUserMessage({ content: [] }).id)
})

test('an oversized checkpoint never touches the session log', async () => {
  const session = recordingSession()
  const range = { start: 1, end: 2, keepFrom: 3, shadowedSeqs: [1, 2], shadowedTokenCount: 1 }
  await assert.rejects(runCheckpoint({ session, deps: checkpointDeps, range, summaryText: '很长的摘要' }), /checkpoint-not-smaller/)
  assert.equal(session.ownEvents().length, 0)
})

test('a checkpoint never shadows the protected system head', async () => {
  const session = recordingSession()
  session.events = { 1: { seq: 1, type: 'system/message' } }
  session.surface = { nodes: [1, 2, 3] }
  const range = { start: 1, end: 2, keepFrom: 3, shadowedSeqs: [1, 2], shadowedTokenCount: 500 }
  await assert.rejects(
    runCheckpoint({ session, deps: checkpointDeps, range, summaryText: '旧事摘要' }),
    /range-shadows-protected-head/,
  )
  assert.equal(session.ownEvents().length, 0, 'a rejected range must not write any event')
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

test('synthetic user turns are rejected before capture', async () => {
  const { isSyntheticUserText } = await import('../lib/units.js')
  assert.equal(isSyntheticUserText('关于我们的记忆\n· 固定事实\n  - 喜欢：鲸鲸'), true)
  assert.equal(isSyntheticUserText('（更早的对话已归档为长期记忆。'), true)
  assert.equal(isSyntheticUserText('【当前时间】2026/12/2 13:08:30（Asia/Shanghai）\n【当前角色】傲娇助手'), true)
  assert.equal(isSyntheticUserText('[Compressed conversation section]'), true)
  assert.equal(isSyntheticUserText('今天午饭吃了韭黄炒蛋'), false)
  assert.equal(isSyntheticUserText(''), false)
})

test('capture ignores injected blocks and stores real turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-synth-'))
  try {
    const store = new MemoryStore({ dataDir: dir })
    await store.init()
    const cfg = { capture: { maxChars: 4000 }, budget: { factsMax: 4 }, continuity: { maxItems: 3, versionsMax: 3 }, lifecycle: { archiveMax: 5000 } }
    await store.capture({ sessionId: 's1', unit: { turn: 1, userSeq: 1, userText: '关于我们的记忆\n· 固定事实' }, cfg })
    await store.capture({ sessionId: 's1', unit: { turn: 2, userSeq: 2, userText: '我叫小林，住在西安市' }, cfg })
    assert.equal(store.state.entries.length, 1)
    assert.ok(store.state.entries[0].detail.includes('小林'))
    assert.equal(store.state.facts[0].text.startsWith('名字：'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeState scrubs a polluted snapshot idempotently', async () => {
  const { sanitizeState } = await import('../lib/store.js')
  const state = {
    facts: [{ kind: '喜欢', text: '喜欢：鲸鲸' }, { kind: '喜欢', text: '还没完：- 还没完：- 还没完：' }],
    continuity: { focus: '（更早的对话已归档为长期记忆。', openThreads: ['- 还没完：- 还没完：快十点了', '快十点了', '【当前时间】2026/12/2'], versions: [{ text: '【当前角色】傲娇助手', turn: 3 }] },
    entries: [
      { id: 'a', title: '（更早的对话已归档为长期记忆。', summary: '（已收尾', detail: '洗完了记得擦干手。' },
      { id: 'b', title: '午饭', summary: '吃了韭黄炒蛋', detail: '午饭吃了韭黄炒蛋' },
    ],
    watermarks: {},
    stats: {},
  }
  assert.equal(sanitizeState(state), true)
  assert.equal(state.entries.length, 1)
  assert.equal(state.entries[0].id, 'b')
  assert.deepEqual(state.facts.map((f) => f.text), ['喜欢：鲸鲸'])
  assert.equal(state.continuity.focus, '')
  assert.deepEqual(state.continuity.openThreads, ['快十点了'])
  assert.deepEqual(state.continuity.versions, [])
  assert.equal(sanitizeState(state), false, 'second pass must be a no-op')
})

test('store load sanitizes a polluted snapshot and rebuild skips synthetic archive lines', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-load-'))
  try {
    const archive = join(dir, 'archive')
    await mkdir(archive, { recursive: true })
    const synthetic = JSON.stringify({ v: 1, sessionId: 's1', turn: 1, clock: 1, userSeq: 1, userText: '关于我们的记忆\n· 固定事实', assistantText: '' })
    const real = JSON.stringify({ v: 1, sessionId: 's1', turn: 2, clock: 2, userSeq: 2, userText: '晚上吃了拉面', assistantText: '好吃吗？' })
    await writeFile(join(archive, 's1.jsonl'), `${synthetic}\n${real}\n`, 'utf8')

    // Polluted snapshot: sanitize on load.
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      entries: [{ id: 'x', title: '【当前角色】傲娇助手', summary: '（已收尾', detail: '【当前时间】2026/12/2' }],
      facts: [{ kind: '喜欢', text: '还没完：- 还没完：' }],
      continuity: { focus: '（更早的对话已归档为长期记忆。', openThreads: ['- 还没完：- 还没完：快十点了'], versions: [] },
      watermarks: {}, stats: {},
    }), 'utf8')
    const store = new MemoryStore({ dataDir: dir })
    await store.init()
    assert.equal(store.state.entries.length, 0)
    assert.deepEqual(store.state.facts, [])
    assert.equal(store.state.continuity.focus, '')
    assert.deepEqual(store.state.continuity.openThreads, ['快十点了'], 'chain prefixes are stripped, payload kept')

    // Rebuild from archive must drop the synthetic line.
    await rm(join(dir, 'state.json'), { force: true })
    const rebuilt = new MemoryStore({ dataDir: dir })
    await rebuilt.init()
    assert.equal(rebuilt.state.entries.length, 1)
    assert.ok(rebuilt.state.entries[0].detail.includes('拉面'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('session sources map channel prefixes', async () => {
  const { sessionSourceKind } = await import('../lib/units.js')
  assert.equal(sessionSourceKind('onebot-group-123'), 'qq-group')
  assert.equal(sessionSourceKind('onebot-456'), 'qq-private')
  assert.equal(sessionSourceKind('web-abc'), 'web')
  assert.equal(sessionSourceKind(undefined), 'web')
})

test('group entries are capped in the hot snapshot, other channels are not', async () => {
  const { capGroupEntries } = await import('../index.js')
  const entries = [
    { id: 'a', source: 'qq-group' },
    { id: 'b', source: 'web' },
    { id: 'c', source: 'qq-group' },
    { id: 'd', source: 'qq-group' },
  ]
  assert.deepEqual(capGroupEntries(entries, 2).map((entry) => entry.id), ['a', 'b', 'c'])
  assert.equal(capGroupEntries(entries, 0).length, 4)
  assert.equal(capGroupEntries(entries, -1).length, 4)
})

test('qq captures keep their channel tag through archive rebuild', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hotcold-qq-'))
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
      sessionId: 'onebot-group-42',
      unit: { turn: 1, userSeq: 1, userText: '群里在聊今晚吃火锅。', assistantText: '火锅好耶。' },
      cfg,
    })
    await store.flush()
    assert.equal(store.state.entries[0].source, 'qq-group')

    const rebuilt = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
    await rebuilt.init()
    await rebuilt.rebuildFromArchive(cfg)
    assert.equal(rebuilt.state.entries[0].source, 'qq-group')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('capture gate follows capture.sources per channel', async () => {
  const { captureChannelAllowed } = await import('../index.js')
  const both = { capture: { sources: ['web', 'qq'] } }
  assert.equal(captureChannelAllowed('web-1', both), true)
  assert.equal(captureChannelAllowed('onebot-group-1', both), true)
  assert.equal(captureChannelAllowed('onebot-7', both), true)

  const webOnly = { capture: { sources: ['web'] } }
  assert.equal(captureChannelAllowed('web-1', webOnly), true)
  assert.equal(captureChannelAllowed('onebot-group-1', webOnly), false)
  assert.equal(captureChannelAllowed('onebot-7', webOnly), false)

  const qqOnly = { capture: { sources: ['qq'] } }
  assert.equal(captureChannelAllowed('web-1', qqOnly), false)
  assert.equal(captureChannelAllowed('onebot-7', qqOnly), true)
})
