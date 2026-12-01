// End-to-end harness: drives the real plugin (index.js) against a fake Host so
// the capture → snapshot → injection path can be verified without a live agent.
//
//   node test/simulate.mjs
//
// It writes into a throwaway data directory under the OS temp folder.

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const dataDir = await mkdtemp(join(tmpdir(), 'hotcold-sim-'))

const handlers = new Map()
const promptSections = []
const disposers = new WeakMap()

function makePrompt() {
  return {
    context(section) {
      promptSections.push(section)
      return () => {
        const index = promptSections.indexOf(section)
        if (index >= 0) promptSections.splice(index, 1)
      }
    },
    section() {
      return () => {}
    },
  }
}

const prompt = makePrompt()
const commands = []

const ctx = {
  logger: { info: (...args) => console.log('[plugin]', ...args), warn: (...args) => console.warn('[plugin]', ...args) },
  get(name) {
    if (name === 'systemPrompt') return prompt
    if (name === 'commands') {
      return {
        register(definition) {
          commands.push(definition)
          return () => {}
        },
      }
    }
    return undefined
  },
  on(event, handler) {
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
    return () => {}
  },
  effect(factory) {
    const dispose = factory()
    return () => dispose?.()
  },
}

const session = {
  id: 'sim-session',
  header: { cwd: dataDir },
  seq: 0,
  events: [],
  ownEvents() {
    return this.events
  },
  surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
  deriveEventMessage() {
    return null
  },
}

function emit(type, data) {
  session.seq += 1
  const event = { type, seq: session.seq, data }
  session.events.push(event)
  for (const handler of handlers.get('session/event') ?? []) handler(session, event)
  return event
}

apply(ctx, { dataDir, debug: true })

const agent = {
  id: 'sim-agent',
  session,
  ctx: {
    get: (name) => (name === 'systemPrompt' ? prompt : undefined),
    effect: (factory) => ctx.effect(factory),
  },
}

// ---- one authored user turn ------------------------------------------------
emit('turn/start', { turn: 1 })
emit('user/message', {
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: '我住在西安，我朋友叫小周，我们上次去了大雁塔。' }],
})
emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '记下了：西安、小周、大雁塔。' }] } })
emit('turn/end', { turn: 1, reason: 'completed' })

await new Promise((resolve) => setTimeout(resolve, 200))

// ---- a second turn whose cue is explicit -----------------------------------
emit('turn/start', { turn: 2 })
emit('user/message', {
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: '你还记得大雁塔那次吗？' }],
})

const preStep = handlers.get('agent/pre-step') ?? []
let snapshotText = ''
await preStep[0]({ agent, messages: [{ role: 'user', content: [{ type: 'text', text: '你还记得大雁塔那次吗？' }] }], signal: undefined }, async () => 'next')

await new Promise((resolve) => setTimeout(resolve, 100))

// Pull the rendered prompt text exactly the way the Host would.
const rendered = promptSections.map((section) => (typeof section.text === 'function' ? section.text({ scope: agent }) : section.text)).join('\n')
snapshotText = rendered

const state = JSON.parse(await readFile(join(dataDir, 'state.json'), 'utf8'))
const archive = await readFile(join(dataDir, 'archive', 'sim-session.jsonl'), 'utf8').catch(() => '')

console.log('--- state ---')
console.log(JSON.stringify({ turns: state.stats.turns, captured: state.stats.captured, facts: state.facts, entries: state.entries.length, levels: state.entries.map((entry) => entry.level) }, null, 2))
console.log('--- archive lines ---')
console.log(archive.trim().split('\n').filter(Boolean).length)
console.log(JSON.stringify(JSON.parse(archive.trim().split('\n').filter(Boolean)[0] ?? '{}'), null, 2))
console.log('--- rendered prompt context ---')
console.log(snapshotText)
console.log('--- commands ---')
console.log(commands.map((command) => command.name))

await rm(dataDir, { recursive: true, force: true })
