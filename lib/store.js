// Durable, plugin-owned memory store.
// The session log stays the source of truth: every entry here is a derived cache
// that can be rebuilt from the append-only archive, the compaction checkpoints, or
// the session events themselves.

import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { cleanText, extractEntities, extractFacts, makeTitle, moodOf, openThreadsOf, redact, topTerms } from './extract.js'
import { refreshEntry } from './heat.js'
import { isSyntheticUserText, sessionSourceKind } from './units.js'

const STATE_VERSION = 1

function emptyState() {
  return {
    version: STATE_VERSION,
    facts: [],
    continuity: { focus: '', openThreads: [], tone: undefined, updatedTurn: undefined, versions: [] },
    entries: [],
    watermarks: {},
    stats: { turns: 0, captured: 0, rebuilt: 0 },
  }
}

function mergeState(raw) {
  const base = emptyState()
  if (!raw || typeof raw !== 'object') return base
  return {
    ...base,
    ...raw,
    facts: Array.isArray(raw.facts) ? raw.facts : base.facts,
    entries: Array.isArray(raw.entries) ? raw.entries : base.entries,
    watermarks: raw.watermarks && typeof raw.watermarks === 'object' ? raw.watermarks : {},
    continuity: { ...base.continuity, ...(raw.continuity ?? {}) },
    stats: { ...base.stats, ...(raw.stats ?? {}) },
  }
}

function sessionFile(sessionId) {
  return `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`
}

function clampText(text, max) {
  const value = cleanText(text)
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

const THREAD_CHAIN = /^(?:[-–—*]\s*)?(?:(?:还没完|未完成)：\s*)+/u

/** Collapse the "还没完：- 还没完：" prefix chains the old capture loop produced. */
export function stripThreadChain(text) {
  let value = cleanText(text)
  for (let guard = 0; guard < 20 && THREAD_CHAIN.test(value); guard += 1) {
    value = value.replace(THREAD_CHAIN, '')
  }
  return value.trim()
}

/**
 * Drop everything the old capture guard let through: injected memory blocks,
 * persona/time preambles, archive preambles, and the self-nesting thread chains.
 * Idempotent; returns true when the state changed and needs saving.
 */
export function sanitizeState(state) {
  let changed = false

  const entries = Array.isArray(state.entries) ? state.entries : []
  state.entries = entries.filter((entry) => {
    const blob = `${entry.title ?? ''}\n${entry.summary ?? ''}\n${entry.detail ?? ''}`
    if (isSyntheticUserText(blob) || /还没完：\s*[-–—*\s]*还没完/u.test(blob)) {
      changed = true
      return false
    }
    return true
  })

  const facts = Array.isArray(state.facts) ? state.facts : []
  state.facts = facts.filter((fact) => {
    const text = String(fact?.text ?? '')
    if (!text) {
      changed = true
      return false
    }
    if (isSyntheticUserText(text) || text.includes('还没完')) {
      changed = true
      return false
    }
    return true
  })

  const continuity = (state.continuity = state.continuity ?? {})
  if (continuity.focus && (isSyntheticUserText(continuity.focus) || continuity.focus.includes('还没完'))) {
    continuity.focus = ''
    changed = true
  }

  const threads = []
  for (const item of Array.isArray(continuity.openThreads) ? continuity.openThreads : []) {
    const value = stripThreadChain(item)
    if (!value || value.length > 100 || isSyntheticUserText(value) || /^[-–—*。\s]+$/u.test(value)) {
      changed = true
      continue
    }
    if (threads.includes(value)) {
      changed = true
      continue
    }
    if (value !== item) changed = true
    threads.push(value)
  }
  continuity.openThreads = threads

  const versions = []
  for (const item of Array.isArray(continuity.versions) ? continuity.versions : []) {
    const value = stripThreadChain(item?.text)
    if (!value || isSyntheticUserText(value)) {
      changed = true
      continue
    }
    versions.push({ ...item, text: value })
  }
  continuity.versions = versions

  return changed
}

function entryFromRecord(record) {
  const userText = clampText(record.userText ?? '', 4000)
  const assistantText = clampText(record.assistantText ?? '', 4000)
  const entities = extractEntities(userText)
  const facts = extractFacts(userText)
  const clock = record.clock ?? record.turn ?? 0
  return {
    id: `${record.sessionId}:${record.turn}:${record.userSeq}`,
    sessionId: record.sessionId,
    turn: record.turn,
    clock,
    t: record.t,
    userSeq: record.userSeq,
    title: makeTitle(userText, 40),
    summary: makeTitle(assistantText || userText, 90),
    detail: clampText(userText, 260),
    topics: topTerms(`${userText} ${assistantText.slice(0, 120)}`, 4),
    entities,
    factBearing: facts.length > 0,
    mentions: 1,
    lastMentionedTurn: clock,
    heat: 0,
    level: 'detail',
    pinned: false,
    source: record.source ?? 'web',
  }
}

export class MemoryStore {
  #queue = Promise.resolve()

  #dataDir

  #getConfig

  #state = emptyState()

  #archiveDir

  #statePath

  #ready

  constructor({ dataDir, getConfig }) {
    this.#dataDir = dataDir
    this.#getConfig = getConfig ?? (() => ({}))
    this.#archiveDir = join(dataDir, 'archive')
    this.#statePath = join(dataDir, 'state.json')
    this.#ready = undefined
  }

  get dataDir() {
    return this.#dataDir
  }

  get archiveDir() {
    return this.#archiveDir
  }

  get state() {
    return this.#state
  }

  #enqueue(task) {
    const run = this.#queue.then(task, task)
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Loads the cache once; later capture calls wait for it instead of racing it. */
  init() {
    if (!this.#ready) this.#ready = this.#start()
    return this.#ready
  }

  async #start() {
    await mkdir(this.#archiveDir, { recursive: true })
    try {
      const text = await readFile(this.#statePath, 'utf8')
      this.#state = mergeState(JSON.parse(text))
      if (sanitizeState(this.#state)) await this.save()
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Corrupt cache: quarantine it and replay the archive below.
        await rename(this.#statePath, `${this.#statePath}.corrupt-${Date.now()}`).catch(() => {})
      }
      this.#state = emptyState()
      await this.#rebuild()
      await this.save()
    }
  }

  async save() {
    const payload = JSON.stringify(this.#state, null, 2)
    const tmp = `${this.#statePath}.tmp`
    await mkdir(this.#dataDir, { recursive: true })
    await writeFile(tmp, payload, 'utf8')
    await rename(tmp, this.#statePath)
  }

  archivePath(sessionId) {
    return join(this.#archiveDir, sessionFile(sessionId))
  }

  async appendArchive(record) {
    await mkdir(this.#archiveDir, { recursive: true })
    await writeFile(this.archivePath(record.sessionId), `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' })
  }

  async readArchive(sessionId, limit = 200) {
    try {
      const text = await readFile(this.archivePath(sessionId), 'utf8')
      const lines = text.split('\n').filter((line) => line.trim().length > 0)
      return lines.slice(-limit).map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }

  async capture({ sessionId, unit, cfg, cwd }) {
    if (this.#ready) await this.#ready
    return this.#enqueue(async () => {
      if (!unit?.userText) return undefined
      if (isSyntheticUserText(unit.userText)) return undefined
      const watermark = this.#state.watermarks[sessionId] ?? 0
      if (unit.userSeq !== undefined && unit.userSeq <= watermark) return undefined

      const captureCfg = cfg?.capture ?? {}
      const clock = (this.#state.stats.turns ?? 0) + 1
      const record = {
        v: 1,
        sessionId,
        source: sessionSourceKind(sessionId),
        turn: unit.turn,
        clock,
        t: Date.now(),
        userSeq: unit.userSeq,
        lastSeq: unit.lastSeq,
        userText: clampText(redact(unit.userText), captureCfg.maxChars ?? 4000),
        assistantText: clampText(redact(unit.assistantText ?? ''), captureCfg.maxChars ?? 4000),
        toolNames: Array.isArray(unit.toolNames) ? unit.toolNames : [],
        cwd: cwd ?? undefined,
      }

      await this.appendArchive(record)
      this.#ingestRecord(record, cfg)
      if (unit.userSeq !== undefined) this.#state.watermarks[sessionId] = Math.max(watermark, unit.userSeq)
      this.#state.stats.turns += 1
      this.#state.stats.captured += 1
      this.#prune(cfg)
      await this.save()
      return record
    })
  }

  #ingestRecord(record, cfg) {
    // Archive replay must skip synthetic turns too, or a rebuild resurrects them.
    if (isSyntheticUserText(record.userText ?? '')) return
    const clock = record.clock ?? record.turn ?? 0
    const entry = entryFromRecord(record)
    refreshEntry(entry, clock, cfg?.lifecycle ?? {})
    this.#state.entries.push(entry)
    this.#mergeFacts(entry, record.userText ?? '', clock, cfg)
    this.#mergeContinuity(entry, record, clock, cfg)
  }

  #mergeFacts(entry, userText, clock, cfg) {
    const facts = extractFacts(userText)
    if (facts.length === 0) return
    for (const fact of facts) {
      const existing = this.#state.facts.find((item) => item.kind === fact.kind)
      if (existing) {
        existing.text = fact.text
        existing.clock = clock
        existing.lastMentionedTurn = clock
        existing.mentions = (existing.mentions ?? 1) + 1
      } else {
        this.#state.facts.push({ ...fact, clock, lastMentionedTurn: clock, mentions: 1 })
      }
    }
    const max = cfg?.budget?.factsMax ?? 4
    this.#state.facts.sort((a, b) => (b.lastMentionedTurn ?? 0) - (a.lastMentionedTurn ?? 0))
    this.#state.facts = this.#state.facts.slice(0, Math.max(1, max))
  }

  #mergeContinuity(entry, record, clock, cfg) {
    const continuity = this.#state.continuity
    const maxItems = cfg?.continuity?.maxItems ?? 3
    const mood = moodOf(record.userText ?? '')
    if (mood) continuity.tone = mood
    if (entry.title) {
      if (continuity.focus && continuity.focus !== entry.title) {
        continuity.versions.push({ text: continuity.focus, turn: continuity.updatedTurn })
        const keep = cfg?.continuity?.versionsMax ?? 3
        if (continuity.versions.length > keep) continuity.versions = continuity.versions.slice(-keep)
      }
      continuity.focus = entry.title
      continuity.updatedTurn = record.turn
      continuity.clock = clock
    }
    const threads = openThreadsOf(record.userText ?? '')
    if (threads.length > 0) {
      continuity.openThreads = [...threads, ...continuity.openThreads.filter((item) => !threads.includes(item))].slice(0, maxItems)
    }
  }

  #prune(cfg) {
    const max = cfg?.lifecycle?.archiveMax ?? 5000
    if (this.#state.entries.length <= max) return
    this.#state.entries.sort((a, b) => (b.turn ?? 0) - (a.turn ?? 0))
    this.#state.entries = this.#state.entries.slice(0, max)
    this.#state.entries.reverse()
  }

  /** Rebuild the derived cache from the append-only archive (truth on disk). */
  async rebuildFromArchive(cfg = this.#getConfig()) {
    return this.#enqueue(async () => {
      await this.#rebuild(cfg)
      await this.save()
    })
  }

  async #rebuild(cfg) {
      let files = []
      try {
        files = await readdir(this.#archiveDir)
      } catch {
        return
      }
      const fresh = emptyState()
      const records = []
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue
        try {
          const text = await readFile(join(this.#archiveDir, file), 'utf8')
          for (const line of text.split('\n')) {
            if (!line.trim()) continue
            try {
              records.push(JSON.parse(line))
            } catch {
              // Skip a torn line; the rest of the archive stays usable.
            }
          }
        } catch {
          // Unreadable archive file: skip it.
        }
      }
      records.sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
      this.#state = fresh
      let lastClock = 0
      for (const record of records) {
        this.#ingestRecord(record, cfg)
        lastClock = Math.max(lastClock, record.clock ?? 0)
        const watermark = this.#state.watermarks[record.sessionId] ?? 0
        if (typeof record.userSeq === 'number') this.#state.watermarks[record.sessionId] = Math.max(watermark, record.userSeq)
      }
      this.#state.stats.turns = lastClock
      this.#state.stats.captured = records.length
      this.#state.stats.rebuilt = records.length
      this.#prune(cfg)
  }

  /** Idempotent wrapper used after a landed compaction checkpoint. */
  async rememberCheckpoint({ sessionId, text, turn, cfg }) {
    if (this.#ready) await this.#ready
    return this.#enqueue(async () => {
      const title = makeTitle(text ?? '', 40)
      if (!title) return
      const existing = this.#state.entries.find((entry) => entry.sessionId === sessionId && entry.turn === turn && entry.checkpoint)
      if (existing) {
        existing.title = title
        existing.summary = clampText(text, 240)
        existing.checkpoint = true
      } else {
        this.#state.entries.push({
          id: `${sessionId}:${turn}:checkpoint`,
          sessionId,
          turn,
          t: Date.now(),
          title,
          summary: clampText(text, 240),
          detail: undefined,
          topics: topTerms(text ?? '', 4),
          entities: extractEntities(text ?? ''),
          factBearing: false,
          mentions: 1,
          lastMentionedTurn: turn,
          heat: 0.2,
          level: 'summary',
          pinned: false,
          checkpoint: true,
        })
      }
      await this.save()
    })
  }

  setWatermark(sessionId, seq) {
    if (typeof seq !== 'number') return
    const current = this.#state.watermarks[sessionId] ?? 0
    if (seq > current) this.#state.watermarks[sessionId] = seq
  }

  getWatermark(sessionId) {
    return this.#state.watermarks[sessionId] ?? 0
  }

  async flush() {
    return this.#queue
  }

  /** Compact human-readable dump for the /memory command. */
  async dump(sessionId, limit = 6) {
    const records = await this.readArchive(sessionId, 400)
    return records.slice(-limit)
  }
}
