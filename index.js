// dsh-hotcold-memory — layered (hot / cold) companion memory.
//
// Design follows the video "解决大肥鱼AI失忆问题，给它完整的童年，节省token"
// (Companion-AI-Memory-Context-Token-Optimization):
//   1. archive every interaction unit raw;
//   2. cool old units down (detail → summary → cold) and drop them from the
//      real model request via a legal session-surface checkpoint;
//   3. keep a hard-budgeted hot snapshot (≤1600 tokens) in the request;
//   4. recall from cold storage only when the *user* gives a place / person /
//      object / time cue, never on greetings, tool output or self-recollection.

import { homedir } from 'node:os'
import { join } from 'node:path'

import { estimateItemTokens, estimateTokens, packItems } from './lib/budget.js'
import { extractCues, moodOf } from './lib/extract.js'
import { compareHot, refreshEntry } from './lib/heat.js'
import { renderSnapshot } from './lib/render.js'
import { loadShrinkDeps, openCompactionLock, pickShrinkRange, runCheckpoint, surfaceTokens } from './lib/shrink.js'
import { MemoryStore } from './lib/store.js'
import { contentText, eventData, isSyntheticUserText, isUserAuthored, messageText, sessionSourceKind } from './lib/units.js'

export const name = 'hotcold-memory'

// Optional schema import: the Host ships schemastery as a core package, but a
// plugin must still load on a profile where the module cannot be resolved.
let z
try {
  ;({ default: z } = await import('@deepseek-ai/schemastery'))
} catch {
  z = undefined
}

export const DEFAULTS = {
  enabled: true,
  dataDir: '',
  contextOrder: 100,
  budget: {
    total: 1600,
    facts: 160,
    factsMax: 4,
    active: 960,
    activeMax: 8,
    perTopic: 2,
    recall: 480,
    recallMax: 3,
    // QQ group talk is noisy; only this many group lines may enter the hot
    // snapshot, so the channel the user actually chats in does not get drowned.
    qqGroupMax: 2,
  },
  lifecycle: {
    summarizeTurns: 8,
    coldTurns: 30,
    coldHeat: 0.2,
    recencyTurns: 24,
    mentionNorm: 8,
    archiveMax: 5000,
  },
  continuity: { enabled: true, maxItems: 3, versionsMax: 3 },
  recall: { enabled: true, minScore: 0.35, askClarify: true, aliases: [] },
  proactive: { enabled: false, moodWords: [] },
  capture: {
    maxChars: 4000,
    toolOutputs: false,
    sessions: 'main',
    // Which IM channels feed long-term memory. Web/CLI and QQ are captured by
    // default; dropping 'qq' keeps a busy group bot out of the companion's arc.
    sources: ['web', 'qq'],
  },
  inject: {
    // Sessions that must not receive the hot snapshot (and pay its tokens).
    // Prefix match on session id; group chats are noise, private chat is home.
    sessionExcludePrefixes: ['onebot-group-'],
  },
  shrink: { mode: 'auto', triggerTokens: 16000, retainTokens: 4000, checkpointMaxChars: 600 },
  debug: false,
}

function merge(base, patch) {
  const out = { ...base }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = merge(base[key], value)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

export function normalizeConfig(raw) {
  const cfg = merge(DEFAULTS, raw)
  if (!cfg.dataDir) {
    const home = process.env.DSH_HOME || process.env.DSH_DATA_HOME || join(homedir(), '.dsh')
    cfg.dataDir = join(home, 'companion-memory')
  }
  return cfg
}

/**
 * Settings schema. Defaults here mirror DEFAULTS so the config form, the raw
 * cordis.patch.yml path and the fallback merger all agree.
 */
export const Config = z
  ? z.object({
      enabled: z.boolean().default(true).description('总开关。关闭后不归档、不注入、不注册 /memory。'),
      dataDir: z
        .string()
        .default('')
        .description('记忆数据目录。留空则使用 $DSH_HOME/companion-memory（或 ~/.dsh/companion-memory）。'),
      contextOrder: z.number().default(100).description('系统提示中的排序，数值越大越靠后。'),
      budget: z
        .object({
          total: z.number().default(1600).description('每次请求注入的记忆快照总 token 上限。'),
          facts: z.number().default(160).description('固定事实分区上限。'),
          factsMax: z.number().default(4).description('固定事实最多几条。'),
          active: z.number().default(960).description('相关记忆（detail/summary）分区上限。'),
          activeMax: z.number().default(8).description('相关记忆最多几条。'),
          perTopic: z.number().default(2).description('同一话题最多几条相关记忆。'),
          recall: z.number().default(480).description('线索召回分区上限。'),
          recallMax: z.number().default(3).description('每次最多召回几条冷库记忆。'),
          qqGroupMax: z.number().default(2).description('QQ 群聊的记忆最多进快照几条（私聊/网页不受限）。'),
        })
        .description('按分区硬预算，不互相借用，用不满就留白。'),
      lifecycle: z
        .object({
          summarizeTurns: z.number().default(8).description('多少轮之后细节降为摘要。'),
          coldTurns: z.number().default(30).description('多少轮之后摘要降入冷库。'),
          coldHeat: z.number().default(0.2).description('热度低于该值的记忆提前降为摘要。'),
          recencyTurns: z.number().default(24).description('热度里“新鲜度”的半衰期（轮）。'),
          mentionNorm: z.number().default(8).description('提及频次的归一化上限。'),
          archiveMax: z.number().default(5000).description('状态里最多保留多少条记忆（原始归档不受影响）。'),
        })
        .description('降温曲线：细节 → 摘要 → 冷库。'),
      continuity: z
        .object({
          enabled: z.boolean().default(true).description('是否注入“最近的我们”（焦点/未完成的事/情绪）。'),
          maxItems: z.number().default(3).description('未完成的事最多几条。'),
          versionsMax: z.number().default(3).description('保留几版最近状态。'),
        })
        .description('跨会话的连续性状态。'),
      recall: z
        .object({
          enabled: z.boolean().default(true).description('是否允许按用户线索召回冷库记忆。'),
          minScore: z.number().default(0.35).description('召回的最低相关度，低于该值不注入。'),
          askClarify: z.boolean().default(true).description('线索太模糊时，是否提示先问清楚是哪一个。'),
          aliases: z.array(z.string()).default([]).description('自定义别名（地点/人物/物品的常用叫法）。'),
        })
        .description('冷库召回策略：只看用户给的线索，不做时间衰减。'),
      proactive: z
        .object({
          enabled: z.boolean().default(false).description('主动模式：用户情绪低落时允许主动提起一件旧事（默认关闭）。'),
          moodWords: z.array(z.string()).default([]).description('额外触发主动模式的情绪词。'),
        })
        .description('可选的主动回忆。'),
      capture: z
        .object({
          maxChars: z.number().default(4000).description('单条消息入库前的截断长度。'),
          toolOutputs: z.boolean().default(false).description('是否把工具输出也算进归档（默认不算）。'),
          sessions: z.union([z.const('main'), z.const('all')]).default('main').description('只记主会话，还是连子代理一起记。'),
          sources: z.array(z.string()).default(['web', 'qq']).description('哪些渠道进长期记忆：web、qq（私聊和群聊都算 qq）。'),
        })
        .description('抓取哪些内容进归档。'),
      inject: z
        .object({
          sessionExcludePrefixes: z
            .array(z.string())
            .default(['onebot-group-'])
            .description('这些前缀的会话不注入热快照（默认排除 QQ 群聊，省 token）。'),
        })
        .description('快照注入策略。'),
      shrink: z
        .object({
          mode: z.union([z.const('auto'), z.const('off'), z.const('force')]).default('auto').description('auto：没有别的 DSH 压缩实现时自己落地（不依赖其他插件）；off：从不缩容；force：总是落地 checkpoint。'),
          triggerTokens: z.number().default(16000).description('表面超过多少 token 才考虑缩容。'),
          retainTokens: z.number().default(4000).description('缩容后至少保留最近多少 token 的原文。'),
          checkpointMaxChars: z.number().default(600).description('checkpoint 摘要的最大字符数。'),
        })
        .description('用合法的 surface checkpoint 把旧对话移出真实请求。'),
      debug: z.boolean().default(false).description('输出调试日志。'),
    })
  : undefined

export const FOREIGN_COMPRESSOR_WARNING =
  '检测到 billion-context：两边都做压缩时建议只保留一个，或把 shrink.mode 设为 off'

/**
 * Decide whether this turn may land its own checkpoint.
 *
 * A wire-level compressor (billion-context) is *not* a DSH compaction provider:
 * it never blocks us, it only earns a warning. Only a real `compaction` provider
 * means the Host already owns shrinking.
 */
export function shrinkDecision({ mode, hasProvider, hasForeignCompressor }) {
  if (mode === 'off') return { land: false, reason: 'shrink disabled' }
  const warning = hasForeignCompressor ? FOREIGN_COMPRESSOR_WARNING : ''
  if (mode === 'force') return { land: true, warning }
  if (hasProvider) return { land: false, reason: 'a DSH compaction provider is active', warning }
  return { land: true, warning }
}

/** Score one archived entry against the user's cue. Age deliberately does not matter. */
function cueScore(entry, cue, cueText) {
  const entities = entry.entities ?? {}
  let score = 0
  for (const kind of ['people', 'places', 'objects', 'times']) {
    for (const value of cue.entities?.[kind] ?? []) {
      if ((entities[kind] ?? []).includes(value)) score += 1
    }
  }
  const terms = new Set(cue.terms ?? [])
  const topicHits = (entry.topics ?? []).filter((topic) => terms.has(topic)).length
  if (topicHits > 0) score += 0.5 * Math.min(1, topicHits / 2)
  for (const alias of cue.aliases ?? []) {
    if (entry.title?.includes(alias) || entry.summary?.includes(alias) || entry.detail?.includes(alias)) score += 1
  }
  if (topicHits === 0 && (entry.topics ?? []).some((topic) => topic && cueText.includes(topic))) score += 0.2
  return score
}

function entryText(entry) {
  if (entry.level !== 'detail') return entry.summary || entry.title
  // Detail-level lines lead with the assistant's gist; the user's own words are
  // already in the title, so repeating them in the body would waste budget.
  return entry.summary && entry.summary !== entry.title ? entry.summary : entry.detail || entry.title
}

/**
 * Whether a session's channel is allowed to feed long-term memory. Web/CLI is
 * the default; QQ (private and group) is opt-out via capture.sources.
 */
export function captureChannelAllowed(sessionId, cfg) {
  const channel = sessionSourceKind(sessionId) === 'web' ? 'web' : 'qq'
  return (cfg.capture?.sources ?? ['web', 'qq']).includes(channel)
}

/**
 * Keep a hot snapshot from being drowned by group chat: at most `maxGroup`
 * entries that came from a QQ group survive the sort. Other channels are
 * untouched.
 */
export function capGroupEntries(list, maxGroup) {
  if (!(maxGroup > 0)) return list
  let used = 0
  return list.filter((entry) => {
    if (entry.source !== 'qq-group') return true
    used += 1
    return used <= maxGroup
  })
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return

  const store = new MemoryStore({ dataDir: cfg.dataDir, getConfig: () => cfg })
  const snapshots = new Map()
  const disposers = new Map()
  const buffers = new Map()
  const turns = new Map()
  const shrink = { status: 'idle', reason: '', at: 0, last: undefined, warning: '' }
  const lastSnapshot = { tokens: 0, entries: 0, recall: 0, at: 0 }

  const ready = store.init().catch((error) => {
    if (cfg.debug) ctx.logger?.warn?.('hotcold-memory: store init failed', error)
  })

  function log(...args) {
    if (cfg.debug) ctx.logger?.info?.('hotcold-memory:', ...args)
  }

  // ---------------------------------------------------------------- snapshot

  function buildParts(cueText) {
    const state = store.state
    const cue = extractCues(cueText, cfg.recall.aliases)
    const parts = { facts: [], continuity: [], active: [], recall: [], clarify: false }

    for (const fact of state.facts.slice(0, cfg.budget.factsMax)) parts.facts.push(fact.text)

    const continuity = state.continuity
    if (cfg.continuity.enabled) {
      const continuityLines = []
      if (continuity.focus) continuityLines.push(`最近：${continuity.focus}`)
      for (const thread of continuity.openThreads.slice(0, cfg.continuity.maxItems)) continuityLines.push(`还没完：${thread}`)
      if (continuity.tone === 'low') continuityLines.push('最近情绪：有点低落')
      else if (continuity.tone === 'high') continuityLines.push('最近情绪：不错')
      const packed = packItems(continuityLines, {
        budgetTokens: Math.floor(cfg.budget.active * 0.34),
        maxItems: cfg.continuity.maxItems + 1,
        costOf: (line) => estimateItemTokens(line),
      })
      parts.continuity.push(...packed.picked)
    }

    const continuityCost = parts.continuity.reduce((sum, line) => sum + estimateItemTokens(line), 0)
    const activeBudget = Math.max(0, cfg.budget.active - continuityCost)

    const hot = capGroupEntries(state.entries.filter((entry) => entry.level !== 'cold').sort(compareHot), cfg.budget.qqGroupMax)
    const packed = packItems(hot, {
      budgetTokens: activeBudget,
      maxItems: cfg.budget.activeMax,
      perTopicLimit: cfg.budget.perTopic,
      topicOf: (entry) => entry.topics?.[0] ?? '',
      costOf: (entry) => estimateItemTokens(`[T${entry.turn}] ${entry.title}｜${entryText(entry)}`),
    })
    for (const entry of packed.picked) parts.active.push(`[T${entry.turn}] ${entry.title}｜${entryText(entry)}`)

    if (cfg.recall.enabled) {
      const cold = state.entries.filter((entry) => entry.level === 'cold')
      const scored = cold
        .map((entry) => ({ entry, score: cueScore(entry, cue, cueText) }))
        .filter((item) => item.score >= cfg.recall.minScore)
        .sort((a, b) => b.score - a.score)
      const top = scored.slice(0, cfg.budget.recallMax)

      if (cue.explicit && top.length > 0) {
        for (const { entry } of top) parts.recall.push(`[T${entry.turn}] ${entry.title}｜${entryText(entry)}`)
      } else if (cue.vague && cfg.recall.askClarify && cold.length > 0) {
        parts.clarify = true
      } else if (cfg.proactive.enabled && !cue.explicit) {
        const lowMood = moodOf(cueText) === 'low' || cfg.proactive.moodWords.some((word) => word && cueText.includes(word))
        if (lowMood) {
          const guess = cold
            .map((entry) => ({ entry, score: cueScore(entry, cue, cueText) }))
            .sort((a, b) => b.score - a.score || (b.entry.lastMentionedTurn ?? 0) - (a.entry.lastMentionedTurn ?? 0))[0]
          if (guess) parts.recall.push(`（猜测，未必对）[T${guess.entry.turn}] ${guess.entry.title}｜${entryText(guess.entry)}`)
        }
      }
    }

    // Recall never borrows from other sub-budgets; trim the tail if the four
    // sections plus framing exceed the hard total.
    let text = renderSnapshot(parts)
    while (estimateTokens(text) > cfg.budget.total && (parts.recall.length > 0 || parts.active.length > 0)) {
      if (parts.recall.length > 0) parts.recall.pop()
      else parts.active.pop()
      text = renderSnapshot(parts)
    }
    return { parts, text, cue }
  }

  let lastAgentId = undefined

  function refreshLevels() {
    // The lifecycle clock is a monotonic interaction-unit counter, not a
    // session-local turn number: memory follows the user across sessions.
    const clock = store.state.stats.turns ?? 0
    for (const entry of store.state.entries) refreshEntry(entry, clock, cfg.lifecycle)
  }

  // ------------------------------------------------------------------ shrink

  async function maybeShrink(agent, snapshotText) {
    if (cfg.shrink.mode === 'off') return
    if (!snapshotText) return
    const decision = shrinkDecision({
      mode: cfg.shrink.mode,
      hasProvider: Boolean(ctx.get('compaction')),
      hasForeignCompressor: globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active',
    })
    shrink.warning = decision.warning ?? ''
    if (!decision.land) {
      shrink.status = 'skipped'
      shrink.reason = decision.reason
      return
    }
    const session = agent.session
    if (!session?.surface?.nodes) return
    if (openCompactionLock(session)) {
      shrink.status = 'skipped'
      shrink.reason = 'compaction already in progress'
      return
    }
    const total = surfaceTokens(session)
    if (total < cfg.shrink.triggerTokens) {
      shrink.status = 'idle'
      shrink.reason = `surface ${total} < ${cfg.shrink.triggerTokens}`
      return
    }
    let deps
    try {
      deps = await loadShrinkDeps()
    } catch (error) {
      shrink.status = 'unavailable'
      shrink.reason = String(error?.message ?? error)
      log('shrink deps unavailable', error)
      return
    }
    const range = pickShrinkRange(session, { retainTokens: cfg.shrink.retainTokens, deps })
    if (!range) {
      shrink.status = 'skipped'
      shrink.reason = 'no balanced span to replace'
      return
    }
    const preamble = '（更早的对话已归档为长期记忆。下面是仍然记得的内容，属于真实发生过的事，不是用户刚说的话。）\n'
    try {
      const result = await runCheckpoint({
        session,
        deps,
        range,
        summaryText: snapshotText.slice(0, cfg.shrink.checkpointMaxChars),
        preamble,
      })
      shrink.status = 'landed'
      shrink.reason = ''
      shrink.at = Date.now()
      shrink.last = result
      log('checkpoint landed', result)
    } catch (error) {
      shrink.status = 'failed'
      shrink.reason = String(error?.message ?? error)
      log('checkpoint failed', error)
    }
  }

  // ------------------------------------------------------------ per-agent UI

  const excludedAgents = new Set()

  function attachAgent(agent) {
    if (!agent || disposers.has(agent.id)) return
    const agentSessionId = String(agent.session?.id ?? agent.id ?? '')
    const excluded =
      excludedAgents.has(agent.id) ||
      (cfg.inject?.sessionExcludePrefixes ?? []).some((prefix) => prefix && agentSessionId.startsWith(prefix))
    if (excluded) {
      // Group chats: archive-only, no snapshot — the tokens would be spent on
      // noise and every member would see the companion's private continuity.
      excludedAgents.add(agent.id)
      return
    }
    const prompt = agent.ctx?.get?.('systemPrompt')
    if (!prompt?.context) return
    const snapshot = { text: '' }
    snapshots.set(agent.id, snapshot)
    const stop = prompt.context({
      name: 'dsh-hotcold-memory',
      order: cfg.contextOrder,
      required: false,
      interpolate: false,
      text: (context) => {
        if (context?.scope && context.scope !== agent) return ''
        return snapshot.text
      },
    })
    const own = ctx.effect(() => stop)
    const local = agent.ctx?.effect ? agent.ctx.effect(() => stop) : undefined
    disposers.set(agent.id, [
      own,
      local,
      () => {
        snapshots.delete(agent.id)
      },
    ])
  }

  function detachAgent(id) {
    const list = disposers.get(id)
    if (!list) return
    disposers.delete(id)
    for (const dispose of list) {
      try {
        dispose?.()
      } catch {
        // Disposal is best-effort.
      }
    }
  }

  // ----------------------------------------------------------------- capture

  function flushBuffer(sessionId) {
    const unit = buffers.get(sessionId)
    if (!unit) return
    buffers.delete(sessionId)
    if (!unit.userText) return
    store
      .capture({ sessionId, unit, cfg, cwd: unit.cwd })
      .catch((error) => log('capture failed', error))
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!session?.id || !event) return
      const isSubagent = Boolean(session.header?.origin === 'subagent' || session.header?.parentSession)
      if (cfg.capture.sessions === 'main' && isSubagent) return
      const data = eventData(event)
      const sessionId = session.id
      if (!captureChannelAllowed(sessionId, cfg)) return

      if (event.type === 'turn/start') {
        turns.set(sessionId, typeof data?.turn === 'number' ? data.turn : 0)
        return
      }
      if (event.type === 'user/message') {
        if (!isUserAuthored(data)) return
        const userText = messageText(data)
        // Injected memory blocks, persona preambles and compaction preambles masquerade
        // as user turns; archiving them feeds our own output back into extraction.
        if (isSyntheticUserText(userText)) return
        flushBuffer(sessionId)
        buffers.set(sessionId, {
          turn: turns.get(sessionId) ?? 0,
          userSeq: event.seq,
          userText,
          assistantText: '',
          toolNames: new Set(),
          lastSeq: event.seq,
          cwd: session.header?.cwd,
        })
        return
      }
      const buffer = buffers.get(sessionId)
      if (event.type === 'assistant/message') {
        if (!buffer) return
        const message = data?.message ?? data
        const text = messageText(message)
        if (text) buffer.assistantText = buffer.assistantText ? `${buffer.assistantText}\n${text}` : text
        buffer.lastSeq = event.seq
        return
      }
      if (event.type === 'tool/call') {
        if (buffer && typeof data?.name === 'string') buffer.toolNames.add(data.name)
        if (buffer) buffer.lastSeq = event.seq
        return
      }
      if (event.type === 'tool/result') {
        if (buffer) buffer.lastSeq = event.seq
        return
      }
      if (event.type === 'turn/end') {
        flushBuffer(sessionId)
        return
      }
      if (event.type === 'compaction/summary' && data?.provider !== 'dsh-hotcold-memory') {
        const text = contentText(data?.summary)
        if (text) {
          store
            .rememberCheckpoint({ sessionId, text, turn: data?.turn ?? turns.get(sessionId) ?? 0, cfg })
            .catch((error) => log('checkpoint capture failed', error))
        }
      }
    } catch (error) {
      log('session/event failed', error)
    }
  })

  // -------------------------------------------------------------- pre-step

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    try {
      await ready
      lastAgentId = agent?.id
      if (agent && !snapshots.has(agent.id)) attachAgent(agent)
      const snapshot = agent ? snapshots.get(agent.id) : undefined
      if (snapshot) {
        refreshLevels()
        const list = Array.isArray(messages) ? messages : []
        let cueText = ''
        for (let i = list.length - 1; i >= 0; i -= 1) {
          if (list[i]?.role === 'user') {
            cueText = contentText(list[i].content)
            break
          }
        }
        const built = buildParts(cueText)
        snapshot.text = built.text
        lastSnapshot.tokens = estimateTokens(built.text)
        lastSnapshot.entries = built.parts.active.length
        lastSnapshot.recall = built.parts.recall.length
        lastSnapshot.at = Date.now()
        await maybeShrink(agent, built.text)
      }
    } catch (error) {
      log('pre-step failed', error)
    }
    return next()
  })

  // ------------------------------------------------------------- lifecycle

  ctx.on('agent/created', ({ agent }) => {
    attachAgent(agent)
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload
    if (agent?.id) detachAgent(agent.id)
  })

  const agents = ctx.get('agents')
  if (agents?.list) {
    for (const agent of agents.list()) attachAgent(agent)
  }

  // --------------------------------------------------------------- command

  const commands = ctx.get('commands')
  if (commands?.register) {
    ctx.effect(() =>
      commands.register({
        name: 'memory',
        description: '查看分层记忆状态（/memory dump、/memory rebuild）',
        handler: async (invocation) => {
          try {
            await ready
            const arg = String(invocation?.rawInput ?? '').trim()
            const agent = invocation?.agent
            const sessionId = agent?.session?.id ?? agent?.id
            const state = store.state
            if (arg === 'dump') {
              const records = await store.dump(sessionId, 5)
              if (records.length === 0) return { kind: 'success', text: '归档里还没有记录。' }
              const lines = records.map((record, index) => `${index + 1}. T${record.turn} · ${String(record.userText ?? '').slice(0, 40)}`)
              return { kind: 'success', text: `最近归档（${store.archiveDir}）：\n${lines.join('\n')}` }
            }
            if (arg === 'rebuild') {
              await store.rebuildFromArchive()
              return { kind: 'success', text: `已从归档重建：${store.state.entries.length} 条记忆。` }
            }
            const detail = state.entries.filter((entry) => entry.level === 'detail').length
            const summary = state.entries.filter((entry) => entry.level === 'summary').length
            const cold = state.entries.filter((entry) => entry.level === 'cold').length
            const shrinkLine =
              shrink.status === 'landed'
                ? `上次压缩：已落地（省掉约 ${shrink.last?.shadowedTokenCount ?? 0} tokens）`
                : `压缩：${shrink.status}${shrink.reason ? `（${shrink.reason}）` : ''}`
            const text = [
              '分层记忆 · 状态',
              `记忆 ${state.entries.length} 条（detail ${detail} / summary ${summary} / cold ${cold}）`,
              `固定事实 ${state.facts.length} 条 · 最近快照注入 ≈ ${lastSnapshot.tokens} tokens（上限 ${cfg.budget.total}）`,
              `本步相关记忆 ${lastSnapshot.entries} 条 · 线索召回 ${lastSnapshot.recall} 条`,
              shrinkLine,
              ...(shrink.warning ? [`提示：${shrink.warning}`] : []),
              `数据目录：${store.dataDir}`,
            ].join('\n')
            return { kind: 'success', text }
          } catch (error) {
            return { kind: 'error', text: `记忆状态读取失败：${String(error?.message ?? error)}` }
          }
        },
      }),
    )
  }

  // Flush pending archive writes on dispose so nothing is lost mid-turn.
  ctx.effect(() => () => {
    for (const id of [...buffers.keys()]) flushBuffer(id)
    for (const id of [...disposers.keys()]) detachAgent(id)
    store.flush().catch(() => {})
  })

  log('ready', { dataDir: store.dataDir })
}
