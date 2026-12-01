Adds `dsh-hotcold-memory` — hot/cold layered companion memory.

What it does (each claim is checkable in the repo):

- Archives every turn as one line per interaction in `$DSH_HOME/companion-memory/archive/<sessionId>.jsonl`; the derived index (`state.json`) is a cache that can be rebuilt from the archive.
- Cools low-frequency events detail → summary → cold by a scored formula (`lib/heat.js`), and removes them from the real model request through the DSH session-surface checkpoint transaction (`lib/shrink.js`: `compaction/start` → `compaction/summary` → `user/message` replace → `compaction/end`).
- Injects one budgeted snapshot as a per-agent system-prompt context: 1600 tokens total, split into fixed facts (160), relevant active memories (960), and cue recall (480) (`lib/budget.js`, `lib/render.js`).
- Recalls the cold store only when the user's own message carries a concrete cue (place / person / object / time / alias); vague cues add a clarifying question instead. Only `source.kind === 'user'` messages add heat.
- Side-steps cleanly when another compaction provider owns the profile: with `billion-context` installed the checkpoint is skipped by default (`shrink.mode: auto`), and auto/force/off are configurable.

Install: `dsh plugin --profile <profile> add github:tekon2003/dsh-hotcold-memory` (no build step), or the tarball on the v0.2.0 release. Pure host plugin, no runtime dependencies; 14 unit tests run in CI (`node test/memory.test.js`).
